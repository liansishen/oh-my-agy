import {
  node,
  type IconName,
  type JSX,
  type KvItem,
  type SpanData,
  type StatItem,
  type Tab,
  type TableRow,
  type Tone,
} from '@stencil-hq/tern';
import { formatAutoCompactSummary } from '../config/agy_settings';
import { supportsAcpAutoCompactOverride } from '../config/config';
import { createTranslator, type SupportedLocale } from '../i18n';
import {
  formatQuotaPercent,
  formatQuotaRemainingAmount,
  formatQuotaResetDisplay,
  isSafeHttpsUrl,
  type UsageQuotaBucket,
} from '../ecosystem/cli';
import {
  formatCompactTokens,
  formatContextUsage,
  type AppState,
  type InfoOverlayState,
  type McpAddDraftState,
} from '../state/store';
import {
  TRAY_GLYPHS,
  trayTone,
} from '../state/tray';
import type {
  BackgroundJobItem,
  BackgroundJobsSnapshot,
  BackgroundJobStatus,
  BackgroundJobType,
  CompactionStatusSummary,
  TranscriptTurn,
} from '../state/transcript';
import {
  buildContextMeterModel,
  deriveCompactionSummaryFromTurns,
} from './context_meter';

export interface InfoOverlayCallbacks {
  readonly onClose: () => void;
  readonly onConfirmLogout?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onSelectJob?: (jobId: string) => void;
  readonly onStopJob?: () => void;
  readonly onDetachJob?: (jobId: string) => void;
  readonly onRefreshUsage?: () => void;
  readonly onStartLogin?: () => void;
  readonly onUpdateMcpAddDraft?: (patch: Partial<McpAddDraftState>) => void;
  readonly onSubmitMcpAdd?: () => void;
  readonly onOpenSessionInfo?: () => void;
}

function getInfoLocale(state: AppState): SupportedLocale {
  return state.locale ?? 'en';
}

function localizeJobStatusLabel(
  status: BackgroundJobStatus,
  isDaemon: boolean | undefined,
  locale: SupportedLocale,
): string {
  if (locale === 'zh-CN') {
    if (status === 'running' && isDaemon) return '守护进程';
    switch (status) {
      case 'running':
        return '运行中';
      case 'completed':
        return '已完成';
      case 'failed':
        return '失败';
      case 'cancelled':
        return '已取消';
      default:
        return status;
    }
  }
  if (status === 'running' && isDaemon) return 'Daemon';
  return JOB_STATUS_LABEL[status];
}

function localizeConnectionStatus(
  status: AppState['connectionStatus'],
  locale: SupportedLocale,
): { label: string; style: SpanData['s'] } {
  const base = connectionStatusBadge(status);
  if (locale !== 'zh-CN') return base;
  const tr = createTranslator(locale);
  switch (status) {
    case 'ready':
      return { label: tr('overlay.status.conn.ready'), style: base.style };
    case 'initializing':
      return { label: tr('overlay.status.conn.initializing'), style: base.style };
    case 'auth_required':
      return { label: tr('overlay.status.conn.authRequired'), style: base.style };
    case 'crashed':
      return { label: tr('overlay.status.conn.crashed'), style: base.style };
    case 'closing':
      return { label: tr('overlay.status.conn.closing'), style: base.style };
    default:
      return base;
  }
}

function localizeCategoryName(
  category: string,
  locale: SupportedLocale,
): string {
  const tr = createTranslator(locale);
  switch (category) {
    case 'user':
      return tr('overlay.context.cat.user');
    case 'assistant':
      return tr('overlay.context.cat.assistant');
    case 'thought':
      return tr('overlay.context.cat.thought');
    case 'tool':
      return tr('overlay.context.cat.tool');
    default:
      return formatCategoryName(category);
  }
}

function localizeQuotaWindowLabel(
  bucket: UsageQuotaBucket,
  locale: SupportedLocale,
): string {
  const raw = formatQuotaWindowLabel(bucket);
  if (locale !== 'zh-CN') return raw;
  const tr = createTranslator(locale);
  if (raw === 'Weekly Limit') return tr('overlay.usage.weekly');
  if (raw === '5-Hour Limit') return tr('overlay.usage.5h');
  return raw;
}

export interface InfoOverlayViewProps {
  readonly state: AppState;
  readonly info: InfoOverlayState;
  readonly turns: readonly TranscriptTurn[];
  readonly jobs?: BackgroundJobsSnapshot;
  readonly compactionSummary?: CompactionStatusSummary;
  readonly now?: number;
  readonly version: string;
  readonly configPath?: string;
  readonly agySettingsPath?: string;
  readonly callbacks: InfoOverlayCallbacks;
}

const JOB_STATUS_TONE: Readonly<Record<BackgroundJobStatus, Tone>> = {
  running: 'pending',
  completed: 'success',
  failed: 'error',
  cancelled: 'muted',
};

const JOB_STATUS_GLYPH: Readonly<Record<BackgroundJobStatus, SpanData>> = {
  running: { t: '●', fx: 'pulse' },
  completed: { t: '✓' },
  failed: { t: '✕' },
  cancelled: { t: '⊘' },
};

const JOB_STATUS_LABEL: Readonly<Record<BackgroundJobStatus, string>> = {
  running: 'Running',
  completed: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const JOB_TYPE_ICON: Readonly<Record<BackgroundJobType, IconName>> = {
  bash: 'bash',
  schedule: 'timer',
  workflow: 'flow',
  task: 'job',
};

function safeJobKey(raw: string, fallbackIndex: number): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : `job_${fallbackIndex}`;
}

function formatJobDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  const secs = safe / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function resolveJobIcon(job: BackgroundJobItem): IconName {
  if (job.agentId) return 'agent';
  return JOB_TYPE_ICON[job.type] ?? 'job';
}

function buildJobSummaryText(runningCount: number, recentCount: number): string {
  const parts: string[] = [];
  if (runningCount > 0) parts.push(`${runningCount} running`);
  if (recentCount > 0) parts.push(`${recentCount} recent`);
  return parts.join(' · ');
}

function connectionStatusBadge(status: AppState['connectionStatus']): {
  readonly label: string;
  readonly style: 'success' | 'warning' | 'error' | 'muted';
} {
  switch (status) {
    case 'ready':
      return { label: 'Connected', style: 'success' };
    case 'initializing':
      return { label: 'Connecting…', style: 'warning' };
    case 'auth_required':
      return { label: 'Authentication required', style: 'warning' };
    case 'crashed':
      return { label: 'Disconnected (error)', style: 'error' };
    case 'closing':
      return { label: 'Closing…', style: 'muted' };
  }
}

function formatCategoryName(category: string): string {
  switch (category) {
    case 'user':
      return 'User messages';
    case 'assistant':
      return 'Assistant replies';
    case 'thought':
      return 'Thinking blocks';
    case 'tool':
      return 'Tool calls & outputs';
    default:
      return category;
  }
}

function formatCostValue(cost: { readonly amount: number; readonly currency: string }): string {
  const cur = cost.currency.trim().toUpperCase();
  const num = cost.amount >= 0.01 ? cost.amount.toFixed(2) : cost.amount.toFixed(4);
  if (cur === 'USD' || cur === '$') return `$${num}`;
  return `${num} ${cur}`;
}

function formatQuotaWindowLabel(bucket: UsageQuotaBucket): string {
  const win = bucket.window?.trim().toLowerCase();
  if (win === 'weekly') return 'Weekly Limit';
  if (win === '5h') return '5-Hour Limit';
  return bucket.name.replace(/\s+remaining$/i, '').trim() || bucket.name;
}

function formatQuotaGroupModels(description: string | undefined): string | null {
  if (!description) return null;
  const cleaned = description.replace(/^Models within this group:\s*/i, '').trim();
  if (!cleaned) return null;
  const items = cleaned
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  return items.length > 0 ? items.join(' · ') : null;
}

function formatLocalClockHHMM(epochMs: number): string {
  const d = new Date(epochMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function sanitizeQuotaKey(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'item';
}

function resolveQuotaRemainingTone(fraction: number): Tone {
  if (fraction <= 0.1) return 'error';
  if (fraction <= 0.3) return 'warning';
  return 'success';
}

const HTTPS_URL_CANDIDATE_RE = /https:\/\/[^\s<>"'`]+/gi;

function buildSpansWithSafeHttpsLinks(text: string, baseStyle: SpanData['s']): SpanData[] {
  const spans: SpanData[] = [];
  let cursor = 0;
  HTTPS_URL_CANDIDATE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = HTTPS_URL_CANDIDATE_RE.exec(text)) !== null) {
    const rawCandidate = match[0];
    const url = rawCandidate.replace(/[.,;:!?)\]]+$/, '');
    if (!url || !isSafeHttpsUrl(url)) {
      continue;
    }
    const start = match.index;
    if (start > cursor) {
      spans.push({ t: text.slice(cursor, start), s: baseStyle });
    }
    spans.push({ t: url, s: 'link', href: url });
    cursor = start + url.length;
  }

  if (spans.length === 0) {
    return [{ t: text, s: baseStyle }];
  }
  if (cursor < text.length) {
    spans.push({ t: text.slice(cursor), s: baseStyle });
  }
  return spans;
}

function renderCloseFooter(onClose: () => void, extra?: JSX.Element): JSX.Element {
  return (
    <row key="actions" role="omp.actions" gap="sm" justify="end">
      {extra ?? null}
      <button
        key="close"
        role="omp.btn"
        keys={['escape']}
        actions={{ click: 'close' }}
        onClick={() => onClose()}
      >
        Close
      </button>
    </row>
  );
}

/**
 * Modal info overlays for `/status`, `/context`, `/usage` (`/quota`), `/jobs` (`/tasks`),
 * and `/logout` secondary confirmation dialog.
 */
export function InfoOverlayView(props: InfoOverlayViewProps): JSX.Element {
  const { state, info, turns, jobs, version, configPath, agySettingsPath, callbacks } = props;
  const compactionSummary = props.compactionSummary ?? deriveCompactionSummaryFromTurns(turns);
  const now = props.now ?? Date.now();
  const effectiveConfigPath = info.configPath ?? configPath ?? 'config.toml';
  const effectiveAgyPath =
    info.agySettingsPath ?? agySettingsPath ?? '~/.gemini/antigravity-cli/settings.json';
  const usageText = formatContextUsage(state.usage);

  if (info.kind === 'subagent' && info.subagentDetail) {
    const detail = info.subagentDetail;
    const tone = trayTone(detail.status);
    const glyph = TRAY_GLYPHS[detail.status];
    const kvItems: KvItem[] = [
      {
        k: [{ t: 'Status', s: 'muted' }],
        v: [{ t: `${glyph} ${detail.status}`, s: tone }],
      },
      ...(detail.agentType
        ? [
            {
              k: [{ t: 'Type', s: 'muted' as const }],
              v: [{ t: detail.agentType, s: 'mono' as const }],
            },
          ]
        : []),
      ...(detail.model
        ? [
            {
              k: [{ t: 'Model', s: 'muted' as const }],
              v: [{ t: detail.model, s: 'mono' as const }],
            },
          ]
        : []),
      ...(detail.durationMs !== undefined
        ? [
            {
              k: [{ t: 'Duration', s: 'muted' as const }],
              v: [{ t: formatJobDuration(detail.durationMs), s: 'mono' as const }],
            },
          ]
        : []),
      ...(detail.toolCount !== undefined
        ? [
            {
              k: [{ t: 'Tools', s: 'muted' as const }],
              v: [{ t: String(detail.toolCount), s: 'mono' as const }],
            },
          ]
        : []),
      ...(detail.stats
        ? [
            {
              k: [{ t: 'Context', s: 'muted' as const }],
              v: [{ t: detail.stats, s: 'mono' as const }],
            },
          ]
        : []),
    ];

    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        lightDismiss={true}
        role="omp.overlay.subagent"
        head={detail.name}
        icon="agent"
        meta={detail.model || detail.agentType}
        foot={renderCloseFooter(callbacks.onClose)}
      >
        <col key="subagent-body" gap="md">
          <kv key="kv" layout="grid" items={kvItems} />
          {detail.task ? (
            <section key="task" head="Task">
              <text key="task-text" text={detail.task} wrap="word" />
            </section>
          ) : null}
          {detail.tail.length > 0 ? (
            <section key="tools" head="Recent tools">
              <col key="tail" gap="xs">
                {detail.tail.map((ev, idx) => (
                  <row key={String(idx)} gap="xs" align="center">
                    <text
                      key="st"
                      spans={[
                        {
                          t: ev.state === 'err' ? '▲' : ev.state === 'run' ? '●' : '✓',
                          s: ev.state === 'err' ? 'error' : ev.state === 'run' ? 'accent' : 'success',
                        },
                      ]}
                      wrap="none"
                    />
                    <text key="tool" spans={[{ t: ev.tool, s: 'strong' }]} wrap="none" />
                    <text key="text" text={ev.text} wrap="none" truncate="end" grow={1} shrink={1} />
                    {ev.age !== undefined ? (
                      <elapsed key="age" age={Math.round(ev.age)} format="short" />
                    ) : null}
                  </row>
                ))}
              </col>
            </section>
          ) : null}
          {detail.outputPreview ? (
            <section key="out" head="Output">
              <text key="out-text" text={detail.outputPreview} wrap="word" />
            </section>
          ) : null}
        </col>
      </overlay>
    );
  }

  if (info.kind === 'jobs') {
    const allJobs = jobs?.all ?? [];
    const runningCount = jobs?.running.length ?? 0;
    const recentCount = jobs?.recent.length ?? 0;
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);

    if (allJobs.length === 0) {
      return (
        <overlay
          key="info"
          anchor="center"
          size="lg"
          modal
          lightDismiss={true}
          role="omp.overlay.jobs"
          head={tr('overlay.jobs.head')}
          foot={renderCloseFooter(callbacks.onClose)}
        >
          <col key="body">
            <col key="empty" role="omp.jobs.empty" align="center">
              <icon key="icon" name="jobs" />
              <text key="title" role="omp.jobs.empty.title" text={tr('overlay.jobs.emptyTitle')} />
              <text
                key="note"
                role="omp.jobs.empty.note"
                text={tr('overlay.jobs.emptyNote')}
                wrap="word"
              />
            </col>
          </col>
        </overlay>
      );
    }

    const usedKeys = new Set<string>();
    const keyedJobs = allJobs.map((job, idx) => {
      let key = safeJobKey(job.id, idx);
      if (usedKeys.has(key)) {
        key = `${key}_${idx}`;
      }
      usedKeys.add(key);
      return { job, key };
    });

    const keyToJobId = new Map<string, string>();
    for (const entry of keyedJobs) {
      keyToJobId.set(entry.key, entry.job.id);
    }

    const resolveSelectedJobId = (raw: string): string | undefined => {
      if (!raw) return undefined;
      return keyToJobId.get(raw) ?? (allJobs.some(j => j.id === raw) ? raw : undefined);
    };

    const selectedEntry =
      keyedJobs.find(e => e.job.id === info.selectedJobId) ?? keyedJobs[0]!;
    const selected = selectedEntry.job;
    const selectedKey = selectedEntry.key;

    const settled = selected.status !== 'running' || selected.endedAt !== undefined;
    const selectedAgeMs = Math.max(0, now - selected.startedAt);
    const selectedTookMs =
      selected.tookMs ??
      (selected.endedAt !== undefined
        ? Math.max(0, selected.endedAt - selected.startedAt)
        : selectedAgeMs);

    const facts: KvItem[] = [];
    if (selected.exitCode !== undefined) {
      facts.push({
        k: [{ t: isZh ? '退出码' : 'Exit', s: 'muted' }],
        v: [
          {
            t: String(selected.exitCode),
            s: selected.exitCode === 0 ? 'success mono' : 'error mono',
          },
        ],
      });
    }
    if (selected.isDaemon) {
      facts.push({
        k: [{ t: isZh ? '模式' : 'Mode', s: 'muted' }],
        v: [{ t: isZh ? '守护进程（非阻塞）' : 'daemon (non-blocking)', s: 'muted' }],
      });
    }
    if (selected.agentKind) {
      const agentDisplay =
        selected.agentType && selected.agentType !== selected.agentKind
          ? `${selected.agentKind} (${selected.agentType})`
          : selected.agentKind;
      facts.push({
        k: [{ t: 'Agent', s: 'muted' }],
        v: agentDisplay,
      });
    }
    if (selected.model) {
      facts.push({
        k: [{ t: tr('overlay.status.model'), s: 'muted' }],
        v: [{ t: selected.model, s: 'mono' }],
      });
    }
    if (selected.workspace) {
      facts.push({
        k: [{ t: isZh ? '工作区' : 'Workspace', s: 'muted' }],
        v: selected.workspace,
      });
    }
    if (selected.conversationId) {
      facts.push({
        k: [{ t: isZh ? '会话 ID' : 'Conversation', s: 'muted' }],
        v: [{ t: selected.conversationId, s: 'mono' }],
      });
    }

    const detailTitle =
      selected.title && selected.title.trim() !== (selected.command ?? '').trim()
        ? selected.title.trim()
        : undefined;
    const summaryText = isZh
      ? [
          runningCount > 0 ? `${runningCount} 个运行中` : null,
          recentCount > 0 ? `${recentCount} 个最近结束` : null,
        ]
          .filter(Boolean)
          .join(' · ') || '暂无任务'
      : buildJobSummaryText(runningCount, recentCount);

    const handleJobPick = (raw: string | undefined) => {
      if (!raw) return;
      const resolved = resolveSelectedJobId(raw);
      if (resolved) callbacks.onSelectJob?.(resolved);
    };

    const tabItems: Tab[] = keyedJobs.map(({ job, key }) => {
      const isItemSettled = job.status !== 'running' || job.endedAt !== undefined;
      const itemMs = isItemSettled
        ? (job.tookMs ??
          (job.endedAt !== undefined
            ? Math.max(0, job.endedAt - job.startedAt)
            : 0))
        : Math.max(0, now - job.startedAt);
      const oneLineLabel = job.label.replace(/\s+/g, ' ').trim();
      const statusText = localizeJobStatusLabel(job.status, job.isDaemon, locale);
      return {
        id: key,
        label:
          job.type === 'bash'
            ? [{ t: oneLineLabel, s: 'mono' }]
            : oneLineLabel,
        badge: formatJobDuration(itemMs),
        icon: resolveJobIcon(job),
        tone: JOB_STATUS_TONE[job.status],
        title: `${statusText} · ${job.type} · ${oneLineLabel}`,
        aria: `${oneLineLabel}, ${statusText}`,
      };
    });

    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        lightDismiss={true}
        role="omp.overlay.jobs"
        head={tr('overlay.jobs.head')}
        meta={summaryText}
        foot={
          <row key="actions" role="omp.actions" gap="sm" align="center">
            <text
              key="summary"
              role="omp.jobs.summary"
              tone="muted"
              text={summaryText}
              wrap="none"
            />
            <spacer key="sp" grow={1} />
            <button
              key="close"
              role="omp.btn"
              keys={['escape']}
              actions={{ click: 'close' }}
              onClick={() => callbacks.onClose()}
            >
              Close
            </button>
          </row>
        }
      >
        <col key="body">
          <row key="bar" role="omp.jobs.bar" align="center">
            <icon key="prefix" role="omp.jobs.prefix" name="jobs" />
            <tabs
              key="tabs"
              role="omp.jobs.tabs"
              active={selectedKey}
              items={tabItems}
              onSelect={ev => handleJobPick(ev.item)}
              onAction={{
                select: ev =>
                  handleJobPick(
                    typeof ev.item === 'string'
                      ? ev.item
                      : typeof ev.value === 'string'
                        ? ev.value
                        : undefined
                  ),
              }}
            />
          </row>

          <col key={`detail-${selectedKey}`} role="omp.jobs.detail">
            <row key="status" gap="sm" align="center">
              <text
                key="state"
                tone={JOB_STATUS_TONE[selected.status]}
                wrap="none"
                spans={[
                  JOB_STATUS_GLYPH[selected.status],
                  {
                    t: ` ${localizeJobStatusLabel(selected.status, selected.isDaemon, locale)}`,
                  },
                ]}
              />
              {!settled ? (
                <elapsed
                  key="age-live"
                  age={selectedAgeMs}
                  format="short"
                  title="Running for"
                />
              ) : (
                <elapsed
                  key="age-stopped"
                  stopped={selectedTookMs}
                  format="short"
                  title="Ran for"
                />
              )}
              <text
                key="id"
                tone="muted"
                spans={[{ t: `${selected.type} · ${selected.id}`, s: 'mono' }]}
                wrap="none"
                truncate="end"
              />
              <spacer key="sp" grow={1} />
                {!settled && !selected.isDaemon && !state.isStreaming && callbacks.onDetachJob ? (
                  <button
                    key="detach"
                    role="omp.btn"
                    keys={['d']}
                    actions={{ click: 'job.detach' }}
                    onClick={() => callbacks.onDetachJob?.(selected.id)}
                  >
                    Detach
                  </button>
                ) : null}
                {!settled && (state.isStreaming || (!selected.isDaemon && state.isBusy)) && callbacks.onStopJob ? (
                  <button
                    key="stop"
                    role="omp.btn"
                    keys={['x']}
                    variant="danger"
                    tone="error"
                    actions={{ click: 'job.stop' }}
                    onClick={() => callbacks.onStopJob?.()}
                  >
                    Stop
                  </button>
                ) : null}
              </row>

              {detailTitle ? (
                <col key="about" role="omp.jobs.about" gap="xs">
                  <text
                    key="title"
                    role="omp.jobs.title"
                    text={detailTitle}
                    wrap="word"
                    title={detailTitle}
                  />
                </col>
              ) : null}

              {selected.command
                ? node('code', {
                    key: 'command',
                    role: 'omp.jobs.command',
                    lang: 'bash',
                    text: selected.command,
                    wrap: true,
                    preview: { lines: 6 },
                  })
                : null}

              {facts.length > 0 ? (
                <kv key="facts" role="omp.jobs.facts" layout="inline" items={facts} />
              ) : null}

              <col key="out" role="omp.jobs.out" gap="sm">
                <row key="source" role="omp.jobs.source" gap="sm" align="center">
                  <text key="label" role="omp.jobs.label" text="Output" />
                  <spacer key="sp" grow={1} />
                  {!settled ? (
                    <text
                      key="follow"
                      role="omp.jobs.follow"
                      text="Following"
                      tone="pending"
                      wrap="none"
                    />
                  ) : null}
                </row>
                {selected.outputText.trim() === '' ? (
                  <text
                    key="empty"
                    role="omp.jobs.nooutput"
                    text={settled ? 'No output' : 'No output yet'}
                  />
                ) : (
                  <ansi
                    key={`text-${selectedKey}`}
                    role="omp.jobs.output"
                    text={selected.outputText}
                    follow={!settled}
                    max={{ h: '16lines' }}
                  />
                )}
              </col>
          </col>
        </col>
      </overlay>
    );
  }

  if (info.kind === 'logout_confirm') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);
    return (
      <overlay
        key="info"
        anchor="center"
        size="md"
        modal
        lightDismiss={false}
        tone="warning"
        role="omp.overlay.logout"
        head={isZh ? tr('overlay.logout.head') : 'Sign out of Antigravity?'}
        icon="signOut"
        foot={
          <row key="actions" role="omp.actions" gap="sm" justify="end">
            <button
              key="cancel"
              role="omp.btn"
              keys={['escape']}
              actions={{ click: 'close' }}
              onClick={() => callbacks.onClose()}
            >
              {tr('common.cancel')}
            </button>
            <button
              key="confirm-logout"
              role="omp.btn"
              variant="danger"
              icon="signOut"
              keys={['enter']}
              disabled={
                state.supportsLogout
                  ? undefined
                  : isZh
                    ? '当前 agy acp 后端不支持'
                    : 'Not supported by current agy acp'
              }
              actions={{ click: 'logout.confirm' }}
              onClick={() => callbacks.onConfirmLogout?.()}
            >
              {isZh ? tr('overlay.logout.confirm') : 'Sign out'}
            </button>
          </row>
        }
      >
        <col key="logout-body" gap="sm">
          <text
            key="desc"
            wrap="word"
            text={info.message ?? tr('overlay.logout.body')}
          />
          {!state.supportsLogout ? (
            <text
              key="unsupported"
              wrap="word"
              spans={[
                {
                  t: tr('overlay.logout.unsupported'),
                  s: 'warning',
                },
              ]}
            />
          ) : null}
        </col>
      </overlay>
    );
  }

  if (info.kind === 'login') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    return (
      <overlay
        key="info"
        anchor="center"
        size="md"
        modal
        lightDismiss={false}
        role="omp.overlay.login"
        head={isZh ? '登录 Antigravity' : 'Sign in to Antigravity'}
        icon="signIn"
        foot={
          <row key="actions" role="omp.actions" gap="sm" justify="end">
            <button
              key="cancel"
              role="omp.btn"
              keys={['escape']}
              onClick={() => callbacks.onClose()}
            >
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              key="start"
              role="omp.btn"
              variant="primary"
              icon="signIn"
              onClick={() => callbacks.onStartLogin?.()}
            >
              {isZh ? '开始登录' : 'Start login'}
            </button>
          </row>
        }
      >
        <col key="login-body" gap="sm">
          <text
            key="status"
            wrap="word"
            text={
              info.loginStatus ||
              info.message ||
              (isZh
                ? '使用 Antigravity CLI 完成账号授权后即可继续对话。'
                : 'Complete authentication via the Antigravity CLI to continue.')
            }
          />
          {info.loginUrl && isSafeHttpsUrl(info.loginUrl) ? (
            <text
              key="url"
              role="omp.login.url"
              spans={[{ t: info.loginUrl, s: 'link', href: info.loginUrl }]}
              wrap="word"
            />
          ) : null}
        </col>
      </overlay>
    );
  }

  if (info.kind === 'mcp_add') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const draft: McpAddDraftState = info.mcpAddDraft ?? {
      name: '',
      transport: 'stdio',
      command: '',
      url: '',
      args: '',
    };
    const spliceField = (
      prev: string,
      ev: { readonly from: number; readonly to: number; readonly len: number; readonly text: string },
    ): string | null => {
      if (ev.len !== prev.length) return null;
      return prev.slice(0, ev.from) + ev.text.replace(/[\r\n]/g, '') + prev.slice(ev.to);
    };
    return (
      <overlay
        key="info"
        anchor="center"
        size="md"
        modal
        lightDismiss={false}
        role="omp.overlay.mcpAdd"
        head={isZh ? '添加 MCP 服务' : 'Add MCP server'}
        icon="mcp"
        foot={
          <row key="actions" role="omp.actions" gap="sm" justify="end">
            <button key="cancel" role="omp.btn" keys={['escape']} onClick={() => callbacks.onClose()}>
              {isZh ? '取消' : 'Cancel'}
            </button>
            <button
              key="save"
              role="omp.btn"
              variant="primary"
              keys={['enter']}
              onClick={() => callbacks.onSubmitMcpAdd?.()}
            >
              {isZh ? '添加' : 'Add'}
            </button>
          </row>
        }
      >
        <col key="mcp-add-body" gap="sm">
          <text
            key="title"
            role="omp.mcpAdd.title"
            spans={[{ t: isZh ? '配置新的 MCP 服务连接' : 'Configure a new MCP server', s: 'strong' }]}
          />
          <text
            key="lead"
            role="omp.mcpAdd.lead"
            spans={[{ t: isZh ? '支持 stdio 命令与 HTTP 端点。' : 'Supports stdio commands and HTTP endpoints.', s: 'muted' }]}
          />
          <row key="field-name" role="omp.form.field" gap="sm" align="center">
            <text key="lbl" text={isZh ? '名称' : 'Name'} wrap="none" />
            <input
              key="name"
              text={draft.name}
              placeholder="my-server"
              onEdit={ev => {
                const next = spliceField(draft.name, ev);
                if (next !== null) callbacks.onUpdateMcpAddDraft?.({ name: next, error: undefined });
              }}
            />
          </row>
          <row key="field-transport" role="omp.form.field" gap="sm" align="center">
            <text key="lbl" text={isZh ? '协议' : 'Transport'} wrap="none" />
            <text key="tag" role="omp.mcpAdd.tag" spans={[{ t: draft.transport, s: 'accent mono' }]} />
            <button
              key="toggle"
              role="omp.btn"
              size="sm"
              text={draft.transport === 'stdio' ? '→ http' : '→ stdio'}
              onClick={() =>
                callbacks.onUpdateMcpAddDraft?.({
                  transport: draft.transport === 'stdio' ? 'http' : 'stdio',
                })
              }
            />
          </row>
          {draft.transport === 'stdio' ? (
            <row key="field-cmd" role="omp.form.field" gap="sm" align="center">
              <text key="lbl" text={isZh ? '命令' : 'Command'} wrap="none" />
              <input
                key="cmd"
                text={draft.command}
                placeholder="npx -y @modelcontextprotocol/server-filesystem"
                onEdit={ev => {
                  const next = spliceField(draft.command, ev);
                  if (next !== null) {
                    callbacks.onUpdateMcpAddDraft?.({ command: next, error: undefined });
                  }
                }}
              />
            </row>
          ) : (
            <row key="field-url" role="omp.form.field" gap="sm" align="center">
              <text key="lbl" text="URL" wrap="none" />
              <input
                key="url"
                text={draft.url}
                placeholder="https://example.com/mcp"
                onEdit={ev => {
                  const next = spliceField(draft.url, ev);
                  if (next !== null) callbacks.onUpdateMcpAddDraft?.({ url: next, error: undefined });
                }}
              />
            </row>
          )}
          <text
            key="note"
            role="omp.mcpAdd.note"
            spans={[{ t: isZh ? '保存后将写入 agy MCP 配置并自动刷新列表。' : 'Saved to agy MCP configuration and refreshed automatically.', s: 'dim' }]}
            wrap="word"
          />
          {draft.error ? (
            <text key="err" role="omp.mcpAdd.error" spans={[{ t: draft.error, s: 'error' }]} wrap="word" />
          ) : null}
        </col>
      </overlay>
    );
  }

  if (info.kind === 'session_info') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const metrics = state.sessionMetrics;
    const totalTokens = (metrics?.totalInputTokens ?? 0) + (metrics?.totalOutputTokens ?? 0);
    const features = [
      state.supportsAside ? 'aside' : null,
      state.supportsTray ? 'tray' : null,
      state.supportsJobs ? 'jobs' : null,
      state.supportsInlineSurface ? 'inline' : null,
      state.supportsWindowedPicker ? 'window' : null,
      state.supportsPickerTap ? 'picker-tap' : null,
      state.supportsAnnotate ? 'annotate' : null,
      state.supportsLinks ? 'links' : null,
    ].filter(Boolean);
    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        lightDismiss={true}
        role="omp.overlay.sessionInfo"
        head={isZh ? '会话信息' : 'Session info'}
        icon="info"
        meta={state.sessionId || undefined}
        foot={renderCloseFooter(callbacks.onClose)}
      >
        <col key="info-body" gap="md">
          <section key="meta" role="omp.info.group" head={isZh ? '会话元数据' : 'Session'}>
            <kv
              key="kv"
              role="omp.info.kv"
              layout="grid"
              items={[
                { k: [{ t: 'ID', s: 'muted' }], v: [{ t: state.sessionId || '(none)', s: 'mono dim' }] },
                { k: [{ t: isZh ? '目录' : 'CWD', s: 'muted' }], v: [{ t: state.displayCwd, s: 'path' }] },
                { k: [{ t: isZh ? '模型' : 'Model', s: 'muted' }], v: [{ t: state.controls.currentModelName || state.controls.currentModelId || '—', s: 'mono' }] },
                { k: [{ t: isZh ? '宿主特性' : 'Features', s: 'muted' }], v: [{ t: features.join(', ') || 'baseline', s: 'mono dim' }] },
              ]}
            />
          </section>
          <section key="tokens" role="omp.info.group" head={isZh ? '用量统计' : 'Token totals'}>
            <row key="nums" role="omp.info.nums" gap="md" align="center">
              <row key="in-field" role="omp.info.field" gap="xs">
                <text key="lbl" role="omp.info.label" spans={[{ t: 'in', s: 'muted' }]} />
                <text key="val" spans={[{ t: String(metrics?.totalInputTokens ?? 0), s: 'mono' }]} />
              </row>
              <row key="out-field" role="omp.info.field" gap="xs">
                <text key="lbl" role="omp.info.label" spans={[{ t: 'out', s: 'muted' }]} />
                <text key="val" spans={[{ t: String(metrics?.totalOutputTokens ?? 0), s: 'mono' }]} />
              </row>
              <text key="total" role="omp.info.total" spans={[{ t: `total ${totalTokens}`, s: 'strong mono' }]} />
            </row>
            <text
              key="note"
              role="omp.info.note"
              spans={[{ t: isZh ? `共 ${turns.length} 轮对话` : `${turns.length} turns in session`, s: 'dim' }]}
            />
          </section>
        </col>
      </overlay>
    );
  }

  if (info.kind === 'context') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);
    const breakdown = info.contextBreakdown;
    const acpAutoCompactSupported = supportsAcpAutoCompactOverride(
      state.agentVersion ?? state.agentInfo?.version,
    );
    const hasUsage = Boolean(state.usage && state.usage.size > 0);
    const contextMeter = buildContextMeterModel({
      usage: state.usage,
      locale,
      autoCompactOverrideRaw: state.autoCompactOverrideRaw,
      acpAutoCompactSupported,
      compactionCount: compactionSummary.completedCount,
      isCompacting: compactionSummary.isCompacting,
    });
    const contextPercent = contextMeter.percent ?? 0;
    const autoCompact = formatAutoCompactSummary(state.autoCompactOverrideRaw, state.usage?.size);
    const showIgnoredWarning =
      !acpAutoCompactSupported && autoCompact.isOverride && Boolean(autoCompact.info);
    const autoCompactStatusText = acpAutoCompactSupported
      ? autoCompact.label
      : autoCompact.isOverride && autoCompact.info
        ? isZh
          ? `默认（由 agy acp 管理；AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompact.info.raw} 未生效）`
          : `Default (managed by agy acp; AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompact.info.raw} ignored)`
        : isZh
          ? '默认（由 agy acp 管理）'
          : 'Default (managed by agy acp)';

    const rows: TableRow[] = (breakdown?.categories ?? []).map(cat => ({
      id: cat.category,
      cells: {
        category: localizeCategoryName(cat.category, locale),
        chars: [{ t: cat.chars.toLocaleString('en-US'), s: 'mono muted' }],
        tokens: [{ t: formatCompactTokens(cat.estimatedTokens), s: 'mono' }],
        share: {
          meter: {
            value: Math.min(1, Math.max(0, cat.sharePercent / 100)),
            tone: (cat.category === 'tool' ? 'warning' : 'accent') as Tone,
            title: `${cat.sharePercent.toFixed(1)}%`,
          },
        },
        pct: [{ t: `${cat.sharePercent.toFixed(1)}%`, s: 'mono muted' }],
      },
    }));

    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        lightDismiss={true}
        role="omp.overlay.context"
        head={tr('overlay.context.head')}
        icon="context"
        meta={usageText ?? tr('overlay.context.waiting')}
        foot={renderCloseFooter(callbacks.onClose)}
      >
        <col key="context-body" gap="md">
          <meter
            key="meter"
            value={contextMeter.value}
            style="bar"
            size="md"
            thresholds={contextMeter.thresholds}
            parts={contextMeter.parts}
            marks={contextMeter.marks}
            label={
              hasUsage && state.usage
                ? `${formatCompactTokens(state.usage.used)} (${Math.round(contextPercent)}%)`
                : tr('overlay.context.noUsage')
            }
            total={contextMeter.total}
            title={contextMeter.title}
          />

          <kv
            key="compaction"
            layout="inline"
            items={[
              {
                k: [{ t: tr('overlay.context.autoCompact'), s: 'muted' }],
                v: [
                  {
                    t: autoCompactStatusText,
                    s: acpAutoCompactSupported
                      ? autoCompact.isOverride
                        ? 'accent mono'
                        : 'muted'
                      : autoCompact.isOverride
                        ? 'warning mono'
                        : 'muted',
                  },
                ],
              },
              ...(compactionSummary.completedCount > 0
                ? [
                    {
                      k: [{ t: isZh ? '已压缩' : 'Compacted', s: 'muted' as const }],
                      v: [
                        {
                          t: isZh
                            ? `${compactionSummary.completedCount} 次`
                            : compactionSummary.completedCount === 1
                              ? '1 time'
                              : `${compactionSummary.completedCount} times`,
                          s: 'mono' as const,
                        },
                      ],
                    },
                  ]
                : []),
            ]}
          />

          {showIgnoredWarning && autoCompact.info ? (
            <card key="compaction-warning" role="oma.context.compaction.warning" tone="warning">
              <row key="inner" gap="sm" align="center">
                <icon key="ico" name="warn" tone="warning" />
                <text
                  key="lbl"
                  wrap="word"
                  spans={
                    isZh
                      ? [
                          { t: '检测到 ', s: 'warning' },
                          { t: `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompact.info.raw}`, s: 'code' },
                          {
                            t: `（目标 ${autoCompact.compactLabel}${autoCompact.info.clamped ? '，已截断至窗口上限' : ''}），`,
                            s: 'warning',
                          },
                          { t: 'agy acp', s: 'code' },
                          {
                            t: ' 服务端当前忽略该环境变量，自动压缩仍按模型默认阈值触发。如需提前压缩，请手动运行 ',
                            s: 'warning',
                          },
                          { t: '/compact', s: 'code' },
                          { t: '。', s: 'warning' },
                        ]
                      : [
                          { t: 'Detected ', s: 'warning' },
                          { t: `AGY_CLI_AUTO_COMPACT_OVERRIDE=${autoCompact.info.raw}`, s: 'code' },
                          {
                            t: ` (${autoCompact.compactLabel}${autoCompact.info.clamped ? ', clamped' : ''}), `,
                            s: 'warning',
                          },
                          { t: 'agy acp', s: 'code' },
                          {
                            t: ' currently ignores this variable and compacts at the model default threshold. Run ',
                            s: 'warning',
                          },
                          { t: '/compact', s: 'code' },
                          { t: ' manually to compact earlier.', s: 'warning' },
                        ]
                  }
                />
              </row>
            </card>
          ) : null}

          <section key="breakdown" head={tr('overlay.context.breakdown')}>
            <table
              key="tbl"
              cols={[
                { id: 'category', head: tr('overlay.context.col.category'), grow: 1 },
                { id: 'chars', head: tr('overlay.context.col.chars'), align: 'end', mono: true },
                { id: 'tokens', head: tr('overlay.context.col.tokens'), align: 'end', mono: true },
                { id: 'share', head: tr('overlay.context.col.share'), priority: 1 },
                { id: 'pct', head: '%', align: 'end', mono: true },
              ]}
              rows={rows}
              empty={tr('overlay.context.empty')}
            />
          </section>

          <kv
            key="summary"
            layout="grid"
            items={[
              {
                k: [{ t: tr('overlay.context.turns'), s: 'muted' }],
                v: String(breakdown?.turnCount ?? turns.length),
              },
              {
                k: [{ t: tr('overlay.context.estTotal'), s: 'muted' }],
                v: [
                  {
                    t: isZh
                      ? `${formatCompactTokens(breakdown?.totalEstimatedTokens ?? 0)} tokens（${(breakdown?.totalChars ?? 0).toLocaleString('en-US')} 字符）`
                      : `${formatCompactTokens(breakdown?.totalEstimatedTokens ?? 0)} tokens (${(breakdown?.totalChars ?? 0).toLocaleString('en-US')} chars)`,
                    s: 'mono',
                  },
                ],
              },
              ...(hasUsage && usageText
                ? [{ k: [{ t: tr('overlay.context.acpReported'), s: 'muted' as const }], v: [{ t: usageText, s: 'mono' as const }] }]
                : []),
              ...((state.sessionMetrics?.totalCacheWriteTokens ?? 0) > 0
                ? [
                    {
                      k: [{ t: isZh ? '缓存写入' : 'Cache write', s: 'muted' as const }],
                      v: [{ t: formatCompactTokens(state.sessionMetrics!.totalCacheWriteTokens!), s: 'mono' as const }],
                    },
                  ]
                : []),
              ...((state.sessionMetrics?.totalThoughtTokens ?? 0) > 0
                ? [
                    {
                      k: [{ t: isZh ? '思考输出' : 'Thought tokens', s: 'muted' as const }],
                      v: [{ t: formatCompactTokens(state.sessionMetrics!.totalThoughtTokens!), s: 'mono' as const }],
                    },
                  ]
                : []),
            ]}
          />

          <text
            key="note"
            wrap="word"
            spans={
              acpAutoCompactSupported
                ? isZh
                  ? [
                      { t: '提示：运行 ', s: 'muted' },
                      { t: '/compact', s: 'code' },
                      { t: ' 可立即压缩总结上下文，或设置环境变量 ', s: 'muted' },
                      { t: 'AGY_CLI_AUTO_COMPACT_OVERRIDE', s: 'code' },
                      { t: ' 覆盖自动压缩阈值。', s: 'muted' },
                    ]
                  : [
                      { t: 'Tip: Run ', s: 'muted' },
                      { t: '/compact', s: 'code' },
                      { t: ' to summarize and compress now, or set ', s: 'muted' },
                      { t: 'AGY_CLI_AUTO_COMPACT_OVERRIDE', s: 'code' },
                      { t: ' to override the auto-compaction threshold.', s: 'muted' },
                    ]
                : isZh
                  ? [
                      { t: '提示：运行 ', s: 'muted' },
                      { t: '/compact', s: 'code' },
                      { t: ' 可立即压缩总结上下文。注：', s: 'muted' },
                      { t: 'AGY_CLI_AUTO_COMPACT_OVERRIDE', s: 'code' },
                      { t: ' 仅在原生 ', s: 'muted' },
                      { t: 'agy', s: 'code' },
                      { t: ' TUI 生效，', s: 'muted' },
                      { t: 'agy acp', s: 'code' },
                      { t: ' 会话按模型默认阈值自动压缩。', s: 'muted' },
                    ]
                  : [
                      { t: 'Tip: Run ', s: 'muted' },
                      { t: '/compact', s: 'code' },
                      { t: ' to summarize and compress now. Note: ', s: 'muted' },
                      { t: 'AGY_CLI_AUTO_COMPACT_OVERRIDE', s: 'code' },
                      { t: ' applies only in native ', s: 'muted' },
                      { t: 'agy', s: 'code' },
                      { t: ' TUI; ', s: 'muted' },
                      { t: 'agy acp', s: 'code' },
                      { t: ' sessions compact at the model default threshold.', s: 'muted' },
                    ]
            }
          />
        </col>
      </overlay>
    );
  }

  if (info.kind === 'usage') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);
    const totalTools = turns.reduce((sum, t) => sum + t.toolCalls.length, 0);
    const totalThoughts = turns.reduce((sum, t) => sum + t.thoughts.length, 0);
    const acpAutoCompactSupported = supportsAcpAutoCompactOverride(
      state.agentVersion ?? state.agentInfo?.version,
    );
    const rawUsageCeiling = state.usage && state.usage.size > 0 ? state.usage.size : 0;
    const usagePercent =
      state.usage && rawUsageCeiling > 0
        ? Math.min(100, (state.usage.used / rawUsageCeiling) * 100)
        : (state.usage?.percent ?? 0);
    const contextTone: Tone | undefined = state.usage
      ? usagePercent >= 90
        ? 'error'
        : usagePercent >= 70
          ? 'warning'
          : undefined
      : undefined;
    const usageAutoCompact = formatAutoCompactSummary(
      state.autoCompactOverrideRaw,
      state.usage?.size,
    );
    const statItems: StatItem[] = [
      {
        label: tr('overlay.usage.subscription'),
        value: state.tier?.name || (isZh ? '标准版' : 'Standard'),
        sub: state.tier?.id
          ? state.tier.id
          : isZh
            ? '来自 ACP 会话元数据'
            : 'From ACP session metadata',
        tone: state.tier?.name ? 'accent' : 'muted',
      },
      {
        label: tr('overlay.usage.contextUsed'),
        value: state.usage ? formatCompactTokens(state.usage.used) : '—',
        sub: state.usage && rawUsageCeiling > 0
          ? isZh
            ? `共 ${formatCompactTokens(rawUsageCeiling)} (${usagePercent.toFixed(1)}%)`
            : `of ${formatCompactTokens(rawUsageCeiling)} (${usagePercent.toFixed(1)}%)`
          : isZh
            ? '等待 usage_update 上报'
            : 'Waiting for usage_update',
        ...(contextTone ? { tone: contextTone } : {}),
      },
      {
        label: tr('overlay.usage.sessionActivity'),
        value: isZh
          ? `${turns.length} 轮对话`
          : `${turns.length} ${turns.length === 1 ? 'turn' : 'turns'}`,
        sub: isZh
          ? `${totalTools} 次工具调用 · ${totalThoughts} 段思考`
          : `${totalTools} tools · ${totalThoughts} thoughts`,
      },
      ...(state.usage?.cost
        ? [
            {
              label: tr('overlay.usage.reportedCost'),
              value: formatCostValue(state.usage.cost),
              sub: state.usage.cost.currency,
              tone: 'info' as Tone,
            },
          ]
        : []),
    ];

    const detailItems: KvItem[] = [
      {
        k: [{ t: tr('overlay.status.model'), s: 'muted' }],
        v: [
          {
            t: state.controls.currentModelName || state.controls.currentModelId || '—',
            s: 'mono',
          },
        ],
      },
      {
        k: [{ t: tr('overlay.status.thinking'), s: 'muted' }],
        v: state.controls.supportsThoughtLevel
          ? state.controls.currentThoughtLevelName || state.controls.currentThoughtLevel || '—'
          : [{ t: tr('common.notSupported'), s: 'muted' }],
      },
      ...(isSafeHttpsUrl(state.tier?.upgradeUri)
        ? [
            {
              k: [{ t: isZh ? '套餐详情' : 'Plan details', s: 'muted' as const }],
              v: [
                {
                  t: state.tier!.upgradeUri!.trim(),
                  s: 'link' as const,
                  href: state.tier!.upgradeUri!.trim(),
                },
              ],
            },
          ]
        : []),
      ...(usageAutoCompact.isOverride && usageAutoCompact.info
        ? [
            {
              k: [{ t: tr('overlay.context.autoCompact'), s: 'muted' as const }],
              v: [
                {
                  t: acpAutoCompactSupported
                    ? usageAutoCompact.label
                    : isZh
                      ? `默认（由 agy acp 管理；AGY_CLI_AUTO_COMPACT_OVERRIDE=${usageAutoCompact.info.raw} 未生效）`
                      : `Default (managed by agy acp; AGY_CLI_AUTO_COMPACT_OVERRIDE=${usageAutoCompact.info.raw} ignored)`,
                  s: (acpAutoCompactSupported ? 'accent mono' : 'warning mono') as 'accent mono' | 'warning mono',
                },
              ],
            },
          ]
        : []),
    ];

    const groupCards: JSX.Element[] = (info.quota?.groups ?? []).map((group, gIdx) => {
      const isInformationalOnly = group.buckets.length === 0 && Boolean(group.description);
      const knownFractions = group.buckets
        .map(b => b.remainingFraction)
        .filter((f): f is number => typeof f === 'number');
      const knownAmounts = group.buckets
        .map(b => b.remainingAmount)
        .filter((n): n is number => typeof n === 'number');
      const allFull =
        knownFractions.length === group.buckets.length &&
        group.buckets.length > 0 &&
        group.buckets.every(b => (b.remainingPercent ?? -1) >= 100);
      const minAmount = knownAmounts.length > 0 ? Math.min(...knownAmounts) : undefined;
      const groupBadge = isInformationalOnly ? (
        <badge key="st" text={isZh ? '说明' : 'Info'} tone="info" />
      ) : allFull ? (
        <badge key="st" text={tr('overlay.usage.full')} tone="success" />
      ) : knownFractions.length > 0 ? (
        <badge
          key="st"
          text={`${formatQuotaPercent(Math.min(...knownFractions))} min`}
          tone={resolveQuotaRemainingTone(Math.min(...knownFractions))}
        />
      ) : minAmount !== undefined ? (
        <badge
          key="st"
          text={formatQuotaRemainingAmount(minAmount, locale)}
          tone={minAmount <= 0 ? 'warning' : 'success'}
        />
      ) : (
        <badge key="st" text={isZh ? '暂不可用' : 'Unavailable'} tone="muted" />
      );
      const groupIcon: IconName = /gemini/i.test(group.name) ? 'sparkles' : 'model';
      const modelsText = isInformationalOnly ? null : formatQuotaGroupModels(group.description);

      return (
        <card
          key={`group-${gIdx}-${sanitizeQuotaKey(group.name)}`}
          role="omp.usage.provider"
          head={group.name}
          icon={groupIcon}
          end={groupBadge}
        >
          <col key="body" role="omp.usage.windows" gap="sm">
            {isInformationalOnly && group.description ? (
              <text
                key="info-desc"
                role="omp.usage.footnote"
                wrap="word"
                spans={[{ t: group.description, s: 'muted' }]}
              />
            ) : modelsText ? (
              <text
                key="models"
                role="omp.usage.provider.meta"
                wrap="word"
                spans={[{ t: modelsText, s: 'muted' }]}
              />
            ) : null}
            {group.buckets.map((bucket, bIdx) => {
              const hasFraction = typeof bucket.remainingFraction === 'number';
              const hasAmount = typeof bucket.remainingAmount === 'number';
              const tone = hasFraction
                ? resolveQuotaRemainingTone(bucket.remainingFraction!)
                : hasAmount
                  ? bucket.remainingAmount! <= 0
                    ? 'warning'
                    : 'success'
                  : 'muted';
              const pctLabel = hasFraction ? formatQuotaPercent(bucket.remainingFraction!) : '';
              const reset = formatQuotaResetDisplay(bucket, now);
              const resetNode =
                reset.kind === 'scheduled' ? (
                  <row key="reset" role="omp.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="clock" tone="muted" />
                    <text
                      key="txt"
                      wrap="none"
                      spans={[
                        { t: isZh ? '重置于 ' : 'Resets ', s: 'muted' },
                        { t: reset.countdown ?? '', s: 'mono' },
                        { t: ' · ', s: 'dim' },
                        { t: reset.localTime ?? '', s: 'mono muted' },
                      ]}
                    />
                  </row>
                ) : reset.kind === 'raw' ? (
                  <row key="reset" role="omp.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="clock" tone="muted" />
                    <text
                      key="txt"
                      wrap="none"
                      spans={[
                        { t: isZh ? '重置于 ' : 'Resets ', s: 'muted' },
                        { t: reset.localTime ?? '', s: 'mono' },
                      ]}
                    />
                  </row>
                ) : reset.kind === 'refreshing' ? (
                  <row key="reset" role="omp.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="clock" tone="info" />
                    <text
                      key="txt"
                      wrap="none"
                      spans={[{ t: reset.text, s: 'info mono' }]}
                    />
                  </row>
                ) : reset.kind === 'full' ? (
                  <row key="reset" role="omp.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="check" tone="success" />
                    <text key="txt" wrap="none" spans={[{ t: tr('overlay.usage.full'), s: 'success' }]} />
                  </row>
                ) : (
                  <row key="reset" role="omp.usage.reset" gap="xs" align="center">
                    <text key="txt" wrap="none" spans={[{ t: '—', s: 'muted mono' }]} />
                  </row>
                );

              return (
                <col
                  key={`bucket-${bIdx}-${sanitizeQuotaKey(bucket.id || bucket.name)}`}
                  role="omp.usage.window"
                  gap="xs"
                >
                  <row
                    key="head"
                    role="omp.usage.head"
                    justify="between"
                    align="center"
                    gap="sm"
                  >
                    <text
                      key="win"
                      wrap="none"
                      spans={[{ t: localizeQuotaWindowLabel(bucket, locale), s: 'strong' }]}
                    />
                    {resetNode}
                  </row>
                  {hasFraction ? (
                    <meter
                      key="bar"
                      role="omp.usage.pct"
                      value={bucket.remainingFraction!}
                      style="bar"
                      size="md"
                      tone={tone}
                      label={[{ t: pctLabel, s: `${tone} strong mono` }]}
                      title={
                        bucket.description ||
                        (isZh ? `剩余 ${pctLabel}` : `${pctLabel} remaining`)
                      }
                    />
                  ) : hasAmount ? (
                    <text
                      key="amount"
                      role="omp.usage.pct"
                      wrap="none"
                      spans={[
                        {
                          t: tr('overlay.usage.remainingAmount', {
                            amount: Number.isInteger(bucket.remainingAmount!)
                              ? String(bucket.remainingAmount!)
                              : bucket.remainingAmount!.toFixed(2),
                          }),
                          s: `${tone} strong mono`,
                        },
                      ]}
                    />
                  ) : (
                    <text
                      key="unavailable"
                      role="omp.usage.empty.body"
                      wrap="none"
                      spans={[{ t: tr('overlay.usage.unavailable'), s: 'muted' }]}
                    />
                  )}
                </col>
              );
            })}
          </col>
        </card>
      );
    });

    const refreshButton: JSX.Element | undefined = callbacks.onRefreshUsage ? (
      <button
        key="refresh"
        role="omp.btn"
        icon="repeat"
        busy={info.quotaLoading}
        keys={['ctrl+r']}
        disabled={
          info.quotaLoading ? (isZh ? '正在刷新配额…' : 'Refreshing quota…') : undefined
        }
        actions={{ click: 'usage.refresh' }}
        onClick={() => callbacks.onRefreshUsage?.()}
      >
        {tr('common.refresh')}
      </button>
    ) : undefined;

    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        lightDismiss={true}
        role="omp.overlay.usage"
        head={tr('overlay.usage.head')}
        icon="stats"
        meta={
          info.quotaLoading
            ? tr('overlay.usage.refreshing')
            : info.quota
              ? isZh
                ? `更新于 ${formatLocalClockHHMM(info.quota.fetchedAt)}`
                : `Updated ${formatLocalClockHHMM(info.quota.fetchedAt)}`
              : undefined
        }
        foot={renderCloseFooter(callbacks.onClose, refreshButton)}
      >
        <col key="usage-body" role="omp.usage.report" gap="md">
          <row key="stats-row" role="omp.usage.stats">
            <stats key="tiles" items={statItems} />
          </row>
          <section key="quota" role="omp.usage.section" head={tr('overlay.usage.section')}>
            {groupCards.length > 0 ? (
              <col key="quota-groups" role="omp.usage.windows" gap="sm">
                {groupCards}
                {info.quotaLoading ? (
                  <row key="quota-refreshing" gap="xs" align="center">
                    <spinner key="sp" tone="accent" />
                    <text
                      key="lbl"
                      spans={[
                        {
                          t: createTranslator(getInfoLocale(state))('overlay.usage.refreshingVia'),
                          s: 'muted',
                        },
                      ]}
                    />
                  </row>
                ) : info.quotaError ? (
                  <text
                    key="quota-warn"
                    wrap="word"
                    spans={buildSpansWithSafeHttpsLinks(
                      getInfoLocale(state) === 'zh-CN'
                        ? `刷新失败：${info.quotaError}`
                        : `Refresh failed: ${info.quotaError}`,
                      'warning',
                    )}
                  />
                ) : null}
              </col>
            ) : info.quotaLoading ? (
              <card key="quota-loading" role="omp.usage.empty.title">
                <row key="inner" gap="sm" align="center">
                  <spinner key="sp" tone="accent" />
                  <text
                    key="lbl"
                    spans={[
                      {
                        t:
                          getInfoLocale(state) === 'zh-CN'
                            ? '正在通过 agy usage 获取实时模型配额…'
                            : 'Fetching live model quota via agy usage…',
                        s: 'muted',
                      },
                    ]}
                  />
                </row>
              </card>
            ) : (
              <card key="quota-error" role="omp.usage.empty.body" tone="warning">
                <row key="inner" gap="sm" align="center">
                  <icon key="ico" name="warn" tone="warning" />
                  <text
                    key="lbl"
                    wrap="word"
                    spans={buildSpansWithSafeHttpsLinks(
                      info.quotaError
                        ? getInfoLocale(state) === 'zh-CN'
                          ? `无法通过 agy usage 获取配额：${info.quotaError}`
                          : `Unable to fetch quota via agy usage: ${info.quotaError}`
                        : getInfoLocale(state) === 'zh-CN'
                          ? '配额暂不可用，请按 Ctrl+R 重试。'
                          : 'Quota unavailable. Press Ctrl+R to retry.',
                      'warning',
                    )}
                  />
                </row>
              </card>
            )}
          </section>
          <rule key="sep" />
          <row key="details-foot" role="omp.usage.activity.foot">
            <kv key="details" layout="grid" items={detailItems} />
          </row>
        </col>
      </overlay>
    );
  }

  // Default: `/status`
  const locale = getInfoLocale(state);
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);
  const conn = localizeConnectionStatus(state.connectionStatus, locale);
  const agyVersion = state.agentVersion ?? state.agentInfo?.version ?? (isZh ? '未知' : 'unknown');
  const agyName = state.agentInfo?.name ?? 'agy acp';

  const statusItems: KvItem[] = [
    {
      k: [{ t: tr('overlay.status.connection'), s: 'muted' }],
      v: [{ t: conn.label, s: conn.style }],
    },
    {
      k: [{ t: isZh ? 'oma 版本' : 'oma Version', s: 'muted' }],
      v: [{ t: `v${version}`, s: 'mono' }],
    },
    {
      k: [{ t: isZh ? '后端' : 'Backend', s: 'muted' }],
      v: [{ t: `${agyName} ${agyVersion}`, s: 'mono' }],
    },
    {
      k: [{ t: isZh ? '账号套餐' : 'Account Tier', s: 'muted' }],
      v: state.tier?.name
        ? [{ t: state.tier.name, s: 'accent' }]
        : [{ t: isZh ? '未上报' : 'Not reported', s: 'muted' }],
    },
    {
      k: [{ t: tr('overlay.status.model'), s: 'muted' }],
      v: [
        {
          t: state.controls.currentModelName || state.controls.currentModelId || '—',
          s: 'mono',
        },
      ],
    },
    {
      k: [{ t: tr('overlay.status.thinking'), s: 'muted' }],
      v: state.controls.supportsThoughtLevel
        ? state.controls.currentThoughtLevelName || state.controls.currentThoughtLevel || '—'
        : [{ t: tr('common.notSupported'), s: 'muted' }],
    },
    {
      k: [{ t: isZh ? '权限模式' : 'Permission Mode', s: 'muted' }],
      v: state.controls.currentModeName || state.controls.currentModeId || 'default',
    },
    {
      k: [{ t: isZh ? '上下文占用' : 'Context Usage', s: 'muted' }],
      v: usageText
        ? [{ t: usageText, s: 'mono' }]
        : [{ t: isZh ? '等待用量指标' : 'Waiting for metrics', s: 'muted' }],
    },
    {
      k: [{ t: tr('overlay.status.sessionId'), s: 'muted' }],
      v: [{ t: state.sessionId || (isZh ? '（无）' : '(none)'), s: 'mono dim' }],
    },
    {
      k: [{ t: isZh ? '工作目录' : 'Working Dir', s: 'muted' }],
      v: [{ t: state.displayCwd, s: 'path' }],
    },
    {
      k: [{ t: isZh ? 'oma 配置' : 'oma Config', s: 'muted' }],
      v: [{ t: effectiveConfigPath, s: 'path dim' }],
    },
    {
      k: [{ t: isZh ? 'agy 设置' : 'agy Settings', s: 'muted' }],
      v: [{ t: effectiveAgyPath, s: 'path dim' }],
    },
  ];

  const settingsButton: JSX.Element | undefined = callbacks.onOpenSettings ? (
    <button
      key="open-settings"
      role="omp.btn"
      icon="settings"
      actions={{ click: 'open-settings' }}
      onClick={() => callbacks.onOpenSettings?.()}
    >
      {tr('settings.title')}
    </button>
  ) : undefined;

  const statusFooterExtra = (
    <row key="status-extras" gap="xs" align="center">
      {callbacks.onOpenSessionInfo ? (
        <button
          key="open-info"
          role="omp.btn"
          icon="info"
          onClick={() => callbacks.onOpenSessionInfo?.()}
        >
          {isZh ? '会话详情' : 'Info'}
        </button>
      ) : null}
      {settingsButton ?? null}
    </row>
  );

  return (
    <overlay
      key="info"
      anchor="center"
      size="lg"
      modal
      lightDismiss={true}
      role="omp.overlay.status"
      head={isZh ? tr('overlay.status.head') : 'Session status'}
      icon="activity"
      meta={state.tier?.name ?? `${agyName} ${agyVersion}`}
      foot={renderCloseFooter(callbacks.onClose, statusFooterExtra)}
    >
      <col key="status-body" gap="sm">
        <kv key="kv" layout="grid" items={statusItems} />
        {info.message ? (
          <text
            key="msg"
            wrap="word"
            spans={[{ t: info.message, s: 'muted' as SpanData['s'] }]}
          />
        ) : null}
      </col>
    </overlay>
  );
}
