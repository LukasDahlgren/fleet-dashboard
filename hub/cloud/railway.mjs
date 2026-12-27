const API = 'https://backboard.railway.com/graphql/v2';

const PROJECTS = `query($workspaceId: String!) { projects(first: 100, workspaceId: $workspaceId) { edges { node {
  id name deletedAt primaryEnvironmentId
  buckets(first: 50) { edges { node { id name deletedAt } } }
  environments(first: 20) { edges { node { id isEphemeral deletedAt
    serviceInstances(first: 100) { edges { node {
      serviceId serviceName deletedAt healthcheckPath sleepApplication cronSchedule
      source { image }
      domains { serviceDomains { domain } customDomains { domain } }
      latestDeployment { id status createdAt meta }
      activeDeployments { id status instances { status } }
    } } }
    volumeInstances(first: 100) { edges { node { serviceId currentSizeMB sizeMB deletedAt } } }
  } } }
} } } }`;

const IN_PROGRESS = new Set(['QUEUED', 'WAITING', 'INITIALIZING', 'BUILDING', 'DEPLOYING']);
const DEPLOYED = new Set(['SUCCESS', 'SLEEPING']);
const DEPLOY_ENDED = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);
const nodes = (connection) => (connection?.edges || []).map((e) => e.node);

/** off: nothing is deployed, which is a choice. crashed: it should be up but isn't. */
export function railwayState({ activeDeployments = [], latestDeployment, cronSchedule }) {
  const active = activeDeployments[0];
  if (!active) return latestDeployment?.status === 'CRASHED' ? 'crashed' : latestDeployment?.status === 'SLEEPING' ? 'sleeping' : 'off';
  if (active.status === 'CRASHED') return 'crashed';
  if (active.status === 'SLEEPING') return 'sleeping';
  // Scheduled jobs exit between runs.
  if (cronSchedule) return 'running';
  const instances = (active.instances || []).map((i) => i.status);
  if (!instances.length || instances.includes('RUNNING')) return 'running';
  if (instances.some((s) => s === 'CRASHED' || s === 'UNRESPONSIVE')) return 'crashed';
  if (instances.every((s) => ['EXITED', 'STOPPED', 'REMOVED', 'REMOVING'].includes(s))) return 'off';
  return 'starting';
}

function deployOf(latest) {
  if (!latest) return null;
  const result = IN_PROGRESS.has(latest.status) ? 'deploying' : latest.status === 'FAILED' ? 'failed' : 'ok';
  const { commitHash, commitMessage, repo } = latest.meta || {};
  return {
    id: latest.id,
    result,
    at: latest.createdAt,
    commit: commitHash || null,
    message: commitMessage?.split('\n')[0] || null,
    url: commitHash && repo ? `https://github.com/${repo}/commit/${commitHash}` : null,
  };
}

function mainEnvironment(project) {
  const envs = nodes(project.environments).filter((e) => !e.deletedAt && !e.isEphemeral);
  return envs.find((e) => e.id === project.primaryEnvironmentId) || envs[0];
}

/** "18" from postgres-ssl:18. Tags like "latest" say nothing. */
const imageVersion = (image) => image?.match(/:v?(\d[\w.]*)[^:/]*$/)?.[1] || null;

const imageIcon = (image) => /postgres/i.test(image) ? 'postgres' : /mysql|maria|mongo|redis|valkey/i.test(image) ? 'database' : 'server';

/** Databases and other image-only services without a web address are listed under the project's apps.
    `bucketSizes`: { [bucket id]: { sizeBytes, objectCount } } */
export function railwayApps(projects, bucketSizes = {}) {
  const apps = [];
  for (const project of projects) {
    if (project.deletedAt) continue;
    const env = mainEnvironment(project);
    if (!env) continue;
    const diskOf = (serviceId) => {
      const volume = nodes(env.volumeInstances).find((v) => v.serviceId === serviceId && !v.deletedAt);
      return volume ? { usedMB: volume.currentSizeMB, totalMB: volume.sizeMB } : null;
    };
    const buckets = nodes(project.buckets).filter((b) => !b.deletedAt && bucketSizes[b.id])
      .map((b) => ({ name: b.name, usedMB: Number(bucketSizes[b.id].sizeBytes) / 1e6, files: Number(bucketSizes[b.id].objectCount) }));
    const services = nodes(env.serviceInstances).filter((s) => !s.deletedAt).map((s) => ({
      ...s, domain: s.domains?.customDomains?.[0]?.domain || s.domains?.serviceDomains?.[0]?.domain || null,
    }));
    const isPart = (s) => Boolean(s.source?.image && !s.domain);
    const main = services.filter((s) => !isPart(s));
    const parts = main.length ? services.filter(isPart) : [];
    for (const s of main.length ? main : services) {
      const url = s.domain ? `https://${s.domain}` : null;
      apps.push({
        key: s.serviceId,
        name: s.serviceName,
        group: project.name,
        url,
        environmentId: env.id,
        activeIds: (s.activeDeployments || []).map((d) => d.id),
        healthUrl: url && new URL(s.healthcheckPath || '/', url).href,
        // A request would wake an app that sleeps when idle, and cost money.
        checkUrl: url && !s.sleepApplication ? new URL(s.healthcheckPath || '/', url).href : null,
        state: railwayState(s),
        deploy: deployOf(s.latestDeployment),
        disk: diskOf(s.serviceId),
        parts: parts.map((p) => ({ name: p.serviceName, icon: imageIcon(p.source.image), state: railwayState(p), version: imageVersion(p.source.image), disk: diskOf(p.serviceId) })),
        buckets,
        dashboardUrl: `https://railway.com/project/${project.id}/service/${s.serviceId}?environmentId=${env.id}`,
      });
    }
  }
  return apps;
}

// Changes take Railway much longer than reading does.
const CHANGE_TIMEOUT_MS = 30_000;
const WORKSPACE_TTL_MS = 10 * 60_000;
const workspaceCacheByFetch = new WeakMap(); // fetchJson -> Map<token, { at, ids }>

function getWorkspaceCache(fetchJson) {
  let map = workspaceCacheByFetch.get(fetchJson);
  if (!map) {
    map = new Map();
    workspaceCacheByFetch.set(fetchJson, map);
  }
  return map;
}

const client = ({ token, fetchJson, timeoutMs }) => async (body) => {
  const data = await fetchJson(API, { token, body, timeoutMs });
  // Railway answers 200 even when it refuses.
  if (data?.errors?.length) throw new Error(data.errors[0].message);
  return data.data;
};

export default {
  id: 'railway',
  name: 'Railway',
  /** Returns the new deployment's id. Deploying and removing deployments is all Fleet changes on Railway. */
  async deploy({ token, app, fetchJson }) {
    const data = await client({ token, fetchJson, timeoutMs: CHANGE_TIMEOUT_MS })({
      query: 'mutation($service: String!, $env: String!) { serviceInstanceDeployV2(serviceId: $service, environmentId: $env) }',
      variables: { service: app.key, env: app.environmentId },
    });
    return data.serviceInstanceDeployV2;
  },
  /** Takes the app offline. Its disk, variables and address belong to the service, so they stay. */
  async remove({ token, app, fetchJson }) {
    for (const id of app.activeIds) {
      await client({ token, fetchJson, timeoutMs: CHANGE_TIMEOUT_MS })({ query: 'mutation($id: String!) { deploymentRemove(id: $id) }', variables: { id } });
    }
  },
  async deployResult({ token, deploymentId, fetchJson }) {
    const { deployment } = await client({ token, fetchJson })({
      query: 'query($id: String!) { deployment(id: $id) { status } }',
      variables: { id: deploymentId },
    });
    return DEPLOYED.has(deployment.status) ? 'ok' : DEPLOY_ENDED.has(deployment.status) ? 'failed' : 'deploying';
  },
  async load({ token, fetchJson }) {
    const query = client({ token, fetchJson });
    const cache = getWorkspaceCache(fetchJson);
    const cached = cache.get(token);
    let workspaceIds;
    if (cached && Date.now() - cached.at < WORKSPACE_TTL_MS) {
      workspaceIds = cached.ids;
    } else {
      const { apiToken } = await query({ query: '{ apiToken { workspaces { id } } }' });
      workspaceIds = apiToken.workspaces.map(({ id }) => id);
      cache.set(token, { at: Date.now(), ids: workspaceIds });
    }
    let loaded;
    try {
      loaded = await Promise.all(workspaceIds.map((id) => query({ query: PROJECTS, variables: { workspaceId: id } })));
    } catch (err) {
      cache.delete(token);
      throw err;
    }
    const projects = loaded.flatMap((p) => nodes(p.projects)).filter((p) => !p.deletedAt);
    const bucketSizes = {};
    await Promise.all(projects.flatMap((p) => nodes(p.buckets).filter((b) => !b.deletedAt).map(async (b) => {
      try {
        const data = await query({
          query: 'query($bucket: String!, $env: String!) { bucketInstanceDetails(bucketId: $bucket, environmentId: $env) { sizeBytes objectCount } }',
          variables: { bucket: b.id, env: mainEnvironment(p)?.id },
        });
        bucketSizes[b.id] = data.bucketInstanceDetails;
      } catch {
        // Only a detail, so the apps still show without it.
      }
    })));
    return railwayApps(projects, bucketSizes);
  },
};
