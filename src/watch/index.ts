// Public entry point for reading Vercel state, checking pages, and watching
// projects for incidents.
export {
  deployFailedKey,
  errorKey,
  normalizeMessage,
  normalizePath,
  pageDownKey,
  pickBuildError,
} from "./keys.ts";
export {
  createPageCheck,
  DEFAULT_PAGE_TIMEOUT_MS,
  pageCheck,
  type PageCheckOptions,
} from "./pages.ts";
export {
  createVercelReader,
  DEFAULT_CLI_TIMEOUT_MS,
  MAX_BUILD_LOG_LINES,
  MAX_ERROR_LOG_LINES,
  MAX_LINE_CHARS,
  runCommand,
  type CommandResult,
  type RunCommand,
  type VercelReader,
  type VercelReaderOptions,
} from "./vercel.ts";
export {
  createWatch,
  PAGE_RETRY_DELAY_MS,
  type WatchDeps,
} from "./watch.ts";
