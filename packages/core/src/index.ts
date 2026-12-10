/**
 * @setuptrail/core — pure library core.
 *
 * This package must never import `vscode`; UI packages (cli, vscode)
 * subscribe to the API exported here.
 */

export const CORE_VERSION = '0.1.0';

export {
  RunbookSchema,
  StepSchema,
  RequiresSchema,
  parseRunbook,
  safeParseRunbook,
} from './schema.js';
export type { Runbook, Step, Requires } from './schema.js';

export {
  RUNBOOK_FILENAME,
  RunbookLoadError,
  parseRunbookText,
  resolveRunbookPath,
  loadRunbook,
  safeLoadRunbook,
} from './loader.js';

export {
  TRAIL_DIR,
  TRAIL_LOG_FILENAME,
  DEFAULT_TAIL_LINES,
  DEFAULT_MAX_TAIL_CHARS,
  TrailLogError,
  trailLogPath,
  appendTrailEntry,
  readTrailEntries,
  clearTrailLog,
  tailOutput,
} from './capture.js';
export type { TrailEntry, AppendTrailEntryOptions } from './capture.js';

export {
  ENV_FILENAME,
  LOCKFILE_CANDIDATES,
  FingerprintError,
  envPath,
  fingerprint,
  writeFingerprint,
  readFingerprint,
  detectPackageManager,
  detectLockfile,
  detectGit,
  probeBinaries,
  scanListeningPorts,
  parseProcNetTcp,
  parseLsofListen,
  parseNetstatListen,
  defaultHostAdapter,
} from './fingerprint.js';
export type {
  EnvironmentFingerprint,
  FingerprintOptions,
  HostAdapter,
  BinaryStatus,
  ListeningPort,
} from './fingerprint.js';

export {
  BASELINE_FILENAME,
  DriftError,
  baselinePath,
  recordBaseline,
  readBaseline,
  detectDrift,
  diffFingerprints,
  affectedStepIds,
} from './drift.js';
export type {
  DriftKind,
  DriftChange,
  DriftFinding,
  DriftReport,
  DetectDriftOptions,
} from './drift.js';

export {
  classifyFailure,
  classifyCommandResult,
  classifyStepResult,
  classifyReplayResult,
  classifyTrailEntry,
  extractPort,
  extractMissingBinary,
  extractRequiredVersion,
  extractHost,
  portInUseHint,
  missingBinaryHint,
  versionMismatchHint,
  lockfileChangeHint,
  networkOfflineHint,
  timeoutHint,
} from './classify.js';
export type {
  FailureKind,
  FixHint,
  ClassifyInput,
  ClassifiedFailure,
} from './classify.js';

export {
  buildReport,
  renderMarkdown,
  renderJson,
  renderReport,
  formatDuration,
} from './report.js';
export type {
  TrailReport,
  ReportStepSummary,
  ReportFailure,
  ReportDrift,
  BuildReportOptions,
  RenderedReport,
} from './report.js';

export {
  CACHE_FILENAME,
  CACHE_VERSION,
  cachePath,
  readCache,
  writeCache,
  clearCache,
  expandGlob,
  computeStepKey,
  checkCache,
  recordCacheHit,
  invalidateCacheStep,
} from './cache.js';
export type {
  CacheEntry,
  CacheFile,
  CacheDecision,
  StepKeyOptions,
} from './cache.js';

export {
  ReplayError,
  ReplayEmitter,
  selectStepIds,
  replay,
  replayRepo,
} from './replay.js';
export type {
  CommandResult,
  CommandPhase,
  StepStatus,
  SkipReason,
  StepResult,
  ReplayResult,
  ReplayOptions,
  StepStartEvent,
  StepOutputEvent,
  StepResultEvent,
} from './replay.js';

export {
  inferVerifyCommand,
  stepIdFromCommand,
  synthesizeRunbook,
  renderRunbookYaml,
  synthesizeTrailYaml,
} from './synthesize.js';
export type { SynthesizeOptions, SynthesizeResult } from './synthesize.js';

export {
  DEFAULT_WATCH_FILES,
  requiredBinaries,
  scheduleEntry,
  verifyRepo,
  watchRepo,
} from './schedule.js';
export type {
  Scheduler,
  ScheduleOptions,
  ScheduleEntry,
  VerifyOptions,
  VerifyOutcome,
  WatchOptions,
  WatchHandle,
} from './schedule.js';

/**
 * Returns a short human-readable banner used by the CLI and extension
 * smoke checks.
 */
export function coreBanner(): string {
  return `SetupTrail core v${CORE_VERSION} — ready`;
}