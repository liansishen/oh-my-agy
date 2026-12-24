/**
 * Session telemetry tracker & transcript.jsonl incremental reader for `oma`.
 *
 * Tracks:
 * - Cumulative input tokens (uncached + cache read), cache hit rate, and output tokens
 *   by incrementally tailing the active session's local `agy` `transcript.jsonl`
 *   using byte offsets + `stat(size, mtimeMs)`.
 * - Real-time streaming output speed (TPS) via a 3-second sliding window token estimator
 *   (ASCII ~4 chars/tok, non-ASCII/CJK ~1.5 chars/tok), calibrated after turn completion
 *   using authoritative `output_tokens` deltas from `transcript.jsonl`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveAgyBrainDir } from '../config/agy_settings';

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface SessionMetricsSnapshot {
  /** Total input tokens (`totalUncachedInputTokens + totalCacheReadTokens`). */
  readonly totalInputTokens: number;
  /** Cumulative uncached input tokens (`input_tokens` in `agy` transcript logs). */
  readonly totalUncachedInputTokens: number;
  /** Cumulative cache-read input tokens (`cache_read_tokens` / `cachedReadTokens` in `agy` logs). */
  readonly totalCacheReadTokens: number;
  /** Cumulative cache-write input tokens (`cachedWriteTokens` / `cache_creation_input_tokens`), omitted when 0. */
  readonly totalCacheWriteTokens?: number;
  /** Cumulative thought/reasoning output tokens (`thoughtTokens` / `reasoningOutputTokens`), omitted when 0. */
  readonly totalThoughtTokens?: number;
  /** Cumulative output tokens (`output_tokens` in `agy` transcript logs). */
  readonly totalOutputTokens: number;
  /** Prompt cache hit ratio in `[0, 100]`, or `null` when `totalInputTokens === 0`. */
  readonly cacheHitPercent: number | null;
  /** Number of transcript records carrying model token usage fields. */
  readonly responseCount: number;
  /** Current effective TPS (live sliding window while streaming, or calibrated/idle value). */
  readonly currentTps: number | null;
  /** `true` when `currentTps` reflects live streaming output; `false` when idle/historical. */
  readonly isStreamingTps: boolean;
}

export interface TranscriptPathOptions {
  /** Direct override of the `transcript.jsonl` file path (highest precedence). */
  readonly transcriptPath?: string;
  /** Override the `brain` root directory (default `~/.gemini/antigravity-cli/brain`). */
  readonly baseBrainDir?: string;
  /** Override the Antigravity CLI app-data dir (maps to `<appDataDir>/brain`). */
  readonly appDataDir?: string;
  /** Override the `.gemini` dir (maps to `<geminiDir>/antigravity-cli/brain`). */
  readonly geminiDir?: string;
}

export interface SessionMetricsTrackerOptions extends TranscriptPathOptions {
  /** Clock provider for deterministic testing (default `Date.now`). */
  readonly now?: () => number;
  /** Optional initial session ID to bind on construction. */
  readonly sessionId?: string | null;
  /** Maximum trailing byte window scanned per sync (protects multi-GB transcripts). */
  readonly maxSyncBytes?: number;
  /** Batch buffer size per read iteration when streaming appended transcript bytes. */
  readonly readBatchBytes?: number;
  /** Maximum single JSONL line length in bytes before skipping cleanly. */
  readonly maxLineBytes?: number;
}

export interface TranscriptCompactionCheckpoint {
  readonly stepIndex: number;
  readonly userInputsBefore: number;
  readonly precededByCompactCommand: boolean;
  /** Count of tool calls (`GENERIC` steps) in the same turn before this `CHECKPOINT`. */
  readonly toolCallsBeforeInTurn: number;
  /** Count of non-empty assistant replies (`PLANNER_RESPONSE` steps) in the same turn before this `CHECKPOINT`. */
  readonly assistantResponsesBeforeInTurn: number;
  readonly summaryText: string;
  readonly createdAt?: string;
  readonly tokensBefore?: number;
  readonly summaryTokens?: number;
}

export type TranscriptScheduleKind = 'timer' | 'cron';

export interface TranscriptBackgroundTaskRecord {
  readonly taskId: string;
  readonly stepIndex: number;
  readonly title?: string;
  readonly description?: string;
  readonly logPath?: string;
  readonly scheduleKind?: TranscriptScheduleKind;
  readonly agentKind?: 'subagent';
  readonly agentType?: string;
  readonly model?: string;
  readonly isDaemon?: boolean;
  readonly exactIdOnly?: boolean;
  readonly startedAt?: number;
  readonly status: 'running' | 'completed' | 'failed' | 'cancelled';
  readonly endedAt?: number;
}

export type TranscriptStepKind =
  | 'user_input'
  | 'planner_final'
  | 'planner_tool_call'
  | 'planner_empty'
  | 'tool_running'
  | 'tool_done'
  | 'system_message'
  | 'checkpoint'
  | 'other';

export interface TranscriptTurnActivity {
  readonly latestStepSeq: number;
  readonly latestKind: TranscriptStepKind;
  readonly resetAll?: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TPS_WINDOW_MS = 3_000;
const MIN_STREAM_DURATION_MS = 100;
const MIN_IMPLICIT_STREAM_DURATION_MS = 500;
const BURST_GUARD_WINDOW_MS = 500;
const BURST_GUARD_MAX_TPS = 400;
const MAX_REASONABLE_TPS = 1_000;
const CALIBRATION_EXPIRY_MS = 15_000;
const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_SYNC_BYTES = 16 * 1024 * 1024;
const DEFAULT_READ_BATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const ASCII_CHARS_PER_TOKEN = 4;
const NON_ASCII_CHARS_PER_TOKEN = 1.5;

function normalizePositiveIntOption(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.trunc(value);
  }
  return fallback;
}

export interface EndStreamTurnOptions {
  /** Authoritative single-turn output tokens reported by ACP `session/prompt` result. */
  readonly authoritativeOutputTokens?: number;
  /** Authoritative single-turn uncached input tokens reported by ACP `session/prompt` result. */
  readonly authoritativeInputTokens?: number;
  /** Authoritative single-turn cache-read tokens reported by ACP `session/prompt` result. */
  readonly authoritativeCacheReadTokens?: number;
  /** Authoritative single-turn cache-write tokens reported by ACP `session/prompt` result. */
  readonly authoritativeCacheWriteTokens?: number;
  /** Authoritative single-turn thought/reasoning tokens reported by ACP `session/prompt` result. */
  readonly authoritativeThoughtTokens?: number;
  /** Optional single-turn USD cost reported by ACP `usage.cost`. */
  readonly costUsd?: number;
}

export interface TranscriptTurnTokenSummary {
  readonly turnInputTokens: number;
  readonly turnCacheReadTokens: number;
  readonly turnOutputTokens: number;
  readonly stepInputTokens: number;
  readonly stepCacheReadTokens: number;
  readonly stepOutputTokens: number;
  readonly lastStepTimestampMs?: number;
  readonly recordCount: number;
}

export interface LiveStreamTurnSummary {
  readonly timestampMs: number;
  readonly turnElapsedMs?: number;
  readonly ttftMs?: number;
  readonly lastStepDurationMs?: number;
  readonly stepTps?: number;
  readonly stepInputTokens: number;
  readonly stepCacheReadTokens: number;
  readonly stepOutputTokens: number;
  readonly turnInputTokens: number;
  readonly turnCacheReadTokens: number;
  readonly turnOutputTokens: number;
  readonly transcriptRecordCount: number;
  readonly transcriptSummaryIndex?: number;
  readonly sessionOutputBaseline: number;
  readonly costUsd?: number;
}

export interface TranscriptStepTokenRecord {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  readonly timestampMs?: number;
}

export interface CapturedStepTiming {
  readonly stepOrdinal: number;
  readonly endedAt: number;
  readonly ttftMs?: number;
  readonly durationMs: number;
}

// ---------------------------------------------------------------------------
// Path Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the local `agy` `transcript.jsonl` path for a given session ID.
 *
 * Default layout:
 *   `<homedir>/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`
 */
export function getTranscriptPath(sessionId: string, opts?: TranscriptPathOptions): string {
  if (opts?.transcriptPath) {
    return path.resolve(opts.transcriptPath);
  }

  let baseBrainDir: string;
  if (opts?.baseBrainDir) {
    baseBrainDir = path.resolve(opts.baseBrainDir);
  } else if (opts?.appDataDir) {
    baseBrainDir = path.join(path.resolve(opts.appDataDir), 'brain');
  } else {
    baseBrainDir = resolveAgyBrainDir({ geminiDir: opts?.geminiDir });
  }

  return path.join(baseBrainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

const ROLLED_CHUNK_RE = /^\d{8}\.jsonl$/;

/**
 * Resolve ordered transcript JSONL read paths for a session:
 * - explicit `transcriptPath` override wins;
 * - otherwise rolled chunks (`chunks/transcript_full/%08d.jsonl`, else `chunks/transcript/%08d.jsonl`)
 *   sorted numerically ascending, followed by `transcript.jsonl` (or `transcript_full.jsonl` fallback).
 */
export function resolveTranscriptReadPaths(
  sessionId: string,
  opts?: TranscriptPathOptions,
): readonly string[] {
  if (opts?.transcriptPath) {
    return [path.resolve(opts.transcriptPath)];
  }
  const primary = getTranscriptPath(sessionId, opts);
  const logsDir = path.dirname(primary);
  const paths: string[] = [];

  for (const chunkSub of ['transcript_full', 'transcript'] as const) {
    const chunkDir = path.join(logsDir, 'chunks', chunkSub);
    if (!existsSync(chunkDir)) continue;
    try {
      const files = readdirSync(chunkDir)
        .filter((name) => ROLLED_CHUNK_RE.test(name))
        .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
      if (files.length > 0) {
        for (const f of files) {
          paths.push(path.join(chunkDir, f));
        }
        break;
      }
    } catch {
      // ignore unreadable chunk dir
    }
  }

  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (existsSync(primary)) {
    paths.push(primary);
  } else if (existsSync(fullPath)) {
    paths.push(fullPath);
  }
  return paths;
}

/**
 * Reads historical transcript records across rolled chunks and `transcript.jsonl` /
 * `transcript_full.jsonl`, deduplicating and ordering by `step_index` when present.
 */
export function readHistoricalTranscriptLines(
  sessionId: string,
  opts?: TranscriptPathOptions,
): readonly Record<string, unknown>[] {
  const files = resolveTranscriptReadPaths(sessionId, opts);
  if (files.length === 0) return [];

  const byStepIndex = new Map<number, Record<string, unknown>>();
  const unindexed: Record<string, unknown>[] = [];
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      const stepIdx = asNonNegativeFiniteNumber(parsed['step_index'] ?? parsed['stepIndex']);
      if (stepIdx !== undefined) {
        byStepIndex.set(stepIdx, parsed);
      } else {
        unindexed.push(parsed);
      }
    }
  }
  const indexed = [...byStepIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, rec]) => rec);
  return [...indexed, ...unindexed];
}

// ---------------------------------------------------------------------------
// Token Estimation & Formatting Helpers
// ---------------------------------------------------------------------------

/**
 * Estimate token count for streamed text chunks:
 * - ASCII code points (`<= 0x7F`): ~4 chars per token
 * - Non-ASCII / CJK / emoji code points (`> 0x7F`): ~1.5 code points per token
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i);
    if (code === undefined) break;
    if (code > 0xffff) {
      // Advance past trailing surrogate so emoji/astral code points count once
      i += 1;
    }
    if (code <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return asciiCount / ASCII_CHARS_PER_TOKEN + nonAsciiCount / NON_ASCII_CHARS_PER_TOKEN;
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return Number.isInteger(val) ? `${val}M` : `${val.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    return val >= 100 ? `${Math.round(val)}k` : `${val.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(n));
}

/**
 * Format TPS value for compact status bar display (e.g. `24.5 tok/s`, `331 tok/s`).
 * Returns `null` when `tps` is null, non-finite, or `<= 0`.
 */
export function formatTpsText(tps: number | null | undefined): string | null {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps <= 0) {
    return null;
  }
  const value = tps >= 100 ? Math.round(tps).toString() : tps.toFixed(1);
  return `${value} tok/s`;
}

/**
 * Format cumulative token & cache hit telemetry for compact status bar display:
 * `↑总输入(命中率%) ↓总输出` (e.g. `↑1.2M(89%) ↓45k`).
 * Returns `null` when both total input and output tokens are zero.
 */
export function formatTokenMetricsText(
  metrics: SessionMetricsSnapshot | null | undefined,
): string | null {
  if (!metrics) return null;
  if (metrics.totalInputTokens <= 0 && metrics.totalOutputTokens <= 0) {
    return null;
  }
  const inputPart = formatCompactCount(metrics.totalInputTokens);
  const hitPart =
    metrics.cacheHitPercent !== null && Number.isFinite(metrics.cacheHitPercent)
      ? `(${Math.round(metrics.cacheHitPercent)}%)`
      : '';
  const outputPart = formatCompactCount(metrics.totalOutputTokens);
  return `↑${inputPart}${hitPart} ↓${outputPart}`;
}

/**
 * Deep value equality helper for `SessionMetricsSnapshot` so `AppStore` can skip
 * redundant `emit()` calls when nothing changed.
 */
export function areSessionMetricsEqual(
  a: SessionMetricsSnapshot | null,
  b: SessionMetricsSnapshot | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.totalInputTokens === b.totalInputTokens &&
    a.totalUncachedInputTokens === b.totalUncachedInputTokens &&
    a.totalCacheReadTokens === b.totalCacheReadTokens &&
    (a.totalCacheWriteTokens ?? 0) === (b.totalCacheWriteTokens ?? 0) &&
    (a.totalThoughtTokens ?? 0) === (b.totalThoughtTokens ?? 0) &&
    a.totalOutputTokens === b.totalOutputTokens &&
    a.cacheHitPercent === b.cacheHitPercent &&
    a.responseCount === b.responseCount &&
    a.currentTps === b.currentTps &&
    a.isStreamingTps === b.isStreamingTps
  );
}

// ---------------------------------------------------------------------------
// JSONL Token Record Extraction
// ---------------------------------------------------------------------------

interface ParsedTokenRecord {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly outputTokens: number;
  readonly isCheckpoint: boolean;
  readonly createdAtMs?: number;
}

interface ParsedTranscriptLine {
  readonly tokens: ParsedTokenRecord | null;
  readonly explicitUserInput?: {
    readonly isCompactCommand: boolean;
  };
  readonly checkpoint?: {
    readonly stepIndex?: number;
    readonly summaryText: string;
    readonly createdAt?: string;
    readonly tokensBefore?: number;
    readonly summaryTokens?: number;
  };
  readonly backgroundTaskStarted?: {
    readonly taskId: string;
    readonly stepIndex?: number;
    readonly description?: string;
    readonly logPath?: string;
    readonly scheduleKind?: TranscriptScheduleKind;
    readonly agentKind?: 'subagent';
    readonly exactIdOnly?: boolean;
    readonly startedAt?: number;
  };
  readonly plannerSubagentToolCalls?: readonly {
    readonly stepIndex?: number;
    readonly role?: string;
    readonly typeName?: string;
    readonly model?: string;
    readonly prompt?: string;
  }[];
  readonly plannerDaemonToolCalls?: readonly {
    readonly stepIndex?: number;
    readonly toolName: 'run_command' | 'schedule';
    readonly hints: readonly string[];
  }[];
  readonly plannerCommandSummaries?: readonly {
    readonly command: string;
    readonly summary: string;
  }[];
  readonly backgroundTasksListed?: {
    readonly tasks: readonly {
      readonly taskId: string;
      readonly isDaemon?: boolean;
      readonly description?: string;
    }[];
    readonly endedAt?: number;
  };
  readonly backgroundTaskTerminals?: readonly {
    readonly taskId: string;
    readonly status: 'completed' | 'failed' | 'cancelled';
    readonly exactIdOnly?: boolean;
    readonly endedAt?: number;
  }[];
  readonly backgroundTaskMessageSenders?: readonly {
    readonly taskId: string;
    readonly isSubagentReply?: boolean;
    readonly endedAt?: number;
  }[];
  readonly backgroundTasksNoneRunning?: {
    readonly endedAt?: number;
  };
  readonly backgroundTasksResetAll?: {
    readonly endedAt?: number;
  };
  readonly isToolStep?: boolean;
  readonly isAssistantResponseStep?: boolean;
  readonly stepActivity?: {
    readonly kind: TranscriptStepKind;
  };
}

const TRANSCRIPT_BG_RUNNING_ID_RE =
  /\bTool\s+is\s+running\s+as\s+a\s+background\s+task\s+with\s+task\s+id:\s*["'`]?([A-Za-z0-9._:/-]+)["'`]?/i;
const TRANSCRIPT_BG_TASK_DESC_RE =
  /\bTask\s+Description:\s*([\s\S]*?)(?=(?:\r?\n\s*(?:Task\s+logs\s+are\s+available\s+at:|Log\s+output:|YOU\s+MUST\s+TAKE\s+ONE)|$))/i;
const TRANSCRIPT_BG_TASK_LOG_RE = /\bTask\s+logs\s+are\s+available\s+at:\s*([^\r\n]+)/i;
const TRANSCRIPT_BG_TERMINAL_RE =
  /\bTask\s+id\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(finished|completed|exited|killed|cancelled|canceled|failed|stopped|terminated|aborted|errored|timed\s+out)\b/gi;
const TRANSCRIPT_SUBAGENT_TERMINAL_RE =
  /\bSubagent\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(finished|completed|failed|killed|cancelled|canceled|stopped|terminated|aborted|errored)\b/gi;
const TRANSCRIPT_BG_STILL_RUNNING_RE =
  /\b(?:still\s+running|continues?\s+to\s+run|notification\s+timeout)\b/i;
const TRANSCRIPT_SUBAGENT_CREATED_RE = /\bCreated\s+the\s+following\s+subagent\b/i;
const TRANSCRIPT_SUBAGENT_CONV_ID_RE =
  /(?:["'`])?\bconversationId\b["'`]?\s*:\s*["']([A-Za-z0-9._:-]+)["']/i;

function isLineNonTerminalRunningNotice(
  text: string,
  matchStart: number,
  matchLen: number,
): boolean {
  const lineStart = text.lastIndexOf('\n', matchStart) + 1;
  const rawLineEnd = text.indexOf('\n', matchStart + matchLen);
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;
  const line = text.slice(lineStart, lineEnd);
  return TRANSCRIPT_BG_STILL_RUNNING_RE.test(line);
}
const TRANSCRIPT_BG_SERVER_RESET_RE =
  /\bAll\s+your\s+subagents\s+and\s+background\s+tasks\s+have\s+been\s+stopped\b/i;
const TRANSCRIPT_SYSTEM_MESSAGE_BLOCK_RE =
  /\[Message\]\s+[^\r\n]*?\bsender=([^\s\]]+)[^\r\n]*?\bcontent=([\s\S]*?)(?=(?:\r?\n\[Message\]\s|\r?\n<\/SYSTEM_MESSAGE>|$))/gi;
const TRANSCRIPT_BG_SCHEDULE_TERMINAL_RE =
  /^\s*(?:Cron(?:\s+schedule)?|Timer|Schedule)\s+(?:(?:was|has|is)\s+)?(completed|finished|expired|ended|cancelled|canceled|stopped|killed|terminated|aborted|failed|errored)\b/i;
const TRANSCRIPT_GENERIC_HEADER_LINE_RE = /^(?:Created|Completed)\s+At:[^\r\n]*$/i;
const TRANSCRIPT_GENERIC_TASK_TERMINAL_RE =
  /^Task\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+(?:(?:was|has|is)\s+)?(cancelled|canceled|killed|stopped|terminated|aborted|completed|finished|failed)\.?\s*$/i;
const TRANSCRIPT_GENERIC_NO_BG_TASKS_RE =
  /^No\s+(?:(?:running|active|background)\s+)*tasks?(?:\s+are)?\s+(?:currently\s+)?running\.?\s*$/i;
const TRANSCRIPT_GENERIC_TASK_STATUS_LINE_RE =
  /^Task:\s*([A-Za-z0-9._:/-]+)\s*\|\s*Status:\s*([A-Z_]+)\b/i;
const TRANSCRIPT_MANAGE_TASK_LIST_RE =
  /You\s+have\s+\d+\s+background\s+task\(s\)\s+currently\s+running:\s*(\[[\s\S]*\])/i;

function parseDaemonFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const cleaned = value.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
  return cleaned === 'true';
}

export function normalizeCommandLookupKey(command: string): string {
  return command.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function stripQuotedArgString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        const inner = parsed.trim();
        return inner.length > 0 ? inner : undefined;
      }
    } catch {
      // Fallback to simple outer quote stripping below
    }
    const inner = trimmed.slice(1, -1).trim();
    return inner.length > 0 ? inner : undefined;
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner.length > 0 ? inner : undefined;
  }
  return trimmed;
}

function parseManageTaskListJson(
  body: string,
): ReadonlyArray<{ readonly taskId: string; readonly isDaemon?: boolean; readonly description?: string }> | null {
  const match = TRANSCRIPT_MANAGE_TASK_LIST_RE.exec(body);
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
    if (!isPlainObject(item)) continue;
    const rawId = item['taskId'] ?? item['task_id'] ?? item['TaskId'];
    const taskId = typeof rawId === 'string' ? rawId.trim() : '';
    if (!taskId) continue;
    const isDaemon = parseDaemonFlag(item['isDaemon'] ?? item['IsDaemon'] ?? item['is_daemon']);
    const rawDesc = item['description'] ?? item['Description'] ?? item['toolSummary'];
    const description = typeof rawDesc === 'string' && rawDesc.trim().length > 0 ? rawDesc.trim() : undefined;
    out.push({
      taskId,
      ...(isDaemon ? { isDaemon: true } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
}
const TRANSCRIPT_TERMINAL_STATUS_TOKENS = new Set([
  'COMPLETED',
  'FINISHED',
  'DONE',
  'EXITED',
  'FAILED',
  'ERROR',
  'ERRORED',
  'TIMED_OUT',
  'CANCELLED',
  'CANCELED',
  'KILLED',
  'STOPPED',
  'TERMINATED',
  'ABORTED',
]);

function inferScheduleKindFromDescription(description?: string): TranscriptScheduleKind | undefined {
  if (!description) return undefined;
  if (/^Timer\s*:/i.test(description)) return 'timer';
  if (/^Cron\s*:/i.test(description)) return 'cron';
  return undefined;
}

function stripLeadingTranscriptTimestamps(content: string): string {
  const lines = content.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length) {
    const trimmed = lines[idx]!.trim();
    if (trimmed.length === 0 || TRANSCRIPT_GENERIC_HEADER_LINE_RE.test(trimmed)) {
      idx += 1;
      continue;
    }
    break;
  }
  return lines.slice(idx).join('\n').trim();
}

export function parseTranscriptTimestampMs(raw: Record<string, unknown>): number | undefined {
  const iso =
    typeof raw.created_at === 'string'
      ? raw.created_at
      : typeof raw.createdAt === 'string'
        ? raw.createdAt
        : undefined;
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function mapTranscriptTerminalVerb(verb: string): 'completed' | 'failed' | 'cancelled' {
  const lower = verb.toLowerCase().replace(/[\s_]+/g, ' ').trim();
  if (lower === 'failed' || lower === 'error' || lower === 'errored' || lower === 'timed out') {
    return 'failed';
  }
  if (
    lower === 'killed' ||
    lower === 'cancelled' ||
    lower === 'canceled' ||
    lower === 'stopped' ||
    lower === 'terminated' ||
    lower === 'aborted'
  ) {
    return 'cancelled';
  }
  return 'completed';
}

const SKIPPED_CHECKPOINT_STATUSES = new Set([
  'IN_PROGRESS',
  'RUNNING',
  'PENDING',
  'FAILED',
  'ERROR',
]);

function extractUserInputCommandText(content: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(content);
  return (match ? match[1]! : content).trim();
}

function extractCheckpointSummaryText(content: string): string {
  const match = /<summary>\s*([\s\S]*?)\s*<\/summary>/i.exec(content);
  const extracted = match?.[1]?.trim();
  return extracted && extracted.length > 0 ? extracted : content.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readFirstNumber(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const val = asNonNegativeFiniteNumber(obj[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

const INPUT_TOKEN_KEYS = ['input_tokens', 'inputTokens'] as const;
const CACHE_READ_TOKEN_KEYS = [
  'cache_read_tokens',
  'cacheReadTokens',
  'cachedReadTokens',
  'cached_read_tokens',
  'cache_read_input_tokens',
  'cached_input_tokens',
  'cachedInputTokens',
] as const;
const CACHE_WRITE_TOKEN_KEYS = [
  'cached_write_tokens',
  'cachedWriteTokens',
  'cache_write_tokens',
  'cacheWriteTokens',
  'cache_creation_input_tokens',
  'cacheCreationInputTokens',
] as const;
const THOUGHT_TOKEN_KEYS = [
  'thought_tokens',
  'thoughtTokens',
  'reasoning_output_tokens',
  'reasoningOutputTokens',
] as const;
const OUTPUT_TOKEN_KEYS = ['output_tokens', 'outputTokens'] as const;

export function extractTokenFields(obj: Record<string, unknown>): {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  thought?: number;
  output?: number;
} {
  const input = readFirstNumber(obj, INPUT_TOKEN_KEYS);
  const cacheRead = readFirstNumber(obj, CACHE_READ_TOKEN_KEYS);
  const cacheWrite = readFirstNumber(obj, CACHE_WRITE_TOKEN_KEYS);
  const thought = readFirstNumber(obj, THOUGHT_TOKEN_KEYS);
  const output = readFirstNumber(obj, OUTPUT_TOKEN_KEYS);
  if (
    input !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined ||
    thought !== undefined ||
    output !== undefined
  ) {
    return {
      ...(input !== undefined ? { input } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(thought !== undefined ? { thought } : {}),
      ...(output !== undefined ? { output } : {}),
    };
  }

  // Fallback for nested usage objects if ever emitted by future agy versions
  for (const nestedKey of ['usage', 'token_usage', 'tokenUsage'] as const) {
    const nested = obj[nestedKey];
    if (!isPlainObject(nested)) continue;
    const nIn = readFirstNumber(nested, INPUT_TOKEN_KEYS);
    const nCache = readFirstNumber(nested, CACHE_READ_TOKEN_KEYS);
    const nWrite = readFirstNumber(nested, CACHE_WRITE_TOKEN_KEYS);
    const nThought = readFirstNumber(nested, THOUGHT_TOKEN_KEYS);
    const nOut = readFirstNumber(nested, OUTPUT_TOKEN_KEYS);
    if (
      nIn !== undefined ||
      nCache !== undefined ||
      nWrite !== undefined ||
      nThought !== undefined ||
      nOut !== undefined
    ) {
      return {
        ...(nIn !== undefined ? { input: nIn } : {}),
        ...(nCache !== undefined ? { cacheRead: nCache } : {}),
        ...(nWrite !== undefined ? { cacheWrite: nWrite } : {}),
        ...(nThought !== undefined ? { thought: nThought } : {}),
        ...(nOut !== undefined ? { output: nOut } : {}),
      };
    }
  }

  return {};
}

function parseTranscriptLine(line: string): ParsedTranscriptLine | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(raw)) return null;

  const fields = extractTokenFields(raw);
  const recordType = typeof raw.type === 'string' ? raw.type.toUpperCase() : '';
  const hasTokens =
    fields.input !== undefined ||
    fields.cacheRead !== undefined ||
    fields.cacheWrite !== undefined ||
    fields.thought !== undefined ||
    fields.output !== undefined;

  const createdAtMs = hasTokens ? parseTranscriptTimestampMs(raw) : undefined;
  const tokens: ParsedTokenRecord | null = hasTokens
    ? {
        uncachedInputTokens: fields.input ?? 0,
        cacheReadTokens: fields.cacheRead ?? 0,
        cacheWriteTokens: fields.cacheWrite ?? 0,
        thoughtTokens: fields.thought ?? 0,
        outputTokens: fields.output ?? 0,
        isCheckpoint: recordType === 'CHECKPOINT',
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      }
    : null;

  let explicitUserInput: ParsedTranscriptLine['explicitUserInput'];
  if (recordType === 'USER_INPUT') {
    const source = typeof raw.source === 'string' ? raw.source.trim().toUpperCase() : '';
    if (source === '' || source === 'USER_EXPLICIT') {
      const content = typeof raw.content === 'string' ? extractUserInputCommandText(raw.content) : '';
      explicitUserInput = {
        isCompactCommand: /^\/compact(?:\s|$)/i.test(content),
      };
    }
  }

  let checkpoint: ParsedTranscriptLine['checkpoint'];
  if (recordType === 'CHECKPOINT') {
    const status = typeof raw.status === 'string' ? raw.status.trim().toUpperCase() : '';
    if (!SKIPPED_CHECKPOINT_STATUSES.has(status)) {
      const content = typeof raw.content === 'string' ? raw.content : '';
      const summaryText = content ? extractCheckpointSummaryText(content) : '';
      const stepIndex = asNonNegativeFiniteNumber(raw.step_index ?? raw.stepIndex);
      const createdAt =
        typeof raw.created_at === 'string'
          ? raw.created_at
          : typeof raw.createdAt === 'string'
            ? raw.createdAt
            : undefined;
      const tokensBefore =
        fields.input !== undefined || fields.cacheRead !== undefined
          ? (fields.input ?? 0) + (fields.cacheRead ?? 0)
          : undefined;
      const summaryTokens = fields.output;
      checkpoint = {
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        summaryText,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(summaryTokens !== undefined ? { summaryTokens } : {}),
      };
    }
  }

  let backgroundTaskStarted: ParsedTranscriptLine['backgroundTaskStarted'];
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toUpperCase() : '';
  const rawSource = typeof raw.source === 'string' ? raw.source.trim().toUpperCase() : '';
  if (rawStatus === 'RUNNING' && typeof raw.content === 'string') {
    const logIdx = raw.content.search(/(?:^|\r?\n)\s*Log\s+output\s*:/i);
    const header = logIdx >= 0 ? raw.content.slice(0, logIdx) : raw.content;
    const idMatch = TRANSCRIPT_BG_RUNNING_ID_RE.exec(header);
    if (idMatch?.[1]) {
      const taskId = idMatch[1].replace(/[.,;)]+$/, '');
      const descMatch = TRANSCRIPT_BG_TASK_DESC_RE.exec(header);
      const description = descMatch?.[1]?.trim();
      const scheduleKind = inferScheduleKindFromDescription(description);
      const logMatch = TRANSCRIPT_BG_TASK_LOG_RE.exec(header);
      const logPath = logMatch?.[1]?.trim();
      const stepIndex = asNonNegativeFiniteNumber(raw.step_index ?? raw.stepIndex);
      const startedAt = parseTranscriptTimestampMs(raw);
      backgroundTaskStarted = {
        taskId,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        ...(description ? { description } : {}),
        ...(logPath ? { logPath } : {}),
        ...(scheduleKind ? { scheduleKind } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
      };
    }
  }

  let backgroundTaskTerminals: Array<{
    readonly taskId: string;
    readonly status: 'completed' | 'failed' | 'cancelled';
    readonly exactIdOnly?: boolean;
    readonly endedAt?: number;
  }> | undefined;
  let backgroundTaskMessageSenders: Array<{
    readonly taskId: string;
    readonly isSubagentReply?: boolean;
    readonly endedAt?: number;
  }> | undefined;
  let backgroundTasksNoneRunning: ParsedTranscriptLine['backgroundTasksNoneRunning'];
  let backgroundTasksResetAll: ParsedTranscriptLine['backgroundTasksResetAll'];
  let backgroundTasksListed: ParsedTranscriptLine['backgroundTasksListed'];
  let plannerSubagentToolCalls:
    | Array<{
        readonly stepIndex?: number;
        readonly role?: string;
        readonly typeName?: string;
        readonly model?: string;
        readonly prompt?: string;
      }>
    | undefined;
  let plannerDaemonToolCalls:
    | Array<{
        readonly stepIndex?: number;
        readonly toolName: 'run_command' | 'schedule';
        readonly hints: readonly string[];
      }>
    | undefined;
  let plannerCommandSummaries:
    | Array<{
        readonly command: string;
        readonly summary: string;
      }>
    | undefined;
  if ((recordType === 'SYSTEM_MESSAGE' || rawSource === 'SYSTEM') && typeof raw.content === 'string') {
    TRANSCRIPT_BG_TERMINAL_RE.lastIndex = 0;
    const endedAt = parseTranscriptTimestampMs(raw);
    let termMatch: RegExpExecArray | null;
    while ((termMatch = TRANSCRIPT_BG_TERMINAL_RE.exec(raw.content)) !== null) {
      if (isLineNonTerminalRunningNotice(raw.content, termMatch.index, termMatch[0].length)) {
        continue;
      }
      const taskId = termMatch[1]?.replace(/[.,;)]+$/, '');
      const verb = termMatch[2];
      if (!taskId || !verb) continue;
      if (!backgroundTaskTerminals) {
        backgroundTaskTerminals = [];
      }
      backgroundTaskTerminals.push({
        taskId,
        status: mapTranscriptTerminalVerb(verb),
        ...(endedAt !== undefined ? { endedAt } : {}),
      });
    }
    TRANSCRIPT_SUBAGENT_TERMINAL_RE.lastIndex = 0;
    while ((termMatch = TRANSCRIPT_SUBAGENT_TERMINAL_RE.exec(raw.content)) !== null) {
      if (isLineNonTerminalRunningNotice(raw.content, termMatch.index, termMatch[0].length)) {
        continue;
      }
      const taskId = termMatch[1]?.replace(/[.,;)]+$/, '');
      const verb = termMatch[2];
      if (!taskId || !verb) continue;
      if (!backgroundTaskTerminals) {
        backgroundTaskTerminals = [];
      }
      backgroundTaskTerminals.push({
        taskId,
        status: mapTranscriptTerminalVerb(verb),
        ...(endedAt !== undefined ? { endedAt } : {}),
      });
    }
    TRANSCRIPT_SYSTEM_MESSAGE_BLOCK_RE.lastIndex = 0;
    let msgMatch: RegExpExecArray | null;
    while ((msgMatch = TRANSCRIPT_SYSTEM_MESSAGE_BLOCK_RE.exec(raw.content)) !== null) {
      const senderId = msgMatch[1]?.replace(/[.,;)]+$/, '');
      const body = msgMatch[2] ?? '';
      if (!senderId || senderId.toLowerCase() === 'system') continue;
      const schedTerm = TRANSCRIPT_BG_SCHEDULE_TERMINAL_RE.exec(body);
      if (schedTerm?.[1]) {
        if (!backgroundTaskTerminals) {
          backgroundTaskTerminals = [];
        }
        backgroundTaskTerminals.push({
          taskId: senderId,
          status: mapTranscriptTerminalVerb(schedTerm[1]),
          ...(endedAt !== undefined ? { endedAt } : {}),
        });
      } else {
        if (!TRANSCRIPT_BG_STILL_RUNNING_RE.test(body)) {
          const subTerm =
            /^\s*(?:subagent\b[^\r\n]{0,80}|status\s*:\s*)\b(finished|completed|failed|killed|cancelled|canceled|stopped|terminated|aborted|errored)\b/i.exec(
              body,
            );
          if (subTerm?.[1]) {
            if (!backgroundTaskTerminals) {
              backgroundTaskTerminals = [];
            }
            backgroundTaskTerminals.push({
              taskId: senderId,
              status: mapTranscriptTerminalVerb(subTerm[1]),
              ...(!senderId.includes('/') ? { exactIdOnly: true } : {}),
              ...(endedAt !== undefined ? { endedAt } : {}),
            });
          }
        }
        if (!backgroundTaskMessageSenders) {
          backgroundTaskMessageSenders = [];
        }
        backgroundTaskMessageSenders.push({
          taskId: senderId,
          ...(!senderId.includes('/') ? { isSubagentReply: true } : {}),
          ...(endedAt !== undefined ? { endedAt } : {}),
        });
      }
    }
    if (TRANSCRIPT_BG_SERVER_RESET_RE.test(raw.content)) {
      backgroundTasksResetAll = endedAt !== undefined ? { endedAt } : {};
    }
  }

  if (recordType === 'GENERIC' && rawStatus === 'DONE' && typeof raw.content === 'string') {
    const body = stripLeadingTranscriptTimestamps(raw.content);
    if (body.length > 0 && !/^Command\s+exited\s+with\s+code\b/i.test(body)) {
      const endedAt = parseTranscriptTimestampMs(raw);
      const convMatch = TRANSCRIPT_SUBAGENT_CREATED_RE.test(body)
        ? TRANSCRIPT_SUBAGENT_CONV_ID_RE.exec(body)
        : null;
      if (convMatch?.[1]) {
        const stepIndex = asNonNegativeFiniteNumber(raw.step_index ?? raw.stepIndex);
        backgroundTaskStarted = {
          taskId: convMatch[1].replace(/[.,;)]+$/, ''),
          ...(stepIndex !== undefined ? { stepIndex } : {}),
          agentKind: 'subagent',
          exactIdOnly: true,
          ...(endedAt !== undefined ? { startedAt: endedAt } : {}),
        };
      } else {
        const termMatch = TRANSCRIPT_GENERIC_TASK_TERMINAL_RE.exec(body);
        if (termMatch?.[1] && termMatch[2]) {
          if (!backgroundTaskTerminals) {
            backgroundTaskTerminals = [];
          }
          backgroundTaskTerminals.push({
            taskId: termMatch[1].replace(/[.,;)]+$/, ''),
            status: mapTranscriptTerminalVerb(termMatch[2]),
            ...(endedAt !== undefined ? { endedAt } : {}),
          });
        } else if (TRANSCRIPT_GENERIC_NO_BG_TASKS_RE.test(body)) {
          backgroundTasksNoneRunning = endedAt !== undefined ? { endedAt } : {};
        } else {
          const listedTasks = parseManageTaskListJson(body);
          if (listedTasks !== null) {
            backgroundTasksListed = {
              tasks: listedTasks,
              ...(endedAt !== undefined ? { endedAt } : {}),
            };
          } else {
            const bodyLines = body
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            if (
              bodyLines.length > 0 &&
              bodyLines.every((line) => TRANSCRIPT_GENERIC_TASK_STATUS_LINE_RE.test(line))
            ) {
              for (const line of bodyLines) {
                const statusMatch = TRANSCRIPT_GENERIC_TASK_STATUS_LINE_RE.exec(line);
                const taskId = statusMatch?.[1]?.replace(/[.,;)]+$/, '');
                const statusToken = statusMatch?.[2]?.toUpperCase();
                if (!taskId || !statusToken) continue;
                if (!TRANSCRIPT_TERMINAL_STATUS_TOKENS.has(statusToken)) continue;
                if (!backgroundTaskTerminals) {
                  backgroundTaskTerminals = [];
                }
                backgroundTaskTerminals.push({
                  taskId,
                  status: mapTranscriptTerminalVerb(statusToken),
                  ...(endedAt !== undefined ? { endedAt } : {}),
                });
              }
            }
          }
        }
      }
    }
  }

  const isToolStep = recordType === 'GENERIC';
  const isAssistantResponseStep =
    recordType === 'PLANNER_RESPONSE' &&
    typeof raw.content === 'string' &&
    raw.content.trim().length > 0;

  let stepActivity: ParsedTranscriptLine['stepActivity'];
  if (recordType.length > 0) {
    let kind: TranscriptStepKind = 'other';
    if (recordType === 'USER_INPUT') {
      kind = 'user_input';
    } else if (recordType === 'CHECKPOINT') {
      kind = 'checkpoint';
    } else if (recordType === 'SYSTEM_MESSAGE' || recordType === 'ERROR_MESSAGE') {
      kind = 'system_message';
    } else if (recordType === 'GENERIC') {
      kind = rawStatus === 'RUNNING' ? 'tool_running' : 'tool_done';
    } else if (recordType === 'PLANNER_RESPONSE') {
      const rawToolCalls = Array.isArray(raw.tool_calls)
        ? raw.tool_calls
        : Array.isArray(raw.toolCalls)
          ? raw.toolCalls
          : [];
      const plannerStepIdx = asNonNegativeFiniteNumber(raw.step_index ?? raw.stepIndex);
      for (const tc of rawToolCalls) {
        if (!isPlainObject(tc)) continue;
        const toolNameRaw =
          typeof tc['name'] === 'string'
            ? tc['name'].trim().toLowerCase().replace(/^default_api:/, '')
            : '';
        const argsRec = isPlainObject(tc['args']) ? tc['args'] : null;
        if (!argsRec) continue;
        if (toolNameRaw === 'invoke_subagent' || toolNameRaw === 'subagent') {
          const role =
            stripQuotedArgString(argsRec['Role']) ??
            stripQuotedArgString(argsRec['role']) ??
            stripQuotedArgString(argsRec['Name']) ??
            stripQuotedArgString(argsRec['name']);
          const typeName =
            stripQuotedArgString(argsRec['TypeName']) ??
            stripQuotedArgString(argsRec['typeName']) ??
            stripQuotedArgString(argsRec['type_name']);
          const model =
            stripQuotedArgString(argsRec['Model']) ??
            stripQuotedArgString(argsRec['model']);
          const prompt =
            stripQuotedArgString(argsRec['Prompt']) ??
            stripQuotedArgString(argsRec['prompt']) ??
            stripQuotedArgString(argsRec['Task']) ??
            stripQuotedArgString(argsRec['task']);
          if (!plannerSubagentToolCalls) {
            plannerSubagentToolCalls = [];
          }
          plannerSubagentToolCalls.push({
            ...(plannerStepIdx !== undefined ? { stepIndex: plannerStepIdx } : {}),
            ...(role !== undefined ? { role } : {}),
            ...(typeName !== undefined ? { typeName } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
          });
          continue;
        }
        if (toolNameRaw !== 'run_command' && toolNameRaw !== 'schedule') continue;
        if (toolNameRaw === 'run_command') {
          const cmdHint =
            stripQuotedArgString(argsRec['CommandLine']) ??
            stripQuotedArgString(argsRec['command']);
          const summaryHint =
            stripQuotedArgString(argsRec['toolSummary']) ??
            stripQuotedArgString(argsRec['ToolSummary']);
          if (cmdHint && summaryHint) {
            if (!plannerCommandSummaries) {
              plannerCommandSummaries = [];
            }
            plannerCommandSummaries.push({
              command: cmdHint,
              summary: summaryHint,
            });
          }
        }
        if (!parseDaemonFlag(argsRec['IsDaemon'] ?? argsRec['isDaemon'] ?? argsRec['is_daemon'])) {
          continue;
        }
        const hints = [
          stripQuotedArgString(argsRec['CommandLine']),
          stripQuotedArgString(argsRec['command']),
          stripQuotedArgString(argsRec['toolSummary']),
          stripQuotedArgString(argsRec['CronExpression']),
          stripQuotedArgString(argsRec['Prompt']),
          stripQuotedArgString(argsRec['Description']),
        ].filter((v): v is string => v !== undefined);
        if (!plannerDaemonToolCalls) {
          plannerDaemonToolCalls = [];
        }
        plannerDaemonToolCalls.push({
          ...(plannerStepIdx !== undefined ? { stepIndex: plannerStepIdx } : {}),
          toolName: toolNameRaw,
          hints,
        });
      }
      const hasText = typeof raw.content === 'string' && raw.content.trim().length > 0;
      kind =
        rawToolCalls.length > 0
          ? 'planner_tool_call'
          : hasText
            ? 'planner_final'
            : 'planner_empty';
    }
    stepActivity = { kind };
  }

  if (
    !tokens &&
    !explicitUserInput &&
    !checkpoint &&
    !backgroundTaskStarted &&
    !plannerSubagentToolCalls &&
    !plannerDaemonToolCalls &&
    !plannerCommandSummaries &&
    !backgroundTasksListed &&
    (!backgroundTaskTerminals || backgroundTaskTerminals.length === 0) &&
    (!backgroundTaskMessageSenders || backgroundTaskMessageSenders.length === 0) &&
    !backgroundTasksNoneRunning &&
    !backgroundTasksResetAll &&
    !isToolStep &&
    !isAssistantResponseStep &&
    !stepActivity
  ) {
    return null;
  }

  return {
    tokens,
    ...(explicitUserInput ? { explicitUserInput } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    ...(backgroundTaskStarted ? { backgroundTaskStarted } : {}),
    ...(plannerSubagentToolCalls ? { plannerSubagentToolCalls } : {}),
    ...(plannerDaemonToolCalls ? { plannerDaemonToolCalls } : {}),
    ...(plannerCommandSummaries ? { plannerCommandSummaries } : {}),
    ...(backgroundTasksListed ? { backgroundTasksListed } : {}),
    ...(backgroundTaskTerminals && backgroundTaskTerminals.length > 0
      ? { backgroundTaskTerminals }
      : {}),
    ...(backgroundTaskMessageSenders && backgroundTaskMessageSenders.length > 0
      ? { backgroundTaskMessageSenders }
      : {}),
    ...(backgroundTasksNoneRunning ? { backgroundTasksNoneRunning } : {}),
    ...(backgroundTasksResetAll ? { backgroundTasksResetAll } : {}),
    ...(isToolStep ? { isToolStep } : {}),
    ...(isAssistantResponseStep ? { isAssistantResponseStep } : {}),
    ...(stepActivity ? { stepActivity } : {}),
  };
}

// ---------------------------------------------------------------------------
// SessionMetricsTracker
// ---------------------------------------------------------------------------

interface StreamSample {
  readonly ts: number;
  readonly tokens: number;
}

interface PendingTpsCalibration {
  readonly durationMs: number;
  readonly baselineOutputTokens: number;
  readonly endedAt: number;
}

export class SessionMetricsTracker {
  private readonly _now: () => number;
  private readonly _pathOpts: TranscriptPathOptions;
  private readonly _maxSyncBytes: number;
  private readonly _readBatchBytes: number;
  private readonly _maxLineBytes: number;

  private _sessionId: string | null = null;
  private _transcriptPath: string | null = null;

  // Incremental file tail state
  private _sessionSeq = 0;
  private _byteOffset = 0;
  private _lastMtimeMs: number | null = null;
  private _pendingBytes: Buffer = Buffer.alloc(0);
  private _skippingOversizedLine = false;
  private _discardPartialFirstLine = false;
  private _atStartOfFile = true;
  private _syncChain: Promise<SessionMetricsSnapshot> = Promise.resolve(this.createEmptySnapshot());

  // Cumulative transcript stats
  private _totalUncachedInputTokens = 0;
  private _totalCacheReadTokens = 0;
  private _totalCacheWriteTokens = 0;
  private _totalThoughtTokens = 0;
  private _totalOutputTokens = 0;
  private _responseCount = 0;

  // Incremental compaction checkpoint tracking
  private _explicitUserInputCount = 0;
  private _lastExplicitUserInputWasCompact = false;
  private _turnToolCallsSinceUserInput = 0;
  private _turnAssistantResponsesSinceUserInput = 0;
  private _checkpointSeq = 0;
  private readonly _checkpointStepIndices = new Set<number>();
  private _latestCheckpoint: TranscriptCompactionCheckpoint | null = null;

  // Incremental background task & step activity tracking from transcript.jsonl
  private _bgTaskSeq = 0;
  private readonly _transcriptBgTasks = new Map<string, TranscriptBackgroundTaskRecord>();
  private readonly _commandSummaries = new Map<string, string>();
  private _pendingPlannerDaemons: Array<{
    readonly stepIndex?: number;
    readonly toolName: 'run_command' | 'schedule';
    readonly hints: readonly string[];
  }> = [];
  private _pendingPlannerSubagents: Array<{
    readonly stepIndex?: number;
    readonly role?: string;
    readonly typeName?: string;
    readonly model?: string;
    readonly prompt?: string;
  }> = [];
  private _bgBaselineMaxStepIndex: number | null = null;
  private _hasTranscriptData = false;
  private _activityStepSeq = 0;
  private _latestTurnActivity: TranscriptTurnActivity | null = null;

  // Streaming sliding window & post-turn calibration
  private _streaming = false;
  private _implicitStream = false;
  private _turnStartTime: number | null = null;
  private _segmentStartTime: number | null = null;
  private _toolWaitPausedAt: number | null = null;
  private _accumulatedToolWaitMs = 0;
  private _turnStartOutputTokens = 0;
  private _turnEstimatedTokens = 0;
  private _samples: StreamSample[] = [];
  private _pendingCalibration: PendingTpsCalibration | null = null;
  private _currentTps: number | null = null;
  private _isStreamingTps = false;

  // Per-turn transcript summaries & per-step latency telemetry
  private _truncatedHead = false;
  private _transcriptTurnSummaries: Array<{
    turnInputTokens: number;
    turnCacheReadTokens: number;
    turnOutputTokens: number;
    stepInputTokens: number;
    stepCacheReadTokens: number;
    stepOutputTokens: number;
    lastStepTimestampMs?: number;
    recordCount: number;
  }> = [];
  private _turnStartUncachedInputTokens = 0;
  private _turnStartCacheReadTokens = 0;
  private _turnDispatchedAt: number | null = null;
  private _stepStartTime: number | null = null;
  private _stepFirstOutputTime: number | null = null;
  private _stepEstimatedTokens = 0;
  private _toolPaused = false;
  private _hadToolPauseInTurn = false;
  private _liveTurnTranscriptIndex: number | null = null;
  private _liveFallbackStep: {
    stepInputTokens: number;
    stepCacheReadTokens: number;
    stepOutputTokens: number;
    timestampMs?: number;
    recordCount: number;
  } | null = null;
  private _transcriptTurnSteps: TranscriptStepTokenRecord[][] = [];
  private _liveFallbackSteps: TranscriptStepTokenRecord[] = [];
  private _completedStepCount = 0;
  private _lastCompletedTurnSummary: LiveStreamTurnSummary | null = null;

  constructor(options: SessionMetricsTrackerOptions = {}) {
    this._now = options.now ?? (() => Date.now());
    this._maxSyncBytes = normalizePositiveIntOption(options.maxSyncBytes, DEFAULT_MAX_SYNC_BYTES);
    this._readBatchBytes = normalizePositiveIntOption(options.readBatchBytes, DEFAULT_READ_BATCH_BYTES);
    this._maxLineBytes = normalizePositiveIntOption(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
    this._pathOpts = {
      ...(options.transcriptPath !== undefined ? { transcriptPath: options.transcriptPath } : {}),
      ...(options.baseBrainDir !== undefined ? { baseBrainDir: options.baseBrainDir } : {}),
      ...(options.appDataDir !== undefined ? { appDataDir: options.appDataDir } : {}),
      ...(options.geminiDir !== undefined ? { geminiDir: options.geminiDir } : {}),
    };

    if (options.sessionId !== undefined) {
      this.setSession(options.sessionId);
    } else if (options.transcriptPath) {
      this._transcriptPath = path.resolve(options.transcriptPath);
    }
  }

  private createEmptySnapshot(): SessionMetricsSnapshot {
    return {
      totalInputTokens: 0,
      totalUncachedInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      cacheHitPercent: null,
      responseCount: 0,
      currentTps: null,
      isStreamingTps: false,
    };
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  get transcriptPath(): string | null {
    return this._transcriptPath;
  }

  /**
   * Bind the tracker to a new session (or `null` to detach) and reset all
   * incremental read offsets, remainder buffers, cumulative counters, and TPS state.
   */
  setSession(sessionId: string | null): void {
    const normalized = sessionId?.trim() || null;
    this._sessionId = normalized;
    this.resetCountersAndWindow();

    if (normalized === null) {
      this._transcriptPath = null;
    } else {
      this._transcriptPath = getTranscriptPath(normalized, this._pathOpts);
    }
  }

  /**
   * Reset all cumulative metrics, incremental byte offset/remainder, and TPS window
   * while preserving the currently bound session path.
   */
  reset(): void {
    this.resetCountersAndWindow();
  }

  private resetCountersAndWindow(): void {
    this._sessionSeq += 1;
    this._byteOffset = 0;
    this._lastMtimeMs = null;
    this._pendingBytes = Buffer.alloc(0);
    this._skippingOversizedLine = false;
    this._discardPartialFirstLine = false;
    this._atStartOfFile = true;

    this._totalUncachedInputTokens = 0;
    this._totalCacheReadTokens = 0;
    this._totalCacheWriteTokens = 0;
    this._totalThoughtTokens = 0;
    this._totalOutputTokens = 0;
    this._responseCount = 0;

    this._explicitUserInputCount = 0;
    this._lastExplicitUserInputWasCompact = false;
    this._turnToolCallsSinceUserInput = 0;
    this._turnAssistantResponsesSinceUserInput = 0;
    this._checkpointSeq = 0;
    this._checkpointStepIndices.clear();
    this._latestCheckpoint = null;

    this._bgTaskSeq = 0;
    this._transcriptBgTasks.clear();
    this._commandSummaries.clear();
    this._pendingPlannerDaemons = [];
    this._pendingPlannerSubagents = [];
    this._bgBaselineMaxStepIndex = null;
    this._hasTranscriptData = false;
    this._activityStepSeq = 0;
    this._latestTurnActivity = null;

    this._streaming = false;
    this._implicitStream = false;
    this._turnStartTime = null;
    this._segmentStartTime = null;
    this._toolWaitPausedAt = null;
    this._accumulatedToolWaitMs = 0;
    this._turnStartOutputTokens = 0;
    this._turnEstimatedTokens = 0;
    this._samples = [];
    this._pendingCalibration = null;
    this._currentTps = null;
    this._isStreamingTps = false;

    this._truncatedHead = false;
    this._transcriptTurnSummaries = [];
    this._turnStartUncachedInputTokens = 0;
    this._turnStartCacheReadTokens = 0;
    this._turnDispatchedAt = null;
    this._stepStartTime = null;
    this._stepFirstOutputTime = null;
    this._stepEstimatedTokens = 0;
    this._toolPaused = false;
    this._hadToolPauseInTurn = false;
    this._liveTurnTranscriptIndex = null;
    this._liveFallbackStep = null;
    this._transcriptTurnSteps = [];
    this._liveFallbackSteps = [];
    this._completedStepCount = 0;
    this._lastCompletedTurnSummary = null;
  }

  get isStreaming(): boolean {
    return this._streaming;
  }

  get isToolPaused(): boolean {
    return this._toolPaused;
  }

  get hasTranscriptData(): boolean {
    return this._hasTranscriptData;
  }

  isTranscriptHeadTruncated(): boolean {
    return this._truncatedHead;
  }

  getTurnTokenSummaries(): readonly TranscriptTurnTokenSummary[] {
    return this._transcriptTurnSummaries;
  }

  getLastCompletedTurnSummary(): LiveStreamTurnSummary | null {
    return this._lastCompletedTurnSummary;
  }

  /**
   * Returns the latest transcript-backed step/turn token summary for the most recent
   * (or currently active) live turn, supporting post-turn calibration once delayed
   * `PLANNER_RESPONSE` lines flush to `transcript.jsonl`.
   */
  getLastLiveTurnTokenSummary(summaryIndex?: number): TranscriptTurnTokenSummary | null {
    if (
      summaryIndex !== undefined &&
      summaryIndex >= 0 &&
      summaryIndex < this._transcriptTurnSummaries.length
    ) {
      return this._transcriptTurnSummaries[summaryIndex] ?? null;
    }
    if (
      this._liveTurnTranscriptIndex !== null &&
      this._transcriptTurnSummaries.length > this._liveTurnTranscriptIndex
    ) {
      return this._transcriptTurnSummaries[this._transcriptTurnSummaries.length - 1] ?? null;
    }
    if (this._liveFallbackStep && this._liveFallbackStep.recordCount > 0) {
      return {
        turnInputTokens: Math.max(0, this._totalUncachedInputTokens - this._turnStartUncachedInputTokens),
        turnCacheReadTokens: Math.max(0, this._totalCacheReadTokens - this._turnStartCacheReadTokens),
        turnOutputTokens: Math.max(0, this._totalOutputTokens - this._turnStartOutputTokens),
        stepInputTokens: this._liveFallbackStep.stepInputTokens,
        stepCacheReadTokens: this._liveFallbackStep.stepCacheReadTokens,
        stepOutputTokens: this._liveFallbackStep.stepOutputTokens,
        ...(this._liveFallbackStep.timestampMs !== undefined
          ? { lastStepTimestampMs: this._liveFallbackStep.timestampMs }
          : {}),
        recordCount: this._liveFallbackStep.recordCount,
      };
    }
    return null;
  }

  /**
   * Returns the ordered per-request `PLANNER_RESPONSE` token records for the active
   * (or specified) turn, enabling step-by-step intermediate usage attribution.
   */
  getLiveTurnStepTokenRecords(summaryIndex?: number): readonly TranscriptStepTokenRecord[] {
    if (
      summaryIndex !== undefined &&
      summaryIndex >= 0 &&
      summaryIndex < this._transcriptTurnSteps.length
    ) {
      return this._transcriptTurnSteps[summaryIndex] ?? [];
    }
    if (
      this._liveTurnTranscriptIndex !== null &&
      this._transcriptTurnSteps.length > this._liveTurnTranscriptIndex
    ) {
      return this._transcriptTurnSteps[this._transcriptTurnSteps.length - 1] ?? [];
    }
    return this._liveFallbackSteps;
  }

  getLatestCheckpoint(): TranscriptCompactionCheckpoint | null {
    return this._latestCheckpoint;
  }

  /** Total distinct compaction checkpoints observed in the active session transcript. */
  getCompactionCount(): number {
    return this._checkpointStepIndices.size;
  }

  getLatestTurnActivity(): TranscriptTurnActivity | null {
    return this._latestTurnActivity;
  }

  /**
   * Pin the current highest transcript background task step index as historical baseline
   * (used after `/resume` replay so orphaned `RUNNING` entries from earlier runs are ignored).
   */
  markTranscriptBackgroundBaseline(): void {
    let maxStep = this._bgTaskSeq;
    for (const rec of this._transcriptBgTasks.values()) {
      if (rec.stepIndex > maxStep) {
        maxStep = rec.stepIndex;
      }
    }
    this._bgBaselineMaxStepIndex = maxStep;
  }

  /**
   * Return transcript-detected background tasks after any resumed baseline, plus terminal updates.
   */
  getTranscriptBackgroundTasks(): readonly TranscriptBackgroundTaskRecord[] {
    const baseline = this._bgBaselineMaxStepIndex ?? -1;
    const out: TranscriptBackgroundTaskRecord[] = [];
    for (const rec of this._transcriptBgTasks.values()) {
      if (rec.status !== 'running' || rec.stepIndex > baseline) {
        out.push(rec);
      }
    }
    return out;
  }

  getCommandSummaries(): ReadonlyMap<string, string> {
    return this._commandSummaries;
  }

  getCommandSummary(command: string | undefined): string | undefined {
    if (!command) return undefined;
    const key = normalizeCommandLookupKey(command);
    return key ? this._commandSummaries.get(key) : undefined;
  }

  getSnapshot(): SessionMetricsSnapshot {
    const totalInputTokens = this._totalUncachedInputTokens + this._totalCacheReadTokens;
    const cacheHitPercent =
      totalInputTokens > 0 ? (this._totalCacheReadTokens / totalInputTokens) * 100 : null;

    return {
      totalInputTokens,
      totalUncachedInputTokens: this._totalUncachedInputTokens,
      totalCacheReadTokens: this._totalCacheReadTokens,
      ...(this._totalCacheWriteTokens > 0 ? { totalCacheWriteTokens: this._totalCacheWriteTokens } : {}),
      ...(this._totalThoughtTokens > 0 ? { totalThoughtTokens: this._totalThoughtTokens } : {}),
      totalOutputTokens: this._totalOutputTokens,
      cacheHitPercent,
      responseCount: this._responseCount,
      currentTps: this._currentTps,
      isStreamingTps: this._isStreamingTps,
    };
  }

  /**
   * Mark the beginning of a streaming assistant turn.
   */
  beginStreamTurn(): void {
    const now = this._now();
    this._streaming = true;
    this._implicitStream = false;
    this._turnStartTime = now;
    this._segmentStartTime = now;
    this._toolWaitPausedAt = null;
    this._accumulatedToolWaitMs = 0;
    this._turnStartUncachedInputTokens = this._totalUncachedInputTokens;
    this._turnStartCacheReadTokens = this._totalCacheReadTokens;
    this._turnStartOutputTokens = this._totalOutputTokens;
    this._turnEstimatedTokens = 0;
    this._samples = [];
    this._pendingCalibration = null;
    this._isStreamingTps = false;

    this._turnDispatchedAt = now;
    this._stepStartTime = now;
    this._stepFirstOutputTime = null;
    this._stepEstimatedTokens = 0;
    this._toolPaused = false;
    this._hadToolPauseInTurn = false;
    this._liveTurnTranscriptIndex = this._transcriptTurnSummaries.length;
    this._liveFallbackStep = null;
    this._liveFallbackSteps = [];
    this._completedStepCount = 0;
    this._lastCompletedTurnSummary = null;
  }

  /**
   * Align request/step dispatch start right before `client.prompt()` is sent
   * so pre-dispatch attachment preparation does not inflate TTFT or turn elapsed time.
   */
  markRequestDispatched(): void {
    if (!this._streaming) return;
    const now = this._now();
    this._turnDispatchedAt = now;
    if (!this._toolPaused && this._stepFirstOutputTime === null) {
      this._turnStartTime = now;
      this._segmentStartTime = now;
      this._stepStartTime = now;
      this._samples = [];
    }
  }

  /**
   * Pause active generation timing while tool calls are executing so tool wait
   * latency neither drags down turn TPS nor distorts the sliding window.
   */
  pauseForTools(options?: { readonly captureStep?: boolean }): CapturedStepTiming | null {
    if (!this._streaming) return null;
    const now = this._now();
    let captured: CapturedStepTiming | null = null;
    if (!this._toolPaused && options?.captureStep !== false && this._stepStartTime !== null) {
      const durationMs = Math.max(0, now - this._stepStartTime);
      const ttftMs =
        this._stepFirstOutputTime !== null
          ? Math.max(0, this._stepFirstOutputTime - this._stepStartTime)
          : undefined;
      captured = {
        stepOrdinal: this._completedStepCount,
        endedAt: now,
        durationMs,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
      };
      this._completedStepCount += 1;
    }
    if (this._toolWaitPausedAt === null) {
      this._toolWaitPausedAt = now;
    }
    this._toolPaused = true;
    this._hadToolPauseInTurn = true;
    this._samples = [];
    return captured;
  }

  /**
   * Mark that tools have finished and the next LLM step request is now in flight,
   * resetting per-step TTFT/duration clocks without ending legacy `_toolWaitPausedAt`
   * tool-wait exclusion for `currentTps`.
   */
  markNextStepReady(): void {
    if (!this._streaming) return;
    const now = this._now();
    this._toolPaused = false;
    this._hadToolPauseInTurn = true;
    this._stepStartTime = now;
    this._stepFirstOutputTime = null;
    this._stepEstimatedTokens = 0;
  }

  /**
   * Resume active generation timing once all in-flight tools finish (or new
   * model output arrives).
   */
  resumeAfterTools(): void {
    if (!this._streaming || this._toolWaitPausedAt === null) return;
    const now = this._now();
    this._accumulatedToolWaitMs += Math.max(0, now - this._toolWaitPausedAt);
    this._toolWaitPausedAt = null;
    this._segmentStartTime = now;
    this._samples = [];
    if (this._toolPaused) {
      this._toolPaused = false;
      this._stepStartTime = now;
      this._stepFirstOutputTime = null;
      this._stepEstimatedTokens = 0;
    }
  }

  /**
   * Feed an incoming streamed text/thought delta into the 3-second sliding window
   * token estimator and update live TPS.
   */
  recordStreamText(deltaText: string): SessionMetricsSnapshot {
    if (!deltaText) return this.getSnapshot();

    const now = this._now();
    if (!this._streaming) {
      this._streaming = true;
      this._implicitStream = true;
      this._turnStartTime = now;
      this._segmentStartTime = now;
      this._toolWaitPausedAt = null;
      this._accumulatedToolWaitMs = 0;
      this._turnStartUncachedInputTokens = this._totalUncachedInputTokens;
      this._turnStartCacheReadTokens = this._totalCacheReadTokens;
      this._turnStartOutputTokens = this._totalOutputTokens;
      this._turnEstimatedTokens = 0;
      this._samples = [];
      this._pendingCalibration = null;
      this._turnDispatchedAt = now;
      this._stepStartTime = now;
      this._stepFirstOutputTime = null;
      this._stepEstimatedTokens = 0;
      this._toolPaused = false;
      this._hadToolPauseInTurn = false;
      this._liveTurnTranscriptIndex = this._transcriptTurnSummaries.length;
      this._liveFallbackStep = null;
      this._liveFallbackSteps = [];
      this._completedStepCount = 0;
      this._lastCompletedTurnSummary = null;
    } else if (this._toolWaitPausedAt !== null) {
      this.resumeAfterTools();
    }

    const estTokens = estimateTextTokens(deltaText);
    if (estTokens <= 0) return this.getSnapshot();

    if (this._stepFirstOutputTime === null) {
      this._stepFirstOutputTime = now;
    }
    this._stepEstimatedTokens += estTokens;
    this._turnEstimatedTokens += estTokens;
    this._samples.push({ ts: now, tokens: estTokens });

    // Prune samples older than the 3-second sliding window
    const cutoff = now - TPS_WINDOW_MS;
    let firstValidIdx = 0;
    while (firstValidIdx < this._samples.length && this._samples[firstValidIdx]!.ts < cutoff) {
      firstValidIdx += 1;
    }
    if (firstValidIdx > 0) {
      this._samples.splice(0, firstValidIdx);
    }

    const startTime = this._segmentStartTime ?? this._turnStartTime ?? now;
    const windowStart = Math.max(startTime, cutoff);
    const elapsedMs = now - windowStart;
    const minDurationMs = this._implicitStream
      ? MIN_IMPLICIT_STREAM_DURATION_MS
      : MIN_STREAM_DURATION_MS;

    if (elapsedMs >= minDurationMs) {
      let windowTokens = 0;
      for (const s of this._samples) {
        windowTokens += s.tokens;
      }
      if (windowTokens > 0) {
        const candidateTps = windowTokens / (elapsedMs / 1000);
        const isShortBurstSpike =
          elapsedMs < BURST_GUARD_WINDOW_MS && candidateTps > BURST_GUARD_MAX_TPS;
        if (
          !isShortBurstSpike &&
          Number.isFinite(candidateTps) &&
          candidateTps > 0 &&
          candidateTps <= MAX_REASONABLE_TPS
        ) {
          this._currentTps = candidateTps;
          this._isStreamingTps = true;
        }
      }
    }

    return this.getSnapshot();
  }

  /**
   * Mark the end of a streaming assistant turn. Marks TPS as idle (non-streaming)
   * and either applies authoritative single-turn `outputTokens` directly or arms
   * one-shot post-turn calibration from `transcript.jsonl`.
   */
  endStreamTurn(options?: EndStreamTurnOptions): SessionMetricsSnapshot {
    if (!this._streaming) {
      this._isStreamingTps = false;
      this._lastCompletedTurnSummary = null;
      return this.getSnapshot();
    }

    const now = this._now();
    const wasPausedAtEnd = this._toolPaused || this._toolWaitPausedAt !== null;
    if (this._toolWaitPausedAt !== null) {
      this._accumulatedToolWaitMs += Math.max(0, now - this._toolWaitPausedAt);
      this._toolWaitPausedAt = null;
    }

    const startTime = this._turnStartTime ?? now;
    const totalElapsedMs = Math.max(0, now - startTime);
    const activeGenMs = Math.max(0, totalElapsedMs - this._accumulatedToolWaitMs);
    const durationMs = activeGenMs >= MIN_STREAM_DURATION_MS ? activeGenMs : totalElapsedMs;

    const turnElapsedMs =
      this._turnDispatchedAt !== null ? Math.max(0, now - this._turnDispatchedAt) : undefined;
    const hasStepOutputTiming =
      !wasPausedAtEnd && this._stepStartTime !== null && this._stepFirstOutputTime !== null;
    const ttftMs = hasStepOutputTiming
      ? Math.max(0, this._stepFirstOutputTime! - this._stepStartTime!)
      : undefined;
    const lastStepDurationMs = hasStepOutputTiming
      ? Math.max(0, now - this._stepStartTime!)
      : undefined;

    this._streaming = false;
    this._implicitStream = false;
    this._isStreamingTps = false;

    const authOut = options?.authoritativeOutputTokens;
    const hasAuthoritativeOut =
      typeof authOut === 'number' && Number.isFinite(authOut) && authOut > 0;
    const authIn = options?.authoritativeInputTokens;
    const hasAuthoritativeIn =
      typeof authIn === 'number' && Number.isFinite(authIn) && authIn >= 0;
    const authCache = options?.authoritativeCacheReadTokens;
    const hasAuthoritativeCache =
      typeof authCache === 'number' && Number.isFinite(authCache) && authCache >= 0;
    const authCacheWrite = options?.authoritativeCacheWriteTokens;
    const hasAuthoritativeCacheWrite =
      typeof authCacheWrite === 'number' && Number.isFinite(authCacheWrite) && authCacheWrite > 0;
    const authThought = options?.authoritativeThoughtTokens;
    const hasAuthoritativeThought =
      typeof authThought === 'number' && Number.isFinite(authThought) && authThought > 0;
    if (hasAuthoritativeCacheWrite && !this._hasTranscriptData) {
      this._totalCacheWriteTokens += authCacheWrite;
    }
    if (hasAuthoritativeThought && !this._hasTranscriptData) {
      this._totalThoughtTokens += authThought;
    }
    const costUsd =
      typeof options?.costUsd === 'number' && Number.isFinite(options.costUsd) && options.costUsd >= 0
        ? options.costUsd
        : undefined;

    const transcriptSummary =
      this._liveTurnTranscriptIndex !== null &&
      this._transcriptTurnSummaries.length > this._liveTurnTranscriptIndex
        ? this._transcriptTurnSummaries[this._transcriptTurnSummaries.length - 1]
        : undefined;
    const transcriptSummaryIndex =
      this._liveTurnTranscriptIndex !== null &&
      this._transcriptTurnSummaries.length > this._liveTurnTranscriptIndex
        ? this._transcriptTurnSummaries.length - 1
        : undefined;

    let stepInputTokens = 0;
    let stepCacheReadTokens = 0;
    let stepOutputTokens = 0;
    let turnInputTokens = 0;
    let turnCacheReadTokens = 0;
    let turnOutputTokens = 0;
    let timestampMs = now;
    let transcriptRecordCount = 0;

    if (transcriptSummary && transcriptSummary.recordCount > 0) {
      stepInputTokens = transcriptSummary.stepInputTokens;
      stepCacheReadTokens = transcriptSummary.stepCacheReadTokens;
      stepOutputTokens = transcriptSummary.stepOutputTokens;
      turnInputTokens = transcriptSummary.turnInputTokens;
      turnCacheReadTokens = transcriptSummary.turnCacheReadTokens;
      turnOutputTokens = transcriptSummary.turnOutputTokens;
      timestampMs = transcriptSummary.lastStepTimestampMs ?? now;
      transcriptRecordCount = transcriptSummary.recordCount;
    } else if (this._liveFallbackStep && this._liveFallbackStep.recordCount > 0) {
      stepInputTokens = this._liveFallbackStep.stepInputTokens;
      stepCacheReadTokens = this._liveFallbackStep.stepCacheReadTokens;
      stepOutputTokens = this._liveFallbackStep.stepOutputTokens;
      turnInputTokens = Math.max(0, this._totalUncachedInputTokens - this._turnStartUncachedInputTokens);
      turnCacheReadTokens = Math.max(0, this._totalCacheReadTokens - this._turnStartCacheReadTokens);
      turnOutputTokens = Math.max(0, this._totalOutputTokens - this._turnStartOutputTokens);
      timestampMs = this._liveFallbackStep.timestampMs ?? now;
      transcriptRecordCount = this._liveFallbackStep.recordCount;
    } else {
      const fallbackOut = hasAuthoritativeOut ? authOut! : this._turnEstimatedTokens;
      const fallbackIn = hasAuthoritativeIn ? authIn! : 0;
      const fallbackCache = hasAuthoritativeCache ? authCache! : 0;
      turnInputTokens = fallbackIn;
      turnCacheReadTokens = fallbackCache;
      turnOutputTokens = fallbackOut;
      stepInputTokens = fallbackIn;
      stepCacheReadTokens = fallbackCache;
      stepOutputTokens = !this._hadToolPauseInTurn
        ? fallbackOut
        : this._stepEstimatedTokens > 0
          ? this._stepEstimatedTokens
          : fallbackOut;
    }

    const rawStepTps =
      lastStepDurationMs !== undefined && lastStepDurationMs > 100 && stepOutputTokens > 0
        ? stepOutputTokens / (lastStepDurationMs / 1000)
        : undefined;
    const stepTps =
      rawStepTps !== undefined && Number.isFinite(rawStepTps) && rawStepTps <= MAX_REASONABLE_TPS
        ? rawStepTps
        : undefined;

    this._lastCompletedTurnSummary = {
      timestampMs,
      ...(turnElapsedMs !== undefined ? { turnElapsedMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(lastStepDurationMs !== undefined ? { lastStepDurationMs } : {}),
      ...(stepTps !== undefined ? { stepTps } : {}),
      stepInputTokens,
      stepCacheReadTokens,
      stepOutputTokens,
      turnInputTokens,
      turnCacheReadTokens,
      turnOutputTokens,
      transcriptRecordCount,
      ...(transcriptSummaryIndex !== undefined ? { transcriptSummaryIndex } : {}),
      sessionOutputBaseline: this._turnStartOutputTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    };

    if (durationMs >= MIN_STREAM_DURATION_MS) {
      if (hasAuthoritativeOut) {
        const authTps = authOut / (durationMs / 1000);
        if (Number.isFinite(authTps) && authTps > 0 && authTps <= MAX_REASONABLE_TPS) {
          this._currentTps = authTps;
        }
        // Authoritative per-turn outputTokens already applied; do not arm transcript delta calibration
        this._pendingCalibration = null;
      } else {
        const deltaAlreadySynced = this._totalOutputTokens - this._turnStartOutputTokens;
        if (deltaAlreadySynced > 0) {
          const syncedTps = deltaAlreadySynced / (durationMs / 1000);
          if (Number.isFinite(syncedTps) && syncedTps > 0 && syncedTps <= MAX_REASONABLE_TPS) {
            this._currentTps = syncedTps;
          }
        } else if (this._currentTps === null && this._turnEstimatedTokens > 0) {
          const estTps = this._turnEstimatedTokens / (durationMs / 1000);
          if (Number.isFinite(estTps) && estTps > 0 && estTps <= MAX_REASONABLE_TPS) {
            this._currentTps = estTps;
          }
        }

        this._pendingCalibration = {
          durationMs,
          baselineOutputTokens: this._turnStartOutputTokens,
          endedAt: now,
        };
      }
    } else {
      this._pendingCalibration = null;
    }

    this._turnStartTime = null;
    this._segmentStartTime = null;
    this._turnDispatchedAt = null;
    this._stepStartTime = null;
    this._stepFirstOutputTime = null;
    this._stepEstimatedTokens = 0;
    this._toolPaused = false;
    this._hadToolPauseInTurn = false;
    this._accumulatedToolWaitMs = 0;
    this._samples = [];
    return this.getSnapshot();
  }

  /**
   * Incrementally read newly appended bytes from the bound `transcript.jsonl`
   * using byte offsets and `stat(size, mtimeMs)`. Serialized internally to prevent
   * concurrent reads from double-counting bytes and guaranteed never to reject.
   */
  syncFromTranscript(): Promise<SessionMetricsSnapshot> {
    const safe = this._syncChain
      .then(() => this.syncFromTranscriptInternal())
      .catch(() => this.getSnapshot());
    this._syncChain = safe;
    return safe;
  }

  private async syncFromTranscriptInternal(): Promise<SessionMetricsSnapshot> {
    const filePath = this._transcriptPath;
    if (!filePath) {
      return this.getSnapshot();
    }
    const boundSeq = this._sessionSeq;
    const boundPath = this._transcriptPath;

    // Expire stale post-turn calibration window before reading
    if (
      this._pendingCalibration !== null &&
      this._now() - this._pendingCalibration.endedAt > CALIBRATION_EXPIRY_MS
    ) {
      this._pendingCalibration = null;
    }

    let st: { size: number; mtimeMs: number };
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) return this.getSnapshot();
      st = { size: stat.size, mtimeMs: stat.mtimeMs };
    } catch {
      return this.getSnapshot();
    }

    if (this._sessionSeq !== boundSeq || this._transcriptPath !== boundPath) {
      return this.getSnapshot();
    }

    // Fast path: unchanged size and mtime
    if (st.size === this._byteOffset && this._lastMtimeMs === st.mtimeMs) {
      return this.getSnapshot();
    }

    // Handle file truncation or replacement: reset offset & cumulative counters and re-read from 0
    if (st.size < this._byteOffset) {
      this._byteOffset = 0;
      this._lastMtimeMs = null;
      this._pendingBytes = Buffer.alloc(0);
      this._skippingOversizedLine = false;
      this._discardPartialFirstLine = false;
      this._atStartOfFile = true;
      this._totalUncachedInputTokens = 0;
      this._totalCacheReadTokens = 0;
      this._totalCacheWriteTokens = 0;
      this._totalThoughtTokens = 0;
      this._totalOutputTokens = 0;
      this._responseCount = 0;
      this._explicitUserInputCount = 0;
      this._lastExplicitUserInputWasCompact = false;
      this._turnToolCallsSinceUserInput = 0;
      this._turnAssistantResponsesSinceUserInput = 0;
      this._checkpointSeq = 0;
      this._latestCheckpoint = null;
      this._bgTaskSeq = 0;
      this._transcriptBgTasks.clear();
      this._pendingPlannerDaemons = [];
      this._pendingPlannerSubagents = [];
      this._bgBaselineMaxStepIndex = null;
      this._hasTranscriptData = false;
      this._activityStepSeq = 0;
      this._latestTurnActivity = null;
      this._pendingCalibration = null;
      this._truncatedHead = false;
      this._transcriptTurnSummaries = [];
      this._transcriptTurnSteps = [];
      this._liveFallbackStep = null;
      this._liveFallbackSteps = [];
    }

    let readFromOffset = this._byteOffset;
    const initialOffset = readFromOffset;
    let remaining = st.size - readFromOffset;

    if (remaining <= 0) {
      this._lastMtimeMs = st.mtimeMs;
      return this.getSnapshot();
    }

    // Jump to the trailing sync window when opening or lagging behind a multi-GB transcript
    if (remaining > this._maxSyncBytes) {
      readFromOffset = st.size - this._maxSyncBytes;
      remaining = st.size - readFromOffset;
      this._byteOffset = readFromOffset;
      this._pendingBytes = Buffer.alloc(0);
      this._skippingOversizedLine = false;
      this._discardPartialFirstLine = readFromOffset > 0;
      this._atStartOfFile = readFromOffset === 0;
      if (readFromOffset > 0) {
        this._truncatedHead = true;
      }
    }

    let hadNonCheckpointOutputDelta = false;
    let addedResponses = 0;
    let fh: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      fh = await fs.open(filePath, 'r');
      if (this._sessionSeq !== boundSeq || this._transcriptPath !== boundPath) {
        return this.getSnapshot();
      }
      const batchBuf = Buffer.allocUnsafe(Math.min(remaining, this._readBatchBytes));
      let cursor = readFromOffset;
      while (remaining > 0) {
        if (this._sessionSeq !== boundSeq || this._transcriptPath !== boundPath) {
          return this.getSnapshot();
        }
        const batchTarget = Math.min(remaining, batchBuf.length);
        let filled = 0;
        while (filled < batchTarget) {
          const toRead = Math.min(READ_CHUNK_BYTES, batchTarget - filled);
          const res = await fh.read(batchBuf, filled, toRead, cursor + filled);
          if (res.bytesRead <= 0) break;
          filled += res.bytesRead;
        }
        if (this._sessionSeq !== boundSeq || this._transcriptPath !== boundPath) {
          return this.getSnapshot();
        }
        if (filled <= 0) break;

        const batchView = filled === batchBuf.length ? batchBuf : batchBuf.subarray(0, filled);
        const batchStats = this.consumeAppendedBytes(batchView);
        if (batchStats.hadNonCheckpointOutputDelta) {
          hadNonCheckpointOutputDelta = true;
        }
        addedResponses += batchStats.addedResponses;
        cursor += filled;
        remaining -= filled;
        this._byteOffset = cursor;
      }
    } catch {
      return this.getSnapshot();
    } finally {
      await fh?.close().catch(() => {});
    }

    if (this._sessionSeq !== boundSeq || this._transcriptPath !== boundPath) {
      return this.getSnapshot();
    }
    this._lastMtimeMs = st.mtimeMs;

    // One-shot post-turn TPS calibration using authoritative output_tokens delta.
    // Guard against polluting calibration with historical multi-response backfills
    // (when reading from byte offset 0 on an existing resumed session) and consume
    // `_pendingCalibration` immediately once applied so subsequent steps never
    // accumulate against a stale short duration.
    if (!this._streaming && this._pendingCalibration !== null) {
      const cal = this._pendingCalibration;
      if (this._now() - cal.endedAt > CALIBRATION_EXPIRY_MS) {
        this._pendingCalibration = null;
      } else if (initialOffset === 0 && cal.baselineOutputTokens === 0 && addedResponses > 1) {
        this._pendingCalibration = null;
      } else if (hadNonCheckpointOutputDelta) {
        const deltaOutput = this._totalOutputTokens - cal.baselineOutputTokens;
        if (deltaOutput > 0 && cal.durationMs >= MIN_STREAM_DURATION_MS) {
          const calibratedTps = deltaOutput / (cal.durationMs / 1000);
          if (
            Number.isFinite(calibratedTps) &&
            calibratedTps > 0 &&
            calibratedTps <= MAX_REASONABLE_TPS
          ) {
            this._currentTps = calibratedTps;
            this._isStreamingTps = false;
          }
        }
        this._pendingCalibration = null;
      }
    }

    return this.getSnapshot();
  }

  private consumeAppendedBytes(
    chunk: Buffer,
  ): { readonly hadNonCheckpointOutputDelta: boolean; readonly addedResponses: number } {
    if (chunk.length === 0) {
      return { hadNonCheckpointOutputDelta: false, addedResponses: 0 };
    }

    let sawNonCheckpointOutputDelta = false;
    let addedResponses = 0;

    const processLineBytes = (buf: Buffer, start: number, end: number): void => {
      const wasStart = this._atStartOfFile;
      this._atStartOfFile = false;
      if (end <= start) return;

      let line = buf.toString('utf8', start, end);
      if (wasStart && line.charCodeAt(0) === 0xfeff) {
        line = line.slice(1);
      }

      const parsed = parseTranscriptLine(line);
      if (!parsed) return;
      this._hasTranscriptData = true;
      if (parsed.explicitUserInput) {
        this._explicitUserInputCount += 1;
        this._lastExplicitUserInputWasCompact = parsed.explicitUserInput.isCompactCommand;
        this._turnToolCallsSinceUserInput = 0;
        this._turnAssistantResponsesSinceUserInput = 0;
        this._transcriptTurnSummaries.push({
          turnInputTokens: 0,
          turnCacheReadTokens: 0,
          turnOutputTokens: 0,
          stepInputTokens: 0,
          stepCacheReadTokens: 0,
          stepOutputTokens: 0,
          recordCount: 0,
        });
        this._transcriptTurnSteps.push([]);
      }
      if (parsed.tokens) {
        this._totalUncachedInputTokens += parsed.tokens.uncachedInputTokens;
        this._totalCacheReadTokens += parsed.tokens.cacheReadTokens;
        this._totalCacheWriteTokens += parsed.tokens.cacheWriteTokens;
        this._totalThoughtTokens += parsed.tokens.thoughtTokens;
        this._totalOutputTokens += parsed.tokens.outputTokens;
        this._responseCount += 1;
        addedResponses += 1;
        if (!parsed.tokens.isCheckpoint) {
          if (parsed.tokens.outputTokens > 0) {
            sawNonCheckpointOutputDelta = true;
          }
          const stepRecord: TranscriptStepTokenRecord = {
            inputTokens: parsed.tokens.uncachedInputTokens,
            cacheReadTokens: parsed.tokens.cacheReadTokens,
            outputTokens: parsed.tokens.outputTokens,
            ...(parsed.tokens.createdAtMs !== undefined
              ? { timestampMs: parsed.tokens.createdAtMs }
              : {}),
          };
          if (this._transcriptTurnSteps.length > 0) {
            this._transcriptTurnSteps[this._transcriptTurnSteps.length - 1]!.push(stepRecord);
          }
          this._liveFallbackSteps.push(stepRecord);
          if (this._transcriptTurnSummaries.length > 0) {
            const turnSummary =
              this._transcriptTurnSummaries[this._transcriptTurnSummaries.length - 1]!;
            turnSummary.turnInputTokens += parsed.tokens.uncachedInputTokens;
            turnSummary.turnCacheReadTokens += parsed.tokens.cacheReadTokens;
            turnSummary.turnOutputTokens += parsed.tokens.outputTokens;
            turnSummary.stepInputTokens = parsed.tokens.uncachedInputTokens;
            turnSummary.stepCacheReadTokens = parsed.tokens.cacheReadTokens;
            turnSummary.stepOutputTokens = parsed.tokens.outputTokens;
            if (parsed.tokens.createdAtMs !== undefined) {
              turnSummary.lastStepTimestampMs = parsed.tokens.createdAtMs;
            }
            turnSummary.recordCount += 1;
          }
          if (!this._liveFallbackStep) {
            this._liveFallbackStep = {
              stepInputTokens: parsed.tokens.uncachedInputTokens,
              stepCacheReadTokens: parsed.tokens.cacheReadTokens,
              stepOutputTokens: parsed.tokens.outputTokens,
              ...(parsed.tokens.createdAtMs !== undefined
                ? { timestampMs: parsed.tokens.createdAtMs }
                : {}),
              recordCount: 1,
            };
          } else {
            this._liveFallbackStep.stepInputTokens = parsed.tokens.uncachedInputTokens;
            this._liveFallbackStep.stepCacheReadTokens = parsed.tokens.cacheReadTokens;
            this._liveFallbackStep.stepOutputTokens = parsed.tokens.outputTokens;
            if (parsed.tokens.createdAtMs !== undefined) {
              this._liveFallbackStep.timestampMs = parsed.tokens.createdAtMs;
            }
            this._liveFallbackStep.recordCount += 1;
          }
        }
      }
      if (parsed.isToolStep) {
        this._turnToolCallsSinceUserInput += 1;
      }
      if (parsed.isAssistantResponseStep) {
        this._turnAssistantResponsesSinceUserInput += 1;
      }
      if (parsed.checkpoint) {
        const stepIndex = parsed.checkpoint.stepIndex ?? ++this._checkpointSeq;
        if (parsed.checkpoint.stepIndex !== undefined) {
          this._checkpointSeq = Math.max(this._checkpointSeq, stepIndex);
        }
        this._checkpointStepIndices.add(stepIndex);
        this._latestCheckpoint = {
          stepIndex,
          userInputsBefore: this._explicitUserInputCount,
          precededByCompactCommand: this._lastExplicitUserInputWasCompact,
          toolCallsBeforeInTurn: this._turnToolCallsSinceUserInput,
          assistantResponsesBeforeInTurn: this._turnAssistantResponsesSinceUserInput,
          summaryText: parsed.checkpoint.summaryText,
          ...(parsed.checkpoint.createdAt !== undefined
            ? { createdAt: parsed.checkpoint.createdAt }
            : {}),
          ...(parsed.checkpoint.tokensBefore !== undefined
            ? { tokensBefore: parsed.checkpoint.tokensBefore }
            : {}),
          ...(parsed.checkpoint.summaryTokens !== undefined
            ? { summaryTokens: parsed.checkpoint.summaryTokens }
            : {}),
        };
      }
      if (parsed.plannerCommandSummaries && parsed.plannerCommandSummaries.length > 0) {
        for (const entry of parsed.plannerCommandSummaries) {
          const key = normalizeCommandLookupKey(entry.command);
          if (!key) continue;
          if (this._commandSummaries.has(key)) {
            this._commandSummaries.delete(key);
          }
          this._commandSummaries.set(key, entry.summary);
          if (this._commandSummaries.size > 200) {
            const oldest = this._commandSummaries.keys().next().value;
            if (oldest !== undefined) {
              this._commandSummaries.delete(oldest);
            }
          }
        }
        for (const [taskId, rec] of this._transcriptBgTasks.entries()) {
          if (rec.title !== undefined || !rec.description) continue;
          const summary = this.getCommandSummary(rec.description);
          if (summary) {
            this._transcriptBgTasks.set(taskId, { ...rec, title: summary });
          }
        }
      }
      if (parsed.plannerDaemonToolCalls && parsed.plannerDaemonToolCalls.length > 0) {
        this._pendingPlannerDaemons = [...parsed.plannerDaemonToolCalls];
      }
      if (parsed.plannerSubagentToolCalls && parsed.plannerSubagentToolCalls.length > 0) {
        this._pendingPlannerSubagents = [...parsed.plannerSubagentToolCalls];
      }
      if (parsed.backgroundTaskStarted?.agentKind === 'subagent') {
        const started = parsed.backgroundTaskStarted;
        const stepIndex = started.stepIndex ?? ++this._bgTaskSeq;
        if (started.stepIndex !== undefined) {
          this._bgTaskSeq = Math.max(this._bgTaskSeq, stepIndex);
        }
        const meta = this._pendingPlannerSubagents.shift();
        const existing = this._transcriptBgTasks.get(started.taskId);
        if (!existing || existing.status === 'running') {
          this._transcriptBgTasks.set(started.taskId, {
            taskId: started.taskId,
            stepIndex,
            agentKind: 'subagent',
            exactIdOnly: true,
            ...(meta?.role
              ? { title: meta.role }
              : existing?.title !== undefined
                ? { title: existing.title }
                : {}),
            ...(meta?.prompt
              ? { description: meta.prompt }
              : existing?.description !== undefined
                ? { description: existing.description }
                : {}),
            ...(meta?.typeName
              ? { agentType: meta.typeName }
              : existing?.agentType !== undefined
                ? { agentType: existing.agentType }
                : {}),
            ...(meta?.model
              ? { model: meta.model }
              : existing?.model !== undefined
                ? { model: existing.model }
                : {}),
            ...(started.startedAt !== undefined
              ? { startedAt: started.startedAt }
              : existing?.startedAt !== undefined
                ? { startedAt: existing.startedAt }
                : {}),
            status: 'running',
          });
        }
      } else if (parsed.backgroundTaskStarted) {
        const started = parsed.backgroundTaskStarted;
        const stepIndex = started.stepIndex ?? ++this._bgTaskSeq;
        if (started.stepIndex !== undefined) {
          this._bgTaskSeq = Math.max(this._bgTaskSeq, stepIndex);
        }
        let matchedDaemonIdx = -1;
        const normDesc = started.description
          ? started.description.replace(/\s+/g, ' ').trim().toLowerCase()
          : '';
        if (normDesc) {
          matchedDaemonIdx = this._pendingPlannerDaemons.findIndex((entry) => {
            if (started.scheduleKind !== undefined && entry.toolName !== 'schedule') {
              return false;
            }
            return entry.hints.some((h) => {
              const nh = h.replace(/\s+/g, ' ').trim().toLowerCase();
              return nh.length > 0 && (nh === normDesc || normDesc.includes(nh) || nh.includes(normDesc));
            });
          });
        }
        if (matchedDaemonIdx === -1 && this._pendingPlannerDaemons.length === 1) {
          const sole = this._pendingPlannerDaemons[0]!;
          const compatibleTool =
            started.scheduleKind !== undefined ? sole.toolName === 'schedule' : sole.toolName === 'run_command';
          const withinStepWindow =
            sole.stepIndex === undefined ||
            started.stepIndex === undefined ||
            (started.stepIndex >= sole.stepIndex && started.stepIndex - sole.stepIndex <= 8);
          if (compatibleTool && withinStepWindow) {
            matchedDaemonIdx = 0;
          }
        }
        const matchedDaemon = matchedDaemonIdx >= 0;
        if (matchedDaemon) {
          this._pendingPlannerDaemons.splice(matchedDaemonIdx, 1);
        }

        const existing = this._transcriptBgTasks.get(started.taskId);
        // Never resurrect a task already observed in terminal state
        if (!existing || existing.status === 'running') {
          const scheduleKind = started.scheduleKind ?? existing?.scheduleKind;
          const isDaemon = matchedDaemon || existing?.isDaemon;
          const matchedTitle =
            (started.description ? this.getCommandSummary(started.description) : undefined) ??
            existing?.title;
          this._transcriptBgTasks.set(started.taskId, {
            taskId: started.taskId,
            stepIndex,
            ...(matchedTitle !== undefined ? { title: matchedTitle } : {}),
            ...(started.description !== undefined
              ? { description: started.description }
              : existing?.description !== undefined
                ? { description: existing.description }
                : {}),
            ...(started.logPath !== undefined
              ? { logPath: started.logPath }
              : existing?.logPath !== undefined
                ? { logPath: existing.logPath }
                : {}),
            ...(scheduleKind !== undefined ? { scheduleKind } : {}),
            ...(isDaemon ? { isDaemon: true } : {}),
            ...(started.startedAt !== undefined
              ? { startedAt: started.startedAt }
              : existing?.startedAt !== undefined
                ? { startedAt: existing.startedAt }
                : {}),
            status: 'running',
          });
        }
      }
      if (parsed.backgroundTasksListed) {
        const listedIds = new Set<string>();
        for (const item of parsed.backgroundTasksListed.tasks) {
          listedIds.add(item.taskId);
          if (item.isDaemon) {
            const existing = this._transcriptBgTasks.get(item.taskId);
            if (existing && existing.status === 'running' && !existing.isDaemon) {
              this._transcriptBgTasks.set(item.taskId, {
                ...existing,
                isDaemon: true,
              });
            }
          }
        }
        const listEndedAt = parsed.backgroundTasksListed.endedAt;
        for (const [taskId, rec] of this._transcriptBgTasks.entries()) {
          if (rec.status !== 'running' || listedIds.has(taskId) || rec.agentKind === 'subagent') {
            continue;
          }
          const nextEndedAt = listEndedAt ?? rec.endedAt;
          this._transcriptBgTasks.set(taskId, {
            ...rec,
            status: 'completed',
            ...(nextEndedAt !== undefined ? { endedAt: nextEndedAt } : {}),
          });
        }
      }
      if (parsed.backgroundTaskTerminals) {
        for (const term of parsed.backgroundTaskTerminals) {
          const existing = this._transcriptBgTasks.get(term.taskId);
          if (existing) {
            this._transcriptBgTasks.set(term.taskId, {
              ...existing,
              status: term.status,
              ...(term.exactIdOnly ? { exactIdOnly: true } : {}),
              ...(term.endedAt !== undefined
                ? { endedAt: term.endedAt }
                : existing.endedAt !== undefined
                  ? { endedAt: existing.endedAt }
                  : {}),
            });
          } else {
            const stepIndex = ++this._bgTaskSeq;
            this._transcriptBgTasks.set(term.taskId, {
              taskId: term.taskId,
              stepIndex,
              status: term.status,
              ...(term.exactIdOnly ? { exactIdOnly: true } : {}),
              ...(term.endedAt !== undefined ? { endedAt: term.endedAt } : {}),
            });
          }
        }
      }
      if (parsed.backgroundTaskMessageSenders) {
        for (const msg of parsed.backgroundTaskMessageSenders) {
          const existing = this._transcriptBgTasks.get(msg.taskId);
          if (existing) {
            if (
              existing.status === 'running' &&
              (existing.scheduleKind === 'timer' || existing.agentKind === 'subagent')
            ) {
              this._transcriptBgTasks.set(msg.taskId, {
                ...existing,
                status: 'completed',
                ...(msg.endedAt !== undefined
                  ? { endedAt: msg.endedAt }
                  : existing.endedAt !== undefined
                    ? { endedAt: existing.endedAt }
                    : {}),
              });
            }
          } else if (msg.isSubagentReply) {
            const stepIndex = ++this._bgTaskSeq;
            this._transcriptBgTasks.set(msg.taskId, {
              taskId: msg.taskId,
              stepIndex,
              status: 'completed',
              exactIdOnly: true,
              ...(msg.endedAt !== undefined ? { endedAt: msg.endedAt } : {}),
            });
          }
        }
      }
      if (parsed.backgroundTasksNoneRunning) {
        const sweepEndedAt = parsed.backgroundTasksNoneRunning.endedAt;
        for (const [taskId, rec] of this._transcriptBgTasks.entries()) {
          if (rec.status !== 'running' || rec.agentKind === 'subagent') continue;
          const nextEndedAt = sweepEndedAt ?? rec.endedAt;
          this._transcriptBgTasks.set(taskId, {
            ...rec,
            status: 'completed',
            ...(nextEndedAt !== undefined ? { endedAt: nextEndedAt } : {}),
          });
        }
      }
      if (parsed.backgroundTasksResetAll) {
        const resetEndedAt = parsed.backgroundTasksResetAll.endedAt;
        for (const [taskId, rec] of this._transcriptBgTasks.entries()) {
          if (rec.status !== 'running') continue;
          const nextEndedAt = resetEndedAt ?? rec.endedAt;
          this._transcriptBgTasks.set(taskId, {
            ...rec,
            status: 'cancelled',
            ...(nextEndedAt !== undefined ? { endedAt: nextEndedAt } : {}),
          });
        }
      }
      if (parsed.stepActivity) {
        this._activityStepSeq += 1;
        this._latestTurnActivity = {
          latestStepSeq: this._activityStepSeq,
          latestKind: parsed.stepActivity.kind,
          ...(parsed.backgroundTasksResetAll ? { resetAll: true } : {}),
        };
      }
    };

    let view = chunk;
    if (this._discardPartialFirstLine || this._skippingOversizedLine) {
      const firstNl = view.indexOf(0x0a);
      this._atStartOfFile = false;
      if (firstNl === -1) {
        return { hadNonCheckpointOutputDelta: false, addedResponses: 0 };
      }
      this._discardPartialFirstLine = false;
      this._skippingOversizedLine = false;
      view = view.subarray(firstNl + 1);
      if (view.length === 0) {
        return { hadNonCheckpointOutputDelta: false, addedResponses: 0 };
      }
    }

    let pos = 0;
    if (this._pendingBytes.length > 0) {
      const nl = view.indexOf(0x0a);
      if (nl === -1) {
        if (this._pendingBytes.length + view.length > this._maxLineBytes) {
          this._pendingBytes = Buffer.alloc(0);
          this._skippingOversizedLine = true;
          this._atStartOfFile = false;
        } else {
          this._pendingBytes = Buffer.concat([this._pendingBytes, view]);
        }
        return { hadNonCheckpointOutputDelta: false, addedResponses: 0 };
      }
      if (this._pendingBytes.length + nl <= this._maxLineBytes) {
        const combined = Buffer.concat([this._pendingBytes, view.subarray(0, nl)]);
        const end =
          combined.length > 0 && combined[combined.length - 1] === 0x0d
            ? combined.length - 1
            : combined.length;
        processLineBytes(combined, 0, end);
      } else {
        this._atStartOfFile = false;
      }
      this._pendingBytes = Buffer.alloc(0);
      pos = nl + 1;
    }

    while (pos < view.length) {
      const nl = view.indexOf(0x0a, pos);
      if (nl === -1) {
        if (view.length - pos > this._maxLineBytes) {
          this._pendingBytes = Buffer.alloc(0);
          this._skippingOversizedLine = true;
          this._atStartOfFile = false;
        } else {
          // Copy tail bytes out of the reusable batch buffer before returning
          this._pendingBytes = Buffer.from(view.subarray(pos));
        }
        break;
      }
      if (nl - pos <= this._maxLineBytes) {
        const end = nl > pos && view[nl - 1] === 0x0d ? nl - 1 : nl;
        processLineBytes(view, pos, end);
      } else {
        this._atStartOfFile = false;
      }
      pos = nl + 1;
    }

    return { hadNonCheckpointOutputDelta: sawNonCheckpointOutputDelta, addedResponses };
  }
}

export async function readFileSlice(filePath: string, offset: number, length: number): Promise<Buffer> {
  const fh = await fs.open(filePath, 'r');
  try {
    const out = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const toRead = Math.min(READ_CHUNK_BYTES, length - totalRead);
      const res = await fh.read(out, totalRead, toRead, offset + totalRead);
      if (res.bytesRead <= 0) break;
      totalRead += res.bytesRead;
    }
    return totalRead === length ? out : out.subarray(0, totalRead);
  } finally {
    await fh.close();
  }
}

const MAX_MODEL_SCAN_BYTES = 512 * 1024;

/**
 * Scan the tail of local `agy` `transcript.jsonl` from newest to oldest and
 * return deduplicated candidate model IDs recorded on transcript entries.
 */
export async function readTranscriptModelCandidates(
  sessionId: string,
  opts?: TranscriptPathOptions,
): Promise<string[]> {
  const trimmedId = sessionId.trim();
  if (!trimmedId) return [];

  const filePath = getTranscriptPath(trimmedId, opts);
  let size: number;
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0) return [];
    size = st.size;
  } catch {
    return [];
  }

  const startOffset = Math.max(0, size - MAX_MODEL_SCAN_BYTES);
  const length = size - startOffset;
  let buf: Buffer;
  try {
    buf = await readFileSlice(filePath, startOffset, length);
  } catch {
    return [];
  }

  let text = buf.toString('utf8');
  if (startOffset === 0 && text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (startOffset > 0) {
    const firstNl = text.indexOf('\n');
    if (firstNl === -1) return [];
    text = text.slice(firstNl + 1);
  }

  const lines = text.split(/\r?\n/);
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.includes('"model"')) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(raw)) continue;
    const model = typeof raw['model'] === 'string' ? raw['model'].trim() : '';
    if (model && !seen.has(model)) {
      seen.add(model);
      candidates.push(model);
    }
  }
  return candidates;
}
