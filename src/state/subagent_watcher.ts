/**
 * Incremental watcher for subagent / Swarm worker `transcript.jsonl` files and
 * background job log files.
 *
 * Reads only newly appended bytes via `stat(size, mtimeMs)` + byte offsets so
 * monitoring 4-10 parallel Swarm workers stays lightweight and non-blocking.
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyAppDataDir } from '../config/agy_settings';
import {
  classifyChildProgress,
  isSafeSubagentPath,
  queryChildConversations,
  verifySubagentLaunch,
  type ChildProgressStatus,
} from './agy_subagent_db';
import {
  extractTokenFields,
  getTranscriptPath,
  parseTranscriptTimestampMs,
  readFileSlice,
  readHistoricalTranscriptLines,
  stripQuotedArgString,
  type TranscriptPathOptions,
} from './session_metrics';
import { TranscriptStore, type TranscriptTurn } from './transcript';

export function stripAnsiSequences(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

export function cleanTerminalLine(raw: string): string {
  const parts = raw.split('\r');
  for (let i = parts.length - 1; i >= 0; i--) {
    const cleaned = stripAnsiSequences(parts[i]!)
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned;
  }
  return '';
}

export function normalizeLocalLogPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let trimmed = raw.trim();
  if (
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('<') && trimmed.endsWith('>'))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.replace(/^file:\/\//i, '');
    }
  }
  return trimmed;
}

export interface FleetTarget {
  readonly kind: 'file' | 'agent' | 'job' | 'url';
  readonly value: string;
  readonly line?: number;
}

export interface SubagentToolEvent {
  readonly tool: string;
  readonly verb: string;
  readonly subject: string;
  readonly label: string;
  readonly state: 'run' | 'ok' | 'err';
  readonly t0: number;
  readonly t1?: number;
  readonly target?: FleetTarget;
  readonly added?: number;
  readonly removed?: number;
  readonly isWaitingTool?: boolean;
}

export interface SubagentTranscriptSnapshot {
  readonly conversationId: string;
  readonly launchToolCallId?: string;
  readonly authoritativeStatus?: ChildProgressStatus;
  readonly firstTimestampMs?: number;
  readonly lastActivityMs?: number;
  readonly model?: string;
  readonly contextTokens?: number;
  readonly totalTokens: number;
  readonly toolCount: number;
  readonly currentCall?: SubagentToolEvent;
  /** Most recent tool events, newest first (capped at 10). */
  readonly recentTools: readonly SubagentToolEvent[];
  /** Chronological tool events for Work Tape, oldest first (capped at 400). */
  readonly spans: readonly SubagentToolEvent[];
  readonly lastAssistantLine?: string;
  readonly isWaitingOnOwnWork: boolean;
  readonly revision: number;
}

export interface WatchedConversationTarget {
  readonly conversationId: string;
  readonly active: boolean;
}

export interface WatchedJobLogTarget {
  readonly jobId: string;
  readonly logPath: string;
  readonly active: boolean;
}

export interface SubagentActivityWatcherOptions {
  readonly pathOpts?: TranscriptPathOptions;
  readonly parentSessionId?: string | null;
  readonly appDataDir?: string;
  readonly onAuthoritativeChild?: (event: {
    readonly childSessionId: string;
    readonly toolCallId: string;
    readonly status: ChildProgressStatus;
  }) => void;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly onChange: () => void;
  /** Maximum trailing byte window scanned per poll (protects multi-GB subagent transcripts). */
  readonly maxSyncBytes?: number;
  /** Batch buffer size per read iteration when streaming appended transcript bytes. */
  readonly readBatchBytes?: number;
  /** Maximum single JSONL line length in bytes before skipping cleanly. */
  readonly maxLineBytes?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 800;
const MIN_POLL_INTERVAL_MS = 20;
const READ_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_SYNC_BYTES = 8 * 1024 * 1024;
const DEFAULT_READ_BATCH_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_SPANS_PER_CONVERSATION = 400;
const MAX_RECENT_TOOLS = 10;
const MAX_JOB_LOG_TAIL_BYTES = 8 * 1024;
const MAX_JOB_LOG_LINES = 4;
const MAX_SUBJECT_LEN = 72;
const MAX_ASSISTANT_LINE_LEN = 160;

function normalizePositiveIntOption(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.trunc(value);
  }
  return fallback;
}

const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})/;
const RULE_LINE_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const COMPLETED_AT_RE = /^Completed\s+At:\s*([^\r\n]+)$/im;
const EXIT_CODE_NONZERO_RE = /^Command\s+exited\s+with\s+code\s+([1-9]\d*)\b/im;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collapseSingleLine(text: string, maxLen: number): string {
  const single = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function firstStringField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const decoded = stripQuotedArgString(obj[key]);
    if (decoded !== undefined) {
      return decoded;
    }
  }
  return undefined;
}

function firstPositiveIntField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return Math.trunc(val);
    }
    const decoded = stripQuotedArgString(val);
    if (decoded && /^\d+$/.test(decoded)) {
      const parsed = Number.parseInt(decoded, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function firstNonNegativeIntField(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
    const decoded = stripQuotedArgString(val);
    if (decoded && /^\d+$/.test(decoded)) {
      const parsed = Number.parseInt(decoded, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function getNestedRecord(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): Record<string, unknown> | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (isPlainObject(val)) return val;
    if (typeof val === 'string') {
      const parsed = parseArgsRecord(val);
      if (parsed) return parsed;
    }
  }
  return null;
}

function formatCompactMediaTime(ms: number): string {
  const totalSec = Math.floor(Math.max(0, ms) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatMultimodalReadDetail(args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;

  const docOpts = getNestedRecord(args, ['DocumentOptions', 'documentOptions', 'document_options']);
  if (docOpts) {
    const startPage = firstPositiveIntField(docOpts, ['StartPage', 'startPage', 'start_page']);
    const endPage = firstPositiveIntField(docOpts, ['EndPage', 'endPage', 'end_page']);
    if (startPage !== undefined && endPage !== undefined) {
      return `p.${startPage}-${endPage}`;
    }
    if (startPage !== undefined) {
      return `p.${startPage}`;
    }
    if (endPage !== undefined) {
      return `p.1-${endPage}`;
    }
  }

  const sheetOpts = getNestedRecord(args, [
    'SpreadsheetOptions',
    'spreadsheetOptions',
    'spreadsheet_options',
  ]);
  if (sheetOpts) {
    const sheetIndex = firstPositiveIntField(sheetOpts, ['SheetIndex', 'sheetIndex', 'sheet_index']);
    const cells = firstStringField(sheetOpts, ['VisibleCells', 'visibleCells', 'visible_cells']);
    const parts: string[] = [];
    if (sheetIndex !== undefined) parts.push(`sheet ${sheetIndex}`);
    if (cells) parts.push(cells);
    if (parts.length > 0) return parts.join(' ');
  }

  const mediaOpts =
    getNestedRecord(args, ['VideoOptions', 'videoOptions', 'video_options']) ??
    getNestedRecord(args, ['AudioOptions', 'audioOptions', 'audio_options']);
  if (mediaOpts) {
    const startMs = firstNonNegativeIntField(mediaOpts, ['StartTime', 'startTime', 'start_time']);
    const endMs = firstNonNegativeIntField(mediaOpts, ['EndTime', 'endTime', 'end_time']);
    if (startMs !== undefined && endMs !== undefined) {
      return `${formatCompactMediaTime(startMs)}-${formatCompactMediaTime(endMs)}`;
    }
    if (startMs !== undefined) {
      return `${formatCompactMediaTime(startMs)}+`;
    }
    if (endMs !== undefined) {
      return `0:00-${formatCompactMediaTime(endMs)}`;
    }
  }

  return undefined;
}

function pathBasename(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const winIdx = trimmed.lastIndexOf('\\');
  const posixIdx = trimmed.lastIndexOf('/');
  const idx = Math.max(winIdx, posixIdx);
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

function parseArgsRecord(rawArgs: unknown): Record<string, unknown> | null {
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isPlainObject(rawArgs) ? rawArgs : null;
}

function computeLineDelta(before: string, after: string): { added: number; removed: number } {
  const oldLines = before === '' ? [] : before.split(/\r?\n/);
  const newLines = after === '' ? [] : after.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = Math.max(0, oldLines.length - prefix - suffix);
  const added = Math.max(0, newLines.length - prefix - suffix);
  return { added, removed };
}

function extractEditDiffCounts(
  args: Record<string, unknown> | null,
): { added?: number; removed?: number } {
  if (!args) return {};
  let added = 0;
  let removed = 0;
  let sawDelta = false;

  const target =
    stripQuotedArgString(args['Target']) ??
    stripQuotedArgString(args['TargetContent']) ??
    stripQuotedArgString(args['old_string']);
  const replacement =
    stripQuotedArgString(args['Replacement']) ??
    stripQuotedArgString(args['ReplacementContent']) ??
    stripQuotedArgString(args['new_string']);

  if (target !== undefined || replacement !== undefined) {
    const delta = computeLineDelta(target ?? '', replacement ?? '');
    added += delta.added;
    removed += delta.removed;
    sawDelta = true;
  }

  const edits = Array.isArray(args['Edits'])
    ? args['Edits']
    : Array.isArray(args['ReplacementChunks'])
      ? args['ReplacementChunks']
      : null;
  if (edits) {
    for (const entry of edits) {
      if (!isPlainObject(entry)) continue;
      const t =
        stripQuotedArgString(entry['Target']) ??
        stripQuotedArgString(entry['TargetContent']) ??
        '';
      const r =
        stripQuotedArgString(entry['Replacement']) ??
        stripQuotedArgString(entry['ReplacementContent']) ??
        '';
      if (t !== '' || r !== '') {
        const delta = computeLineDelta(t, r);
        added += delta.added;
        removed += delta.removed;
        sawDelta = true;
      }
    }
  }

  if (!sawDelta || (added === 0 && removed === 0)) return {};
  return { added, removed };
}

function capitalizeVerb(rawTool: string): string {
  const words = rawTool.replace(/_+/g, ' ').trim();
  if (!words) return 'Tool';
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function formatToolCallEvent(
  rawToolName: string,
  rawArgs: unknown,
  t0: number,
): SubagentToolEvent {
  const tool = rawToolName.trim().replace(/^default_api:/i, '') || 'tool';
  const lower = tool.toLowerCase();
  const args = parseArgsRecord(rawArgs);

  let verb: string;
  let subject = '';
  let target: FleetTarget | undefined;
  let added: number | undefined;
  let removed: number | undefined;
  let isWaitingTool = false;

  if (lower === 'read_file' || lower === 'view_file' || lower === 'read') {
    verb = 'Read';
    const filePath = firstStringField(args, [
      'Path',
      'path',
      'AbsolutePath',
      'filePath',
      'file_path',
      'TargetFile',
    ]);
    const startLine = firstPositiveIntField(args, ['StartLine', 'startLine', 'start_line']);
    const endLine = firstPositiveIntField(args, ['EndLine', 'endLine', 'end_line']);
    if (filePath) {
      const base = pathBasename(filePath);
      if (startLine !== undefined && endLine !== undefined) {
        subject = `${base}:${startLine}-${endLine}`;
      } else if (startLine !== undefined) {
        subject = `${base}:${startLine}`;
      } else {
        const multimodalDetail = formatMultimodalReadDetail(args);
        subject = multimodalDetail ? `${base} (${multimodalDetail})` : base;
      }
      target = {
        kind: 'file',
        value: filePath,
        ...(startLine !== undefined ? { line: startLine } : {}),
      };
    }
  } else if (
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'edit'
  ) {
    verb = 'Edit';
    const filePath = firstStringField(args, [
      'Path',
      'path',
      'TargetFile',
      'filePath',
      'file_path',
      'Target',
    ]);
    if (filePath) {
      subject = pathBasename(filePath);
      target = { kind: 'file', value: filePath };
    }
    const diffCounts = extractEditDiffCounts(args);
    added = diffCounts.added;
    removed = diffCounts.removed;
  } else if (lower === 'write_file' || lower === 'write_to_file' || lower === 'write') {
    verb = 'Write';
    const filePath = firstStringField(args, [
      'Path',
      'path',
      'TargetFile',
      'filePath',
      'file_path',
    ]);
    if (filePath) {
      subject = pathBasename(filePath);
      target = { kind: 'file', value: filePath };
    }
  } else if (lower === 'run_command' || lower === 'bash' || lower === 'shell') {
    verb = 'Run';
    const summary = firstStringField(args, ['toolSummary', 'ToolSummary']);
    const cmd = firstStringField(args, ['CommandLine', 'command', 'cmd', 'script']);
    subject = collapseSingleLine(summary ?? cmd ?? '', MAX_SUBJECT_LEN);
  } else if (lower === 'search_web' || lower === 'web_search') {
    verb = 'Web';
    const query = firstStringField(args, ['query', 'Query']);
    subject = query ? collapseSingleLine(query, MAX_SUBJECT_LEN) : '';
  } else if (lower === 'read_url_content' || lower === 'read_url') {
    verb = 'Web';
    const url = firstStringField(args, ['Url', 'url']);
    subject = url ? collapseSingleLine(url, MAX_SUBJECT_LEN) : '';
    if (url && /^https?:\/\//i.test(url)) {
      target = { kind: 'url', value: url };
    }
  } else if (lower === 'grep' || lower === 'rg' || lower === 'grep_search') {
    verb = 'Grep';
    const query = firstStringField(args, ['Query', 'query', 'pattern', 'Pattern']);
    const searchPath = firstStringField(args, ['SearchPath', 'SearchDirectory', 'Path', 'path']);
    subject = collapseSingleLine(
      query ?? (searchPath ? pathBasename(searchPath) : ''),
      MAX_SUBJECT_LEN,
    );
    if (searchPath) {
      target = { kind: 'file', value: searchPath };
    }
  } else if (lower === 'find' || lower === 'find_by_name' || lower === 'list_dir') {
    verb = 'Find';
    const pat = firstStringField(args, ['Pattern', 'pattern']);
    const dir = firstStringField(args, [
      'SearchDirectory',
      'DirectoryPath',
      'Path',
      'path',
    ]);
    subject = collapseSingleLine(
      pat ?? (dir ? pathBasename(dir) : ''),
      MAX_SUBJECT_LEN,
    );
    if (dir) {
      target = { kind: 'file', value: dir };
    }
  } else if (lower === 'swarm_wait') {
    verb = 'Wait';
    subject = 'board';
    isWaitingTool = true;
  } else if (lower === 'schedule') {
    verb = 'Schedule';
    const prompt = firstStringField(args, ['Prompt', 'prompt', 'CronExpression', 'cronExpression']);
    const dur = args?.['DurationSeconds'];
    subject = collapseSingleLine(
      prompt ?? (typeof dur === 'number' && Number.isFinite(dur) ? `${dur}s` : ''),
      MAX_SUBJECT_LEN,
    );
    isWaitingTool = true;
  } else {
    verb = capitalizeVerb(tool);
    const rawSubj = firstStringField(args, [
      'toolSummary',
      'ToolSummary',
      'Description',
      'description',
      'Path',
      'path',
      'CommandLine',
      'command',
      'Query',
      'query',
      'Prompt',
      'prompt',
      'Message',
      'message',
      'action',
    ]);
    if (rawSubj) {
      subject = collapseSingleLine(
        rawSubj.includes('/') || rawSubj.includes('\\')
          ? pathBasename(rawSubj)
          : rawSubj,
        MAX_SUBJECT_LEN,
      );
    }
  }

  const label = subject ? `${verb} ${subject}` : verb;
  return {
    tool,
    verb,
    subject,
    label,
    state: 'run',
    t0,
    ...(target ? { target } : {}),
    ...(added !== undefined ? { added } : {}),
    ...(removed !== undefined ? { removed } : {}),
    ...(isWaitingTool ? { isWaitingTool: true } : {}),
  };
}

function extractFirstPlainLine(content: string): string | undefined {
  let inFence = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (FENCE_LINE_RE.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || RULE_LINE_RE.test(trimmed)) continue;
    const stripped = trimmed
      .replace(/^(>\s?)+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^([-*+]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/[*_`]+/g, '')
      .trim();
    if (stripped) {
      return collapseSingleLine(stripped, MAX_ASSISTANT_LINE_LEN);
    }
  }
  return undefined;
}

function parseGenericCompletedAt(raw: Record<string, unknown>, content: string): number | undefined {
  const match = COMPLETED_AT_RE.exec(content);
  if (match?.[1]) {
    const ms = Date.parse(match[1].trim());
    if (Number.isFinite(ms)) return ms;
  }
  return parseTranscriptTimestampMs(raw);
}

interface MutableConversationState {
  readonly conversationId: string;
  readonly filePath: string;
  launchToolCallId?: string;
  authoritativeStatus?: ChildProgressStatus;
  active: boolean;
  byteOffset: number;
  lastMtimeMs: number | null;
  pendingBytes: Buffer;
  skippingOversizedLine: boolean;
  discardPartialFirstLine: boolean;
  atStartOfFile: boolean;
  firstTimestampMs?: number;
  lastActivityMs?: number;
  model?: string;
  contextTokens?: number;
  totalTokens: number;
  toolCount: number;
  spans: SubagentToolEvent[];
  openIndices: number[];
  lastAssistantLine?: string;
  revision: number;
  cachedSnapshot?: SubagentTranscriptSnapshot;
}

interface MutableJobLogState {
  readonly jobId: string;
  readonly logPath: string;
  active: boolean;
  size: number;
  mtimeMs: number | null;
  tailLines: readonly string[];
}

export class SubagentActivityWatcher {
  private readonly _pathOpts: TranscriptPathOptions;
  private _parentSessionId: string | null;
  private readonly _appDataDir: string;
  private readonly _onAuthoritativeChild?: SubagentActivityWatcherOptions['onAuthoritativeChild'];
  private readonly _intervalMs: number;
  private readonly _now: () => number;
  private readonly _onChange: () => void;
  private readonly _maxSyncBytes: number;
  private readonly _readBatchBytes: number;
  private readonly _maxLineBytes: number;

  private readonly _conversations = new Map<string, MutableConversationState>();
  private readonly _jobLogs = new Map<string, MutableJobLogState>();

  private _timer: ReturnType<typeof setInterval> | undefined;
  private _refreshInFlight: Promise<boolean> | null = null;
  private _refreshQueued = false;
  private _disposed = false;

  constructor(options: SubagentActivityWatcherOptions) {
    this._pathOpts = options.pathOpts ?? {};
    this._parentSessionId = options.parentSessionId ?? null;
    this._appDataDir =
      options.appDataDir ??
      options.pathOpts?.appDataDir ??
      resolveAgyAppDataDir({ geminiDir: options.pathOpts?.geminiDir });
    this._onAuthoritativeChild = options.onAuthoritativeChild;
    this._intervalMs = Math.max(
      MIN_POLL_INTERVAL_MS,
      options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    );
    this._now = options.now ?? (() => Date.now());
    this._onChange = options.onChange;
    this._maxSyncBytes = normalizePositiveIntOption(options.maxSyncBytes, DEFAULT_MAX_SYNC_BYTES);
    this._readBatchBytes = normalizePositiveIntOption(options.readBatchBytes, DEFAULT_READ_BATCH_BYTES);
    this._maxLineBytes = normalizePositiveIntOption(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
  }

  getSnapshot(conversationId: string): SubagentTranscriptSnapshot | undefined {
    const state = this._conversations.get(conversationId.trim());
    if (!state) return undefined;
    if (!state.cachedSnapshot || state.cachedSnapshot.revision !== state.revision) {
      state.cachedSnapshot = this.buildSnapshot(state);
    }
    return state.cachedSnapshot;
  }

  getJobLogTail(logPath: string): readonly string[] | undefined {
    const normalized = normalizeLocalLogPath(logPath);
    return normalized ? this._jobLogs.get(normalized)?.tailLines : undefined;
  }

  syncTargets(
    conversations: readonly WatchedConversationTarget[],
    jobLogs: readonly WatchedJobLogTarget[],
  ): void {
    if (this._disposed) return;

    let needsImmediateFlush = false;
    let hasActive = false;

    const nextConvActive = new Map<string, boolean>();
    for (const target of conversations) {
      const id = target.conversationId.trim();
      if (!id) continue;
      nextConvActive.set(id, (nextConvActive.get(id) ?? false) || target.active);
    }

    for (const [id, active] of nextConvActive) {
      if (active) hasActive = true;
      const existing = this._conversations.get(id);
      if (!existing) {
        this._conversations.set(id, {
          conversationId: id,
          filePath: getTranscriptPath(id, this._pathOpts),
          active,
          byteOffset: 0,
          lastMtimeMs: null,
          pendingBytes: Buffer.alloc(0),
          skippingOversizedLine: false,
          discardPartialFirstLine: false,
          atStartOfFile: true,
          totalTokens: 0,
          toolCount: 0,
          spans: [],
          openIndices: [],
          revision: 0,
        });
        needsImmediateFlush = true;
      } else if (existing.active !== active) {
        if (existing.active && !active) {
          // One final flush pass when transitioning active -> settled
          needsImmediateFlush = true;
        }
        existing.active = active;
      }
    }

    for (const existing of this._conversations.values()) {
      if (!nextConvActive.has(existing.conversationId)) {
        if (existing.active) {
          existing.active = false;
          needsImmediateFlush = true;
        }
      }
    }

    const nextJobActive = new Map<string, WatchedJobLogTarget>();
    for (const target of jobLogs) {
      const logPath = normalizeLocalLogPath(target.logPath);
      if (!logPath) continue;
      const prev = nextJobActive.get(logPath);
      nextJobActive.set(logPath, {
        jobId: target.jobId,
        logPath,
        active: Boolean(prev?.active || target.active),
      });
    }

    for (const [logPath, target] of nextJobActive) {
      if (target.active) hasActive = true;
      const existing = this._jobLogs.get(logPath);
      if (!existing) {
        this._jobLogs.set(logPath, {
          jobId: target.jobId,
          logPath,
          active: target.active,
          size: -1,
          mtimeMs: null,
          tailLines: [],
        });
        needsImmediateFlush = true;
      } else if (existing.active !== target.active) {
        if (existing.active && !target.active) {
          needsImmediateFlush = true;
        }
        existing.active = target.active;
      }
    }

    for (const existing of this._jobLogs.values()) {
      if (!nextJobActive.has(existing.logPath)) {
        if (existing.active) {
          existing.active = false;
          needsImmediateFlush = true;
        }
      }
    }

    if (hasActive) {
      this.ensureTimer();
    } else {
      this.clearTimer();
    }

    if (needsImmediateFlush) {
      void this.refreshNow();
    }
  }

  async refreshNow(): Promise<boolean> {
    if (this._disposed) return false;
    if (this._refreshInFlight) {
      this._refreshQueued = true;
      return this._refreshInFlight;
    }

    const run = async (): Promise<boolean> => {
      let changed = false;
      do {
        this._refreshQueued = false;
        const dbChanged = this.pollAuthoritativeDb();
        const convList = Array.from(this._conversations.values());
        const logList = Array.from(this._jobLogs.values());
        const results = await Promise.all([
          ...convList.map(c => this.pollConversation(c)),
          ...logList.map(l => this.pollJobLog(l)),
        ]);
        if (dbChanged || results.some(Boolean)) {
          changed = true;
        }
      } while (this._refreshQueued && !this._disposed);

      if (changed && !this._disposed) {
        this._onChange();
      }
      return changed;
    };

    const p = run().finally(() => {
      if (this._refreshInFlight === p) {
        this._refreshInFlight = null;
      }
    });
    this._refreshInFlight = p;
    return p;
  }

  reset(): void {
    this.clearTimer();
    this._conversations.clear();
    this._jobLogs.clear();
    this._refreshQueued = false;
  }

  dispose(): void {
    this._disposed = true;
    this.reset();
  }

  private ensureTimer(): void {
    if (this._timer !== undefined || this._disposed) return;
    this._timer = setInterval(() => {
      void this.refreshNow();
    }, this._intervalMs);
    this._timer.unref?.();
  }

  private clearTimer(): void {
    if (this._timer !== undefined) {
      clearInterval(this._timer);
      this._timer = undefined;
    }
  }

  setParentSessionId(parentSessionId: string | null): void {
    this._parentSessionId = parentSessionId?.trim() || null;
  }

  private pollAuthoritativeDb(): boolean {
    if (!this._parentSessionId || !this._appDataDir) return false;
    const children = queryChildConversations(this._appDataDir, this._parentSessionId);
    if (!children || children.length === 0) return false;
    let changed = false;
    for (const row of children) {
      const existing = this._conversations.get(row.conversationId);
      const launchCallId =
        existing?.launchToolCallId ??
        verifySubagentLaunch(this._appDataDir, this._parentSessionId, row.conversationId) ??
        undefined;
      if (!launchCallId) continue;
      let steps: Array<{ type?: string; status?: string; tool_calls?: unknown[] }> = [];
      if (
        isSafeSubagentPath(this._appDataDir, [
          'brain',
          row.conversationId,
          '.system_generated',
          'logs',
        ])
      ) {
        const logPath = path.join(
          this._appDataDir,
          'brain',
          row.conversationId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        try {
          const st = fsSync.lstatSync(logPath);
          if (st.isFile() && !st.isSymbolicLink() && st.size <= 4 * 1024 * 1024) {
            const raw = fsSync.readFileSync(logPath, 'utf8');
            for (const line of raw.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const parsed: unknown = JSON.parse(trimmed);
                if (isPlainObject(parsed)) {
                  steps.push(parsed as { type?: string; status?: string; tool_calls?: unknown[] });
                }
              } catch {
                // ignore malformed trailing line
              }
            }
          }
        } catch {
          // ignore missing log file
        }
      }
      const status = classifyChildProgress(steps, row.status, row.notFullyIdle, row.killed);
      if (existing) {
        if (existing.launchToolCallId !== launchCallId || existing.authoritativeStatus !== status) {
          existing.launchToolCallId = launchCallId;
          existing.authoritativeStatus = status;
          existing.revision += 1;
          existing.cachedSnapshot = undefined;
          changed = true;
        }
        if (status === 'running' && !existing.active) {
          existing.active = true;
          changed = true;
        }
      } else {
        this._conversations.set(row.conversationId, {
          conversationId: row.conversationId,
          filePath: getTranscriptPath(row.conversationId, this._pathOpts),
          launchToolCallId: launchCallId,
          authoritativeStatus: status,
          active: status === 'running',
          byteOffset: 0,
          lastMtimeMs: null,
          pendingBytes: Buffer.alloc(0),
          skippingOversizedLine: false,
          discardPartialFirstLine: false,
          atStartOfFile: true,
          totalTokens: 0,
          toolCount: 0,
          spans: [],
          openIndices: [],
          revision: 1,
        });
        changed = true;
      }
      this._onAuthoritativeChild?.({
        childSessionId: row.conversationId,
        toolCallId: launchCallId,
        status,
      });
    }
    return changed;
  }

  private async pollConversation(state: MutableConversationState): Promise<boolean> {
    if (this._disposed) return false;

    let size: number;
    let mtimeMs: number;
    try {
      const st = await fs.stat(state.filePath);
      if (!st.isFile()) return false;
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return false;
    }

    if (size === state.byteOffset && mtimeMs === state.lastMtimeMs) {
      return false;
    }

    let truncated = false;
    if (size < state.byteOffset) {
      state.byteOffset = 0;
      state.lastMtimeMs = null;
      state.pendingBytes = Buffer.alloc(0);
      state.skippingOversizedLine = false;
      state.discardPartialFirstLine = false;
      state.atStartOfFile = true;
      state.firstTimestampMs = undefined;
      state.lastActivityMs = undefined;
      state.model = undefined;
      state.contextTokens = undefined;
      state.totalTokens = 0;
      state.toolCount = 0;
      state.spans = [];
      state.openIndices = [];
      state.lastAssistantLine = undefined;
      truncated = true;
    }

    let readFrom = state.byteOffset;
    let remaining = size - readFrom;
    if (remaining <= 0) {
      state.lastMtimeMs = mtimeMs;
      if (truncated) {
        state.revision += 1;
        state.cachedSnapshot = undefined;
        return true;
      }
      return false;
    }

    if (remaining > this._maxSyncBytes) {
      readFrom = size - this._maxSyncBytes;
      remaining = size - readFrom;
      state.byteOffset = readFrom;
      state.pendingBytes = Buffer.alloc(0);
      state.skippingOversizedLine = false;
      state.discardPartialFirstLine = readFrom > 0;
      state.atStartOfFile = readFrom === 0;
    }

    let changed = false;
    let fh: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      fh = await fs.open(state.filePath, 'r');
      if (this._disposed || this._conversations.get(state.conversationId) !== state) {
        return false;
      }
      const batchBuf = Buffer.allocUnsafe(Math.min(remaining, this._readBatchBytes));
      let cursor = readFrom;
      while (remaining > 0) {
        if (this._disposed || this._conversations.get(state.conversationId) !== state) {
          return false;
        }
        const batchTarget = Math.min(remaining, batchBuf.length);
        let filled = 0;
        while (filled < batchTarget) {
          const toRead = Math.min(READ_CHUNK_BYTES, batchTarget - filled);
          const res = await fh.read(batchBuf, filled, toRead, cursor + filled);
          if (res.bytesRead <= 0) break;
          filled += res.bytesRead;
        }
        if (this._disposed || this._conversations.get(state.conversationId) !== state) {
          return false;
        }
        if (filled <= 0) break;

        const batchView = filled === batchBuf.length ? batchBuf : batchBuf.subarray(0, filled);
        if (this.consumeTranscriptChunk(state, batchView)) {
          changed = true;
        }
        cursor += filled;
        remaining -= filled;
        state.byteOffset = cursor;
      }
    } catch {
      if (changed || truncated) {
        state.revision += 1;
        state.cachedSnapshot = undefined;
        return true;
      }
      return false;
    } finally {
      await fh?.close().catch(() => {});
    }

    if (this._disposed || this._conversations.get(state.conversationId) !== state) {
      return false;
    }
    state.lastMtimeMs = mtimeMs;

    if (changed || truncated) {
      state.revision += 1;
      state.cachedSnapshot = undefined;
    }
    return changed || truncated;
  }

  private consumeTranscriptChunk(
    state: MutableConversationState,
    chunk: Buffer,
  ): boolean {
    if (chunk.length === 0) return false;

    let changed = false;
    const processLineBytes = (buf: Buffer, start: number, end: number): void => {
      const wasStart = state.atStartOfFile;
      state.atStartOfFile = false;
      if (end <= start) return;

      let line = buf.toString('utf8', start, end);
      if (wasStart && line.charCodeAt(0) === 0xfeff) {
        line = line.slice(1);
      }
      const trimmed = line.trim();
      if (!trimmed) return;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isPlainObject(raw)) return;

      const ts = parseTranscriptTimestampMs(raw);
      if (ts !== undefined) {
        if (state.firstTimestampMs === undefined || ts < state.firstTimestampMs) {
          state.firstTimestampMs = ts;
        }
        if (state.lastActivityMs === undefined || ts > state.lastActivityMs) {
          state.lastActivityMs = ts;
        }
      }

      const recordType = typeof raw['type'] === 'string' ? raw['type'].toUpperCase() : '';
      if (recordType === 'PLANNER_RESPONSE') {
        const turnTs = ts ?? this._now();
        this.closeOpenEvents(state, turnTs, 'ok');

        if (typeof raw['model'] === 'string' && raw['model'].trim().length > 0) {
          const nextModel = raw['model'].trim();
          if (state.model !== nextModel) {
            state.model = nextModel;
            changed = true;
          }
        }

        const fields = extractTokenFields(raw);
        const uncached = fields.input ?? 0;
        const cacheRead = fields.cacheRead ?? 0;
        const output = fields.output ?? 0;
        const turnTotal = uncached + cacheRead + output;
        if (turnTotal > 0) {
          state.contextTokens = turnTotal;
          state.totalTokens += turnTotal;
          changed = true;
        }

        if (typeof raw['content'] === 'string' && raw['content'].trim().length > 0) {
          const line = extractFirstPlainLine(raw['content']);
          if (line && line !== state.lastAssistantLine) {
            state.lastAssistantLine = line;
            changed = true;
          }
        }

        const rawToolCalls = Array.isArray(raw['tool_calls'])
          ? raw['tool_calls']
          : Array.isArray(raw['toolCalls'])
            ? raw['toolCalls']
            : [];
        for (const tc of rawToolCalls) {
          if (!isPlainObject(tc)) continue;
          const toolName = typeof tc['name'] === 'string' ? tc['name'] : '';
          if (!toolName.trim()) continue;
          state.toolCount += 1;
          const ev = formatToolCallEvent(toolName, tc['args'], turnTs);
          this.appendSpan(state, ev);
          changed = true;
        }
      } else if (recordType === 'GENERIC') {
        const content = typeof raw['content'] === 'string' ? raw['content'] : '';
        const t1 = parseGenericCompletedAt(raw, content) ?? this._now();
        if (state.lastActivityMs === undefined || t1 > state.lastActivityMs) {
          state.lastActivityMs = t1;
        }
        const rawStatus =
          typeof raw['status'] === 'string' ? raw['status'].trim().toUpperCase() : '';
        const failed =
          rawStatus === 'FAILED' ||
          rawStatus === 'ERROR' ||
          rawStatus === 'CANCELLED' ||
          EXIT_CODE_NONZERO_RE.test(content);
        if (this.closeOldestOpenEvent(state, t1, failed ? 'err' : 'ok')) {
          changed = true;
        }
      }
    };

    let view = chunk;
    if (state.discardPartialFirstLine || state.skippingOversizedLine) {
      const firstNl = view.indexOf(0x0a);
      state.atStartOfFile = false;
      if (firstNl === -1) {
        return false;
      }
      state.discardPartialFirstLine = false;
      state.skippingOversizedLine = false;
      view = view.subarray(firstNl + 1);
      if (view.length === 0) {
        return false;
      }
    }

    let pos = 0;
    if (state.pendingBytes.length > 0) {
      const nl = view.indexOf(0x0a);
      if (nl === -1) {
        if (state.pendingBytes.length + view.length > this._maxLineBytes) {
          state.pendingBytes = Buffer.alloc(0);
          state.skippingOversizedLine = true;
          state.atStartOfFile = false;
        } else {
          state.pendingBytes = Buffer.concat([state.pendingBytes, view]);
        }
        return false;
      }
      if (state.pendingBytes.length + nl <= this._maxLineBytes) {
        const combined = Buffer.concat([state.pendingBytes, view.subarray(0, nl)]);
        const end =
          combined.length > 0 && combined[combined.length - 1] === 0x0d
            ? combined.length - 1
            : combined.length;
        processLineBytes(combined, 0, end);
      } else {
        state.atStartOfFile = false;
      }
      state.pendingBytes = Buffer.alloc(0);
      pos = nl + 1;
    }

    while (pos < view.length) {
      const nl = view.indexOf(0x0a, pos);
      if (nl === -1) {
        if (view.length - pos > this._maxLineBytes) {
          state.pendingBytes = Buffer.alloc(0);
          state.skippingOversizedLine = true;
          state.atStartOfFile = false;
        } else {
          // Copy tail bytes out of the reusable batch buffer before returning
          state.pendingBytes = Buffer.from(view.subarray(pos));
        }
        break;
      }
      if (nl - pos <= this._maxLineBytes) {
        const end = nl > pos && view[nl - 1] === 0x0d ? nl - 1 : nl;
        processLineBytes(view, pos, end);
      } else {
        state.atStartOfFile = false;
      }
      pos = nl + 1;
    }

    return changed;
  }

  private appendSpan(state: MutableConversationState, ev: SubagentToolEvent): void {
    const idx = state.spans.length;
    state.spans.push(ev);
    if (ev.state === 'run') {
      state.openIndices.push(idx);
    }
    if (state.spans.length > MAX_SPANS_PER_CONVERSATION) {
      const drop = state.spans.length - MAX_SPANS_PER_CONVERSATION;
      state.spans.splice(0, drop);
      state.openIndices = state.openIndices
        .map(i => i - drop)
        .filter(i => i >= 0);
    }
  }

  private closeOldestOpenEvent(
    state: MutableConversationState,
    t1: number,
    closeState: 'ok' | 'err',
  ): boolean {
    const idx = state.openIndices.shift();
    if (idx === undefined) return false;
    const prev = state.spans[idx];
    if (!prev || prev.state !== 'run') return false;
    state.spans[idx] = {
      ...prev,
      state: closeState,
      t1: Math.max(prev.t0, t1),
    };
    return true;
  }

  private closeOpenEvents(
    state: MutableConversationState,
    t1: number,
    closeState: 'ok' | 'err',
  ): void {
    if (state.openIndices.length === 0) return;
    for (const idx of state.openIndices) {
      const prev = state.spans[idx];
      if (!prev || prev.state !== 'run') continue;
      state.spans[idx] = {
        ...prev,
        state: closeState,
        t1: Math.max(prev.t0, t1),
      };
    }
    state.openIndices = [];
  }

  private buildSnapshot(state: MutableConversationState): SubagentTranscriptSnapshot {
    const recentTools: SubagentToolEvent[] = [];
    for (
      let i = state.spans.length - 1;
      i >= 0 && recentTools.length < MAX_RECENT_TOOLS;
      i--
    ) {
      recentTools.push(state.spans[i]!);
    }

    let currentCall: SubagentToolEvent | undefined;
    for (let i = state.openIndices.length - 1; i >= 0; i--) {
      const candidate = state.spans[state.openIndices[i]!];
      if (candidate?.state === 'run') {
        currentCall = candidate;
        break;
      }
    }
    if (!currentCall && state.spans.length > 0) {
      currentCall = state.spans[state.spans.length - 1];
    }

    const isWaitingOnOwnWork =
      currentCall?.state === 'run' && currentCall.isWaitingTool === true;

    return {
      conversationId: state.conversationId,
      ...(state.launchToolCallId !== undefined ? { launchToolCallId: state.launchToolCallId } : {}),
      ...(state.authoritativeStatus !== undefined ? { authoritativeStatus: state.authoritativeStatus } : {}),
      ...(state.firstTimestampMs !== undefined ? { firstTimestampMs: state.firstTimestampMs } : {}),
      ...(state.lastActivityMs !== undefined ? { lastActivityMs: state.lastActivityMs } : {}),
      ...(state.model !== undefined ? { model: state.model } : {}),
      ...(state.contextTokens !== undefined ? { contextTokens: state.contextTokens } : {}),
      totalTokens: state.totalTokens,
      toolCount: state.toolCount,
      ...(currentCall ? { currentCall } : {}),
      recentTools,
      spans: state.spans.slice(),
      ...(state.lastAssistantLine !== undefined ? { lastAssistantLine: state.lastAssistantLine } : {}),
      isWaitingOnOwnWork,
      revision: state.revision,
    };
  }

  private async pollJobLog(state: MutableJobLogState): Promise<boolean> {
    if (this._disposed) return false;
    let size: number;
    let mtimeMs: number;
    try {
      const st = await fs.stat(state.logPath);
      if (!st.isFile()) return false;
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      return false;
    }

    if (size === state.size && mtimeMs === state.mtimeMs) {
      return false;
    }

    const offset = Math.max(0, size - MAX_JOB_LOG_TAIL_BYTES);
    const length = size - offset;
    let nextLines: string[] = [];
    if (length > 0) {
      let buf: Buffer;
      try {
        buf = await readFileSlice(state.logPath, offset, length);
      } catch {
        return false;
      }
      if (this._disposed || this._jobLogs.get(state.logPath) !== state) {
        return false;
      }
      let text = buf.toString('utf8');
      if (offset > 0) {
        const firstNl = text.indexOf('\n');
        if (firstNl >= 0) {
          text = text.slice(firstNl + 1);
        }
      }
      const cleaned: string[] = [];
      for (const rawLine of text.split(/\r?\n/)) {
        const single = cleanTerminalLine(rawLine);
        if (single) cleaned.push(single);
      }
      nextLines = cleaned.slice(-MAX_JOB_LOG_LINES);
    }

    state.size = size;
    state.mtimeMs = mtimeMs;
    const same =
      nextLines.length === state.tailLines.length &&
      nextLines.every((l, idx) => l === state.tailLines[idx]);
    if (same) return false;
    state.tailLines = nextLines;
    return true;
  }
}

const SUBAGENT_USER_REQUEST_RE = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/**
 * Load a child conversation's full transcript (`transcript_full.jsonl`, rolled chunks,
 * or compact `transcript.jsonl`) and replay it into `TranscriptTurn[]` for in-place
 * read-only subagent viewing (aligned with Tern `view/transcript.rs`).
 */
export function loadSubagentTranscriptTurns(
  conversationId: string,
  pathOpts?: TranscriptPathOptions,
): TranscriptTurn[] {
  const lines = readHistoricalTranscriptLines(conversationId, pathOpts);
  if (lines.length === 0) return [];

  const store = new TranscriptStore();
  let turnOpen = false;
  let pendingCallIds: string[] = [];
  let syntheticSeq = 0;

  const ensureTurn = (): void => {
    if (!turnOpen) {
      store.beginUserTurn('Subagent session');
      turnOpen = true;
    }
  };

  for (const parsed of lines) {
    if (!isPlainObject(parsed)) continue;

    const type = typeof parsed['type'] === 'string' ? parsed['type'].toUpperCase() : '';
    const status = typeof parsed['status'] === 'string' ? parsed['status'].toUpperCase() : 'DONE';
    const stepIndex =
      typeof parsed['step_index'] === 'number' && Number.isFinite(parsed['step_index'])
        ? parsed['step_index']
        : ++syntheticSeq;

    if (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') {
      if (turnOpen) {
        store.finishActiveTurn('end_turn', 'done');
        turnOpen = false;
        pendingCallIds = [];
      }
      const rawContent =
        typeof parsed['content'] === 'string'
          ? parsed['content']
          : typeof parsed['message'] === 'string'
            ? parsed['message']
            : '';
      const reqMatch = SUBAGENT_USER_REQUEST_RE.exec(rawContent);
      const userText = (reqMatch ? reqMatch[1]! : rawContent).trim() || (type === 'SYSTEM_MESSAGE' ? '[system message]' : '');
      if (userText) {
        store.beginUserTurn(userText);
        turnOpen = true;
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      ensureTurn();
      const thinking = typeof parsed['thinking'] === 'string' ? parsed['thinking'] : '';
      if (thinking.trim().length > 0) {
        store.applySessionUpdate({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: thinking },
        });
      }
      const content = typeof parsed['content'] === 'string' ? parsed['content'] : '';
      if (content.length > 0) {
        store.applySessionUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: content },
        });
      }
      const calls = Array.isArray(parsed['tool_calls'])
        ? parsed['tool_calls']
        : Array.isArray(parsed['toolCalls'])
          ? parsed['toolCalls']
          : [];
      pendingCallIds = [];
      calls.forEach((rawCall, idx) => {
        if (!isPlainObject(rawCall)) return;
        const callId =
          typeof rawCall['id'] === 'string' && rawCall['id'].trim().length > 0
            ? rawCall['id'].trim()
            : `sub-${stepIndex}-${idx}`;
        const name =
          typeof rawCall['name'] === 'string' && rawCall['name'].trim().length > 0
            ? rawCall['name'].trim()
            : 'tool';
        const args = parseArgsRecord(rawCall['args'] ?? rawCall['arguments']) ?? undefined;
        store.applySessionUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: callId,
          name,
          title: name,
          status: 'in_progress',
          ...(args ? { rawInput: args } : {}),
        });
        pendingCallIds.push(callId);
      });
      continue;
    }

    if (type === 'GENERIC') {
      ensureTurn();
      const callId = pendingCallIds.shift();
      const output =
        typeof parsed['output'] === 'string'
          ? parsed['output']
          : typeof parsed['content'] === 'string'
            ? parsed['content']
            : '';
      const isFailed =
        status === 'ERROR' || status === 'INVALID' || status === 'CANCELED' || status === 'INTERRUPTED';
      if (callId) {
        store.applySessionUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: callId,
          status: isFailed ? 'failed' : 'completed',
          ...(output ? { rawOutput: { output } } : {}),
        });
      } else if (output.trim().length > 0) {
        store.applySessionUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: output },
        });
      }
    }
  }

  if (turnOpen) {
    store.finishActiveTurn('end_turn', 'done');
  }
  return [...store.turns];
}
