/**
 * Conversation transcript state model & ACP `session/update` consumer.
 *
 * Covers:
 * - Turn, UserMessage, ThoughtBlock, ToolCallItem, Subagent/Swarm entries,
 *   PlanState, ActiveQuestionCard (`elicitation/create`), Notice/Compaction items
 * - ACP tool status -> TSP `<tool status>` mapping & `run_command` `rawOutput.exit_code`
 * - Windows path normalization via `src/acp/path`
 * - Semantic parsing for `swarm` & `invoke_subagent`
 * - Settled (`main.turn-<index>`) and `GoneEvent`-evicted turn tracking
 */

import { normalizeDisplayPath } from '../acp/path';
import {
  computeForkFingerprint,
  extractAutoReviewMetadata,
  extractContentText,
  extractNoticeText,
  extractToolExitCode,
  extractToolOutputText,
  isKnownSessionUpdate,
  isToolRawOutputTimedOut,
  mapAcpToolStatusToTsp,
  mapPlanStatusToChecklist,
  type AutoReviewMetadata,
  type AvailableCommand,
  type ConfigOption,
  type ElicitationCreateParams,
  type ElicitationCreateResult,
  type JsonRpcId,
  type JsonSchemaProperty,
  type PermissionToolCallRef,
  type PlanEntryPriority,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  type ToolCallDiffContent,
  type ToolCallFields,
  type ToolCallKind,
  type ToolCallLocation,
  type ToolCallStatus,
  type TspChecklistStatus,
  type TspToolStatus,
  type UnknownSessionUpdate,
} from '../acp/protocol';
import type { ApprovalDecision, MappedPermissionOptions } from './approval';
import type { TodoServerUpdateEvent } from '../mcp/todo_server';
import {
  stripQuotedArgString,
  type TranscriptBackgroundTaskRecord,
  type TranscriptCompactionCheckpoint,
} from './session_metrics';
import {
  applyTodoOperation,
  areAllTodosFinished,
  cloneTodoPhases,
  extractUserTodoSyncReminderFromText,
  isOmaTodoToolName,
  isTodoTaskFinished,
  mapTodoPhasesToChecklist,
  unwrapOmaTodoToolInput,
  type TodoOp,
  type TodoPhase,
} from './todo';

export const LONG_RUNNING_TOOL_THRESHOLD_MS = 10_000;
export const ATTACHED_MEDIA_PLACEHOLDER = '(attached media)';
const SUBAGENT_LABEL_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const SUBAGENT_LABEL_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SUBAGENT_LABEL_ESC_RE = /\x1b[@-Z\\-_]/g;

function sanitizeSubagentLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(SUBAGENT_LABEL_OSC_RE, '')
    .replace(SUBAGENT_LABEL_CSI_RE, '')
    .replace(SUBAGENT_LABEL_ESC_RE, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}
const MAX_PENDING_TODO_SNAPSHOTS = 32;
const FALLBACK_FAILED_TODO_TEXT = 'Todo tool call failed.';
const MUTATING_TODO_OPS = new Set<string>(['init', 'start', 'done', 'rm', 'drop', 'append']);

function parseTodoInputRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string') {
    try {
      return asRecord(JSON.parse(raw)) ?? undefined;
    } catch {
      return undefined;
    }
  }
  return asRecord(raw) ?? undefined;
}

function extractRawTodoOp(raw: unknown): string | undefined {
  const op = parseTodoInputRecord(raw)?.op;
  return typeof op === 'string' && op.trim().length > 0 ? op.trim().toLowerCase() : undefined;
}

function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  const rec = asRecord(value);
  if (!rec) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) {
    if (rec[key] !== undefined) out[key] = sortJsonKeys(rec[key]);
  }
  return out;
}

function canonicalTodoArgsKey(raw: unknown): string | undefined {
  const rec = parseTodoInputRecord(raw);
  return rec ? JSON.stringify(sortJsonKeys(rec)) : undefined;
}

function getEffectiveTodoToolRawInput(tool: ToolCallItem): unknown {
  const rawCandidate = unwrapOmaTodoToolInput(tool.rawInput);
  const recRaw = parseTodoInputRecord(rawCandidate);
  if (recRaw && Object.keys(recRaw).length > 0) return rawCandidate;
  const argsCandidate = unwrapOmaTodoToolInput(tool.args);
  const recArgs = parseTodoInputRecord(argsCandidate);
  if (recArgs && Object.keys(recArgs).length > 0) return argsCandidate;
  return rawCandidate ?? argsCandidate;
}

function scoreTodoSnapshotMatch(
  snap: { readonly rawOp?: string; readonly argsKey?: string; readonly isError: boolean },
  tool: ToolCallItem,
): number {
  if (!snap.isError && tool.acpStatus === 'failed') return 0;
  const toolRaw = getEffectiveTodoToolRawInput(tool);
  const toolArgsKey = canonicalTodoArgsKey(toolRaw);
  if (snap.argsKey !== undefined && toolArgsKey !== undefined) {
    return snap.argsKey === toolArgsKey ? 2 : 0;
  }
  const toolRawOp = extractRawTodoOp(toolRaw);
  if (snap.rawOp !== undefined && toolRawOp !== undefined) {
    return snap.rawOp === toolRawOp ? 1 : 0;
  }
  return 0;
}

function normalizeTodoOpName(rawArgs: unknown): TodoOp {
  const raw = extractRawTodoOp(rawArgs);
  return raw && (raw === 'view' || MUTATING_TODO_OPS.has(raw)) ? (raw as TodoOp) : 'view';
}

function mergeDistinctDiagnosticText(primary: string, secondary: string): string {
  const a = primary.trim();
  const b = secondary.trim();
  if (!b || a.includes(b)) return a;
  if (!a || b.includes(a)) return b;
  return `${a}\n${b}`;
}

// ---------------------------------------------------------------------------
// Data Models
// ---------------------------------------------------------------------------

export interface AttachmentItem {
  readonly id: string;
  readonly kind: 'image' | 'file' | 'paste';
  readonly name: string;
  readonly mime?: string;
  readonly ext?: string;
  readonly size?: number;
  readonly width?: number;
  readonly height?: number;
  /** TSP blob id returned by `session.blob(...)` for images. */
  readonly blobId?: string;
  /** Base64 payload for ACP image content block. */
  readonly base64Data?: string;
  /** Workspace-relative or absolute path for `@file` attachments. */
  readonly path?: string;
  /** RFC 8089 `file:///` URI for ACP `resource` / `resource_link`. */
  readonly uri?: string;
  /** Full normalized text for collapsed `paste` chips. */
  readonly pastedText?: string;
  readonly lineCount?: number;
  readonly state?: 'loading' | 'ready' | 'error';
  readonly progress?: number;
}

export interface UserMessageItem {
  readonly id: string;
  text: string;
  readonly timestamp: number;
  /** Full epoch millisecond timestamp for `hour12` formatting & hover tooltips. */
  readonly createdAt: number;
  readonly timeLabel: string;
  attachments: AttachmentItem[];
}

export interface ThoughtBlock {
  readonly id: string;
  text: string;
  messageId?: string;
  status: 'running' | 'done';
  readonly startedAt: number;
  endedAt?: number;
  /** Total elapsed reasoning duration in milliseconds (`endedAt - startedAt`). */
  tookMs?: number;
  /** True when reconstructed during `session/load` replay where wall-clock duration is unknown. */
  readonly replayed?: boolean;
  open: boolean;
  userToggled: boolean;
}

export interface ToolDiffItem {
  readonly path: string;
  readonly oldText?: string | null;
  readonly newText?: string;
  readonly patchText?: string;
  readonly isSnippet?: boolean;
}

export type TspToolTargetKind = 'command' | 'path' | 'pattern' | 'query' | 'text';

export interface ToolCallItem {
  readonly toolCallId: string;
  acpStatus: ToolCallStatus;
  status: TspToolStatus;
  kind?: ToolCallKind | (string & {});
  rawName?: string;
  /** Mapped TSP `<tool name>` (e.g. bash, read, edit, search, web). */
  displayName: string;
  /** Mapped TSP `<tool targetKind>`. */
  targetKind: TspToolTargetKind;
  title: string;
  target?: string;
  /** Short human-readable intent label (e.g. `toolSummary` / `_intent`) shown in `<tool intent>`. */
  intent?: string;
  args?: Record<string, unknown>;
  rawInput?: unknown;
  rawOutput?: unknown;
  exitCode?: number;
  timedOut?: boolean;
  outputText: string;
  /** Accumulated output text strictly from `failed` status updates onward. */
  failureOutputText?: string;
  diffs: ToolDiffItem[];
  locations: ToolCallLocation[];
  readonly startedAt: number;
  endedAt?: number;
  tookMs?: number;
  /** True when reconstructed during `session/load` replay. */
  readonly replayed?: boolean;
  /** Monotonic event sequence assigned when this tool call is first created. */
  readonly eventSeq: number;
  collapsed: boolean;
  userToggled?: boolean;
  awaitingPermission: boolean;
  permissionRequestId?: JsonRpcId;
  ask?: MappedPermissionOptions['ask'];
  approved?: 'once' | 'always' | 'denied';
  autoReview?: AutoReviewMetadata;
  cancelled: boolean;
  /** Authoritative task ID when promoted/handed off to a background task. */
  backgroundTaskId?: string;
  /** True while actively tracked as a running background task. */
  backgroundRunning?: boolean;
  /** True when the tool call targets oma's embedded `oma_todo` MCP tool. */
  isOmaTodo?: boolean;
  /** Authoritative structured snapshot captured from oma's embedded `todo` MCP tool. */
  todoSnapshot?: {
    readonly phases: readonly TodoPhase[];
    readonly op: TodoOp;
    readonly isError: boolean;
    readonly text: string;
  };
  /** Optional TSP blob ID for generated image rendering inside `image` tool cards. */
  imageBlobId?: string;
  /** True when the tool call targets agy's native `update_steps` tool. */
  isUpdateSteps?: boolean;
  /** Structured checklist entries captured from a native `update_steps` tool call. */
  updateStepsEntries?: readonly PlanItemState[];
}

export type SubagentTspStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'failed'
  | 'aborted'
  | 'idle'
  | 'parked';

export interface SubagentEntry {
  readonly id: string;
  readonly toolCallId: string;
  readonly kind: 'swarm' | 'subagent';
  name: string;
  agentType?: string;
  action?: string;
  task?: string;
  model?: string;
  workspace?: string;
  conversationId?: string;
  status: SubagentTspStatus;
  readonly startedAt: number;
  endedAt?: number;
  outputPreview?: string;
  collapsed?: boolean;
}

export interface AssistantSegment {
  readonly id: string;
  text: string;
  messageId?: string;
  readonly startedAt?: number;
  updatedAt?: number;
}

export interface NoticeItem {
  readonly id: string;
  readonly kind: 'compaction' | 'notice';
  level: 'info' | 'warning' | 'error';
  status?: string;
  text: string;
  summaryText: string;
  collapsed: boolean;
  readonly timestamp: number;
  checkpointStepIndex?: number;
}

export interface VisibleTranscriptSlice {
  readonly turns: readonly TranscriptTurn[];
  readonly hiddenCompactedTurnCount: number;
  readonly totalCompactedTurnCount: number;
  readonly hasCompactedHistory: boolean;
  readonly compactedHistoryExpanded: boolean;
}

export interface CompactionStatusSummary {
  readonly completedCount: number;
  readonly isCompacting: boolean;
}

export function isCompactionNoticeCompleted(notice: NoticeItem): boolean {
  const st = (notice.status ?? '').trim().toLowerCase();
  if (st === 'error' || st === 'failed' || st === 'cancelled' || st === 'canceled') {
    return false;
  }
  return (
    st === 'done' ||
    st === 'completed' ||
    st === 'complete' ||
    st === 'finished' ||
    st === 'success' ||
    (st === '' && !/in progress|compacting|starting|pending/i.test(notice.text))
  );
}

export function isCompactionNoticeInProgress(notice: NoticeItem): boolean {
  const st = (notice.status ?? '').trim().toLowerCase();
  if (st === 'error' || st === 'failed' || st === 'cancelled' || st === 'canceled') {
    return false;
  }
  return !isCompactionNoticeCompleted(notice);
}

export interface PlanItemState {
  readonly id: string;
  readonly text: string;
  readonly priority?: PlanEntryPriority;
  readonly note?: string;
  readonly status: TspChecklistStatus;
}

export interface PlanPhaseState {
  readonly id: string;
  readonly title: string;
  readonly items: readonly PlanItemState[];
  readonly collapsed?: boolean;
}

export interface PlanState {
  readonly entries: readonly PlanItemState[];
  readonly phases?: readonly PlanPhaseState[];
  readonly source?: 'acp' | 'todo_tool';
  readonly updatedAt: number;
}

export interface QuestionChoiceItem {
  readonly value: string;
  readonly label?: string;
  readonly detail?: string;
}

export interface QuestionItem {
  readonly id: string;
  readonly prompt: string;
  readonly description?: string;
  readonly fieldType: 'single' | 'multi' | 'boolean' | 'text' | 'number';
  readonly choices?: readonly QuestionChoiceItem[];
  readonly multi: boolean;
  readonly other: boolean | { readonly placeholder?: string };
  /** Paired free-text schema property key (e.g. `q1_other` from `agy acp`) merged into this choice question's Other input. */
  readonly writeInFieldId?: string;
  readonly required: boolean;
  readonly rawSchema?: JsonSchemaProperty;
}

export interface ActiveQuestionCard {
  readonly requestId: JsonRpcId;
  readonly mode: 'form' | 'url';
  readonly message?: string;
  readonly url?: string;
  readonly items: readonly QuestionItem[];
  step: number;
  answers: Record<string, string | string[]>;
  otherDrafts: Record<string, string>;
  /** Question id whose `<id>.other` input currently holds focus, or null. */
  focusedOtherId: string | null;
  readonly createdAt: number;
  readonly resolve: (result: ElicitationCreateResult) => void;
}

export type TurnTimelineRef =
  | { readonly kind: 'thought'; readonly id: string }
  | { readonly kind: 'tool'; readonly id: string }
  | { readonly kind: 'assistant'; readonly id: string }
  | { readonly kind: 'notice'; readonly id: string }
  | { readonly kind: 'receipt'; readonly id: string }
  | { readonly kind: 'sent'; readonly id: string }
  | { readonly kind: 'irc'; readonly id: string }
  | { readonly kind: 'ask-fold'; readonly id: string };

export interface AnsweredQuestionItem {
  readonly id: string;
  readonly prompt: string;
  readonly answer: string;
  readonly note?: string;
  readonly at: number;
  collapsed: boolean;
}

export interface FleetReceiptRecord {
  readonly id: string;
  readonly ref: string;
  readonly name: string;
  readonly status: 'done' | 'failed' | 'stopped';
  readonly verb: string;
  readonly meta?: string;
  readonly line?: string;
  readonly openable: boolean;
  readonly retryable: boolean;
  readonly at: number;
}

export interface FleetSentRecord {
  readonly id: string;
  readonly ref: string;
  readonly to: string;
  readonly text: string;
  readonly at: number;
}

export interface IrcMessageRecord {
  readonly id: string;
  readonly direction: 'in' | 'out' | 'relay';
  readonly from: string;
  readonly to?: string;
  readonly text: string;
  readonly at: number;
  readonly replayed?: boolean;
  collapsed: boolean;
}

export interface TranscriptAnnotation {
  readonly id: string;
  readonly quote: string;
  readonly at: number;
  readonly note: string;
}

/**
 * Per-turn token & latency telemetry aligned with `omp`'s dual-row usage layout:
 * - Row 1 (`omp.usage.turn`): `HH:MM · in X · out Y [· cache Z] [· ttft Ts] · <rate unit="tok/s" />`
 * - Row 2 (`omp.turn.usage`): `[copy] · {elapsed} · {totalTok} tok [· $cost] this turn`
 *
 * Timing fields (`ttftMs`, `lastStepDurationMs`, `tps`, `turnElapsedMs`) stay `undefined`
 * on reconstructed `/resume` turns when real wall-clock timings are unavailable.
 */
export interface TurnTelemetry {
  readonly timestampMs: number;
  readonly stepInputTokens: number;
  readonly stepCacheReadTokens: number;
  readonly stepOutputTokens: number;
  readonly turnInputTokens: number;
  readonly turnCacheReadTokens: number;
  readonly turnOutputTokens: number;
  readonly costUsd?: number;
  readonly ttftMs?: number;
  readonly lastStepDurationMs?: number;
  readonly tps?: number;
  readonly turnElapsedMs?: number;
  readonly transcriptRecordCount?: number;
  readonly sessionOutputBaseline?: number;
}

/**
 * Per-request telemetry captured at each intermediate tool-calling step so
 * `omp.usage.turn` / `omp.usage` renders live right after each step completes
 * and folds cleanly inside Tern's work block once the next step starts.
 */
export interface StepTelemetry {
  readonly stepOrdinal: number;
  readonly anchorToolCallId: string;
  readonly timestampMs: number;
  readonly stepInputTokens: number;
  readonly stepCacheReadTokens: number;
  readonly stepOutputTokens: number;
  readonly ttftMs?: number;
  readonly stepDurationMs?: number;
  readonly tps?: number;
  readonly syncedFromTranscript?: boolean;
}

export interface TranscriptTurn {
  readonly index: number;
  /** Full TSP node ID: `main.turn-<index>`. */
  readonly nodeId: string;
  user?: UserMessageItem;
  readonly timeline: TurnTimelineRef[];
  readonly thoughts: ThoughtBlock[];
  readonly toolCalls: ToolCallItem[];
  readonly agents: SubagentEntry[];
  readonly assistantSegments: AssistantSegment[];
  readonly notices: NoticeItem[];
  answeredQuestions?: AnsweredQuestionItem[];
  fleetReceipts?: FleetReceiptRecord[];
  fleetSent?: FleetSentRecord[];
  ircMessages?: IrcMessageRecord[];
  annotations?: TranscriptAnnotation[];
  rewound?: boolean;
  recovered?: boolean;
  branched?: boolean;
  /** Concatenated assistant reply text for `/copy` and session preview summaries. */
  assistantText: string;
  /** Latest step-keyed `messageId` emitted by `agy 1.5.28+` for per-turn `session/fork`. */
  forkMessageId?: string;
  status: 'streaming' | 'done' | 'cancelled' | 'error';
  stopReason?: StopReason;
  errorMessage?: string;
  readonly startedAt: number;
  /** Full epoch millisecond timestamp when this turn was created. */
  readonly createdAt: number;
  endedAt?: number;
  /** Per-turn token & latency telemetry aligned with `omp`'s dual-row usage layout. */
  telemetry?: TurnTelemetry;
  /** Per-request telemetry rows anchored to each intermediate tool step. */
  stepTelemetries?: StepTelemetry[];
  /** True when reconstructed during `session/load` replay where original turn duration is unknown. */
  readonly replayed?: boolean;
  /** Replayed `<system-reminder>` todo phases checkpoint attached to this historical turn. */
  replayedUserTodoPhases?: TodoPhase[];
  /** Replay sequence of `replayedUserTodoPhases` for plan ownership comparison. */
  replayedUserTodoSeq?: number;
  /** Monotonic per-turn mutation counter used for reliable view-level memo invalidation. */
  revision: number;
  /** Marked via `surface.settle('main.turn-<index>')`. */
  settled: boolean;
  /** Marked when Tern drops this node via `GoneEvent`. */
  evicted: boolean;
}

export interface PreviewMessageSummary {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export type BackgroundJobType = 'bash' | 'schedule' | 'workflow' | 'task';

export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface BackgroundJobItem {
  readonly id: string;
  readonly toolCallId: string;
  readonly taskId?: string;
  readonly type: BackgroundJobType;
  readonly status: BackgroundJobStatus;
  readonly label: string;
  readonly command?: string;
  readonly title?: string;
  readonly outputText: string;
  readonly exitCode?: number;
  readonly isDaemon?: boolean;
  /** True for real detached/async background tasks (`_detachedBgTasks`, background/schedule/workflow, or promoted long-running tools). */
  readonly isDetached?: boolean;
  /** True when the originating turn or tool was reconstructed during `session/load` replay. */
  readonly replayed?: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly tookMs?: number;
  readonly turnIndex: number;
  /** Defined for subagent/swarm jobs so HUD `jobs` pill excludes them (`agentId === undefined`) per `omp`. */
  readonly agentId?: string;
  readonly agentKind?: 'swarm' | 'subagent';
  readonly agentType?: string;
  readonly model?: string;
  readonly workspace?: string;
  readonly conversationId?: string;
}

export interface BackgroundJobsSnapshot {
  /** Currently running jobs (both non-agent jobs and subagent/swarm jobs), newest first. */
  readonly running: readonly BackgroundJobItem[];
  /** Recently settled jobs (capped to 30 most recent), newest first. */
  readonly recent: readonly BackgroundJobItem[];
  /** Combined list (`[...running, ...recent]`) for `/jobs` master list. */
  readonly all: readonly BackgroundJobItem[];
  /** Running non-agent jobs (`agentId === undefined`) counted by HUD `jobs` segment. */
  readonly runningJobCount: number;
  /** Running non-blocking daemon jobs included in `runningJobCount`. */
  readonly runningDaemonCount: number;
  /** Running non-swarm subagent count (`invoke_subagent`) tracked in transcript. */
  readonly runningSubagentCount: number;
  /** Running swarm entries tracked in transcript. */
  readonly runningSwarmAgentCount: number;
  /** Total running subagent + swarm entries tracked in transcript. */
  readonly runningAgentCount: number;
  /** Total inspectable subagent + swarm entries tracked in transcript. */
  readonly inspectableAgentCount: number;
  /** Running detached background tasks that continue after `end_turn` (async bash, subagent, schedule, workflow). */
  readonly detachedTaskCount: number;
  /** True when any running tool call, subagent, or non-daemon detached background task is still active. */
  readonly hasActiveBackgroundTasks: boolean;
  /** Concise single-line summaries for running non-agent jobs (used in HUD `jobs` tooltip). */
  readonly runningJobSummaries: readonly string[];
  /** Concise single-line summaries for running non-swarm subagents (used in HUD `agents` tooltip). */
  readonly runningSubagentSummaries: readonly string[];
  /** Concise display names for running non-swarm subagents (used in composer status bar/placeholder). */
  readonly runningSubagentNames: readonly string[];
}

export interface DetachedBackgroundTask {
  readonly id: string;
  readonly toolCallId: string;
  readonly taskId?: string;
  readonly conversationId?: string;
  readonly type: BackgroundJobType;
  readonly scheduleKind?: 'timer' | 'cron';
  readonly label: string;
  readonly command?: string;
  title?: string;
  readonly agentKind?: 'subagent';
  readonly agentType?: string;
  readonly model?: string;
  readonly workspace?: string;
  isDaemon?: boolean;
  readonly startedAt: number;
  readonly turnIndex: number;
  status: BackgroundJobStatus;
  endedAt?: number;
  outputText: string;
  /** True when created from an ACP tool call still `in_progress` at `end_turn` (settles on `tool_call_update`). */
  readonly awaitingToolCompletion?: boolean;
}

export type ContextBreakdownCategory = 'user' | 'assistant' | 'thought' | 'tool';

export interface ContextCategoryEstimate {
  readonly category: ContextBreakdownCategory;
  readonly chars: number;
  readonly estimatedTokens: number;
  /** Share of total estimated tokens (`0..100`). */
  readonly sharePercent: number;
}

export interface ContextBreakdown {
  readonly categories: readonly ContextCategoryEstimate[];
  readonly totalChars: number;
  readonly totalEstimatedTokens: number;
  readonly turnCount: number;
  readonly userChars: number;
  readonly assistantChars: number;
  readonly thoughtChars: number;
  readonly toolChars: number;
  readonly reportedUsedTokens?: number;
  readonly contextWindowSize?: number;
  readonly usedPercent?: number;
}

export interface ApplySessionUpdateOptions {
  readonly autoCollapseThought?: boolean;
  readonly isReplaying?: boolean;
  readonly showThinking?: boolean;
  readonly expandAllTools?: boolean;
}

type PlanTimelineEvent =
  | {
      readonly phaseRank: 0 | 2;
      readonly seq: number;
      readonly kind: 'direct_plan';
      readonly op: 'set' | 'clear' | 'remove';
      readonly entries: readonly PlanItemState[];
      readonly updatedAt: number;
    }
  | {
      readonly phaseRank: 0 | 1 | 2;
      readonly seq: number;
      readonly kind: 'todo_mutation';
      readonly source: 'todo_tool' | 'user';
      readonly phases: readonly TodoPhase[];
      readonly updatedAt: number;
      readonly isRestoredAnchor?: boolean;
    }
  | {
      readonly phaseRank: 0 | 2;
      readonly seq: number;
      readonly kind: 'update_steps';
      readonly entries: readonly PlanItemState[];
      readonly turn: TranscriptTurn;
      readonly updatedAt: number;
    };

export interface TranscriptUpdateOutcome {
  readonly handled: boolean;
  readonly unknownUpdateType?: string;
  readonly availableCommands?: readonly AvailableCommand[];
  readonly usage?: {
    readonly used: number;
    readonly size: number;
    readonly cost?: { readonly amount: number; readonly currency: string };
  };
  readonly currentModeId?: string;
  readonly configOptions?: readonly ConfigOption[];
  readonly sessionInfo?: {
    readonly title?: string | null;
    readonly updatedAt?: string | null;
  };
}

// ---------------------------------------------------------------------------
// Helpers: Tool Mapping, Diff Extraction, Subagent/Swarm Parsing, Questions
// ---------------------------------------------------------------------------

export function formatTurnTime(timestamp: number, hour12 = false): string {
  const d = new Date(timestamp);
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (hour12) {
    const rawHours = d.getHours();
    const suffix = rawHours >= 12 ? 'PM' : 'AM';
    const h12 = rawHours % 12 || 12;
    return `${h12}:${mm} ${suffix}`;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatFullLocalTime(timestamp: number, hour12 = false): string {
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (hour12) {
    const rawHours = d.getHours();
    const suffix = rawHours >= 12 ? 'PM' : 'AM';
    const h12 = rawHours % 12 || 12;
    return `${year}-${month}-${day} ${h12}:${mm}:${ss} ${suffix}`;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  return `${year}-${month}-${day} ${hh}:${mm}:${ss}`;
}

function formatTimeLabel(timestamp: number): string {
  return formatTurnTime(timestamp, false);
}

function isUpdateStepsToolName(rawName?: string, title?: string): boolean {
  const n = rawName?.trim().toLowerCase() ?? '';
  if (n === 'update_steps' || n === 'default_api:update_steps') {
    return true;
  }
  const t = title?.trim().toLowerCase() ?? '';
  return (
    t === 'update_steps' ||
    t === 'run update_steps' ||
    t === 'default_api:update_steps' ||
    t === 'run default_api:update_steps'
  );
}

/**
 * Estimate token count from raw text using a lightweight CJK-aware heuristic
 * (~4 chars/token for ASCII, ~1.5 chars/token for non-ASCII / CJK).
 */
export function estimateTokensFromText(text: string): number {
  if (!text || text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) {
      ascii++;
    } else {
      nonAscii++;
    }
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 1.5));
}

export function cleanRunCommandOutput(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n/g, '\n');
  text = text.replace(/^(?:Command exited with code -?\d+(?:\s*\([^)]*\))?\.?\n+)/i, '');
  text = text.replace(/^Command output:\n+/i, '');
  const trimmed = text.trim();
  if (/^no output from the command\.?$/i.test(trimmed)) {
    return '';
  }
  return text;
}

export function unwrapCallMcpToolFields(
  rawName: string | undefined,
  args: unknown,
  rawInput: unknown,
): { readonly canonicalName?: string; readonly unwrappedArgs?: unknown } {
  const baseName = rawName?.trim().toLowerCase().replace(/^default_api:/, '');
  if (baseName !== 'call_mcp_tool') return {};
  const inputRec = parseToolInputRecord(args) ?? parseToolInputRecord(rawInput);
  if (!inputRec) return {};
  const serverName = firstStringField(inputRec, ['ServerName', 'serverName', 'server_name']);
  const toolName = firstStringField(inputRec, ['ToolName', 'toolName', 'tool_name']);
  const rawArgs = inputRec['Arguments'] ?? inputRec['arguments'];
  const unwrappedArgs =
    typeof rawArgs === 'string' ? (parseToolInputRecord(rawArgs) ?? rawArgs) : rawArgs;
  const canonicalName =
    serverName && toolName ? `mcp__${serverName}__${toolName}` : undefined;
  return {
    ...(canonicalName ? { canonicalName } : {}),
    ...(unwrappedArgs !== undefined ? { unwrappedArgs } : {}),
  };
}

export function extractWriteContentFromInput(
  rawInput: unknown,
  args?: Readonly<Record<string, unknown>>,
): string | undefined {
  const rec = parseToolInputRecord(rawInput) ?? (args ? asRecord(args) : null);
  if (!rec) return undefined;
  for (const key of ['Content', 'content', 'CodeContent']) {
    const val = rec[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

export function buildSnippetDiffsFromEditInput(
  tool: Pick<ToolCallItem, 'rawInput' | 'args' | 'target'>,
): ToolDiffItem[] {
  const rec = parseToolInputRecord(tool.rawInput) ?? (tool.args ? asRecord(tool.args) : null);
  if (!rec) return [];
  const filePath =
    firstStringField(rec, ['Path', 'TargetFile', 'file_path', 'path']) ??
    tool.target?.trim() ??
    '';

  const makeItem = (entry: Record<string, unknown>): ToolDiffItem | null => {
    const oldVal = entry['Target'] ?? entry['TargetContent'] ?? entry['old_string'];
    const newVal = entry['Replacement'] ?? entry['ReplacementContent'] ?? entry['new_string'];
    if (typeof oldVal !== 'string' || typeof newVal !== 'string') return null;
    if (oldVal === newVal) return null;
    return {
      path: filePath,
      oldText: oldVal,
      newText: newVal,
      isSnippet: true,
    };
  };

  const editsRaw = rec['Edits'] ?? rec['edits'] ?? rec['ReplacementChunks'];
  if (Array.isArray(editsRaw)) {
    const out: ToolDiffItem[] = [];
    for (const item of editsRaw) {
      const entry = asRecord(item);
      if (!entry) continue;
      const diff = makeItem(entry);
      if (diff) out.push(diff);
    }
    return out;
  }

  const single = makeItem(rec);
  return single ? [single] : [];
}

export function mapToolDisplayMeta(
  kind?: string,
  rawName?: string,
): { displayName: string; targetKind: TspToolTargetKind } {
  if (isOmaTodoToolName(rawName) || isUpdateStepsToolName(rawName)) {
    return { displayName: 'todo', targetKind: 'text' };
  }

  const k = kind?.toLowerCase();
  const n = rawName?.trim().toLowerCase();
  const baseName = n?.replace(/^default_api:/, '');
  if (baseName === 'invoke_subagent' || baseName === 'subagent') {
    return { displayName: 'task', targetKind: 'text' };
  }
  if (baseName === 'write_file' || baseName === 'write_to_file' || baseName === 'write') {
    return { displayName: 'write', targetKind: 'path' };
  }
  if (baseName === 'manage_task') {
    return { displayName: 'proc', targetKind: 'text' };
  }
  if (baseName === 'send_message' || baseName === 'manage_subagents') {
    return { displayName: 'agent_control', targetKind: 'text' };
  }
  if (baseName === 'define_subagent') {
    return { displayName: 'define_subagent', targetKind: 'text' };
  }
  if (baseName === 'generate_image' || baseName === 'image_generator') {
    return { displayName: 'image', targetKind: 'text' };
  }
  if (baseName === 'search_web') {
    return { displayName: 'web_search', targetKind: 'query' };
  }
  if (baseName === 'exit_plan_mode') {
    return { displayName: 'plan_mode', targetKind: 'text' };
  }
  if (baseName === 'list_resources') {
    return { displayName: 'resources', targetKind: 'text' };
  }
  if (baseName === 'read_resource') {
    return { displayName: 'resource', targetKind: 'text' };
  }

  // Priority 1: ACP standard `kind` (DESIGN.md 4.5.1)
  if (k === 'execute') return { displayName: 'bash', targetKind: 'command' };
  if (k === 'read') return { displayName: 'read', targetKind: 'path' };
  if (k === 'edit' || k === 'delete' || k === 'move') {
    return { displayName: 'edit', targetKind: 'path' };
  }
  if (k === 'search') return { displayName: 'search', targetKind: 'query' };
  if (k === 'fetch') return { displayName: 'web', targetKind: 'text' };

  // Priority 2: tool `name` fallback
  if (n) {
    if (n === 'run_command' || n === 'bash' || n === 'shell' || n === 'exec') {
      return { displayName: 'bash', targetKind: 'command' };
    }
    if (n === 'read_file' || n === 'view_file' || n === 'list_dir') {
      return { displayName: 'read', targetKind: 'path' };
    }
    if (n === 'edit_file' || n === 'write_file' || n === 'replace_file_content') {
      return { displayName: 'edit', targetKind: 'path' };
    }
    if (n.includes('search') || n.includes('grep') || n.includes('find')) {
      return { displayName: 'search', targetKind: 'query' };
    }
    if (n.includes('fetch') || n.includes('web') || n.includes('url')) {
      return { displayName: 'web', targetKind: 'text' };
    }
    return { displayName: rawName ?? 'tool', targetKind: 'text' };
  }

  return { displayName: kind || 'tool', targetKind: 'text' };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parseToolInputRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      return asRecord(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

function getToolInputRecord(
  tool: Pick<ToolCallFields, 'args' | 'rawInput'>,
): Record<string, unknown> | null {
  const argsRec = parseToolInputRecord(tool.args);
  if (argsRec && Object.keys(argsRec).length > 0) return argsRec;
  const rawRec = parseToolInputRecord(tool.rawInput);
  if (rawRec && Object.keys(rawRec).length > 0) return rawRec;
  return argsRec ?? rawRec;
}

function firstStringField(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return undefined;
}

function extractToolTarget(
  fields: Pick<ToolCallFields, 'title' | 'args' | 'rawInput' | 'locations'>,
  targetKind: TspToolTargetKind,
): string | undefined {
  const inputRec = asRecord(fields.args) ?? asRecord(fields.rawInput);

  if (targetKind === 'command') {
    const cmd = firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']);
    if (cmd) return cmd;
  }

  if (targetKind === 'path') {
    const locPath = fields.locations?.[0]?.path;
    if (locPath) return normalizeDisplayPath(locPath);
    const p = firstStringField(inputRec, ['Path', 'path', 'file', 'filePath', 'AbsolutePath', 'TargetFile']);
    if (p) return normalizeDisplayPath(p);
  }

  if (targetKind === 'query') {
    const q = firstStringField(inputRec, ['query', 'Query', 'pattern', 'Pattern', 'regex']);
    if (q) return q;
  }

  if (targetKind === 'text') {
    const u = firstStringField(inputRec, ['url', 'Url', 'uri', 'query', 'prompt']);
    if (u) return u;
  }

  if (fields.locations?.[0]?.path) {
    return normalizeDisplayPath(fields.locations[0].path);
  }

  return undefined;
}

function extractToolIntent(
  fields: Pick<ToolCallFields, 'args' | 'rawInput'>,
  title?: string,
  target?: string,
): string | undefined {
  const inputRec = asRecord(fields.args) ?? asRecord(fields.rawInput);
  const raw = firstStringField(inputRec, [
    'toolSummary',
    'ToolSummary',
    '_intent',
    'intent',
    'Intent',
    'Description',
    'description',
  ]);
  if (!raw) return undefined;
  const cleaned = collapseSingleLine(raw, 72);
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (title && lower === title.trim().toLowerCase()) return undefined;
  if (target && lower === target.trim().toLowerCase()) return undefined;
  return cleaned;
}

function extractDiffItems(content: readonly ToolCallContent[] | undefined): ToolDiffItem[] {
  if (!content || content.length === 0) return [];
  const diffs: ToolDiffItem[] = [];
  for (const item of content) {
    if (item.type === 'diff') {
      const diffItem = item as ToolCallDiffContent;
      diffs.push({
        path: normalizeDisplayPath(diffItem.path),
        ...(diffItem.oldText !== undefined ? { oldText: diffItem.oldText } : {}),
        ...(diffItem.newText !== undefined ? { newText: diffItem.newText } : {}),
        ...(diffItem.patch?.text !== undefined ? { patchText: diffItem.patch.text } : {}),
      });
    }
  }
  return diffs;
}

function extractToolContentText(content: readonly ToolCallContent[] | undefined): string {
  if (!content || content.length === 0) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (item.type === 'content') {
      const txt = extractContentText(item.content);
      if (txt.length > 0) parts.push(txt);
    }
  }
  return parts.join('\n');
}

const TOOL_TIMESTAMPS_RE =
  /^Created At:\s*([^\r\n]+)\r?\nCompleted At:\s*([^\r\n]+)(?:\r?\n|$)/;

/**
 * Extract real wall-clock tool execution duration from `agy` tool output headers
 * (`Created At: <ISO>\nCompleted At: <ISO>`), useful when replaying historical sessions.
 */
export function extractToolDurationFromOutput(outputText: string): number | undefined {
  if (!outputText || !outputText.startsWith('Created At:')) return undefined;
  const match = TOOL_TIMESTAMPS_RE.exec(outputText);
  if (!match?.[1] || !match[2]) return undefined;
  const createdMs = Date.parse(match[1].trim());
  const completedMs = Date.parse(match[2].trim());
  if (!Number.isFinite(createdMs) || !Number.isFinite(completedMs)) return undefined;
  const delta = completedMs - createdMs;
  if (delta < 0 || delta > 24 * 60 * 60 * 1000) return undefined;
  return delta;
}

/**
 * Extract leading `agy` shell summary status (`Command exited with code N` or
 * `Command timed out`) after optional `Created At:` / `Completed At:` headers.
 */
export function extractLeadingBashExitStatus(outputText: string): {
  readonly exitCode?: number;
  readonly timedOut?: boolean;
} {
  if (!outputText) return {};
  const lines = outputText.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:Created|Completed)\s+At:/i.test(trimmed)) continue;
    const exitMatch = /^Command\s+exited\s+with\s+code\s+(-?\d+)\b/i.exec(trimmed);
    if (exitMatch?.[1]) {
      const code = Number(exitMatch[1]);
      return Number.isFinite(code) ? { exitCode: code } : {};
    }
    if (/^Command\s+timed\s+out\b/i.test(trimmed)) {
      return { timedOut: true };
    }
    return {};
  }
  return {};
}

function mapToolStatusToAgentStatus(status: TspToolStatus): SubagentTspStatus {
  switch (status) {
    case 'pending':
    case 'ask':
      return 'pending';
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'error':
      return 'failed';
    case 'cancelled':
      return 'aborted';
  }
}

const MAX_RECENT_BACKGROUND_JOBS = 30;

const BASH_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'command_status',
  'send_command_input',
]);

const MCP_COMMAND_TOOL_NAMES = new Set([
  'exec',
  'exec_many',
  'run_command',
  'bash',
  'shell',
  'command',
  'job_start',
  'command_status',
  'send_command_input',
]);

const COMPOUND_TOOL_NAME_RE =
  /^([A-Za-z0-9_-]+(?:(?::\s*|\/|\.|__)([A-Za-z0-9_-]+))+)(?:\s|$|\()/;

function classifyMcpCommandToken(token: string | undefined): BackgroundJobType | null {
  if (!token) return null;
  const lower = token.trim().toLowerCase();
  if (!lower || !MCP_COMMAND_TOOL_NAMES.has(lower)) return null;
  return lower === 'job_start' ? 'task' : 'bash';
}

export function collapseSingleLine(text: string, maxLen = 96): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1).trimEnd()}…`;
}

const GENERIC_SUBAGENT_TITLE_NAMES = new Set([
  'invoke_subagent',
  'run invoke_subagent',
  'default_api:invoke_subagent',
  'run default_api:invoke_subagent',
  'subagent',
  'run subagent',
  'task',
  'tool',
  'other',
]);

function isManageSubagentsTool(
  tool: Pick<ToolCallItem, 'rawName' | 'title' | 'args' | 'rawInput'>,
): boolean {
  const rawName = (tool.rawName ?? '').trim().toLowerCase();
  const baseName = rawName.replace(/^default_api:/, '');
  const titleLower = tool.title.trim().toLowerCase();
  if (baseName === 'manage_subagents' || titleLower.includes('manage_subagents')) {
    return true;
  }
  const inputRec = getToolInputRecord(tool);
  if (!inputRec) return false;
  const action = firstStringField(inputRec, ['Action', 'action'])?.toLowerCase();
  const hasConvIds =
    Array.isArray(inputRec.ConversationIds) || Array.isArray(inputRec.conversationIds);
  return (
    hasConvIds &&
    (action === 'list' || action === 'kill' || action === 'kill_all')
  );
}

function isInvokeSubagentTool(
  tool: Pick<ToolCallItem, 'rawName' | 'title' | 'args' | 'rawInput'>,
): boolean {
  const rawName = (tool.rawName ?? '').trim().toLowerCase();
  const baseName = rawName.replace(/^default_api:/, '');
  const titleLower = tool.title.trim().toLowerCase();
  if (
    baseName === 'swarm' ||
    baseName === 'swarm_wait' ||
    baseName === 'define_subagent' ||
    baseName === 'manage_subagents' ||
    baseName === 'send_message' ||
    titleLower.startsWith('swarm') ||
    titleLower.includes('define_subagent') ||
    titleLower.includes('manage_subagents') ||
    titleLower.includes('send_message')
  ) {
    return false;
  }

  const inputRec = getToolInputRecord(tool);
  if (
    inputRec &&
    (inputRec.SystemPrompt !== undefined ||
      inputRec.systemPrompt !== undefined ||
      inputRec.ConversationIds !== undefined ||
      inputRec.conversationIds !== undefined ||
      inputRec.Recipient !== undefined ||
      inputRec.recipient !== undefined)
  ) {
    return false;
  }

  if (
    baseName === 'invoke_subagent' ||
    baseName === 'subagent' ||
    titleLower.includes('invoke_subagent') ||
    /^(?:(?:run|invoke|launch|spawn|call)\s+)?subagent(?:\b|:)/.test(titleLower)
  ) {
    return true;
  }

  if (!inputRec) return false;
  const hasTypeName = Boolean(
    firstStringField(inputRec, ['TypeName', 'typeName', 'type_name', 'subagent_type', 'subagentType']),
  );
  const hasRole = Boolean(firstStringField(inputRec, ['Role', 'role']));
  const hasPromptOrTask = Boolean(
    firstStringField(inputRec, ['Prompt', 'prompt', 'Task', 'task']),
  );
  const hasExcluded =
    inputRec.CommandLine !== undefined ||
    inputRec.command !== undefined ||
    inputRec.CronExpression !== undefined ||
    inputRec.cronExpression !== undefined ||
    inputRec.DurationSeconds !== undefined ||
    inputRec.durationSeconds !== undefined ||
    inputRec.action !== undefined ||
    inputRec.Action !== undefined;
  return !hasExcluded && ((hasTypeName && (hasRole || hasPromptOrTask)) || (hasRole && hasPromptOrTask));
}

function isSwarmOrSubagentTool(tool: ToolCallItem): boolean {
  const rawName = (tool.rawName ?? '').trim().toLowerCase();
  const titleLower = tool.title.trim().toLowerCase();
  return rawName === 'swarm' || titleLower.startsWith('swarm') || isInvokeSubagentTool(tool);
}

function isScheduleTool(tool: ToolCallItem): boolean {
  const rawName = (tool.rawName ?? '').toLowerCase();
  const titleLower = tool.title.trim().toLowerCase();
  if (
    rawName === 'schedule' ||
    rawName.includes('schedule') ||
    titleLower === 'schedule' ||
    titleLower.startsWith('schedule') ||
    titleLower === 'run schedule'
  ) {
    return true;
  }
  const kindLower = (tool.kind ?? '').toLowerCase();
  if (kindLower === 'read' || kindLower === 'edit' || kindLower === 'delete' || kindLower === 'move') {
    return false;
  }
  const inputRec = getToolInputRecord(tool);
  if (!inputRec) return false;
  return (
    inputRec.DurationSeconds !== undefined ||
    inputRec.durationSeconds !== undefined ||
    typeof inputRec.CronExpression === 'string' ||
    typeof inputRec.cronExpression === 'string'
  );
}

function classifyNonAgentJobType(tool: ToolCallItem): BackgroundJobType | null {
  if (isSwarmOrSubagentTool(tool)) return null;

  const rawName = (tool.rawName ?? '').toLowerCase();
  const titleLower = tool.title.toLowerCase();
  const inputRec = asRecord(tool.args) ?? asRecord(tool.rawInput);

  if (
    tool.kind?.toLowerCase() === 'execute' ||
    tool.displayName.toLowerCase() === 'bash' ||
    BASH_TOOL_NAMES.has(rawName) ||
    titleLower === 'run_command' ||
    titleLower.startsWith('run_command') ||
    titleLower.includes('command_status')
  ) {
    return 'bash';
  }

  if (rawName === 'call_mcp_tool' || titleLower === 'call_mcp_tool' || titleLower.startsWith('call_mcp_tool')) {
    const mcpToolName = firstStringField(inputRec, ['ToolName', 'toolName', 'tool_name']);
    const mcpType = classifyMcpCommandToken(mcpToolName);
    if (mcpType) return mcpType;
  }

  if (/[:/._]/.test(rawName)) {
    const tokens = rawName.split(/[:/.\s]+|__/).filter(Boolean);
    const tailType = classifyMcpCommandToken(tokens[tokens.length - 1]);
    if (tailType) return tailType;
  }

  const compoundTitleMatch = COMPOUND_TOOL_NAME_RE.exec(tool.title.trim());
  if (compoundTitleMatch?.[2]) {
    const titleTailType = classifyMcpCommandToken(compoundTitleMatch[2]);
    if (titleTailType) return titleTailType;
  }

  if (isScheduleTool(tool)) {
    return 'schedule';
  }
  if (rawName === 'run_workflow' || rawName.includes('workflow') || titleLower.includes('run_workflow') || titleLower.startsWith('workflow')) {
    return 'workflow';
  }
  if (
    inputRec &&
    (typeof inputRec.CommandLine === 'string' ||
      inputRec.WaitMsBeforeAsync !== undefined ||
      inputRec.NotificationTimeoutSeconds !== undefined ||
      inputRec.notificationTimeoutSeconds !== undefined ||
      inputRec.IsDaemon !== undefined ||
      inputRec.isDaemon !== undefined)
  ) {
    return 'bash';
  }
  if (
    rawName === 'manage_task' ||
    rawName === 'background_task' ||
    rawName === 'task' ||
    titleLower === 'manage_task' ||
    titleLower.includes('manage_task')
  ) {
    return 'task';
  }
  return null;
}

function mapToolStatusToJobStatus(
  status: TspToolStatus,
  isActive: boolean,
): BackgroundJobStatus {
  if (isActive) return 'running';
  if (status === 'error') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'completed';
}

function mapAgentStatusToJobStatus(
  status: SubagentTspStatus,
  isActive: boolean,
): BackgroundJobStatus {
  if (isActive) return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'aborted') return 'cancelled';
  return 'completed';
}

const TERMINAL_BG_OUTPUT_RE =
  /\b(?:finished|completed|exited\s+with\s+code|killed|cancelled|canceled|stopped|terminated|not\s+running|no\s+longer\s+running)\b/i;

const AUTHORITATIVE_BG_RUNNING_RE =
  /(?:^|\n)\s*(?:Tool\s+is\s+running\s+as\s+a\s+background\s+task|Command\s+is\s+running\s+in\s+the\s+background|Workflow\s+running\s+in\s+the\s+background)\b/i;

const HEADER_BODY_CUTOFF_RE = /(?:^|\r?\n)\s*(?:Command\s+output|Log\s+output)\s*:/i;
const LEADING_COMPLETED_HEADER_RE =
  /^(?:\s*Created\s+At:[^\r\n]*\r?\n\s*Completed\s+At:|\s*Command\s+exited\s+with\s+code\s+-?\d+)/i;
const HEADER_EXITED_LINE_RE = /(?:^|\r?\n)\s*Command\s+exited\s+with\s+code\s+-?\d+/i;

const SYNC_ONLY_TOOL_NAMES = new Set([
  'manage_task',
  'command_status',
  'send_command_input',
  'exit_plan_mode',
  'ask_question',
  'read_file',
  'view_file',
  'list_dir',
  'edit_file',
  'write_file',
  'replace_file_content',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'todo',
  'mcp_oma_todo_todo',
]);

function isSynchronousMcpCommandTool(tool: ToolCallItem): boolean {
  const rawName = (tool.rawName ?? '').toLowerCase();
  const titleLower = tool.title.toLowerCase();
  const inputRec = asRecord(tool.args) ?? asRecord(tool.rawInput);

  if (
    rawName === 'call_mcp_tool' ||
    titleLower === 'call_mcp_tool' ||
    titleLower.startsWith('call_mcp_tool')
  ) {
    const mcpToolName = firstStringField(inputRec, ['ToolName', 'toolName', 'tool_name'])?.toLowerCase();
    return mcpToolName === 'exec' || mcpToolName === 'exec_many';
  }

  if (/[:/._]/.test(rawName)) {
    const tokens = rawName.split(/[:/.\s]+|__/).filter(Boolean);
    const tail = tokens[tokens.length - 1];
    if (tokens.length > 1 && (tail === 'exec' || tail === 'exec_many')) {
      return true;
    }
  }

  const compoundTitleMatch = COMPOUND_TOOL_NAME_RE.exec(tool.title.trim());
  if (compoundTitleMatch?.[2]) {
    const tail = compoundTitleMatch[2].toLowerCase();
    if (tail === 'exec' || tail === 'exec_many') {
      return true;
    }
  }

  return false;
}

/**
 * Strip `Task Description:` body and `Command output:` / `Log output:` tails before checking
 * status headers so command stdout or arguments never trigger terminal suppression or phantom
 * background-task promotion.
 */
function extractBackgroundHeaderText(outText: string): string {
  if (!outText) return '';
  const bodyIdx = outText.search(HEADER_BODY_CUTOFF_RE);
  const beforeBody = bodyIdx >= 0 ? outText.slice(0, bodyIdx) : outText;
  return beforeBody.replace(
    /(?:^|\r?\n)\s*Task\s+Description:\s*[\s\S]*?(?=(?:\r?\n\s*(?:Task\s+logs\s+are\s+available\s+at:|YOU\s+MUST\s+TAKE\s+ONE)|$))/gi,
    '',
  );
}

/**
 * Parses `IsDaemon` / `isDaemon` / `is_daemon` flags from either boolean or
 * stringified (`"true"` / `"\"true\""`) tool payloads.
 */
export function isDaemonFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const cleaned = value.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
  return cleaned === 'true';
}

function isToolDaemon(tool: ToolCallItem): boolean {
  const records = [asRecord(tool.args), asRecord(tool.rawInput), asRecord(tool.rawOutput)];
  for (const rec of records) {
    if (!rec) continue;
    if (isDaemonFlag(rec.IsDaemon ?? rec.isDaemon ?? rec.is_daemon)) {
      return true;
    }
  }
  const outText = tool.outputText || '';
  return /["']isDaemon["']\s*:\s*true\b|\bis_daemon\s*[:=]\s*true\b/i.test(outText);
}

const MANAGE_TASK_LIST_JSON_RE =
  /You\s+have\s+\d+\s+background\s+task\(s\)\s+currently\s+running:\s*(\[[\s\S]*\])/i;

function parseManageTaskListOutput(
  text: string,
): ReadonlyArray<{ readonly taskId: string; readonly isDaemon?: boolean; readonly description?: string }> | null {
  const match = MANAGE_TASK_LIST_JSON_RE.exec(text);
  if (!match?.[1]) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: Array<{ readonly taskId: string; readonly isDaemon?: boolean; readonly description?: string }> = [];
  for (const item of parsed) {
    const rec = asRecord(item);
    if (!rec) continue;
    const rawId = rec['taskId'] ?? rec['task_id'] ?? rec['TaskId'];
    const taskId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!taskId) continue;
    const isDaemon = isDaemonFlag(rec['isDaemon'] ?? rec['IsDaemon'] ?? rec['is_daemon']);
    const rawDesc = rec['description'] ?? rec['Description'] ?? rec['toolSummary'];
    const description = typeof rawDesc === 'string' && rawDesc.trim().length > 0 ? rawDesc.trim() : undefined;
    out.push({
      taskId,
      ...(isDaemon ? { isDaemon: true } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function matchesDescriptionFields(
  fields: readonly (string | undefined)[],
  description: string | undefined,
): boolean {
  if (!description) return false;
  const normDesc = description.replace(/\s+/g, ' ').trim().toLowerCase();
  if (normDesc.length === 0) return false;
  return fields
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.replace(/\s+/g, ' ').trim().toLowerCase())
    .some((f) => f === normDesc || f.includes(normDesc) || normDesc.includes(f));
}

function extractTaskIdFromTool(tool: ToolCallItem, textOverride?: string): string | undefined {
  const outRec = asRecord(tool.rawOutput);
  const directOut = firstStringField(outRec, ['taskId', 'task_id', 'TaskId', 'jobId', 'job_id', 'workflowId', 'workflow_id']);
  if (directOut) return directOut;

  const text = textOverride ?? extractBackgroundHeaderText(tool.outputText || '');
  const taskMatch =
    /\b(?:task[_\s-]?id|TaskId|job[_\s-]?id|workflow[_\s-]?id)\b\s*(?:is|=|:)\s*["'`]?([A-Za-z0-9._:/-]+)["'`]?/i.exec(
      text,
    );
  if (taskMatch?.[1]) return taskMatch[1].replace(/[.,;)]+$/, '');
  return undefined;
}

function extractConversationIdFromTool(tool: ToolCallItem): string | undefined {
  const outRec = parseToolInputRecord(tool.rawOutput);
  const directOut = firstStringField(outRec, [
    'conversationId',
    'conversation_id',
    'ConversationId',
    'subagentConversationId',
    'subagent_conversation_id',
    'agentConversationId',
    'agent_conversation_id',
  ]);
  if (directOut) return directOut;

  const text = tool.outputText || '';
  const match =
    /(?:["'`])?\b(?:conversation[_\s-]?id|conversationId|subagent[_\s-]?conversation[_\s-]?id)\b["'`]?\s*(?:is|=|:)\s*["'`]?([A-Za-z0-9._:-]+)["'`]?/i.exec(
      text,
    );
  if (match?.[1]) return match[1].replace(/[.,;)]+$/, '');
  if (tool.rawOutput !== undefined && !text) {
    try {
      const serialized = JSON.stringify(tool.rawOutput);
      const rawMatch =
        /(?:["'`])?\b(?:conversation[_\s-]?id|conversationId|subagent[_\s-]?conversation[_\s-]?id)\b["'`]?\s*(?:is|=|:)\s*["'`]?([A-Za-z0-9._:-]+)["'`]?/i.exec(
          serialized,
        );
      if (rawMatch?.[1]) return rawMatch[1].replace(/[.,;)]+$/, '');
    } catch {}
  }
  if (tool.backgroundTaskId && isInvokeSubagentTool(tool)) {
    return tool.backgroundTaskId;
  }
  return undefined;
}

function firstUnquotedStringField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const decoded = stripQuotedArgString(obj[k]);
    if (decoded !== undefined) {
      return decoded;
    }
  }
  return undefined;
}

function extractInvokeSubagentDetails(tool: ToolCallItem): {
  readonly name: string;
  readonly agentType?: string;
  readonly task?: string;
  readonly model?: string;
  readonly workspace?: string;
  readonly conversationId?: string;
} {
  const inputRec = getToolInputRecord(tool);
  const explicitName = sanitizeSubagentLabel(firstUnquotedStringField(inputRec, ['Name', 'name']));
  const role = sanitizeSubagentLabel(firstUnquotedStringField(inputRec, ['Role', 'role']));
  const typeName = sanitizeSubagentLabel(
    firstUnquotedStringField(inputRec, [
      'TypeName',
      'typeName',
      'type_name',
      'subagent_type',
      'subagentType',
      'agent',
      'subagent',
    ]),
  );
  const strippedTitle = tool.title
    .trim()
    .replace(/^(?:(?:run|invoke|launch|spawn|call)\s+)?subagent\s*[:\-–—]?\s*/i, '')
    .trim();
  const sanitizedTitle = sanitizeSubagentLabel(strippedTitle);
  const titleFallback =
    sanitizedTitle && !GENERIC_SUBAGENT_TITLE_NAMES.has(sanitizedTitle.toLowerCase())
      ? sanitizedTitle
      : undefined;
  const name = explicitName ?? role ?? typeName ?? titleFallback ?? 'subagent';
  const task = firstUnquotedStringField(inputRec, [
    'Prompt',
    'prompt',
    'Task',
    'task',
    'Description',
    'description',
    'Instruction',
    'instruction',
    'Goal',
    'goal',
  ]);
  const model = firstUnquotedStringField(inputRec, ['Model', 'model']);
  const workspace = firstUnquotedStringField(inputRec, ['Workspace', 'workspace']);
  const conversationId = extractConversationIdFromTool(tool);
  return {
    name,
    ...(typeName ? { agentType: typeName } : {}),
    ...(task ? { task } : {}),
    ...(model ? { model } : {}),
    ...(workspace ? { workspace } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
}

function detectDetachedBackgroundTask(
  tool: ToolCallItem,
  turnIndex: number,
): DetachedBackgroundTask | null {
  if (tool.status !== 'done') return null;

  const rawName = (tool.rawName ?? '').toLowerCase();
  const titleLower = tool.title.toLowerCase();
  const inputRec = getToolInputRecord(tool);
  const outRec = parseToolInputRecord(tool.rawOutput);
  const outText = tool.outputText || '';
  const headerText = extractBackgroundHeaderText(outText);
  const hasExplicitCompletedHeader =
    LEADING_COMPLETED_HEADER_RE.test(headerText) || HEADER_EXITED_LINE_RE.test(headerText);
  const outStatus = firstStringField(outRec, ['status', 'state'])?.toLowerCase();

  const explicitlyFinishedInObj =
    outStatus === 'done' ||
    outStatus === 'completed' ||
    outStatus === 'finished' ||
    outStatus === 'exited' ||
    outStatus === 'failed' ||
    outStatus === 'killed' ||
    outStatus === 'cancelled' ||
    outStatus === 'stopped';

  const hasAuthoritativeBgHeader = AUTHORITATIVE_BG_RUNNING_RE.test(headerText);
  const hasTerminalHeader = !hasAuthoritativeBgHeader && TERMINAL_BG_OUTPUT_RE.test(headerText);

  const explicitlyBgInObj =
    outRec?.background === true ||
    outRec?.isBackground === true ||
    outRec?.is_background === true ||
    outStatus === 'running' ||
    outStatus === 'background' ||
    outStatus === 'scheduled';

  // 1. invoke_subagent launched asynchronously (must run before `hasExplicitCompletedHeader`
  // because `agy` prepends `Created At / Completed At` timestamps to the launch tool result)
  if (isInvokeSubagentTool(tool)) {
    if (explicitlyFinishedInObj) return null;
    const subagentBodyText = headerText.replace(
      /^(?:\s*(?:Created|Completed)\s+At:[^\r\n]*(?:\r?\n|$))+/i,
      '',
    );
    const hasSubagentLaunchCue =
      /\bCreated\s+the\s+following\s+subagent\b/i.test(subagentBodyText) ||
      /\bsubagent\s+will\s+send\s+you\s+a\s+message\s+when\s+it\s+has\s+completed\b/i.test(
        subagentBodyText,
      );
    const subagentTerminal =
      !explicitlyBgInObj &&
      !hasAuthoritativeBgHeader &&
      !hasSubagentLaunchCue &&
      (HEADER_EXITED_LINE_RE.test(subagentBodyText) || TERMINAL_BG_OUTPUT_RE.test(subagentBodyText));
    const details = extractInvokeSubagentDetails(tool);
    const hasBgCue =
      explicitlyBgInObj ||
      hasSubagentLaunchCue ||
      Boolean(details.conversationId) ||
      /running\s+(?:as\s+a\s+|in\s+the\s+)?background/i.test(subagentBodyText) ||
      /\bsubagent\b.*\b(?:launched|started|running)\b/i.test(subagentBodyText);
    if (!hasBgCue || subagentTerminal) {
      return null;
    }
    const label = details.task
      ? `${details.name}: ${collapseSingleLine(details.task, 72)}`
      : details.name;
    return {
      id: `${tool.toolCallId}:${details.name}`,
      toolCallId: tool.toolCallId,
      ...(details.conversationId
        ? { conversationId: details.conversationId, taskId: details.conversationId }
        : {}),
      type: 'task',
      label,
      ...(details.task ? { title: details.task } : {}),
      agentKind: 'subagent',
      ...(details.agentType ? { agentType: details.agentType } : {}),
      ...(details.model ? { model: details.model } : {}),
      ...(details.workspace ? { workspace: details.workspace } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: outText,
    };
  }

  // 2. schedule (one-shot timer or recurring cron; also runs before `hasExplicitCompletedHeader`
  // so `Created At / Completed At` headers never suppress immediate handoffs, while requiring
  // explicit background/scheduled output cues so terminal empty updates settle cleanly)
  if (isScheduleTool(tool)) {
    if (explicitlyFinishedInObj) return null;
    const scheduleBodyText = headerText.replace(
      /^(?:\s*(?:Created|Completed)\s+At:[^\r\n]*(?:\r?\n|$))+/i,
      '',
    );
    const taskId = extractTaskIdFromTool(tool, scheduleBodyText);
    const hasScheduleCue =
      explicitlyBgInObj ||
      Boolean(taskId) ||
      hasAuthoritativeBgHeader ||
      /\b(?:scheduled|timer|cron|running\s+as\s+a\s+background)\b/i.test(scheduleBodyText);
    if (
      !hasScheduleCue ||
      (!hasAuthoritativeBgHeader &&
        !explicitlyBgInObj &&
        (HEADER_EXITED_LINE_RE.test(scheduleBodyText) ||
          /\b(?:cancelled|canceled|removed|deleted|stopped|failed|completed|finished|expired)\b/i.test(
            scheduleBodyText,
          )))
    ) {
      return null;
    }
    const hasCronSpec =
      typeof inputRec?.CronExpression === 'string' ||
      typeof inputRec?.cronExpression === 'string' ||
      /\bTask\s+Description:\s*Cron\s*:/i.test(outText);
    const hasOneShotTimerSpec =
      !hasCronSpec &&
      (inputRec?.DurationSeconds !== undefined ||
        inputRec?.durationSeconds !== undefined ||
        /\bTask\s+Description:\s*Timer\s*:/i.test(outText));
    const scheduleKind: 'timer' | 'cron' | undefined = hasCronSpec
      ? 'cron'
      : hasOneShotTimerSpec
        ? 'timer'
        : undefined;
    const command = firstStringField(inputRec, ['CronExpression', 'cronExpression']);
    const desc =
      firstStringField(inputRec, ['Prompt', 'prompt', 'Description', 'description']) ?? tool.title;
    const isDaemon = isToolDaemon(tool);
    return {
      id: tool.toolCallId,
      toolCallId: tool.toolCallId,
      ...(taskId ? { taskId } : {}),
      type: 'schedule',
      ...(scheduleKind ? { scheduleKind } : {}),
      ...(isDaemon ? { isDaemon: true } : {}),
      label: collapseSingleLine(desc || 'schedule', 88),
      ...(command ? { command } : {}),
      ...(desc ? { title: desc } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: outText,
    };
  }

  if (explicitlyFinishedInObj || hasExplicitCompletedHeader) return null;

  // 3. run_workflow backgrounded
  if (
    rawName === 'run_workflow' ||
    rawName.includes('workflow') ||
    titleLower.includes('run_workflow') ||
    titleLower.startsWith('workflow')
  ) {
    const taskId = extractTaskIdFromTool(tool, headerText);
    const hasBgCue =
      explicitlyBgInObj ||
      Boolean(taskId) ||
      hasAuthoritativeBgHeader ||
      /running\s+(?:as\s+a\s+|in\s+the\s+)?background/i.test(headerText) ||
      /\bbackground\s+(?:task|workflow)\b/i.test(headerText);
    if (!hasBgCue || hasTerminalHeader) {
      return null;
    }
    const command = firstStringField(inputRec, ['ScriptPath', 'scriptPath']);
    const desc = firstStringField(inputRec, ['Description', 'description']) ?? tool.title;
    return {
      id: tool.toolCallId,
      toolCallId: tool.toolCallId,
      ...(taskId ? { taskId } : {}),
      type: 'workflow',
      label: collapseSingleLine(desc || 'workflow', 88),
      ...(command ? { command } : {}),
      ...(desc ? { title: desc } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: outText,
    };
  }

  // 4. run_command / bash / MCP command turned into background task (exceeded WaitMsBeforeAsync or IsDaemon)
  const classifiedType = classifyNonAgentJobType(tool);
  const isBash =
    classifiedType === 'bash' ||
    tool.kind?.toLowerCase() === 'execute' ||
    tool.displayName.toLowerCase() === 'bash' ||
    rawName === 'run_command' ||
    rawName === 'bash' ||
    rawName === 'shell' ||
    rawName === 'exec' ||
    titleLower === 'run_command' ||
    titleLower.startsWith('run_command');
  if (isBash) {
    const taskId = extractTaskIdFromTool(tool, headerText);
    const isDaemon = isToolDaemon(tool);
    if (isSynchronousMcpCommandTool(tool)) {
      if (!(explicitlyBgInObj || hasAuthoritativeBgHeader) || hasTerminalHeader) {
        return null;
      }
    } else {
      const hasOutputBgCue =
        hasAuthoritativeBgHeader ||
        /\b(?:is\s+running|running|started|launched|moved|continuing)\s+(?:as\s+a\s+|in\s+the\s+)?background\b/i.test(
          headerText,
        ) ||
        (Boolean(taskId) && /\b(?:running|background|async|detach)/i.test(headerText));
      // Do not treat zero/default exit_code as exited when explicitly marked background or carrying authoritative background header
      const hasExited = tool.exitCode !== undefined && !explicitlyBgInObj && !hasAuthoritativeBgHeader;
      const hasBgCue = isDaemon || explicitlyBgInObj || hasOutputBgCue;
      if (!hasBgCue || hasExited || hasTerminalHeader) {
        return null;
      }
    }
    const command =
      tool.target ||
      firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']) ||
      (tool.title.toLowerCase() !== 'bash' ? tool.title : undefined);
    const rawTitle =
      tool.title &&
      tool.title !== command &&
      !/^(?:run_command|bash|shell|exec)$/i.test(tool.title.trim())
        ? tool.title
        : undefined;
    const desc = tool.intent || rawTitle;
    return {
      id: tool.toolCallId,
      toolCallId: tool.toolCallId,
      ...(taskId ? { taskId } : {}),
      type: 'bash',
      ...(isDaemon ? { isDaemon: true } : {}),
      label: collapseSingleLine(command ?? tool.title ?? 'bash', 88),
      ...(command ? { command } : {}),
      ...(desc ? { title: desc } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: outText,
    };
  }

  // 5. Generic fallback for any other tool explicitly handed off to background execution
  if (!isSwarmOrSubagentTool(tool) && (explicitlyBgInObj || hasAuthoritativeBgHeader) && !hasTerminalHeader) {
    const taskId = extractTaskIdFromTool(tool, headerText);
    const fallbackType = classifiedType ?? 'task';
    const command =
      tool.target ||
      firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']);
    const label = collapseSingleLine(command || tool.title || tool.rawName || fallbackType, 88);
    const isDaemon = isToolDaemon(tool);
    return {
      id: tool.toolCallId,
      toolCallId: tool.toolCallId,
      ...(taskId ? { taskId } : {}),
      type: fallbackType,
      ...(isDaemon ? { isDaemon: true } : {}),
      label,
      ...(command ? { command } : {}),
      ...(tool.title && tool.title !== command ? { title: tool.title } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: outText,
    };
  }

  return null;
}

function inferTerminalBgStatusFromText(text: string): 'completed' | 'failed' | 'cancelled' | null {
  if (/\b(?:Status:\s*(?:KILLED|CANCELLED|CANCELED|STOPPED)|killed|cancelled|canceled|terminated)\b/i.test(text)) {
    return 'cancelled';
  }
  if (/\b(?:Status:\s*(?:FAILED|ERROR)|failed\s+with|exited\s+with\s+code\s+[1-9]\d*)\b/i.test(text)) {
    return 'failed';
  }
  if (
    /\b(?:Status:\s*(?:DONE|EXITED|COMPLETED|FINISHED)|finished|completed|exited\s+with\s+code\s+0|not\s+running|no\s+longer\s+running|not\s+found)\b/i.test(
      text,
    )
  ) {
    return 'completed';
  }
  return null;
}

/**
 * Parse `swarm` and `invoke_subagent` tool calls into structured `SubagentEntry` rows
 * for rendering with `<agent>` components (DESIGN.md 4.5.1).
 */
export function parseSubagentEntries(tool: ToolCallItem): SubagentEntry[] {
  const rawName = (tool.rawName ?? '').trim().toLowerCase();
  const titleLower = tool.title.trim().toLowerCase();
  const isSwarm = rawName === 'swarm' || titleLower.startsWith('swarm');
  const isSubagent = !isSwarm && isInvokeSubagentTool(tool);

  if (!isSwarm && !isSubagent) return [];

  const inputRec = getToolInputRecord(tool);
  const effectiveToolStatus: TspToolStatus = tool.backgroundRunning ? 'running' : tool.status;
  const agentStatus = mapToolStatusToAgentStatus(effectiveToolStatus);
  const effectiveEndedAt = !tool.backgroundRunning ? tool.endedAt : undefined;
  const preview =
    tool.outputText.length > 0
      ? tool.outputText.slice(0, 240)
      : undefined;

  if (isSwarm) {
    const action = firstStringField(inputRec, ['action']) ?? 'run';
    const baseName = sanitizeSubagentLabel(firstStringField(inputRec, ['name'])) ?? 'swarm';
    const brief = firstStringField(inputRec, ['brief', 'title']);
    const model = firstStringField(inputRec, ['model']);
    const workspace = firstStringField(inputRec, ['workspace']);
    const tasksRaw = inputRec?.tasks;
    const countRaw = typeof inputRec?.n === 'number' ? Math.trunc(inputRec.n) : 1;

    // Multi-worker sharded `swarm` add (`tasks` array)
    if (action === 'add' && Array.isArray(tasksRaw) && tasksRaw.length > 0) {
      return tasksRaw.map((t, idx) => {
        const workerName = `${baseName}-${idx + 1}`;
        const taskSummary = typeof t === 'string' ? t : brief;
        return {
          id: `${tool.toolCallId}:${workerName}`,
          toolCallId: tool.toolCallId,
          kind: 'swarm' as const,
          name: workerName,
          action,
          ...(taskSummary ? { task: taskSummary } : {}),
          ...(model ? { model } : {}),
          ...(workspace ? { workspace } : {}),
          status: agentStatus,
          startedAt: tool.startedAt,
          ...(effectiveEndedAt !== undefined ? { endedAt: effectiveEndedAt } : {}),
          ...(preview ? { outputPreview: preview } : {}),
        };
      });
    }

    // Homogeneous copies `n > 1`
    if (action === 'add' && countRaw > 1) {
      const entries: SubagentEntry[] = [];
      for (let i = 1; i <= countRaw; i++) {
        const workerName = `${baseName}-${i}`;
        entries.push({
          id: `${tool.toolCallId}:${workerName}`,
          toolCallId: tool.toolCallId,
          kind: 'swarm',
          name: workerName,
          action,
          ...(brief ? { task: brief } : {}),
          ...(model ? { model } : {}),
          ...(workspace ? { workspace } : {}),
          status: agentStatus,
          startedAt: tool.startedAt,
          ...(effectiveEndedAt !== undefined ? { endedAt: effectiveEndedAt } : {}),
          ...(preview ? { outputPreview: preview } : {}),
        });
      }
      return entries;
    }

    // Single worker / status / kill / model / title
    const taskText = brief ?? (action === 'status' ? 'Check swarm roster status' : `swarm ${action}`);
    return [
      {
        id: `${tool.toolCallId}:${baseName}`,
        toolCallId: tool.toolCallId,
        kind: 'swarm',
        name: baseName,
        action,
        task: taskText,
        ...(model ? { model } : {}),
        ...(workspace ? { workspace } : {}),
        status: action === 'kill' && agentStatus === 'done' ? 'aborted' : agentStatus,
        startedAt: tool.startedAt,
        ...(effectiveEndedAt !== undefined ? { endedAt: effectiveEndedAt } : {}),
        ...(preview ? { outputPreview: preview } : {}),
      },
    ];
  }

  // `invoke_subagent`
  const details = extractInvokeSubagentDetails(tool);

  return [
    {
      id: `${tool.toolCallId}:${details.name}`,
      toolCallId: tool.toolCallId,
      kind: 'subagent',
      name: details.name,
      ...(details.agentType ? { agentType: details.agentType } : {}),
      ...(details.task ? { task: details.task } : {}),
      ...(details.model ? { model: details.model } : {}),
      ...(details.workspace ? { workspace: details.workspace } : {}),
      ...(details.conversationId ? { conversationId: details.conversationId } : {}),
      status: agentStatus,
      startedAt: tool.startedAt,
      ...(effectiveEndedAt !== undefined ? { endedAt: effectiveEndedAt } : {}),
      ...(preview ? { outputPreview: preview } : {}),
    },
  ];
}

/**
 * Convert an ACP `elicitation/create` request into an interactive `ActiveQuestionCard`
 * ready for Tern's `<questions>` component (DESIGN.md 4.2.3 #4).
 */
export function buildQuestionCardFromElicitation(
  requestId: JsonRpcId,
  params: ElicitationCreateParams,
  resolve: (result: ElicitationCreateResult) => void,
  now = Date.now(),
): ActiveQuestionCard {
  const mode = params.mode === 'url' ? 'url' : 'form';
  const schema = params.requestedSchema;
  const requiredSet = new Set(schema?.required ?? []);
  const items: QuestionItem[] = [];

  if (mode === 'form' && schema?.properties) {
    const entries = Object.entries(schema.properties);
    const propsMap = schema.properties;
    const mergedWriteInKeys = new Set<string>();

    const isFreeTextProp = (prop: JsonSchemaProperty | undefined): prop is JsonSchemaProperty => {
      if (!prop) return false;
      if (prop.enum && prop.enum.length > 0) return false;
      if (prop.oneOf && prop.oneOf.length > 0) return false;
      return prop.type === undefined || prop.type === 'string';
    };

    const findPairedWriteInKey = (baseKey: string): string | undefined => {
      for (const suffix of ['_other', '_write_in']) {
        const candidate = `${baseKey}${suffix}`;
        if (isFreeTextProp(propsMap[candidate])) {
          return candidate;
        }
      }
      return undefined;
    };

    for (const [key, prop] of entries) {
      if (mergedWriteInKeys.has(key)) continue;

      const prompt = prop.title?.trim() || key;
      const description = prop.description?.trim();
      const required = requiredSet.has(key);

      if (prop.type === 'array' && (prop.items?.enum || prop.items?.oneOf)) {
        const choices: QuestionChoiceItem[] = prop.items.oneOf
          ? prop.items.oneOf.map((o, idx) => ({
              value: String(o.const ?? o.title ?? idx),
              ...(o.title ? { label: o.title } : {}),
              ...(o.description ? { detail: o.description } : {}),
            }))
          : (prop.items.enum ?? []).map((v, idx) => ({
              value: String(v),
              ...(prop.items?.enumNames?.[idx] ? { label: prop.items.enumNames[idx] } : {}),
            }));

        const pairedWriteIn = findPairedWriteInKey(key);
        let other: QuestionItem['other'] = false;
        if (pairedWriteIn) {
          mergedWriteInKeys.add(pairedWriteIn);
          const otherProp = propsMap[pairedWriteIn];
          other = {
            placeholder:
              otherProp?.description?.trim() ||
              otherProp?.title?.trim() ||
              'Other (type your own answer)...',
          };
        }

        items.push({
          id: key,
          prompt,
          ...(description ? { description } : {}),
          fieldType: 'multi',
          choices,
          multi: true,
          other,
          ...(pairedWriteIn ? { writeInFieldId: pairedWriteIn } : {}),
          required,
          rawSchema: prop,
        });
        continue;
      }

      if (prop.oneOf && prop.oneOf.length > 0) {
        const choices: QuestionChoiceItem[] = prop.oneOf.map((o, idx) => ({
          value: String(o.const ?? o.title ?? idx),
          ...(o.title ? { label: o.title } : {}),
          ...(o.description ? { detail: o.description } : {}),
        }));
        const pairedWriteIn = findPairedWriteInKey(key);
        let other: QuestionItem['other'] = false;
        if (pairedWriteIn) {
          mergedWriteInKeys.add(pairedWriteIn);
          const otherProp = propsMap[pairedWriteIn];
          other = {
            placeholder:
              otherProp?.description?.trim() ||
              otherProp?.title?.trim() ||
              'Other (type your own answer)...',
          };
        }
        items.push({
          id: key,
          prompt,
          ...(description ? { description } : {}),
          fieldType: 'single',
          choices,
          multi: false,
          other,
          ...(pairedWriteIn ? { writeInFieldId: pairedWriteIn } : {}),
          required,
          rawSchema: prop,
        });
        continue;
      }

      if (prop.enum && prop.enum.length > 0) {
        const choices: QuestionChoiceItem[] = prop.enum.map((v, idx) => ({
          value: String(v),
          ...(prop.enumNames?.[idx] ? { label: prop.enumNames[idx] } : {}),
        }));
        const pairedWriteIn = findPairedWriteInKey(key);
        let other: QuestionItem['other'] = false;
        if (pairedWriteIn) {
          mergedWriteInKeys.add(pairedWriteIn);
          const otherProp = propsMap[pairedWriteIn];
          other = {
            placeholder:
              otherProp?.description?.trim() ||
              otherProp?.title?.trim() ||
              'Other (type your own answer)...',
          };
        }
        items.push({
          id: key,
          prompt,
          ...(description ? { description } : {}),
          fieldType: 'single',
          choices,
          multi: false,
          other,
          ...(pairedWriteIn ? { writeInFieldId: pairedWriteIn } : {}),
          required,
          rawSchema: prop,
        });
        continue;
      }

      if (prop.type === 'boolean') {
        items.push({
          id: key,
          prompt,
          ...(description ? { description } : {}),
          fieldType: 'boolean',
          choices: [
            { value: 'true', label: 'Yes' },
            { value: 'false', label: 'No' },
          ],
          multi: false,
          other: false,
          required,
          rawSchema: prop,
        });
        continue;
      }

      const isNumeric = prop.type === 'number' || prop.type === 'integer';
      items.push({
        id: key,
        prompt,
        ...(description ? { description } : {}),
        fieldType: isNumeric ? 'number' : 'text',
        multi: false,
        other: {
          placeholder: description || (isNumeric ? 'Enter a number...' : 'Type your answer...'),
        },
        required,
        rawSchema: prop,
      });
    }
  }

  return {
    requestId,
    mode,
    ...(params.message ? { message: params.message } : {}),
    ...(params.url ? { url: params.url } : {}),
    items,
    step: 0,
    answers: {},
    otherDrafts: {},
    focusedOtherId: null,
    createdAt: now,
    resolve,
  };
}

/**
 * Coerce UI string/string[] answers back into typed JSON Schema values for
 * `elicitation/create` `{ action: 'accept', content }`.
 */
export function buildElicitationContent(card: ActiveQuestionCard): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of card.items) {
    const raw = card.answers[item.id];
    const otherDraft = (card.otherDrafts[item.id] ?? '').trim();

    if (item.writeInFieldId) {
      const choiceValues = new Set((item.choices ?? []).map(c => c.value));
      if (item.fieldType === 'multi') {
        const rawList = Array.isArray(raw)
          ? raw
          : typeof raw === 'string' && raw.length > 0
            ? [raw]
            : [];
        const selected = rawList.filter(v => choiceValues.has(v));
        const extraCustom = rawList
          .filter(v => !choiceValues.has(v) && v.trim().length > 0)
          .map(v => v.trim());
        const writeIn = otherDraft || extraCustom.join(', ');
        if (selected.length > 0) {
          out[item.id] = selected;
        }
        if (writeIn.length > 0) {
          out[item.writeInFieldId] = writeIn;
        }
      } else {
        const strVal = Array.isArray(raw) ? raw[0] : raw;
        if (strVal !== undefined && choiceValues.has(strVal) && otherDraft.length === 0) {
          out[item.id] = strVal;
        } else if (otherDraft.length > 0) {
          out[item.writeInFieldId] = otherDraft;
        } else if (typeof strVal === 'string' && strVal.trim().length > 0) {
          if (choiceValues.has(strVal)) {
            out[item.id] = strVal;
          } else {
            out[item.writeInFieldId] = strVal.trim();
          }
        }
      }
      continue;
    }

    const effective = raw ?? (otherDraft.length > 0 ? otherDraft : undefined);
    if (effective === undefined) continue;

    if (item.fieldType === 'boolean') {
      const strVal = Array.isArray(effective) ? effective[0] : effective;
      out[item.id] = strVal === 'true';
    } else if (item.fieldType === 'number') {
      const strVal = Array.isArray(effective) ? effective[0] : effective;
      const parsed = Number(strVal);
      out[item.id] = Number.isFinite(parsed) ? parsed : strVal;
    } else if (item.fieldType === 'multi') {
      out[item.id] = Array.isArray(effective) ? [...effective] : [effective];
    } else {
      out[item.id] = Array.isArray(effective) ? (effective[0] ?? '') : effective;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// TranscriptStore
// ---------------------------------------------------------------------------

function findCompactionTimelineInsertIndex(
  turn: TranscriptTurn,
  checkpoint: TranscriptCompactionCheckpoint,
): number {
  const timeline = turn.timeline;
  if (timeline.length === 0) return 0;

  const toolsBefore = checkpoint.toolCallsBeforeInTurn;
  const assistantsBefore = checkpoint.assistantResponsesBeforeInTurn;

  if (checkpoint.precededByCompactCommand && toolsBefore === 0 && assistantsBefore === 0) {
    return 0;
  }

  if (toolsBefore > 0) {
    let seenTools = 0;
    for (let i = 0; i < timeline.length; i++) {
      if (timeline[i]!.kind === 'tool') {
        seenTools += 1;
        if (seenTools === toolsBefore) {
          return i + 1;
        }
      }
    }
    return timeline.length;
  }

  if (assistantsBefore > 0) {
    let seenAssistants = 0;
    for (let i = 0; i < timeline.length; i++) {
      if (timeline[i]!.kind === 'assistant') {
        seenAssistants += 1;
        if (seenAssistants === assistantsBefore) {
          return i + 1;
        }
      }
    }
    return timeline.length;
  }

  return 0;
}

export class TranscriptStore {
  private readonly _now: () => number;
  private _turns: TranscriptTurn[] = [];
  private _plan: PlanState | null = null;
  private _todoPhases: TodoPhase[] = [];
  private _replayedTodoPhases: TodoPhase[] = [];
  private _todoToolCallCount = 0;
  private readonly _countedTodoToolIds = new Set<string>();
  private _todoRevision = 0;
  private _eventSeq = 0;
  private _restoredAnchorMaxCount: number | null = null;
  private _userTodoAnchorFloor = 0;
  private _hasUserTodoOverride = false;
  private _hasLiveTodoMutation = false;
  private _replayedTodoEvents: PlanTimelineEvent[] = [];
  private _planEvents: PlanTimelineEvent[] = [];
  private readonly _pendingTodoSnapshots: Array<{
    readonly phases: TodoPhase[];
    readonly op: TodoOp;
    readonly isError: boolean;
    readonly text: string;
    readonly rawOp?: string;
    readonly argsKey?: string;
  }> = [];
  private _activeTurnIndex: number | null = null;

  private readonly _toolIndex = new Map<string, { turnIndex: number; tool: ToolCallItem }>();
  private readonly _agentLabels = new Map<string, string>();
  private readonly _detachedBgTasks = new Map<string, DetachedBackgroundTask>();
  private readonly _settledTranscriptTaskIds = new Set<string>();
  private readonly _settledIds = new Set<string>();
  private readonly _evictedIds = new Set<string>();
  private _compactedBeforeTurnIndex: number | null = null;
  private _showCompactedHistory = false;
  private _lastAppliedCheckpointStepIndex: number | null = null;
  private _syncedCheckpointCount = 0;
  private _preferNativeSteps: boolean;
  private _idSeq = 1;

  constructor(options: { now?: () => number; preferNativeSteps?: boolean } = {}) {
    this._now = options.now ?? (() => Date.now());
    this._preferNativeSteps = options.preferNativeSteps ?? false;
  }

  setPreferNativeSteps(prefer: boolean): void {
    this._preferNativeSteps = prefer;
  }

  get turns(): readonly TranscriptTurn[] {
    return this._turns;
  }

  get plan(): PlanState | null {
    return this._plan;
  }

  get todoPhases(): readonly TodoPhase[] {
    return this._todoPhases;
  }

  get todoToolCallCount(): number {
    return this._todoToolCallCount;
  }

  get persistedTodoToolCallCount(): number {
    return this._hasUserTodoOverride
      ? Math.max(this._todoToolCallCount, this._userTodoAnchorFloor)
      : this._todoToolCallCount;
  }

  get todoRevision(): number {
    return this._todoRevision;
  }

  get hasPersistedTodoState(): boolean {
    return (
      this._todoPhases.length > 0 ||
      this._todoToolCallCount > 0 ||
      this._hasUserTodoOverride
    );
  }

  get hasUserTodoOverride(): boolean {
    return this._hasUserTodoOverride;
  }

  get replayedTodoPhases(): readonly TodoPhase[] {
    return this._replayedTodoPhases;
  }

  setTodoPhases(
    phases: readonly TodoPhase[],
    options: {
      readonly source?: 'todo_tool' | 'user';
      readonly isRestoringSessionAnchor?: boolean;
      readonly restoredAnchorToolCallCount?: number;
    } = {},
  ): void {
    const source = options.source ?? 'todo_tool';
    const cleaned = cloneTodoPhases(phases).filter((phase) => phase.tasks.length > 0);
    const isRestoringAnchor =
      options.isRestoringSessionAnchor === true ||
      options.restoredAnchorToolCallCount !== undefined;

    if (isRestoringAnchor) {
      const maxCount = options.restoredAnchorToolCallCount ?? this._todoToolCallCount;
      this._planEvents = this._planEvents.filter(
        (e) => !(e.kind === 'todo_mutation' && e.isRestoredAnchor),
      );
      if (this._todoToolCallCount > maxCount) {
        this._restoredAnchorMaxCount = null;
        this.recomputeReplayedTodos();
        return;
      }
      this._restoredAnchorMaxCount = source === 'user' ? maxCount : null;
      this._hasUserTodoOverride = source === 'user';
      this._userTodoAnchorFloor =
        source === 'user'
          ? Math.max(this._userTodoAnchorFloor, maxCount, this._todoToolCallCount)
          : 0;
      this._todoPhases = cleaned;
      this._todoRevision += 1;
      this._planEvents.push({
        phaseRank: 1,
        seq: ++this._eventSeq,
        kind: 'todo_mutation',
        source,
        phases: cleaned,
        updatedAt: this._now(),
        isRestoredAnchor: true,
      });
      this.deriveEffectivePlan();
      return;
    }

    this._hasLiveTodoMutation = true;
    this._restoredAnchorMaxCount = null;
    this._hasUserTodoOverride = source === 'user';
    this._userTodoAnchorFloor =
      source === 'user' ? Math.max(this._userTodoAnchorFloor, this._todoToolCallCount) : 0;
    this._todoPhases = cleaned;
    this._todoRevision += 1;
    this._planEvents.push({
      phaseRank: 2,
      seq: ++this._eventSeq,
      kind: 'todo_mutation',
      source,
      phases: cleaned,
      updatedAt: this._now(),
    });
    this.deriveEffectivePlan();
  }

  applyLiveTodoToolResult(event: TodoServerUpdateEvent): void {
    const rawOp = extractRawTodoOp(event.rawArgs);
    const argsKey = canonicalTodoArgsKey(event.rawArgs);
    const snapshot = {
      phases: cloneTodoPhases(event.phases),
      op: event.op,
      isError: event.isError,
      text: event.text,
    };
    if (!event.isError && event.op !== 'view') {
      this.setTodoPhases(snapshot.phases, { source: 'todo_tool' });
    }

    const candidate = { rawOp, argsKey, isError: event.isError };
    let matchedTool: { turn: TranscriptTurn; tool: ToolCallItem } | undefined;
    let bestScore = 0;
    for (let i = 0; i < this._turns.length && bestScore < 2; i++) {
      const turn = this._turns[i]!;
      for (let j = 0; j < turn.toolCalls.length; j++) {
        const tool = turn.toolCalls[j]!;
        if (
          !tool.replayed &&
          (tool.isOmaTodo ||
            isOmaTodoToolName(tool.rawName, tool.title, tool.rawInput ?? tool.args)) &&
          !tool.todoSnapshot
        ) {
          const score = scoreTodoSnapshotMatch(candidate, tool);
          if (score > bestScore) {
            bestScore = score;
            matchedTool = { turn, tool };
            if (score === 2) {
              break;
            }
          }
        }
      }
    }

    if (matchedTool) {
      this.assignTodoSnapshotToTool(matchedTool.turn, matchedTool.tool, snapshot);
      return;
    }

    if (this._pendingTodoSnapshots.length >= MAX_PENDING_TODO_SNAPSHOTS) {
      this._pendingTodoSnapshots.shift();
    }
    this._pendingTodoSnapshots.push({ ...snapshot, rawOp, argsKey });
  }

  addInfoNotice(text: string, level: NoticeItem['level'] = 'info'): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const turn = this.ensureActiveTurn(false);
    const notice: NoticeItem = {
      id: `notice-${this._idSeq++}`,
      kind: 'notice',
      level,
      text: trimmed,
      summaryText: '',
      collapsed: false,
      timestamp: this._now(),
    };
    turn.notices.push(notice);
    turn.timeline.push({ kind: 'notice', id: notice.id });
    this.bumpTurn(turn);
  }

  get activeTurn(): TranscriptTurn | undefined {
    if (this._activeTurnIndex === null) return undefined;
    return this._turns[this._activeTurnIndex];
  }

  /**
   * Returns true while the active turn has at least one non-detached tool call still
   * waiting for permission or execution (`pending`, `running`, `ask`).
   */
  hasRunningToolsInActiveTurn(): boolean {
    const turn = this.activeTurn;
    if (!turn) return false;
    return turn.toolCalls.some(
      (tool) =>
        !tool.backgroundRunning &&
        (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask'),
    );
  }

  /**
   * Attach or update per-turn token/TPS telemetry and bump turn revision only when values change.
   */
  setTurnTelemetry(turnIndex: number, telemetry: TurnTelemetry): boolean {
    const candidate = this._turns[turnIndex];
    const turn =
      candidate?.index === turnIndex ? candidate : this._turns.find((t) => t.index === turnIndex);
    if (!turn) return false;
    const prev = turn.telemetry;
    if (
      prev &&
      prev.timestampMs === telemetry.timestampMs &&
      prev.stepInputTokens === telemetry.stepInputTokens &&
      prev.stepCacheReadTokens === telemetry.stepCacheReadTokens &&
      prev.stepOutputTokens === telemetry.stepOutputTokens &&
      prev.turnInputTokens === telemetry.turnInputTokens &&
      prev.turnCacheReadTokens === telemetry.turnCacheReadTokens &&
      prev.turnOutputTokens === telemetry.turnOutputTokens &&
      prev.costUsd === telemetry.costUsd &&
      prev.ttftMs === telemetry.ttftMs &&
      prev.lastStepDurationMs === telemetry.lastStepDurationMs &&
      prev.tps === telemetry.tps &&
      prev.turnElapsedMs === telemetry.turnElapsedMs &&
      prev.transcriptRecordCount === telemetry.transcriptRecordCount &&
      prev.sessionOutputBaseline === telemetry.sessionOutputBaseline
    ) {
      return false;
    }
    turn.telemetry = telemetry;
    this.bumpTurn(turn);
    return true;
  }

  /**
   * Insert or update an intermediate per-step telemetry row and bump turn revision on changes.
   */
  upsertTurnStepTelemetry(turnIndex: number, step: StepTelemetry): boolean {
    const candidate = this._turns[turnIndex];
    const turn =
      candidate?.index === turnIndex ? candidate : this._turns.find((t) => t.index === turnIndex);
    if (!turn) return false;
    const list = (turn.stepTelemetries ??= []);
    const existingIdx = list.findIndex((s) => s.stepOrdinal === step.stepOrdinal);
    if (existingIdx >= 0) {
      const prev = list[existingIdx]!;
      if (
        prev.anchorToolCallId === step.anchorToolCallId &&
        prev.timestampMs === step.timestampMs &&
        prev.stepInputTokens === step.stepInputTokens &&
        prev.stepCacheReadTokens === step.stepCacheReadTokens &&
        prev.stepOutputTokens === step.stepOutputTokens &&
        prev.ttftMs === step.ttftMs &&
        prev.stepDurationMs === step.stepDurationMs &&
        prev.tps === step.tps &&
        prev.syncedFromTranscript === step.syncedFromTranscript
      ) {
        return false;
      }
      list[existingIdx] = step;
    } else {
      list.push(step);
    }
    this.bumpTurn(turn);
    return true;
  }

  /**
   * Move the latest intermediate step telemetry anchor onto a parallel trailing tool call.
   */
  reanchorLatestTurnStepTelemetry(turnIndex: number, anchorToolCallId: string): boolean {
    const candidate = this._turns[turnIndex];
    const turn =
      candidate?.index === turnIndex ? candidate : this._turns.find((t) => t.index === turnIndex);
    if (!turn || !turn.stepTelemetries || turn.stepTelemetries.length === 0) {
      return false;
    }
    const lastIdx = turn.stepTelemetries.length - 1;
    const last = turn.stepTelemetries[lastIdx]!;
    if (last.anchorToolCallId === anchorToolCallId) {
      return false;
    }
    turn.stepTelemetries[lastIdx] = { ...last, anchorToolCallId };
    this.bumpTurn(turn);
    return true;
  }

  get settledTurnIds(): ReadonlySet<string> {
    return this._settledIds;
  }

  get evictedTurnIds(): ReadonlySet<string> {
    return this._evictedIds;
  }

  get compactedBeforeTurnIndex(): number | null {
    return this._compactedBeforeTurnIndex;
  }

  get showCompactedHistory(): boolean {
    return this._showCompactedHistory;
  }

  /**
   * Turns that have not been evicted by Tern (`GoneEvent`).
   * Views should render only these turns so no ops target dropped nodes.
   */
  getVisibleTurns(): readonly TranscriptTurn[] {
    return this._turns.filter((t) => !t.evicted);
  }

  /**
   * Mark all turns with index `< turnIndex` as pre-compaction history and collapse
   * them by default (`_showCompactedHistory = false`) monotonically per session.
   */
  markCompactedAtTurn(turnIndex: number): boolean {
    if (!Number.isInteger(turnIndex) || turnIndex < 0) {
      return false;
    }
    if (this._compactedBeforeTurnIndex !== null && turnIndex < this._compactedBeforeTurnIndex) {
      return false;
    }
    const changed =
      this._compactedBeforeTurnIndex !== turnIndex || this._showCompactedHistory !== false;
    this._compactedBeforeTurnIndex = turnIndex;
    this._showCompactedHistory = false;
    return changed;
  }

  syncCheckpointCount(count: number): boolean {
    const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (normalized <= this._syncedCheckpointCount) {
      return false;
    }
    this._syncedCheckpointCount = normalized;
    return true;
  }

  getCompactionSummary(): CompactionStatusSummary {
    let completedNotices = 0;
    let isCompacting = false;
    for (const turn of this._turns) {
      for (const notice of turn.notices) {
        if (notice.kind !== 'compaction') continue;
        if (isCompactionNoticeCompleted(notice)) {
          completedNotices += 1;
        } else if (turn.status === 'streaming' || turn === this._turns[this._turns.length - 1]) {
          if (isCompactionNoticeInProgress(notice)) {
            isCompacting = true;
          }
        }
      }
    }
    const latestTurn = this._turns[this._turns.length - 1];
    if (
      !isCompacting &&
      latestTurn?.status === 'streaming' &&
      /^\/compact(?:\s|$)/i.test((latestTurn.user?.text ?? '').trim())
    ) {
      isCompacting = true;
    }
    return {
      completedCount: Math.max(completedNotices, this._syncedCheckpointCount),
      isCompacting,
    };
  }

  setShowCompactedHistory(show: boolean): boolean {
    if (this._showCompactedHistory === show) {
      return false;
    }
    this._showCompactedHistory = show;
    return true;
  }

  markCompactionCompleted(
    turnIndex: number,
    options?: { readonly summaryText?: string; readonly text?: string },
  ): boolean {
    const turn = this._turns.find((t) => t.index === turnIndex);
    let addedNotice = false;
    if (turn && !turn.notices.some((n) => n.kind === 'compaction')) {
      const notice: NoticeItem = {
        id: `notice-${this._idSeq++}`,
        kind: 'compaction',
        level: 'info',
        status: 'done',
        text: options?.text || 'Context compacted',
        summaryText: options?.summaryText ?? '',
        collapsed: true,
        timestamp: this._now(),
      };
      turn.notices.push(notice);
      turn.timeline.push({ kind: 'notice', id: notice.id });
      this.bumpTurn(turn);
      addedNotice = true;
    }
    const boundaryChanged = this.markCompactedAtTurn(turnIndex);
    return addedNotice || boundaryChanged;
  }

  applyTranscriptCompactionCheckpoint(checkpoint: TranscriptCompactionCheckpoint): boolean {
    if (this._turns.length === 0) {
      return false;
    }
    if (
      this._lastAppliedCheckpointStepIndex !== null &&
      checkpoint.stepIndex <= this._lastAppliedCheckpointStepIndex
    ) {
      return false;
    }

    const userTurns = this._turns.filter((t) => t.user !== undefined);
    const isCompactUserTurn = (t: TranscriptTurn): boolean =>
      /^\/compact(?:\s|$)/i.test((t.user?.text ?? '').trim());

    let targetTurn: TranscriptTurn | undefined;
    if (checkpoint.userInputsBefore > 0 && checkpoint.userInputsBefore <= userTurns.length) {
      const candidate = userTurns[checkpoint.userInputsBefore - 1]!;
      targetTurn = candidate;
      if (checkpoint.precededByCompactCommand && !isCompactUserTurn(candidate)) {
        for (let i = checkpoint.userInputsBefore - 2; i >= 0; i--) {
          if (isCompactUserTurn(userTurns[i]!)) {
            targetTurn = userTurns[i];
            break;
          }
        }
        if (targetTurn === candidate) {
          for (let i = checkpoint.userInputsBefore; i < userTurns.length; i++) {
            if (isCompactUserTurn(userTurns[i]!)) {
              targetTurn = userTurns[i];
              break;
            }
          }
        }
      }
    } else if (checkpoint.userInputsBefore > userTurns.length && userTurns.length > 0) {
      if (checkpoint.precededByCompactCommand) {
        for (let i = userTurns.length - 1; i >= 0; i--) {
          if (isCompactUserTurn(userTurns[i]!)) {
            targetTurn = userTurns[i];
            break;
          }
        }
      }
      if (!targetTurn) {
        targetTurn = userTurns[userTurns.length - 1];
      }
    } else if (checkpoint.userInputsBefore === 0) {
      targetTurn = this._turns[0];
    } else {
      targetTurn = this._turns[this._turns.length - 1];
    }

    if (!targetTurn) {
      return false;
    }

    const existing = [...targetTurn.notices].reverse().find((n) => n.kind === 'compaction');
    if (
      existing &&
      (existing.checkpointStepIndex === undefined ||
        existing.checkpointStepIndex === checkpoint.stepIndex)
    ) {
      existing.status = 'done';
      existing.text = 'Context compacted';
      existing.checkpointStepIndex = checkpoint.stepIndex;
      if (
        checkpoint.summaryText.length > 0 &&
        (existing.summaryText.length === 0 ||
          checkpoint.summaryText.length > existing.summaryText.length)
      ) {
        existing.summaryText = checkpoint.summaryText;
      }
    } else {
      const notice: NoticeItem = {
        id: `notice-${this._idSeq++}`,
        kind: 'compaction',
        level: 'info',
        status: 'done',
        text: 'Context compacted',
        summaryText: checkpoint.summaryText,
        collapsed: true,
        timestamp: this._now(),
        checkpointStepIndex: checkpoint.stepIndex,
      };
      const insertIdx = findCompactionTimelineInsertIndex(targetTurn, checkpoint);
      targetTurn.notices.push(notice);
      targetTurn.timeline.splice(insertIdx, 0, { kind: 'notice', id: notice.id });
    }

    this.bumpTurn(targetTurn);
    this.markCompactedAtTurn(targetTurn.index);
    this._lastAppliedCheckpointStepIndex = checkpoint.stepIndex;
    return true;
  }

  getVisibleTranscriptSlice(collapseCompacted: boolean): VisibleTranscriptSlice {
    const allVisible = this.getVisibleTurns();
    const boundary = this._compactedBeforeTurnIndex;
    if (boundary === null) {
      return {
        turns: allVisible,
        hiddenCompactedTurnCount: 0,
        totalCompactedTurnCount: 0,
        hasCompactedHistory: false,
        compactedHistoryExpanded: false,
      };
    }

    let preCount = 0;
    for (const turn of allVisible) {
      if (turn.index < boundary) {
        preCount += 1;
      }
    }
    if (preCount === 0 || !collapseCompacted) {
      return {
        turns: allVisible,
        hiddenCompactedTurnCount: 0,
        totalCompactedTurnCount: 0,
        hasCompactedHistory: false,
        compactedHistoryExpanded: false,
      };
    }

    if (this._showCompactedHistory) {
      return {
        turns: allVisible,
        hiddenCompactedTurnCount: 0,
        totalCompactedTurnCount: preCount,
        hasCompactedHistory: true,
        compactedHistoryExpanded: true,
      };
    }

    return {
      turns: allVisible.filter((t) => t.index >= boundary),
      hiddenCompactedTurnCount: preCount,
      totalCompactedTurnCount: preCount,
      hasCompactedHistory: true,
      compactedHistoryExpanded: false,
    };
  }

  getToolById(toolCallId: string): ToolCallItem | undefined {
    return this._toolIndex.get(toolCallId)?.tool;
  }

  /**
   * Start a new interactive user turn (called when the local user submits a prompt).
   */
  beginUserTurn(
    text: string,
    attachments: readonly AttachmentItem[] = [],
    options: { readonly isReplaying?: boolean; readonly preserveRunningTools?: boolean } = {},
  ): TranscriptTurn {
    const now = this._now();
    // Defensively close any lingering running thoughts / deferred background turn
    if (this.activeTurn) {
      const prevTurn = this.activeTurn;
      this.finalizeRunningThoughts(prevTurn, { now });
      if (!options.isReplaying && !options.preserveRunningTools) {
        for (const task of this._detachedBgTasks.values()) {
          if (
            task.status === 'running' &&
            task.turnIndex === prevTurn.index &&
            task.awaitingToolCompletion === true &&
            !task.taskId &&
            !task.conversationId
          ) {
            task.status = 'completed';
            task.endedAt = now;
            this.syncToolBackgroundState(task.toolCallId, false);
            const tool = prevTurn.toolCalls.find((t) => t.toolCallId === task.toolCallId);
            if (tool && (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask')) {
              tool.awaitingPermission = false;
              tool.status = 'done';
              tool.endedAt = tool.endedAt ?? now;
              if (!tool.replayed) {
                tool.tookMs = tool.tookMs ?? Math.max(0, tool.endedAt - tool.startedAt);
              }
              this.syncSubagentsForTool(prevTurn, tool);
            }
          }
        }
      }
      if (prevTurn.status === 'streaming') {
        prevTurn.status = 'done';
        prevTurn.endedAt = prevTurn.endedAt ?? now;
      }
    }
    const index = this._turns.length;
    const turn: TranscriptTurn = {
      index,
      nodeId: `main.turn-${index}`,
      user: {
        id: `u-${this._idSeq++}`,
        text,
        timestamp: now,
        createdAt: now,
        timeLabel: formatTimeLabel(now),
        attachments: [...attachments],
      },
      timeline: [],
      thoughts: [],
      toolCalls: [],
      agents: [],
      assistantSegments: [],
      notices: [],
      assistantText: '',
      status: 'streaming',
      startedAt: now,
      createdAt: now,
      ...(options.isReplaying ? { replayed: true } : {}),
      revision: 0,
      settled: false,
      evicted: false,
    };
    this._turns.push(turn);
    this._activeTurnIndex = index;
    return turn;
  }

  /**
   * Roll back an unsettled empty tail turn created right before a transient busy
   * rejection on a concurrent steer `session/prompt`, restoring the prior turn as active.
   */
  rollbackEmptyTurn(turnIndex: number): boolean {
    if (turnIndex < 0 || turnIndex !== this._turns.length - 1) return false;
    const tail = this._turns[turnIndex];
    if (
      !tail ||
      tail.settled ||
      tail.timeline.length > 0 ||
      tail.toolCalls.length > 0 ||
      tail.notices.length > 0 ||
      tail.agents.length > 0 ||
      tail.thoughts.length > 0 ||
      tail.assistantSegments.length > 0
    ) {
      return false;
    }
    this._turns.pop();
    if (this._turns.length === 0) {
      this._activeTurnIndex = -1;
      return true;
    }
    const prev = this._turns[this._turns.length - 1]!;
    prev.status = 'streaming';
    prev.endedAt = undefined;
    this._activeTurnIndex = prev.index;
    this.bumpTurn(prev);
    return true;
  }

  /**
   * Finalize all running (or unclosed) thought blocks in the active turn
   * (e.g. when a tool call, assistant message, permission prompt, question,
   * plan/compaction/notice, or user cancellation interrupts thinking).
   */
  finalizeActiveThoughts(
    options: {
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
      readonly now?: number;
    } = {},
  ): number {
    const turn = this.activeTurn;
    if (!turn) return 0;
    return this.finalizeRunningThoughts(turn, options);
  }

  /**
   * Finalize the currently active turn (when `session/prompt` resolves or is cancelled).
   *
   * When `session/prompt` ends normally (`done`) while one or more ACP tool calls are
   * still `in_progress`/`pending`/`ask` (e.g. a long-running background `run_command`
   * whose `tool_call_update(completed)` arrives after `end_turn`), keep those tools
   * running, register them as detached background tasks awaiting tool completion, and
   * keep the turn open for seamless continuation until `finalizeBackgroundTurn()`.
   */
  finishActiveTurn(
    stopReason?: StopReason,
    statusOverride?: 'done' | 'cancelled' | 'error',
    errorMessage?: string,
    options: {
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
      /**
       * When `true` (used by live `AppController`), keep still-running async-capable
       * tools (`run_command`, `invoke_subagent`, `schedule`, `run_workflow`) active
       * across `end_turn` so OSC `done` waits for their real `tool_call_update`.
       */
      readonly preserveInFlightBackgroundTools?: boolean;
    } = {},
  ): TranscriptTurn | undefined {
    const turn = this.activeTurn;
    if (!turn) return undefined;

    const now = this._now();
    if (stopReason !== undefined) {
      turn.stopReason = stopReason;
    }
    if (errorMessage !== undefined) {
      turn.errorMessage = errorMessage;
    }
    const resolvedStatus =
      statusOverride ?? (stopReason === 'cancelled' ? 'cancelled' : 'done');

    // Finalize all running/unclosed thought blocks
    this.finalizeRunningThoughts(turn, {
      autoCollapseThought: options.autoCollapseThought ?? false,
      expandAllTools: options.expandAllTools ?? false,
      now,
    });

    // If the turn ended normally while async-capable ACP tools (bash/subagent/schedule/workflow)
    // are still actively running in the background, preserve their live running state & register
    // them as tracked background tasks so OSC `done` and turn settlement wait for real completion.
    if (options.preserveInFlightBackgroundTools && resolvedStatus === 'done' && !turn.replayed) {
      const stillRunningTools = turn.toolCalls.filter(
        (tool) =>
          (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') &&
          tool.endedAt === undefined &&
          this.isAsyncBackgroundCapableTool(tool),
      );
      if (stillRunningTools.length > 0) {
        for (const tool of stillRunningTools) {
          this.registerInFlightToolAsBackgroundTask(turn.index, tool);
        }
        if (stillRunningTools.some((tool) => !isToolDaemon(tool))) {
          return turn;
        }
      }
    }

    turn.endedAt = now;
    turn.status = resolvedStatus;

    // Finalize any remaining non-terminal tools & subagents on cancelled/error/finished turns
    for (const tool of turn.toolCalls) {
      const hasDetachedRunning =
        turn.status === 'done' &&
        this._detachedBgTasks.get(tool.toolCallId)?.status === 'running';
      if (tool.backgroundRunning && !hasDetachedRunning) {
        tool.backgroundRunning = false;
      }
      if (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') {
        tool.awaitingPermission = false;
        if (turn.status === 'cancelled') {
          tool.cancelled = true;
          tool.status = 'cancelled';
        } else if (turn.status === 'error') {
          tool.status = 'error';
        } else {
          tool.status = 'done';
        }
        tool.endedAt = tool.endedAt ?? now;
        if (!tool.replayed) {
          tool.tookMs = tool.tookMs ?? Math.max(0, tool.endedAt - tool.startedAt);
        }
        this.syncSubagentsForTool(turn, tool);
      }
    }

    if (turn.status === 'cancelled') {
      this.cancelActiveBackgroundTasks('cancelled');
    }

    this.bumpTurn(turn);
    this._activeTurnIndex = null;
    return turn;
  }

  /**
   * Finalize an active turn that stayed open waiting for background tool completion
   * and post-completion assistant summary chunks.
   */
  finalizeBackgroundTurn(
    options: {
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
      readonly terminalToolStatus?: 'done' | 'cancelled' | 'error';
      readonly terminalTurnStatus?: 'done' | 'cancelled' | 'error';
    } = {},
  ): TranscriptTurn | undefined {
    const turn = this.activeTurn;
    if (!turn) return undefined;

    const now = this._now();
    const terminalToolStatus = options.terminalToolStatus ?? 'done';
    const terminalTurnStatus = options.terminalTurnStatus ?? 'done';
    this.finalizeRunningThoughts(turn, {
      autoCollapseThought: options.autoCollapseThought ?? true,
      expandAllTools: options.expandAllTools ?? false,
      now,
    });
    for (const tool of turn.toolCalls) {
      const hasDetachedRunning =
        terminalTurnStatus === 'done' &&
        this._detachedBgTasks.get(tool.toolCallId)?.status === 'running';
      if (tool.backgroundRunning && !hasDetachedRunning) {
        tool.backgroundRunning = false;
      }
      if (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') {
        tool.awaitingPermission = false;
        if (terminalToolStatus === 'cancelled') {
          tool.cancelled = true;
        }
        tool.status = terminalToolStatus;
        tool.endedAt = tool.endedAt ?? now;
        if (!tool.replayed) {
          tool.tookMs = tool.tookMs ?? Math.max(0, tool.endedAt - tool.startedAt);
        }
        this.syncSubagentsForTool(turn, tool);
      }
    }
    if (turn.status === 'streaming' || terminalTurnStatus !== 'done') {
      turn.status = terminalTurnStatus;
      turn.endedAt = turn.endedAt ?? now;
    }
    this.bumpTurn(turn);
    this._activeTurnIndex = null;
    return turn;
  }

  /**
   * Finalize all streaming turns (e.g. after `session/load` replay finishes).
   */
  finalizeReplayedTurns(): void {
    const now = this._now();
    this._detachedBgTasks.clear();
    this._settledTranscriptTaskIds.clear();
    let hasAnyReplayedTodoState = false;
    for (const turn of this._turns) {
      if (turn.replayedUserTodoPhases !== undefined) {
        hasAnyReplayedTodoState = true;
      }
      if (turn.status === 'streaming') {
        turn.status = 'done';
        turn.endedAt = turn.endedAt ?? now;
      }
      this.finalizeRunningThoughts(turn, {
        autoCollapseThought: true,
        expandAllTools: false,
        now,
      });
      for (const tool of turn.toolCalls) {
        if (tool.backgroundRunning) {
          tool.backgroundRunning = false;
        }
        if (
          tool.status === 'pending' ||
          tool.status === 'running' ||
          tool.status === 'ask' ||
          tool.endedAt === undefined
        ) {
          tool.awaitingPermission = false;
          if (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') {
            tool.status = 'done';
          }
          tool.endedAt = tool.endedAt ?? now;
          if (tool.tookMs === undefined) {
            const parsedDur = extractToolDurationFromOutput(tool.outputText);
            if (parsedDur !== undefined) {
              tool.tookMs = parsedDur;
            } else if (!tool.replayed) {
              tool.tookMs = Math.max(0, tool.endedAt - tool.startedAt);
            }
          }
          this.syncSubagentsForTool(turn, tool);
        }
        if (
          tool.replayed &&
          (tool.isOmaTodo ||
            isOmaTodoToolName(tool.rawName, tool.title, tool.rawInput ?? tool.args))
        ) {
          hasAnyReplayedTodoState = true;
          tool.isOmaTodo = true;
          tool.displayName = 'todo';
          tool.targetKind = 'text';
          tool.title = 'Todo';
          tool.intent = undefined;
        }
      }
      this.bumpTurn(turn);
    }
    this._hasLiveTodoMutation = false;
    this._restoredAnchorMaxCount = null;
    this._userTodoAnchorFloor = 0;
    this._planEvents = this._planEvents.filter((e) => e.phaseRank === 0);
    if (hasAnyReplayedTodoState) {
      this.recomputeReplayedTodos();
    } else {
      this.deriveEffectivePlan();
    }
    this._activeTurnIndex = null;
  }

  /**
   * Consume an incoming ACP `session/update` notification.
   */
  applySessionUpdate(
    update: SessionUpdate | UnknownSessionUpdate,
    options: ApplySessionUpdateOptions = {},
  ): TranscriptUpdateOutcome {
    const autoCollapseThought = options.autoCollapseThought ?? true;
    const isReplaying = options.isReplaying ?? false;
    const showThinking = options.showThinking ?? true;
    const expandAllTools = options.expandAllTools ?? false;

    if (!isKnownSessionUpdate(update)) {
      return {
        handled: false,
        unknownUpdateType: String(update.sessionUpdate),
      };
    }

    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const chunkText = extractContentText(update.content);
        if (!chunkText) return { handled: true };
        const current = this.activeTurn;
        // During replay, or if there is no local user message yet, create/append a user message
        if (isReplaying) {
          const isAfterStandaloneCompact =
            current?.user !== undefined &&
            /^\/compact$/i.test(current.user.text.trim()) &&
            !/^\s/.test(chunkText);
          if (
            !current ||
            current.timeline.length > 0 ||
            current.status !== 'streaming' ||
            isAfterStandaloneCompact
          ) {
            if (current && current.status === 'streaming') {
              this.finishActiveTurn('end_turn', 'done');
            }
            this.beginUserTurn(chunkText, [], { isReplaying: true });
          } else if (current.user) {
            current.user.text += chunkText;
          } else {
            const now = this._now();
            current.user = {
              id: `u-${this._idSeq++}`,
              text: chunkText,
              timestamp: now,
              createdAt: now,
              timeLabel: formatTimeLabel(now),
              attachments: [],
            };
          }
          const activeUser = this.activeTurn?.user;
          if (activeUser && activeUser.text.includes('</system-reminder>')) {
            const extracted = extractUserTodoSyncReminderFromText(activeUser.text);
            if (extracted.hasReminder) {
              activeUser.text = extracted.strippedText;
              if (extracted.phases !== undefined && this.activeTurn) {
                this.activeTurn.replayedUserTodoPhases = cloneTodoPhases(extracted.phases);
                this.activeTurn.replayedUserTodoSeq = ++this._eventSeq;
                this.recomputeReplayedTodos();
              }
            }
          }
        } else if (!current) {
          this.reconcileBackgroundCompletionFromText(chunkText);
          this.beginUserTurn(chunkText);
        } else if (!current.user) {
          this.reconcileBackgroundCompletionFromText(chunkText);
          const now = this._now();
          current.user = {
            id: `u-${this._idSeq++}`,
            text: chunkText,
            timestamp: now,
            createdAt: now,
            timeLabel: formatTimeLabel(now),
            attachments: [],
          };
        } else {
          this.reconcileBackgroundCompletionFromText(chunkText);
        }
        return { handled: true };
      }

      case 'agent_thought_chunk': {
        const chunkText = extractContentText(update.content);
        const msgId = typeof update.messageId === 'string' ? update.messageId.trim() : '';
        if (!chunkText) {
          if (msgId && this.activeTurn) {
            this.activeTurn.forkMessageId = msgId;
          }
          return { handled: true };
        }
        const turn = this.ensureActiveTurn(isReplaying);
        if (msgId) {
          turn.forkMessageId = msgId;
        }
        const lastRef = turn.timeline[turn.timeline.length - 1];
        const lastThought =
          lastRef?.kind === 'thought'
            ? turn.thoughts.find((t) => t.id === lastRef.id)
            : undefined;

        if (lastThought && lastThought.status === 'running') {
          // Defensively ensure no earlier thought block remains running
          this.finalizeRunningThoughts(turn, {
            autoCollapseThought,
            expandAllTools,
            excludeThoughtId: lastThought.id,
          });
          lastThought.text += chunkText;
          if (msgId) lastThought.messageId = msgId;
        } else {
          // Close any earlier running thought blocks before starting a new one
          this.finalizeRunningThoughts(turn, { autoCollapseThought, expandAllTools });
          const thought: ThoughtBlock = {
            id: `th-${this._idSeq++}`,
            text: chunkText,
            ...(msgId ? { messageId: msgId } : {}),
            status: 'running',
            startedAt: this._now(),
            ...(isReplaying ? { replayed: true } : {}),
            open: showThinking && (!isReplaying || expandAllTools),
            userToggled: false,
          };
          turn.thoughts.push(thought);
          turn.timeline.push({ kind: 'thought', id: thought.id });
        }
        return { handled: true };
      }

      case 'agent_message_chunk': {
        const chunkText = extractContentText(update.content);
        const msgId = typeof update.messageId === 'string' ? update.messageId.trim() : '';
        if (!chunkText) {
          if (msgId && this.activeTurn) {
            this.activeTurn.forkMessageId = msgId;
          }
          if (this.activeTurn) {
            this.finalizeRunningThoughts(this.activeTurn, {
              autoCollapseThought,
              expandAllTools,
            });
          }
          return { handled: true };
        }
        const turn = this.ensureActiveTurn(isReplaying);
        if (msgId) {
          turn.forkMessageId = msgId;
        }

        // Complete any running thoughts; auto-collapse when configured & not manually toggled
        this.finalizeRunningThoughts(turn, { autoCollapseThought, expandAllTools });

        const lastRef = turn.timeline[turn.timeline.length - 1];
        const lastSeg =
          lastRef?.kind === 'assistant'
            ? turn.assistantSegments.find((s) => s.id === lastRef.id)
            : undefined;

        const now = this._now();
        if (lastSeg) {
          lastSeg.text += chunkText;
          lastSeg.updatedAt = now;
          if (msgId) lastSeg.messageId = msgId;
        } else {
          const seg: AssistantSegment = {
            id: `msg-${this._idSeq++}`,
            text: chunkText,
            ...(msgId ? { messageId: msgId } : {}),
            startedAt: now,
            updatedAt: now,
          };
          turn.assistantSegments.push(seg);
          turn.timeline.push({ kind: 'assistant', id: seg.id });
        }
        turn.assistantText += chunkText;
        return { handled: true };
      }

      case 'tool_call':
      case 'tool_call_update': {
        this.upsertToolCall(update, {
          defaultCollapsed: !expandAllTools,
          autoCollapseThought,
          expandAllTools,
          isReplaying,
        });
        return { handled: true };
      }

      case 'plan':
      case 'plan_update': {
        const now = this._now();
        if (this.activeTurn) {
          this.finalizeRunningThoughts(this.activeTurn, {
            autoCollapseThought,
            expandAllTools,
            now,
          });
        }
        const entries = update.entries ?? [];
        this._planEvents.push({
          phaseRank: isReplaying ? 0 : 2,
          seq: ++this._eventSeq,
          kind: 'direct_plan',
          op: entries.length === 0 ? 'clear' : 'set',
          entries: entries.map((e, idx) => ({
            id: `plan-${idx}`,
            text: e.content,
            ...(e.priority !== undefined ? { priority: e.priority } : {}),
            status: mapPlanStatusToChecklist(e.status),
          })),
          updatedAt: now,
        });
        this.deriveEffectivePlan();
        return { handled: true };
      }

      case 'plan_removed': {
        this._planEvents.push({
          phaseRank: isReplaying ? 0 : 2,
          seq: ++this._eventSeq,
          kind: 'direct_plan',
          op: 'remove',
          entries: [],
          updatedAt: this._now(),
        });
        this.deriveEffectivePlan();
        return { handled: true };
      }

      case 'usage_update': {
        return {
          handled: true,
          usage: {
            used: update.used,
            size: update.size,
            ...(update.cost ? { cost: update.cost } : {}),
          },
        };
      }

      case 'available_commands_update': {
        return {
          handled: true,
          availableCommands: update.availableCommands ?? [],
        };
      }

      case 'current_mode_update': {
        return {
          handled: true,
          currentModeId: update.currentModeId,
        };
      }

      case 'config_option_update': {
        return {
          handled: true,
          configOptions: update.configOptions,
        };
      }

      case 'session_info_update': {
        return {
          handled: true,
          sessionInfo: {
            ...(update.title !== undefined ? { title: update.title } : {}),
            ...(update.updatedAt !== undefined ? { updatedAt: update.updatedAt } : {}),
          },
        };
      }

      case 'compaction_update': {
        const text = extractNoticeText(update);
        const turn = this.ensureActiveTurn();
        const now = this._now();
        this.finalizeRunningThoughts(turn, { autoCollapseThought, expandAllTools, now });
        const existing = [...turn.notices].reverse().find((n) => n.kind === 'compaction');
        if (existing) {
          existing.status = update.status ?? existing.status;
          if (text) existing.text = text;
        } else {
          const notice: NoticeItem = {
            id: `notice-${this._idSeq++}`,
            kind: 'compaction',
            level: 'info',
            ...(update.status !== undefined ? { status: update.status } : {}),
            text: text || 'Context compaction in progress...',
            summaryText: '',
            collapsed: true,
            timestamp: now,
          };
          turn.notices.push(notice);
          turn.timeline.push({ kind: 'notice', id: notice.id });
        }
        this.bumpTurn(turn);
        const st = (update.status ?? '').trim().toLowerCase();
        const isCompleted =
          st === 'done' ||
          st === 'completed' ||
          st === 'complete' ||
          st === 'finished' ||
          st === 'success' ||
          (st === '' && !/in progress|compacting|starting|pending/i.test(text));
        if (isCompleted) {
          this.markCompactedAtTurn(turn.index);
        }
        return { handled: true };
      }

      case 'compaction_summary_chunk': {
        const chunk = extractNoticeText(update);
        if (!chunk) return { handled: true };
        const turn = this.ensureActiveTurn();
        const now = this._now();
        this.finalizeRunningThoughts(turn, { autoCollapseThought, expandAllTools, now });
        const existing = [...turn.notices].reverse().find((n) => n.kind === 'compaction');
        if (existing) {
          existing.summaryText += chunk;
        } else {
          const notice: NoticeItem = {
            id: `notice-${this._idSeq++}`,
            kind: 'compaction',
            level: 'info',
            text: 'Context compacted',
            summaryText: chunk,
            collapsed: true,
            timestamp: now,
          };
          turn.notices.push(notice);
          turn.timeline.push({ kind: 'notice', id: notice.id });
        }
        this.bumpTurn(turn);
        this.markCompactedAtTurn(turn.index);
        return { handled: true };
      }

      case 'notice': {
        const text = extractNoticeText(update);
        if (!text) return { handled: true };
        const turn = this.ensureActiveTurn();
        const now = this._now();
        this.finalizeRunningThoughts(turn, { autoCollapseThought, expandAllTools, now });
        const rawLevel = (update.level ?? 'info').toLowerCase();
        const level: NoticeItem['level'] =
          rawLevel === 'error'
            ? 'error'
            : rawLevel === 'warn' || rawLevel === 'warning'
              ? 'warning'
              : 'info';
        const notice: NoticeItem = {
          id: `notice-${this._idSeq++}`,
          kind: 'notice',
          level,
          ...(update.status !== undefined ? { status: update.status } : {}),
          text,
          summaryText: '',
          collapsed: false,
          timestamp: now,
        };
        turn.notices.push(notice);
        turn.timeline.push({ kind: 'notice', id: notice.id });
        if (!isReplaying) {
          this.reconcileBackgroundCompletionFromText(text);
        }
        return { handled: true };
      }
    }
  }

  /**
   * Bind an incoming `session/request_permission` to its tool card (creating a
   * placeholder tool card if the `tool_call` update hasn't arrived yet, per DESIGN.md 4.2.3 #3).
   */
  attachPermissionRequest(
    requestId: JsonRpcId,
    toolCall: PermissionToolCallRef,
    mapped: MappedPermissionOptions,
    options: {
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
    } = {},
  ): ToolCallItem {
    const tool = this.upsertToolCall(
      {
        toolCallId: toolCall.toolCallId,
        status: toolCall.status ?? 'pending',
        kind: toolCall.kind,
        name: toolCall.name,
        title: toolCall.title,
        rawInput: toolCall.rawInput,
        locations: toolCall.locations,
        content: toolCall.content,
        _meta: toolCall._meta,
      },
      {
        autoCollapseThought: options.autoCollapseThought ?? true,
        expandAllTools: options.expandAllTools ?? false,
      },
    );

    tool.awaitingPermission = true;
    tool.permissionRequestId = requestId;
    tool.ask = mapped.ask;
    if (mapped.autoReview) {
      tool.autoReview = mapped.autoReview;
    }
    tool.endedAt = undefined;
    tool.tookMs = undefined;
    tool.cancelled = false;
    tool.status = mapAcpToolStatusToTsp(tool.acpStatus, {
      awaitingPermission: true,
      cancelled: tool.cancelled,
      exitCode: tool.exitCode,
      timedOut: tool.timedOut,
      backgroundRunning: tool.backgroundRunning,
    });

    const entry = this._toolIndex.get(tool.toolCallId);
    const turn = entry ? this._turns[entry.turnIndex] : undefined;
    if (turn) {
      this.syncSubagentsForTool(turn, tool);
    }

    return tool;
  }

  /**
   * Update tool card after a permission decision (`once` | `always` | `denied` | `cancelled`).
   */
  resolvePermissionOnTool(toolCallId: string, decision: ApprovalDecision): ToolCallItem | undefined {
    const found = this._toolIndex.get(toolCallId);
    if (!found) return undefined;
    const { tool, turnIndex } = found;

    tool.awaitingPermission = false;
    tool.permissionRequestId = undefined;

    if (decision === 'cancelled') {
      const now = this._now();
      tool.cancelled = true;
      tool.status = 'cancelled';
      tool.endedAt = tool.endedAt ?? now;
      tool.tookMs = tool.tookMs ?? Math.max(0, tool.endedAt - tool.startedAt);
    } else {
      tool.approved = decision;
      if (decision === 'denied') {
        const now = this._now();
        tool.status = 'cancelled';
        tool.endedAt = tool.endedAt ?? now;
        tool.tookMs = tool.tookMs ?? Math.max(0, tool.endedAt - tool.startedAt);
      } else {
        tool.status = mapAcpToolStatusToTsp(tool.acpStatus, {
          awaitingPermission: false,
          cancelled: tool.cancelled,
          exitCode: tool.exitCode,
          timedOut: tool.timedOut,
          backgroundRunning: tool.backgroundRunning,
        });
      }
    }

    const turn = this._turns[turnIndex];
    if (turn) {
      this.syncSubagentsForTool(turn, tool);
      this.bumpTurn(turn);
    }
    return tool;
  }

  toggleThought(thoughtId: string, open?: boolean): boolean {
    for (const turn of this._turns) {
      const thought = turn.thoughts.find((t) => t.id === thoughtId);
      if (thought) {
        thought.open = open !== undefined ? open : !thought.open;
        thought.userToggled = true;
        this.bumpTurn(turn);
        return true;
      }
    }
    return false;
  }

  toggleTool(toolCallId: string, collapsed?: boolean): boolean {
    const found = this._toolIndex.get(toolCallId);
    if (!found) return false;
    found.tool.collapsed = collapsed !== undefined ? collapsed : !found.tool.collapsed;
    found.tool.userToggled = true;
    this.bumpTurn(this._turns[found.turnIndex]);
    return true;
  }

  /**
   * Apply a global collapse/expand policy across all tools (e.g. `Ctrl+O`).
   */
  setAllToolsCollapsed(collapsed: boolean): void {
    for (const turn of this._turns) {
      for (const tool of turn.toolCalls) {
        tool.collapsed = collapsed;
        tool.userToggled = false;
      }
      this.bumpTurn(turn);
    }
  }

  /**
   * Apply a global open/collapse policy across all thought blocks (e.g. `Ctrl+O`).
   */
  setAllThoughtsOpen(open: boolean): void {
    for (const turn of this._turns) {
      for (const thought of turn.thoughts) {
        thought.open = open;
        thought.userToggled = false;
      }
      this.bumpTurn(turn);
    }
  }

  /**
   * Resolve whether a thought block should be expanded under global `showThinking` toggle.
   * Aligned with `omp`: `expandAllTools` (`Ctrl+O`) is decoupled from thinking blocks.
   */
  isThoughtOpen(
    thought: ThoughtBlock,
    options: { readonly showThinking: boolean; readonly expandAllTools?: boolean },
  ): boolean {
    if (!options.showThinking && thought.status !== 'running') return false;
    return thought.open;
  }

  /**
   * Resolve whether a tool card should be collapsed under global `expandAllTools` toggle.
   */
  isToolCollapsed(tool: ToolCallItem, expandAllTools: boolean): boolean {
    if (tool.userToggled) return tool.collapsed;
    return expandAllTools ? false : tool.collapsed;
  }

  toggleNotice(noticeId: string, collapsed?: boolean): boolean {
    for (const turn of this._turns) {
      const notice = turn.notices.find((n) => n.id === noticeId);
      if (notice) {
        notice.collapsed = collapsed !== undefined ? collapsed : !notice.collapsed;
        this.bumpTurn(turn);
        return true;
      }
    }
    return false;
  }

  toggleAgent(agentId: string, collapsed?: boolean): boolean {
    for (const turn of this._turns) {
      const agent = turn.agents.find((a) => a.id === agentId);
      if (agent) {
        agent.collapsed = collapsed !== undefined ? collapsed : !(agent.collapsed ?? true);
        this.bumpTurn(turn);
        return true;
      }
    }
    return false;
  }

  /**
   * Record that `surface.settle(...)` was issued for a completed turn or one of its flat top-level nodes.
   */
  markSettled(nodeIdOrTurnIndex: string | number): boolean {
    const nodeId =
      typeof nodeIdOrTurnIndex === 'number'
        ? `main.turn-${nodeIdOrTurnIndex}`
        : nodeIdOrTurnIndex;
    if (this._evictedIds.has(nodeId)) return false;
    this._settledIds.add(nodeId);
    const flatMatch = /^main\.t(\d+)-/.exec(nodeId);
    const turn = flatMatch
      ? this._turns[Number(flatMatch[1])]
      : this._turns.find((t) => t.nodeId === nodeId);
    if (turn) {
      turn.settled = true;
    }
    return true;
  }

  /**
   * Record Tern `GoneEvent` evicted turn node IDs so future frames do not target dropped nodes.
   */
  markEvicted(ids: readonly string[]): string[] {
    const newlyEvicted: string[] = [];
    for (const id of ids) {
      if (!this._evictedIds.has(id)) {
        this._evictedIds.add(id);
        this._settledIds.delete(id);
        newlyEvicted.push(id);
      }
      const turn = this._turns.find((t) => t.nodeId === id);
      if (turn) {
        turn.evicted = true;
        turn.settled = false;
      }
    }
    return newlyEvicted;
  }

  /**
   * Return the N-th most recent non-empty assistant Markdown reply (`1` = latest, for `/copy [n]`).
   */
  getAssistantMarkdownByReverseIndex(reverseIndex = 1): string | null {
    if (!Number.isInteger(reverseIndex) || reverseIndex < 1) {
      return null;
    }
    let seen = 0;
    for (let i = this._turns.length - 1; i >= 0; i--) {
      const turn = this._turns[i];
      if (turn && turn.assistantText.trim().length > 0) {
        seen++;
        if (seen === reverseIndex) {
          return turn.assistantText;
        }
      }
    }
    return null;
  }

  /**
   * Return the latest non-empty assistant Markdown reply (for `/copy`).
   */
  getLastAssistantMarkdown(): string | null {
    return this.getAssistantMarkdownByReverseIndex(1);
  }

  /**
   * Estimate context window token breakdown across user, assistant, thought, and tool content
   * for the `/context` info overlay.
   */
  estimateContextBreakdown(
    usage?: { readonly used: number; readonly size: number } | null,
  ): ContextBreakdown {
    let userChars = 0;
    let assistantChars = 0;
    let thoughtChars = 0;
    let toolChars = 0;

    let userTokens = 0;
    let assistantTokens = 0;
    let thoughtTokens = 0;
    let toolTokens = 0;

    for (const turn of this._turns) {
      if (turn.user) {
        const userText = turn.user.text;
        userChars += userText.length;
        userTokens += estimateTokensFromText(userText);
        for (const att of turn.user.attachments) {
          const attLabel = att.path ?? att.name;
          userChars += attLabel.length;
          userTokens += estimateTokensFromText(attLabel);
        }
      }

      if (turn.assistantText.length > 0) {
        assistantChars += turn.assistantText.length;
        assistantTokens += estimateTokensFromText(turn.assistantText);
      }

      for (const thought of turn.thoughts) {
        if (thought.text.length > 0) {
          thoughtChars += thought.text.length;
          thoughtTokens += estimateTokensFromText(thought.text);
        }
      }

      for (const tool of turn.toolCalls) {
        const pieces: string[] = [tool.title];
        if (tool.target) pieces.push(tool.target);
        if (tool.outputText) pieces.push(tool.outputText);
        for (const diff of tool.diffs) {
          pieces.push(diff.path);
          if (diff.oldText) pieces.push(diff.oldText);
          if (diff.newText) pieces.push(diff.newText);
          if (diff.patchText) pieces.push(diff.patchText);
        }
        const joined = pieces.join('\n');
        toolChars += joined.length;
        toolTokens += estimateTokensFromText(joined);
      }
    }

    const totalChars = userChars + assistantChars + thoughtChars + toolChars;
    const totalEstimatedTokens = userTokens + assistantTokens + thoughtTokens + toolTokens;
    const pct = (tokens: number): number =>
      totalEstimatedTokens > 0
        ? Math.round((tokens / totalEstimatedTokens) * 1000) / 10
        : 0;

    const categories: readonly ContextCategoryEstimate[] = [
      { category: 'user', chars: userChars, estimatedTokens: userTokens, sharePercent: pct(userTokens) },
      { category: 'assistant', chars: assistantChars, estimatedTokens: assistantTokens, sharePercent: pct(assistantTokens) },
      { category: 'thought', chars: thoughtChars, estimatedTokens: thoughtTokens, sharePercent: pct(thoughtTokens) },
      { category: 'tool', chars: toolChars, estimatedTokens: toolTokens, sharePercent: pct(toolTokens) },
    ];

    const hasUsage = Boolean(usage && usage.size > 0);
    const usedPercent =
      hasUsage && usage
        ? Math.min(100, Math.round((usage.used / usage.size) * 1000) / 10)
        : undefined;

    return {
      categories,
      totalChars,
      totalEstimatedTokens,
      turnCount: this._turns.length,
      userChars,
      assistantChars,
      thoughtChars,
      toolChars,
      ...(hasUsage && usage
        ? {
            reportedUsedTokens: usage.used,
            contextWindowSize: usage.size,
            usedPercent,
          }
        : {}),
    };
  }

  /**
   * Returns `true` when the active turn currently has an in-flight tool call
   * (`pending` / `running` / `ask` with `endedAt === undefined`).
   */
  hasInFlightToolCall(): boolean {
    const turn = this.activeTurn;
    if (!turn) return false;
    for (const tool of turn.toolCalls) {
      if (
        (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') &&
        tool.endedAt === undefined
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns `true` when there is any active in-flight tool call (`pending`/`running`/`ask`)
   * in a streaming turn OR any detached background task (`run_command`, `invoke_subagent`,
   * `schedule`, `run_workflow`) still running after `end_turn`.
   */
  hasActiveBackgroundTasks(): boolean {
    for (const task of this._detachedBgTasks.values()) {
      if (task.status === 'running' && !task.isDaemon) return true;
    }
    const turn = this.activeTurn;
    if (turn && turn.status === 'streaming') {
      for (const tool of turn.toolCalls) {
        if (this._detachedBgTasks.get(tool.toolCallId)?.isDaemon === true) continue;
        if (
          (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') &&
          tool.endedAt === undefined
        ) {
          return true;
        }
      }
      for (const ag of turn.agents) {
        if ((ag.status === 'pending' || ag.status === 'running') && ag.endedAt === undefined) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Returns `true` when at least one non-blocking daemon task is currently running.
   */
  hasRunningDaemonTasks(): boolean {
    for (const task of this._detachedBgTasks.values()) {
      if (task.status === 'running' && task.isDaemon === true) return true;
    }
    return false;
  }

  /**
   * Demote a running non-daemon background task to a non-blocking daemon without
   * cancelling or terminating the underlying process.
   */
  markBackgroundTaskAsDaemon(idOrTaskId: string): DetachedBackgroundTask | null {
    const target = idOrTaskId.trim();
    if (!target) return null;
    for (const task of this._detachedBgTasks.values()) {
      if (task.status !== 'running' || task.isDaemon) continue;
      if (
        task.id === target ||
        task.toolCallId === target ||
        task.taskId === target ||
        task.conversationId === target
      ) {
        task.isDaemon = true;
        const entry = this._toolIndex.get(task.toolCallId);
        if (entry) {
          this.bumpTurn(this._turns[entry.turnIndex]);
        }
        return task;
      }
    }
    return null;
  }

  /**
   * List all detached background tasks tracked in this session (running and settled).
   */
  getDetachedBackgroundTasks(): readonly DetachedBackgroundTask[] {
    return [...this._detachedBgTasks.values()];
  }

  /**
   * Mark a specific detached background task (matched by `id`, `toolCallId`, `taskId`,
   * or `conversationId`) as settled.
   */
  completeBackgroundTask(
    idOrTaskId: string,
    status: 'completed' | 'failed' | 'cancelled' = 'completed',
    endedAt?: number,
  ): boolean {
    const target = idOrTaskId.trim();
    if (!target) return false;
    this._settledTranscriptTaskIds.add(target);
    const endTs = endedAt ?? this._now();
    let updated = false;
    for (const task of this._detachedBgTasks.values()) {
      if (task.status !== 'running') continue;
      if (
        task.id === target ||
        task.toolCallId === target ||
        task.taskId === target ||
        task.conversationId === target
      ) {
        task.status = status;
        task.endedAt = endTs;
        if (task.taskId) {
          this._settledTranscriptTaskIds.add(task.taskId);
        }
        this.syncToolBackgroundState(task.toolCallId, false, task.taskId, status);
        updated = true;
      }
    }
    return updated;
  }

  /**
   * Cancel or settle all currently running detached background tasks (e.g. when the user
   * presses Stop / `Esc` / `Ctrl+C` during background execution).
   */
  cancelActiveBackgroundTasks(
    status: 'cancelled' | 'completed' = 'cancelled',
    options?: { readonly includeDaemons?: boolean },
  ): number {
    const now = this._now();
    const includeDaemons = options?.includeDaemons === true;
    let count = 0;
    for (const task of this._detachedBgTasks.values()) {
      if (task.status === 'running' && (includeDaemons || !task.isDaemon)) {
        task.status = status;
        task.endedAt = now;
        if (task.taskId) {
          this._settledTranscriptTaskIds.add(task.taskId);
        }
        this.syncToolBackgroundState(task.toolCallId, false, task.taskId, status);
        count += 1;
      }
    }
    return count;
  }

  private findMatchingUnlabeledRunningTask(
    rec: TranscriptBackgroundTaskRecord,
    requireTimeAndTypeForTerminal = false,
  ): DetachedBackgroundTask | undefined {
    const unlabeledRunning = [...this._detachedBgTasks.values()].filter(
      (t) =>
        t.status === 'running' &&
        !t.taskId &&
        t.agentKind !== 'subagent' &&
        !t.id.startsWith('transcript:'),
    );
    if (unlabeledRunning.length === 0) return undefined;

    const preferred = rec.scheduleKind
      ? unlabeledRunning.filter((t) => t.type === 'schedule')
      : unlabeledRunning;
    const pool =
      preferred.length > 0
        ? preferred
        : requireTimeAndTypeForTerminal && rec.scheduleKind
          ? []
          : unlabeledRunning;
    if (pool.length === 0) return undefined;

    if (rec.description) {
      const normDesc = rec.description.replace(/\s+/g, ' ').trim().toLowerCase();
      const descMatch = pool.find((t) => {
        const fields = [t.command, t.title, t.label]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.replace(/\s+/g, ' ').trim().toLowerCase());
        return fields.some((f) => f === normDesc || f.includes(normDesc) || normDesc.includes(f));
      });
      if (descMatch) return descMatch;
    }

    if (pool.length === 1) {
      const sole = pool[0]!;
      if (
        !requireTimeAndTypeForTerminal ||
        rec.startedAt === undefined ||
        Math.abs(sole.startedAt - rec.startedAt) <= 60_000
      ) {
        return sole;
      }
    }
    return undefined;
  }

  /**
   * Reconcile `transcript.jsonl` background task transitions (such as `agy 1.5.14 acp`
   * silently moving a >10s `run_command` to `status: "RUNNING"` without emitting an ACP
   * `tool_call_update`) against active tool calls and detached task records.
   */
  syncTranscriptBackgroundTasks(records: readonly TranscriptBackgroundTaskRecord[]): boolean {
    if (records.length === 0) return false;
    let changed = false;

    for (const rec of records) {
      if (rec.status !== 'running') {
        this._settledTranscriptTaskIds.add(rec.taskId);
        if (this.completeBackgroundTask(rec.taskId, rec.status, rec.endedAt)) {
          changed = true;
          continue;
        }
        if (rec.exactIdOnly === true) {
          continue;
        }
        const matchedUnlabeled = this.findMatchingUnlabeledRunningTask(rec, true);
        if (matchedUnlabeled) {
          this._detachedBgTasks.set(matchedUnlabeled.id, {
            ...matchedUnlabeled,
            taskId: rec.taskId,
            ...(rec.scheduleKind ? { scheduleKind: rec.scheduleKind } : {}),
            status: rec.status,
            endedAt: rec.endedAt ?? this._now(),
          });
          this.syncToolBackgroundState(
            matchedUnlabeled.toolCallId,
            false,
            rec.taskId,
            rec.status,
          );
          changed = true;
        }
      }
    }

    for (const rec of records) {
      if (rec.status !== 'running') continue;
      if (this._settledTranscriptTaskIds.has(rec.taskId)) continue;

      let existingTracked: DetachedBackgroundTask | undefined;
      for (const task of this._detachedBgTasks.values()) {
        if (task.taskId === rec.taskId || task.conversationId === rec.taskId) {
          existingTracked = task;
          break;
        }
      }
      if (existingTracked) {
        if (rec.isDaemon === true && existingTracked.status === 'running' && !existingTracked.isDaemon) {
          existingTracked.isDaemon = true;
          changed = true;
        }
        if (rec.title && !existingTracked.title) {
          existingTracked.title = rec.title;
          changed = true;
        }
        continue;
      }

      if (rec.agentKind === 'subagent') {
        const recentTurns: TranscriptTurn[] = [];
        for (let ti = this._turns.length - 1; ti >= 0 && recentTurns.length < 2; ti--) {
          const turn = this._turns[ti];
          if (turn && !turn.replayed) {
            recentTurns.push(turn);
          }
        }
        const candidates: Array<{ readonly turnIndex: number; readonly tool: ToolCallItem }> = [];
        for (const turn of recentTurns) {
          for (const tool of turn.toolCalls) {
            if (!isInvokeSubagentTool(tool)) continue;
            if (this._detachedBgTasks.has(tool.toolCallId)) continue;
            if (tool.backgroundTaskId) continue;
            candidates.push({ turnIndex: turn.index, tool });
          }
        }
        let matchedSub = rec.title
          ? candidates.find(
              c => extractInvokeSubagentDetails(c.tool).name.toLowerCase() === rec.title!.toLowerCase(),
            )
          : undefined;
        if (!matchedSub && rec.description) {
          const normDesc = rec.description.replace(/\s+/g, ' ').trim().toLowerCase();
          matchedSub = candidates.find(c => {
            const task = extractInvokeSubagentDetails(c.tool).task;
            if (!task) return false;
            const nt = task.replace(/\s+/g, ' ').trim().toLowerCase();
            return nt === normDesc || nt.includes(normDesc) || normDesc.includes(nt);
          });
        }
        if (!matchedSub) {
          matchedSub = candidates[0];
        }

        if (matchedSub) {
          const details = extractInvokeSubagentDetails(matchedSub.tool);
          const name = details.name !== 'subagent' ? details.name : (rec.title || details.name);
          const taskDesc = details.task ?? rec.description;
          const label = taskDesc ? `${name}: ${collapseSingleLine(taskDesc, 72)}` : name;
          this._detachedBgTasks.set(matchedSub.tool.toolCallId, {
            id: `${matchedSub.tool.toolCallId}:${name}`,
            toolCallId: matchedSub.tool.toolCallId,
            taskId: rec.taskId,
            conversationId: rec.taskId,
            type: 'task',
            agentKind: 'subagent',
            label,
            ...(taskDesc ? { title: taskDesc } : {}),
            ...(details.agentType || rec.agentType
              ? { agentType: details.agentType ?? rec.agentType }
              : {}),
            ...(details.model || rec.model ? { model: details.model ?? rec.model } : {}),
            ...(details.workspace ? { workspace: details.workspace } : {}),
            startedAt: rec.startedAt ?? matchedSub.tool.startedAt,
            turnIndex: matchedSub.turnIndex,
            status: 'running',
            outputText: matchedSub.tool.outputText,
          });
          this.syncToolBackgroundState(matchedSub.tool.toolCallId, true, rec.taskId);
          changed = true;
          continue;
        }

        const syntheticId = `transcript:${rec.taskId}`;
        if (this._detachedBgTasks.has(syntheticId)) continue;
        const name = rec.title || 'subagent';
        const taskDesc = rec.description;
        const label = taskDesc ? `${name}: ${collapseSingleLine(taskDesc, 72)}` : name;
        this._detachedBgTasks.set(syntheticId, {
          id: syntheticId,
          toolCallId: syntheticId,
          taskId: rec.taskId,
          conversationId: rec.taskId,
          type: 'task',
          agentKind: 'subagent',
          label,
          ...(rec.title ? { title: rec.title } : taskDesc ? { title: taskDesc } : {}),
          ...(rec.agentType ? { agentType: rec.agentType } : {}),
          ...(rec.model ? { model: rec.model } : {}),
          startedAt: rec.startedAt ?? this._now(),
          turnIndex: Math.max(0, this._turns.length - 1),
          status: 'running',
          outputText: '',
        });
        changed = true;
        continue;
      }

      const matched = this.findMatchingInFlightToolForTranscriptTask(rec);
      if (matched) {
        const existing = this._detachedBgTasks.get(matched.tool.toolCallId);
        if (existing && existing.status !== 'running') {
          continue;
        }
        const jobType = rec.scheduleKind
          ? 'schedule'
          : (classifyNonAgentJobType(matched.tool) ?? 'bash');
        const inputRec = asRecord(matched.tool.args) ?? asRecord(matched.tool.rawInput);
        const command =
          rec.description ||
          matched.tool.target ||
          firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']) ||
          (matched.tool.title.toLowerCase() !== 'bash' ? matched.tool.title : undefined);
        const label = collapseSingleLine(command ?? matched.tool.title ?? rec.taskId, 88);
        const isDaemon = Boolean(rec.isDaemon || isToolDaemon(matched.tool) || existing?.isDaemon);
        const resolvedTitle =
          rec.title ||
          matched.tool.intent ||
          (matched.tool.title &&
          matched.tool.title !== command &&
          !/^(?:run_command|bash|shell|exec)$/i.test(matched.tool.title.trim())
            ? matched.tool.title
            : undefined);
        this._detachedBgTasks.set(matched.tool.toolCallId, {
          id: matched.tool.toolCallId,
          toolCallId: matched.tool.toolCallId,
          taskId: rec.taskId,
          type: jobType,
          ...(rec.scheduleKind ? { scheduleKind: rec.scheduleKind } : {}),
          ...(isDaemon ? { isDaemon: true } : {}),
          label,
          ...(command ? { command } : {}),
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          startedAt: existing?.startedAt ?? rec.startedAt ?? matched.tool.startedAt,
          turnIndex: matched.turnIndex,
          status: 'running',
          outputText: matched.tool.outputText || (rec.logPath ? `Log: ${rec.logPath}` : ''),
          awaitingToolCompletion: true,
        });
        this.syncToolBackgroundState(matched.tool.toolCallId, true, rec.taskId);
        changed = true;
      } else {
        // 1. Bind rec.taskId to an unlabeled running non-subagent detached task if present
        const targetTask = this.findMatchingUnlabeledRunningTask(rec, false);
        if (targetTask) {
          const isDaemon = Boolean(rec.isDaemon || targetTask.isDaemon);
          this._detachedBgTasks.set(targetTask.id, {
            ...targetTask,
            taskId: rec.taskId,
            ...(rec.scheduleKind ? { scheduleKind: rec.scheduleKind } : {}),
            ...(isDaemon ? { isDaemon: true } : {}),
            ...(rec.title && !targetTask.title ? { title: rec.title } : {}),
          });
          this.syncToolBackgroundState(targetTask.toolCallId, true, rec.taskId);
          changed = true;
          continue;
        }

        // 2. Skip spawning a synthetic entry if the active/latest turn already completed a matching tool call
        const candidateTurns: TranscriptTurn[] = [];
        if (this.activeTurn) candidateTurns.push(this.activeTurn);
        const latestTurn = this._turns[this._turns.length - 1];
        if (latestTurn && latestTurn !== this.activeTurn) candidateTurns.push(latestTurn);
        const alreadyCompletedInTurn = candidateTurns.some((turn) =>
          turn.toolCalls.some((tool) => {
            if (tool.status !== 'done' && tool.status !== 'error' && tool.status !== 'cancelled') {
              return false;
            }
            if (tool.endedAt === undefined || tool.backgroundRunning || tool.backgroundTaskId) {
              return false;
            }
            if (this._detachedBgTasks.has(tool.toolCallId)) return false;
            if (!this.matchesToolCommandDescription(tool, rec.description)) return false;
            if (rec.startedAt !== undefined) {
              return (
                tool.endedAt >= rec.startedAt - 2_000 &&
                Math.abs(tool.startedAt - rec.startedAt) <= 60_000
              );
            }
            return tool.exitCode !== undefined;
          }),
        );
        if (alreadyCompletedInTurn) {
          this._settledTranscriptTaskIds.add(rec.taskId);
          continue;
        }

        const syntheticId = `transcript:${rec.taskId}`;
        if (this._detachedBgTasks.has(syntheticId)) continue;
        const label = collapseSingleLine(rec.description || rec.taskId, 88);
        this._detachedBgTasks.set(syntheticId, {
          id: syntheticId,
          toolCallId: syntheticId,
          taskId: rec.taskId,
          type: rec.scheduleKind ? 'schedule' : 'bash',
          ...(rec.scheduleKind ? { scheduleKind: rec.scheduleKind } : {}),
          ...(rec.isDaemon ? { isDaemon: true } : {}),
          label,
          ...(rec.description ? { command: rec.description } : {}),
          ...(rec.title ? { title: rec.title } : {}),
          startedAt: rec.startedAt ?? this._now(),
          turnIndex: Math.max(0, this._turns.length - 1),
          status: 'running',
          outputText: rec.logPath ? `Log: ${rec.logPath}` : '',
        });
        changed = true;
      }
    }

    return changed;
  }

  /**
   * Aggregate running & recent background commands, scheduled/workflow/managed tasks,
   * detached background tasks (surviving `end_turn`), and subagent/swarm jobs for
   * the dock HUD (`omp.hud`) and `/jobs` (`omp.overlay.jobs`).
   *
   * Strict invariants (aligned 1:1 with `omp` + stopwatch rule):
   * - In-flight tool calls require `endedAt === undefined && turn.status === 'streaming'` so
   *   `finishActiveTurn` / `finalizeReplayedTurns` / cancellation zeroes non-detached running counts.
   * - Detached background tasks (async `run_command`, `invoke_subagent`, `schedule`, `run_workflow`)
   *   remain `running` across `end_turn` until completed by `manage_task`, a completion notice,
   *   or explicit user cancellation.
   * - `runningJobCount` counts ONLY non-agent jobs (`agentId === undefined`) matching `omp`.
   */
  getBackgroundJobsSnapshot(): BackgroundJobsSnapshot {
    const running: BackgroundJobItem[] = [];
    const recent: BackgroundJobItem[] = [];
    let runningJobCount = 0;
    let runningDaemonCount = 0;
    let runningSubagentCount = 0;
    let runningSwarmAgentCount = 0;
    let inspectableAgentCount = 0;
    let detachedTaskCount = 0;

    // 1. Emit detached background tasks first and index their toolCallIds to avoid duplicates
    const detachedToolCallIds = new Set<string>();
    for (const task of this._detachedBgTasks.values()) {
      detachedToolCallIds.add(task.toolCallId);
      const isRunning = task.status === 'running';
      if (isRunning) {
        if (task.isDaemon) {
          runningDaemonCount += 1;
          runningJobCount += 1;
        } else {
          detachedTaskCount += 1;
          if (task.agentKind === 'subagent') {
            runningSubagentCount += 1;
          } else {
            runningJobCount += 1;
          }
        }
      }
      if (task.agentKind === 'subagent') {
        inspectableAgentCount += 1;
      }
      const tookMs =
        !isRunning && task.endedAt !== undefined
          ? Math.max(0, task.endedAt - task.startedAt)
          : undefined;
      const taskTurn = this._turns.find(t => t.index === task.turnIndex);
      const isReplayedTask = Boolean(taskTurn?.replayed);
      const item: BackgroundJobItem = {
        id: task.id,
        toolCallId: task.toolCallId,
        ...(task.taskId ? { taskId: task.taskId } : {}),
        type: task.type,
        status: task.status,
        label: task.label,
        ...(task.command ? { command: task.command } : {}),
        ...(task.title ? { title: task.title } : {}),
        outputText: task.outputText,
        ...(task.isDaemon ? { isDaemon: true } : {}),
        isDetached: true,
        ...(isReplayedTask ? { replayed: true } : {}),
        startedAt: task.startedAt,
        ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
        ...(tookMs !== undefined ? { tookMs } : {}),
        turnIndex: task.turnIndex,
        ...(task.agentKind === 'subagent'
          ? {
              agentId: task.id,
              agentKind: 'subagent' as const,
              ...(task.agentType ? { agentType: task.agentType } : {}),
              ...(task.workspace ? { workspace: task.workspace } : {}),
              ...(task.conversationId ? { conversationId: task.conversationId } : {}),
            }
          : {}),
        ...(task.model ? { model: task.model } : {}),
      };
      if (isRunning) running.push(item);
      else recent.push(item);
    }

    const activeSubagentNameByToolId = new Map<string, string>();
    for (const turn of this._turns) {
      const turnStreaming = turn.status === 'streaming';
      const agentsByToolId = new Map<string, SubagentEntry[]>();
      for (const ag of turn.agents) {
        if (ag.kind === 'subagent' && ag.name.toLowerCase() !== 'subagent') {
          activeSubagentNameByToolId.set(ag.toolCallId, ag.name);
        }
        const list = agentsByToolId.get(ag.toolCallId);
        if (list) list.push(ag);
        else agentsByToolId.set(ag.toolCallId, [ag]);
      }

      for (const tool of turn.toolCalls) {
        if (detachedToolCallIds.has(tool.toolCallId)) {
          continue;
        }

        const linkedAgents = agentsByToolId.get(tool.toolCallId);
        if (linkedAgents && linkedAgents.length > 0) {
          for (const ag of linkedAgents) {
            inspectableAgentCount += 1;
            const isAgentActive =
              (ag.status === 'pending' || ag.status === 'running') &&
              ag.endedAt === undefined &&
              turnStreaming;
            if (isAgentActive) {
              if (ag.kind === 'swarm') runningSwarmAgentCount += 1;
              else runningSubagentCount += 1;
            }
            const jobStatus = mapAgentStatusToJobStatus(ag.status, isAgentActive);
            const outputText = tool.outputText || ag.outputPreview || '';
            const endedAt = ag.endedAt ?? (!isAgentActive ? tool.endedAt : undefined);
            const tookMs =
              !isAgentActive
                ? (tool.tookMs ??
                  (endedAt !== undefined ? Math.max(0, endedAt - ag.startedAt) : 0))
                : undefined;
            const label = ag.task
              ? `${ag.name}: ${collapseSingleLine(ag.task, 72)}`
              : ag.name;

            const item: BackgroundJobItem = {
              id: ag.id,
              toolCallId: tool.toolCallId,
              type: 'task',
              status: jobStatus,
              label,
              ...(ag.task ? { title: ag.task } : {}),
              outputText,
              ...(turn.replayed || tool.replayed ? { replayed: true } : {}),
              startedAt: ag.startedAt,
              ...(endedAt !== undefined ? { endedAt } : {}),
              ...(tookMs !== undefined ? { tookMs } : {}),
              turnIndex: turn.index,
              agentId: ag.id,
              agentKind: ag.kind,
              ...(ag.agentType ? { agentType: ag.agentType } : {}),
              ...(ag.model ? { model: ag.model } : {}),
              ...(ag.workspace ? { workspace: ag.workspace } : {}),
              ...(ag.conversationId ? { conversationId: ag.conversationId } : {}),
            };
            if (isAgentActive) running.push(item);
            else recent.push(item);
          }
          continue;
        }

        let jobType = classifyNonAgentJobType(tool);
        const isActive =
          (tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') &&
          tool.endedAt === undefined &&
          turnStreaming;
        if (
          !jobType &&
          isActive &&
          !isSwarmOrSubagentTool(tool) &&
          Math.max(0, this._now() - tool.startedAt) >= LONG_RUNNING_TOOL_THRESHOLD_MS
        ) {
          jobType = 'task';
        }
        if (!jobType) continue;
        if (isActive) {
          runningJobCount += 1;
        }

        const inputRec = asRecord(tool.args) ?? asRecord(tool.rawInput);
        const command =
          jobType === 'bash'
            ? (tool.target ||
                firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']) ||
                (tool.title.toLowerCase() !== 'bash' ? tool.title : undefined))
            : firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'CronExpression', 'ScriptPath']);

        const rawDesc =
          jobType === 'bash'
            ? (tool.intent ||
                (tool.title &&
                tool.title !== command &&
                !/^(?:run_command|bash|shell|exec)$/i.test(tool.title.trim())
                  ? tool.title
                  : undefined))
            : (firstStringField(inputRec, ['Description', 'Prompt', 'Action', 'TaskId']) ??
                (tool.intent || tool.title));

        const labelSource =
          jobType === 'bash'
            ? (command ?? tool.title ?? 'bash')
            : (rawDesc ?? tool.rawName ?? jobType);

        const endedAt = tool.endedAt;
        const tookMs = !isActive
          ? (tool.tookMs ?? (endedAt !== undefined ? Math.max(0, endedAt - tool.startedAt) : 0))
          : undefined;
        const isDetached = Boolean(
          tool.backgroundRunning ||
            tool.backgroundTaskId ||
            jobType === 'schedule' ||
            jobType === 'workflow' ||
            (isActive && Math.max(0, this._now() - tool.startedAt) >= LONG_RUNNING_TOOL_THRESHOLD_MS),
        );
        const isReplayedTool = Boolean(turn.replayed || tool.replayed);

        const item: BackgroundJobItem = {
          id: tool.toolCallId,
          toolCallId: tool.toolCallId,
          ...(tool.backgroundTaskId ? { taskId: tool.backgroundTaskId } : {}),
          type: jobType,
          status: mapToolStatusToJobStatus(tool.status, isActive),
          label: collapseSingleLine(labelSource, 88),
          ...(command ? { command } : {}),
          ...(rawDesc ? { title: rawDesc } : {}),
          outputText: tool.outputText,
          ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
          ...(isDetached ? { isDetached: true } : {}),
          ...(isReplayedTool ? { replayed: true } : {}),
          startedAt: tool.startedAt,
          ...(endedAt !== undefined ? { endedAt } : {}),
          ...(tookMs !== undefined ? { tookMs } : {}),
          turnIndex: turn.index,
        };

        if (isActive) running.push(item);
        else recent.push(item);
      }
    }

    running.sort((a, b) => b.startedAt - a.startedAt);
    recent.sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt));
    const cappedRecent = recent.slice(0, MAX_RECENT_BACKGROUND_JOBS);

    const runningJobSummaries = running
      .filter((j) => j.agentId === undefined)
      .map((j) => `${j.isDaemon ? '[daemon] ' : ''}${j.type}: ${collapseSingleLine(j.label, 64)}`);
    const runningSubagentItems = running.filter((j) => j.agentKind === 'subagent');
    const runningSubagentSummaries = runningSubagentItems.map((j) =>
      collapseSingleLine(j.label, 72),
    );
    const runningSubagentNames: string[] = [];
    const seenSubagentNames = new Set<string>();
    for (const j of runningSubagentItems) {
      const fromTurn = activeSubagentNameByToolId.get(j.toolCallId);
      const colonIdx = j.label.indexOf(':');
      const fallbackName = (colonIdx > 0 ? j.label.slice(0, colonIdx) : j.label).trim();
      const displayName = fromTurn || (fallbackName.toLowerCase() !== 'subagent' ? fallbackName : '');
      if (displayName && !seenSubagentNames.has(displayName)) {
        seenSubagentNames.add(displayName);
        runningSubagentNames.push(displayName);
      }
    }
    const hasBlockingRunning = running.some((j) => !j.isDaemon);

    return {
      running,
      recent: cappedRecent,
      all: [...running, ...cappedRecent],
      runningJobCount,
      runningDaemonCount,
      runningSubagentCount,
      runningSwarmAgentCount,
      runningAgentCount: runningSubagentCount + runningSwarmAgentCount,
      inspectableAgentCount,
      detachedTaskCount,
      hasActiveBackgroundTasks:
        detachedTaskCount > 0 || hasBlockingRunning || this.hasActiveBackgroundTasks(),
      runningJobSummaries,
      runningSubagentSummaries,
      runningSubagentNames,
    };
  }

  /**
   * Extract the most recent user/assistant message pairs for `/resume` right-side preview cache.
   */
  getPreviewMessages(maxTurns = 3, maxCharsPerMessage = 400): PreviewMessageSummary[] {
    const recent = this._turns.slice(-Math.max(1, maxTurns));
    const messages: PreviewMessageSummary[] = [];

    const clip = (s: string): string => {
      const trimmed = s.trim();
      return trimmed.length > maxCharsPerMessage
        ? `${trimmed.slice(0, maxCharsPerMessage)}...`
        : trimmed;
    };

    for (const turn of recent) {
      if (turn.user) {
        if (turn.user.text.trim().length > 0) {
          messages.push({ role: 'user', text: clip(turn.user.text) });
        } else if (turn.user.attachments.length > 0) {
          messages.push({ role: 'user', text: ATTACHED_MEDIA_PLACEHOLDER });
        }
      }
      if (turn.assistantText.trim().length > 0) {
        messages.push({ role: 'assistant', text: clip(turn.assistantText) });
      }
    }
    return messages;
  }

  clear(): void {
    this._turns = [];
    this._plan = null;
    this._todoPhases = [];
    this._replayedTodoPhases = [];
    this._todoToolCallCount = 0;
    this._countedTodoToolIds.clear();
    this._todoRevision = 0;
    this._eventSeq = 0;
    this._restoredAnchorMaxCount = null;
    this._userTodoAnchorFloor = 0;
    this._hasUserTodoOverride = false;
    this._hasLiveTodoMutation = false;
    this._replayedTodoEvents = [];
    this._planEvents = [];
    this._pendingTodoSnapshots.length = 0;
    this._activeTurnIndex = null;
    this._toolIndex.clear();
    this._detachedBgTasks.clear();
    this._settledTranscriptTaskIds.clear();
    this._settledIds.clear();
    this._evictedIds.clear();
    this._compactedBeforeTurnIndex = null;
    this._showCompactedHistory = false;
    this._lastAppliedCheckpointStepIndex = null;
    this._syncedCheckpointCount = 0;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  setAgentLabel(conversationId: string, label: string): void {
    const id = conversationId.trim();
    const cleaned = sanitizeSubagentLabel(label);
    if (!id || !cleaned) return;
    if (this._agentLabels.get(id) === cleaned) return;
    this._agentLabels.set(id, cleaned);
    // Retroactively relabel existing send_message / manage_subagents tool cards
    for (const turn of this._turns) {
      let changed = false;
      for (const tool of turn.toolCalls) {
        if (tool.displayName === 'agent_control') {
          this.applySemanticToolPresentation(tool);
          changed = true;
        }
      }
      if (changed) this.bumpTurn(turn);
    }
  }

  resolveAgentLabel(conversationId: string): string {
    const id = conversationId.trim();
    return this._agentLabels.get(id) ?? (id.length > 8 ? id.slice(0, 8) : id);
  }

  private applySemanticToolPresentation(tool: ToolCallItem): void {
    const rawName = tool.rawName?.trim().toLowerCase().replace(/^default_api:/, '');
    const inputRec = getToolInputRecord(tool);

    if (rawName === 'call_mcp_tool') {
      const unwrapped = unwrapCallMcpToolFields(tool.rawName, tool.args, tool.rawInput);
      if (unwrapped.canonicalName) {
        tool.displayName = unwrapped.canonicalName;
        tool.title = unwrapped.canonicalName;
      }
      if (
        unwrapped.unwrappedArgs !== undefined &&
        unwrapped.unwrappedArgs !== null &&
        typeof unwrapped.unwrappedArgs === 'object' &&
        !Array.isArray(unwrapped.unwrappedArgs)
      ) {
        tool.args = unwrapped.unwrappedArgs as Record<string, unknown>;
      }
      return;
    }

    if (rawName === 'manage_task') {
      const action = firstStringField(inputRec, ['Action', 'action'])?.toLowerCase();
      const rawTaskId = firstStringField(inputRec, ['TaskId', 'taskId', 'task_id']);
      const shortId = rawTaskId ? (rawTaskId.split('/').pop() ?? rawTaskId) : undefined;
      tool.title = action === 'kill' ? 'Proc kill' : 'Proc';
      if (shortId) tool.target = shortId;
      return;
    }

    if (rawName === 'send_message') {
      const recipient = firstStringField(inputRec, ['Recipient', 'recipient', 'to']);
      const message = firstStringField(inputRec, ['Message', 'message', 'content', 'prompt', 'text']);
      tool.title = 'Send message';
      if (recipient) tool.target = this.resolveAgentLabel(recipient);
      if (message && !tool.outputText) tool.outputText = message;
      return;
    }

    if (rawName === 'manage_subagents') {
      const action = firstStringField(inputRec, ['Action', 'action'])?.toLowerCase();
      if (action === 'kill') {
        const rawIds = inputRec?.['ConversationIds'] ?? inputRec?.['conversationIds'];
        const ids = Array.isArray(rawIds)
          ? rawIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        tool.title = ids.length === 1 ? 'Stop agent' : 'Stop agents';
        if (ids.length > 0) {
          tool.target = ids.map((id) => this.resolveAgentLabel(id)).join(', ');
        }
      } else if (action === 'kill_all') {
        tool.title = 'Stop all agents';
      } else if (action === 'list') {
        tool.title = 'List agents';
      }
      return;
    }

    if (rawName === 'define_subagent') {
      const name = firstStringField(inputRec, ['Name', 'name']);
      tool.title = 'Define subagent';
      if (name) tool.target = name;
      if (tool.outputText.trim() === '{}') {
        tool.outputText = '';
      }
      return;
    }

    if (rawName === 'generate_image' || rawName === 'image_generator') {
      const imageName = firstStringField(inputRec, ['ImageName', 'imageName', 'name']);
      const prompt = firstStringField(inputRec, ['Prompt', 'prompt']);
      tool.title = 'Image';
      if (imageName) tool.target = imageName;
      else if (prompt) tool.target = collapseSingleLine(prompt, 72);
      return;
    }

    if (rawName === 'search_web') {
      const query = firstStringField(inputRec, ['query', 'Query']);
      const domain = firstStringField(inputRec, ['domain', 'Domain']);
      tool.title = 'Web search';
      if (query) tool.target = query;
      if (domain) tool.intent = domain;
      return;
    }

    if (rawName === 'exit_plan_mode') {
      const planText = firstStringField(inputRec, ['plan', 'Plan']);
      tool.title = 'Plan';
      tool.target = 'Ready to implement';
      if (planText && !tool.outputText) tool.outputText = planText;
      return;
    }

    if (rawName === 'list_resources') {
      const serverName = firstStringField(inputRec, ['ServerName', 'serverName']);
      tool.title = 'Resources';
      if (serverName) tool.target = serverName;
      return;
    }

    if (rawName === 'read_resource') {
      const uri = firstStringField(inputRec, ['Uri', 'uri']);
      tool.title = 'Read resource';
      if (uri) tool.target = uri;
      return;
    }
  }

  /**
   * Compute AIR v1 fork point metadata (`messageId`, `messageFingerprint`, `messageOccurrence`)
   * for turn `turnNumber` (1-based) or the latest completed turn carrying a `messageId`.
   */
  computeForkPointMeta(turnNumber?: number): {
    readonly turnIndex: number;
    readonly messageId: string;
    readonly messageFingerprint: string;
    readonly messageOccurrence: number;
  } | null {
    let targetTurn: TranscriptTurn | undefined;
    if (turnNumber !== undefined) {
      const idx = turnNumber - 1;
      const candidate = this._turns[idx];
      if (candidate?.forkMessageId) targetTurn = candidate;
    } else {
      for (let i = this._turns.length - 1; i >= 0; i--) {
        const candidate = this._turns[i];
        if (candidate?.forkMessageId) {
          targetTurn = candidate;
          break;
        }
      }
    }
    if (!targetTurn?.forkMessageId) return null;
    const fp = computeForkFingerprint(targetTurn.assistantText ?? '');
    let occurrence = 0;
    for (let i = 0; i <= targetTurn.index; i++) {
      const t = this._turns[i];
      if (!t) continue;
      if (computeForkFingerprint(t.assistantText ?? '') === fp) {
        occurrence += 1;
      }
    }
    return {
      turnIndex: targetTurn.index,
      messageId: targetTurn.forkMessageId,
      messageFingerprint: fp,
      messageOccurrence: Math.max(1, occurrence),
    };
  }

  /**
   * Compute rewind strategy for `/rewind [turnNumber]` (1-based; defaults to latest user turn).
   */
  computeRewindPlan(
    turnNumber?: number,
    canNativeCut = false,
  ):
    | { readonly kind: 'start'; readonly promptText: string; readonly turnIndex: number }
    | {
        readonly kind: 'at';
        readonly turnIndex: number;
        readonly messageId: string;
        readonly messageFingerprint: string;
        readonly messageOccurrence: number;
        readonly promptText: string;
      }
    | {
        readonly kind: 'with_context';
        readonly turnIndex: number;
        readonly contextPrefix: string;
        readonly promptText: string;
      }
    | null {
    const userTurns = this._turns.filter((t) => t.user && t.user.text.trim().length > 0);
    if (userTurns.length === 0) return null;
    const target =
      turnNumber !== undefined
        ? userTurns[turnNumber - 1]
        : userTurns[userTurns.length - 1];
    if (!target?.user) return null;
    const promptText = target.user.text;
    const preceding = this._turns.slice(0, target.index);
    if (preceding.length === 0) {
      return { kind: 'start', promptText, turnIndex: target.index };
    }
    const prevTurn = preceding[preceding.length - 1];
    if (canNativeCut && prevTurn?.forkMessageId) {
      const fp = computeForkFingerprint(prevTurn.assistantText ?? '');
      let occurrence = 0;
      for (const t of preceding) {
        if (computeForkFingerprint(t.assistantText ?? '') === fp) {
          occurrence += 1;
        }
      }
      return {
        kind: 'at',
        turnIndex: target.index,
        messageId: prevTurn.forkMessageId,
        messageFingerprint: fp,
        messageOccurrence: Math.max(1, occurrence),
        promptText,
      };
    }
    // Fallback: fresh session carrying bounded `<rewind_context>` prefix
    const MAX_REWIND_BYTES = 32 * 1024;
    const sections: string[] = [];
    for (const t of preceding) {
      if (t.user?.text) sections.push(`User: ${t.user.text}`);
      if (t.assistantText) sections.push(`Assistant: ${t.assistantText}`);
    }
    let body = sections.join('\n\n');
    if (Buffer.byteLength(body, 'utf8') > MAX_REWIND_BYTES) {
      body = body.slice(body.length - MAX_REWIND_BYTES);
    }
    return {
      kind: 'with_context',
      turnIndex: target.index,
      contextPrefix: `<rewind_context>\nPrior conversation before rewind:\n\n${body}\n</rewind_context>`,
      promptText,
    };
  }

  setToolImageBlobId(toolCallId: string, blobId: string): boolean {
    const entry = this._toolIndex.get(toolCallId);
    if (!entry) return false;
    if (entry.tool.imageBlobId === blobId) return false;
    entry.tool.imageBlobId = blobId;
    this.bumpTurn(this._turns[entry.turnIndex]);
    return true;
  }

  private bumpTurn(turn: TranscriptTurn | undefined): void {
    if (turn) {
      turn.revision += 1;
    }
  }

  private ensureActiveTurn(isReplaying = false): TranscriptTurn {
    if (this._activeTurnIndex !== null) {
      const existing = this._turns[this._activeTurnIndex];
      if (existing) return existing;
    }
    const now = this._now();
    const index = this._turns.length;
    const turn: TranscriptTurn = {
      index,
      nodeId: `main.turn-${index}`,
      timeline: [],
      thoughts: [],
      toolCalls: [],
      agents: [],
      assistantSegments: [],
      notices: [],
      assistantText: '',
      status: 'streaming',
      startedAt: now,
      createdAt: now,
      ...(isReplaying ? { replayed: true } : {}),
      revision: 0,
      settled: false,
      evicted: false,
    };
    this._turns.push(turn);
    this._activeTurnIndex = index;
    return turn;
  }

  private finalizeRunningThoughts(
    turn: TranscriptTurn,
    options: {
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
      readonly now?: number;
      readonly excludeThoughtId?: string;
    } = {},
  ): number {
    let now = options.now;
    const autoCollapseThought = options.autoCollapseThought ?? false;
    const expandAllTools = options.expandAllTools ?? false;
    let closedCount = 0;

    for (const thought of turn.thoughts) {
      if (options.excludeThoughtId && thought.id === options.excludeThoughtId) {
        continue;
      }
      if (thought.status === 'running' || thought.endedAt === undefined) {
        if (now === undefined) {
          now = this._now();
        }
        const end = thought.endedAt ?? now;
        thought.status = 'done';
        thought.endedAt = end;
        if (!thought.replayed) {
          thought.tookMs = thought.tookMs ?? Math.max(0, end - thought.startedAt);
        }
        if (autoCollapseThought && !thought.userToggled) {
          thought.open = false;
        }
        closedCount++;
      }
    }
    return closedCount;
  }

  private upsertToolCall(
    fields: ToolCallFields,
    options: {
      readonly defaultCollapsed?: boolean;
      readonly autoCollapseThought?: boolean;
      readonly expandAllTools?: boolean;
      readonly isReplaying?: boolean;
    } = {},
  ): ToolCallItem {
    const existing = this._toolIndex.get(fields.toolCallId);
    const now = this._now();
    const autoCollapseThought = options.autoCollapseThought ?? true;
    const expandAllTools = options.expandAllTools ?? false;
    const isReplaying = options.isReplaying ?? false;

    if (existing) {
      const { tool, turnIndex } = existing;
      const existingTurn = this._turns[turnIndex];
      if (existingTurn) {
        this.finalizeRunningThoughts(existingTurn, {
          autoCollapseThought,
          expandAllTools,
          now,
        });
      }
      if (this.activeTurn && this.activeTurn !== existingTurn) {
        this.finalizeRunningThoughts(this.activeTurn, {
          autoCollapseThought,
          expandAllTools,
          now,
        });
      }

      if (fields.kind !== undefined) tool.kind = fields.kind;
      if (fields.name !== undefined) tool.rawName = fields.name;

      const meta = mapToolDisplayMeta(tool.kind, tool.rawName);
      tool.displayName = meta.displayName;
      tool.targetKind = meta.targetKind;
      this.bumpTurn(existingTurn);

      if (fields.title !== undefined) {
        tool.title = normalizeDisplayPath(fields.title);
      }
      if (fields.args !== undefined) {
        tool.args = fields.args;
      }
      if (fields.rawInput !== undefined) {
        tool.rawInput = fields.rawInput;
      }
      const parsedAutoReview = extractAutoReviewMetadata(fields._meta);
      if (parsedAutoReview) {
        tool.autoReview = parsedAutoReview;
      }
      if (fields.locations !== undefined) {
        tool.locations = fields.locations.map((loc) => ({
          ...loc,
          path: normalizeDisplayPath(loc.path),
        }));
      }

      const nextTarget = extractToolTarget(
        {
          title: tool.title,
          args: tool.args,
          rawInput: tool.rawInput,
          locations: tool.locations,
        },
        tool.targetKind,
      );
      if (nextTarget !== undefined) {
        tool.target = nextTarget;
      }
      const nextIntent = extractToolIntent(
        { args: tool.args, rawInput: tool.rawInput },
        tool.title,
        tool.target,
      );
      if (nextIntent !== undefined) {
        tool.intent = nextIntent;
      }

      const rawOutText = extractToolOutputText(fields.rawOutput) ?? '';
      const contentText = extractToolContentText(fields.content);
      const deltaRawOutText = rawOutText.trim();
      const deltaContentText = contentText.trim();
      if (fields.rawOutput !== undefined) {
        tool.rawOutput = fields.rawOutput;
        const exitCode = extractToolExitCode(fields.rawOutput);
        if (exitCode !== undefined) {
          tool.exitCode = exitCode;
        }
        if (isToolRawOutputTimedOut(fields.rawOutput)) {
          tool.timedOut = true;
        }
      }

      if (fields.content !== undefined) {
        const diffs = extractDiffItems(fields.content);
        if (diffs.length > 0) {
          tool.diffs = diffs;
        }
      }

      if (contentText.length > 0) {
        if (rawOutText.length > 0) {
          // Both `content` and `rawOutput` arrived in the same update (e.g. agy 1.5.19+ read_file/MCP):
          // prefer `content` to match initial tool_call creation and prevent duplicated output.
          tool.outputText = contentText;
        } else {
          const normPrev = tool.outputText.replace(/\r\n/g, '\n').trim();
          const normContent = contentText.replace(/\r\n/g, '\n').trim();
          if (tool.outputText.length === 0 || normContent.includes(normPrev)) {
            tool.outputText = contentText;
          } else if (!normPrev.includes(normContent)) {
            tool.outputText = `${tool.outputText}\n${contentText}`;
          }
        }
      } else if (rawOutText.length > 0) {
        tool.outputText = rawOutText;
      }
      const deltaOutputText = mergeDistinctDiagnosticText(deltaContentText, deltaRawOutText);

      if (tool.displayName === 'bash' && (tool.outputText.length > 0 || rawOutText.length > 0)) {
        const leadingStatus = extractLeadingBashExitStatus(tool.outputText);
        const fallbackStatus =
          leadingStatus.exitCode === undefined && !leadingStatus.timedOut && rawOutText.length > 0
            ? extractLeadingBashExitStatus(rawOutText)
            : {};
        const resolvedExitCode = leadingStatus.exitCode ?? fallbackStatus.exitCode;
        if (tool.exitCode === undefined && resolvedExitCode !== undefined && resolvedExitCode !== -1) {
          tool.exitCode = resolvedExitCode;
        }
        if (leadingStatus.timedOut || fallbackStatus.timedOut) {
          tool.timedOut = true;
        }
      }

      const prevAcpStatus = tool.acpStatus;
      if (fields.status !== undefined) {
        tool.acpStatus = fields.status;
        if (fields.status === 'completed' || fields.status === 'failed') {
          tool.awaitingPermission = false;
          tool.endedAt = now;
          if (tool.replayed) {
            const parsedDur =
              extractToolDurationFromOutput(tool.outputText) ??
              extractToolDurationFromOutput(rawOutText);
            if (parsedDur !== undefined) {
              tool.tookMs = parsedDur;
            }
          } else {
            tool.tookMs = Math.max(0, now - tool.startedAt);
          }
        }
      }
      if (tool.acpStatus === 'failed') {
        if (prevAcpStatus !== 'failed') {
          tool.failureOutputText = deltaOutputText;
        } else if (deltaOutputText.length > 0) {
          tool.failureOutputText = mergeDistinctDiagnosticText(
            tool.failureOutputText ?? '',
            deltaOutputText,
          );
        }
      } else if (prevAcpStatus === 'failed') {
        tool.failureOutputText = undefined;
      }

      tool.status = mapAcpToolStatusToTsp(tool.acpStatus, {
        awaitingPermission: tool.awaitingPermission,
        cancelled: tool.cancelled,
        exitCode: tool.exitCode,
        timedOut: tool.timedOut,
        backgroundRunning: tool.backgroundRunning,
      });

      if (isInvokeSubagentTool(tool)) {
        tool.displayName = 'task';
        tool.targetKind = 'text';
      }
      this.applySemanticToolPresentation(tool);

      if (existingTurn) {
        this.syncSubagentsForTool(existingTurn, tool);
        if (!isReplaying) {
          this.syncBackgroundTaskForTool(existingTurn.index, tool);
        }
        if (tool.displayName === 'bash' && tool.outputText.length > 0) {
          tool.outputText = cleanRunCommandOutput(tool.outputText);
        }
        this.syncTodoToolState(existingTurn, tool, isReplaying, { deltaOutputText });
        this.syncUpdateStepsToolState(tool);
      } else if (tool.displayName === 'bash' && tool.outputText.length > 0) {
        tool.outputText = cleanRunCommandOutput(tool.outputText);
      }
      return tool;
    }

    // Create a brand new ToolCallItem
    const turn = this.ensureActiveTurn(isReplaying);
    // A tool call always terminates any preceding running thought blocks in the turn
    this.finalizeRunningThoughts(turn, {
      autoCollapseThought,
      expandAllTools,
      now,
    });
    const meta = mapToolDisplayMeta(fields.kind, fields.name);
    const locations = (fields.locations ?? []).map((loc) => ({
      ...loc,
      path: normalizeDisplayPath(loc.path),
    }));
    const acpStatus: ToolCallStatus = fields.status ?? 'pending';
    let exitCode = extractToolExitCode(fields.rawOutput);
    let timedOut = isToolRawOutputTimedOut(fields.rawOutput);
    const contentText = extractToolContentText(fields.content);
    const rawOutText = extractToolOutputText(fields.rawOutput) ?? '';
    const outputText = contentText || rawOutText;
    const initialFailureText =
      acpStatus === 'failed' ? mergeDistinctDiagnosticText(contentText, rawOutText) : '';
    if (meta.displayName === 'bash' && (outputText.length > 0 || rawOutText.length > 0)) {
      const leadingStatus = extractLeadingBashExitStatus(outputText);
      const fallbackStatus =
        leadingStatus.exitCode === undefined && !leadingStatus.timedOut && rawOutText.length > 0
          ? extractLeadingBashExitStatus(rawOutText)
          : {};
      const resolvedExitCode = leadingStatus.exitCode ?? fallbackStatus.exitCode;
      if (exitCode === undefined && resolvedExitCode !== undefined && resolvedExitCode !== -1) {
        exitCode = resolvedExitCode;
      }
      if (leadingStatus.timedOut || fallbackStatus.timedOut) {
        timedOut = true;
      }
    }
    const diffs = extractDiffItems(fields.content);
    const title = normalizeDisplayPath(fields.title || fields.name || meta.displayName);
    const target = extractToolTarget(
      {
        title,
        args: fields.args,
        rawInput: fields.rawInput,
        locations,
      },
      meta.targetKind,
    );
    const intent = extractToolIntent(
      { args: fields.args, rawInput: fields.rawInput },
      title,
      target,
    );

    const finished = acpStatus === 'completed' || acpStatus === 'failed';
    const parsedReplayDur = finished
      ? (extractToolDurationFromOutput(outputText) ?? extractToolDurationFromOutput(rawOutText))
      : undefined;
    const parsedAutoReview = extractAutoReviewMetadata(fields._meta);
    const tool: ToolCallItem = {
      toolCallId: fields.toolCallId,
      acpStatus,
      status: mapAcpToolStatusToTsp(acpStatus, { exitCode, timedOut }),
      ...(fields.kind !== undefined ? { kind: fields.kind } : {}),
      ...(fields.name !== undefined ? { rawName: fields.name } : {}),
      displayName: meta.displayName,
      targetKind: meta.targetKind,
      title,
      ...(target !== undefined ? { target } : {}),
      ...(intent !== undefined ? { intent } : {}),
      ...(fields.args !== undefined ? { args: fields.args } : {}),
      ...(fields.rawInput !== undefined ? { rawInput: fields.rawInput } : {}),
      ...(fields.rawOutput !== undefined ? { rawOutput: fields.rawOutput } : {}),
      ...(parsedAutoReview ? { autoReview: parsedAutoReview } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      outputText,
      ...(initialFailureText.length > 0 ? { failureOutputText: initialFailureText } : {}),
      diffs,
      locations,
      startedAt: now,
      ...(finished
        ? {
            endedAt: now,
            ...(parsedReplayDur !== undefined
              ? { tookMs: parsedReplayDur }
              : !isReplaying
                ? { tookMs: 0 }
                : {}),
          }
        : {}),
      ...(isReplaying ? { replayed: true } : {}),
      eventSeq: ++this._eventSeq,
      collapsed: options.defaultCollapsed ?? true,
      awaitingPermission: false,
      cancelled: false,
    };

    turn.toolCalls.push(tool);
    if (isInvokeSubagentTool(tool)) {
      tool.displayName = 'task';
      tool.targetKind = 'text';
    }
    this.applySemanticToolPresentation(tool);
    turn.timeline.push({ kind: 'tool', id: tool.toolCallId });
    this._toolIndex.set(tool.toolCallId, { turnIndex: turn.index, tool });
    this.syncSubagentsForTool(turn, tool);
    if (!isReplaying) {
      this.syncBackgroundTaskForTool(turn.index, tool);
    }
    if (tool.displayName === 'bash' && tool.outputText.length > 0) {
      tool.outputText = cleanRunCommandOutput(tool.outputText);
    }
    this.syncTodoToolState(turn, tool, isReplaying, {
      deltaOutputText: initialFailureText || outputText.trim(),
    });
    this.syncUpdateStepsToolState(tool);

    return tool;
  }

  private recordTodoToolCall(toolCallId: string): void {
    if (!this._countedTodoToolIds.has(toolCallId)) {
      this._countedTodoToolIds.add(toolCallId);
      this._todoToolCallCount += 1;
    }
  }

  private unrecordTodoToolCall(toolCallId: string): void {
    if (this._countedTodoToolIds.delete(toolCallId)) {
      this._todoToolCallCount = Math.max(0, this._todoToolCallCount - 1);
    }
  }

  private assignTodoSnapshotToTool(
    turn: TranscriptTurn,
    tool: ToolCallItem,
    snapshot: {
      readonly phases: readonly TodoPhase[];
      readonly op: TodoOp;
      readonly isError: boolean;
      readonly text: string;
    },
  ): void {
    if (!snapshot.isError && MUTATING_TODO_OPS.has(snapshot.op) && tool.acpStatus !== 'failed') {
      this.recordTodoToolCall(tool.toolCallId);
    } else {
      this.unrecordTodoToolCall(tool.toolCallId);
    }
    tool.isOmaTodo = true;
    tool.displayName = 'todo';
    tool.targetKind = 'text';
    tool.title = 'Todo';
    tool.intent = undefined;
    tool.todoSnapshot = {
      phases: cloneTodoPhases(snapshot.phases),
      op: snapshot.op,
      isError: snapshot.isError,
      text: snapshot.text,
    };
    const total = snapshot.phases.reduce((sum, p) => sum + p.tasks.length, 0);
    const done = snapshot.phases.reduce(
      (sum, p) => sum + p.tasks.filter(isTodoTaskFinished).length,
      0,
    );
    tool.target = !snapshot.isError && total > 0 ? `${done}/${total}` : undefined;
    this.bumpTurn(turn);
  }

  private buildTodoPlanState(phases: readonly TodoPhase[], updatedAt: number): PlanState {
    const checklistPhases = mapTodoPhasesToChecklist(phases);
    const entries: PlanItemState[] = checklistPhases.flatMap((phase) =>
      phase.items.map((item) => ({
        id: item.id,
        text: item.text,
        ...(item.note !== undefined ? { note: item.note } : {}),
        status: item.status,
      })),
    );
    return {
      entries,
      phases: checklistPhases,
      source: 'todo_tool',
      updatedAt,
    };
  }

  private arePlansStructurallyEqual(a: PlanState | null, b: PlanState | null): boolean {
    if (a === b) return true;
    if (!a || !b || a.source !== b.source) return false;
    return (
      JSON.stringify(a.entries) === JSON.stringify(b.entries) &&
      JSON.stringify(a.phases ?? null) === JSON.stringify(b.phases ?? null)
    );
  }

  private deriveEffectivePlan(): void {
    const events: PlanTimelineEvent[] = [...this._replayedTodoEvents, ...this._planEvents];
    for (const turn of this._turns) {
      for (const tool of turn.toolCalls) {
        if (
          tool.isUpdateSteps &&
          tool.acpStatus === 'completed' &&
          tool.updateStepsEntries !== undefined
        ) {
          events.push({
            phaseRank: tool.replayed ? 0 : 2,
            seq: tool.eventSeq,
            kind: 'update_steps',
            entries: tool.updateStepsEntries,
            turn,
            updatedAt: tool.endedAt ?? tool.startedAt,
          });
        }
      }
    }
    events.sort((a, b) => (a.phaseRank !== b.phaseRank ? a.phaseRank - b.phaseRank : a.seq - b.seq));

    let nextPlan: PlanState | null = null;
    let runningTodoPhases: readonly TodoPhase[] = [];

    for (const ev of events) {
      if (ev.kind === 'todo_mutation') {
        runningTodoPhases = ev.phases;
        if (ev.phases.length > 0) {
          nextPlan = this.buildTodoPlanState(ev.phases, ev.updatedAt);
        } else if (ev.source === 'todo_tool' || nextPlan?.source === 'todo_tool') {
          nextPlan = null;
        }
      } else if (ev.kind === 'direct_plan') {
        if (ev.op === 'remove') {
          nextPlan = null;
        } else if (ev.op === 'clear') {
          if (nextPlan?.source === 'acp') {
            nextPlan = null;
          }
        } else {
          nextPlan = {
            entries: ev.entries.map((e) => ({ ...e })),
            source: 'acp',
            updatedAt: ev.updatedAt,
          };
        }
      } else if (ev.entries.length === 0) {
        if (nextPlan?.source === 'acp') {
          nextPlan = null;
        }
      } else {
        const turnHasActiveOmaTodo = ev.turn.toolCalls.some((t) => {
          if (!t.isOmaTodo || t.acpStatus === 'failed' || t.todoSnapshot?.isError) return false;
          const op = t.todoSnapshot?.op ?? extractRawTodoOp(getEffectiveTodoToolRawInput(t));
          return op !== 'view';
        });
        const canTakeOverPlan =
          nextPlan?.source !== 'todo_tool' ||
          (!turnHasActiveOmaTodo &&
            (this._preferNativeSteps || areAllTodosFinished(runningTodoPhases)));
        if (canTakeOverPlan) {
          nextPlan = {
            entries: ev.entries.map((e) => ({ ...e })),
            source: 'acp',
            updatedAt: ev.updatedAt,
          };
        }
      }
    }

    if (!this.arePlansStructurallyEqual(this._plan, nextPlan)) {
      this._plan = nextPlan;
    }
  }

  private recomputeReplayedTodos(): void {
    let phases: TodoPhase[] = [];
    const replayedEvents: PlanTimelineEvent[] = [];
    for (const id of [...this._countedTodoToolIds]) {
      const entry = this._toolIndex.get(id);
      if (!entry || entry.tool.replayed) {
        this.unrecordTodoToolCall(id);
      }
    }

    for (const turn of this._turns) {
      if (turn.replayedUserTodoPhases !== undefined) {
        phases = cloneTodoPhases(turn.replayedUserTodoPhases);
        const cleaned = cloneTodoPhases(phases).filter((p) => p.tasks.length > 0);
        replayedEvents.push({
          phaseRank: 0,
          seq: turn.replayedUserTodoSeq ?? 0,
          kind: 'todo_mutation',
          source: 'user',
          phases: cleaned,
          updatedAt: turn.createdAt,
        });
      }
      for (const tool of turn.toolCalls) {
        if (!tool.replayed) continue;
        if (
          !tool.isOmaTodo &&
          !isOmaTodoToolName(tool.rawName, tool.title, tool.rawInput ?? tool.args)
        ) continue;
        tool.isOmaTodo = true;
        tool.displayName = 'todo';
        tool.targetKind = 'text';
        tool.title = 'Todo';
        tool.intent = undefined;
        if (!tool.userToggled) {
          tool.collapsed = false;
        }

        const rawArgs = getEffectiveTodoToolRawInput(tool);
        if (tool.acpStatus === 'failed') {
          this.assignTodoSnapshotToTool(turn, tool, {
            phases: [],
            op: normalizeTodoOpName(rawArgs),
            isError: true,
            text: tool.failureOutputText?.trim() || FALLBACK_FAILED_TODO_TEXT,
          });
        } else if (tool.acpStatus === 'completed') {
          if (rawArgs === undefined) {
            tool.todoSnapshot = undefined;
            tool.target = undefined;
            this.bumpTurn(turn);
          } else {
            const outcome = applyTodoOperation(phases, rawArgs);
            if (!outcome.isError && MUTATING_TODO_OPS.has(outcome.op)) {
              phases = cloneTodoPhases(outcome.phases);
              const cleaned = cloneTodoPhases(phases).filter((p) => p.tasks.length > 0);
              replayedEvents.push({
                phaseRank: 0,
                seq: tool.eventSeq,
                kind: 'todo_mutation',
                source: 'todo_tool',
                phases: cleaned,
                updatedAt: tool.endedAt ?? tool.startedAt,
              });
            }
            this.assignTodoSnapshotToTool(turn, tool, {
              phases: outcome.phases,
              op: outcome.op,
              isError: outcome.isError,
              text: outcome.text,
            });
          }
        } else {
          tool.todoSnapshot = undefined;
          tool.target = undefined;
        }
      }
    }

    this._replayedTodoEvents = replayedEvents;
    this._replayedTodoPhases = cloneTodoPhases(phases);

    if (this._hasLiveTodoMutation) {
      this.deriveEffectivePlan();
      return;
    }

    if (this._restoredAnchorMaxCount !== null) {
      if (this._todoToolCallCount <= this._restoredAnchorMaxCount) {
        this._userTodoAnchorFloor = Math.max(
          this._userTodoAnchorFloor,
          this._restoredAnchorMaxCount,
          this._todoToolCallCount,
        );
        this.deriveEffectivePlan();
        return;
      }
      this._restoredAnchorMaxCount = null;
      this._planEvents = this._planEvents.filter(
        (e) => !(e.kind === 'todo_mutation' && e.isRestoredAnchor),
      );
    }

    const nextCleaned = cloneTodoPhases(phases).filter((phase) => phase.tasks.length > 0);
    if (
      JSON.stringify(nextCleaned) !== JSON.stringify(this._todoPhases) ||
      this._hasUserTodoOverride
    ) {
      this._todoPhases = nextCleaned;
      this._todoRevision += 1;
    }
    this._hasUserTodoOverride = false;
    this._userTodoAnchorFloor = 0;
    this.deriveEffectivePlan();
  }

  private syncTodoToolState(
    turn: TranscriptTurn,
    tool: ToolCallItem,
    isReplaying: boolean,
    options: { readonly deltaOutputText?: string } = {},
  ): void {
    if (
      !tool.isOmaTodo &&
      !isOmaTodoToolName(tool.rawName, tool.title, tool.rawInput ?? tool.args)
    ) return;
    tool.isOmaTodo = true;
    tool.displayName = 'todo';
    tool.targetKind = 'text';
    tool.title = 'Todo';
    tool.intent = undefined;
    if (!tool.userToggled) {
      tool.collapsed = false;
    }

    if (isReplaying || tool.replayed) {
      this.recomputeReplayedTodos();
      return;
    }

    if (tool.todoSnapshot) {
      if (tool.acpStatus === 'failed') {
        this.unrecordTodoToolCall(tool.toolCallId);
        const failedErrText =
          tool.failureOutputText?.trim() || options.deltaOutputText?.trim() || '';
        if (!tool.todoSnapshot.isError) {
          tool.todoSnapshot = {
            phases: [],
            op: tool.todoSnapshot.op,
            isError: true,
            text: failedErrText || FALLBACK_FAILED_TODO_TEXT,
          };
          this.bumpTurn(turn);
        } else {
          const nextOp =
            tool.todoSnapshot.op === 'view'
              ? normalizeTodoOpName(getEffectiveTodoToolRawInput(tool))
              : tool.todoSnapshot.op;
          const shouldUpgradeText =
            failedErrText.length > 0 && failedErrText !== tool.todoSnapshot.text;
          if (shouldUpgradeText || nextOp !== tool.todoSnapshot.op) {
            tool.todoSnapshot = {
              phases: [],
              op: nextOp,
              isError: true,
              text: shouldUpgradeText ? failedErrText : tool.todoSnapshot.text,
            };
            this.bumpTurn(turn);
          }
        }
        tool.target = undefined;
        return;
      }
      const total = tool.todoSnapshot.phases.reduce((sum, p) => sum + p.tasks.length, 0);
      const done = tool.todoSnapshot.phases.reduce(
        (sum, p) => sum + p.tasks.filter(isTodoTaskFinished).length,
        0,
      );
      tool.target = !tool.todoSnapshot.isError && total > 0 ? `${done}/${total}` : undefined;
      return;
    }

    if (!tool.replayed && this._pendingTodoSnapshots.length > 0) {
      let matchIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < this._pendingTodoSnapshots.length; i++) {
        const snap = this._pendingTodoSnapshots[i]!;
        const score = scoreTodoSnapshotMatch(snap, tool);
        if (score > bestScore) {
          bestScore = score;
          matchIdx = i;
          if (score === 2) {
            break;
          }
        }
      }
      if (matchIdx >= 0) {
        const pending = this._pendingTodoSnapshots.splice(matchIdx, 1)[0];
        if (pending) {
          this.assignTodoSnapshotToTool(turn, tool, pending);
          return;
        }
      }
    }

    if (tool.acpStatus === 'failed') {
      this.unrecordTodoToolCall(tool.toolCallId);
      tool.target = undefined;
    }
  }

  private syncUpdateStepsToolState(tool: ToolCallItem): void {
    if (!tool.isUpdateSteps && !isUpdateStepsToolName(tool.rawName, tool.title)) {
      return;
    }
    tool.isUpdateSteps = true;
    tool.displayName = 'todo';
    tool.targetKind = 'text';
    tool.title = 'Todo';
    tool.intent = undefined;
    if (tool.acpStatus === 'failed') {
      tool.target = undefined;
      tool.updateStepsEntries = undefined;
      this.deriveEffectivePlan();
      return;
    }
    const parseRawSteps = (source: unknown): unknown[] | undefined => {
      let rec = asRecord(source);
      if (!rec && typeof source === 'string') {
        try {
          rec = asRecord(JSON.parse(source));
        } catch {
          return undefined;
        }
      }
      let candidate: unknown = rec?.steps;
      if (typeof candidate === 'string') {
        try {
          candidate = JSON.parse(candidate);
        } catch {
          return undefined;
        }
      }
      return Array.isArray(candidate) ? candidate : undefined;
    };
    const rawSteps = parseRawSteps(tool.rawInput) ?? parseRawSteps(tool.args);
    if (!rawSteps) {
      return;
    }
    if (rawSteps.length === 0) {
      tool.updateStepsEntries = [];
      tool.target = undefined;
      if (tool.acpStatus === 'completed') {
        this.deriveEffectivePlan();
      }
      return;
    }
    const entries: PlanItemState[] = [];
    for (let idx = 0; idx < rawSteps.length; idx++) {
      const step = asRecord(rawSteps[idx]);
      if (!step) continue;
      const title = typeof step.title === 'string' ? step.title.trim() : '';
      const status = typeof step.status === 'string' ? step.status.trim() : '';
      if (!title || !status) continue;
      entries.push({
        id: `plan-${idx}`,
        text: title,
        status: mapPlanStatusToChecklist(status),
      });
    }
    if (entries.length > 0) {
      tool.updateStepsEntries = entries;
      const doneCount = entries.filter((e) => e.status === 'done').length;
      const skippedCount = entries.filter((e) => e.status === 'dropped').length;
      const failedCount = entries.filter((e) => e.status === 'blocked').length;
      const extraParts = [
        skippedCount > 0 ? `${skippedCount} skipped` : '',
        failedCount > 0 ? `${failedCount} failed` : '',
      ].filter(Boolean);
      tool.target =
        extraParts.length > 0
          ? `${doneCount}/${entries.length} (${extraParts.join(', ')})`
          : `${doneCount}/${entries.length}`;
      if (tool.acpStatus === 'completed') {
        this.deriveEffectivePlan();
      }
    }
  }

  private syncBackgroundTaskForTool(turnIndex: number, tool: ToolCallItem): void {
    const rawName = (tool.rawName ?? '').toLowerCase();
    const titleLower = tool.title.toLowerCase();
    const inputRec = asRecord(tool.args) ?? asRecord(tool.rawInput);
    const action = firstStringField(inputRec, ['Action', 'action'])?.toLowerCase() ?? '';
    const targetTaskId = firstStringField(inputRec, ['TaskId', 'taskId', 'task_id', 'CommandId']);

    const isManageTaskByNameOrTitle =
      rawName === 'manage_task' ||
      rawName === 'command_status' ||
      titleLower === 'manage_task' ||
      titleLower.includes('manage_task') ||
      titleLower === 'command_status' ||
      titleLower.includes('command_status');
    const isManageTaskByInputShape =
      (action === 'kill' ||
        action === 'cancel' ||
        action === 'stop' ||
        action === 'status' ||
        action === 'list') &&
      (Boolean(targetTaskId) || action === 'list');
    const isCommandStatus =
      rawName === 'command_status' ||
      titleLower === 'command_status' ||
      titleLower.includes('command_status');

    const NO_RUNNING_BG_TASKS_RE =
      /\b(?:no\s+(?:running|active)\s+tasks?|no\s+background\s+tasks?(?:\s+are)?\s+(?:currently\s+)?running|no\s+tasks?\s+(?:are\s+)?(?:currently\s+)?running|0\s+running|none\s+running)\b/i;

    if (isManageSubagentsTool(tool) && (tool.status === 'done' || tool.status === 'error')) {
      const outText = tool.outputText || '';
      if (action === 'kill_all') {
        const now = this._now();
        for (const task of this._detachedBgTasks.values()) {
          if (task.status === 'running' && task.agentKind === 'subagent') {
            task.status = 'cancelled';
            task.endedAt = now;
            if (task.taskId) {
              this._settledTranscriptTaskIds.add(task.taskId);
            }
            this.syncToolBackgroundState(task.toolCallId, false, task.taskId, 'cancelled');
          }
        }
        return;
      }
      if (action === 'kill') {
        const rawIds =
          inputRec?.ConversationIds ??
          inputRec?.conversationIds ??
          (inputRec?.ConversationId ? [inputRec.ConversationId] : []);
        if (Array.isArray(rawIds)) {
          for (const rawId of rawIds) {
            if (typeof rawId === 'string' && rawId.trim().length > 0) {
              this.completeBackgroundTask(rawId.trim(), 'cancelled');
            }
          }
        }
        return;
      }
      if (action === 'list') {
        if (/\bno\s+(?:active|running)\s+(?:direct\s+)?subagents?\b/i.test(outText)) {
          const now = this._now();
          for (const task of this._detachedBgTasks.values()) {
            if (task.status === 'running' && task.agentKind === 'subagent') {
              task.status = 'completed';
              task.endedAt = now;
              if (task.taskId) {
                this._settledTranscriptTaskIds.add(task.taskId);
              }
              this.syncToolBackgroundState(task.toolCallId, false, task.taskId, 'completed');
            }
          }
        }
        return;
      }
      return;
    }

    // 1. Handle `manage_task` / `command_status` settling existing detached background tasks
    if (
      (isManageTaskByNameOrTitle || isManageTaskByInputShape) &&
      (tool.status === 'done' || tool.status === 'error')
    ) {
      const outText = tool.outputText || '';
      const effectiveTaskId =
        targetTaskId ??
        /\bTask(?:\s+id)?\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(?:cancelled|canceled|killed|stopped|terminated|aborted|completed|finished|failed)\b/i.exec(
          outText,
        )?.[1] ??
        /\bSkipped\s+killing(?:\s+task)?\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?/i.exec(outText)?.[1] ??
        /\bTask:\s*([A-Za-z0-9._:/-]+)\b/i.exec(outText)?.[1];

      const settleAllRunningNonSubagent = (status: 'completed' | 'failed' | 'cancelled') => {
        const now = this._now();
        for (const task of this._detachedBgTasks.values()) {
          if (task.status === 'running' && task.agentKind !== 'subagent') {
            task.status = status;
            task.endedAt = now;
            if (task.taskId) {
              this._settledTranscriptTaskIds.add(task.taskId);
            }
            this.syncToolBackgroundState(task.toolCallId, false, task.taskId, status);
          }
        }
      };

      if (action === 'kill' || action === 'cancel' || action === 'stop') {
        const skippedKill = /\bskipped\s+killing\b/i.test(outText);
        const killStatus: 'completed' | 'failed' | 'cancelled' = skippedKill
          ? (inferTerminalBgStatusFromText(outText) ?? 'completed')
          : 'cancelled';
        if (effectiveTaskId) {
          this.completeBackgroundTask(effectiveTaskId, killStatus);
        } else {
          // If no explicit TaskId, settle sole running non-subagent detached task
          const runningNonSub = [...this._detachedBgTasks.values()].filter(
            (t) => t.status === 'running' && t.agentKind !== 'subagent',
          );
          if (runningNonSub.length === 1) {
            const sole = runningNonSub[0]!;
            sole.status = killStatus;
            sole.endedAt = this._now();
            if (sole.taskId) {
              this._settledTranscriptTaskIds.add(sole.taskId);
            }
            this.syncToolBackgroundState(sole.toolCallId, false, sole.taskId, killStatus);
          }
        }
        return;
      }

      if (action === 'status' || isCommandStatus) {
        const terminal = inferTerminalBgStatusFromText(outText);
        if (terminal && effectiveTaskId) {
          this.completeBackgroundTask(effectiveTaskId, terminal);
        }
        return;
      }

      if (action === 'list') {
        if (NO_RUNNING_BG_TASKS_RE.test(outText)) {
          settleAllRunningNonSubagent('completed');
        } else {
          this.reconcileManageTaskListOutput(outText);
        }
        return;
      }

      if (action === '') {
        if (NO_RUNNING_BG_TASKS_RE.test(outText)) {
          settleAllRunningNonSubagent('completed');
        } else if (!this.reconcileManageTaskListOutput(outText) && effectiveTaskId) {
          const terminal = inferTerminalBgStatusFromText(outText);
          if (terminal) {
            this.completeBackgroundTask(effectiveTaskId, terminal);
          }
        }
      }
      return;
    }

    // 2. If a previously tracked detached tool later gets updated to a terminal status,
    // first check whether a completed tool handed off a genuinely detached background task
    // (e.g., run_command/run_workflow/invoke_subagent returning a task/conversation ID) before
    // marking an in-flight placeholder as completed.
    const existingDetached = this._detachedBgTasks.get(tool.toolCallId);
    if (existingDetached) {
      // Never resurrect an already-terminal detached background task on late incremental updates.
      if (existingDetached.status !== 'running') {
        if (tool.outputText) {
          existingDetached.outputText = tool.outputText;
        }
        this.syncToolBackgroundState(tool.toolCallId, false, existingDetached.taskId);
        return;
      }
      if (tool.status === 'error' || tool.status === 'cancelled') {
        existingDetached.status = tool.status === 'error' ? 'failed' : 'cancelled';
        existingDetached.endedAt = this._now();
        existingDetached.outputText = tool.outputText;
        if (existingDetached.taskId) {
          this._settledTranscriptTaskIds.add(existingDetached.taskId);
        }
        this.syncToolBackgroundState(tool.toolCallId, false, existingDetached.taskId);
      } else if (tool.status === 'done' && existingDetached.awaitingToolCompletion) {
        const handoff = detectDetachedBackgroundTask(tool, turnIndex);
        if (handoff && !(handoff.taskId && this._settledTranscriptTaskIds.has(handoff.taskId))) {
          const isDaemon = Boolean(handoff.isDaemon || existingDetached.isDaemon);
          this._detachedBgTasks.set(tool.toolCallId, {
            ...handoff,
            ...(isDaemon ? { isDaemon: true } : {}),
            startedAt: existingDetached.startedAt,
          });
          this.syncToolBackgroundState(tool.toolCallId, true, handoff.taskId);
        } else {
          existingDetached.status = 'completed';
          existingDetached.endedAt = this._now();
          existingDetached.outputText = tool.outputText;
          if (existingDetached.taskId) {
            this._settledTranscriptTaskIds.add(existingDetached.taskId);
          }
          this.syncToolBackgroundState(tool.toolCallId, false, existingDetached.taskId);
        }
      } else if (tool.outputText) {
        existingDetached.outputText = tool.outputText;
      }
      return;
    }

    // 3. Detect newly detached background tasks when tool call resolves as `done`,
    //    or settle any matching synthetic `transcript:*` entry if the ACP tool resolves after transcript sync.
    if (tool.status === 'done') {
      const detected = detectDetachedBackgroundTask(tool, turnIndex);
      if (detected && !(detected.taskId && this._settledTranscriptTaskIds.has(detected.taskId))) {
        this._detachedBgTasks.set(tool.toolCallId, detected);
        this.syncToolBackgroundState(tool.toolCallId, true, detected.taskId);
        return;
      }
    }

    if (tool.status === 'done' || tool.status === 'error' || tool.status === 'cancelled') {
      const now = this._now();
      const terminalStatus: 'completed' | 'failed' | 'cancelled' =
        tool.status === 'error'
          ? 'failed'
          : tool.status === 'cancelled'
            ? 'cancelled'
            : 'completed';
      for (const task of this._detachedBgTasks.values()) {
        if (task.status !== 'running' || !task.id.startsWith('transcript:')) continue;
        if (!this.matchesToolCommandDescription(tool, task.command ?? task.label)) continue;
        if (task.startedAt !== undefined && Math.abs(tool.startedAt - task.startedAt) > 60_000) {
          continue;
        }
        task.status = terminalStatus;
        task.endedAt = now;
        if (task.taskId) {
          this._settledTranscriptTaskIds.add(task.taskId);
        }
        this.syncToolBackgroundState(task.toolCallId, false, task.taskId);
      }
    }
  }

  private reconcileManageTaskListOutput(outText: string): boolean {
    const listed = parseManageTaskListOutput(outText);
    if (listed === null) return false;
    const listedMap = new Map(listed.map((item) => [item.taskId, item]));
    const now = this._now();
    for (const task of this._detachedBgTasks.values()) {
      if (task.status !== 'running' || task.agentKind === 'subagent') continue;
      if (task.taskId) {
        const match = listedMap.get(task.taskId);
        if (match) {
          if (match.isDaemon && !task.isDaemon) {
            task.isDaemon = true;
          }
        } else {
          task.status = 'completed';
          task.endedAt = now;
          this._settledTranscriptTaskIds.add(task.taskId);
          this.syncToolBackgroundState(task.toolCallId, false, task.taskId, 'completed');
        }
      } else if (
        listed.length === 1 &&
        listed[0]?.isDaemon &&
        matchesDescriptionFields([task.command, task.title, task.label], listed[0].description)
      ) {
        this._detachedBgTasks.set(task.id, {
          ...task,
          taskId: listed[0].taskId,
          isDaemon: true,
        });
        this.syncToolBackgroundState(task.toolCallId, true, listed[0].taskId);
      }
    }
    return true;
  }

  private matchesToolCommandDescription(
    tool: ToolCallItem,
    description: string | undefined,
  ): boolean {
    if (!description) return false;
    const normDesc = description.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normDesc.length === 0) return false;
    const inputRec = asRecord(tool.args) ?? asRecord(tool.rawInput);
    const cmd = firstStringField(inputRec, [
      'CommandLine',
      'command',
      'cmd',
      'script',
      'CronExpression',
      'cronExpression',
    ]);
    const prompt = firstStringField(inputRec, ['Prompt', 'prompt', 'Description', 'description']);
    const fields = [tool.target, cmd, prompt, tool.title]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.replace(/\s+/g, ' ').trim().toLowerCase());
    return fields.some((f) => f === normDesc || f.includes(normDesc) || normDesc.includes(f));
  }

  private isAsyncBackgroundCapableTool(tool: ToolCallItem): boolean {
    if (tool.backgroundRunning || tool.backgroundTaskId) {
      return true;
    }
    const rawName = (tool.rawName ?? '').toLowerCase();
    const titleLower = tool.title.toLowerCase();
    if (rawName === 'swarm' || titleLower.startsWith('swarm')) {
      return false;
    }
    if (isInvokeSubagentTool(tool)) {
      return true;
    }
    const kindLower = (tool.kind ?? '').toLowerCase();
    if (
      tool.isOmaTodo ||
      isOmaTodoToolName(tool.rawName, tool.title, tool.rawInput ?? tool.args) ||
      SYNC_ONLY_TOOL_NAMES.has(rawName) ||
      SYNC_ONLY_TOOL_NAMES.has(titleLower) ||
      kindLower === 'read' ||
      kindLower === 'edit' ||
      kindLower === 'delete' ||
      kindLower === 'move' ||
      isSynchronousMcpCommandTool(tool)
    ) {
      return false;
    }
    const jobType = classifyNonAgentJobType(tool);
    if (jobType === 'bash' || jobType === 'schedule' || jobType === 'workflow') {
      return true;
    }
    return Math.max(0, this._now() - tool.startedAt) >= LONG_RUNNING_TOOL_THRESHOLD_MS;
  }

  private syncToolBackgroundState(
    toolCallId: string,
    running: boolean,
    taskId?: string,
    terminalStatus?: 'completed' | 'failed' | 'cancelled',
  ): boolean {
    const entry = this._toolIndex.get(toolCallId);
    if (!entry) return false;
    const { tool, turnIndex } = entry;
    const wasBgRunning = Boolean(tool.backgroundRunning);
    const nextTaskId = taskId ?? tool.backgroundTaskId;
    let changed = false;

    if (wasBgRunning !== running) {
      tool.backgroundRunning = running;
      changed = true;
    }
    if (nextTaskId !== undefined && tool.backgroundTaskId !== nextTaskId) {
      tool.backgroundTaskId = nextTaskId;
      changed = true;
    }

    if (running && tool.status === 'done') {
      tool.status = 'running';
      tool.endedAt = undefined;
      tool.tookMs = undefined;
      changed = true;
    }

    const turn = this._turns[turnIndex];
    if (running && turn) {
      if (this.syncSubagentsForTool(turn, tool)) {
        changed = true;
      }
    } else if (
      !running &&
      terminalStatus !== undefined &&
      (wasBgRunning ||
        ((tool.status === 'pending' || tool.status === 'running' || tool.status === 'ask') &&
          tool.endedAt === undefined))
    ) {
      const now = this._now();
      tool.awaitingPermission = false;
      tool.permissionRequestId = undefined;
      if (terminalStatus === 'cancelled') {
        tool.cancelled = true;
        tool.status = 'cancelled';
      } else if (terminalStatus === 'failed') {
        tool.status = 'error';
      } else {
        tool.status = 'done';
      }
      tool.endedAt = now;
      if (!tool.replayed) {
        tool.tookMs = Math.max(0, now - tool.startedAt);
      }
      if (turn) {
        this.syncSubagentsForTool(turn, tool);
      }
      changed = true;
    }

    if (!changed) {
      return false;
    }
    this.bumpTurn(turn);
    return true;
  }

  private findMatchingInFlightToolForTranscriptTask(
    rec: TranscriptBackgroundTaskRecord,
  ): { readonly turnIndex: number; readonly tool: ToolCallItem } | null {
    const turn = this.activeTurn;
    if (!turn) return null;

    const candidates = turn.toolCalls.filter((t) => {
      if (t.status !== 'pending' && t.status !== 'running' && t.status !== 'ask') return false;
      if (t.endedAt !== undefined) return false;
      if (isSwarmOrSubagentTool(t)) return false;
      if (t.backgroundTaskId && t.backgroundTaskId !== rec.taskId) return false;
      const existing = this._detachedBgTasks.get(t.toolCallId);
      if (existing) {
        if (existing.status !== 'running') return false;
        if (existing.taskId && existing.taskId !== rec.taskId) return false;
      }
      return true;
    });
    if (candidates.length === 0) return null;

    if (rec.description) {
      const descMatches = candidates.filter((t) =>
        this.matchesToolCommandDescription(t, rec.description),
      );
      if (descMatches.length > 0) {
        return { turnIndex: turn.index, tool: descMatches[descMatches.length - 1]! };
      }
    }

    const commandCandidates = candidates.filter((t) => classifyNonAgentJobType(t) !== null);
    if (commandCandidates.length === 1) {
      return { turnIndex: turn.index, tool: commandCandidates[0]! };
    }
    if (candidates.length === 1) {
      return { turnIndex: turn.index, tool: candidates[0]! };
    }
    return null;
  }

  private registerInFlightToolAsBackgroundTask(turnIndex: number, tool: ToolCallItem): void {
    if (this._detachedBgTasks.has(tool.toolCallId)) return;
    const jobType = classifyNonAgentJobType(tool) ?? 'task';
    const inputRec = getToolInputRecord(tool);
    const command =
      jobType === 'bash'
        ? (tool.target ||
            firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'script']) ||
            (tool.title.toLowerCase() !== 'bash' ? tool.title : undefined))
        : firstStringField(inputRec, ['CommandLine', 'command', 'cmd', 'CronExpression', 'ScriptPath']);
    const isSubagent = isInvokeSubagentTool(tool);
    const subDetails = isSubagent ? extractInvokeSubagentDetails(tool) : null;
    const labelSource = subDetails
      ? subDetails.task
        ? `${subDetails.name}: ${collapseSingleLine(subDetails.task, 72)}`
        : subDetails.name
      : jobType === 'bash'
        ? (command ?? tool.title ?? 'bash')
        : (tool.title || tool.rawName || jobType);

    const isDaemon = isToolDaemon(tool);

    this._detachedBgTasks.set(tool.toolCallId, {
      id: subDetails ? `${tool.toolCallId}:${subDetails.name}` : tool.toolCallId,
      toolCallId: tool.toolCallId,
      ...(subDetails?.conversationId
        ? { conversationId: subDetails.conversationId, taskId: subDetails.conversationId }
        : {}),
      type: jobType,
      label: collapseSingleLine(labelSource, 88),
      ...(command ? { command } : {}),
      ...(subDetails?.task
        ? { title: subDetails.task }
        : tool.intent
          ? { title: tool.intent }
          : tool.title &&
              tool.title !== command &&
              !/^(?:run_command|bash|shell|exec)$/i.test(tool.title.trim())
            ? { title: tool.title }
            : {}),
      ...(isSubagent ? { agentKind: 'subagent' as const } : {}),
      ...(subDetails?.agentType ? { agentType: subDetails.agentType } : {}),
      ...(subDetails?.model ? { model: subDetails.model } : {}),
      ...(subDetails?.workspace ? { workspace: subDetails.workspace } : {}),
      ...(isDaemon ? { isDaemon: true } : {}),
      startedAt: tool.startedAt,
      turnIndex,
      status: 'running',
      outputText: tool.outputText,
      awaitingToolCompletion: true,
    });
    this.syncToolBackgroundState(tool.toolCallId, true);
  }

  private reconcileBackgroundCompletionFromText(text: string): void {
    if (!text || this._detachedBgTasks.size === 0) return;
    const now = this._now();

    if (/\bAll\s+your\s+subagents\s+and\s+background\s+tasks\s+have\s+been\s+stopped\b/i.test(text)) {
      this.cancelActiveBackgroundTasks('cancelled', { includeDaemons: true });
      return;
    }

    // Explicit `Task id "<id>" [was|has|is] finished / exited / killed / canceled / failed / timed out` notification
    const bgStillRunningRe = /\b(?:still\s+running|continues?\s+to\s+run|notification\s+timeout)\b/i;
    const isLineNonTerminalRunningNotice = (
      sourceText: string,
      matchStart: number,
      matchLen: number,
    ): boolean => {
      const lineStart = sourceText.lastIndexOf('\n', matchStart) + 1;
      const rawLineEnd = sourceText.indexOf('\n', matchStart + matchLen);
      const lineEnd = rawLineEnd === -1 ? sourceText.length : rawLineEnd;
      return bgStillRunningRe.test(sourceText.slice(lineStart, lineEnd));
    };

    const explicitTaskRe =
      /\btask\s+id\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(finished|completed|exited|killed|cancelled|canceled|failed|stopped|terminated|aborted|errored|timed\s+out)\b/gi;
    let match: RegExpExecArray | null;
    while ((match = explicitTaskRe.exec(text)) !== null) {
      if (isLineNonTerminalRunningNotice(text, match.index, match[0].length)) {
        continue;
      }
      const id = match[1];
      const verb = (match[2] ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!id) continue;
      const status: 'completed' | 'failed' | 'cancelled' =
        verb === 'failed' || verb === 'errored' || verb === 'timed out'
          ? 'failed'
          : verb === 'killed' ||
              verb === 'cancelled' ||
              verb === 'canceled' ||
              verb === 'stopped' ||
              verb === 'terminated' ||
              verb === 'aborted'
            ? 'cancelled'
            : 'completed';
      this.completeBackgroundTask(id, status);
    }

    const explicitSubagentRe =
      /\bsubagent\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(finished|completed|failed|killed|cancelled|canceled|stopped|terminated|aborted|errored)\b/gi;
    while ((match = explicitSubagentRe.exec(text)) !== null) {
      if (isLineNonTerminalRunningNotice(text, match.index, match[0].length)) {
        continue;
      }
      const id = match[1];
      const verb = (match[2] ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!id) continue;
      const status: 'completed' | 'failed' | 'cancelled' =
        verb === 'failed' || verb === 'errored'
          ? 'failed'
          : verb === 'killed' ||
              verb === 'cancelled' ||
              verb === 'canceled' ||
              verb === 'stopped' ||
              verb === 'terminated' ||
              verb === 'aborted'
            ? 'cancelled'
            : 'completed';
      this.completeBackgroundTask(id, status);
    }

    const msgBlockRe =
      /\[Message\]\s+[^\r\n]*?\bsender=([^\s\]]+)[^\r\n]*?\bcontent=([\s\S]*?)(?=(?:\r?\n\[Message\]\s|\r?\n<\/SYSTEM_MESSAGE>|$))/gi;
    const schedTerminalRe =
      /^\s*(?:Cron(?:\s+schedule)?|Timer|Schedule)\s+(?:(?:was|has|is)\s+)?(completed|finished|expired|ended|cancelled|canceled|stopped|killed|terminated|aborted|failed|errored)\b/i;
    let msgMatch: RegExpExecArray | null;
    while ((msgMatch = msgBlockRe.exec(text)) !== null) {
      const senderId = msgMatch[1]?.replace(/[.,;)]+$/, '');
      const body = msgMatch[2] ?? '';
      if (!senderId || senderId.toLowerCase() === 'system') continue;
      const schedTerm = schedTerminalRe.exec(body);
      if (schedTerm?.[1]) {
        const lower = schedTerm[1].toLowerCase().replace(/[\s_]+/g, ' ').trim();
        const status: 'completed' | 'failed' | 'cancelled' =
          lower === 'failed' || lower === 'error' || lower === 'errored' || lower === 'timed out'
            ? 'failed'
            : lower === 'killed' ||
                lower === 'cancelled' ||
                lower === 'canceled' ||
                lower === 'stopped' ||
                lower === 'terminated' ||
                lower === 'aborted'
              ? 'cancelled'
              : 'completed';
        this.completeBackgroundTask(senderId, status);
        continue;
      }
      for (const task of this._detachedBgTasks.values()) {
        if (task.status !== 'running') continue;
        if (task.taskId === senderId && task.scheduleKind === 'timer') {
          this.completeBackgroundTask(senderId, 'completed');
          break;
        }
        if (
          task.agentKind === 'subagent' &&
          (task.conversationId === senderId || task.taskId === senderId)
        ) {
          const firstLine = body.split(/\r?\n/).find(l => l.trim().length > 0) ?? '';
          const subTerminal = /^\s*(?:subagent\b|status\s*:)/i.test(firstLine)
            ? (inferTerminalBgStatusFromText(firstLine) ?? 'completed')
            : 'completed';
          this.completeBackgroundTask(senderId, subTerminal);
          break;
        }
      }
    }

    // Match any running detached task's taskId / conversationId on non-running lines with a terminal cue
    const textLines = text.split(/\r?\n/);
    for (const task of this._detachedBgTasks.values()) {
      if (task.status !== 'running') continue;
      const needle = task.taskId ?? task.conversationId;
      if (!needle) continue;
      const matchingLines = textLines.filter(
        (line) => line.includes(needle) && !bgStillRunningRe.test(line),
      );
      if (matchingLines.length === 0) continue;
      const terminal = inferTerminalBgStatusFromText(matchingLines.join('\n'));
      if (!terminal) continue;
      task.status = terminal;
      task.endedAt = now;
      if (task.taskId) {
        this._settledTranscriptTaskIds.add(task.taskId);
      }
      this.syncToolBackgroundState(task.toolCallId, false, task.taskId, terminal);
    }
  }

  private syncSubagentsForTool(turn: TranscriptTurn, tool: ToolCallItem): boolean {
    const parsed = parseSubagentEntries(tool);
    if (parsed.length === 0) return false;

    const prevForTool: SubagentEntry[] = [];
    let firstIdx = -1;
    for (let i = 0; i < turn.agents.length; i++) {
      const existing = turn.agents[i]!;
      if (existing.toolCallId === tool.toolCallId) {
        if (firstIdx === -1) firstIdx = i;
        prevForTool.push(existing);
      }
    }

    const collapsedById = new Map<string, boolean>();
    for (const prev of prevForTool) {
      if (prev.collapsed !== undefined) {
        collapsedById.set(prev.id, prev.collapsed);
      }
    }
    const solePrevCollapsed =
      prevForTool.length === 1 && parsed.length === 1 ? prevForTool[0]?.collapsed : undefined;

    const nextEntries = parsed.map((next) => {
      const prevCollapsed = collapsedById.get(next.id) ?? solePrevCollapsed;
      return prevCollapsed !== undefined ? { ...next, collapsed: prevCollapsed } : next;
    });

    if (firstIdx === -1) {
      turn.agents.push(...nextEntries);
      return true;
    }

    const prevSig = prevForTool
      .map(
        (a) =>
          `${a.id}|${a.status}|${a.name}|${a.agentType ?? ''}|${a.task ?? ''}|${a.model ?? ''}|${a.workspace ?? ''}|${a.conversationId ?? ''}|${a.endedAt ?? ''}|${a.outputPreview ?? ''}`,
      )
      .join('\n');
    const nextSig = nextEntries
      .map(
        (a) =>
          `${a.id}|${a.status}|${a.name}|${a.agentType ?? ''}|${a.task ?? ''}|${a.model ?? ''}|${a.workspace ?? ''}|${a.conversationId ?? ''}|${a.endedAt ?? ''}|${a.outputPreview ?? ''}`,
      )
      .join('\n');
    if (prevSig === nextSig) return false;

    for (let i = turn.agents.length - 1; i >= 0; i--) {
      if (turn.agents[i]!.toolCallId === tool.toolCallId) {
        turn.agents.splice(i, 1);
      }
    }
    turn.agents.splice(Math.min(firstIdx, turn.agents.length), 0, ...nextEntries);
    return true;
  }

  recordAnsweredQuestion(input: {
    readonly id: string;
    readonly prompt: string;
    readonly answer: string;
    readonly note?: string;
    readonly at?: number;
  }): AnsweredQuestionItem | null {
    const turn = this.turns[this.turns.length - 1];
    if (!turn) return null;
    const item: AnsweredQuestionItem = {
      id: input.id,
      prompt: input.prompt,
      answer: input.answer,
      ...(input.note ? { note: input.note } : {}),
      at: input.at ?? this._now(),
      collapsed: true,
    };
    turn.answeredQuestions ??= [];
    turn.answeredQuestions.push(item);
    turn.timeline.push({ kind: 'ask-fold', id: item.id });
    turn.revision += 1;
    return item;
  }

  toggleAnsweredQuestion(id: string, collapsed: boolean): boolean {
    for (const turn of this.turns) {
      const hit = turn.answeredQuestions?.find(q => q.id === id);
      if (hit) {
        if (hit.collapsed === collapsed) return false;
        hit.collapsed = collapsed;
        turn.revision += 1;
        return true;
      }
    }
    return false;
  }

  appendFleetReceipt(receipt: Omit<FleetReceiptRecord, 'at'> & { readonly at?: number }): FleetReceiptRecord | null {
    const turn = this.turns[this.turns.length - 1];
    if (!turn) return null;
    const entry: FleetReceiptRecord = {
      ...receipt,
      at: receipt.at ?? this._now(),
    };
    turn.fleetReceipts ??= [];
    if (turn.fleetReceipts.some(r => r.id === entry.id)) return entry;
    turn.fleetReceipts.push(entry);
    turn.timeline.push({ kind: 'receipt', id: entry.id });
    turn.revision += 1;
    return entry;
  }

  appendFleetSent(sent: Omit<FleetSentRecord, 'at'> & { readonly at?: number }): FleetSentRecord | null {
    const turn = this.turns[this.turns.length - 1];
    if (!turn) return null;
    const entry: FleetSentRecord = {
      ...sent,
      at: sent.at ?? this._now(),
    };
    turn.fleetSent ??= [];
    turn.fleetSent.push(entry);
    turn.timeline.push({ kind: 'sent', id: entry.id });
    turn.revision += 1;
    return entry;
  }

  appendIrcMessage(msg: Omit<IrcMessageRecord, 'at' | 'collapsed'> & { readonly at?: number; readonly collapsed?: boolean }): IrcMessageRecord | null {
    const turn = this.turns[this.turns.length - 1];
    if (!turn) return null;
    const entry: IrcMessageRecord = {
      ...msg,
      at: msg.at ?? this._now(),
      collapsed: msg.collapsed ?? Boolean(msg.replayed),
    };
    turn.ircMessages ??= [];
    if (turn.ircMessages.some(m => m.id === entry.id)) return entry;
    turn.ircMessages.push(entry);
    turn.timeline.push({ kind: 'irc', id: entry.id });
    turn.revision += 1;
    return entry;
  }

  toggleIrcMessage(id: string, collapsed: boolean): boolean {
    for (const turn of this.turns) {
      const hit = turn.ircMessages?.find(m => m.id === id);
      if (hit) {
        if (hit.collapsed === collapsed) return false;
        hit.collapsed = collapsed;
        turn.revision += 1;
        return true;
      }
    }
    return false;
  }

  addTurnAnnotation(turnIndex: number, annotation: TranscriptAnnotation): boolean {
    const turn = this.turns.find(t => t.index === turnIndex);
    if (!turn) return false;
    turn.annotations ??= [];
    const existing = turn.annotations.findIndex(a => a.id === annotation.id);
    if (existing >= 0) turn.annotations[existing] = annotation;
    else turn.annotations.push(annotation);
    turn.revision += 1;
    return true;
  }

  removeTurnAnnotation(turnIndex: number, commentId: string): boolean {
    const turn = this.turns.find(t => t.index === turnIndex);
    if (!turn?.annotations) return false;
    const next = turn.annotations.filter(a => a.id !== commentId);
    if (next.length === turn.annotations.length) return false;
    turn.annotations = next;
    turn.revision += 1;
    return true;
  }

  markTurnsRewoundFrom(turnIndex: number, rewound: boolean): void {
    for (const turn of this.turns) {
      if (turn.index >= turnIndex) {
        turn.rewound = rewound;
        turn.revision += 1;
      }
    }
  }
}
