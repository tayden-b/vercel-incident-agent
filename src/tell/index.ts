// Public entry point for telling the person: sending iMessages, lock-screen
// text wording, and the CLI commands for listing, approving, and rejecting fixes.
export {
  formatIncidentDetail,
  formatIncidentList,
  runCli,
  type CliOptions,
  type CliResult,
} from "./cli.ts";
export {
  buildOsascriptArgs,
  createMessenger,
  DEFAULT_SEND_TIMEOUT_MS,
  IMESSAGE_SCRIPT_LINES,
  runOsascriptCommand,
  type CommandResult,
  type MessengerOptions,
  type RunCommand,
} from "./messenger.ts";
export {
  cleanInline,
  createWords,
  MAX_TEXT_LENGTH,
  tellWords,
  type WordsOptions,
} from "./words.ts";
