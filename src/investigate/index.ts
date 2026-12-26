// Public entry point for investigating incidents via T3 Code.
export {
  createInvestigator,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CLAUDE_PROVIDER,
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
  EVIDENCE_FILENAME,
  type CollectedEvidence,
  type RecentCommit,
} from "./prompt.ts";
export {
  DIAGNOSIS_SCHEMA,
  parseDiagnosisOutput,
  validateDiagnosis,
} from "./schema.ts";
export {
  checkForbiddenPath,
  verifyFixBranch,
  type PathCheckResult,
} from "./verify.ts";
