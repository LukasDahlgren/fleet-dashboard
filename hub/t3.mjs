// The link behind each machine's Ask button: a new T3 Code draft in one project, on whichever device it is tapped.
// T3 Code only fills in the draft. Nothing runs until Send is pressed there.

export const REPO_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/i;

/** The `t3` block's repository, such as "owner/root". Null when it isn't set up, or wrong, which is logged. */
export function t3Repo(block) {
  if (!block) return null;
  if (typeof block.repo === 'string' && REPO_RE.test(block.repo)) return block.repo;
  console.error('[t3] t3.repo must be a GitHub repository, such as "owner/root".');
  return null;
}

/** The only kind of T3 Code link Fleet makes, and the only one Fleet.app opens. */
export const draftLink = (repo, prompt) => `t3code://new?repo=${encodeURIComponent(repo)}&prompt=${encodeURIComponent(prompt)}`;

/** The link that starts a draft about this machine, or undefined without a repository. */
export function t3Link(repo, machine) {
  if (!repo) return undefined;
  return draftLink(repo, `About ${machine.name || machine.id}: `);
}
