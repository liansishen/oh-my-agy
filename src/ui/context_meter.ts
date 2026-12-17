import type {
  MeterMark,
  MeterPart,
  Spans,
  Thresholds,
} from '@stencil-hq/tern';
import {
  parseAutoCompactOverride,
  type AutoCompactOverrideInfo,
} from '../config/agy_settings';
import type { SupportedLocale } from '../i18n';
import {
  formatCompactTokens,
  type ContextUsageState,
  type QueuedMessageItem,
} from '../state/store';
import {
  isCompactionNoticeCompleted,
  isCompactionNoticeInProgress,
  type CompactionStatusSummary,
  type TranscriptTurn,
} from '../state/transcript';

export const CONTEXT_CANCEL_COMPACTION_ACT = 'context.cancelCompaction';

export interface PendingCompactionHint {
  readonly queuedId?: string;
  readonly targetTokens?: number;
  readonly reason?: 'model-switch' | 'cold-resume' | 'queued-command';
}

export interface ContextMeterInput {
  readonly usage: ContextUsageState | null;
  readonly locale: SupportedLocale;
  readonly autoCompactOverrideRaw?: string;
  readonly acpAutoCompactSupported: boolean;
  readonly compactionCount?: number;
  readonly isCompacting?: boolean;
  readonly pendingCompaction?: PendingCompactionHint | null;
  readonly speculationPercent?: number | null;
  readonly speculationState?: 'idle' | 'running' | 'ready';
}

export interface ContextMeterModel {
  readonly value: number | undefined;
  readonly thresholds: Thresholds;
  readonly parts: readonly MeterPart[] | undefined;
  readonly marks: readonly MeterMark[] | undefined;
  readonly label: string | undefined;
  readonly total: Spans | undefined;
  readonly title: string;
  readonly windowTokens: number;
  readonly percent: number | null;
  readonly autoCompactInfo: AutoCompactOverrideInfo | null;
  readonly queuedCompactId: string | undefined;
}

/**
 * Matches `omp`'s dynamic meter thresholds (`w(window, pct, capTokens)`):
 * - warn at `min(50%, 150k)`
 * - bad  at `min(90%, 500k)`
 */
export function computeContextThreshold(
  windowTokens: number,
  pct: number,
  capTokens: number,
): number {
  return (windowTokens > 0 ? Math.min(pct, (capTokens / windowTokens) * 100) : pct) / 100;
}

export function computeContextThresholds(windowTokens: number): Thresholds {
  return {
    warn: computeContextThreshold(windowTokens, 50, 150_000),
    bad: computeContextThreshold(windowTokens, 90, 500_000),
  };
}

/**
 * Matches `omp` (`Pz(o.context)`): appends dimmed ` ×N` when compactions have occurred.
 */
export function formatContextTotal(
  windowTokens: number,
  compactionCount: number,
): Spans | undefined {
  if (!(windowTokens > 0)) return undefined;
  const base = formatCompactTokens(windowTokens);
  if (compactionCount > 0) {
    return [{ t: base }, { t: ` ×${compactionCount}`, s: 'dim' }];
  }
  return base;
}

export function findQueuedCompactMessage(
  queuedMessages: readonly QueuedMessageItem[],
): QueuedMessageItem | undefined {
  return queuedMessages.find(item => /^\/compact(?:\s|$)/i.test(item.text.trim()));
}

export function deriveCompactionSummaryFromTurns(
  turns: readonly TranscriptTurn[],
): CompactionStatusSummary {
  let completedCount = 0;
  let isCompacting = false;
  const latestTurn = turns[turns.length - 1];
  for (const turn of turns) {
    for (const notice of turn.notices) {
      if (notice.kind !== 'compaction') continue;
      if (isCompactionNoticeCompleted(notice)) {
        completedCount += 1;
      } else if (turn.status === 'streaming' || turn === latestTurn) {
        if (isCompactionNoticeInProgress(notice)) {
          isCompacting = true;
        }
      }
    }
  }
  if (
    !isCompacting &&
    latestTurn?.status === 'streaming' &&
    /^\/compact(?:\s|$)/i.test((latestTurn.user?.text ?? '').trim())
  ) {
    isCompacting = true;
  }
  return { completedCount, isCompacting };
}

function formatCompactedTooltipLine(compactions: number, isZh: boolean): string {
  if (isZh) {
    return `已压缩 ${compactions} 次`;
  }
  return `Compacted ${compactions === 1 ? 'once' : `${compactions} times`}`;
}

export function buildContextMeterModel(input: ContextMeterInput): ContextMeterModel {
  const {
    usage,
    locale,
    autoCompactOverrideRaw,
    acpAutoCompactSupported,
    compactionCount = 0,
    isCompacting = false,
    pendingCompaction = null,
    speculationPercent = null,
    speculationState = 'idle',
  } = input;

  const isZh = locale === 'zh-CN';
  const windowTokens = usage && usage.size > 0 ? usage.size : 0;
  const hasUsage = windowTokens > 0 && usage !== null;
  const percent = hasUsage
    ? Math.min(100, Math.max(0, (usage.used / windowTokens) * 100))
    : null;
  const value = percent === null ? undefined : Math.min(1, percent / 100);
  const label = percent === null ? undefined : `${Math.round(percent)}%`;
  const total = formatContextTotal(windowTokens, compactionCount);
  const thresholds = computeContextThresholds(windowTokens);

  const autoCompactInfo = hasUsage
    ? parseAutoCompactOverride(autoCompactOverrideRaw, windowTokens)
    : null;
  const autoCompactThresholdRatio =
    autoCompactInfo?.effectiveTokens !== undefined && windowTokens > 0
      ? Math.min(1, Math.max(0, autoCompactInfo.effectiveTokens / windowTokens))
      : null;
  const autoCompactThresholdPercent = autoCompactInfo?.effectivePercent ?? null;

  const specRatio =
    hasUsage && speculationPercent !== null && speculationPercent !== undefined
      ? Math.min(1, Math.max(0, speculationPercent / 100))
      : null;

  const marks: MeterMark[] = [];
  if (specRatio !== null) {
    const specPctRounded = Math.round(specRatio * 100);
    marks.push({
      at: specRatio,
      icon: 'speculation',
      title: isZh
        ? `上下文压缩摘要将于 ${specPctRounded}% 开始预生成`
        : `Compaction summary starts at ${specPctRounded}%`,
      ...(speculationState !== 'idle' ? { tone: 'accent' as const } : {}),
    });
  }

  if (
    autoCompactInfo &&
    autoCompactThresholdRatio !== null &&
    autoCompactThresholdPercent !== null &&
    autoCompactInfo.effectiveTokens !== undefined
  ) {
    const pctRounded = Math.round(autoCompactThresholdPercent);
    const tokLabel = formatCompactTokens(autoCompactInfo.effectiveTokens);
    if (acpAutoCompactSupported) {
      marks.push({
        at: autoCompactThresholdRatio,
        icon: 'compaction',
        title: isZh
          ? `在 ${pctRounded}% (${tokLabel}) 触发自动压缩${autoCompactInfo.clamped ? '（已截断至上限）' : ''}`
          : `Auto-compact at ${pctRounded}% (${tokLabel})${autoCompactInfo.clamped ? ' · clamped' : ''}`,
      });
    } else {
      marks.push({
        at: autoCompactThresholdRatio,
        icon: 'compaction',
        tone: 'warning',
        title: isZh
          ? `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactInfo.raw}（${pctRounded}% · ${tokLabel}）在 agy acp (< 1.5.32) 中未生效`
          : `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactInfo.raw} (${pctRounded}% · ${tokLabel}) ignored by agy acp (< 1.5.32)`,
      });
    }
  }

  const targetRatio =
    pendingCompaction?.targetTokens !== undefined && windowTokens > 0
      ? Math.min(1, Math.max(0, pendingCompaction.targetTokens / windowTokens))
      : null;

  if (pendingCompaction) {
    marks.push({
      at: targetRatio ?? value ?? 0,
      icon: 'shrink',
      tone: 'accent',
      title: pendingCompaction.queuedId
        ? isZh
          ? '待发送时压缩上下文 (/compact) · 点击取消'
          : 'Compaction pending on send (/compact) · click to cancel'
        : isZh
          ? '待执行上下文压缩'
          : 'Compaction pending',
      ...(pendingCompaction.queuedId ? { act: CONTEXT_CANCEL_COMPACTION_ACT } : {}),
    });
  } else if (isCompacting && hasUsage) {
    marks.push({
      at: value ?? 0,
      icon: 'shrink',
      tone: 'accent',
      title: isZh ? '正在压缩上下文…' : 'Compacting context…',
    });
  }

  let parts: MeterPart[] | undefined;
  if (value !== undefined && targetRatio !== null && value > targetRatio) {
    parts = [{ value: targetRatio }, { value: value - targetRatio, hatch: true }];
  } else if (isCompacting && value !== undefined && value > 0) {
    parts = [{ value, hatch: true }];
  } else if (value !== undefined && specRatio !== null && value > specRatio) {
    parts = [{ value: specRatio }, { value: value - specRatio, token: 'accent' }];
  }

  const titleLines: string[] = [
    percent !== null
      ? isZh
        ? `上下文已使用 ${Math.round(percent)}%`
        : `Context ${Math.round(percent)}% used`
      : isZh
        ? '上下文占用未知'
        : 'Context usage unknown',
    hasUsage && usage
      ? isZh
        ? `${formatCompactTokens(usage.used)} / ${formatCompactTokens(windowTokens)} tokens`
        : `${formatCompactTokens(usage.used)} of ${formatCompactTokens(windowTokens)} tokens`
      : isZh
        ? '暂无上下文窗口数据'
        : 'No context window',
  ];

  if (compactionCount > 0) {
    titleLines.push(formatCompactedTooltipLine(compactionCount, isZh));
  }

  if (
    autoCompactInfo &&
    autoCompactThresholdPercent !== null &&
    autoCompactInfo.effectiveTokens !== undefined
  ) {
    const pctRounded = Math.round(autoCompactThresholdPercent);
    const tokLabel = formatCompactTokens(autoCompactInfo.effectiveTokens);
    titleLines.push(
      acpAutoCompactSupported
        ? isZh
          ? `自动压缩阈值：${pctRounded}% (${tokLabel} · ${autoCompactInfo.raw})`
          : `Auto-compact at ${pctRounded}% (${tokLabel} · ${autoCompactInfo.raw})`
        : isZh
          ? `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactInfo.raw} 在 agy acp (< 1.5.32) 中未生效`
          : `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompactInfo.raw} ignored by agy acp (< 1.5.32)`,
    );
  }

  if (isCompacting) {
    titleLines.push(isZh ? '正在压缩上下文…' : 'Compaction in progress…');
  } else if (pendingCompaction) {
    titleLines.push(
      isZh
        ? '已排队 /compact · 点击压缩图标可取消'
        : 'Compaction pending on send (/compact) · click shrink mark to cancel',
    );
  } else if (speculationState === 'running') {
    titleLines.push(isZh ? '正在预生成压缩摘要…' : 'Compaction summary in progress');
  } else if (speculationState === 'ready') {
    titleLines.push(isZh ? '压缩摘要已就绪' : 'Compaction summary ready');
  }

  return {
    value,
    thresholds,
    parts,
    marks: marks.length > 0 ? marks : undefined,
    label,
    total,
    title: titleLines.join('\n'),
    windowTokens,
    percent,
    autoCompactInfo,
    queuedCompactId: pendingCompaction?.queuedId,
  };
}
