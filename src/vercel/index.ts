// Public entry point for acting on Vercel (preview, ship, rollBack) composed
// with the reading half from src/watch/.
export {
  detectMainBranch,
  mergeIntoMain,
  pushMainIfRemote,
  resolveDeployDir,
  withDetachedWorktree,
  type MergeResult,
  type PushResult,
} from "./git.ts";
export {
  createVercel,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_DEPLOY_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  type VercelOptions,
} from "./vercel.ts";
