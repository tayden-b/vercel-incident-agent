// Public entry point for investigating incidents via T3 Code.
export {
  createInvestigator,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_INVESTIGATE_TIMEOUT_MS,
  investigator,
  runT3Command,
  type CommandResult,
  type InvestigatorOptions,
  type RunT3Command,
} from "./investigator.ts";
export {
  buildEvidence,
  buildPrompt,
  collectRecentCommits,
  ANSWER_FILENAME,
  EVIDENCE_FILENAME,
  type CollectedEvidence,
  type RecentCommit,
} from "./prompt.ts";
export {
  DIAGNOSIS_SCHEMA,
  parseDiagnosis,
  validateDiagnosis,
} from "./schema.ts";
export {
  checkForbiddenPath,
  verifyFixBranch,
  type PathCheckResult,
} from "./verify.ts";
