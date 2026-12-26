// Public entry point for acting on Vercel (preview, ship, rollBack) composed
// with the reading half from src/watch/.
export {
  detectMainBranch,
  mergeIntoMain,
  resolveDeployDir,
  withDetachedWorktree,
  type MergeResult,
} from "./git.ts";
export {
  createVercel,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_DEPLOY_TIMEOUT_MS,
  type VercelOptions,
} from "./vercel.ts";
