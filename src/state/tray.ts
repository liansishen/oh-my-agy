/**
 * Fleet Tray (`omp.tray`) & Work Tape (`omp.tape`) state model and builders.
 *
 * Aligns 1:1 with `omp`'s `modes/tray.ts` & `ui/dock/tray.tsx` wire semantics:
 * - Swarm workers map 1:1 to `AgentCard`s (`ref = "swarm:<name>"`) with inline Peek
 *   (`look: true` when task/tools/summary exist) and read-only worker detail overlay.
 * - Standalone `invoke_subagent` calls map to `AgentCard`s (`ref = "subagent:<id>"`)
 *   with live Peek tool tails (`look: true`).
 * - Background non-agent jobs map to `JobCard`s (`ref = "job:<id>"`).
 * - When all items settle (`quiet: true`), finished agents ungroup into individual
 *   cards so Tern collapses the tray into `[✓ N]` inside `omp.hud.activity`.
 */

import { AGY_MAX_CONTEXT_WINDOW_TOKENS, splitModelThoughtSuffix } from '../acp/model';
import type { SwarmBoardMessage, SwarmBoardSnapshot } from '../swarm/board';
import { formatCompactCount, normalizeCommandLookupKey } from './session_metrics';
import {
  normalizeLocalLogPath,
  type FleetTarget,
  type SubagentActivityWatcher,
  type SubagentToolEvent,
  type SubagentTranscriptSnapshot,
} from './subagent_watcher';
import type {
  BackgroundJobItem,
  BackgroundJobsSnapshot,
  SubagentEntry,
  TranscriptTurn,
} from './transcript';

export type TspTrayItem = 'agent' | 'job' | 'done';
export type TspTrayStatus = 'failed' | 'queued' | 'running' | 'done' | 'stopped';
export type TspFleetKind = 'agent' | 'job';
export type TspTapeState = 'run' | 'ok' | 'err';
export type TspTrayMain = 'idle' | 'working' | 'waiting';

export const TRAY_GLYPHS: Readonly<Record<TspTrayStatus, string>> = {
  failed: '▲',
  queued: '○',
  running: '●',
  done: '✓',
  stopped: '■',
};

export function trayTone(status: TspTrayStatus): 'accent' | 'success' | 'error' | 'muted' {
  switch (status) {
    case 'failed':
      return 'error';
    case 'running':
      return 'accent';
    case 'done':
      return 'success';
    default:
      return 'muted';
  }
}

export function isTrayItemActive(status: TspTrayStatus): boolean {
  return status === 'queued' || status === 'running';
}

/** Stable, dot-free TSP node key for cards and lanes. */
export function trayKey(identity: string): string {
  return Bun.hash(identity).toString(36);
}

/** Shorten background task IDs (`<session>/task-N` -> `task-N`) and drop raw `call_...` IDs. */
export function formatTrayJobShortId(rawId: string): string {
  const raw = rawId.replace(/^job:/, '').replace(/^transcript:/, '').trim();
  if (!raw || raw.startsWith('call_')) return '';
  const taskMatch = /\/(task-[^/]+)$/.exec(raw);
  if (taskMatch?.[1]) return taskMatch[1];
  return raw.length <= 16 ? raw : '';
}

export interface TrayDoing {
  readonly tool: string;
  readonly text: string;
  readonly added: number;
  readonly removed: number;
  readonly callFailed: boolean;
}

export interface TrayAgentItem extends TrayDoing {
  readonly item: 'agent';
  readonly source: 'swarm' | 'subagent';
  readonly key: string;
  readonly ref: string;
  readonly name: string;
  readonly status: TspTrayStatus;
  readonly aria: string;
  readonly look: boolean;
  readonly why: string;
  readonly acted: number;
  readonly waiting: boolean;
  readonly unread: number;
  readonly type: string;
  readonly model: string;
  readonly tools: number | undefined;
  readonly stats: string;
  readonly start: number;
  readonly duration: number | undefined;
  readonly openable: boolean;
  readonly conversationId?: string;
  readonly task?: string;
}

export interface TrayJobItem {
  readonly item: 'job';
  readonly key: string;
  readonly ref: string;
  readonly name: string;
  readonly status: TspTrayStatus;
  readonly aria: string;
  readonly look: boolean;
  readonly start: number;
  readonly duration: number | undefined;
  readonly output: string;
  readonly command: string;
  readonly why: string;
}

export interface TrayDoneEntry {
  readonly id: string;
  readonly name: string;
  readonly status: 'done' | 'failed' | 'stopped';
  readonly meta: string;
  readonly line: string;
  readonly openable: boolean;
  readonly source: 'swarm' | 'subagent';
  readonly conversationId?: string;
}

export interface TrayDoneItem {
  readonly item: 'done';
  readonly key: string;
  readonly ref: 'done';
  readonly name: string;
  readonly status: 'done';
  readonly aria: string;
  readonly look: true;
  readonly count: number;
  readonly names: string;
  readonly entries: readonly TrayDoneEntry[];
}

export type TrayItem = TrayAgentItem | TrayJobItem | TrayDoneItem;

export interface TrayEvent {
  readonly tool: string;
  readonly text: string;
  readonly state: 'ok' | 'err' | 'run';
  readonly age: number | undefined;
}

export interface TrayAgentDetail {
  readonly task: string;
  readonly tail: readonly TrayEvent[];
}

export interface TapeSpan {
  readonly t0: number;
  readonly t1: number | undefined;
  readonly state: TspTapeState;
  readonly label: string;
  readonly target: FleetTarget | undefined;
  readonly tool: string | undefined;
}

export interface TapeLane {
  readonly ref: string;
  readonly name: string;
  readonly kind: TspFleetKind;
  readonly status: TspTrayStatus;
  readonly meta: string;
  readonly spans: readonly TapeSpan[];
}

export interface TapeView {
  readonly start: number;
  readonly now: number;
  readonly lanes: readonly TapeLane[];
}

export interface TrayViewSnapshot {
  readonly items: readonly TrayItem[];
  readonly quiet: boolean;
  readonly main: TspTrayMain | undefined;
  readonly caption: string | undefined;
  readonly focusSeq: number;
  readonly peekRef: string | undefined;
  readonly peekDetail: TrayAgentDetail | undefined;
  readonly revisionKey: string;
}

export interface TrayBuildInput {
  readonly swarmSnapshot: SwarmBoardSnapshot | null;
  readonly turns: readonly TranscriptTurn[];
  readonly jobs: BackgroundJobsSnapshot;
  readonly isStreaming: boolean;
  readonly mainModelId?: string;
  readonly mainUsageSize?: number;
  readonly watcher?: SubagentActivityWatcher;
  readonly jobLogPaths?: ReadonlyMap<string, string>;
  readonly commandSummaries?: ReadonlyMap<string, string>;
  readonly now: number;
}

interface RememberedAgentTiming {
  live: boolean;
  start: number;
  acted: number;
  duration: number | undefined;
  authoritativeEnd?: number;
}

export class TrayMemory {
  readonly dismissed = new Set<string>();
  readonly archived = new Set<string>();
  readonly places = new Map<string, { at: number; seq: number }>();
  readonly settled = new Map<string, 'done' | 'failed' | 'stopped'>();
  readonly agents = new Map<string, RememberedAgentTiming>();
  previousItems: readonly TrayItem[] = [];
  doneEntries: readonly TrayDoneEntry[] | undefined;
  focusSeq = 0;
  peekRef: string | undefined;
  wasQuiet = true;
  #seq = 0;

  place(id: string, at: number): { at: number; seq: number } {
    let entry = this.places.get(id);
    if (!entry) {
      entry = { at, seq: this.#seq++ };
      this.places.set(id, entry);
    }
    return entry;
  }

  bumpFocus(): number {
    this.focusSeq += 1;
    return this.focusSeq;
  }

  reset(): void {
    this.dismissed.clear();
    this.archived.clear();
    this.places.clear();
    this.settled.clear();
    this.agents.clear();
    this.previousItems = [];
    this.doneEntries = undefined;
    this.focusSeq = 0;
    this.peekRef = undefined;
    this.wasQuiet = true;
    this.#seq = 0;
  }
}

const TRAY_DONE_NAMES = 3;
const TRAY_DONE_LIST_LIMIT = 50;
const TRAY_ACTIVE_SWARM_LIMIT = 12;
const TRAY_QUIET_CARD_LIMIT = 48;
const TRAY_SETTLED_JOBS_LIMIT = 8;
const TRAY_CALL_ELAPSED_MIN_MS = 5000;
const TRAY_TAIL_LIMIT = 5;
const JOB_LOG_PATH_RE = /\bTask\s+logs\s+are\s+available\s+at:\s*([^\r\n]+)/i;
const LOG_LINE_PATH_RE = /^Log:\s*(file:\/\/[^\r\n]+|\/[^\r\n]+)/im;
const SWARM_PREFIX_TAG_RE = /^(?:@[a-zA-Z0-9_-]+[:,]?|\[[a-zA-Z0-9_-]+\])\s*/;

function cleanSwarmBoardText(raw: string | undefined, maxLen: number): string {
  if (!raw) return '';
  let trimmed = raw.trim();
  while (SWARM_PREFIX_TAG_RE.test(trimmed)) {
    const next = trimmed.replace(SWARM_PREFIX_TAG_RE, '').trimStart();
    if (next === trimmed) break;
    trimmed = next;
  }
  return collapseSingleLine(trimmed, maxLen);
}

const URGENCY: Readonly<Record<TspTrayStatus, number>> = {
  failed: 0,
  running: 1,
  queued: 1,
  done: 2,
  stopped: 3,
};

const WAITING_TOOL_NAMES = new Set([
  'swarm',
  'swarm_wait',
  'invoke_subagent',
  'subagent',
  'schedule',
  'wait',
  'vibe_wait',
]);

function collapseSingleLine(text: string | undefined, maxLen = 72): string {
  if (!text) return '';
  const single = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

const AGY_META_LINE_RE =
  /^(?:Created\s+At|Completed\s+At|Task\s+logs\s+are\s+available\s+at|Task\s+Description|Command\s+output|Log\s+output)\s*:|^Log\s*:\s*(?:file:\/\/|\/)|^Tool\s+is\s+running\s+as\s+a\s+background\s+task\b/i;

function isAgyMetadataLine(line: string): boolean {
  return AGY_META_LINE_RE.test(line.trim());
}

function firstMeaningfulLine(text: string | undefined): string {
  if (!text) return '';
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    if (trimmed && !isAgyMetadataLine(trimmed)) return trimmed;
  }
  return '';
}

function plainDoing(text: string): TrayDoing {
  return { tool: '', text, added: 0, removed: 0, callFailed: false };
}

function doingFromToolEvent(ev: SubagentToolEvent): TrayDoing {
  return {
    tool: ev.verb,
    text: ev.subject,
    added: ev.added ?? 0,
    removed: ev.removed ?? 0,
    callFailed: ev.state === 'err',
  };
}

export function trayDoingText(doing: TrayDoing): string {
  const callPart = doing.tool
    ? doing.text
      ? `${doing.tool} ${doing.text}`
      : doing.tool
    : doing.text;
  if (doing.callFailed) {
    return callPart ? `${callPart} failed` : 'failed';
  }
  const diffs: string[] = [];
  if (doing.added > 0) diffs.push(`+${doing.added}`);
  if (doing.removed > 0) diffs.push(`−${doing.removed}`);
  const outcome = diffs.join(' ');
  return [callPart, outcome].filter(Boolean).join(' ');
}

export function formatTrayDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function formatTrayModelLabel(rawModel: string | undefined): string {
  if (!rawModel) return '';
  const trimmed = rawModel.trim();
  if (!trimmed) return '';
  const split = splitModelThoughtSuffix(trimmed);
  if (split) {
    const base = split.baseModelId.replace(/-agy$/i, '');
    return `${base} · ${split.thoughtLevel}`;
  }
  return trimmed.replace(/-agy$/i, '');
}

function inferKnownContextWindow(modelId: string | undefined): number | undefined {
  if (!modelId) return undefined;
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;
  const base = splitModelThoughtSuffix(trimmed)?.baseModelId ?? trimmed;
  if (/^gemini-(?:2\.5|4|[0-9]+)|^gemini-pro/i.test(base)) {
    return AGY_MAX_CONTEXT_WINDOW_TOKENS;
  }
  if (/^claude-/i.test(base)) {
    return 200_000;
  }
  if (/^(?:gpt-|o[134](?:-|$))/i.test(base)) {
    return 200_000;
  }
  return undefined;
}

export function formatTrayAgentStats(
  snap: SubagentTranscriptSnapshot | undefined,
  mainModelId: string | undefined,
  mainUsageSize: number | undefined,
): string {
  if (!snap) return '';
  if (snap.contextTokens !== undefined && snap.contextTokens > 0) {
    let windowSize: number | undefined;
    if (mainUsageSize && mainUsageSize > 0) {
      const snapBase = snap.model
        ? (splitModelThoughtSuffix(snap.model)?.baseModelId ?? snap.model).toLowerCase()
        : undefined;
      const mainBase = mainModelId
        ? (splitModelThoughtSuffix(mainModelId)?.baseModelId ?? mainModelId).toLowerCase()
        : undefined;
      if (!snapBase || (mainBase && snapBase === mainBase)) {
        windowSize = mainUsageSize;
      }
    }
    if (!windowSize) {
      windowSize = inferKnownContextWindow(snap.model);
    }
    if (windowSize && windowSize > 0) {
      const pct = Math.min(100, Math.round((snap.contextTokens / windowSize) * 100));
      return `${pct}%`;
    }
    return `${formatCompactCount(snap.contextTokens)} tok`;
  }
  if (snap.totalTokens > 0) {
    return `${formatCompactCount(snap.totalTokens)} tok`;
  }
  return '';
}

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

function rememberAgentTiming(
  memory: TrayMemory,
  key: string,
  status: TspTrayStatus,
  hintStart: number,
  hintEnd: number | undefined,
  currentToolT0: number | undefined,
  now: number,
): RememberedAgentTiming {
  const live = isTrayItemActive(status);
  let entry = memory.agents.get(key);
  if (!entry) {
    const start = Math.min(now, hintStart);
    const settledAt = hintEnd ?? now;
    entry = {
      live,
      start,
      acted: live ? (currentToolT0 ?? start) : settledAt,
      duration: live ? undefined : Math.max(0, settledAt - start),
      ...( !live && hintEnd !== undefined ? { authoritativeEnd: hintEnd } : {} ),
    };
    memory.agents.set(key, entry);
  } else {
    if (hintStart < entry.start) {
      entry.start = hintStart;
    }
    if (live && !entry.live) {
      entry.live = true;
      entry.duration = undefined;
      entry.authoritativeEnd = undefined;
      entry.acted = Math.max(entry.acted, currentToolT0 ?? now);
    } else if (!live && entry.live) {
      const settledAt = hintEnd ?? now;
      entry.live = false;
      entry.acted = Math.max(entry.acted, settledAt);
      entry.duration = Math.max(0, settledAt - entry.start);
      entry.authoritativeEnd = hintEnd;
    } else if (!live && hintEnd !== undefined && entry.authoritativeEnd !== hintEnd) {
      entry.authoritativeEnd = hintEnd;
      entry.duration = Math.max(0, hintEnd - entry.start);
      entry.acted = Math.max(entry.acted, hintEnd);
    }
  }
  if (live && currentToolT0 !== undefined && currentToolT0 > entry.acted) {
    entry.acted = currentToolT0;
  }
  return entry;
}

function computeTrayMainState(
  turns: readonly TranscriptTurn[],
  isStreaming: boolean,
): TspTrayMain {
  if (!isStreaming) return 'idle';
  const activeTurn = turns[turns.length - 1];
  if (!activeTurn || activeTurn.status !== 'streaming') return 'working';

  const runningTools = activeTurn.toolCalls.filter(
    t =>
      (t.status === 'running' || t.status === 'pending') &&
      t.endedAt === undefined &&
      !t.backgroundRunning,
  );
  if (runningTools.length === 0) return 'working';

  for (const tool of runningTools) {
    const raw = (tool.rawName ?? tool.displayName ?? '')
      .trim()
      .toLowerCase()
      .replace(/^default_api:/, '');
    if (!WAITING_TOOL_NAMES.has(raw)) {
      return 'working';
    }
  }
  return 'waiting';
}

export function formatTrayCaption(items: readonly TrayItem[]): string | undefined {
  let liveAgents = 0;
  let liveJobs = 0;
  let failedAgents = 0;
  let failedJobs = 0;
  let settledAgents = 0;
  let settledJobs = 0;
  for (const item of items) {
    if (item.item === 'agent') {
      if (isTrayItemActive(item.status)) liveAgents += 1;
      else if (item.status === 'failed') failedAgents += 1;
      else settledAgents += 1;
    } else if (item.item === 'job') {
      if (isTrayItemActive(item.status)) liveJobs += 1;
      else if (item.status === 'failed') failedJobs += 1;
      else settledJobs += 1;
    }
  }
  const formatUnit = (count: number, noun: string) =>
    `${count} ${noun}${count === 1 ? '' : 's'}`;
  const parts = (agents: number, jobs: number) =>
    [agents > 0 ? formatUnit(agents, 'agent') : '', jobs > 0 ? formatUnit(jobs, 'job') : '']
      .filter(Boolean)
      .join(', ');

  if (liveAgents + liveJobs > 0) {
    return `${parts(liveAgents, liveJobs)} in the background`;
  }
  if (failedAgents + failedJobs > 0) {
    return `${parts(failedAgents, failedJobs)} failed`;
  }
  if (settledAgents + settledJobs > 0) {
    return `${parts(settledAgents, settledJobs)} finished`;
  }
  return undefined;
}

function mapSubagentStatus(rawStatus: SubagentEntry['status']): TspTrayStatus {
  switch (rawStatus) {
    case 'pending':
      return 'queued';
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'aborted':
      return 'stopped';
    case 'done':
    case 'idle':
    case 'parked':
    default:
      return 'done';
  }
}

function mapJobStatus(job: BackgroundJobItem): TspTrayStatus {
  switch (job.status) {
    case 'running':
      return 'running';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'stopped';
  }
}

export function extractJobLogPath(
  job: BackgroundJobItem,
  jobLogPaths?: ReadonlyMap<string, string>,
): string | undefined {
  const fromMap =
    (job.taskId ? jobLogPaths?.get(job.taskId) : undefined) ??
    jobLogPaths?.get(job.id) ??
    jobLogPaths?.get(job.toolCallId);
  if (fromMap) return normalizeLocalLogPath(fromMap);
  const match = JOB_LOG_PATH_RE.exec(job.outputText) ?? LOG_LINE_PATH_RE.exec(job.outputText);
  return normalizeLocalLogPath(match?.[1]);
}

function sanitizeOutputLines(text: string, maxLines: number): string {
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    if (cleaned && !isAgyMetadataLine(cleaned)) {
      lines.push(collapseSingleLine(cleaned, 100));
    }
  }
  return lines.slice(-maxLines).join('\n');
}

function buildAgentDetail(
  item: TrayAgentItem,
  snap: SubagentTranscriptSnapshot | undefined,
  now: number,
): TrayAgentDetail {
  const task = collapseSingleLine(item.task, 160);
  if (!snap || snap.spans.length === 0) {
    return { task, tail: [] };
  }
  const recentChronological = snap.recentTools.slice(0, TRAY_TAIL_LIMIT).reverse();
  const tail: TrayEvent[] = recentChronological.map(ev => {
    const isRun = ev.state === 'run';
    const age = isRun ? now - ev.t0 : undefined;
    return {
      tool: ev.verb,
      text: ev.subject,
      state: ev.state,
      age: age !== undefined && age > TRAY_CALL_ELAPSED_MIN_MS ? age : undefined,
    };
  });
  return { task, tail };
}

function sameFace(a: object, b: object): boolean {
  if (a === b) return true;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  let count = 0;
  for (const key in x) {
    if (x[key] !== y[key]) return false;
    count += 1;
  }
  for (const _ in y) count -= 1;
  return count === 0;
}

function keepStableFaces(
  previous: readonly TrayItem[],
  next: TrayItem[],
): readonly TrayItem[] {
  const byKey = new Map<string, TrayItem>();
  for (const item of previous) {
    byKey.set(item.key, item);
  }
  let unchanged = previous.length === next.length;
  for (let i = 0; i < next.length; i++) {
    const prev = byKey.get(next[i]!.key);
    const cur = next[i]!;
    if (
      prev &&
      prev.item !== 'done' &&
      cur.item !== 'done' &&
      sameFace(prev, cur)
    ) {
      next[i] = prev;
    } else if (
      prev &&
      prev.item === 'done' &&
      cur.item === 'done' &&
      prev.name === cur.name &&
      prev.count === cur.count &&
      prev.names === cur.names &&
      prev.entries === cur.entries
    ) {
      next[i] = prev;
    }
    if (next[i] !== previous[i]) {
      unchanged = false;
    }
  }
  return unchanged ? previous : next;
}

function toDoneEntry(item: TrayAgentItem): TrayDoneEntry {
  const status: 'done' | 'failed' | 'stopped' =
    item.status === 'failed'
      ? 'failed'
      : item.status === 'stopped'
        ? 'stopped'
        : 'done';
  const metaParts: string[] = [];
  if (item.model) metaParts.push(item.model);
  if (item.duration !== undefined && item.duration > 0) {
    metaParts.push(formatTrayDuration(item.duration));
  }
  if (item.tools !== undefined && item.tools > 0) {
    metaParts.push(`${item.tools} ${item.tools === 1 ? 'tool' : 'tools'}`);
  }
  const line = item.status === 'failed' && item.why ? item.why : item.text;
  return {
    id: item.ref,
    name: item.name,
    status,
    meta: metaParts.join(' · '),
    line,
    openable: item.openable,
    source: item.source,
    ...(item.conversationId ? { conversationId: item.conversationId } : {}),
  };
}

function buildDoneCard(
  agents: readonly TrayAgentItem[],
  memory: TrayMemory,
  more: boolean,
): TrayDoneItem | undefined {
  if (agents.length === 0) {
    memory.doneEntries = undefined;
    return undefined;
  }
  const newest = agents.slice().reverse();
  const entries = newest.slice(0, TRAY_DONE_LIST_LIMIT).map(toDoneEntry);
  const prevEntries = memory.doneEntries;
  const entriesSame =
    prevEntries !== undefined &&
    prevEntries.length === entries.length &&
    prevEntries.every((e, idx) => sameFace(e, entries[idx]!));
  if (!entriesSame) {
    memory.doneEntries = entries;
  }
  const names = newest.map(a => a.name);
  const shown = names.slice(0, TRAY_DONE_NAMES).join(', ');
  const summary =
    names.length > TRAY_DONE_NAMES
      ? `${shown} +${names.length - TRAY_DONE_NAMES}`
      : shown;
  const name = more ? `${agents.length} more done` : `${agents.length} done`;
  return {
    item: 'done',
    key: 'done',
    ref: 'done',
    name,
    status: 'done',
    aria: `${name}, finished, ${summary}`,
    look: true,
    count: agents.length,
    names: summary,
    entries: memory.doneEntries!,
  };
}

function buildRevisionKey(
  items: readonly TrayItem[],
  quiet: boolean,
  main: TspTrayMain | undefined,
  caption: string | undefined,
  focusSeq: number,
  peekRef: string | undefined,
  peekDetail: TrayAgentDetail | undefined,
): string {
  const itemKeys = items.map(item => {
    if (item.item === 'agent') {
      return [
        item.key,
        item.status,
        item.waiting ? 1 : 0,
        item.unread,
        item.tool,
        item.text,
        item.added,
        item.removed,
        item.callFailed ? 1 : 0,
        item.why,
        item.model,
        item.tools ?? '',
        item.stats,
        item.duration ?? '',
      ].join('|');
    }
    if (item.item === 'job') {
      return [
        item.key,
        item.status,
        item.name,
        item.duration ?? '',
        item.output,
        item.why,
      ].join('|');
    }
    return [item.key, item.name, item.count, item.names].join('|');
  });
  const tailKey = peekDetail
    ? `${peekDetail.task}:${peekDetail.tail
        .map(t => `${t.tool}:${t.text}:${t.state}:${t.age !== undefined ? 1 : 0}`)
        .join(',')}`
    : '';
  return [
    quiet ? 'Q' : 'L',
    main ?? '',
    caption ?? '',
    focusSeq,
    peekRef ?? '',
    tailKey,
    ...itemKeys,
  ].join('~');
}

export function buildTraySnapshot(
  input: TrayBuildInput,
  memory: TrayMemory,
): TrayViewSnapshot {
  const {
    swarmSnapshot,
    turns,
    jobs,
    isStreaming,
    mainModelId,
    mainUsageSize,
    watcher,
    jobLogPaths,
    commandSummaries,
    now,
  } = input;

  const swarmConversationIds = new Set<string>();
  const workers = swarmSnapshot
    ? swarmSnapshot.members.filter(
        m => m.role !== 'coordinator' && m.name !== 'coordinator',
      )
    : [];
  const isSwarmActive = workers.some(m => m.status === 'working');
  const latestMsgByAgent = new Map<string, SwarmBoardMessage>();
  const briefByAgent = new Map<string, string>();
  if (swarmSnapshot) {
    for (const msg of swarmSnapshot.messages) {
      latestMsgByAgent.set(msg.agent, msg);
      if (msg.agent === 'coordinator') {
        for (const target of msg.mentions) {
          if (target === 'all' || briefByAgent.has(target)) continue;
          const cleaned = cleanSwarmBoardText(msg.text || msg.summary, 200);
          if (cleaned) briefByAgent.set(target, cleaned);
        }
      }
    }
    for (const member of workers) {
      if (member.conversationId) {
        swarmConversationIds.add(member.conversationId);
      }
    }
  }

  // Merge standalone subagents (`invoke_subagent`) upfront so wave transition sees active work.
  const mergedSubagents = new Map<
    string,
    {
      readonly dedupKey: string;
      readonly name: string;
      readonly status: TspTrayStatus;
      readonly startedAt: number;
      readonly endedAt?: number;
      readonly agentType?: string;
      readonly model?: string;
      readonly task?: string;
      readonly outputPreview?: string;
      readonly conversationId?: string;
      readonly replayed?: boolean;
    }
  >();

  for (const turn of turns) {
    for (const ag of turn.agents) {
      if (ag.kind !== 'subagent') continue;
      if (ag.conversationId && swarmConversationIds.has(ag.conversationId)) continue;
      const dedupKey = ag.conversationId ?? ag.id;
      mergedSubagents.set(dedupKey, {
        dedupKey,
        name: ag.name,
        status: mapSubagentStatus(ag.status),
        startedAt: ag.startedAt,
        ...(ag.endedAt !== undefined ? { endedAt: ag.endedAt } : {}),
        ...(ag.agentType ? { agentType: ag.agentType } : {}),
        ...(ag.model ? { model: ag.model } : {}),
        ...(ag.task ? { task: ag.task } : {}),
        ...(ag.outputPreview ? { outputPreview: ag.outputPreview } : {}),
        ...(ag.conversationId ? { conversationId: ag.conversationId } : {}),
        ...(turn.replayed ? { replayed: true } : {}),
      });
    }
  }

  for (const job of jobs.all) {
    if (job.agentKind !== 'subagent') continue;
    if (job.conversationId && swarmConversationIds.has(job.conversationId)) continue;
    const dedupKey = job.conversationId ?? job.id;
    const prev = mergedSubagents.get(dedupKey);
    const jobMappedStatus: TspTrayStatus =
      job.status === 'running'
        ? 'running'
        : job.status === 'failed'
          ? 'failed'
          : job.status === 'cancelled'
            ? 'stopped'
            : 'done';
    const replayed = prev
      ? Boolean(prev.replayed && job.replayed !== false)
      : Boolean(job.replayed);
    mergedSubagents.set(dedupKey, {
      dedupKey,
      name: prev?.name ?? (job.title || job.label),
      status: job.status === 'running' ? 'running' : (prev?.status ?? jobMappedStatus),
      startedAt: prev ? Math.min(prev.startedAt, job.startedAt) : job.startedAt,
      ...(job.endedAt !== undefined
        ? { endedAt: job.endedAt }
        : prev?.endedAt !== undefined
          ? { endedAt: prev.endedAt }
          : {}),
      ...(prev?.agentType || job.agentType
        ? { agentType: prev?.agentType ?? job.agentType }
        : {}),
      ...(prev?.model || job.model ? { model: prev?.model ?? job.model } : {}),
      ...(prev?.task || job.title ? { task: prev?.task ?? job.title } : {}),
      ...(prev?.outputPreview || job.outputText
        ? { outputPreview: prev?.outputPreview || job.outputText }
        : {}),
      ...(job.conversationId || prev?.conversationId
        ? { conversationId: job.conversationId ?? prev?.conversationId }
        : {}),
      ...(replayed ? { replayed: true } : {}),
    });
  }

  const nonAgentJobs = jobs.all
    .filter(
      j =>
        j.agentId === undefined &&
        j.isDetached === true &&
        j.status !== 'cancelled' &&
        !(j.replayed && j.status !== 'running'),
    )
    .slice()
    .sort((a, b) => a.startedAt - b.startedAt);

  // Detect live work across Swarm, standalone subagents, and detached jobs to isolate new waves.
  const activeCandidateRefs = new Set<string>();
  let hasCandidateLiveWork = isSwarmActive;
  if (swarmSnapshot) {
    for (const member of workers) {
      const latestMsg = latestMsgByAgent.get(member.name);
      const hasBlocked =
        latestMsg?.badges.some(
          b => b.tag === 'blocked' || b.tag === 'error' || b.tag === 'failed',
        ) ?? false;
      const hasDone = latestMsg?.badges.some(b => b.tag === 'done') ?? false;
      const isLiveWorker =
        member.status === 'working' ||
        (member.status === 'waiting' && isSwarmActive && !hasDone);
      const isFailedWorker = member.status === 'waiting' && hasBlocked;
      if (isLiveWorker) {
        activeCandidateRefs.add(`swarm:${member.name}`);
        hasCandidateLiveWork = true;
      } else if (isFailedWorker) {
        hasCandidateLiveWork = true;
      }
    }
  }
  for (const sub of mergedSubagents.values()) {
    if (sub.replayed && !isTrayItemActive(sub.status)) continue;
    const ref = `subagent:${sub.dedupKey}`;
    if (isTrayItemActive(sub.status)) {
      activeCandidateRefs.add(ref);
      hasCandidateLiveWork = true;
    } else if (
      sub.status === 'failed' &&
      !memory.dismissed.has(ref) &&
      !memory.archived.has(ref)
    ) {
      hasCandidateLiveWork = true;
    }
  }
  for (const job of nonAgentJobs) {
    const ref = `job:${job.id}`;
    const st = mapJobStatus(job);
    if (isTrayItemActive(st)) {
      activeCandidateRefs.add(ref);
      hasCandidateLiveWork = true;
    } else if (
      st === 'failed' &&
      !memory.dismissed.has(ref) &&
      !memory.archived.has(ref)
    ) {
      hasCandidateLiveWork = true;
    }
  }

  if (hasCandidateLiveWork && memory.wasQuiet) {
    for (const prevRef of memory.settled.keys()) {
      if (!activeCandidateRefs.has(prevRef)) {
        memory.archived.add(prevRef);
      }
    }
    memory.settled.clear();
    memory.wasQuiet = false;
  }

  const agentCards: TrayAgentItem[] = [];

  // 1. Swarm workers (excluding coordinator)
  if (swarmSnapshot) {
    const swarmCreatedAtMs = parseTimestampMs(swarmSnapshot.meta.createdAt) ?? now;

    for (const member of workers) {
      const snap = member.conversationId
        ? watcher?.getSnapshot(member.conversationId)
        : undefined;
      const latestMsg = latestMsgByAgent.get(member.name);
      const latestMsgSummary = cleanSwarmBoardText(latestMsg?.summary, 100);
      const hasDoneBadge = latestMsg?.badges.some(b => b.tag === 'done') ?? false;
      const hasBlockedOrErrorBadge =
        latestMsg?.badges.some(
          b => b.tag === 'blocked' || b.tag === 'error' || b.tag === 'failed',
        ) ?? false;

      let status: TspTrayStatus;
      let waiting = false;
      let why = '';
      if (member.status === 'working') {
        status = 'running';
        waiting = Boolean(snap?.isWaitingOnOwnWork);
      } else if (member.status === 'waiting') {
        if (hasBlockedOrErrorBadge) {
          status = 'failed';
          why = latestMsgSummary;
        } else if (!isSwarmActive || hasDoneBadge) {
          status = 'done';
        } else {
          status = 'running';
          waiting = true;
        }
      } else {
        // stopped or killed
        status = hasDoneBadge ? 'done' : 'stopped';
      }

      const ref = `swarm:${member.name}`;
      const key = `agent:${ref}`;
      if (isTrayItemActive(status) || status === 'failed') {
        memory.dismissed.delete(ref);
        memory.archived.delete(ref);
      } else if (memory.archived.has(ref)) {
        continue;
      }

      const hintStart = snap?.firstTimestampMs ?? swarmCreatedAtMs;
      const msgTimeMs = parseTimestampMs(latestMsg?.time);
      const hintEnd = isTrayItemActive(status)
        ? undefined
        : (snap?.lastActivityMs ?? msgTimeMs);
      const timing = rememberAgentTiming(
        memory,
        key,
        status,
        hintStart,
        hintEnd,
        snap?.currentCall?.t0,
        now,
      );
      memory.place(ref, timing.start);

      const unread =
        !member.killed && member.lastReadSeq !== undefined
          ? Math.max(0, swarmSnapshot.latestSeq - member.lastReadSeq)
          : 0;

      const swarmTask =
        collapseSingleLine(swarmSnapshot.plan?.tasks[member.name], 200) ||
        briefByAgent.get(member.name) ||
        cleanSwarmBoardText(latestMsg?.summary, 160);

      let doing: TrayDoing;
      if (status === 'running' && !waiting) {
        doing = snap?.currentCall
          ? doingFromToolEvent(snap.currentCall)
          : plainDoing('Working');
      } else if (status === 'running' && waiting) {
        doing = plainDoing(
          collapseSingleLine(latestMsgSummary, 72) || 'Waiting on board',
        );
      } else if (status === 'done') {
        doing = plainDoing(
          collapseSingleLine(latestMsgSummary, 72) ||
            snap?.lastAssistantLine ||
            'Done',
        );
      } else if (status === 'failed') {
        doing = plainDoing(collapseSingleLine(why, 72) || 'Blocked');
      } else {
        doing = plainDoing(
          collapseSingleLine(latestMsgSummary, 72) || 'Stopped',
        );
      }

      const tools = snap && snap.toolCount > 0 ? snap.toolCount : undefined;
      const model = formatTrayModelLabel(snap?.model || member.model);
      const stats = formatTrayAgentStats(snap, mainModelId, mainUsageSize);
      const type = member.role && member.role !== 'worker' ? member.role : '';
      const look = Boolean(
        (snap && snap.recentTools.length > 0) ||
          swarmTask ||
          latestMsg?.summary,
      );
      const aria = [
        member.name,
        type,
        waiting ? 'waiting' : status,
        trayDoingText(doing),
        tools !== undefined ? `${tools} tools` : '',
      ]
        .filter(Boolean)
        .join(', ');

      agentCards.push({
        item: 'agent',
        source: 'swarm',
        key,
        ref,
        name: member.name,
        status,
        aria,
        look,
        why,
        acted: timing.acted,
        waiting,
        unread,
        ...doing,
        type,
        model,
        tools,
        stats,
        start: timing.start,
        duration: timing.duration,
        openable: true,
        ...(member.conversationId ? { conversationId: member.conversationId } : {}),
        ...(swarmTask ? { task: swarmTask } : {}),
      });
    }
  }

  // 2. Standalone subagents (`invoke_subagent`)
  for (const sub of mergedSubagents.values()) {
    if (sub.replayed && !isTrayItemActive(sub.status)) {
      continue;
    }
    const ref = `subagent:${sub.dedupKey}`;
    const key = `agent:${ref}`;
    if (isTrayItemActive(sub.status)) {
      memory.dismissed.delete(ref);
      memory.archived.delete(ref);
    } else if (memory.archived.has(ref)) {
      continue;
    }
    const snap = sub.conversationId
      ? watcher?.getSnapshot(sub.conversationId)
      : undefined;

    const hintStart = snap?.firstTimestampMs ?? sub.startedAt;
    const hintEnd = isTrayItemActive(sub.status)
      ? undefined
      : (sub.endedAt ?? snap?.lastActivityMs);
    const timing = rememberAgentTiming(
      memory,
      key,
      sub.status,
      hintStart,
      hintEnd,
      snap?.currentCall?.t0,
      now,
    );
    memory.place(ref, timing.start);

    const taskShort = collapseSingleLine(sub.task, 72);
    const outputShort = collapseSingleLine(sub.outputPreview, 72);
    let doing: TrayDoing;
    let why = '';
    if (sub.status === 'queued') {
      doing = plainDoing('Queued');
    } else if (sub.status === 'running') {
      doing = snap?.currentCall
        ? doingFromToolEvent(snap.currentCall)
        : plainDoing(taskShort || 'Thinking');
    } else if (sub.status === 'done') {
      doing = plainDoing(snap?.lastAssistantLine || outputShort || taskShort || 'Done');
    } else if (sub.status === 'failed') {
      why = collapseSingleLine(firstMeaningfulLine(sub.outputPreview), 100);
      doing = plainDoing(why || 'Failed');
    } else {
      doing = plainDoing(outputShort || 'Stopped');
    }

    const tools = snap && snap.toolCount > 0 ? snap.toolCount : undefined;
    const rawSubModel =
      snap?.model ||
      (sub.model && sub.model.toLowerCase() !== 'inherit' ? sub.model : undefined);
    const model = formatTrayModelLabel(rawSubModel);
    const stats = formatTrayAgentStats(snap, mainModelId, mainUsageSize);
    const type =
      sub.agentType && sub.agentType.toLowerCase() !== sub.name.toLowerCase()
        ? sub.agentType
        : '';
    const look =
      Boolean(snap && snap.recentTools.length > 0) ||
      Boolean(taskShort && taskShort !== doing.text);
    const aria = [
      sub.name,
      type,
      sub.status,
      trayDoingText(doing),
      tools !== undefined ? `${tools} tools` : '',
    ]
      .filter(Boolean)
      .join(', ');

    agentCards.push({
      item: 'agent',
      source: 'subagent',
      key,
      ref,
      name: collapseSingleLine(sub.name, 40) || 'subagent',
      status: sub.status,
      aria,
      look,
      why,
      acted: timing.acted,
      waiting: false,
      unread: 0,
      ...doing,
      type,
      model,
      tools,
      stats,
      start: timing.start,
      duration: timing.duration,
      openable: true,
      ...(sub.conversationId ? { conversationId: sub.conversationId } : {}),
      ...(sub.task ? { task: sub.task } : {}),
    });
  }

  // Sort agents deterministically by pinned spawn/first-seen place
  agentCards.sort((a, b) => {
    const pa = memory.place(a.ref, a.start);
    const pb = memory.place(b.ref, b.start);
    return pa.at - pb.at || pa.seq - pb.seq;
  });

  // 3. Real detached / asynchronous non-agent jobs (exclude completed synchronous bash history & settled replayed items)
  const jobCards: TrayJobItem[] = [];
  const settledJobsNewest = nonAgentJobs
    .filter(j => {
      const ref = `job:${j.id}`;
      const st = mapJobStatus(j);
      return (
        !isTrayItemActive(st) &&
        st !== 'failed' &&
        !memory.dismissed.has(ref) &&
        !memory.archived.has(ref)
      );
    })
    .slice()
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) || b.startedAt - a.startedAt);
  const keptSettledJobIds = new Set(
    settledJobsNewest.slice(0, TRAY_SETTLED_JOBS_LIMIT).map(j => j.id),
  );

  for (const job of nonAgentJobs) {
    const ref = `job:${job.id}`;
    const key = `job:${ref}`;
    const status = mapJobStatus(job);
    if (isTrayItemActive(status)) {
      memory.dismissed.delete(ref);
      memory.archived.delete(ref);
    } else {
      if (memory.dismissed.has(ref) || memory.archived.has(ref)) continue;
      if (status !== 'failed' && !keptSettledJobIds.has(job.id)) continue;
    }

    const logPath = extractJobLogPath(job, jobLogPaths);
    const logTail = logPath ? watcher?.getJobLogTail(logPath) : undefined;
    const output =
      logTail && logTail.length > 0
        ? logTail.join('\n')
        : sanitizeOutputLines(job.outputText, 4);
    const rawTitle =
      job.title && !/^(?:run_command|bash|shell|exec)$/i.test(job.title.trim())
        ? job.title
        : undefined;
    const summaryFromCommand = job.command
      ? commandSummaries?.get(normalizeCommandLookupKey(job.command))
      : undefined;
    const name = collapseSingleLine(rawTitle ?? summaryFromCommand ?? job.label, 40) || job.type;
    const command = collapseSingleLine(job.command, 100);
    const lastLine = output ? output.slice(output.lastIndexOf('\n') + 1) : '';
    const why =
      status === 'failed'
        ? collapseSingleLine(firstMeaningfulLine(job.outputText) || lastLine, 100)
        : '';
    const duration =
      job.endedAt !== undefined
        ? Math.max(0, job.endedAt - job.startedAt)
        : job.tookMs;
    const look =
      output.split('\n').filter(Boolean).length > 2 ||
      (command !== '' && command !== name);
    const aria = [name, status, lastLine].filter(Boolean).join(', ');

    jobCards.push({
      item: 'job',
      key,
      ref,
      name,
      status,
      aria,
      look,
      start: job.startedAt,
      duration,
      output,
      command: command === name ? '' : command,
      why,
    });
  }

  // 4. Grouping, urgency sort, quiet convergence, and DoneCard
  const allLiveAgents: TrayAgentItem[] = [];
  const allSettledAgents: TrayAgentItem[] = [];
  for (const card of agentCards) {
    if (isTrayItemActive(card.status) || card.status === 'failed') {
      allLiveAgents.push(card);
    } else {
      allSettledAgents.push(card);
    }
  }

  const hasLiveWork =
    allLiveAgents.length > 0 ||
    jobCards.some(j => isTrayItemActive(j.status) || j.status === 'failed');
  const quiet = !hasLiveWork;

  if (quiet && !isStreaming) {
    memory.wasQuiet = true;
    for (const card of agentCards) {
      if (card.source !== 'swarm') continue;
      if (memory.archived.has(card.ref)) continue;
      if (!isTrayItemActive(card.status) && card.status !== 'failed') {
        memory.settled.set(card.ref, card.status === 'stopped' ? 'stopped' : 'done');
      }
    }
    for (const sub of mergedSubagents.values()) {
      if (sub.replayed && !isTrayItemActive(sub.status)) continue;
      const ref = `subagent:${sub.dedupKey}`;
      if (memory.archived.has(ref)) continue;
      if (!isTrayItemActive(sub.status) && sub.status !== 'failed') {
        memory.settled.set(ref, sub.status === 'stopped' ? 'stopped' : 'done');
      }
    }
    for (const job of nonAgentJobs) {
      const ref = `job:${job.id}`;
      if (memory.archived.has(ref)) continue;
      const st = mapJobStatus(job);
      if (!isTrayItemActive(st) && st !== 'failed') {
        memory.settled.set(ref, st === 'stopped' ? 'stopped' : 'done');
      }
    }
  } else if (!quiet) {
    memory.wasQuiet = false;
  }

  let finalItems: TrayItem[];
  if (!quiet) {
    const shownCards: TrayItem[] = [...allLiveAgents];
    const hasLiveSwarm = allLiveAgents.some(a => a.source === 'swarm');
    const overflowDone: TrayAgentItem[] = [];
    for (const settled of allSettledAgents) {
      if (memory.dismissed.has(settled.ref)) {
        overflowDone.push(settled);
      } else if (
        hasLiveSwarm &&
        settled.source === 'swarm' &&
        shownCards.length < TRAY_ACTIVE_SWARM_LIMIT
      ) {
        shownCards.push(settled);
      } else {
        overflowDone.push(settled);
      }
    }
    shownCards.push(...jobCards);
    shownCards.sort((a, b) => URGENCY[a.status] - URGENCY[b.status]);
    const done = buildDoneCard(overflowDone, memory, false);
    finalItems = done ? [...shownCards, done] : shownCards;
  } else {
    const undismissed = allSettledAgents.filter(a => !memory.dismissed.has(a.ref));
    const ownSet = new Set(
      undismissed.slice(-TRAY_QUIET_CARD_LIMIT).map(a => a.ref),
    );
    const quietCards: TrayItem[] = [];
    const restDone: TrayAgentItem[] = [];
    for (const settled of allSettledAgents) {
      if (ownSet.has(settled.ref)) quietCards.push(settled);
      else restDone.push(settled);
    }
    quietCards.push(...jobCards);
    quietCards.sort((a, b) => URGENCY[a.status] - URGENCY[b.status]);
    const done = buildDoneCard(restDone, memory, true);
    finalItems = done ? [...quietCards, done] : quietCards;
  }

  const stabilizedItems = keepStableFaces(memory.previousItems, finalItems);
  memory.previousItems = stabilizedItems;

  // Validate Peek target
  let peekRef = memory.peekRef;
  const peekedItem =
    peekRef !== undefined
      ? stabilizedItems.find(item => item.ref === peekRef && item.look)
      : undefined;
  if (!peekedItem) {
    peekRef = undefined;
    memory.peekRef = undefined;
  }

  let peekDetail: TrayAgentDetail | undefined;
  if (peekedItem?.item === 'agent') {
    const snap = peekedItem.conversationId
      ? watcher?.getSnapshot(peekedItem.conversationId)
      : undefined;
    peekDetail = buildAgentDetail(peekedItem, snap, now);
  }

  const main: TspTrayMain | undefined =
    stabilizedItems.length > 0 ? computeTrayMainState(turns, isStreaming) : undefined;
  const caption =
    !isStreaming && !quiet && stabilizedItems.length > 0
      ? formatTrayCaption(stabilizedItems)
      : undefined;
  const focusSeq = memory.focusSeq;
  const revisionKey = buildRevisionKey(
    stabilizedItems,
    quiet,
    main,
    caption,
    focusSeq,
    peekRef,
    peekDetail,
  );

  return {
    items: stabilizedItems,
    quiet,
    main,
    caption,
    focusSeq,
    peekRef,
    peekDetail,
    revisionKey,
  };
}

export function buildTapeView(
  snapshot: TrayViewSnapshot,
  watcher: SubagentActivityWatcher | undefined,
  jobs: BackgroundJobsSnapshot,
  now: number,
): TapeView {
  let start = now;
  const lanes: TapeLane[] = [];
  const jobByRef = new Map<string, BackgroundJobItem>();
  for (const j of jobs.all) {
    jobByRef.set(`job:${j.id}`, j);
  }

  const pushAgentLane = (
    ref: string,
    name: string,
    status: TspTrayStatus,
    meta: string,
    conversationId: string | undefined,
    itemStart: number,
    itemDuration: number | undefined,
    fallbackLine: string,
  ): void => {
    const snap = conversationId ? watcher?.getSnapshot(conversationId) : undefined;
    const spans: TapeSpan[] = [];
    if (snap) {
      for (const ev of snap.spans) {
        spans.push({
          t0: ev.t0,
          t1: ev.t1,
          state: ev.state,
          label: ev.label,
          target: ev.target,
          tool: ev.tool,
        });
      }
    }
    if (!isTrayItemActive(status)) {
      const end =
        itemDuration !== undefined
          ? itemStart + itemDuration
          : (snap?.lastActivityMs ?? now);
      const lastEnd = spans.length > 0 ? (spans[spans.length - 1]!.t1 ?? spans[spans.length - 1]!.t0) : itemStart;
      const settlementLabel =
        status === 'failed'
          ? fallbackLine
            ? `Failed: ${fallbackLine}`
            : 'Failed'
          : status === 'done'
            ? fallbackLine
              ? `Done: ${fallbackLine}`
              : 'Done'
            : 'Stopped';
      spans.push({
        t0: Math.min(end, Math.max(lastEnd, itemStart)),
        t1: end,
        state: status === 'failed' ? 'err' : 'ok',
        label: settlementLabel,
        target: undefined,
        tool: undefined,
      });
    }
    spans.sort((a, b) => a.t0 - b.t0);
    if (spans[0]) start = Math.min(start, spans[0].t0);
    else start = Math.min(start, itemStart);
    lanes.push({
      ref,
      name,
      kind: 'agent',
      status,
      meta,
      spans,
    });
  };

  for (const item of snapshot.items) {
    if (item.item === 'agent') {
      const took = item.duration ?? Math.max(0, now - item.start);
      const meta = [
        took > 0 ? formatTrayDuration(took) : '',
        item.model,
        item.stats,
      ]
        .filter(Boolean)
        .join(' · ');
      const fallback = item.status === 'failed' ? item.why : item.text;
      pushAgentLane(
        item.ref,
        item.name,
        item.status,
        meta,
        item.conversationId,
        item.start,
        item.duration,
        fallback,
      );
    } else if (item.item === 'job') {
      start = Math.min(start, item.start);
      const job = jobByRef.get(item.ref);
      const state: TspTapeState =
        item.status === 'failed' ? 'err' : isTrayItemActive(item.status) ? 'run' : 'ok';
      const end =
        item.duration !== undefined ? item.start + item.duration : undefined;
      const shortId = formatTrayJobShortId(job?.taskId ?? job?.id ?? item.ref);
      const meta = [shortId, job?.type ?? 'job'].filter(Boolean).join(' · ');
      lanes.push({
        ref: item.ref,
        name: item.name,
        kind: 'job',
        status: item.status,
        meta,
        spans: [
          {
            t0: item.start,
            t1: state === 'run' ? undefined : (end ?? now),
            state,
            label:
              item.status === 'failed' && item.why
                ? `${item.command || item.name}: ${item.why}`
                : item.command || item.name,
            target: undefined,
            tool: undefined,
          },
        ],
      });
    } else {
      for (const entry of item.entries) {
        pushAgentLane(
          entry.id,
          entry.name,
          entry.status,
          entry.meta,
          entry.conversationId,
          now,
          undefined,
          entry.line,
        );
      }
    }
  }

  return { start, now, lanes };
}
