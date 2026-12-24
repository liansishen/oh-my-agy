import {
  html,
  type Decor,
  type EditEvent,
  type FocusEvent,
  type JSX,
  type KvItem,
  type Node,
  type SendEvent,
  type SpanData,
  type UndoEvent,
} from '@stencil-hq/tern';
import {
  formatShortOrchestratorModelName,
  isOrchestratorModelId,
  resolveOrchestratorDefaultRoleModel,
} from '../acp/model';
import type { SlashCommandDef } from '../commands/registry';
import {
  parseAutoCompactOverride,
  parseOrchestratorModelSpec,
  type AgyUsageIndicator,
} from '../config/agy_settings';
import { supportsAcpAutoCompactOverride } from '../config/config';
import type { DraftState } from '../editor/draft';
import { buildPasteChipPreview } from '../editor/paste';
import {
  formatQuotaResetCountdown,
  type UsageQuotaBucket,
  type UsageQuotaGroup,
  type UsageQuotaSnapshot,
} from '../ecosystem/cli';
import { createTranslator, type SupportedLocale } from '../i18n';
import type { GitStatusSnapshot } from '../state/git_status';
import {
  formatTpsText,
  type SessionMetricsSnapshot,
} from '../state/session_metrics';
import {
  formatCompactTokens,
  formatContextUsage,
  type AppState,
  type ModalPickerKind,
  type QueuedMessageItem,
} from '../state/store';
import {
  resolveJobDisplayName,
  type JobLineItem,
} from '../state/job_lines';
import type {
  BackgroundJobsSnapshot,
  CompactionStatusSummary,
  PlanState,
  TranscriptTurn,
} from '../state/transcript';
import type { TrayViewSnapshot } from '../state/tray';
import { BEE_HUD_SIZE, BEE_ORBIT_SIZE, MAX_ORBIT_BEES, type OrbitBeeSpec } from './assets';
import {
  buildContextMeterModel,
  CONTEXT_CANCEL_COMPACTION_ACT,
  findQueuedCompactMessage,
} from './context_meter';
import { JobLinesView } from './JobLinesView';
import { TrayView } from './TrayView';

export interface OrbitBeeEntry extends OrbitBeeSpec {
  readonly name: string;
  readonly blobId: string;
}

/**
 * Temporary gate to hide perimeter orbiting bees (`oma.swarm.fx`) while
 * keeping the Fleet Tray (`omp.tray`) clean above the composer. Set to `true`
 * to re-enable without deleting any orbiting bee code.
 */
export const ENABLE_SWARM_ORBIT_FX = false;

/**
 * Resolves the exact list of orbiting pixel bees to display around `omp.editor`
 * strictly while the swarm is actively running (`isSwarmWorking`) and has been
 * triggered in the current session (`swarmTriggeredInSession !== false`),
 * matching the real count of non-killed members in the swarm (capped at `MAX_ORBIT_BEES`).
 */
export function resolveOrbitSwarmBees(state: AppState): readonly OrbitBeeEntry[] {
  if (!state.isSwarmWorking || state.swarmTriggeredInSession === false) return [];

  const fallbackActive = state.beeActiveBlobId;
  const fallbackSleep = state.beeSleepBlobId ?? fallbackActive;
  if (!fallbackActive && !fallbackSleep) return [];

  const memberBlobs = state.beeMemberBlobs;
  const activeMembers = (state.swarmSnapshot?.members ?? []).filter(m => !m.killed);

  if (activeMembers.length === 0) {
    const blobId = fallbackActive ?? fallbackSleep;
    if (!blobId) return [];
    return [{ name: 'coordinator', isWorking: true, blobId }];
  }

  const out: OrbitBeeEntry[] = [];
  for (const member of activeMembers) {
    if (out.length >= MAX_ORBIT_BEES) break;
    const isWorking = member.status === 'working';
    const pair = memberBlobs?.[member.name];
    const blobId = isWorking
      ? (pair?.active ?? fallbackActive ?? fallbackSleep)
      : (pair?.sleep ?? pair?.active ?? fallbackSleep ?? fallbackActive);
    if (!blobId) continue;
    out.push({ name: member.name, isWorking, blobId });
  }
  return out;
}

export interface ComposerCallbacks {
  readonly onEdit: (event: EditEvent) => void;
  readonly onUndo: (event: UndoEvent) => void;
  readonly onSend: (event: SendEvent) => void;
  readonly onFocus: (event: FocusEvent) => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly onRemoveAttachment: (id: string) => void;
  readonly onOpenPicker: (kind: ModalPickerKind) => void;
  readonly onOpenPlannerPicker?: () => void;
  readonly onOpenExecutorPicker?: () => void;
  readonly onOpenContext: () => void;
  readonly onOpenUsage?: () => void;
  readonly onCycleMode: () => void;
  readonly onCycleThinking?: () => void;
  readonly onCyclePlannerThinking?: () => void;
  readonly onCycleExecutorThinking?: () => void;
  readonly onOpenSwarmBoard?: () => void;
  readonly onOpenAgents?: () => void;
  readonly onOpenJobs?: (jobId?: string) => void;
  readonly onOpenGit?: () => void;
  readonly onTrayAction?: (act: string, ref: string) => void;
  readonly onMoveSession?: (dir: string) => void;
  readonly onFocusSubagent?: (nameOrRef: string) => void;
  readonly onExitSubagentFocus?: () => void;
  readonly onClearComposerTarget?: () => void;
  readonly onConfirmSecretPaste?: (mode: 'redacted' | 'raw' | 'cancel') => void;
  readonly onEditQueuedMessage?: (id: string) => void;
  readonly onSteerQueuedMessage?: (id: string) => void;
  readonly onCancelQueuedCompaction?: (id: string) => void;
}

export interface ComposerViewProps {
  readonly state: AppState;
  readonly draft: DraftState;
  readonly plan: PlanState | null;
  readonly todoExpanded?: boolean;
  readonly todoHudDismissed?: boolean;
  readonly jobs?: BackgroundJobsSnapshot;
  readonly tray?: TrayViewSnapshot | null;
  readonly activeTurn?: TranscriptTurn;
  readonly compactionSummary?: CompactionStatusSummary;
  readonly hasTurns: boolean;
  readonly commands?: readonly SlashCommandDef[];
  readonly workingStartedAt?: number;
  readonly hasPendingApproval?: boolean;
  readonly now?: number;
  readonly callbacks: ComposerCallbacks;
}

const STREAMING_TOOL_LABELS: Readonly<Record<string, string>> = {
  bash: 'Running command…',
  read: 'Reading file…',
  edit: 'Editing file…',
  write: 'Editing file…',
  search: 'Searching…',
  web: 'Searching web…',
  todo: 'Updating todos…',
  task: 'Running agent…',
};

function formatAttachmentBytes(bytes?: number): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildComposerAttachmentCaption(att: AppState['pendingAttachments'][number]): string | null {
  if (att.kind === 'image') {
    const parts: string[] = [];
    if (att.width && att.height) {
      parts.push(`${att.width}x${att.height}`);
    }
    const sizeText = formatAttachmentBytes(att.size);
    if (sizeText) parts.push(sizeText);
    return parts.length > 0 ? parts.join(' · ') : null;
  }
  if (att.kind === 'file') {
    const parts: string[] = [];
    if (att.ext) parts.push(att.ext.toUpperCase());
    const sizeText = formatAttachmentBytes(att.size);
    if (sizeText) parts.push(sizeText);
    return parts.length > 0 ? parts.join(' · ') : null;
  }
  return null;
}

export const STREAMING_ASSISTANT_IDLE_MS = 1200;

export interface StreamingWorkingPhaseOptions {
  readonly jobs?: BackgroundJobsSnapshot;
  readonly jobLines?: readonly JobLineItem[];
  readonly isSwarmWorking?: boolean;
  readonly swarmWorkingCount?: number;
  readonly activePlanStep?: string;
  readonly now?: number;
}

function resolveActiveBackgroundWaitLabel(
  options?: StreamingWorkingPhaseOptions,
): string | null {
  const hasBlockingLines = options?.jobLines?.some(line => line.holds) ?? false;
  const hasBlockingJobs =
    options?.jobs?.running.some(job => job.agentId === undefined && !job.isDaemon) ?? false;
  if (hasBlockingLines || hasBlockingJobs) {
    return resolveBackgroundWaitingLabel(options?.jobs, options?.jobLines);
  }
  if (options?.isSwarmWorking) {
    const count = options.swarmWorkingCount ?? 0;
    return count > 0 ? `Swarm running (${count} active)…` : 'Swarm running…';
  }
  const subCount = options?.jobs?.runningSubagentCount ?? 0;
  if (subCount > 0) {
    const firstName = options?.jobs?.runningSubagentNames[0];
    if (subCount === 1 && firstName) return `Subagent running (${firstName})…`;
    if (subCount > 1) return `Subagents running (${subCount} active)…`;
    return 'Subagent running…';
  }
  return null;
}

/**
 * Resolve the current streaming phase label and phase-scoped start timestamp so
 * `omp.working` resets its elapsed timer cleanly across thinking, tool runs, and replies.
 */
export function resolveStreamingWorkingPhase(
  activeTurn: TranscriptTurn | undefined,
  workingStartedAt: number | undefined,
  options?: StreamingWorkingPhaseOptions,
): { readonly label: string; readonly startedAt: number | undefined } {
  if (!activeTurn || activeTurn.status !== 'streaming') {
    return { label: 'Working…', startedAt: workingStartedAt };
  }

  for (let i = activeTurn.toolCalls.length - 1; i >= 0; i--) {
    const tool = activeTurn.toolCalls[i]!;
    if (
      (tool.status === 'running' || tool.status === 'pending') &&
      tool.endedAt === undefined &&
      !tool.backgroundRunning
    ) {
      const intent = tool.intent?.trim();
      const matchingAgent = activeTurn.agents.find(a => a.toolCallId === tool.toolCallId);
      if (
        matchingAgent &&
        matchingAgent.kind === 'subagent' &&
        matchingAgent.name.toLowerCase() !== 'subagent'
      ) {
        return {
          label: intent || `Running subagent (${matchingAgent.name})…`,
          startedAt: tool.startedAt,
        };
      }
      const key = tool.displayName.trim().toLowerCase();
      const label = intent || STREAMING_TOOL_LABELS[key] || `Running ${tool.displayName}…`;
      return { label, startedAt: tool.startedAt };
    }
  }

  for (let i = activeTurn.thoughts.length - 1; i >= 0; i--) {
    const thought = activeTurn.thoughts[i]!;
    if (thought.status === 'running' && thought.endedAt === undefined) {
      return { label: 'Thinking…', startedAt: thought.startedAt };
    }
  }

  const bgWaitLabel = resolveActiveBackgroundWaitLabel(options);
  const lastRef = activeTurn.timeline[activeTurn.timeline.length - 1];
  if (lastRef?.kind === 'assistant') {
    const lastSeg = activeTurn.assistantSegments.find(s => s.id === lastRef.id);
    const lastChunkAt = lastSeg?.updatedAt ?? lastSeg?.startedAt;
    if (
      bgWaitLabel !== null &&
      options?.now !== undefined &&
      lastChunkAt !== undefined &&
      options.now - lastChunkAt >= STREAMING_ASSISTANT_IDLE_MS
    ) {
      return {
        label: bgWaitLabel,
        startedAt: lastChunkAt,
      };
    }
    return {
      label: 'Responding…',
      startedAt: lastSeg?.startedAt ?? workingStartedAt ?? activeTurn.startedAt,
    };
  }

  let latestEndedAt: number | undefined;
  for (const th of activeTurn.thoughts) {
    if (th.endedAt !== undefined && (latestEndedAt === undefined || th.endedAt > latestEndedAt)) {
      latestEndedAt = th.endedAt;
    }
  }
  for (const tc of activeTurn.toolCalls) {
    if (tc.endedAt !== undefined && (latestEndedAt === undefined || tc.endedAt > latestEndedAt)) {
      latestEndedAt = tc.endedAt;
    }
  }

  if (bgWaitLabel !== null) {
    return {
      label: bgWaitLabel,
      startedAt: latestEndedAt ?? workingStartedAt ?? activeTurn.startedAt,
    };
  }

  return {
    label: options?.activePlanStep?.trim() || 'Working…',
    startedAt: latestEndedAt ?? workingStartedAt ?? activeTurn.startedAt,
  };
}

function normalizeEffortLevel(raw: string | null | undefined): string {
  const value = raw?.trim().toLowerCase();
  if (!value) return 'medium';
  if (
    value === 'off' ||
    value === 'minimal' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'xhigh' ||
    value === 'max'
  ) {
    return value;
  }
  return value;
}

function formatEffortDisplayName(level: string): string {
  const lower = level.trim().toLowerCase();
  if (lower === 'xhigh' || lower === 'extra') return 'Extra';
  return lower ? lower.charAt(0).toUpperCase() + lower.slice(1) : 'High';
}

function resolveOrchestratorRoleCapsuleDisplay(
  role: 'planner' | 'executor',
  state: AppState
): {
  readonly shortName: string;
  readonly fullName: string;
  readonly thoughtLevel: string;
  readonly thoughtDisplay: string;
  readonly title: string;
  readonly effortTitle: string;
} | null {
  if (!isOrchestratorModelId(state.controls.currentModelId)) {
    return null;
  }
  const rawSpec = state.orchestratorSettings[role]?.trim();
  const parsed = parseOrchestratorModelSpec(rawSpec);
  const fallback = resolveOrchestratorDefaultRoleModel(
    role,
    state.controls.currentModelId,
    state.controls.availableModels
  );
  const fullName = parsed?.modelName || fallback.modelName;
  const shortName = formatShortOrchestratorModelName(fullName) || fullName;
  const thoughtLevel = normalizeEffortLevel(parsed?.thoughtLevel ?? 'high');
  const thoughtDisplay = formatEffortDisplayName(thoughtLevel);
  const roleLabel = role === 'planner' ? 'Planner' : 'Executor';
  return {
    shortName,
    fullName,
    thoughtLevel,
    thoughtDisplay,
    title: `Orchestrator ${roleLabel}: ${fullName} (${thoughtDisplay}) — click to switch`,
    effortTitle: `${roleLabel} thinking: ${thoughtDisplay} (click to cycle)`,
  };
}

function formatSessionCost(cost: { readonly amount: number; readonly currency: string }): string {
  const cur = cost.currency.trim().toUpperCase();
  const formatted =
    cost.amount >= 1
      ? cost.amount.toFixed(2)
      : cost.amount >= 0.01
        ? cost.amount.toFixed(2)
        : cost.amount.toFixed(4);
  if (cur === 'USD' || cur === '$') return `$${formatted}`;
  if (cur === 'EUR' || cur === '€') return `€${formatted}`;
  if (cur === 'GBP' || cur === '£') return `£${formatted}`;
  if (cur === 'CNY' || cur === 'JPY' || cur === '¥') return `¥${formatted}`;
  return `${formatted} ${cur}`;
}

function formatSwarmWorkingPlaceholder(names: readonly string[], workingCount: number): string {
  const count = Math.max(workingCount, names.length);
  if (count <= 0) {
    return 'Swarm running — type to steer/add context, or Alt+S for board';
  }
  const unit = count === 1 ? 'worker' : 'workers';
  if (names.length === 0) {
    return `Swarm running · ${count} ${unit} active — type to steer/add context, or Alt+S for board`;
  }
  const shown = names.slice(0, 3);
  const extra = names.length > 3 ? ` +${names.length - 3}` : '';
  return `Swarm running · ${count} ${unit} active (${shown.join(', ')}${extra}) — type to steer/add context, or Alt+S for board`;
}

function formatSubagentWorkingPlaceholder(names: readonly string[], runningCount: number): string {
  const count = Math.max(runningCount, names.length);
  if (count <= 0) {
    return 'Subagent running… — type to add context, or /agents to inspect';
  }
  const unit = count === 1 ? 'active' : 'active';
  if (names.length === 0) {
    return `Subagent running · ${count} ${unit} — type to add context, or /agents to inspect`;
  }
  const shown = names.slice(0, 3);
  const extra = names.length > 3 ? ` +${names.length - 3}` : '';
  return `Subagent running · ${count} ${unit} (${shown.join(', ')}${extra}) — type to add context, or /agents to inspect`;
}

export function resolveBackgroundWaitingLabel(
  jobs?: BackgroundJobsSnapshot,
  jobLines?: readonly JobLineItem[],
): string {
  const lineNames =
    jobLines
      ?.filter(line => line.holds)
      .map(line => line.name.trim())
      .filter(Boolean) ?? [];
  const names =
    lineNames.length > 0
      ? lineNames
      : (jobs?.running
          .filter(job => job.agentId === undefined && !job.isDaemon)
          .map(job => resolveJobDisplayName(job, undefined, 72).trim())
          .filter(Boolean) ?? []);

  if (names.length === 1) {
    const cleaned = names[0]!.replace(/(?:…|\.{3})+$/u, '').trim();
    if (cleaned) return `Waiting for ${cleaned}…`;
  }
  if (names.length > 1) {
    return `Waiting for ${names.length} background tasks…`;
  }
  return 'Background task running…';
}

/**
 * Compute inline UTF-16 syntax highlights for leading `/command` tokens and `@file` mentions.
 */
export function computeEditorDecor(text: string): readonly Decor[] | undefined {
  if (!text) return undefined;
  const decor: Decor[] = [];

  // 1. Leading `/command` (including `/skill:<name>` or `/swarm board`)
  const slashMatch = /^\/([A-Za-z0-9_:-]+)/.exec(text);
  if (slashMatch) {
    decor.push({
      from: 0,
      to: slashMatch[0].length,
      s: 'accent',
    });
  }

  // 2. `@file` mentions preceded by start-of-string or whitespace/punctuation
  const mentionRe = /(^|[\s([{"'`,;:<>|])(@[^\s)\]}"'`,;<>|]+)/g;
  let match: RegExpExecArray | null;
  while ((match = mentionRe.exec(text)) !== null) {
    const prefixLen = match[1]?.length ?? 0;
    const token = match[2];
    if (!token) continue;
    const from = match.index + prefixLen;
    const to = from + token.length;
    decor.push({ from, to, s: 'path' });
  }

  return decor.length > 0 ? decor : undefined;
}

/**
 * Compute inline ghost argument hint when the user has typed a known `/command`
 * and the cursor sits at the end with no arguments yet.
 */
export function computeEditorGhost(
  draft: DraftState,
  commands: readonly SlashCommandDef[] | undefined,
  completionOpen: boolean
): string | undefined {
  if (completionOpen || !commands || commands.length === 0) return undefined;
  if (draft.cursor !== draft.text.length) return undefined;
  const match = /^\/([A-Za-z0-9_-]+)(\s*)$/.exec(draft.text);
  if (!match) return undefined;

  const cmdName = match[1]!.toLowerCase();
  const trailingSpace = match[2] ?? '';
  const found = commands.find(
    cmd =>
      cmd.name.toLowerCase() === cmdName ||
      cmd.aliases.some(alias => alias.toLowerCase() === cmdName)
  );
  if (!found?.argHint) return undefined;
  return trailingSpace.length > 0 ? found.argHint : ` ${found.argHint}`;
}

/** Format a queued message entry onto a compact single line for `omp.queue.item`. */
export function formatQueuedMessageLine(item: QueuedMessageItem): string {
  const singleLine = item.text.replace(/\t+/g, ' ').replace(/\s*\r?\n\s*/g, ' ↵ ').trim();
  const attCount = item.attachments.length;
  if (attCount === 0) return singleLine;
  const suffix = attCount === 1 ? '1 attachment' : `${attCount} attachments`;
  return singleLine.length > 0 ? `${singleLine} (+${suffix})` : suffix;
}

/**
 * Bottom dock region aligned 1:1 with `omp`'s native TSP 3-layer dock layout,
 * enhanced with:
 * 1. Dedicated Swarm Pixel Bee HUD button (`oma.bee.hud`) positioned left of `jobs`
 *    when the session is in swarm mode (`state.hasSwarm`).
 * 2. Orbiting pixel bees (`oma.swarm.fx`) around `omp.editor` while `state.isSwarmWorking`.
 * 3. Live muted placeholder & `omp.working` banner during swarm/background activity.
 * 4. Smart Stop/Send button toggling: shows `Stop` while `isStreaming` or
 *    background/swarm tasks run with an empty draft, and switches to `Send` as soon as
 *    the user types steering/follow-up text or adds attachments (`hasDraftOrAttachments`).
 */
export function ComposerView(props: ComposerViewProps): JSX.Element {
  const {
    state,
    draft,
    plan,
    todoExpanded,
    todoHudDismissed,
    jobs,
    tray,
    activeTurn,
    compactionSummary,
    commands,
    workingStartedAt,
    hasPendingApproval,
    callbacks,
  } = props;
  const locale = state.locale ?? 'en';
  const tr = createTranslator(locale);
  const now = props.now ?? Date.now();
  const { controls } = state;

  const isCtrlCArmed = state.ctrlCArmedUntil > 0 && now <= state.ctrlCArmedUntil;
  const hasSwarm = Boolean(state.hasSwarm || state.swarmSnapshot !== null);
  const isSwarmWorking = Boolean(state.isSwarmWorking);
  const swarmWorkingNames = state.swarmWorkingNames ?? [];
  const swarmWorkingCount =
    state.swarmSnapshot?.counts.workingMembers ?? swarmWorkingNames.length;
  const activePlanStep =
    plan?.phases
      ?.flatMap(p => p.items)
      .find(item => item.status === 'active')?.text ??
    plan?.entries.find(item => item.status === 'active')?.text;
  const streamingPhase =
    !hasPendingApproval && state.isStreaming
      ? resolveStreamingWorkingPhase(activeTurn, workingStartedAt, {
          jobs,
          jobLines: state.jobLines,
          isSwarmWorking,
          swarmWorkingCount,
          activePlanStep,
          now,
        })
      : undefined;
  const effectiveWorkingStartedAt = streamingPhase ? streamingPhase.startedAt : workingStartedAt;
  const workingAgeMs =
    effectiveWorkingStartedAt !== undefined ? Math.max(0, now - effectiveWorkingStartedAt) : 0;
  const hasActiveQuestion = state.activeQuestion !== null;
  const runningSubagentCount = jobs?.runningSubagentCount ?? 0;
  const runningSubagentNames = jobs?.runningSubagentNames ?? [];
  const runningSubagentSummaries = jobs?.runningSubagentSummaries ?? [];
  const runningJobs = jobs?.runningJobCount ?? 0;
  const hasActiveBgTasks = Boolean(
    state.hasActiveBackgroundTasks || jobs?.hasActiveBackgroundTasks
  );
  const isBackgroundBusy = isSwarmWorking || hasActiveBgTasks;
  const showWorkingBar = state.isStreaming || isBackgroundBusy;

  const hasDraftOrAttachments =
    draft.text.trim().length > 0 || state.pendingAttachments.length > 0;
  const showStopButton = (state.isStreaming || isBackgroundBusy) && !hasDraftOrAttachments;

  const placeholder: string | readonly (string | SpanData)[] = !state.isReady
    ? state.connectionStatus === 'ready'
      ? state.isReplaying
        ? tr('composer.placeholder.restoring')
        : state.sessionId === null && !state.isCreatingSession
          ? tr('composer.placeholder.noSession')
          : tr('composer.placeholder.starting')
      : tr('composer.placeholder.connecting')
    : hasActiveQuestion
      ? tr('composer.placeholder.question')
      : hasPendingApproval && draft.text.length === 0
        ? tr('composer.placeholder.permission')
        : isSwarmWorking && draft.text.length === 0
          ? [{ t: formatSwarmWorkingPlaceholder(swarmWorkingNames, swarmWorkingCount), s: 'muted' }]
          : state.isStreaming && draft.text.length === 0
            ? [
                {
                  t:
                    state.queuedMessagesBehavior === 'queue'
                      ? tr('composer.placeholder.streamingQueue')
                      : tr('composer.placeholder.streamingSteer'),
                  s: 'muted',
                },
              ]
            : !state.isStreaming &&
                !isSwarmWorking &&
                hasActiveBgTasks &&
                runningSubagentCount > 0 &&
                runningJobs === 0 &&
                draft.text.length === 0
              ? [
                  {
                    t: formatSubagentWorkingPlaceholder(runningSubagentNames, runningSubagentCount),
                    s: 'muted',
                  },
                ]
              : !state.isStreaming && hasActiveBgTasks && draft.text.length === 0
                ? [
                    {
                      t: tr('composer.placeholder.bgTask'),
                      s: 'muted',
                    },
                  ]
                : state.sessionTitle && state.sessionTitle.trim().length > 0
                  ? [{ t: `“${state.sessionTitle.trim()}”`, s: 'em' }]
                  : tr('composer.placeholder.idle');

  const sendTitle =
    locale === 'zh-CN'
      ? isSwarmWorking
        ? '发送给 Swarm  Enter（Ctrl+Q 加入队列）'
        : state.isStreaming && state.queuedMessagesBehavior === 'queue'
          ? '加入队列  Enter（Ctrl+Enter / Ctrl+G 实时引导）'
          : state.isStreaming && state.queuedMessagesBehavior === 'steer'
            ? '实时引导  Enter（Ctrl+Q / Ctrl+G 加入队列）'
            : '发送  Enter'
      : isSwarmWorking
        ? 'Send to swarm  Enter  (Ctrl+Q queue)'
        : state.isStreaming && state.queuedMessagesBehavior === 'queue'
          ? 'Queue message  Enter  (Ctrl+Enter / Ctrl+G steer)'
          : state.isStreaming && state.queuedMessagesBehavior === 'steer'
            ? 'Steer turn  Enter  (Ctrl+Q / Ctrl+G queue)'
            : 'Send  Enter';

  const usageText = formatContextUsage(state.usage);
  const costText = state.usage?.cost ? formatSessionCost(state.usage.cost) : null;
  const localizedStreamingLabel =
    streamingPhase?.label === 'Thinking…'
      ? tr('composer.working.thinking')
      : streamingPhase?.label === 'Responding…'
        ? tr('composer.working.responding')
        : streamingPhase?.label === 'Working…'
          ? tr('composer.working.default')
          : streamingPhase?.label;
  const workingLabel = hasPendingApproval
    ? tr('composer.working.approval')
    : state.isStreaming
      ? (localizedStreamingLabel ?? tr('composer.working.default'))
      : isSwarmWorking
        ? swarmWorkingCount > 0
          ? locale === 'zh-CN'
            ? `Swarm 运行中（${swarmWorkingCount} 个活跃）…`
            : `Swarm running (${swarmWorkingCount} active)…`
          : locale === 'zh-CN'
            ? 'Swarm 运行中…'
            : 'Swarm running…'
        : runningSubagentCount > 0 && runningJobs === 0
          ? runningSubagentCount === 1 && runningSubagentNames[0]
            ? locale === 'zh-CN'
              ? `子 Agent 运行中（${runningSubagentNames[0]}）…`
              : `Subagent running (${runningSubagentNames[0]})…`
            : runningSubagentCount > 1
              ? locale === 'zh-CN'
                ? `子 Agent 运行中（${runningSubagentCount} 个活跃）…`
                : `Subagents running (${runningSubagentCount} active)…`
              : locale === 'zh-CN'
                ? '子 Agent 运行中…'
                : 'Subagent running…'
          : resolveBackgroundWaitingLabel(jobs, state.jobLines);
  const hasPlan = Boolean(
    !todoHudDismissed &&
      plan &&
      ((plan.phases && plan.phases.some(p => p.items.length > 0)) || plan.entries.length > 0)
  );

  // Aggregate `agents` (or swarm bee) and `jobs` segments for `omp.hud`
  const swarmActiveCount = state.activeSwarmCount ?? 0;
  const runningAgents =
    Math.max(
      isSwarmWorking ? Math.max(1, swarmWorkingCount) : 0,
      swarmActiveCount,
      jobs?.runningSwarmAgentCount ?? 0
    ) + runningSubagentCount;
  const inspectableAgents = Math.max(
    state.swarmSnapshot?.counts.totalMembers ?? 0,
    swarmActiveCount,
    jobs?.inspectableAgentCount ?? 0
  );
  const runningDaemons = jobs?.runningDaemonCount ?? 0;
  const blockingRunningJobs = Math.max(0, runningJobs - runningDaemons);

  const supportsTray = Boolean(state.supportsTray);
  const supportsJobs = Boolean(state.supportsJobs);
  const visibleJobLines = supportsJobs ? state.jobLines : [];
  const trayHasCards = Boolean(supportsTray && tray && tray.items.length > 0);
  const trayCaption = supportsTray && !showWorkingBar ? tray?.caption : undefined;
  const showSwarmBeeSeg = hasSwarm;
  const showGenericAgentsSeg = !hasSwarm && (runningAgents > 0 || inspectableAgents > 0);
  const showJobsSeg = runningJobs > 0;
  const showHudRow = !supportsTray && (showSwarmBeeSeg || showGenericAgentsSeg || showJobsSeg);
  const showActivityRow = showWorkingBar || hasPlan || trayHasCards;

  const swarmBadgeCount = isSwarmWorking
    ? Math.max(1, swarmWorkingCount)
    : runningAgents;
  const stopLabel = tr('composer.stop');
  const stopTitle = locale === 'zh-CN' ? '停止  Esc' : 'Stop  Esc';

  const swarmAria =
    locale === 'zh-CN'
      ? isSwarmWorking
        ? `Swarm 运行中，${swarmBadgeCount} 名成员工作中`
        : `Swarm 空闲，本会话共 ${inspectableAgents} 名成员`
      : isSwarmWorking
        ? `Swarm active, ${swarmBadgeCount} ${swarmBadgeCount === 1 ? 'worker' : 'workers'} working`
        : `Swarm idle, ${inspectableAgents} ${inspectableAgents === 1 ? 'member' : 'members'} in this session`;
  const swarmTitle =
    locale === 'zh-CN'
      ? isSwarmWorking
        ? `${swarmAria}  Alt+S`
        : `Swarm 看板（${inspectableAgents} 名成员 · 空闲）  Alt+S`
      : isSwarmWorking
        ? `${swarmAria}  Alt+S`
        : `Swarm board (${inspectableAgents} members · idle)  Alt+S`;

  const agentsAria =
    locale === 'zh-CN'
      ? runningAgents > 0
        ? `${runningAgents} 个 Agent 运行中`
        : `暂无运行中的 Agent，本会话共 ${inspectableAgents} 个`
      : runningAgents > 0
        ? `${runningAgents} ${runningAgents === 1 ? 'agent' : 'agents'} running`
        : `No agents running, ${inspectableAgents} in this session`;
  const subagentSummaryLines = runningSubagentSummaries.slice(0, 5);
  const agentsTitleBase =
    locale === 'zh-CN'
      ? runningAgents > 0
        ? `${agentsAria}  /agents  Alt+S`
        : `暂无运行中的 Agent · 本会话共 ${inspectableAgents} 个  /agents  Alt+S`
      : runningAgents > 0
        ? `${agentsAria}  /agents  Alt+S`
        : `No agents running · ${inspectableAgents} in this session  /agents  Alt+S`;
  const agentsTitle =
    subagentSummaryLines.length > 0
      ? `${agentsTitleBase}\n${subagentSummaryLines.join('\n')}`
      : agentsTitleBase;

  const jobsAria =
    locale === 'zh-CN'
      ? blockingRunningJobs === 0 && runningDaemons > 0
        ? `${runningDaemons} 个守护进程运行中`
        : `${runningJobs} 个后台任务运行中`
      : blockingRunningJobs === 0 && runningDaemons > 0
        ? `${runningDaemons} ${runningDaemons === 1 ? 'daemon' : 'daemons'} running`
        : `${runningJobs} ${runningJobs === 1 ? 'job' : 'jobs'} running`;
  const jobSummaryLines = (jobs?.runningJobSummaries ?? []).slice(0, 5);
  const jobsTitle =
    jobSummaryLines.length > 0
      ? `${jobsAria}  /jobs\n${jobSummaryLines.join('\n')}`
      : `${jobsAria}  /jobs`;

  const modeId = controls.currentModeId ?? 'default';
  const modeLabel = controls.currentModeName || (modeId === 'default' ? 'Request review' : modeId);
  const modeTone = resolveModeTone(modeId);
  const isOrchestratorActive = isOrchestratorModelId(controls.currentModelId);
  const isOrchestratorWorking = isOrchestratorActive && (state.isStreaming || isBackgroundBusy);
  const orchestratorMark = isOrchestratorWorking ? 'working' : undefined;
  const effortLevel = normalizeEffortLevel(controls.currentThoughtLevel);
  const effortDisplay =
    controls.currentThoughtLevelName || controls.currentThoughtLevel || effortLevel;
  const availableEffortLevels =
    controls.availableThoughtLevels.length > 0
      ? controls.availableThoughtLevels.map(c => normalizeEffortLevel(c.value))
      : undefined;
  const isBtwDraft = /^\/btw(?:\s|$)/i.test(draft.text.trimStart());
  const rateTpsText = formatTpsText(state.sessionMetrics?.currentTps);
  const isStreamingRateTps = Boolean(state.sessionMetrics?.isStreamingTps);
  const composerHostChips: readonly ('place' | 'git' | 'pull')[] = state.hostCheckoutShown
    ? ['place', 'git', 'pull']
    : state.gitStatus !== null
      ? ['place', 'pull']
      : ['place', 'git', 'pull'];

  const decor = computeEditorDecor(draft.text);
  const ghost = computeEditorGhost(draft, commands, state.completion.open);

  const acpAutoCompactSupported = supportsAcpAutoCompactOverride(
    state.agentVersion ?? state.agentInfo?.version
  );
  const queuedCompact = findQueuedCompactMessage(state.queuedMessages);
  const contextMeter = buildContextMeterModel({
    usage: state.usage,
    locale,
    autoCompactOverrideRaw: state.autoCompactOverrideRaw,
    acpAutoCompactSupported,
    compactionCount: compactionSummary?.completedCount ?? 0,
    isCompacting: compactionSummary?.isCompacting ?? false,
    pendingCompaction: queuedCompact
      ? { queuedId: queuedCompact.id, reason: 'queued-command' }
      : null,
  });

  // Dynamic perimeter bees matching the real active (non-retired) member count while in swarm mode
  const orbitBees = ENABLE_SWARM_ORBIT_FX ? resolveOrbitSwarmBees(state) : [];
  const plannerCapsule = resolveOrchestratorRoleCapsuleDisplay('planner', state);
  const executorCapsule = resolveOrchestratorRoleCapsuleDisplay('executor', state);

  return (
    <col>
      {supportsTray ? (
        <row key="hud" role="omp.hud" chatPart="hud" justify="end" hidden={true} />
      ) : showHudRow ? (
        <row key="hud" role="omp.hud" chatPart="hud" justify="end">
          <row key="running" role="omp.hud.pill" align="center">
            {showSwarmBeeSeg ? (
              <row
                key="agents"
                role="omp.hud.seg"
                gap="xs"
                align="center"
                tone={isSwarmWorking ? 'warning' : undefined}
                title={swarmTitle}
                aria={swarmAria}
                actions={{ click: 'agents.open' }}
                onClick={() =>
                  callbacks.onOpenSwarmBoard
                    ? callbacks.onOpenSwarmBoard()
                    : callbacks.onOpenPicker('swarm')
                }
              >
                {state.beeHudBlobId ? (
                  <image
                    key="bee"
                    role="oma.bee.hud"
                    blob={state.beeHudBlobId}
                    w={BEE_HUD_SIZE}
                    h={BEE_HUD_SIZE}
                    alt="Swarm"
                  />
                ) : (
                  <icon
                    key="icon"
                    name="users"
                    tone={isSwarmWorking ? 'warning' : 'muted'}
                  />
                )}
                {isSwarmWorking && swarmBadgeCount > 0 ? (
                  <text
                    key="count"
                    role="oma.hud.bee.active"
                    spans={[{ t: String(swarmBadgeCount), s: 'num strong' }]}
                    wrap="none"
                  />
                ) : null}
              </row>
            ) : showGenericAgentsSeg ? (
              <row
                key="agents"
                role="omp.hud.seg"
                gap="xs"
                align="center"
                title={agentsTitle}
                aria={agentsAria}
                actions={{ click: 'agents.open' }}
                onClick={() =>
                  callbacks.onOpenAgents
                    ? callbacks.onOpenAgents()
                    : callbacks.onOpenPicker('agents')
                }
              >
                <icon
                  key="icon"
                  name="users"
                  tone={runningAgents > 0 ? 'accent' : 'muted'}
                />
                {runningAgents > 0 ? (
                  <text
                    key="count"
                    spans={[{ t: String(runningAgents), s: 'num' }]}
                    wrap="none"
                  />
                ) : null}
              </row>
            ) : null}

            {showJobsSeg ? (
              <row
                key="jobs"
                role="omp.hud.seg"
                gap="xs"
                align="center"
                title={jobsTitle}
                aria={jobsAria}
                actions={{ click: 'jobs.open' }}
                onClick={() => callbacks.onOpenJobs?.()}
              >
                <icon key="icon" name="job" tone={blockingRunningJobs > 0 ? 'warning' : 'muted'} />
                <text
                  key="count"
                  spans={[{ t: String(runningJobs), s: 'num' }]}
                  wrap="none"
                />
              </row>
            ) : null}
          </row>
        </row>
      ) : null}

      {showActivityRow ? (
        <row key="activity" role="omp.hud.activity" align="center" gap="sm">
          {showWorkingBar ? (
            <col key="status" role="omp.hud.status" grow={1}>
              <row key="working" role="omp.working" chatPart="working" align="center" gap="sm">
                <spinner
                  key="spinner"
                  style="starburst"
                  tone={isSwarmWorking && !state.isStreaming ? 'warning' : 'accent'}
                />
                <elapsed key="elapsed" age={workingAgeMs} format="short" />
                <text key="sep" text="·" role="omp.working.sep" />
                <shimmer
                  key="label"
                  spans={[{ t: workingLabel, s: 'muted' }]}
                  mode="classic"
                  palette={{
                    low: 'dim',
                    mid: 'muted',
                    high: isSwarmWorking && !state.isStreaming ? 'warning' : 'accent',
                  }}
                  role="omp.working.label"
                />
                <row key="fill" grow={1} />
                <row
                  key="stop"
                  role="omp.working.stop"
                  gap="xs"
                  align="center"
                  title={stopTitle}
                  actions={{ click: 'interrupt' }}
                  onClick={() => callbacks.onStop()}
                >
                  <kbd key="key" keys={['escape']} />
                  <text key="lbl" text={stopLabel} />
                </row>
              </row>
            </col>
          ) : null}

          {!showWorkingBar && trayCaption ? (
            <text
              key="caption"
              role="omp.tray.caption"
              text={trayCaption}
              wrap="none"
              truncate="end"
            />
          ) : null}

          {hasPlan && plan ? (
            <checklist
              key="todo"
              mode="hud"
              role="omp.hud.todo"
              phases={
                plan.phases && plan.phases.length > 0
                  ? plan.phases.map(phase => ({
                      id: phase.id,
                      title: phase.title,
                      ...(!todoExpanded && phase.collapsed ? { collapsed: true } : {}),
                      items: phase.items.map(e => ({
                        id: e.id,
                        text: e.text,
                        status: e.status,
                        ...(e.note ? { note: e.note } : {}),
                      })),
                    }))
                  : [
                      {
                        id: 'plan',
                        title: 'Plan',
                        items: plan.entries.map(e => ({
                          id: e.id,
                          text: e.text,
                          status: e.status,
                          note: e.priority ? `[${e.priority}]` : undefined,
                        })),
                      },
                    ]
              }
            />
          ) : null}
        </row>
      ) : null}

      {visibleJobLines.length > 0 ? (
        <JobLinesView
          lines={visibleJobLines}
          hangs={showWorkingBar}
          now={now}
          onOpenJobs={jobId => callbacks.onOpenJobs?.(jobId)}
        />
      ) : null}

      {supportsTray ? (
        <TrayView
          snapshot={tray ?? null}
          now={now}
          onAction={(act, ref) => callbacks.onTrayAction?.(act, ref)}
        />
      ) : null}

      {state.queuedMessages.length > 0 ? (
        <col key="queue" role="omp.queue" chatPart="queue" gap="xs">
          {state.queuedMessages.map((item, index) => {
            const kind = item.mode === 'steer' ? 'steering' : 'follow-up';
            const lead = index === 0 && state.queuedMessages.length > 1;
            return (
              <row
                key={item.id}
                role="omp.queue.item"
                align="center"
                gap="sm"
                title={
                  kind === 'steering'
                    ? locale === 'zh-CN'
                      ? '实时引导'
                      : 'Steering'
                    : locale === 'zh-CN'
                      ? '排队中 · 当前轮次结束后发送'
                      : 'Queued · sends after current turn'
                }
              >
                <icon
                  key="icon"
                  name={kind === 'steering' ? 'send' : 'clock'}
                  role={`omp.queue.icon.${kind}`}
                />
                <text
                  key="text"
                  text={formatQueuedMessageLine(item)}
                  wrap="none"
                  truncate="end"
                  grow={1}
                />
                {lead ? (
                  <badge
                    key="count"
                    text={`${state.queuedMessages.length} queued`}
                    title={`${state.queuedMessages.length} messages queued`}
                    role="omp.queue.count"
                  />
                ) : null}
                {kind === 'follow-up' ? (
                  <row
                    key="steer"
                    role="omp.queue.edit"
                    gap="xs"
                    align="center"
                    title="Send now (steer current turn)"
                    actions={{ click: 'queue.steer' }}
                    onClick={() => callbacks.onSteerQueuedMessage?.(item.id)}
                  >
                    <icon key="ico" name="send" />
                    <text key="lbl" text="Now" wrap="none" />
                  </row>
                ) : null}
                <row
                  key="edit"
                  role="omp.queue.edit"
                  gap="xs"
                  align="center"
                  title="Edit queued message  ⌥↑"
                  actions={{ click: 'queue.edit' }}
                  onClick={() => callbacks.onEditQueuedMessage?.(item.id)}
                >
                  <kbd key="kbd" keys={['alt', 'up']} />
                  <text key="lbl" text="Edit" wrap="none" />
                </row>
              </row>
            );
          })}
        </col>
      ) : null}

      {state.pendingSecretPaste ? (
        <row key="secret-paste" role="omp.secret-paste" gap="sm" align="center" wrap>
          <text
            key="censor"
            role="omp.secret-paste.censor"
            spans={[{ t: state.pendingSecretPaste.censorPreview, s: 'warning mono' }]}
            wrap="none"
            truncate="end"
          />
          <text
            key="facts"
            role="omp.secret-paste.facts"
            spans={[{ t: state.pendingSecretPaste.summary, s: 'muted' }]}
            wrap="word"
            grow={1}
          />
          <row key="actions" role="omp.actions" composerPart="actions" gap="xs" align="center">
            <button
              key="redacted"
              role="omp.btn"
              size="sm"
              variant="primary"
              text={locale === 'zh-CN' ? '粘贴脱敏版' : 'Paste redacted'}
              onClick={() => callbacks.onConfirmSecretPaste?.('redacted')}
            />
            <button
              key="raw"
              role="omp.btn"
              size="sm"
              text={locale === 'zh-CN' ? '粘贴原文' : 'Paste raw'}
              onClick={() => callbacks.onConfirmSecretPaste?.('raw')}
            />
            <button
              key="cancel"
              role="omp.btn"
              size="sm"
              variant="quiet"
              text={locale === 'zh-CN' ? '取消' : 'Cancel'}
              onClick={() => callbacks.onConfirmSecretPaste?.('cancel')}
            />
          </row>
        </row>
      ) : null}

      <col
        key="composer"
        role={isBtwDraft ? 'omp.editor.btw' : hasActiveQuestion ? 'omp.editor.ask' : 'omp.editor'}
        chatPart="composer"
        composerPart="composer"
        markdown={true}
        foldUnfocused={true}
        ask={hasActiveQuestion ? true : undefined}
        stay={isBtwDraft ? true : undefined}
        folded={hasActiveQuestion ? true : undefined}
        tone={state.isStreaming || hasActiveBgTasks ? 'pending' : undefined}
        onAction={{
          'session.move': ev => {
            const dir = typeof ev.value === 'string' ? ev.value : '';
            callbacks.onMoveSession?.(dir);
          },
          'focus:Main': () => callbacks.onExitSubagentFocus?.(),
          ...Object.fromEntries(
            (tray?.items ?? [])
              .filter(item => item.item === 'agent')
              .map(item => [`focus:${item.name}`, () => callbacks.onFocusSubagent?.(item.ref)]),
          ),
        }}
      >
        {state.focusedSubagent ? (
          <row key="focus" role="omp.composer.focus" composerPart="fold-row" gap="xs" align="center">
            <icon key="eye" name="eye" />
            <row
              key="main"
              role="omp.composer.crumb"
              composerPart="crumb"
              gap="xs"
              align="center"
              actions={{ click: 'focus:Main' }}
              onClick={() => callbacks.onExitSubagentFocus?.()}
            >
              <text key="label" text="Main" wrap="none" />
              <icon key="arrow" name="chevron-right" tone="muted" />
            </row>
            <text
              key="agent"
              role="omp.composer.agent"
              text={state.focusedSubagent.name}
              wrap="none"
              truncate="end"
              grow={1}
            />
            {state.focusedSubagent.model ? (
              <badge key="model" text={state.focusedSubagent.model} tone="muted" />
            ) : null}
            <badge
              key="status"
              text={state.focusedSubagent.status}
              tone={
                state.focusedSubagent.status === 'failed'
                  ? 'error'
                  : state.focusedSubagent.status === 'running'
                    ? 'warning'
                    : 'muted'
              }
            />
            <button
              key="back"
              role="omp.composer.exit"
              composerPart="exit"
              text="Back"
              size="sm"
              keys={['escape']}
              actions={{ click: 'focus:Main' }}
              onClick={() => callbacks.onExitSubagentFocus?.()}
            />
          </row>
        ) : (
        <>
        <meter
          key="context"
          role="omp.composer.context"
          value={contextMeter.value}
          style="bar"
          thresholds={contextMeter.thresholds}
          parts={contextMeter.parts}
          marks={contextMeter.marks}
          label={contextMeter.label}
          total={contextMeter.total}
          title={contextMeter.title}
          actions={{ click: 'status.context' }}
          onClick={() => callbacks.onOpenContext()}
          onAction={
            queuedCompact && callbacks.onCancelQueuedCompaction
              ? {
                  [CONTEXT_CANCEL_COMPACTION_ACT]: () =>
                    callbacks.onCancelQueuedCompaction?.(queuedCompact.id),
                }
              : undefined
          }
        />

        {state.pendingAttachments.length > 0 ? (
          <row key="chips" gap="sm" wrap role="omp.composer.chips" composerPart="attachments">
            {state.pendingAttachments.map(att => {
              const iconName =
                att.kind === 'image' ? 'image' : att.kind === 'paste' ? 'clipboard' : 'file';
              const isLoading = att.state === 'loading';
              const pasteInfo =
                att.kind === 'paste' && att.pastedText
                  ? buildPasteChipPreview(att.pastedText, 3)
                  : null;
              const caption = buildComposerAttachmentCaption(att);

              return (
                <card
                  key={att.id}
                  role="omp.composer.chip"
                  tone="accent"
                  head={att.name}
                  icon={iconName}
                  end={
                    <icon
                      key="rm"
                      name="x"
                      title="Remove attachment"
                      aria={`Remove ${att.name}`}
                      actions={{ click: 'remove' }}
                      onClick={() => callbacks.onRemoveAttachment(att.id)}
                    />
                  }
                >
                  {isLoading ? (
                    <>
                      <spinner key="sp" />
                      <text key="cap" spans={[{ t: 'Loading…', s: 'dim' }]} wrap="none" />
                      <progress key="prog" value={att.progress} />
                    </>
                  ) : att.kind === 'image' && att.blobId ? (
                    <>
                      <image
                        key="thumb"
                        blob={att.blobId}
                        w={att.width}
                        h={att.height}
                        alt={att.name}
                        path={att.path}
                      />
                      {caption ? (
                        <text key="cap" spans={[{ t: caption, s: 'dim mono' }]} wrap="none" />
                      ) : null}
                    </>
                  ) : pasteInfo ? (
                    <>
                      <text
                        key="preview"
                        spans={[{ t: pasteInfo.preview, s: 'muted' }]}
                        wrap="none"
                        lines={3}
                      />
                      <text
                        key="cap"
                        spans={[{ t: pasteInfo.caption, s: 'dim mono' }]}
                        wrap="none"
                      />
                    </>
                  ) : caption ? (
                    <text key="cap" spans={[{ t: caption, s: 'dim mono' }]} wrap="none" />
                  ) : null}
                </card>
              );
            })}
          </row>
        ) : null}

        {state.composerTargetAgent ? (
          <row
            key="to"
            role="omp.composer.to"
            composerPart="fold-row"
            ref={state.composerTargetAgent.ref}
            status={state.composerTargetAgent.status}
            gap="xs"
            align="center"
          >
            <text
              key="name"
              role="omp.composer.to.name"
              spans={[{ t: `→ ${state.composerTargetAgent.name}`, s: 'strong accent' }]}
              wrap="none"
            />
            {state.composerTargetAgent.doing ? (
              <text
                key="doing"
                role="omp.composer.to.doing"
                spans={[{ t: state.composerTargetAgent.doing, s: 'muted' }]}
                wrap="none"
                truncate="end"
                grow={1}
              />
            ) : (
              <spacer key="fill" grow={1} />
            )}
            <button
              key="clear"
              icon="x"
              size="sm"
              variant="quiet"
              aria={locale === 'zh-CN' ? '取消定向发送' : 'Clear addressed agent'}
              onClick={() => callbacks.onClearComposerTarget?.()}
            />
          </row>
        ) : null}

        <row key="line" role="omp.composer.line" composerPart="fold-row" align="start" gap="sm">
          <row
            key="mode"
            role="omp.composer.mode"
            gap="xs"
            align="center"
            tone={modeTone}
            title={
              locale === 'zh-CN'
                ? `权限模式：${modeLabel}（点击或 Shift+Tab 切换）`
                : `Permission mode: ${modeLabel} (click or Shift+Tab to cycle)`
            }
            actions={{ click: 'mode.cycle' }}
            onClick={() => callbacks.onCycleMode()}
          >
            <icon key="icon" name={modeId === 'plan' ? 'plan' : 'shield'} />
            <text key="label" text={modeLabel} wrap="none" />
          </row>

          <editor
            key="input"
            text={draft.text}
            cursor={draft.cursor}
            anchor={draft.anchor}
            decor={decor}
            ghost={ghost}
            sendable={state.isReady}
            typeahead={state.connectionStatus !== 'ready'}
            placeholder={placeholder}
            maxLines={8}
            onEdit={ev => callbacks.onEdit(ev)}
            onUndo={ev => callbacks.onUndo(ev)}
            onSend={ev => callbacks.onSend(ev)}
            onFocus={ev => callbacks.onFocus(ev)}
          />
        </row>

        <row
          key="bar"
          role="omp.composer.bar"
          composerPart="bar"
          responsive={true}
          hostChips={composerHostChips}
          gap="sm"
          align="center"
        >
          <row
            key="model"
            role={isOrchestratorActive ? 'oma.composer.model.orchestrator' : 'omp.composer.model'}
            composerPart="model"
            mark={orchestratorMark}
            gap="xs"
            align="center"
            title={locale === 'zh-CN' ? '切换模型  ⌥P' : 'Switch model  ⌥P'}
            actions={{ click: 'status.model' }}
            onClick={() => callbacks.onOpenPicker('model')}
          >
            {!isOrchestratorActive && controls.supportsThoughtLevel ? (
              <effort
                key="effort"
                level={effortLevel}
                levels={availableEffortLevels}
                role="omp.composer.model.effort"
                composerPart="effort"
                title={
                  locale === 'zh-CN'
                    ? `思考深度：${effortDisplay}（点击切换）`
                    : `Thinking effort: ${effortDisplay} (click to cycle)`
                }
                actions={{ click: 'thinking.cycle' }}
                onClick={() =>
                  callbacks.onCycleThinking
                    ? callbacks.onCycleThinking()
                    : callbacks.onOpenPicker('thought')
                }
              />
            ) : null}
            <text
              key="name"
              role={isOrchestratorActive ? 'oma.composer.model.orchestrator.name' : undefined}
              spans={[
                {
                  t: isOrchestratorActive
                    ? 'Orchestrator'
                    : controls.currentModelName ||
                      (state.connectionStatus === 'ready'
                        ? locale === 'zh-CN'
                          ? '模型'
                          : 'model'
                        : locale === 'zh-CN'
                          ? '连接中…'
                          : 'connecting…'),
                  ...(state.connectionStatus === 'ready' ? {} : { s: 'muted' }),
                },
              ]}
              wrap="none"
            />
            <icon key="chev" name="chev" />
          </row>

          {plannerCapsule ? (
            <row
              key="planner"
              role="oma.composer.planner"
              mark={orchestratorMark}
              gap="xs"
              align="center"
              tone="info"
              title={plannerCapsule.title}
              aria={plannerCapsule.title}
              actions={{ click: 'status.planner' }}
              onClick={() =>
                callbacks.onOpenPlannerPicker
                  ? callbacks.onOpenPlannerPicker()
                  : callbacks.onOpenPicker('planner')
              }
            >
              <text
                key="tag"
                role="oma.composer.planner.tag"
                text="Plan"
                wrap="none"
              />
              <effort
                key="effort"
                level={plannerCapsule.thoughtLevel}
                levels={availableEffortLevels}
                role="oma.composer.planner.effort"
                title={plannerCapsule.effortTitle}
                actions={{ click: 'planner.thinking.cycle' }}
                onClick={() => callbacks.onCyclePlannerThinking?.()}
              />
              <text
                key="name"
                text={plannerCapsule.shortName}
                wrap="none"
              />
              <icon key="chev" name="chev" />
            </row>
          ) : null}

          {executorCapsule ? (
            <row
              key="executor"
              role="oma.composer.executor"
              mark={orchestratorMark}
              gap="xs"
              align="center"
              tone="success"
              title={executorCapsule.title}
              aria={executorCapsule.title}
              actions={{ click: 'status.executor' }}
              onClick={() =>
                callbacks.onOpenExecutorPicker
                  ? callbacks.onOpenExecutorPicker()
                  : callbacks.onOpenPicker('executor')
              }
            >
              <text
                key="tag"
                role="oma.composer.executor.tag"
                text="Exec"
                wrap="none"
              />
              <effort
                key="effort"
                level={executorCapsule.thoughtLevel}
                levels={availableEffortLevels}
                role="oma.composer.executor.effort"
                title={executorCapsule.effortTitle}
                actions={{ click: 'executor.thinking.cycle' }}
                onClick={() => callbacks.onCycleExecutorThinking?.()}
              />
              <text
                key="name"
                text={executorCapsule.shortName}
                wrap="none"
              />
              <icon key="chev" name="chev" />
            </row>
          ) : null}

          {rateTpsText !== null ? (
            <text
              key="rate"
              role="omp.composer.rate"
              composerPart="rate"
              tone={isStreamingRateTps ? 'info' : 'muted'}
              spans={[{ t: rateTpsText, s: isStreamingRateTps ? 'info' : 'muted' }]}
              wrap="none"
              title={
                isStreamingRateTps
                  ? locale === 'zh-CN'
                    ? `流式输出速率：${rateTpsText}`
                    : `Streaming output speed: ${rateTpsText}`
                  : locale === 'zh-CN'
                    ? `上一轮输出速率：${rateTpsText}`
                    : `Last turn output speed: ${rateTpsText}`
              }
            />
          ) : null}

          {renderComposerExtras({
            locale,
            gitStatus: state.hostCheckoutShown ? null : state.gitStatus,
            sessionMetrics: state.sessionMetrics,
            usage: state.usage,
            autoCompactOverrideRaw: state.autoCompactOverrideRaw,
            acpAutoCompactSupported,
            usageIndicators: state.usageIndicators,
            usageQuota: state.usageQuota,
            currentModelId: state.controls.currentModelId,
            currentModelName: state.controls.currentModelName,
            isCtrlCArmed,
            onOpenContext: callbacks.onOpenContext,
            onOpenUsage: callbacks.onOpenUsage,
            onOpenGit: callbacks.onOpenGit,
          })}

          {costText ? (
            <text
              key="usage"
              role="omp.composer.usage"
              composerPart="usage"
              text={costText}
              wrap="none"
            />
          ) : null}

          {showStopButton ? (
            <text
              key="stop"
              role="omp.composer.stop"
              text={stopLabel}
              tone="error"
              title={stopTitle}
              actions={{ click: 'interrupt' }}
              onClick={() => callbacks.onStop()}
            />
          ) : (
            <kbd
              key="send"
              role="omp.composer.send"
              keys={['enter']}
              title={sendTitle}
              actions={{ click: 'submit' }}
              onClick={() => callbacks.onSubmit()}
            />
          )}
        </row>

        {orbitBees.length > 0 ? (
          <html.div
            key="swarm-fx"
            role="oma.swarm.fx"
            class="oma-swarm-fx"
            attrs={{ 'data-role': 'oma.swarm.fx', 'aria-hidden': true }}
          >
            {orbitBees.map((bee, idx) => (
              <html.div
                key={`bee-${idx + 1}`}
                role={`oma.swarm.bee-${idx + 1}`}
                class={`oma-swarm-bee oma-bee-${idx + 1}`}
                attrs={{ 'data-role': `oma.swarm.bee-${idx + 1}`, 'aria-hidden': true }}
              >
                <image
                  key="img"
                  role="oma.swarm.bee.img"
                  blob={bee.blobId}
                  w={BEE_ORBIT_SIZE}
                  h={BEE_ORBIT_SIZE}
                  alt=""
                />
              </html.div>
            ))}
          </html.div>
        ) : null}
        </>
        )}
      </col>
    </col>
  );
}

// ---------------------------------------------------------------------------
// Bottom Status Bar (`omp.composer.extras`) Helpers
// ---------------------------------------------------------------------------

export type ModeSemanticTone = 'success' | 'warning' | 'info' | 'muted';

export function resolveModeTone(modeId: string): ModeSemanticTone {
  const normalized = modeId.trim().toLowerCase();
  if (normalized === 'auto') return 'success';
  if (normalized === 'accept-edits' || normalized === 'accept_edits') return 'warning';
  if (normalized === 'plan') return 'info';
  return 'muted';
}

export function buildGitSegSpans(git: GitStatusSnapshot): SpanData[] {
  const branchText = git.detached ? `@${git.branch}` : git.branch;
  const spans: SpanData[] = [{ t: branchText, s: 'muted' }];
  if (git.isDirty) {
    spans.push({ t: '*', s: 'warning' });
  }
  if (git.ahead > 0) {
    spans.push({ t: ` ↑${git.ahead}`, s: 'info' });
  }
  if (git.behind > 0) {
    spans.push({ t: ` ↓${git.behind}`, s: 'warning' });
  }
  return spans;
}

function buildGitTitle(git: GitStatusSnapshot, locale: SupportedLocale = 'en'): string {
  const headLabel = git.detached
    ? `${git.branch} (${locale === 'zh-CN' ? '游离 HEAD' : 'detached'})`
    : git.branch;
  const parts: string[] = [];
  if (git.staged > 0) parts.push(locale === 'zh-CN' ? `${git.staged} 已暂存` : `${git.staged} staged`);
  if (git.unstaged > 0) parts.push(locale === 'zh-CN' ? `${git.unstaged} 未暂存` : `${git.unstaged} unstaged`);
  if (git.untracked > 0) parts.push(locale === 'zh-CN' ? `${git.untracked} 未跟踪` : `${git.untracked} untracked`);
  const treeSummary =
    parts.length > 0
      ? `${locale === 'zh-CN' ? '有更改' : 'dirty'}: ${parts.join(', ')}`
      : locale === 'zh-CN'
        ? '干净'
        : 'clean';
  const syncParts: string[] = [];
  if (git.ahead > 0) syncParts.push(`↑${git.ahead}`);
  if (git.behind > 0) syncParts.push(`↓${git.behind}`);
  const syncSuffix = syncParts.length > 0 ? ` · ${syncParts.join(' ')}` : '';
  return `Git: ${headLabel} (${treeSummary}${syncSuffix})`;
}

function buildGitHovercard(git: GitStatusSnapshot, locale: SupportedLocale = 'en'): Node {
  const tr = createTranslator(locale);
  const isZh = locale === 'zh-CN';
  const items: KvItem[] = [
    {
      k: isZh ? '分支' : 'Branch',
      v: git.detached
        ? [{ t: git.branch, s: 'mono' }, { t: isZh ? '（游离 HEAD）' : ' (detached)', s: 'muted' }]
        : [{ t: git.branch, s: 'mono' }],
    },
    {
      k: isZh ? '工作区' : 'Working tree',
      v: git.isDirty ? [{ t: tr('git.dirty'), s: 'warning' }] : [{ t: tr('git.clean'), s: 'success' }],
    },
    { k: isZh ? '已暂存' : 'Staged', v: [{ t: String(git.staged), s: git.staged > 0 ? 'info' : 'muted' }] },
    {
      k: isZh ? '未暂存' : 'Unstaged',
      v: [{ t: String(git.unstaged), s: git.unstaged > 0 ? 'warning' : 'muted' }],
    },
    {
      k: isZh ? '未跟踪' : 'Untracked',
      v: [{ t: String(git.untracked), s: git.untracked > 0 ? 'warning' : 'muted' }],
    },
  ];
  if (git.ahead > 0 || git.behind > 0) {
    const syncSpans: SpanData[] = [];
    if (git.ahead > 0) syncSpans.push({ t: isZh ? `领先 ↑${git.ahead}` : `↑${git.ahead} ahead`, s: 'info' });
    if (git.ahead > 0 && git.behind > 0) syncSpans.push({ t: ' · ', s: 'muted' });
    if (git.behind > 0) syncSpans.push({ t: isZh ? `落后 ↓${git.behind}` : `↓${git.behind} behind`, s: 'warning' });
    items.push({ k: isZh ? '远程同步' : 'Sync', v: syncSpans });
  }
  return (
    <col gap="xs">
      <text spans={[{ t: tr('git.head'), s: 'strong' }]} wrap="none" />
      <kv layout="grid" items={items} />
    </col>
  ) as Node;
}

export function buildTokenSegSpans(metrics: SessionMetricsSnapshot): SpanData[] {
  const spans: SpanData[] = [
    { t: `↑${formatCompactTokens(metrics.totalInputTokens)}`, s: 'info' },
  ];
  if (metrics.cacheHitPercent !== null && Number.isFinite(metrics.cacheHitPercent)) {
    spans.push({ t: `(${Math.round(metrics.cacheHitPercent)}%)`, s: 'success' });
  }
  spans.push({ t: ` ↓${formatCompactTokens(metrics.totalOutputTokens)}`, s: 'warning' });
  return spans;
}

function formatExactPercent(percent: number): string {
  return percent < 10 ? `${percent.toFixed(1)}%` : `${Math.round(percent)}%`;
}

function buildTokenTitle(
  metrics: SessionMetricsSnapshot,
  usage: AppState['usage']
): string {
  const lines: string[] = [];
  if (usage && usage.size > 0) {
    lines.push(
      `Context: ${usage.used.toLocaleString('en-US')} / ${usage.size.toLocaleString('en-US')} (${formatExactPercent(usage.percent)})`
    );
  }
  const hitLabel =
    metrics.cacheHitPercent !== null && Number.isFinite(metrics.cacheHitPercent)
      ? `${metrics.cacheHitPercent.toFixed(1)}%`
      : 'n/a';
  lines.push(
    `Input: ${metrics.totalInputTokens.toLocaleString('en-US')} (uncached ${metrics.totalUncachedInputTokens.toLocaleString('en-US')}, cache read ${metrics.totalCacheReadTokens.toLocaleString('en-US')}, hit ${hitLabel})`
  );
  lines.push(`Output: ${metrics.totalOutputTokens.toLocaleString('en-US')}`);
  lines.push('Click to open /context');
  return lines.join('\n');
}

function buildTokenHovercard(
  metrics: SessionMetricsSnapshot,
  usage: AppState['usage']
): Node {
  const items: KvItem[] = [];
  if (usage && usage.size > 0) {
    items.push({
      k: 'Context',
      v: [
        {
          t: `${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.size)}`,
          s: 'mono',
        },
        { t: ` (${formatExactPercent(usage.percent)})`, s: 'muted' },
      ],
    });
  }
  items.push(
    {
      k: 'Total input',
      v: [{ t: metrics.totalInputTokens.toLocaleString('en-US'), s: 'info' }],
    },
    {
      k: 'Uncached input',
      v: [{ t: metrics.totalUncachedInputTokens.toLocaleString('en-US'), s: 'mono' }],
    },
    {
      k: 'Cache read',
      v: [{ t: metrics.totalCacheReadTokens.toLocaleString('en-US'), s: 'success' }],
    },
    {
      k: 'Cache hit',
      v:
        metrics.cacheHitPercent !== null && Number.isFinite(metrics.cacheHitPercent)
          ? [{ t: `${metrics.cacheHitPercent.toFixed(1)}%`, s: 'success' }]
          : [{ t: '—', s: 'muted' }],
    },
    {
      k: 'Total output',
      v: [{ t: metrics.totalOutputTokens.toLocaleString('en-US'), s: 'warning' }],
    }
  );
  if (metrics.responseCount > 0) {
    items.push({
      k: 'Responses',
      v: [{ t: String(metrics.responseCount), s: 'muted' }],
    });
  }
  const tpsText = formatTpsText(metrics.currentTps);
  if (tpsText) {
    items.push({
      k: 'Speed',
      v: [
        { t: tpsText, s: metrics.isStreamingTps ? 'info' : 'muted' },
        { t: metrics.isStreamingTps ? ' (live)' : ' (last turn)', s: 'muted' },
      ],
    });
  }
  return (
    <col gap="xs">
      <row justify="between" align="center" gap="sm">
        <text spans={[{ t: 'Session Telemetry', s: 'strong' }]} wrap="none" />
        <text spans={[{ t: '/context', s: 'muted' }]} wrap="none" />
      </row>
      <kv layout="grid" items={items} />
    </col>
  ) as Node;
}

interface ComposerExtrasParams {
  readonly locale?: SupportedLocale;
  readonly gitStatus: GitStatusSnapshot | null;
  readonly sessionMetrics: SessionMetricsSnapshot | null;
  readonly usage: AppState['usage'];
  readonly autoCompactOverrideRaw?: string;
  readonly acpAutoCompactSupported?: boolean;
  readonly usageIndicators?: readonly AgyUsageIndicator[];
  readonly usageQuota?: UsageQuotaSnapshot | null;
  readonly currentModelId?: string | null;
  readonly currentModelName?: string | null;
  readonly isCtrlCArmed: boolean;
  readonly onOpenContext: () => void;
  readonly onOpenUsage?: () => void;
  readonly onOpenGit?: () => void;
}

function selectActiveQuotaGroup(
  groups: readonly UsageQuotaGroup[],
  currentModelId?: string | null,
  currentModelName?: string | null,
): UsageQuotaGroup | undefined {
  const metered = groups.filter(g => g.buckets.length > 0);
  if (metered.length === 0) return undefined;
  const needles = [currentModelName, currentModelId]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map(v => v.trim().toLowerCase());
  for (const needle of needles) {
    const byDesc = metered.find(g => g.description?.toLowerCase().includes(needle));
    if (byDesc) return byDesc;
  }
  const combined = needles.join(' ');
  if (/(claude|opus|sonnet|gpt|oss)/.test(combined)) {
    const byThirdParty = metered.find(g => /claude|gpt/i.test(g.name));
    if (byThirdParty) return byThirdParty;
  }
  if (/(gemini|orchestrator|neon|carbon|argon|hydrogen|helium|flash)/.test(combined)) {
    const byGemini = metered.find(g => /gemini/i.test(g.name));
    if (byGemini) return byGemini;
  }
  return metered[0];
}

function selectPrimaryQuotaBucket(group: UsageQuotaGroup): UsageQuotaBucket | undefined {
  if (group.buckets.length === 0) return undefined;
  const known = group.buckets.filter(b => typeof b.remainingFraction === 'number');
  if (known.length > 0) {
    let best = known[0]!;
    for (const b of known.slice(1)) {
      if (b.remainingFraction! < best.remainingFraction!) {
        best = b;
      } else if (b.remainingFraction! === best.remainingFraction! && b.window === '5h') {
        best = b;
      }
    }
    return best;
  }
  const counted = group.buckets.filter(b => typeof b.remainingAmount === 'number');
  if (counted.length > 0) {
    let best = counted[0]!;
    for (const b of counted.slice(1)) {
      if (b.remainingAmount! < best.remainingAmount!) {
        best = b;
      } else if (b.remainingAmount! === best.remainingAmount! && b.window === '5h') {
        best = b;
      }
    }
    return best;
  }
  return group.buckets[0];
}

function buildQuotaStatusSegment(params: {
  readonly showQuota: boolean;
  readonly showReset: boolean;
  readonly usageQuota: UsageQuotaSnapshot | null | undefined;
  readonly currentModelId?: string | null;
  readonly currentModelName?: string | null;
}): { readonly text: string; readonly tone: ModeSemanticTone; readonly title: string } | null {
  if ((!params.showQuota && !params.showReset) || !params.usageQuota) return null;
  const group = selectActiveQuotaGroup(
    params.usageQuota.groups,
    params.currentModelId,
    params.currentModelName,
  );
  if (!group) return null;
  const bucket5h = group.buckets.find(
    b => b.window === '5h' && typeof b.remainingPercent === 'number',
  );
  const bucket7d = group.buckets.find(
    b => (b.window === '7d' || b.window === 'weekly') && typeof b.remainingPercent === 'number',
  );
  if (params.showQuota && bucket5h && bucket7d) {
    const minFrac = Math.min(
      bucket5h.remainingFraction ?? 1,
      bucket7d.remainingFraction ?? 1,
    );
    const tone: ModeSemanticTone = minFrac <= 0.3 ? 'warning' : 'success';
    const parts: string[] = [
      `5h ${Math.round(bucket5h.remainingPercent!)}%`,
      `7d ${Math.round(bucket7d.remainingPercent!)}%`,
    ];
    const r5 =
      bucket5h.resetAtMs !== undefined || bucket5h.resetTime
        ? formatQuotaResetCountdown(bucket5h)
        : undefined;
    const r7 =
      bucket7d.resetAtMs !== undefined || bucket7d.resetTime
        ? formatQuotaResetCountdown(bucket7d)
        : undefined;
    const titleParts = [`${group.name}:`];
    if (r5 && r5 !== '—') titleParts.push(`5h resets ${r5}`);
    if (r7 && r7 !== '—') titleParts.push(`7d resets ${r7}`);
    return {
      text: parts.join(' · '),
      tone,
      title: `${titleParts.join(' ')} — `,
    };
  }

  const bucket = selectPrimaryQuotaBucket(group);
  if (!bucket) return null;

  const hasPct = typeof bucket.remainingPercent === 'number';
  const hasAmount = typeof bucket.remainingAmount === 'number';
  const pctText = hasPct
    ? `${Math.round(bucket.remainingPercent!)}%`
    : hasAmount
      ? `${Number.isInteger(bucket.remainingAmount!) ? bucket.remainingAmount! : bucket.remainingAmount!.toFixed(2)} left`
      : 'quota n/a';
  const resetText =
    bucket.resetAtMs !== undefined || bucket.resetTime
      ? formatQuotaResetCountdown(bucket)
      : undefined;

  const parts: string[] = [];
  if (params.showQuota) {
    parts.push(pctText);
  }
  if (params.showReset && resetText && resetText !== '—') {
    parts.push(params.showQuota ? resetText : `resets ${resetText}`);
  }
  if (parts.length === 0) return null;

  const frac = bucket.remainingFraction;
  const tone: ModeSemanticTone =
    typeof frac === 'number'
      ? frac <= 0.1
        ? 'warning'
        : frac <= 0.3
          ? 'warning'
          : 'success'
      : hasAmount
        ? bucket.remainingAmount! <= 0
          ? 'warning'
          : 'success'
        : 'muted';

  return {
    text: parts.join(' · '),
    tone,
    title: `${group.name} (${bucket.name}) — ${params.showQuota ? '' : ''}`,
  };
}

function renderComposerExtras(params: ComposerExtrasParams): JSX.Element {
  const {
    locale = 'en',
    gitStatus,
    sessionMetrics,
    usage,
    autoCompactOverrideRaw,
    acpAutoCompactSupported,
    usageIndicators,
    usageQuota,
    currentModelId,
    currentModelName,
    isCtrlCArmed,
    onOpenContext,
    onOpenUsage,
    onOpenGit,
  } = params;
  const tr = createTranslator(locale);
  const isZh = locale === 'zh-CN';

  const indicatorSet = new Set(usageIndicators ?? []);
  const showContextIndicator = indicatorSet.has('context') && Boolean(usage && usage.size > 0);
  const autoCompactOverride =
    showContextIndicator && usage
      ? parseAutoCompactOverride(autoCompactOverrideRaw, usage.size)
      : null;
  const contextPct =
    usage && usage.size > 0
      ? Math.min(100, Math.max(0, (usage.used / usage.size) * 100))
      : (usage?.percent ?? 0);
  const quotaSeg = buildQuotaStatusSegment({
    showQuota: indicatorSet.has('quota'),
    showReset: indicatorSet.has('reset'),
    usageQuota,
    currentModelId,
    currentModelName,
  });

  const hasTokenMetrics = Boolean(
    sessionMetrics &&
      (sessionMetrics.totalInputTokens > 0 || sessionMetrics.totalOutputTokens > 0)
  );

  return (
    <status key="extras" role="omp.composer.extras" composerPart="extras" transparent grow={1}>
      {gitStatus !== null ? (
        <seg
          key="git"
          role="omp.composer.fact"
          priority={3}
          min={{ w: '10ch' }}
          tone={gitStatus.isDirty ? 'warning' : 'muted'}
          icon="git-branch"
          spans={buildGitSegSpans(gitStatus)}
          title={
            isZh
              ? `${buildGitTitle(gitStatus, locale)}（点击或输入 /git 打开）`
              : `${buildGitTitle(gitStatus, locale)} (click or /git to open)`
          }
          hovercard={buildGitHovercard(gitStatus, locale)}
          actions={{ click: 'status.git' }}
          onClick={() => onOpenGit?.()}
        />
      ) : null}
      {hasTokenMetrics && sessionMetrics ? (
        <seg
          key="tokens"
          role="omp.composer.fact"
          side="right"
          priority={7}
          tone="info"
          icon="tokens"
          spans={buildTokenSegSpans(sessionMetrics)}
          title={buildTokenTitle(sessionMetrics, usage)}
          hovercard={buildTokenHovercard(sessionMetrics, usage)}
          actions={{ click: 'status.context' }}
          onClick={() => onOpenContext()}
        />
      ) : null}
      {showContextIndicator && usage ? (
        <seg
          key="ctx"
          role="omp.composer.fact"
          side="right"
          priority={6}
          tone={contextPct >= 90 ? 'warning' : contextPct >= 70 ? 'warning' : 'muted'}
          spans={[
            {
              t: `ctx ${Math.round(contextPct)}%`,
              s: contextPct >= 90 ? 'warning' : 'muted',
            },
          ]}
          title={
            isZh
              ? `上下文窗口：${usage.used.toLocaleString('en-US')} / ${usage.size.toLocaleString('en-US')} (${formatExactPercent(contextPct)})${acpAutoCompactSupported && autoCompactOverride?.effectiveTokens !== undefined && autoCompactOverride.effectivePercent !== undefined ? `，自动压缩阈值 ${formatCompactTokens(autoCompactOverride.effectiveTokens)} (${Math.round(autoCompactOverride.effectivePercent)}%)` : !acpAutoCompactSupported && autoCompactOverride ? `（AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactOverride.raw} 在 agy acp 中未生效）` : ''} — 点击打开 /context`
              : `Context window: ${usage.used.toLocaleString('en-US')} / ${usage.size.toLocaleString('en-US')} (${formatExactPercent(contextPct)})${acpAutoCompactSupported && autoCompactOverride?.effectiveTokens !== undefined && autoCompactOverride.effectivePercent !== undefined ? `, auto-compact at ${formatCompactTokens(autoCompactOverride.effectiveTokens)} (${Math.round(autoCompactOverride.effectivePercent)}%)` : !acpAutoCompactSupported && autoCompactOverride ? ` (AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactOverride.raw} ignored by agy acp)` : ''} — click for /context`
          }
          actions={{ click: 'status.context.indicator' }}
          onClick={() => onOpenContext()}
        />
      ) : null}
      {quotaSeg ? (
        <seg
          key="quota"
          role="omp.composer.fact"
          side="right"
          priority={6}
          tone={quotaSeg.tone}
          icon="stats"
          spans={[{ t: quotaSeg.text, s: quotaSeg.tone }]}
          title={
            isZh
              ? `${quotaSeg.title}点击打开 /usage`
              : `${quotaSeg.title}click to open /usage`
          }
          actions={{ click: 'status.usage' }}
          onClick={() => (onOpenUsage ? onOpenUsage() : onOpenContext())}
        />
      ) : null}
      {isCtrlCArmed ? (
        <seg
          key="ctrlc"
          role="omp.composer.fact"
          side="right"
          priority={9}
          tone="warning"
          spans={[{ t: tr('composer.ctrlCArmed'), s: 'warning' }]}
        />
      ) : null}
    </status>
  );
}
