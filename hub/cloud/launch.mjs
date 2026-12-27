const CHECK_EVERY_MS = 3000;
const WAKE_TIMEOUT_MS = 3 * 60_000;
const DEPLOY_TIMEOUT_MS = 15 * 60_000;

/** What it takes to get an app's website up. null: it's already up, or there is no website to open. */
export function launchMode({ url, state, deploy }, provider) {
  if (!url || state === 'running') return null;
  if (state === 'starting' || deploy?.result === 'deploying') return 'wait';
  if (state === 'sleeping') return 'wake';
  return provider.deploy ? 'deploy' : null;
}

/** Wakes or deploys one app at a time per id, and follows it until its website answers.
    `find(id)` returns fresh { app, provider } or null. */
export function createLauncher({ find, readToken, fetchJson, checkSite, onDone = () => {}, onStateChange = () => {}, now = Date.now, checkEveryMs = CHECK_EVERY_MS }) {
  const jobs = new Map(); // app id -> job
  const starting = new Map(); // app id -> promise, so a double click can't deploy twice

  const view = ({ phase, step, name, host, startedAt, url, dashboardUrl, error }) => ({
    phase, step, name, host, startedAt, dashboardUrl, error: error || null, url: phase === 'ready' ? url : null,
  });

  async function follow(job, { app, provider, token, deploymentId }) {
    const deadline = job.startedAt + (deploymentId ? DEPLOY_TIMEOUT_MS : WAKE_TIMEOUT_MS);
    let deployed = !deploymentId;
    while (now() < deadline) {
      if (!deployed) {
        // A missed answer says nothing about the deploy, so ask again.
        const result = await provider.deployResult({ token, deploymentId, fetchJson }).catch(() => null);
        if (result === 'failed') return Object.assign(job, { phase: 'failed', error: 'The deploy failed.' });
        deployed = result === 'ok';
      }
      if (deployed) {
        if (job.step !== 'Almost ready') {
          job.step = 'Almost ready';
          onStateChange();
        }
        if ((await checkSite(app.healthUrl || app.url)).ok) {
          Object.assign(job, { phase: 'ready' });
          onStateChange();
          return job;
        }
      }
      await new Promise((resolve) => { setTimeout(resolve, checkEveryMs).unref(); });
    }
    return Object.assign(job, { phase: 'failed', error: deployed ? 'The app did not answer in time.' : 'The deploy is taking too long.' });
  }

  async function deploy(provider, { token, app }) {
    try {
      return await provider.deploy({ token, app, fetchJson });
    } catch (err) {
      if (err?.name !== 'TimeoutError') throw err;
      throw new Error(`${provider.name} is slow to answer and may have started anyway. Wait a moment, then try again: Fleet checks first.`);
    }
  }

  async function begin(id, allowDeploy) {
    const found = await find(id);
    if (!found) return null;
    const { app, provider } = found;
    const base = { name: app.name, host: provider.name, startedAt: now(), url: app.url, dashboardUrl: app.dashboardUrl };
    if (!app.url) return view({ ...base, phase: 'failed', error: 'This app has no website to open.' });
    const mode = launchMode(app, provider);
    if (!mode && app.state !== 'running') return view({ ...base, phase: 'failed', error: `Fleet can't start apps on ${provider.name}.` });
    // Deploying can cost money, so it needs a yes.
    if (mode === 'deploy' && !allowDeploy) return view({ ...base, phase: 'confirm' });

    const followDeploy = mode === 'deploy' || (mode === 'wait' && app.deploy?.result === 'deploying');
    const token = followDeploy ? await readToken(provider.id) : null;
    const deploymentId = mode === 'deploy' ? await deploy(provider, { token, app }) : followDeploy ? app.deploy.id : null;
    const job = { ...base, phase: 'starting', step: followDeploy ? 'Deploying' : 'Waking up' };
    jobs.set(id, job);
    onStateChange();
    void follow(job, { app, provider, token, deploymentId })
      .catch((err) => Object.assign(job, { phase: 'failed', error: err.message }))
      .then(() => { onStateChange(); return onDone(); })
      .finally(() => { job.settled = true; onStateChange(); });
    return view(job);
  }

  return {
    /** null for an unknown app. Phase "confirm" means nothing happened yet: call again with `deploy: true`. */
    async launch(id, { deploy = false } = {}) {
      // The progress page may ask first, without the yes that the Launch button sends.
      if (deploy && starting.has(id)) await starting.get(id).catch(() => {});
      const job = jobs.get(id);
      if (job?.phase === 'starting') return view(job);
      if (!starting.has(id)) starting.set(id, begin(id, deploy).finally(() => starting.delete(id)));
      return starting.get(id);
    },
    /** What lists show about the latest launch. It counts as starting until `onDone` has read the app's new state. */
    activity(id) {
      const job = jobs.get(id);
      if (!job) return null;
      if (!job.settled) return { phase: 'starting', step: job.step };
      return job.phase === 'failed' ? { phase: 'failed', error: job.error } : null;
    },
    status: (id) => (jobs.has(id) ? view(jobs.get(id)) : null),
  };
}
