const API = 'https://backboard.railway.com/graphql/v2';

const PROJECTS = `query($workspaceId: String!) { projects(first: 100, workspaceId: $workspaceId) { edges { node {
  id name deletedAt primaryEnvironmentId
  environments(first: 20) { edges { node { id isEphemeral deletedAt
    serviceInstances(first: 100) { edges { node {
      serviceId serviceName deletedAt healthcheckPath sleepApplication cronSchedule
      source { image }
      domains { serviceDomains { domain } customDomains { domain } }
      latestDeployment { id status createdAt meta }
      activeDeployments { id status instances { status } }
    } } }
  } } }
} } } }`;

const IN_PROGRESS = new Set(['QUEUED', 'WAITING', 'INITIALIZING', 'BUILDING', 'DEPLOYING']);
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

/** Databases and other image-only services without a web address are listed under the project's apps. */
export function railwayApps(projects) {
  const apps = [];
  for (const project of projects) {
    if (project.deletedAt) continue;
    const envs = nodes(project.environments).filter((e) => !e.deletedAt && !e.isEphemeral);
    const env = envs.find((e) => e.id === project.primaryEnvironmentId) || envs[0];
    if (!env) continue;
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
        // A request would wake an app that sleeps when idle, and cost money.
        checkUrl: url && !s.sleepApplication ? new URL(s.healthcheckPath || '/', url).href : null,
        state: railwayState(s),
        deploy: deployOf(s.latestDeployment),
        parts: parts.map((p) => ({ name: p.serviceName, state: railwayState(p) })),
        dashboardUrl: `https://railway.com/project/${project.id}/service/${s.serviceId}?environmentId=${env.id}`,
      });
    }
  }
  return apps;
}

export default {
  id: 'railway',
  name: 'Railway',
  async load({ token, fetchJson }) {
    const query = async (body) => {
      const data = await fetchJson(API, { token, body });
      // Railway answers 200 even when it refuses.
      if (data?.errors?.length) throw new Error(data.errors[0].message);
      return data.data;
    };
    const { apiToken } = await query({ query: '{ apiToken { workspaces { id } } }' });
    const projects = await Promise.all(apiToken.workspaces.map(({ id }) => query({ query: PROJECTS, variables: { workspaceId: id } })));
    return railwayApps(projects.flatMap((p) => nodes(p.projects)));
  },
};
