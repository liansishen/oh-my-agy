import {
  node,
  type IconName,
  type JSX,
  type KvItem,
  type SpanData,
  type StatItem,
  type TableRow,
  type Tone,
} from '@stencil-hq/tern';
import {
  formatAutoCompactSummary,
  resolveEffectiveContextCeiling,
} from '../config/agy_settings';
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
  TranscriptTurn,
} from '../state/transcript';

export interface InfoOverlayCallbacks {
  readonly onClose: () => void;
  readonly onConfirmLogout?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onSelectJob?: (jobId: string) => void;
  readonly onStopJob?: () => void;
  readonly onDetachJob?: (jobId: string) => void;
  readonly onRefreshUsage?: () => void;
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
  readonly now?: number;
  readonly version: string;
  readonly configPath?: string;
  readonly agySettingsPath?: string;
  readonly callbacks: InfoOverlayCallbacks;
}

export const JOBS_LIST_PREFIX = 'layer.info.body.split.master.jobs.';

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

    if (allJobs.length === 0) {
      return (
        <overlay
          key="info"
          anchor="center"
          size="lg"
          modal
          role="omp.overlay.jobs"
          head="Background jobs"
        >
          <col key="body">
            <col key="empty" role="omp.jobs.empty" align="center">
              <icon key="icon" name="jobs" />
              <text key="title" role="omp.jobs.empty.title" text="No background jobs" />
              <text
                key="note"
                role="omp.jobs.empty.note"
                text="Commands and background tasks started in this session show up here while they run."
                wrap="word"
              />
            </col>
            <row key="actions" role="omp.actions" gap="sm" align="center">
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
      const stripped = raw.startsWith(JOBS_LIST_PREFIX)
        ? raw.slice(JOBS_LIST_PREFIX.length)
        : raw;
      return keyToJobId.get(stripped) ?? (allJobs.some(j => j.id === raw) ? raw : undefined);
    };

    const selectedEntry =
      keyedJobs.find(e => e.job.id === info.selectedJobId) ?? keyedJobs[0]!;
    const selected = selectedEntry.job;
    const selectedKey = selectedEntry.key;
    const selectedListNodeId = `${JOBS_LIST_PREFIX}${selectedKey}`;

    const settled = selected.status !== 'running' || selected.endedAt !== undefined;
    const selectedAgeMs = Math.max(0, now - selected.startedAt);
    const selectedTookMs =
      selected.tookMs ??
      (selected.endedAt !== undefined
        ? Math.max(0, selected.endedAt - selected.startedAt)
        : selectedAgeMs);

    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);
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

    return (
      <overlay
        key="info"
        anchor="center"
        size="lg"
        modal
        role="omp.overlay.jobs"
        head={tr('overlay.jobs.head')}
      >
        <col key="body">
          <row key="split" role="omp.jobs.split">
            <col key="master" role="omp.jobs.master">
              <list
                key="jobs"
                selected={selectedListNodeId}
                max={{ lines: 12 }}
                actions={{ click: 'select', dblclick: 'activate' }}
                onSelect={ev => handleJobPick(ev.item)}
                onActivate={ev => handleJobPick(ev.item)}
                onAction={{
                  select: ev =>
                    handleJobPick(
                      typeof ev.item === 'string'
                        ? ev.item
                        : typeof ev.value === 'string'
                          ? ev.value
                          : undefined
                    ),
                  activate: ev =>
                    handleJobPick(
                      typeof ev.item === 'string'
                        ? ev.item
                        : typeof ev.value === 'string'
                          ? ev.value
                          : undefined
                    ),
                }}
              >
                {keyedJobs.map(({ job, key }) => {
                  const isItemSettled = job.status !== 'running' || job.endedAt !== undefined;
                  const itemMs = isItemSettled
                    ? (job.tookMs ??
                      (job.endedAt !== undefined
                        ? Math.max(0, job.endedAt - job.startedAt)
                        : 0))
                    : Math.max(0, now - job.startedAt);
                  const oneLineLabel = job.label.replace(/\s+/g, ' ').trim();
                  const statusText = localizeJobStatusLabel(job.status, job.isDaemon, locale);
                  return (
                    <item
                      key={key}
                      label={
                        job.type === 'bash'
                          ? [{ t: oneLineLabel, s: 'mono' }]
                          : oneLineLabel
                      }
                      value={[{ t: formatJobDuration(itemMs), s: 'mono' }]}
                      icon={resolveJobIcon(job)}
                      tone={JOB_STATUS_TONE[job.status]}
                      title={`${statusText} · ${job.type} · ${oneLineLabel}`}
                      aria={`${oneLineLabel}, ${statusText}`}
                    />
                  );
                })}
              </list>
            </col>

            <col key={`detail-${selectedKey}`} role="omp.jobs.detail">
              <row key="status" role="omp.jobs.status" gap="sm" align="center">
                <text
                  key="state"
                  role="omp.jobs.state"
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
                    role="omp.jobs.age"
                    age={selectedAgeMs}
                    format="short"
                    title="Running for"
                  />
                ) : (
                  <elapsed
                    key="age-stopped"
                    role="omp.jobs.age"
                    stopped={selectedTookMs}
                    format="short"
                    title="Ran for"
                  />
                )}
                <text
                  key="id"
                  role="omp.jobs.id"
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
          </row>

          <row key="actions" role="omp.actions" gap="sm" align="center">
            <text key="summary" role="omp.jobs.summary" text={summaryText} wrap="none" />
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

  if (info.kind === 'context') {
    const locale = getInfoLocale(state);
    const isZh = locale === 'zh-CN';
    const tr = createTranslator(locale);
    const breakdown = info.contextBreakdown;
    const acpAutoCompactSupported = supportsAcpAutoCompactOverride(
      state.agentVersion ?? state.agentInfo?.version,
    );
    const hasUsage = Boolean(state.usage && state.usage.size > 0);
    const effectiveContext =
      hasUsage && state.usage && acpAutoCompactSupported
        ? resolveEffectiveContextCeiling(state.usage.size, state.autoCompactOverrideRaw)
        : null;
    const displayCeiling = effectiveContext?.ceiling ?? (state.usage?.size ?? 0);
    const contextPercent =
      hasUsage && state.usage && displayCeiling > 0
        ? Math.min(100, (state.usage.used / displayCeiling) * 100)
        : 0;
    const meterValue =
      hasUsage && state.usage && displayCeiling > 0
        ? Math.min(1, Math.max(0, state.usage.used / displayCeiling))
        : undefined;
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
        role="omp.overlay.context"
        head={tr('overlay.context.head')}
        icon="context"
        meta={usageText ?? tr('overlay.context.waiting')}
        foot={renderCloseFooter(callbacks.onClose)}
      >
        <col key="context-body" gap="md">
          <meter
            key="meter"
            value={meterValue}
            style="bar"
            size="md"
            thresholds={{ warn: 0.7, bad: 0.9 }}
            label={
              hasUsage && state.usage
                ? `${formatCompactTokens(state.usage.used)} (${Math.round(contextPercent)}%)`
                : tr('overlay.context.noUsage')
            }
            total={
              hasUsage && displayCeiling > 0
                ? formatCompactTokens(displayCeiling)
                : undefined
            }
            title={usageText ?? undefined}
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
    const effectiveUsageCeiling =
      state.usage && state.usage.size > 0
        ? acpAutoCompactSupported
          ? resolveEffectiveContextCeiling(state.usage.size, state.autoCompactOverrideRaw).ceiling
          : state.usage.size
        : 0;
    const usagePercent =
      state.usage && effectiveUsageCeiling > 0
        ? Math.min(100, (state.usage.used / effectiveUsageCeiling) * 100)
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
        sub: state.usage && effectiveUsageCeiling > 0
          ? isZh
            ? `共 ${formatCompactTokens(effectiveUsageCeiling)} (${usagePercent.toFixed(1)}%)`
            : `of ${formatCompactTokens(effectiveUsageCeiling)} (${usagePercent.toFixed(1)}%)`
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
          role="oma.usage.group"
          head={group.name}
          icon={groupIcon}
          end={groupBadge}
        >
          <col key="body" role="oma.usage.group.body" gap="sm">
            {isInformationalOnly && group.description ? (
              <text
                key="info-desc"
                role="oma.usage.info"
                wrap="word"
                spans={[{ t: group.description, s: 'muted' }]}
              />
            ) : modelsText ? (
              <text
                key="models"
                role="oma.usage.models"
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
                  <row key="reset" role="oma.usage.reset" gap="xs" align="center">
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
                  <row key="reset" role="oma.usage.reset" gap="xs" align="center">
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
                  <row key="reset" role="oma.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="clock" tone="info" />
                    <text
                      key="txt"
                      wrap="none"
                      spans={[{ t: reset.text, s: 'info mono' }]}
                    />
                  </row>
                ) : reset.kind === 'full' ? (
                  <row key="reset" role="oma.usage.reset" gap="xs" align="center">
                    <icon key="ico" name="check" tone="success" />
                    <text key="txt" wrap="none" spans={[{ t: tr('overlay.usage.full'), s: 'success' }]} />
                  </row>
                ) : (
                  <row key="reset" role="oma.usage.reset" gap="xs" align="center">
                    <text key="txt" wrap="none" spans={[{ t: '—', s: 'muted mono' }]} />
                  </row>
                );

              return (
                <col
                  key={`bucket-${bIdx}-${sanitizeQuotaKey(bucket.id || bucket.name)}`}
                  role="oma.usage.bucket"
                  gap="xs"
                >
                  <row
                    key="head"
                    role="oma.usage.bucket.head"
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
                      role="oma.usage.meter"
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
                      role="oma.usage.amount"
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
                      role="oma.usage.unavailable"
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
        <col key="usage-body" role="oma.usage.body" gap="md">
          <stats key="tiles" items={statItems} />
          <section key="quota" role="oma.usage.section" head={tr('overlay.usage.section')}>
            {groupCards.length > 0 ? (
              <col key="quota-groups" role="oma.usage.groups" gap="sm">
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
              <card key="quota-loading" role="oma.usage.state">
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
              <card key="quota-error" role="oma.usage.state" tone="warning">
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
          <kv key="details" role="oma.usage.details" layout="grid" items={detailItems} />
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

  return (
    <overlay
      key="info"
      anchor="center"
      size="lg"
      modal
      role="omp.overlay.status"
      head={isZh ? tr('overlay.status.head') : 'Session status'}
      icon="activity"
      meta={state.tier?.name ?? `${agyName} ${agyVersion}`}
      foot={renderCloseFooter(callbacks.onClose, settingsButton)}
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
