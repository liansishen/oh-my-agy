import { node, type EditEvent, type JSX, type SpanData } from '@stencil-hq/tern';
import { toFileUri } from '../acp/path';
import { formatAutoReviewBadgeText, isAutoReviewEscalated } from '../acp/protocol';
import { isSemverAtLeast, type ToolDisplayMode } from '../config/config';
import { createTranslator, type SupportedLocale } from '../i18n';
import type { ApprovalAction } from '../state/approval';
import type { AppState } from '../state/store';
import { transformAgentEmbedsInMarkdown } from './agent_embed';
import { WELCOME_LOGO_HEIGHT, WELCOME_LOGO_WIDTH } from './assets';
import { isChecklistStatusFinished, isTodoTaskFinished, mapTodoPhasesToChecklist } from '../state/todo';
import { formatMultimodalReadDetail } from '../state/subagent_watcher';
import {
  buildSnippetDiffsFromEditInput,
  collapseSingleLine,
  estimateTokensFromText,
  extractWriteContentFromInput,
  formatFullLocalTime,
  formatTurnTime,
  type ActiveQuestionCard,
  type AnsweredQuestionItem,
  type FleetReceiptRecord,
  type FleetSentRecord,
  type IrcMessageRecord,
  type NoticeItem,
  type StepTelemetry,
  type SubagentEntry,
  type ToolCallItem,
  type ToolDiffItem,
  type TranscriptTurn,
  type TurnTimelineRef,
} from '../state/transcript';
import { TRAY_GLYPHS, trayTone } from '../state/tray';

export interface TranscriptCallbacks {
  readonly onToggleThought: (thoughtId: string, open: boolean) => void;
  readonly onToggleTool: (toolCallId: string, collapsed: boolean) => void;
  readonly onToggleToolGroup?: (groupId: string, expanded: boolean) => void;
  readonly onToggleNotice: (noticeId: string, collapsed: boolean) => void;
  readonly onToggleCompactedHistory?: (show: boolean) => void;
  readonly onToggleAgent: (agentId: string, collapsed: boolean) => void;
  readonly onApproveTool: (toolCallId: string, action: ApprovalAction) => void;
  readonly onCopyMessage: (text: string) => void;
  readonly onCopyAnswer: (text: string) => void;
  readonly onQuestionChange: (questionId: string, value: string | string[]) => void;
  readonly onQuestionOtherEdit: (questionId: string, event: EditEvent) => void;
  readonly onQuestionOtherFocus: (questionId: string) => void;
  readonly onQuestionBack?: () => void;
  readonly onQuestionNext?: () => void;
  readonly onQuestionSkip?: () => void;
  readonly onQuestionSubmit: (answers: Record<string, unknown>) => void;
  readonly onQuestionDecline: () => void;
  readonly onQuestionCancel: () => void;
  readonly onRetryCrash: () => void;
  readonly onLoginAuth: () => void;
  readonly onDismissAuth: () => void;
  /** Retry a turn from the `omp.error` action bar or user message context menu. */
  readonly onRetryTurn?: (turnIndex: number) => void;
  /** Fork a new ACP session right after the assistant reply in a completed turn (`agy 1.5.28+`). */
  readonly onForkTurn?: (turnIndex: number, messageId: string) => void;
  /** Load a previous user message back into the editor for edit & resend. */
  readonly onEditAndResend?: (text: string) => void;
  /** Copy error text from an `omp.error` card. */
  readonly onCopyError?: (message: string) => void;
  /** Open the compact model switcher from an `omp.error` card. */
  readonly onSwitchModel?: () => void;
  readonly onToggleAnsweredQuestion?: (id: string, collapsed: boolean) => void;
  readonly onToggleIrcMessage?: (id: string, collapsed: boolean) => void;
  readonly onTrayAction?: (act: string, ref: string) => void;
  readonly onLinkAction?: (href: string) => void;
  readonly onAddAnnotation?: (turnIndex: number, quote: string, at: number, note: string) => void;
  readonly onRemoveAnnotation?: (turnIndex: number, commentId: string) => void;
}

export interface TranscriptViewProps {
  readonly state: AppState;
  readonly turns: readonly TranscriptTurn[];
  readonly version: string;
  readonly toolPreviewLines: number;
  readonly evictedNodeIds?: ReadonlySet<string>;
  readonly hiddenCompactedTurnCount?: number;
  readonly totalCompactedTurnCount?: number;
  readonly hasCompactedHistory?: boolean;
  readonly compactedHistoryExpanded?: boolean;
  readonly readOnlySubagent?: boolean;
  readonly now?: number;
  readonly callbacks: TranscriptCallbacks;
}

function formatShortDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const secs = safe / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Format completed thought duration aligned with `omp` (`W2e`):
 * whole seconds with a 1s floor under 60s (`Thought for 1s`, `Thought for 4s`),
 * and `Xm Ys` at or above 60s.
 */
function formatThoughtDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) {
    return `${Math.max(1, Math.round(safe / 1000))}s`;
  }
  const totalSecs = Math.round(safe / 1000);
  const mins = Math.floor(totalSecs / 60);
  const rem = totalSecs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return String(tokens);
}

function formatUsageTokenCount(tokens: number): string {
  const safe = Math.max(0, tokens);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (safe >= 10_000) {
    return `${Math.round(safe / 1_000)}K`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(safe));
}

function formatTurnUsageLabel(turn: TranscriptTurn): string {
  const parts: string[] = [];
  if (!turn.replayed && turn.endedAt !== undefined) {
    parts.push(formatShortDuration(Math.max(0, turn.endedAt - turn.startedAt)));
  }
  const toolCount = turn.toolCalls.length;
  if (toolCount > 0) {
    parts.push(toolCount === 1 ? '1 tool' : `${toolCount} tools`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'done';
}

function formatTurnUsageFooter(
  turn: TranscriptTurn,
  isZh: boolean,
): { readonly text: string; readonly tooltip?: string } {
  const telemetry = turn.telemetry;
  const turnTotal = telemetry
    ? telemetry.turnInputTokens + telemetry.turnCacheReadTokens + telemetry.turnOutputTokens
    : 0;
  if (!telemetry || turnTotal <= 0) {
    return { text: formatTurnUsageLabel(turn) };
  }

  const elapsedMs =
    telemetry.turnElapsedMs ??
    (!turn.replayed && turn.endedAt !== undefined
      ? Math.max(0, turn.endedAt - turn.startedAt)
      : undefined);
  const summaryParts: string[] = [];
  if (elapsedMs !== undefined) {
    summaryParts.push(formatShortDuration(elapsedMs));
  }
  summaryParts.push(`${formatUsageTokenCount(turnTotal)} tok`);
  if (telemetry.costUsd !== undefined && telemetry.costUsd > 0) {
    summaryParts.push(`$${telemetry.costUsd.toFixed(2)}`);
  }
  const text = `${summaryParts.join(' · ')} ${isZh ? '本轮' : 'this turn'}`;

  const breakdown: string[] = [];
  if (telemetry.turnInputTokens > 0) {
    breakdown.push(`${telemetry.turnInputTokens.toLocaleString('en-US')} in`);
  }
  if (telemetry.turnCacheReadTokens > 0) {
    breakdown.push(`${telemetry.turnCacheReadTokens.toLocaleString('en-US')} cache`);
  }
  if (telemetry.turnOutputTokens > 0) {
    breakdown.push(`${telemetry.turnOutputTokens.toLocaleString('en-US')} out`);
  }
  const tokenDesc =
    breakdown.length > 0
      ? `${turnTotal.toLocaleString('en-US')} tokens (${breakdown.join(' · ')})`
      : `${turnTotal.toLocaleString('en-US')} tokens`;

  const tooltipParts: string[] = [];
  if (elapsedMs !== undefined) {
    tooltipParts.push(formatShortDuration(elapsedMs));
  }
  tooltipParts.push(tokenDesc);
  if (telemetry.costUsd !== undefined && telemetry.costUsd > 0) {
    tooltipParts.push(`$${telemetry.costUsd.toFixed(4)}`);
  }
  if (telemetry.ttftMs !== undefined && telemetry.ttftMs > 0) {
    tooltipParts.push(
      isZh
        ? `首响 ${formatShortDuration(telemetry.ttftMs)}`
        : `first token ${formatShortDuration(telemetry.ttftMs)}`,
    );
  }
  const tooltip = `${isZh ? '本轮：' : 'This turn: '}${tooltipParts.join(' · ')}`;
  return { text, tooltip };
}

interface UsageRowMetrics {
  readonly timestampMs: number;
  readonly stepInputTokens: number;
  readonly stepCacheReadTokens: number;
  readonly stepOutputTokens: number;
  readonly ttftMs?: number;
  readonly tps?: number;
}

function formatUsageMetricsText(data: UsageRowMetrics, hour12: boolean): string {
  const parts: string[] = [formatTurnTime(data.timestampMs, hour12)];
  if (data.stepInputTokens > 0) {
    parts.push(`in ${formatUsageTokenCount(data.stepInputTokens)}`);
  }
  if (data.stepOutputTokens > 0) {
    parts.push(`out ${formatUsageTokenCount(data.stepOutputTokens)}`);
  }
  if (data.stepCacheReadTokens > 0) {
    parts.push(`cache ${formatUsageTokenCount(data.stepCacheReadTokens)}`);
  }
  if (data.ttftMs !== undefined && data.ttftMs > 0) {
    parts.push(`ttft ${formatShortDuration(data.ttftMs)}`);
  }
  return parts.join(' · ');
}

function renderUsageMetricsRowNode(
  colKey: string,
  data: UsageRowMetrics,
  hour12: boolean,
): JSX.Element | null {
  const hasMetrics =
    data.stepInputTokens + data.stepCacheReadTokens + data.stepOutputTokens > 0 ||
    (data.ttftMs !== undefined && data.ttftMs > 0) ||
    (data.tps !== undefined && data.tps > 0);
  if (!hasMetrics) {
    return null;
  }

  const rowChildren: JSX.Element[] = [
    <text key="metrics" spans={[{ t: formatUsageMetricsText(data, hour12), s: 'dim' }]} />,
  ];
  if (typeof data.tps === 'number' && Number.isFinite(data.tps) && data.tps > 0) {
    rowChildren.push(
      <text key="sep" spans={[{ t: ' · ', s: 'dim' }]} />,
      <rate key="rate" value={data.tps} unit="tok/s" />,
    );
  }

  return (
    <col key={colKey}>
      <row
        key="usage"
        role="omp.usage.turn"
        title={formatFullLocalTime(data.timestampMs, hour12)}
        gap="none"
        align="center"
      >
        {rowChildren}
      </row>
    </col>
  );
}

function renderTurnUsageRowNode(
  turn: TranscriptTurn,
  turnPrefix: string,
  hour12: boolean,
): JSX.Element | null {
  if (turn.status !== 'done' || turn.assistantText.trim().length === 0 || !turn.telemetry) {
    return null;
  }
  return renderUsageMetricsRowNode(`${turnPrefix}usage`, turn.telemetry, hour12);
}

function renderStepUsageRowNode(
  step: StepTelemetry,
  turnPrefix: string,
  hour12: boolean,
): JSX.Element | null {
  if (step.stepInputTokens + step.stepCacheReadTokens + step.stepOutputTokens <= 0) {
    return null;
  }
  return renderUsageMetricsRowNode(`${turnPrefix}step-usage-${step.stepOrdinal}`, step, hour12);
}

function formatStepUsageInlineText(step: StepTelemetry, hour12: boolean): string {
  const base = formatUsageMetricsText(step, hour12);
  if (typeof step.tps === 'number' && Number.isFinite(step.tps) && step.tps > 0) {
    return `${base} · ${step.tps.toFixed(1)} tok/s`;
  }
  return base;
}

const formattedDiffCache = new WeakMap<ToolDiffItem, string>();
const diffLineStatsCache = new WeakMap<
  ToolDiffItem,
  { readonly added: number; readonly removed: number }
>();
const completedTurnNodesCache = new WeakMap<
  TranscriptTurn,
  { readonly key: string; readonly nodes: readonly JSX.Element[] }
>();

function hashTextFingerprint(text: string): string {
  // Fast dual 32-bit FNV-1a + length fingerprint sensitive to any character mutation,
  // including equal-length in-place replacements (e.g. `before` -> `after!`).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function computeCompletedTurnMemoKey(
  turn: TranscriptTurn,
  state: AppState,
  toolPreviewLines: number,
  evictedNodeIds?: ReadonlySet<string>,
): string {
  const parts: string[] = [
    String(turn.index),
    String(turn.revision),
    turn.status,
    String(turn.endedAt ?? ''),
    hashTextFingerprint(turn.errorMessage ?? ''),
    String(turn.timeline.length),
    String(turn.assistantSegments.length),
    state.showThinking ? '1' : '0',
    state.expandAllTools ? '1' : '0',
    state.toolDisplayMode,
    state.activeTodoProvider ?? '',
    state.hour12 ? '1' : '0',
    state.locale ?? 'en',
    state.displayCwd,
    String(toolPreviewLines),
    hashTextFingerprint(turn.user?.text ?? ''),
    String(turn.user?.attachments.length ?? 0),
    turn.telemetry
      ? `${turn.telemetry.timestampMs}:${turn.telemetry.stepInputTokens}:${turn.telemetry.stepCacheReadTokens}:${turn.telemetry.stepOutputTokens}:${turn.telemetry.turnInputTokens}:${turn.telemetry.turnCacheReadTokens}:${turn.telemetry.turnOutputTokens}:${turn.telemetry.costUsd ?? ''}:${turn.telemetry.ttftMs ?? ''}:${turn.telemetry.lastStepDurationMs ?? ''}:${turn.telemetry.tps ?? ''}:${turn.telemetry.turnElapsedMs ?? ''}:${turn.telemetry.transcriptRecordCount ?? ''}`
      : '',
    turn.stepTelemetries?.length
      ? turn.stepTelemetries
          .map(
            s =>
              `${s.stepOrdinal}:${s.anchorToolCallId}:${s.timestampMs}:${s.stepInputTokens}:${s.stepCacheReadTokens}:${s.stepOutputTokens}:${s.ttftMs ?? ''}:${s.stepDurationMs ?? ''}:${s.tps ?? ''}`,
          )
          .join('|')
      : '',
  ];

  for (const th of turn.thoughts) {
    parts.push(`th:${th.id}:${th.open ? 1 : 0}:${th.endedAt ?? ''}:${hashTextFingerprint(th.text)}`);
  }
  for (const seg of turn.assistantSegments) {
    parts.push(`as:${seg.id}:${hashTextFingerprint(seg.text)}`);
  }
  for (const tc of turn.toolCalls) {
    let diffSig = String(tc.diffs.length);
    for (const d of tc.diffs) {
      diffSig += `,${d.path}:${hashTextFingerprint(d.patchText ?? '')}:${hashTextFingerprint(d.oldText ?? '')}:${hashTextFingerprint(d.newText ?? '')}`;
    }
    parts.push(
      `tc:${tc.toolCallId}:${tc.displayName}:${tc.kind ?? ''}:${tc.targetKind}:${tc.status}:${tc.collapsed ? 1 : 0}:${tc.cancelled ? 1 : 0}:${tc.exitCode ?? ''}:${tc.tookMs ?? ''}:${tc.endedAt ?? ''}:${tc.backgroundRunning ? 1 : 0}:${tc.backgroundTaskId ?? ''}:${tc.locations.length}:${hashTextFingerprint(tc.outputText)}:${diffSig}:${tc.awaitingPermission ? 1 : 0}:${tc.approved ?? ''}:${hashTextFingerprint(tc.title)}:${hashTextFingerprint(tc.target ?? '')}:${hashTextFingerprint(tc.intent ?? '')}:${tc.autoReview?.decision ?? ''}:${tc.autoReview?.mode ?? ''}:${tc.autoReview?.trigger?.type ?? ''}:${hashTextFingerprint(tc.ask?.text ?? '')}`,
    );
  }
  for (const n of turn.notices) {
    parts.push(`no:${n.id}:${n.status ?? ''}:${n.collapsed ? 1 : 0}:${hashTextFingerprint(n.text)}:${hashTextFingerprint(n.summaryText)}`);
  }
  for (const a of turn.agents) {
    parts.push(
      `ag:${a.id}:${a.status}:${a.collapsed ? 1 : 0}:${hashTextFingerprint(a.name)}:${a.agentType ?? ''}:${a.model ?? ''}:${a.workspace ?? ''}:${a.conversationId ?? ''}:${a.endedAt ?? ''}:${hashTextFingerprint(a.task ?? '')}:${hashTextFingerprint(a.outputPreview ?? '')}`,
    );
  }

  const groupPrefix = `turn-${turn.index}:`;
  for (const [k, v] of Object.entries(state.expandedToolGroups)) {
    if (k.startsWith(groupPrefix)) {
      parts.push(`eg:${k}:${v ? 1 : 0}`);
    }
  }
  if (evictedNodeIds && evictedNodeIds.size > 0) {
    const evPrefix = `main.t${turn.index}-`;
    for (const id of evictedNodeIds) {
      if (id.startsWith(evPrefix)) {
        parts.push(`ev:${id}`);
      }
    }
  }

  return parts.join('|');
}

function formatUnifiedDiff(diff: ToolDiffItem): string {
  const cached = formattedDiffCache.get(diff);
  if (cached !== undefined) return cached;

  let result: string;
  if (diff.patchText && diff.patchText.trim().length > 0) {
    result = diff.patchText;
  } else {
    const isCreation =
      diff.oldText === null ||
      ((diff.oldText === undefined || diff.oldText === '') && (diff.newText?.length ?? 0) > 0);
    const isDeletion =
      !isCreation &&
      typeof diff.oldText === 'string' &&
      diff.oldText.length > 0 &&
      diff.newText === '';
    const oldLines = diff.oldText ? diff.oldText.split(/\r?\n/) : [];
    const newLines = diff.newText ? diff.newText.split(/\r?\n/) : [];

    const header = [
      isCreation ? '--- /dev/null' : `--- a/${diff.path}`,
      isDeletion ? '+++ /dev/null' : `+++ b/${diff.path}`,
      isCreation
        ? `@@ -0,0 +1,${newLines.length} @@`
        : isDeletion
          ? `@@ -1,${oldLines.length} +0,0 @@`
          : `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ];

    let prefix = 0;
    const maxPrefix = Math.min(oldLines.length, newLines.length);
    while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) {
      prefix++;
    }

    let suffix = 0;
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix++;
    }

    const body: string[] = [];
    const ctxBefore = Math.max(0, prefix - 3);
    for (let i = ctxBefore; i < prefix; i++) {
      body.push(` ${oldLines[i] ?? ''}`);
    }
    for (let i = prefix; i < oldLines.length - suffix; i++) {
      body.push(`-${oldLines[i] ?? ''}`);
    }
    for (let i = prefix; i < newLines.length - suffix; i++) {
      body.push(`+${newLines[i] ?? ''}`);
    }
    const ctxAfterEnd = Math.min(oldLines.length, oldLines.length - suffix + 3);
    for (let i = oldLines.length - suffix; i < ctxAfterEnd; i++) {
      body.push(` ${oldLines[i] ?? ''}`);
    }

    result = [...header, ...body].join('\n');
  }

  formattedDiffCache.set(diff, result);
  return result;
}

function getDiffLineStats(diff: ToolDiffItem): { readonly added: number; readonly removed: number } {
  const cached = diffLineStatsCache.get(diff);
  if (cached !== undefined) return cached;
  let added = 0;
  let removed = 0;
  const patch = formatUnifiedDiff(diff);
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  const stats = { added, removed };
  diffLineStatsCache.set(diff, stats);
  return stats;
}

function safeFormatInput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

const TOOL_VERBS: Readonly<Record<string, string>> = {
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  search: 'Search',
  web: 'Web',
  web_search: 'Web search',
  image: 'Image',
  plan_mode: 'Plan',
  proc: 'Proc',
  agent_control: 'Agent',
  define_subagent: 'Define subagent',
  resources: 'Resources',
  resource: 'Read resource',
  todo: 'Todo',
  task: 'Task',
};

function resolveToolVerbTitle(tool: ToolCallItem): string {
  const rawTitle = tool.title.trim();
  const rawTarget = tool.target?.trim();
  if (!rawTarget) return rawTitle;

  const lowerTitle = rawTitle.toLowerCase();
  const lowerTarget = rawTarget.toLowerCase();
  const duplicatesTarget =
    lowerTitle === lowerTarget ||
    lowerTitle === `file ${lowerTarget}` ||
    lowerTitle.endsWith(` ${lowerTarget}`);

  if (!duplicatesTarget) return rawTitle;

  const key = tool.displayName.trim().toLowerCase();
  const mapped = TOOL_VERBS[key];
  if (mapped) return mapped;
  return key.length > 0 ? `${key[0]!.toUpperCase()}${key.slice(1)}` : rawTitle;
}

function resolveToolFrame(
  tool: ToolCallItem,
  toolDisplayMode: ToolDisplayMode,
  isPendingOrRunning: boolean,
): 'inline' | 'card' {
  if (tool.status === 'ask') return 'card';
  if (toolDisplayMode === 'compact' && !isPendingOrRunning) {
    return 'inline';
  }
  const name = tool.displayName.toLowerCase();
  if (
    name === 'edit' ||
    name === 'write' ||
    name === 'todo' ||
    name === 'task' ||
    name === 'plan_mode' ||
    name === 'image'
  ) {
    return 'card';
  }
  return 'inline';
}

function splitPathDirAndName(filePath: string): { dir: string; name: string } {
  const cleaned = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx < 0) return { dir: '', name: cleaned || filePath };
  return { dir: cleaned.slice(0, idx + 1), name: cleaned.slice(idx + 1) };
}

function resolveToolFileHref(tool: ToolCallItem): string | undefined {
  if (tool.targetKind !== 'path' || !tool.target) return undefined;
  const trimmed = tool.target.trim();
  if (!trimmed) return undefined;
  try {
    return toFileUri(trimmed);
  } catch {
    return undefined;
  }
}

export interface ParsedReadToolOutput {
  readonly codeText: string;
  readonly startLine: number;
  readonly lineCount: number;
  readonly totalLines?: number;
  readonly hasLineNumbers: boolean;
  readonly truncationNotice?: string;
  readonly cleared?: boolean;
}

function asInputRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

/**
 * Parse `agy` `read_file` tool output by stripping optional `Step Id` / `Created At` /
 * `Completed At` / `Showing lines ...` metadata headers, `CLEARED` sentinel, and
 * consecutive `<line>: ` prefixes while preserving starting line number, line count,
 * and unasked truncation notices.
 */
export function parseReadToolOutput(
  rawOutput: string,
  rawInput?: unknown,
): ParsedReadToolOutput {
  if (!rawOutput) {
    return { codeText: '', startLine: 1, lineCount: 0, hasLineNumbers: false };
  }
  const normalized = rawOutput.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (normalized.endsWith('\n')) {
    lines.pop();
  }

  let idx = 0;
  if (idx < lines.length && /^Step Id:\s*\d+\s*$/i.test(lines[idx]!)) {
    idx++;
  }
  if (idx < lines.length && /^Created At:\s*/i.test(lines[idx]!)) {
    idx++;
  }
  if (idx < lines.length && /^Completed At:\s*/i.test(lines[idx]!)) {
    idx++;
  }

  let truncationNotice: string | undefined;
  let bodyEnd = lines.length;
  if (bodyEnd > idx && lines[bodyEnd - 1]!.startsWith('[File truncated')) {
    truncationNotice = lines[bodyEnd - 1]!.replace(/^\[|\]$/g, '').trim();
    bodyEnd -= 1;
  }

  const remainderTrimmed = lines.slice(idx, bodyEnd).join('\n').trim();
  if (remainderTrimmed === 'CLEARED') {
    return {
      codeText: '',
      startLine: 1,
      lineCount: 0,
      hasLineNumbers: false,
      cleared: true,
      truncationNotice: '(output cleared by Antigravity)',
    };
  }

  let headerStartLine: number | undefined;
  let headerEndLine: number | undefined;
  let totalLines: number | undefined;
  let showingHeaderRaw: string | undefined;
  if (idx < bodyEnd) {
    const showingMatch = /^Showing lines?\s+(\d+)(?:\s*[-–]\s*(\d+))?(?:\s+of\s+(\d+))?\b/i.exec(
      lines[idx]!
    );
    if (showingMatch) {
      showingHeaderRaw = lines[idx]!.trim();
      const parsedStart = Number.parseInt(showingMatch[1]!, 10);
      if (Number.isFinite(parsedStart) && parsedStart >= 1) {
        headerStartLine = parsedStart;
      }
      if (showingMatch[2]) {
        const parsedEnd = Number.parseInt(showingMatch[2]!, 10);
        if (Number.isFinite(parsedEnd) && parsedEnd >= 1) {
          headerEndLine = parsedEnd;
        }
      }
      if (showingMatch[3]) {
        const parsedTotal = Number.parseInt(showingMatch[3]!, 10);
        if (Number.isFinite(parsedTotal) && parsedTotal >= 1) {
          totalLines = parsedTotal;
        }
      }
      idx++;
    }
  }

  if (showingHeaderRaw && totalLines !== undefined && !truncationNotice) {
    const isWholeFile =
      headerStartLine === 1 &&
      (headerEndLine !== undefined ? headerEndLine >= totalLines : false);
    const inputRec = asInputRecord(rawInput);
    const askedRange = Boolean(
      inputRec &&
        ['StartLine', 'EndLine', 'startLine', 'endLine', 'offset', 'limit'].some(
          key => inputRec[key] !== undefined && inputRec[key] !== null,
        ),
    );
    if (!isWholeFile && !askedRange) {
      truncationNotice = showingHeaderRaw;
    }
  }

  const bodyLines = lines.slice(idx, bodyEnd);
  if (bodyLines.length === 0) {
    return {
      codeText: '',
      startLine: headerStartLine ?? 1,
      lineCount: 0,
      ...(totalLines !== undefined ? { totalLines } : {}),
      hasLineNumbers: false,
      ...(truncationNotice ? { truncationNotice } : {}),
    };
  }

  let firstNum: number | undefined;
  let allNumbered = true;
  const strippedLines: string[] = [];
  for (let i = 0; i < bodyLines.length; i++) {
    const match = /^(\d+): ?(.*)$/.exec(bodyLines[i]!);
    if (!match) {
      allNumbered = false;
      break;
    }
    const lineNum = Number.parseInt(match[1]!, 10);
    if (i === 0) {
      if (!Number.isFinite(lineNum) || lineNum < 1) {
        allNumbered = false;
        break;
      }
      firstNum = lineNum;
    } else if (lineNum !== firstNum! + i) {
      allNumbered = false;
      break;
    }
    strippedLines.push(match[2]!);
  }

  if (
    allNumbered &&
    firstNum !== undefined &&
    (headerStartLine !== undefined || bodyLines.length >= 2)
  ) {
    return {
      codeText: strippedLines.join('\n'),
      startLine: firstNum,
      lineCount: strippedLines.length,
      ...(totalLines !== undefined ? { totalLines } : {}),
      hasLineNumbers: true,
      ...(truncationNotice ? { truncationNotice } : {}),
    };
  }

  return {
    codeText: bodyLines.join('\n'),
    startLine: headerStartLine ?? 1,
    lineCount: bodyLines.length,
    ...(totalLines !== undefined ? { totalLines } : {}),
    hasLineNumbers: false,
    ...(truncationNotice ? { truncationNotice } : {}),
  };
}

function buildCreationDiffFromWriteInput(tool: ToolCallItem): ToolDiffItem | null {
  if (tool.displayName !== 'write' || !tool.target) return null;
  const lowerTarget = tool.target.toLowerCase();
  if (lowerTarget.endsWith('.mmd') || lowerTarget.endsWith('.mermaid')) return null;
  const writeContent = extractWriteContentFromInput(tool.rawInput, tool.args);
  if (writeContent === undefined || writeContent.length === 0) return null;
  return {
    path: tool.target,
    oldText: null,
    newText: writeContent,
  };
}

export function resolveEffectiveToolDiffs(tool: ToolCallItem): readonly ToolDiffItem[] {
  if (tool.diffs.length > 0) return tool.diffs;
  if (tool.displayName === 'edit') {
    return buildSnippetDiffsFromEditInput(tool);
  }
  if (tool.displayName === 'write') {
    const created = buildCreationDiffFromWriteInput(tool);
    return created ? [created] : [];
  }
  return [];
}

function countContentLines(content: string): number {
  if (content.length === 0) return 0;
  const normalized = content.replace(/\r\n/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmedTrailing.length === 0 ? 0 : trimmedTrailing.split('\n').length;
}

function computeToolMeta(tool: ToolCallItem): readonly (readonly SpanData[])[] | undefined {
  const meta: Array<readonly SpanData[]> = [];
  const effectiveDiffs = resolveEffectiveToolDiffs(tool);
  if (effectiveDiffs.length > 0) {
    let added = 0;
    let removed = 0;
    for (const d of effectiveDiffs) {
      const stats = getDiffLineStats(d);
      added += stats.added;
      removed += stats.removed;
    }
    const spans: SpanData[] = [];
    if (added > 0) spans.push({ t: `+${added}`, s: 'ins mono' });
    if (added > 0 && removed > 0) spans.push({ t: ' ' });
    if (removed > 0) spans.push({ t: `−${removed}`, s: 'del mono' });
    if (spans.length > 0) meta.push(spans);
  } else if (tool.displayName === 'write') {
    const writeContent = extractWriteContentFromInput(tool.rawInput, tool.args);
    if (writeContent !== undefined && writeContent.length > 0) {
      const lines = countContentLines(writeContent);
      if (lines > 0) {
        meta.push([
          { t: `${lines} ${lines === 1 ? 'line' : 'lines'}`, s: 'muted mono' },
        ]);
      }
    }
  } else if (tool.displayName === 'read') {
    const mmDetail = formatMultimodalReadDetail(asInputRecord(tool.rawInput ?? tool.args));
    if (mmDetail) {
      meta.push([{ t: mmDetail, s: 'muted mono' }]);
    }
    if (tool.outputText.length > 0) {
      const parsed = parseReadToolOutput(tool.outputText, tool.rawInput ?? tool.args);
      if (parsed.lineCount > 0) {
        meta.push([
          {
            t: `${parsed.lineCount} ${parsed.lineCount === 1 ? 'line' : 'lines'}`,
            s: 'muted mono',
          },
        ]);
      }
    }
  }
  if (tool.backgroundRunning) {
    const shortTaskId = tool.backgroundTaskId?.split('/').pop();
    meta.push([
      {
        t: shortTaskId ? `background · ${shortTaskId}` : 'background',
        s: 'warning mono',
      },
    ]);
  }
  if (tool.autoReview) {
    const reviewLabel = formatAutoReviewBadgeText(tool.autoReview);
    if (reviewLabel) {
      meta.push([
        {
          t: reviewLabel,
          s: isAutoReviewEscalated(tool.autoReview) ? 'warning mono' : 'muted mono',
        },
      ]);
    }
  }
  return meta.length > 0 ? meta : undefined;
}

function renderToolFileRow(tool: ToolCallItem): JSX.Element | null {
  const filePath = tool.target?.trim();
  if (!filePath) return null;
  const { dir, name } = splitPathDirAndName(filePath);
  const parsed = tool.outputText.length > 0 ? parseReadToolOutput(tool.outputText) : null;
  const lineCount = parsed && parsed.lineCount > 0 ? parsed.lineCount : undefined;
  const locLine =
    tool.locations[0]?.line ??
    (parsed && parsed.startLine > 1 ? parsed.startLine : undefined);
  const href = resolveToolFileHref(tool);

  const pathSpans: SpanData[] = [
    ...(dir ? [{ t: dir, s: 'path dim' as const }] : []),
    { t: name, s: 'path strong' as const },
    ...(locLine !== undefined ? [{ t: `:${locLine}`, s: 'dim mono' as const }] : []),
  ];

  return (
    <row key="file" role="omp.tool.file" gap="xs" align="center" href={href}>
      <icon key="icon" name="file" />
      <text key="path" spans={pathSpans} wrap="none" truncate="middle" grow={1} />
      {lineCount !== undefined ? (
        <badge
          key="lines"
          text={`${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`}
          tone="muted"
        />
      ) : null}
    </row>
  );
}

function renderBashRunBody(
  tool: ToolCallItem,
  toolPreviewLines: number,
  turnStatus: TranscriptTurn['status'],
  now: number
): JSX.Element {
  const isBgRunning = Boolean(tool.backgroundRunning);
  const runTone = isBgRunning
    ? 'warning'
    : tool.status === 'error'
      ? 'error'
      : tool.status === 'cancelled'
        ? 'warning'
        : tool.status === 'done'
          ? 'success'
          : undefined;
  const cmdText = tool.target || tool.title;
  const isRunning =
    isBgRunning ||
    (tool.status === 'running' && tool.endedAt === undefined && turnStatus === 'streaming');
  const liveAgeMs = Math.max(0, now - tool.startedAt);
  const stoppedMs =
    tool.tookMs !== undefined
      ? tool.tookMs
      : !tool.replayed && tool.endedAt !== undefined
        ? Math.max(0, tool.endedAt - tool.startedAt)
        : undefined;
  const stateLabel = isBgRunning
    ? 'background'
    : isRunning
      ? 'running'
      : tool.status === 'ask'
        ? 'awaiting approval'
        : tool.status === 'cancelled'
          ? 'cancelled'
          : tool.exitCode !== undefined && tool.exitCode !== 0
            ? `exit ${tool.exitCode}`
            : tool.timedOut
              ? 'timed out'
              : tool.status;
  const stateStyle = isBgRunning
    ? 'warning mono'
    : tool.status === 'error' || (tool.exitCode !== undefined && tool.exitCode !== 0)
      ? 'error mono'
      : tool.status === 'done'
        ? 'success mono'
        : 'muted mono';

  // Use `node('code', ...)` so `preview: { lines: 6 }` passes cleanly over the wire
  // matching `omp`'s native bash command truncation without altering vendor props.ts.
  const cmdNode = cmdText
    ? node('code', {
        key: 'cmd',
        role: 'omp.tool.bash.command',
        lang: 'bash',
        text: cmdText,
        wrap: true,
        preview: { lines: 6 },
      })
    : null;

  return (
    <col key="run" role="omp.run" gap="none" tone={runTone}>
      {cmdNode}
      {tool.outputText.length > 0 ? (
        <ansi
          key="out"
          role="omp.tool.bash.output"
          text={tool.outputText}
          preview={{ lines: toolPreviewLines }}
          follow={isRunning}
        />
      ) : null}
      {tool.status !== 'pending' ? (
        <row key="foot" role="omp.run.foot" gap="sm" align="center">
          <text
            key="state"
            role="omp.run.state"
            spans={[{ t: stateLabel, s: stateStyle }]}
          />
          {isRunning ? (
            <elapsed key="time-live" role="omp.run.time" age={liveAgeMs} format="short" />
          ) : stoppedMs !== undefined ? (
            <elapsed key="time" role="omp.run.time" stopped={stoppedMs} format="short" />
          ) : null}
        </row>
      ) : null}
    </col>
  );
}

function renderToolBody(
  tool: ToolCallItem,
  toolPreviewLines: number,
  turnStatus: TranscriptTurn['status'],
  now: number
): JSX.Element[] {
  if (tool.displayName === 'bash') {
    const hasRunContent =
      Boolean(tool.target || tool.title) ||
      tool.outputText.length > 0 ||
      tool.status !== 'pending';
    return hasRunContent ? [renderBashRunBody(tool, toolPreviewLines, turnStatus, now)] : [];
  }

  if (tool.displayName === 'define_subagent') {
    const trimmed = tool.outputText.trim();
    if (trimmed === '' || trimmed === '{}') {
      return [];
    }
  }

  if (tool.displayName === 'image' && tool.imageBlobId) {
    return [
      <image
        key="img"
        blob={tool.imageBlobId}
        alt={tool.target ?? 'Generated image'}
      />,
    ];
  }

  const children: JSX.Element[] = [];

  const isPendingOrRunning =
    (tool.status === 'pending' || tool.status === 'running') &&
    tool.endedAt === undefined &&
    turnStatus === 'streaming';
  const effectiveDiffs = resolveEffectiveToolDiffs(tool);
  if (effectiveDiffs.length > 0) {
    effectiveDiffs.forEach((d, idx) => {
      children.push(
        <diff
          key={`diff-${idx}`}
          role="omp.tool.edit.file"
          path={d.path}
          text={formatUnifiedDiff(d)}
          mode="auto"
          stream={isPendingOrRunning ? true : undefined}
        />
      );
    });
  } else if (tool.displayName === 'write') {
    const writeContent = extractWriteContentFromInput(tool.rawInput, tool.args);
    if (writeContent !== undefined && writeContent.length > 0) {
      const lowerTarget = (tool.target ?? '').toLowerCase();
      if (lowerTarget.endsWith('.mmd') || lowerTarget.endsWith('.mermaid')) {
        children.push(<md key="write-figure" text={`\`\`\`mermaid\n${writeContent}\n\`\`\``} />);
      } else {
        children.push(
          node('code', {
            key: 'write-out',
            text: writeContent,
            path: tool.target,
            numbers: true,
            preview: { lines: Math.min(toolPreviewLines, 8) },
          }),
        );
      }
    }
  }

  if (tool.outputText.length > 0) {
    if (
      tool.displayName === 'plan_mode' ||
      tool.displayName === 'web_search' ||
      tool.displayName === 'agent_control'
    ) {
      children.push(<md key="out" text={tool.outputText} />);
    } else if (tool.displayName === 'search' || tool.displayName === 'find') {
      const hitLines = tool.outputText
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      const previewHits = hitLines.slice(0, Math.max(4, toolPreviewLines));
      const isFind = tool.displayName === 'find';
      children.push(
        <col key="search-hits" gap="xs">
          <text
            key="stats"
            role="omp.tool.stats"
            spans={[{ t: `${hitLines.length} match${hitLines.length === 1 ? '' : 'es'}`, s: 'muted mono' }]}
          />
          {previewHits.map((line, idx) => (
            <col
              key={`hit-${idx}`}
              role={isFind ? 'omp.tool.find.hit' : 'omp.tool.search.file'}
              gap="none"
            >
              <text
                key="excerpt"
                role="omp.tool.excerpt"
                spans={[{ t: line, s: 'mono' }]}
                wrap="none"
                truncate="end"
              />
            </col>
          ))}
        </col>
      );
    } else if (tool.displayName === 'read') {
      const parsed = parseReadToolOutput(tool.outputText, tool.rawInput ?? tool.args);
      const fileRow = renderToolFileRow(tool);
      if (fileRow) children.push(fileRow);
      if (parsed.codeText.length > 0) {
        children.push(
          node('code', {
            key: 'out',
            text: parsed.codeText,
            path: tool.target,
            numbers: true,
            ...(parsed.startLine > 1 ? { start: parsed.startLine } : {}),
            preview: { lines: toolPreviewLines },
          })
        );
      }
      if (parsed.truncationNotice) {
        children.push(
          <text
            key="notice"
            role="omp.tool.notice"
            spans={[{ t: parsed.truncationNotice, s: 'dim' }]}
            wrap="word"
          />
        );
      }
    } else {
      children.push(
        <ansi
          key="out"
          text={tool.outputText}
          preview={{ lines: toolPreviewLines }}
          follow={
            tool.status === 'running' &&
            tool.endedAt === undefined &&
            turnStatus === 'streaming'
          }
        />
      );
    }
  } else if (tool.status === 'ask' && tool.rawInput !== undefined) {
    children.push(
      <code
        key="input"
        lang="json"
        text={safeFormatInput(tool.rawInput)}
      />
    );
  }

  if (tool.status === 'error' && tool.failureOutputText?.trim()) {
    children.push(
      <text
        key="tool-err"
        role="omp.tool.error"
        spans={[{ t: tool.failureOutputText.trim(), s: 'error' }]}
        wrap="word"
      />
    );
  }

  return children;
}

const GENERIC_SUBAGENT_TOOL_TITLES = new Set([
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

function resolveTaskToolTarget(
  tool: ToolCallItem,
  relatedAgents: readonly SubagentEntry[]
): string {
  const rawTitle = tool.title.trim();
  if (relatedAgents.length === 1 && GENERIC_SUBAGENT_TOOL_TITLES.has(rawTitle.toLowerCase())) {
    const only = relatedAgents[0]!;
    if (only.name.toLowerCase() !== 'subagent') {
      return only.agentType && only.agentType.toLowerCase() !== only.name.toLowerCase()
        ? `${only.name} (${only.agentType})`
        : only.name;
    }
  }
  return tool.title;
}

function renderAgentRow(
  agent: SubagentEntry,
  turnStatus: TranscriptTurn['status'],
  isToolBgRunning: boolean,
  now: number,
  onToggleAgent: (agentId: string, collapsed: boolean) => void
): JSX.Element {
  const isRunning =
    agent.status === 'running' &&
    agent.endedAt === undefined &&
    (turnStatus === 'streaming' || isToolBgRunning);
  const stats = isRunning
    ? { age: Math.max(0, now - agent.startedAt) }
    : agent.endedAt !== undefined
      ? { took: Math.max(0, agent.endedAt - agent.startedAt) }
      : undefined;
  const hasDetails = Boolean(agent.outputPreview || agent.task);
  const collapsed = agent.collapsed ?? true;
  const taskSummary = agent.task ? collapseSingleLine(agent.task, 120) : undefined;

  return (
    <agent
      key={agent.id}
      name={agent.name}
      agent={agent.agentType ?? agent.kind}
      task={taskSummary}
      status={agent.status}
      model={agent.model}
      stats={stats}
      badges={agent.workspace ? [{ text: agent.workspace, tone: 'muted' }] : undefined}
      collapsible={hasDetails}
      collapsed={collapsed}
      onToggle={ev => onToggleAgent(agent.id, ev.collapsed ?? !collapsed)}
    >
      {agent.task ? (
        <text
          key="assignment"
          role="omp.task.assignment"
          text={agent.task}
          wrap="word"
        />
      ) : null}
      {agent.outputPreview ? (
        <md key="output" role="omp.task.output" text={agent.outputPreview} />
      ) : null}
    </agent>
  );
}

function renderToolItem(
  tool: ToolCallItem,
  relatedAgents: readonly SubagentEntry[],
  toolPreviewLines: number,
  expandAllTools: boolean,
  toolDisplayMode: ToolDisplayMode,
  turnStatus: TranscriptTurn['status'],
  now: number,
  callbacks: TranscriptCallbacks,
  nodeKey: string = tool.toolCallId,
  hideSuccessfulUpdateSteps = false,
): JSX.Element | null {
  const isAsk = tool.status === 'ask';
  const isBgRunning = Boolean(tool.backgroundRunning);
  const effectiveStatus = isBgRunning ? 'running' : tool.status;
  const isToolRunning =
    isBgRunning ||
    (tool.status === 'running' && tool.endedAt === undefined && turnStatus === 'streaming');
  const isPendingOrRunning =
    isBgRunning ||
    ((tool.status === 'pending' || tool.status === 'running') &&
      tool.endedAt === undefined &&
      turnStatus === 'streaming');
  const toolAge = isToolRunning ? Math.max(0, now - tool.startedAt) : undefined;
  const toolTook = isToolRunning
    ? undefined
    : tool.tookMs !== undefined
      ? tool.tookMs
      : !tool.replayed && tool.endedAt !== undefined
        ? Math.max(0, tool.endedAt - tool.startedAt)
        : undefined;
  const approvalHandlers = isAsk
    ? {
        allow: () => callbacks.onApproveTool(tool.toolCallId, 'allow'),
        always: () => callbacks.onApproveTool(tool.toolCallId, 'always'),
        deny: () => callbacks.onApproveTool(tool.toolCallId, 'deny'),
      }
    : undefined;

  if (relatedAgents.length > 0) {
    return (
      <tool
        key={nodeKey}
        role="omp.tool.task"
        name="task"
        title="Task"
        at={tool.startedAt}
        target={resolveTaskToolTarget(tool, relatedAgents)}
        targetKind="text"
        intent={tool.intent}
        meta={computeToolMeta(tool)}
        status={effectiveStatus}
        age={toolAge}
        took={toolTook}
        frame="card"
        confirm={isAsk ? 'card' : undefined}
        ask={isAsk ? tool.ask : undefined}
        approved={tool.approved}
        onAction={approvalHandlers}
      >
        {relatedAgents.map(ag =>
          renderAgentRow(ag, turnStatus, isBgRunning, now, callbacks.onToggleAgent)
        )}
      </tool>
    );
  }

  if (tool.isOmaTodo) {
    const snap = tool.todoSnapshot;
    const status = snap?.isError ? 'error' : isToolRunning ? 'running' : effectiveStatus;
    const nonEmptyPhases = snap && !snap.isError ? snap.phases.filter(p => p.tasks.length > 0) : [];
    const total = nonEmptyPhases.reduce((sum, p) => sum + p.tasks.length, 0);
    const done = nonEmptyPhases.reduce(
      (sum, p) => sum + p.tasks.filter(isTodoTaskFinished).length,
      0
    );
    const rawRec =
      tool.rawInput && typeof tool.rawInput === 'object' && !Array.isArray(tool.rawInput)
        ? (tool.rawInput as Record<string, unknown>)
        : tool.args;
    const inFlightOp = typeof rawRec?.op === 'string' ? rawRec.op.trim() : undefined;
    const failedText =
      tool.acpStatus === 'failed' ? (tool.failureOutputText?.trim() ?? '') : '';
    const target = snap
      ? !snap.isError && total > 0
        ? `${done}/${total}`
        : undefined
      : tool.acpStatus === 'failed'
        ? undefined
        : inFlightOp;
    const collapsed = snap
      ? false
      : tool.acpStatus === 'failed' && failedText.length > 0
        ? false
        : undefined;
    const errText = snap?.isError
      ? failedText || snap.text || 'Todo operation failed'
      : tool.acpStatus === 'failed'
        ? failedText
        : '';

    return (
      <tool
        key={nodeKey}
        role="omp.tool.todo"
        name="todo"
        title="Todo"
        at={tool.startedAt}
        target={target}
        targetKind={target ? 'text' : undefined}
        status={status}
        age={toolAge}
        took={toolTook}
        frame="card"
        preview="none"
        collapsed={collapsed}
        confirm={isAsk ? 'card' : undefined}
        ask={isAsk ? tool.ask : undefined}
        approved={tool.approved}
        onAction={approvalHandlers}
      >
        {errText ? (
          <text key="err" spans={[{ t: errText, s: 'error' }]} wrap="word" />
        ) : snap ? (
          total === 0 ? (
            <text
              key="empty"
              spans={[{ t: snap.text || 'No todos', s: 'muted' }]}
              wrap="word"
            />
          ) : (
            <checklist
              key="checklist"
              mode="full"
              phases={mapTodoPhasesToChecklist(nonEmptyPhases)}
            />
          )
        ) : undefined}
      </tool>
    );
  }

  if (tool.isUpdateSteps) {
    const isFailedCall = tool.acpStatus === 'failed';
    if (hideSuccessfulUpdateSteps && !isFailedCall && !isAsk) {
      return null;
    }
    const entries = isFailedCall ? undefined : tool.updateStepsEntries;
    const hasEntries = Boolean(entries && entries.length > 0);
    const failedCount = entries ? entries.filter(e => e.status === 'blocked').length : 0;
    const allFinished = hasEntries && entries!.every(e => isChecklistStatusFinished(e.status));
    const status = isToolRunning
      ? 'running'
      : effectiveStatus === 'error' || (allFinished && failedCount > 0)
        ? 'error'
        : effectiveStatus;
    const errorText = isFailedCall
      ? (tool.failureOutputText?.trim() ?? '')
      : status === 'error' && !hasEntries
        ? tool.outputText.trim()
        : '';
    const effectiveCollapsed = isAsk
      ? false
      : tool.userToggled
        ? tool.collapsed
        : isFailedCall && errorText.length > 0
          ? false
          : !expandAllTools;
    const hasBody = hasEntries || errorText.length > 0;
    const frame = isAsk || (hasBody && !effectiveCollapsed) ? 'card' : 'inline';

    return (
      <tool
        key={nodeKey}
        role="omp.tool.todo"
        name="todo"
        title="Todo"
        at={tool.startedAt}
        target={tool.target}
        targetKind={tool.target ? 'text' : undefined}
        status={status}
        age={toolAge}
        took={toolTook}
        frame={frame}
        collapsible={hasBody && !isAsk}
        collapsed={effectiveCollapsed}
        preview="none"
        confirm={isAsk ? 'card' : undefined}
        ask={isAsk ? tool.ask : undefined}
        approved={tool.approved}
        onToggle={ev =>
          callbacks.onToggleTool(tool.toolCallId, ev.collapsed ?? !effectiveCollapsed)
        }
        onAction={approvalHandlers}
      >
        {hasEntries && entries ? (
          <checklist
            key="checklist"
            mode="full"
            phases={[
              {
                id: 'plan',
                title: 'Plan',
                items: entries.map(e => ({
                  id: e.id,
                  text: e.text,
                  status: e.status,
                  note: e.priority ? `[${e.priority}]` : undefined,
                })),
              },
            ]}
          />
        ) : errorText ? (
          <text key="err" spans={[{ t: errorText, s: 'error' }]} wrap="word" />
        ) : null}
      </tool>
    );
  }

  const bodyNodes = renderToolBody(tool, toolPreviewLines, turnStatus, now);
  const hasBody = bodyNodes.length > 0;
  const frame = resolveToolFrame(tool, toolDisplayMode, isPendingOrRunning);
  const isEditOrWrite = tool.displayName === 'edit' || tool.displayName === 'write';
  const rawLower = (tool.rawName ?? '').toLowerCase();
  const isIrcTool = rawLower === 'send_message' || tool.displayName === 'irc';
  const isWaitTool =
    rawLower === 'wait' ||
    rawLower === 'swarm_wait' ||
    rawLower === 'schedule';
  const toolRole = isIrcTool ? 'omp.tool.irc' : `omp.tool.${tool.displayName}`;
  const effectiveCollapsed = isAsk
    ? false
    : tool.userToggled
      ? tool.collapsed
      : expandAllTools
        ? false
        : isEditOrWrite && isPendingOrRunning
          ? false
          : tool.collapsed;
  const href = resolveToolFileHref(tool);
  const meta = computeToolMeta(tool);
  const previewProp =
    tool.displayName === 'bash'
      ? hasBody && (toolDisplayMode === 'all' || isToolRunning)
        ? ('children' as const)
        : ('none' as const)
      : frame === 'inline'
        ? ('none' as const)
        : toolDisplayMode === 'compact' && isEditOrWrite && effectiveCollapsed && !isPendingOrRunning
          ? ('none' as const)
          : hasBody
            ? { lines: toolPreviewLines }
            : undefined;

  const toolNode = (
    <tool
      key={nodeKey}
      role={toolRole}
      name={tool.displayName}
      title={resolveToolVerbTitle(tool)}
      at={tool.startedAt}
      target={tool.target}
      targetKind={tool.targetKind}
      intent={tool.intent}
      href={href}
      meta={meta}
      exit={tool.exitCode !== 0 ? tool.exitCode : undefined}
      status={effectiveStatus}
      expired={tool.timedOut && tool.outputText.trim().length === 0 ? true : undefined}
      age={toolAge}
      took={toolTook}
      frame={frame}
      collapsible={hasBody && !isAsk}
      collapsed={effectiveCollapsed}
      preview={previewProp}
      confirm={isAsk ? 'card' : undefined}
      ask={isAsk ? tool.ask : undefined}
      approved={tool.approved}
      onToggle={ev =>
        callbacks.onToggleTool(tool.toolCallId, ev.collapsed ?? !effectiveCollapsed)
      }
      onAction={approvalHandlers}
    >
      {bodyNodes}
    </tool>
  );

  if (isWaitTool && isPendingOrRunning) {
    return (
      <col key={nodeKey} gap="xs">
        {toolNode}
        <row key="wait" role="omp.wait.job" gap="sm" align="center">
          <progress key="prog" label={tool.intent || tool.target || tool.title} />
        </row>
      </col>
    );
  }
  return toolNode;
}

function renderNotice(
  notice: NoticeItem,
  onToggleNotice: (noticeId: string, collapsed: boolean) => void,
  nodeKey: string = notice.id
): JSX.Element {
  if (notice.kind === 'compaction') {
    return (
      <section
        key={nodeKey}
        role="omp.compaction"
        head={notice.text}
        collapsible
        collapsed={notice.collapsed}
        onToggle={ev => onToggleNotice(notice.id, ev.collapsed ?? !notice.collapsed)}
      >
        <text
          key="caption"
          role="omp.compaction.caption"
          spans={[
            {
              t: notice.status
                ? `Compaction · ${notice.status}`
                : 'Compacted context summary',
              s: 'muted',
            },
          ]}
        />
        {notice.summaryText.length > 0 ? (
          <md key="summary" text={notice.summaryText} />
        ) : null}
      </section>
    );
  }

  return (
    <row
      key={nodeKey}
      role={`omp.notice.${notice.level}`}
      chatPart="notice"
      at={notice.timestamp}
      tone={notice.level}
      gap="sm"
      align="start"
    >
      <icon
        key="icon"
        name={notice.level === 'info' ? 'info' : 'warn'}
        tone={notice.level}
      />
      <text key="text" text={notice.text} wrap="word" grow={1} shrink={1} />
    </row>
  );
}

function renderQuestionMetaBanner(
  card: ActiveQuestionCard,
  queuedQuestionCount: number,
  locale: SupportedLocale = 'en',
): JSX.Element | null {
  if (card.mode !== 'form') return null;
  const isZh = locale === 'zh-CN';
  const trimmedMessage = card.message?.trim() ?? '';
  const firstPrompt = card.items[0]?.prompt?.trim() ?? '';
  const showMessage = trimmedMessage.length > 0 && trimmedMessage !== firstPrompt;
  if (!showMessage && queuedQuestionCount <= 0) return null;

  return (
    <row key="questions-meta" role="oma.questions.meta" gap="sm" align="center">
      <icon key="icon" name="question" tone="info" />
      {showMessage ? (
        <text key="msg" spans={[{ t: trimmedMessage, s: 'muted' }]} wrap="word" grow={1} shrink={1} />
      ) : (
        <text
          key="msg"
          spans={[{ t: isZh ? '仍有其他待回答问题' : 'Additional questions pending', s: 'muted' }]}
          wrap="word"
          grow={1}
          shrink={1}
        />
      )}
      {queuedQuestionCount > 0 ? (
        <badge
          key="queued"
          text={isZh ? `+${queuedQuestionCount} 排队中` : `+${queuedQuestionCount} queued`}
          tone="warning"
        />
      ) : null}
    </row>
  );
}

function renderQuestionCard(
  card: ActiveQuestionCard,
  queuedQuestionCount: number,
  callbacks: TranscriptCallbacks,
  locale: SupportedLocale = 'en',
): JSX.Element {
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  if (card.mode === 'url') {
    return (
      <card
        key="questions"
        head={card.message || (isZh ? '需要外部操作' : 'External Action Required')}
        icon="globe"
        tone="warning"
        end={
          queuedQuestionCount > 0 ? (
            <badge
              key="queued"
              text={isZh ? `+${queuedQuestionCount} 排队中` : `+${queuedQuestionCount} queued`}
              tone="warning"
            />
          ) : undefined
        }
      >
        <col key="body" gap="sm">
          {card.url ? (
            <text
              key="url"
              spans={[
                { t: isZh ? '打开链接：' : 'Open link: ', s: 'muted' },
                { t: card.url, s: 'link', href: card.url },
              ]}
            />
          ) : null}
          <row key="actions" gap="sm">
            <button
              key="accept"
              text={isZh ? '完成' : 'Done'}
              variant="primary"
              size="sm"
              onClick={() => callbacks.onQuestionSubmit({})}
            />
            <button
              key="decline"
              text={tr('common.decline')}
              size="sm"
              onClick={() => callbacks.onQuestionDecline()}
            />
            <button
              key="cancel"
              text={tr('common.cancel')}
              keys={['esc']}
              size="sm"
              variant="quiet"
              onClick={() => callbacks.onQuestionCancel()}
            />
          </row>
        </col>
      </card>
    );
  }

  const otherInputs = card.items
    .filter(q => Boolean(q.other))
    .map(q => {
      const draftVal = card.otherDrafts[q.id] ?? '';
      const placeholder =
        typeof q.other === 'object' && q.other.placeholder
          ? q.other.placeholder
          : isZh
            ? '请输入你的回答…'
            : 'Type your answer...';
      return (
        <input
          key={`${q.id}.other`}
          text={draftVal}
          cursor={draftVal.length}
          placeholder={placeholder}
          onEdit={ev => callbacks.onQuestionOtherEdit(q.id, ev)}
          onFocus={() => callbacks.onQuestionOtherFocus(q.id)}
        />
      );
    });

  return (
    <questions
      key="questions"
      variant="steps"
      step={card.step}
      answers={card.answers}
      items={card.items.map(q => ({
        id: q.id,
        prompt: q.prompt,
        description: q.description,
        choices: q.choices,
        multi: q.multi,
        other: q.other,
        required: q.required,
      }))}
      onChange={ev => {
        if (ev.item === undefined) return;
        const val = ev.value;
        if (typeof val === 'string') {
          callbacks.onQuestionChange(ev.item, val);
        } else if (Array.isArray(val)) {
          callbacks.onQuestionChange(
            ev.item,
            val.filter((item): item is string => typeof item === 'string')
          );
        }
      }}
      onAction={{
        submit: ev => {
          const val =
            typeof ev.value === 'object' && ev.value !== null && !Array.isArray(ev.value)
              ? (ev.value as Record<string, unknown>)
              : typeof ev.values === 'object' && ev.values !== null && !Array.isArray(ev.values)
                ? (ev.values as Record<string, unknown>)
                : {};
          callbacks.onQuestionSubmit(val);
        },
        back: () => callbacks.onQuestionBack?.(),
        next: () => callbacks.onQuestionNext?.(),
        skip: () => callbacks.onQuestionSkip?.(),
        decline: () => callbacks.onQuestionDecline(),
        cancel: () => callbacks.onQuestionCancel(),
      }}
    >
      {otherInputs}
    </questions>
  );
}

function renderAnsweredQuestionFold(
  item: AnsweredQuestionItem,
  onToggle: ((id: string, collapsed: boolean) => void) | undefined,
  nodeKey: string,
): JSX.Element {
  return (
    <col key={nodeKey} role="omp.ask.fold" at={item.at} gap="xs">
      <row
        key="head"
        role="omp.ask.fold.head"
        gap="xs"
        align="center"
        actions={{ click: 'toggle' }}
        onClick={() => onToggle?.(item.id, !item.collapsed)}
      >
        <text key="mark" role="omp.ask.fold.mark" spans={[{ t: '?', s: 'accent strong' }]} wrap="none" />
        <text
          key="question"
          role="omp.ask.fold.question"
          spans={[{ t: item.prompt, s: 'muted' }]}
          wrap="none"
          truncate="end"
          grow={1}
        />
        <text
          key="answer"
          role="omp.ask.fold.answer"
          spans={[{ t: item.answer, s: 'strong' }]}
          wrap="none"
          truncate="end"
        />
      </row>
      {!item.collapsed && item.note ? (
        <text key="note" role="omp.ask.fold.note" spans={[{ t: item.note, s: 'dim' }]} wrap="word" />
      ) : null}
    </col>
  );
}

function renderFleetReceiptBlock(
  receipt: FleetReceiptRecord,
  onTrayAction: ((act: string, ref: string) => void) | undefined,
  nodeKey: string,
): JSX.Element {
  const tone = trayTone(receipt.status);
  const glyph = TRAY_GLYPHS[receipt.status];
  return (
    <col key={nodeKey} role="omp.status-block" chatPart="notice" at={receipt.at} gap="xs">
      <col key="receipt" role="omp.fleet.receipt" ref={receipt.ref} status={receipt.status} gap="xs">
        <row key="head" role="omp.fleet.receipt.head" gap="xs" align="center">
          <text key="glyph" role="omp.fleet.receipt.glyph" spans={[{ t: glyph, s: tone }]} wrap="none" />
          <text key="name" role="omp.fleet.receipt.name" spans={[{ t: receipt.name, s: 'strong' }]} wrap="none" />
          <text key="verb" role="omp.fleet.receipt.verb" spans={[{ t: receipt.verb, s: 'muted' }]} wrap="none" />
          {receipt.meta ? (
            <text key="meta" role="omp.fleet.receipt.meta" spans={[{ t: receipt.meta, s: 'dim mono' }]} wrap="none" />
          ) : null}
        </row>
        {receipt.line ? (
          <text key="line" role="omp.fleet.receipt.line" text={receipt.line} wrap="word" />
        ) : null}
        {receipt.openable || receipt.retryable ? (
          <row key="acts" role="omp.fleet.receipt.acts" gap="xs" align="center">
            {receipt.openable ? (
              <button
                key="show"
                size="sm"
                text="Show"
                actions={{ click: `tray.open=${receipt.ref}` }}
                onClick={() => onTrayAction?.('tray.open', receipt.ref)}
              />
            ) : null}
            {receipt.retryable ? (
              <button
                key="retry"
                size="sm"
                text="Retry"
                actions={{ click: `tray.retry=${receipt.ref}` }}
                onClick={() => onTrayAction?.('tray.retry', receipt.ref)}
              />
            ) : null}
          </row>
        ) : null}
      </col>
    </col>
  );
}

function renderFleetSentRow(sent: FleetSentRecord, nodeKey: string): JSX.Element {
  return (
    <row key={nodeKey} role="omp.fleet.sent" ref={sent.ref} at={sent.at} gap="xs" align="center">
      <text
        key="to"
        role="omp.fleet.sent.to"
        spans={[{ t: `You → ${sent.to}:`, s: 'accent strong' }]}
        wrap="none"
      />
      <text key="text" text={sent.text} wrap="word" grow={1} />
    </row>
  );
}

function renderIrcCard(
  msg: IrcMessageRecord,
  now: number,
  onToggle: ((id: string, collapsed: boolean) => void) | undefined,
  nodeKey: string,
): JSX.Element {
  const role = msg.direction === 'relay' ? 'omp.irc.relay' : 'omp.irc.incoming';
  const head = msg.to ? `IRC ${msg.from} → ${msg.to}` : `IRC ← ${msg.from}`;
  return (
    <card
      key={nodeKey}
      role={role}
      at={msg.at}
      head={head}
      icon="message"
      collapsible
      collapsed={msg.collapsed}
      onToggle={ev => onToggle?.(msg.id, ev.collapsed ?? !msg.collapsed)}
    >
      <row key="age" gap="xs" align="center">
        <elapsed key="elapsed" age={Math.max(0, now - msg.at)} format="short" />
        <text key="ago" text="ago" />
      </row>
      <md key="body" text={msg.text} />
    </card>
  );
}

type TimelineGroup =
  | { readonly kind: 'assistant'; readonly key: string; readonly refs: TurnTimelineRef[] }
  | { readonly kind: 'read-group'; readonly key: string; readonly tools: ToolCallItem[] }
  | { readonly kind: 'hidden-tools'; readonly key: string; readonly tools: ToolCallItem[] }
  | { readonly kind: 'tool'; readonly tool: ToolCallItem }
  | { readonly kind: 'notice'; readonly notice: NoticeItem }
  | { readonly kind: 'receipt'; readonly receipt: FleetReceiptRecord }
  | { readonly kind: 'sent'; readonly sent: FleetSentRecord }
  | { readonly kind: 'irc'; readonly irc: IrcMessageRecord }
  | { readonly kind: 'ask-fold'; readonly askFold: AnsweredQuestionItem };

function isRoutineCollapsibleTool(
  tool: ToolCallItem,
  relatedAgents: readonly SubagentEntry[],
  turnStatus: TranscriptTurn['status'],
): boolean {
  if (relatedAgents.length > 0) return false;
  if (tool.status === 'ask') return false;
  if (tool.backgroundRunning) return false;
  if (
    (tool.status === 'pending' || tool.status === 'running') &&
    tool.endedAt === undefined &&
    turnStatus === 'streaming'
  ) {
    return false;
  }
  return true;
}

function isGroupableReadTool(
  tool: ToolCallItem,
  relatedAgents: readonly SubagentEntry[],
  turnStatus: TranscriptTurn['status'],
): boolean {
  return (
    tool.displayName === 'read' &&
    tool.status === 'done' &&
    isRoutineCollapsibleTool(tool, relatedAgents, turnStatus)
  );
}

function summarizeReadGroupPreview(tools: readonly ToolCallItem[]): string {
  const names: string[] = [];
  for (const tool of tools) {
    const raw = tool.target?.trim() || tool.title.trim();
    const base = raw ? splitPathDirAndName(raw).name : '';
    if (base && !names.includes(base)) {
      names.push(base);
    }
  }
  if (names.length === 0) return '';
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
}

function sumToolDurationMs(tools: readonly ToolCallItem[]): number {
  let totalTookMs = 0;
  for (const tool of tools) {
    const ms =
      tool.tookMs !== undefined
        ? tool.tookMs
        : !tool.replayed && tool.endedAt !== undefined
          ? Math.max(0, tool.endedAt - tool.startedAt)
          : 0;
    totalTookMs += ms;
  }
  return totalTookMs;
}

function groupTurnTimeline(
  turn: TranscriptTurn,
  options: { readonly showThinking: boolean; readonly toolDisplayMode: ToolDisplayMode } = {
    showThinking: true,
    toolDisplayMode: 'all',
  },
): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  // Track hidden thought barriers so toggling `showThinking` off never re-merges
  // a surviving assistant prose block into an earlier (potentially evicted) prose group's key.
  let hiddenThoughtBarrier = false;

  for (const ref of turn.timeline) {
    if (ref.kind === 'thought') {
      const thought = turn.thoughts.find(t => t.id === ref.id);
      const isLiveThought = Boolean(
        thought &&
          thought.status === 'running' &&
          thought.endedAt === undefined &&
          turn.status === 'streaming'
      );
      if (!options.showThinking && !isLiveThought) {
        hiddenThoughtBarrier = true;
        continue;
      }
      // Keep thought-only `<col role="omp.assistant">` nodes separate from assistant prose
      // so Tern's native `Worked for ...` work-collapsing engine absorbs a trailing thought
      // right after tool calls into the collapsed work summary instead of leaving a lone
      // `Thought >` stranded above the final reply.
      const prev = groups[groups.length - 1];
      if (!hiddenThoughtBarrier && prev && prev.kind === 'assistant' && prev.refs.every(r => r.kind === 'thought')) {
        prev.refs.push(ref);
      } else {
        groups.push({ kind: 'assistant', key: `assistant-${ref.id}`, refs: [ref] });
      }
      hiddenThoughtBarrier = false;
      continue;
    }

    if (ref.kind === 'assistant') {
      const prev = groups[groups.length - 1];
      if (!hiddenThoughtBarrier && prev && prev.kind === 'assistant' && prev.refs.every(r => r.kind === 'assistant')) {
        prev.refs.push(ref);
      } else {
        groups.push({ kind: 'assistant', key: `assistant-${ref.id}`, refs: [ref] });
      }
      hiddenThoughtBarrier = false;
      continue;
    }

    hiddenThoughtBarrier = false;

    if (ref.kind === 'tool') {
      const tool = turn.toolCalls.find(t => t.toolCallId === ref.id);
      if (!tool) continue;
      const relatedAgents = turn.agents.filter(a => a.toolCallId === tool.toolCallId);
      const isRoutine = isRoutineCollapsibleTool(tool, relatedAgents, turn.status);

      if (options.toolDisplayMode === 'hidden' && isRoutine) {
        const prev = groups[groups.length - 1];
        if (prev && prev.kind === 'hidden-tools') {
          prev.tools.push(tool);
        } else {
          groups.push({
            kind: 'hidden-tools',
            key: `activity-${tool.toolCallId}`,
            tools: [tool],
          });
        }
        continue;
      }

      // In both 'all' and 'compact' modes, emit ONLY native top-level `<tool>` nodes
      // (never custom `<section>` wrappers like `oma.tool.group`), so Tern's native
      // `.sf-work-head` / `.sf-work` work-sequence collapsing engine folds an entire
      // thought + tool run seamlessly without breaking the chain.
      // Consecutive completed Reads aggregate into a single native `<tool role="omp.tool.read">`
      // matching `omp`'s `ReadToolGroupComponent`.
      if (isGroupableReadTool(tool, relatedAgents, turn.status)) {
        const prev = groups[groups.length - 1];
        if (prev && prev.kind === 'read-group') {
          prev.tools.push(tool);
          continue;
        }
        if (
          prev &&
          prev.kind === 'tool' &&
          isGroupableReadTool(
            prev.tool,
            turn.agents.filter(a => a.toolCallId === prev.tool.toolCallId),
            turn.status,
          )
        ) {
          groups[groups.length - 1] = {
            kind: 'read-group',
            key: `read-group-${prev.tool.toolCallId}`,
            tools: [prev.tool, tool],
          };
          continue;
        }
      }

      groups.push({ kind: 'tool', tool });
      continue;
    }

    if (ref.kind === 'notice') {
      const notice = turn.notices.find(n => n.id === ref.id);
      if (!notice) continue;
      groups.push({ kind: 'notice', notice });
      continue;
    }

    if (ref.kind === 'receipt') {
      const receipt = turn.fleetReceipts?.find(r => r.id === ref.id);
      if (receipt) groups.push({ kind: 'receipt', receipt });
      continue;
    }

    if (ref.kind === 'sent') {
      const sent = turn.fleetSent?.find(s => s.id === ref.id);
      if (sent) groups.push({ kind: 'sent', sent });
      continue;
    }

    if (ref.kind === 'irc') {
      const irc = turn.ircMessages?.find(m => m.id === ref.id);
      if (irc) groups.push({ kind: 'irc', irc });
      continue;
    }

    if (ref.kind === 'ask-fold') {
      const askFold = turn.answeredQuestions?.find(q => q.id === ref.id);
      if (askFold) groups.push({ kind: 'ask-fold', askFold });
    }
  }

  return groups;
}

function renderTurnFooterNodes(
  turn: TranscriptTurn,
  callbacks: TranscriptCallbacks,
  locale: SupportedLocale = 'en',
): JSX.Element[] {
  if (turn.status === 'streaming') return [];
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  const nodes: JSX.Element[] = [];

  if (turn.status === 'cancelled') {
    nodes.push(
      <text
        key="abort"
        role="omp.assistant.abort"
        wrap="word"
        spans={[{ t: tr('transcript.turn.aborted'), s: 'error' }]}
      />
    );
  }

  if (turn.status === 'error' && turn.errorMessage) {
    const errMsg = turn.errorMessage;
    nodes.push(
      <card
        key="error"
        role="omp.error"
        tone="error"
        icon="warn"
        head={tr('transcript.error.head')}
      >
        <col key="body" gap="sm">
          <text
            key="msg"
            role="omp.error.message"
            spans={[{ t: errMsg, s: 'mono' }]}
            lines={8}
            wrap="word"
          />
          <row key="actions" role="omp.error.actions" gap="sm" align="center">
            <button
              key="retry"
              role="omp.error.action"
              text={tr('common.retry')}
              keys={['f5']}
              icon="restart"
              variant="primary"
              size="sm"
              actions={{ click: 'error.retry' }}
              onClick={() => callbacks.onRetryTurn?.(turn.index)}
            />
            <button
              key="copy"
              role="omp.error.action"
              text={isZh ? '复制错误' : 'Copy error'}
              icon="copy"
              size="sm"
              actions={{ click: 'error.copy' }}
              onClick={() =>
                callbacks.onCopyError
                  ? callbacks.onCopyError(errMsg)
                  : callbacks.onCopyMessage(errMsg)
              }
            />
            <button
              key="model"
              role="omp.error.action"
              text={isZh ? tr('transcript.error.switchModel') : 'Switch model'}
              keys={['alt+p']}
              icon="model"
              size="sm"
              actions={{ click: 'error.switch-model' }}
              onClick={() => callbacks.onSwitchModel?.()}
            />
          </row>
        </col>
      </card>
    );
  }

  if (turn.status === 'done' && turn.assistantText.trim().length > 0) {
    const footer = formatTurnUsageFooter(turn, isZh);
    nodes.push(
      <row
        key="turn-usage"
        role="omp.turn.usage"
        title={footer.tooltip}
        gap="xs"
        align="center"
      >
        <icon
          key="copy"
          name="copy"
          role="omp.turn.copy"
          title={isZh ? '复制回复' : 'Copy answer'}
          aria={isZh ? '复制回复' : 'Copy answer'}
          actions={{ click: 'copy-answer' }}
          onClick={() => callbacks.onCopyAnswer(turn.assistantText)}
        />
        <text key="dot" text="·" />
        <text key="text" text={footer.text} />
      </row>
    );
  }

  return nodes;
}

/**
 * Main transcript region aligned 1:1 with `omp`'s native flat TSP layout:
 * - Root `<col role="omp.transcript">` with **flat direct children** (`main.t<N>-user`,
 *   `main.t<N>-assistant-*`, `main.t<N>-<toolCallId>`, `main.t<N>-read-group-*`, etc.)
 *   so Tern's native `.sf-main >` selectors activate automatically:
 *   - `.sf-work-head` / `.sf-work` / `.sf-folded` automatic work-sequence collapsing
 *   - `.sf-thought-lead` / `.sf-thought-more` / `.sf-thought-gone` consecutive thought merging
 *   - Chat Reader measure, Chat Spine timeline dots, `omp-arrive` animation, and frameless tools
 * - Individual top-level nodes are settled via `RenderScheduler.settleTurn()` and filtered on `GoneEvent`.
 */
export function TranscriptView(props: TranscriptViewProps): JSX.Element {
  const { state, turns, version, toolPreviewLines, evictedNodeIds, callbacks } = props;
  const readOnlySubagent = Boolean(props.readOnlySubagent);
  const hideSuccessfulUpdateSteps = state.activeTodoProvider === 'native';
  const locale = state.locale ?? 'en';
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  const hasCompactedHistory = Boolean(props.hasCompactedHistory);
  const compactedHistoryExpanded = Boolean(props.compactedHistoryExpanded);
  const hiddenCompactedTurnCount = props.hiddenCompactedTurnCount ?? 0;
  const totalCompactedTurnCount = props.totalCompactedTurnCount ?? hiddenCompactedTurnCount;
  const now = props.now ?? Date.now();
  const lastTurn = turns[turns.length - 1];
  const isEvicted = (key: string): boolean => Boolean(evictedNodeIds?.has(`main.${key}`));

  const rawAgyVersion = (state.agentVersion ?? state.agentInfo?.version)?.trim();
  const agyVersionLabel = rawAgyVersion
    ? `Antigravity Cli v${rawAgyVersion.replace(/^v/i, '')}`
    : undefined;
  const welcomeVersionSpans: readonly SpanData[] = agyVersionLabel
    ? [
        { t: `v${version}`, s: 'dim mono' },
        { t: ' · ', s: 'dim' },
        { t: agyVersionLabel, s: 'dim mono' },
      ]
    : [{ t: `v${version}`, s: 'dim mono' }];

  const welcomeTipSpans: readonly (string | SpanData)[] = [
    { t: 'Type ', s: 'muted' },
    { t: '/resume', s: 'code' },
    { t: ' to restore sessions, ', s: 'muted' },
    { t: '/model', s: 'code' },
    { t: ' to switch models, ', s: 'muted' },
    { t: '/settings', s: 'code' },
    { t: ' for preferences, or ', s: 'muted' },
    { t: '/help', s: 'code' },
    { t: ' for shortcuts', s: 'muted' },
  ];

  return (
    <col role="omp.transcript">
      {turns.length === 0 && !hasCompactedHistory && !readOnlySubagent ? (
        <card key="welcome" role="omp.welcome" chatPart="welcome">
          <row key="lockup" align="center" gap="md" role="omp.welcome.lockup">
            {state.welcomeLogoBlobId ? (
              <image
                key="logo"
                blob={state.welcomeLogoBlobId}
                alt="oma"
                w={WELCOME_LOGO_WIDTH}
                h={WELCOME_LOGO_HEIGHT}
                role="omp.welcome.logo"
              />
            ) : (
              <image
                key="logo"
                builtin="omp"
                alt="oma"
                w={128}
                role="omp.welcome.logo"
              />
            )}
            <col key="mark" role="omp.welcome.mark">
              <text
                key="omp.welcome.wordmark"
                wrap="none"
                role="omp.welcome.wordmark"
                spans={[{ t: 'oma', s: 'strong' }]}
              />
              <text
                key="omp.welcome.version"
                wrap="none"
                role="omp.welcome.version"
                spans={welcomeVersionSpans}
              />
            </col>
          </row>
          <row key="tip" gap="sm" align="start" role="omp.welcome.tip">
            <icon key="icon" name="lightbulb" role="omp.welcome.tip-icon" />
            <text
              key="text"
              wrap="word"
              role="omp.welcome.tip-text"
              spans={welcomeTipSpans}
            />
          </row>
        </card>
      ) : null}

      {hasCompactedHistory ? (
        <row
          key="compacted-history"
          role="omp.compaction.hidden"
          align="center"
          gap="sm"
        >
          <icon key="icon" name="info" role="omp.compaction.hidden-icon" />
          <text
            key="label"
            grow={1}
            shrink={1}
            wrap="word"
            spans={[
              {
                t: compactedHistoryExpanded
                  ? `Showing ${totalCompactedTurnCount} earlier compacted ${totalCompactedTurnCount === 1 ? 'turn' : 'turns'}`
                  : `${hiddenCompactedTurnCount} earlier ${hiddenCompactedTurnCount === 1 ? 'turn' : 'turns'} hidden after compaction`,
                s: 'muted',
              },
            ]}
          />
          <button
            key="toggle"
            role="omp.compaction.toggle"
            text={
              compactedHistoryExpanded
                ? isZh
                  ? '收起早期记录'
                  : 'Hide earlier'
                : isZh
                  ? '展开早期记录'
                  : 'Show earlier'
            }
            size="sm"
            variant="quiet"
            onClick={() => callbacks.onToggleCompactedHistory?.(!compactedHistoryExpanded)}
          />
        </row>
      ) : null}

      {turns.flatMap(turn => {
        const turnPrefix = `t${turn.index}-`;
        const isLastTurn = lastTurn?.index === turn.index;
        const canMemoizeTurn = turn.status !== 'streaming' && !isLastTurn;
        const turnMemoKey = canMemoizeTurn
          ? computeCompletedTurnMemoKey(turn, state, toolPreviewLines, evictedNodeIds)
          : '';
        if (canMemoizeTurn) {
          const cached = completedTurnNodesCache.get(turn);
          if (cached && cached.key === turnMemoKey) {
            return cached.nodes;
          }
        }

        const lastTimelineRef = turn.timeline[turn.timeline.length - 1];
        const groups = groupTurnTimeline(turn, {
          showThinking: state.showThinking,
          toolDisplayMode: state.toolDisplayMode,
        });
        const stepTelemetryByToolId = new Map<string, StepTelemetry>();
        for (const step of turn.stepTelemetries ?? []) {
          if (step.stepInputTokens + step.stepCacheReadTokens + step.stepOutputTokens > 0) {
            stepTelemetryByToolId.set(step.anchorToolCallId, step);
          }
        }
        const footerNodes = renderTurnFooterNodes(turn, callbacks, locale);

        let lastAssistantGroupIdx = -1;
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i];
          if (g?.kind === 'assistant' && g.refs.some(r => r.kind === 'assistant')) {
            lastAssistantGroupIdx = i;
            break;
          }
        }

        const userImageAttachments =
          turn.user?.attachments.filter(att => att.kind === 'image' && Boolean(att.blobId)) ?? [];
        const userBadgeAttachments =
          turn.user?.attachments.filter(
            att => att.kind === 'file' || (att.kind === 'image' && !att.blobId),
          ) ?? [];

        const userTs = turn.user ? (turn.user.createdAt || turn.user.timestamp) : 0;
        const userTimeDisplay = turn.user
          ? formatTurnTime(userTs, state.hour12)
          : '';
        const userTimeFull = turn.user
          ? formatFullLocalTime(userTs, state.hour12)
          : '';

        const turnNodes: JSX.Element[] = [];

        if (turn.branched) {
          const branchKey = `${turnPrefix}branch`;
          if (!isEvicted(branchKey)) {
            turnNodes.push(
              <rule key={branchKey} role="omp.branch" variant="pin" label="Branch" icon="branch" />
            );
          }
        }

        if (turn.user) {
          const userKey = `${turnPrefix}user`;
          if (!isEvicted(userKey)) {
            turnNodes.push(
              <card
                key={userKey}
                role="omp.user"
                chatPart="prompt"
                at={userTs > 0 ? userTs : undefined}
                tone="user"
                actions={{
                  menu: [
                    { id: 'copy-message', label: tr('transcript.menu.copyMessage'), icon: 'copy' },
                    { id: 'edit-resend', label: tr('transcript.menu.editResend'), icon: 'pencil' },
                    { id: 'retry-turn', label: tr('transcript.menu.retryTurn'), icon: 'restart' },
                    ...(state.supportsFork &&
                    !readOnlySubagent &&
                    turn.status !== 'streaming' &&
                    turn.forkMessageId &&
                    callbacks.onForkTurn
                      ? [{ id: 'fork-turn', label: tr('transcript.menu.forkTurn'), icon: 'git-branch' as const }]
                      : []),
                  ],
                }}
                onMenu={{
                  'copy-message': () => callbacks.onCopyMessage(turn.user!.text),
                  'edit-resend': () => callbacks.onEditAndResend?.(turn.user!.text),
                  'retry-turn': () => callbacks.onRetryTurn?.(turn.index),
                  'fork-turn': () => {
                    if (turn.forkMessageId) {
                      callbacks.onForkTurn?.(turn.index, turn.forkMessageId);
                    }
                  },
                }}
              >
                <row key="tools" gap="xs" align="center" role="omp.user.tools">
                  <icon
                    key="copy"
                    name="copy"
                    role="omp.user.tool"
                    title={tr('transcript.menu.copyMessage')}
                    aria={tr('transcript.menu.copyMessage')}
                    actions={{ click: 'copy-message' }}
                    onClick={() => callbacks.onCopyMessage(turn.user!.text)}
                  />
                  <text key="dot" text="·" />
                  <text
                    key="time"
                    role="omp.user.time"
                    title={userTimeFull}
                    spans={[{ t: userTimeDisplay, s: 'dim mono' }]}
                  />
                </row>

                {userImageAttachments.length > 0 ? (
                  <row key="images" gap="sm" wrap align="start" role="omp.user.images">
                    {userImageAttachments.map(img => (
                      <image key={img.id} blob={img.blobId} alt={img.name} />
                    ))}
                  </row>
                ) : null}

                {turn.user.text.length > 0 ? (
                  <md key="body" text={turn.user.text} cwd={state.displayCwd} icons />
                ) : null}

                {userBadgeAttachments.length > 0 ? (
                  <row key="badges" gap="xs" justify="end" role="omp.user.badges">
                    {userBadgeAttachments.map(att => (
                      <attachment
                        key={att.id}
                        name={att.name}
                        ext={att.ext}
                        mime={att.mime}
                        size={att.size}
                        blob={att.blobId}
                        path={att.path}
                        variant="chip"
                      />
                    ))}
                  </row>
                ) : null}
              </card>
            );
          }
        }

        groups.forEach((group, groupIdx) => {
          if (group.kind === 'assistant') {
            const nodeKey = `${turnPrefix}${group.key}`;
            if (isEvicted(nodeKey)) return;
            const isFinalAssistantGroup = groupIdx === lastAssistantGroupIdx;
            const canForkAssistant = Boolean(
              !readOnlySubagent &&
                isFinalAssistantGroup &&
                turn.status !== 'streaming' &&
                state.supportsFork &&
                turn.forkMessageId &&
                callbacks.onForkTurn
            );
            const firstRef = group.refs[0];
            const replyAt =
              firstRef?.kind === 'thought'
                ? (turn.thoughts.find(t => t.id === firstRef.id)?.startedAt ?? turn.startedAt)
                : firstRef?.kind === 'assistant'
                  ? (turn.assistantSegments.find(s => s.id === firstRef.id)?.startedAt ??
                    turn.startedAt)
                  : turn.startedAt;
            turnNodes.push(
              <col
                key={nodeKey}
                role={turn.rewound ? 'omp.assistant.rewound' : 'omp.assistant'}
                chatPart="reply"
                at={replyAt}
                {...(canForkAssistant
                  ? {
                      actions: {
                        menu: [
                          { id: 'fork-turn', label: tr('transcript.menu.forkTurn'), icon: 'git-branch' },
                        ],
                      },
                      onMenu: {
                        'fork-turn': () => {
                          if (turn.forkMessageId) {
                            callbacks.onForkTurn?.(turn.index, turn.forkMessageId);
                          }
                        },
                      },
                    }
                  : {})}
              >
                {turn.rewound ? (
                  <badge key="rewound-tag" role="omp.assistant.rewound-tag" text={isZh ? '已回退' : 'rewound'} tone="muted" />
                ) : null}
                {turn.recovered ? (
                  <section key="recovered" role="omp.assistant.recovered" head={isZh ? '已恢复' : 'Recovered'} collapsible collapsed={true} />
                ) : null}
                {turn.status === 'streaming' &&
                isLastTurn &&
                group.refs.length === 0 &&
                !turn.assistantText ? (
                  <section
                    key="request"
                    role="omp.assistant.request"
                    head={
                      <row gap="xs" align="center">
                        <spinner key="spin" style="starburst" role="omp.assistant.request.spin" />
                        <text key="lbl" spans={[{ t: isZh ? '请求中…' : 'Requesting…', s: 'muted' }]} />
                      </row>
                    }
                  />
                ) : null}
                {group.refs.map(ref => {
                  if (ref.kind === 'thought') {
                    const thought = turn.thoughts.find(t => t.id === ref.id);
                    if (!thought) return null;
                    const isLive =
                      thought.status === 'running' &&
                      thought.endedAt === undefined &&
                      turn.status === 'streaming';
                    if (!state.showThinking && !isLive) return null;
                    const elapsedMs = isLive
                      ? Math.max(0, now - thought.startedAt)
                      : thought.tookMs !== undefined
                        ? thought.tookMs
                        : thought.replayed
                          ? undefined
                          : thought.endedAt !== undefined
                            ? Math.max(0, thought.endedAt - thought.startedAt)
                            : turn.endedAt !== undefined
                              ? Math.max(0, turn.endedAt - thought.startedAt)
                              : undefined;
                    const durText =
                      elapsedMs !== undefined ? formatThoughtDuration(elapsedMs) : undefined;
                    const effectiveOpen = thought.open;
                    const thoughtTokens = estimateTokensFromText(thought.text);
                    const thoughtTokenTitle =
                      thoughtTokens > 0
                        ? `${formatCompactTokenCount(thoughtTokens)} tokens`
                        : undefined;
                    const liveThoughtTps =
                      isLive &&
                      state.sessionMetrics?.isStreamingTps &&
                      state.sessionMetrics.currentTps !== null &&
                      state.sessionMetrics.currentTps >= 0.05
                        ? state.sessionMetrics.currentTps
                        : undefined;

                    return (
                      <section
                        key={thought.id}
                        role={isLive ? 'omp.thinking.live' : 'omp.thinking'}
                        chatPart="thought"
                        live={isLive}
                        at={thought.startedAt}
                        title={isLive ? undefined : thoughtTokenTitle}
                        took={isLive ? undefined : elapsedMs}
                        collapsible
                        collapsed={!effectiveOpen}
                        head={
                          isLive ? (
                            <row gap="sm" align="center" title={thoughtTokenTitle}>
                              <spinner
                                key="spin"
                                style="starburst"
                                role="omp.thinking.spin"
                              />
                              <text key="lbl" spans={[{ t: tr('transcript.thought.live'), s: 'muted' }]} />
                              <elapsed key="age" age={elapsedMs ?? 0} format="short" />
                              {liveThoughtTps !== undefined ? (
                                <rate key="rate" value={liveThoughtTps} unit="tok/s" />
                              ) : null}
                            </row>
                          ) : (
                            [
                              {
                                t: durText
                                  ? tr('transcript.thought.doneFor', { duration: durText })
                                  : tr('transcript.thought.done'),
                                s: 'muted',
                              },
                            ]
                          )
                        }
                        onToggle={ev => {
                          const nextOpen =
                            ev.collapsed !== undefined
                              ? !ev.collapsed
                              : (ev.open ?? !effectiveOpen);
                          callbacks.onToggleThought(thought.id, nextOpen);
                        }}
                      >
                        <md key="body" text={thought.text} stream={isLive} />
                      </section>
                    );
                  }

                  if (ref.kind === 'assistant') {
                    const seg = turn.assistantSegments.find(s => s.id === ref.id);
                    if (!seg) return null;
                    const isActiveTrailingAssistant =
                      lastTimelineRef?.kind === 'assistant' && lastTimelineRef.id === seg.id;
                    const isStreamingSeg =
                      turn.status === 'streaming' && isLastTurn && isActiveTrailingAssistant;
                    const renderedText = transformAgentEmbedsInMarkdown(seg.text, {
                      cwd: state.cwd || state.displayCwd,
                      locale,
                    });

                    return state.supportsAnnotate && turn.status !== 'streaming' && callbacks.onAddAnnotation ? (
                      <doc
                        key={seg.id}
                        text={renderedText}
                        comment={true}
                        comments={(turn.annotations ?? []).map(a => ({
                          id: a.id,
                          quote: a.quote,
                          at: a.at,
                          note: a.note,
                        }))}
                        onComment={ev => {
                          if (ev.quote) {
                            callbacks.onAddAnnotation?.(turn.index, ev.quote, ev.at ?? 0, ev.note);
                          }
                        }}
                        onUncomment={ev => {
                          callbacks.onRemoveAnnotation?.(turn.index, ev.comment);
                        }}
                      />
                    ) : (
                      <md
                        key={seg.id}
                        text={renderedText}
                        stream={isStreamingSeg}
                        cwd={state.displayCwd}
                        icons
                        links={state.supportsLinks ? ['conversation', 'oma'] : undefined}
                        onAction={
                          state.supportsLinks && callbacks.onLinkAction
                            ? {
                                link: ev => {
                                  if (typeof ev.value === 'string') {
                                    callbacks.onLinkAction?.(ev.value);
                                  }
                                },
                              }
                            : undefined
                        }
                      />
                    );
                  }

                  return null;
                })}
                {isFinalAssistantGroup ? footerNodes : null}
              </col>
            );
            if (isFinalAssistantGroup) {
              const usageNodeKey = `${turnPrefix}usage`;
              const usageRowNode = !isEvicted(usageNodeKey)
                ? renderTurnUsageRowNode(turn, turnPrefix, state.hour12)
                : null;
              if (usageRowNode) {
                turnNodes.push(usageRowNode);
              }
            }
            return;
          }

          if (group.kind === 'hidden-tools') {
            const nodeKey = `${turnPrefix}${group.key}`;
            if (isEvicted(nodeKey)) return;
            turnNodes.push(
              <col key={nodeKey} role="omp.activity" hidden>
                {group.tools
                  .map(tool =>
                    renderToolItem(
                      tool,
                      [],
                      toolPreviewLines,
                      state.expandAllTools,
                      state.toolDisplayMode,
                      turn.status,
                      now,
                      callbacks,
                      undefined,
                      hideSuccessfulUpdateSteps,
                    )
                  )
                  .filter((n): n is JSX.Element => n !== null)}
              </col>
            );
            return;
          }

          if (group.kind === 'read-group') {
            const nodeKey = `${turnPrefix}${group.key}`;
            if (isEvicted(nodeKey)) return;
            const groupId = `turn-${turn.index}:${group.key}`;
            const userExpanded = state.expandedToolGroups[groupId];
            const expanded =
              userExpanded !== undefined ? Boolean(userExpanded) : state.expandAllTools;
            const previewNames = summarizeReadGroupPreview(group.tools);
            const totalTookMs = sumToolDurationMs(group.tools);
            const meta: readonly (readonly SpanData[])[] | undefined = previewNames
              ? [[{ t: previewNames, s: 'muted' }]]
              : undefined;
            const earliestStartedAt = group.tools.reduce(
              (min, t) => Math.min(min, t.startedAt),
              group.tools[0]!.startedAt
            );
            const readImages = group.tools.filter(t => Boolean(t.imageBlobId));
            if (readImages.length > 0) {
              const galleryKey = `${turnPrefix}reads-${group.tools[0]!.toolCallId}`;
              if (!isEvicted(galleryKey)) {
                turnNodes.push(
                  <col key={galleryKey} role="omp.reads" at={earliestStartedAt} gap="xs">
                    <row key="images" role="omp.reads.images" gap="sm" wrap align="start">
                      {readImages.map(imgTool => (
                        <image
                          key={imgTool.toolCallId}
                          role="omp.reads.image"
                          blob={imgTool.imageBlobId}
                          alt={imgTool.target ?? 'Image'}
                        />
                      ))}
                    </row>
                  </col>
                );
              }
            }
            turnNodes.push(
              <tool
                key={nodeKey}
                role="omp.tool.read"
                name="read"
                title="Read"
                at={earliestStartedAt}
                target={`${group.tools.length} ${group.tools.length === 1 ? 'file' : 'files'}`}
                targetKind="text"
                meta={meta}
                status="done"
                took={totalTookMs > 0 ? totalTookMs : undefined}
                frame="inline"
                collapsible
                collapsed={!expanded}
                preview="none"
                onToggle={ev => {
                  const nextExpanded =
                    ev.collapsed !== undefined
                      ? !ev.collapsed
                      : (ev.open ?? !expanded);
                  callbacks.onToggleToolGroup?.(groupId, nextExpanded);
                }}
              >
                <col key="items" gap="none">
                  {group.tools.flatMap(tool => {
                    const toolNode = renderToolItem(
                      tool,
                      [],
                      toolPreviewLines,
                      state.expandAllTools,
                      state.toolDisplayMode,
                      turn.status,
                      now,
                      callbacks,
                      undefined,
                      hideSuccessfulUpdateSteps,
                    );
                    if (!toolNode) return [];
                    const step = stepTelemetryByToolId.get(tool.toolCallId);
                    if (!step) {
                      return [toolNode];
                    }
                    return [
                      toolNode,
                      <text
                        key={`usage-${step.stepOrdinal}`}
                        role="omp.usage"
                        wrap="word"
                        spans={[{ t: formatStepUsageInlineText(step, state.hour12), s: 'dim' }]}
                      />,
                    ];
                  })}
                </col>
              </tool>
            );
            return;
          }

          if (group.kind === 'tool') {
            const nodeKey = `${turnPrefix}${group.tool.toolCallId}`;
            if (isEvicted(nodeKey)) return;
            const relatedAgents = turn.agents.filter(
              a => a.toolCallId === group.tool.toolCallId
            );
            const renderedTool = renderToolItem(
              group.tool,
              relatedAgents,
              toolPreviewLines,
              state.expandAllTools,
              state.toolDisplayMode,
              turn.status,
              now,
              callbacks,
              nodeKey,
              hideSuccessfulUpdateSteps,
            );
            if (!renderedTool) return;
            turnNodes.push(renderedTool);
            const step = stepTelemetryByToolId.get(group.tool.toolCallId);
            if (step) {
              const stepKey = `${turnPrefix}step-usage-${step.stepOrdinal}`;
              if (!isEvicted(stepKey)) {
                const stepNode = renderStepUsageRowNode(step, turnPrefix, state.hour12);
                if (stepNode) {
                  turnNodes.push(stepNode);
                }
              }
            }
            return;
          }

          if (group.kind === 'receipt') {
            const receiptKey = `${turnPrefix}${group.receipt.id}`;
            if (!isEvicted(receiptKey)) {
              turnNodes.push(renderFleetReceiptBlock(group.receipt, callbacks.onTrayAction, receiptKey));
            }
            return;
          }

          if (group.kind === 'sent') {
            const sentKey = `${turnPrefix}${group.sent.id}`;
            if (!isEvicted(sentKey)) {
              turnNodes.push(renderFleetSentRow(group.sent, sentKey));
            }
            return;
          }

          if (group.kind === 'irc') {
            const ircKey = `${turnPrefix}${group.irc.id}`;
            if (!isEvicted(ircKey)) {
              turnNodes.push(renderIrcCard(group.irc, now, callbacks.onToggleIrcMessage, ircKey));
            }
            return;
          }

          if (group.kind === 'ask-fold') {
            const askKey = `${turnPrefix}${group.askFold.id}`;
            if (!isEvicted(askKey)) {
              turnNodes.push(
                renderAnsweredQuestionFold(group.askFold, callbacks.onToggleAnsweredQuestion, askKey)
              );
            }
            return;
          }

          const noticeKey = `${turnPrefix}${group.notice.id}`;
          if (isEvicted(noticeKey)) return;
          turnNodes.push(renderNotice(group.notice, callbacks.onToggleNotice, noticeKey));
        });

        if (lastAssistantGroupIdx === -1 && footerNodes.length > 0) {
          const endKey = `${turnPrefix}assistant-end`;
          if (!isEvicted(endKey)) {
            turnNodes.push(
              <col key={endKey} role={turn.rewound ? 'omp.assistant.rewound' : 'omp.assistant'} chatPart="reply" at={turn.startedAt}>
                {footerNodes}
              </col>
            );
            const usageNodeKey = `${turnPrefix}usage`;
            const usageRowNode = !isEvicted(usageNodeKey)
              ? renderTurnUsageRowNode(turn, turnPrefix, state.hour12)
              : null;
            if (usageRowNode) {
              turnNodes.push(usageRowNode);
            }
          }
        }

        if (canMemoizeTurn) {
          completedTurnNodesCache.set(turn, { key: turnMemoKey, nodes: turnNodes });
        }

        return turnNodes;
      })}

      {!readOnlySubagent && state.activeQuestion
        ? renderQuestionMetaBanner(state.activeQuestion, state.queuedQuestionCount, locale)
        : null}
      {!readOnlySubagent && state.activeQuestion
        ? renderQuestionCard(state.activeQuestion, state.queuedQuestionCount, callbacks, locale)
        : null}

      {!readOnlySubagent && state.authRequired ? (
        <card
          key="auth-required"
          head={tr('transcript.auth.head')}
          icon="lock"
          tone="warning"
        >
          <col key="body" gap="sm">
            <text key="msg" text={state.authRequired.message} />
            {state.authRequired.authMethods.length > 0 ? (
              <kv
                key="methods"
                layout="grid"
                items={state.authRequired.authMethods.map(m => ({
                  k: m.name,
                  v: m.description || m.id,
                }))}
              />
            ) : null}
            <row key="actions" gap="sm">
              <button
                key="login"
                text={
                  isSemverAtLeast(state.agentVersion, 1, 5, 28)
                    ? isZh
                      ? '登录 (agy login)'
                      : 'Login (agy login)'
                    : isZh
                      ? '登录 (agy acp --login)'
                      : 'Login (agy acp --login)'
                }
                icon="log-in"
                variant="primary"
                size="sm"
                onClick={() => callbacks.onLoginAuth()}
              />
              <button
                key="dismiss"
                text={tr('transcript.auth.dismiss')}
                size="sm"
                variant="quiet"
                onClick={() => callbacks.onDismissAuth()}
              />
            </row>
          </col>
        </card>
      ) : null}

      {!readOnlySubagent && state.crashError ? (
        <card
          key="crash-banner"
          role="omp.error"
          head={tr('transcript.crash.head')}
          icon="warn"
          tone="error"
          end={
            <button
              key="retry"
              role="omp.error.action"
              text={tr('common.retry')}
              icon="restart"
              variant="primary"
              size="sm"
              onClick={() => callbacks.onRetryCrash()}
            />
          }
        >
          <col key="body" gap="xs">
            <text
              key="msg"
              role="omp.error.message"
              text={state.crashError.message}
              lines={8}
              wrap="word"
            />
            {state.crashError.stderrTail.trim().length > 0 ? (
              <code key="stderr" text={state.crashError.stderrTail} />
            ) : null}
          </col>
        </card>
      ) : null}
    </col>
  );
}
