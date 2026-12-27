const API = 'https://api.cloudflare.com/client/v4';

/** Cloudflare only hears about deploys that got through, so a failed one has to come from GitHub Actions. */
export function deployFromRun(run) {
  if (!run) return null;
  return {
    id: String(run.id),
    result: run.status !== 'completed' ? 'deploying'
      : ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion) ? 'failed' : 'ok',
    at: run.updated_at,
    commit: run.head_sha || null,
    message: run.display_title || null,
    url: run.html_url,
  };
}

const ACCOUNT_TTL_MS = 10 * 60_000;
const accountCacheByFetch = new WeakMap(); // fetchJson -> Map<token, { at, ids }>

function getAccountCache(fetchJson) {
  let map = accountCacheByFetch.get(fetchJson);
  if (!map) {
    map = new Map();
    accountCacheByFetch.set(fetchJson, map);
  }
  return map;
}

export default {
  id: 'cloudflare',
  name: 'Cloudflare',
  /** `workers`: { [script name]: { repo: 'owner/name', workflow: 'deploy.yml' } } for the ones GitHub deploys. */
  async load({ token, fetchJson, options, githubRun }) {
    const get = async (path) => (await fetchJson(`${API}${path}`, { token })).result || [];
    const cache = getAccountCache(fetchJson);
    const cached = cache.get(token);
    let accountIds;
    if (cached && Date.now() - cached.at < ACCOUNT_TTL_MS) {
      accountIds = cached.ids;
    } else {
      accountIds = (await get('/accounts')).map(({ id }) => id);
      cache.set(token, { at: Date.now(), ids: accountIds });
    }
    const apps = [];
    try {
      for (const account of accountIds) {
        const [scripts, domains] = await Promise.all([
          get(`/accounts/${account}/workers/scripts`),
          get(`/accounts/${account}/workers/domains`),
        ]);
        apps.push(...await Promise.all(scripts.map(async ({ id: script }) => {
          const source = options.workers?.[script];
          const [deployments, run] = await Promise.all([
            get(`/accounts/${account}/workers/scripts/${encodeURIComponent(script)}/deployments`),
            source ? githubRun(source) : null,
          ]);
          const live = deployments.deployments?.[0];
          const domain = domains.find((d) => d.service === script)?.hostname;
          const url = domain ? `https://${domain}` : null;
          return {
            key: script,
            name: domain || script,
            group: script,
            url,
            checkUrl: url,
            state: live ? 'running' : 'off',
            deploy: deployFromRun(run)
              || (live ? { id: live.id, result: 'ok', at: live.created_on, commit: null, message: live.annotations?.['workers/message'] || null, url: null } : null),
            parts: [],
            dashboardUrl: `https://dash.cloudflare.com/${account}/workers/services/view/${encodeURIComponent(script)}`,
          };
        })));
      }
    } catch (err) {
      cache.delete(token);
      throw err;
    }
    return apps;
  },
};
