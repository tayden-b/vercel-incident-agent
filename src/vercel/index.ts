// Public entry point for acting on Vercel (preview, ship, rollBack) composed
// with the reading half from src/watch/.
export {
  detectMainBranch,
  fetchMain,
  mergeAndPush,
  mergeIntoMain,
  previewedCommit,
  rememberPreviewed,
  resolveDeployDir,
  withDetachedWorktree,
  type MainBranch,
  type MergeResult,
} from "./git.ts";
export { isPretend, pretendUrl } from "./dry-run.ts";
export {
  createVercel,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_DEPLOY_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  type VercelOptions,
} from "./vercel.ts";
