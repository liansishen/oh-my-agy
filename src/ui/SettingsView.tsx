import type {
  IconName,
  JSX,
  PrefsOption,
  PrefsProps,
  PrefsRow,
} from '@stencil-hq/tern';
import type { SettingsPageId } from '../commands/handlers';
import {
  DEFAULT_FULL_THOUGHT_LEVELS,
  isOrchestratorModelId,
  resolveOrchestratorRoleThoughtLevels,
  resolveThoughtLevelsForModel,
} from '../acp/model';
import {
  AGY_ARTIFACT_REVIEW_POLICY_VALUES,
  AGY_TOOL_PERMISSION_VALUES,
  DEFAULT_AGY_SAFE_SETTINGS,
  normalizeUsageIndicators,
  parseOrchestratorModelSpec,
} from '../config/agy_settings';
import {
  DEFAULT_CONFIG,
  isSemverAtLeast,
  resolveEffectiveTodoProvider,
  supportsNativeUpdateSteps,
  type OmaConfig,
} from '../config/config';
import { createTranslator, type SupportedLocale } from '../i18n';
import type { AppState, SettingsPanelState } from '../state/store';

export interface SettingsCallbacks {
  readonly onPageChange: (page: SettingsPageId) => void;
  readonly onChange: (rowId: string, value: unknown) => void;
  readonly onSelect: (itemId: string) => void;
  readonly onActivate: (rowId: string) => void;
  readonly onAction: (act: string, value?: unknown) => void;
  readonly onClose: () => void;
}

export interface SettingsViewProps {
  readonly state: AppState;
  readonly settings: SettingsPanelState;
  readonly config: OmaConfig;
  readonly configPath?: string;
  readonly agySettingsPath?: string;
  readonly callbacks: SettingsCallbacks;
}

export interface SettingsPageDef {
  readonly id: SettingsPageId;
  readonly label: string;
  readonly icon: IconName;
  readonly lead: string;
}

export const SETTINGS_PAGES: readonly SettingsPageDef[] = [
  {
    id: 'session',
    label: 'Session',
    icon: 'model',
    lead: 'Live ACP session controls — changes apply immediately.',
  },
  {
    id: 'interface',
    label: 'Interface',
    icon: 'appearance',
    lead: 'Transcript display, folding behavior, and terminal integration.',
  },
  {
    id: 'defaults',
    label: 'Defaults',
    icon: 'sliders',
    lead: 'Persisted startup defaults written atomically to oma config.toml.',
  },
  {
    id: 'permissions',
    label: 'Permissions',
    icon: 'shield',
    lead: 'Local oma auto-allow tools and safe agy backend safety settings.',
  },
  {
    id: 'ecosystem',
    label: 'Ecosystem',
    icon: 'plugins',
    lead: 'Extensions, account authentication, and configuration files.',
  },
];

export interface SettingsSectionData {
  readonly id: string;
  readonly title: string;
  readonly page?: string;
  readonly rows: readonly PrefsRow[];
}

export interface ComputedSettingsData {
  readonly pages: NonNullable<PrefsProps['pages']>;
  readonly page: SettingsPageId;
  readonly lead: string;
  readonly sections: readonly SettingsSectionData[];
  readonly visibleRowIds: readonly string[];
  readonly rowById: ReadonlyMap<string, PrefsRow>;
}

function getCommonAutoAllowTools(locale: SupportedLocale): readonly PrefsOption[] {
  if (locale === 'zh-CN') {
    return [
      { value: 'read_file', label: 'read_file', detail: '读取工作区文件' },
      { value: 'list_dir', label: 'list_dir', detail: '列出目录内容' },
      { value: 'find_by_name', label: 'find_by_name', detail: '按文件名搜索' },
      { value: 'grep_search', label: 'grep_search', detail: '搜索文件内容' },
      { value: 'view_file', label: 'view_file', detail: '查看文件行内容' },
      { value: 'view_file_outline', label: 'view_file_outline', detail: '查看文件符号大纲' },
      { value: 'search_web', label: 'search_web', detail: '只读联网搜索' },
    ];
  }
  return [
    { value: 'read_file', label: 'read_file', detail: 'Read workspace files' },
    { value: 'list_dir', label: 'list_dir', detail: 'List directory entries' },
    { value: 'find_by_name', label: 'find_by_name', detail: 'Find files by name' },
    { value: 'grep_search', label: 'grep_search', detail: 'Search file contents' },
    { value: 'view_file', label: 'view_file', detail: 'View file lines' },
    { value: 'view_file_outline', label: 'view_file_outline', detail: 'Inspect file symbols' },
    { value: 'search_web', label: 'search_web', detail: 'Run read-only web search' },
  ];
}

function getLocalizedSettingsPages(locale: SupportedLocale): readonly SettingsPageDef[] {
  const tr = createTranslator(locale);
  return [
    {
      id: 'session',
      label: tr('settings.page.session.label'),
      icon: 'model',
      lead: tr('settings.page.session.lead'),
    },
    {
      id: 'interface',
      label: tr('settings.page.interface.label'),
      icon: 'appearance',
      lead: tr('settings.page.interface.lead'),
    },
    {
      id: 'defaults',
      label: tr('settings.page.defaults.label'),
      icon: 'sliders',
      lead: tr('settings.page.defaults.lead'),
    },
    {
      id: 'permissions',
      label: tr('settings.page.permissions.label'),
      icon: 'shield',
      lead: tr('settings.page.permissions.lead'),
    },
    {
      id: 'ecosystem',
      label: tr('settings.page.ecosystem.label'),
      icon: 'plugins',
      lead: tr('settings.page.ecosystem.lead'),
    },
  ];
}

function getModeFallbackOptions(locale: SupportedLocale): readonly PrefsOption[] {
  if (locale === 'zh-CN') {
    return [
      { value: 'default', label: '询问确认 (Request review)' },
      { value: 'accept-edits', label: '自动应用编辑 (Accept edits)' },
      { value: 'auto', label: '全自动 (Auto)' },
      { value: 'plan', label: '规划模式 (Plan)' },
    ];
  }
  return MODE_FALLBACK_OPTIONS;
}

const MODE_FALLBACK_OPTIONS: readonly PrefsOption[] = [
  { value: 'default', label: 'Request review' },
  { value: 'accept-edits', label: 'Accept edits' },
  { value: 'auto', label: 'Auto' },
  { value: 'plan', label: 'Plan' },
];

function getToolPermissionLabels(locale: SupportedLocale): Readonly<Record<string, string>> {
  if (locale === 'zh-CN') {
    return {
      'request-review': '询问确认',
      'proceed-in-sandbox': '沙箱内自动放行',
      strict: '严格确认',
      'always-proceed': '始终放行',
    };
  }
  return {
    'request-review': 'Request review',
    'proceed-in-sandbox': 'Proceed in sandbox',
    strict: 'Strict',
    'always-proceed': 'Always proceed',
  };
}

function getArtifactReviewLabels(locale: SupportedLocale): Readonly<Record<string, string>> {
  if (locale === 'zh-CN') {
    return {
      'asks-for-review': '请求审阅',
      'always-proceed': '始终放行',
    };
  }
  return {
    'asks-for-review': 'Ask for review',
    'always-proceed': 'Always proceed',
  };
}

function buildPageSections(
  pageId: SettingsPageId,
  state: AppState,
  settings: SettingsPanelState,
  config: OmaConfig,
  configPath?: string,
  agySettingsPath?: string
): readonly SettingsSectionData[] {
  const { controls } = state;
  const agy = settings.agySettings;
  const locale = state.locale;
  const isZh = locale === 'zh-CN';
  const tr = createTranslator(locale);

  if (pageId === 'session') {
    const modelOptions: PrefsOption[] = controls.availableModels.map(m => ({
      value: m.value,
      label: m.name,
      ...(m.value !== m.name ? { detail: m.value } : {}),
    }));
    const isOrchestratorActive = isOrchestratorModelId(controls.currentModelId);
    const parsedPlanner = isOrchestratorActive
      ? parseOrchestratorModelSpec(state.orchestratorSettings.planner ?? agy.orchestrator?.planner)
      : null;
    const effectiveThoughtChoices = isOrchestratorActive
      ? resolveOrchestratorRoleThoughtLevels(
          'planner',
          controls,
          state.modelThoughtLevels,
          parsedPlanner?.modelName
        )
      : controls.availableThoughtLevels;
    const effectiveCurrentThought = isOrchestratorActive
      ? (parsedPlanner?.thoughtLevel ?? 'high')
      : controls.currentThoughtLevel;
    const effectiveSupportsThought = isOrchestratorActive
      ? effectiveThoughtChoices.length > 0
      : controls.supportsThoughtLevel;
    const thoughtOptions: PrefsOption[] = effectiveThoughtChoices.map(t => ({
      value: t.value,
      label: t.name,
      ...(t.description ? { detail: t.description } : {}),
    }));
    const modeOptions: PrefsOption[] =
      controls.availableModes.length > 0
        ? controls.availableModes.map(m => ({
            value: m.value,
            label: m.name,
            ...(m.description ? { detail: m.description } : {}),
          }))
        : [...getModeFallbackOptions(locale)];

    const rows: PrefsRow[] = [
      {
        id: 'session.model',
        label: tr('settings.row.session.model.label'),
        hint: tr('settings.row.session.model.hint'),
        disabled: modelOptions.length === 0 ? (isZh ? '等待会话模型列表' : 'Waiting for session models') : undefined,
        control: {
          k: 'choice',
          value: controls.currentModelId ?? '',
          options: modelOptions,
          style: 'menu',
          mono: true,
        },
      },
      {
        id: 'session.thought',
        label: tr('settings.row.session.thought.label'),
        hint: isOrchestratorActive
          ? (isZh ? '编排器 Planner 思考深度（写入 agy settings.json）' : 'Reasoning depth for Orchestrator Planner (saved to agy settings.json)')
          : (isZh ? '支持 thought_level 的模型思考深度' : 'Reasoning depth for models that support thought_level'),
        disabled:
          !effectiveSupportsThought || thoughtOptions.length === 0
            ? (isZh ? '当前模型不支持' : 'Not supported by current model')
            : undefined,
        control: {
          k: 'choice',
          value: effectiveCurrentThought ?? thoughtOptions[0]?.value ?? '',
          options: thoughtOptions,
          style: 'segmented',
        },
      },
      {
        id: 'session.mode',
        label: tr('settings.row.session.mode.label'),
        hint: isZh ? '当前会话权限预设（Shift+Tab 循环切换）' : 'Session permission preset (Shift+Tab to cycle)',
        control: {
          k: 'choice',
          value: controls.currentModeId ?? 'default',
          options: modeOptions,
          style: 'segmented',
        },
      },
      {
        id: 'session.save_defaults',
        label: isZh ? '将当前设置保存为默认值' : 'Save Current as Defaults',
        hint: isZh ? '将当前模型、思考深度与权限模式保存至 oma config.toml' : 'Persist active model, thinking level, and mode to oma config.toml',
        control: {
          k: 'action',
          act: 'save-defaults',
          label: isZh ? '保存到 config.toml' : 'Save to config.toml',
        },
      },
    ];

    const plannerSpec = state.orchestratorSettings.planner ?? agy.orchestrator?.planner;
    const executorSpec = state.orchestratorSettings.executor ?? agy.orchestrator?.executor;

    const orchestratorRows: PrefsRow[] = [
      {
        id: 'session.orchestrator.planner',
        label: isZh ? '编排器 Planner' : 'Orchestrator Planner',
        hint: isZh ? 'Orchestrator 会话的规划模型与深度（写入 agy settings.json）' : 'Planner model & effort for Orchestrator sessions (saved to agy settings.json)',
        changed: Boolean(plannerSpec),
        defaultLabel: isZh ? '默认' : 'Default',
        disabled: modelOptions.length === 0 ? (isZh ? '等待会话模型列表' : 'Waiting for session models') : undefined,
        control: {
          k: 'action',
          act: 'pick-planner',
          label: plannerSpec || (isZh ? '选择 Planner…' : 'Choose planner…'),
        },
      },
      {
        id: 'session.orchestrator.executor',
        label: isZh ? '编排器 Executor' : 'Orchestrator Executor',
        hint: isZh ? 'Orchestrator 会话的执行模型与深度（写入 agy settings.json）' : 'Executor model & effort for Orchestrator sessions (saved to agy settings.json)',
        changed: Boolean(executorSpec),
        defaultLabel: isZh ? '默认' : 'Default',
        disabled: modelOptions.length === 0 ? (isZh ? '等待会话模型列表' : 'Waiting for session models') : undefined,
        control: {
          k: 'action',
          act: 'pick-executor',
          label: executorSpec || (isZh ? '选择 Executor…' : 'Choose executor…'),
        },
      },
    ];

    return [
      { id: 'session-current', title: isZh ? '当前会话' : 'Current Session', rows },
      { id: 'session-orchestrator', title: tr('settings.sec.orchestrator'), rows: orchestratorRows },
    ];
  }

  if (pageId === 'interface') {
    const agentVersion = state.agentVersion ?? state.agentInfo?.version;
    const nativeTodoSupported = supportsNativeUpdateSteps(agentVersion);
    const effectiveTodoProvider = resolveEffectiveTodoProvider(
      config.ui.todo_provider,
      agentVersion,
    );
    const todoProviderOptions: PrefsOption[] = nativeTodoSupported
      ? [
          { value: 'off', label: tr('common.off') },
          { value: 'mcp', label: 'MCP' },
          { value: 'native', label: isZh ? '原生 (Native)' : 'Native' },
        ]
      : [
          { value: 'off', label: tr('common.off') },
          { value: 'mcp', label: 'MCP' },
        ];

    const transcriptRows: PrefsRow[] = [
      {
        id: 'ui.auto_collapse_thought',
        label: tr('settings.row.ui.autoCollapse.label'),
        hint: isZh ? '回复完成后自动收起已完成的思考块' : 'Collapse completed thinking sections automatically',
        changed: config.ui.auto_collapse_thought !== DEFAULT_CONFIG.ui.auto_collapse_thought,
        defaultLabel: tr('common.on'),
        control: {
          k: 'switch',
          on: config.ui.auto_collapse_thought,
        },
      },
      {
        id: 'ui.collapse_compacted',
        label: isZh ? '折叠已压缩历史' : 'Hide Compacted History',
        hint: isZh ? '隐藏最近一次压缩检查点之前的历史轮次，保持长会话流畅' : 'Hide earlier turns before the latest compaction boundary to keep long sessions fast',
        changed: config.ui.collapse_compacted !== DEFAULT_CONFIG.ui.collapse_compacted,
        defaultLabel: tr('common.on'),
        control: {
          k: 'switch',
          on: config.ui.collapse_compacted,
        },
      },
      {
        id: 'ui.tool_display',
        label: isZh ? '工具调用显示模式' : 'Tool Call Display',
        hint: isZh ? '显示完整预览（全部）、单行折叠（精简）或隐藏常规工具（Alt+O / Ctrl+Shift+O）' : 'Show full previews (All), single-line inline rows (Compact), or hide completed runs (Alt+O / Ctrl+Shift+O)',
        changed: config.ui.tool_display !== DEFAULT_CONFIG.ui.tool_display,
        defaultLabel: tr('common.all'),
        control: {
          k: 'choice',
          value: state.toolDisplayMode,
          options: [
            { value: 'all', label: tr('common.all') },
            { value: 'compact', label: isZh ? '精简' : 'Compact' },
            { value: 'hidden', label: isZh ? '隐藏' : 'Hidden' },
          ],
          style: 'segmented',
        },
      },
      {
        id: 'ui.tool_preview_lines',
        label: isZh ? '工具输出预览行数' : 'Tool Output Preview Lines',
        hint: isZh ? '折叠状态下每个工具输出最多预览的行数（1–200）' : 'Maximum preview lines shown before expanding tool outputs (1–200)',
        changed: config.ui.tool_preview_lines !== DEFAULT_CONFIG.ui.tool_preview_lines,
        defaultLabel: isZh ? `${DEFAULT_CONFIG.ui.tool_preview_lines} 行` : `${DEFAULT_CONFIG.ui.tool_preview_lines} lines`,
        control: {
          k: 'number',
          value: config.ui.tool_preview_lines,
          min: 1,
          max: 200,
          step: 1,
          unit: isZh ? '行' : 'lines',
        },
      },
      {
        id: 'ui.todo_provider',
        label: isZh ? '待办清单模式' : 'Todo Tracking',
        hint: nativeTodoSupported
          ? (isZh ? '关闭隐藏待办条；MCP 使用 oma_todo（/todo + 多阶段）；Native 使用 agy update_steps（/new 或重连生效）' : 'Off hides todo HUD, MCP uses oma_todo (/todo + multi-phase), Native uses agy update_steps (applies on /new or reconnect)')
          : (isZh ? '关闭隐藏待办条；MCP 使用 oma_todo（/todo + 多阶段）；Native update_steps 需要 agy >= 1.5.16' : 'Off hides todo HUD, MCP uses oma_todo (/todo + multi-phase); Native update_steps requires agy >= 1.5.16'),
        warning:
          !nativeTodoSupported && config.ui.todo_provider === 'native'
            ? (isZh
                ? `已配置 "native" 但需要 agy >= 1.5.16${agentVersion ? `（当前检测到 ${agentVersion}）` : ''}；当前已回退关闭`
                : `Configured "native" requires agy >= 1.5.16${agentVersion ? ` (detected ${agentVersion})` : ''}; currently Off`)
            : undefined,
        changed: config.ui.todo_provider !== DEFAULT_CONFIG.ui.todo_provider,
        defaultLabel: 'MCP',
        control: {
          k: 'choice',
          value: effectiveTodoProvider,
          options: todoProviderOptions,
          style: 'segmented',
        },
      },
      {
        id: 'ui.queued_messages',
        label: tr('settings.row.ui.queuedMessages.label'),
        hint: tr('settings.row.ui.queuedMessages.hint'),
        changed: config.ui.queued_messages !== DEFAULT_CONFIG.ui.queued_messages,
        defaultLabel: isZh ? '排队' : 'Queue',
        control: {
          k: 'choice',
          value: state.queuedMessagesBehavior,
          options: [
            { value: 'queue', label: isZh ? '排队 (Queue)' : 'Queue' },
            { value: 'steer', label: isZh ? '引导 (Steer)' : 'Steer' },
          ],
          style: 'segmented',
        },
      },
      {
        id: 'ui.show_thinking',
        label: tr('settings.row.ui.showThinking.label'),
        hint: tr('settings.row.ui.showThinking.hint'),
        changed: !state.showThinking,
        defaultLabel: tr('common.on'),
        control: {
          k: 'switch',
          on: state.showThinking,
        },
      },
      {
        id: 'ui.expand_all_tools',
        label: tr('settings.row.ui.expandAllTools.label'),
        hint: tr('settings.row.ui.expandAllTools.hint'),
        changed: state.expandAllTools,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: state.expandAllTools,
        },
      },
    ];

    const terminalRows: PrefsRow[] = [
      {
        id: 'ui.osc_7501',
        label: tr('settings.row.ui.osc7501.label'),
        hint: tr('settings.row.ui.osc7501.hint'),
        changed: config.ui.osc_7501 !== DEFAULT_CONFIG.ui.osc_7501,
        defaultLabel: tr('common.on'),
        control: {
          k: 'switch',
          on: config.ui.osc_7501,
        },
      },
      {
        id: 'ui.reopen_anchor',
        label: tr('settings.row.ui.reopenAnchor.label'),
        hint: tr('settings.row.ui.reopenAnchor.hint'),
        changed: config.ui.reopen_anchor !== DEFAULT_CONFIG.ui.reopen_anchor,
        defaultLabel: tr('common.on'),
        control: {
          k: 'switch',
          on: config.ui.reopen_anchor,
        },
      },
      {
        id: 'ui.locale',
        label: tr('settings.row.ui.locale.label'),
        hint: tr('settings.row.ui.locale.hint'),
        changed: config.ui.locale !== DEFAULT_CONFIG.ui.locale,
        defaultLabel: tr('common.auto'),
        control: {
          k: 'choice',
          value: state.localePreference,
          options: [
            { value: 'auto', label: tr('locale.auto') },
            { value: 'en', label: tr('locale.en') },
            { value: 'zh-CN', label: tr('locale.zh-CN') },
          ],
          style: 'segmented',
        },
      },
    ];

    const activeIndicators = normalizeUsageIndicators(
      agy.usageIndicators ?? state.usageIndicators
    );
    const hasCtxIndicator = activeIndicators.includes('context');
    const hasQuotaIndicator = activeIndicators.includes('quota');
    const hasResetIndicator = activeIndicators.includes('reset');

    const usageIndicatorRows: PrefsRow[] = [
      {
        id: 'agy.usageIndicator.context',
        label: tr('settings.row.usageInd.context.label'),
        hint: tr('settings.row.usageInd.context.hint'),
        changed: hasCtxIndicator,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: hasCtxIndicator,
        },
      },
      {
        id: 'agy.usageIndicator.quota',
        label: tr('settings.row.usageInd.quota.label'),
        hint: tr('settings.row.usageInd.quota.hint'),
        changed: hasQuotaIndicator,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: hasQuotaIndicator,
        },
      },
      {
        id: 'agy.usageIndicator.reset',
        label: tr('settings.row.usageInd.reset.label'),
        hint: tr('settings.row.usageInd.reset.hint'),
        changed: hasResetIndicator,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: hasResetIndicator,
        },
      },
    ];

    return [
      { id: 'ui-transcript', title: tr('settings.sec.transcriptLayout'), rows: transcriptRows },
      { id: 'ui-terminal', title: tr('settings.sec.terminalIntegration'), rows: terminalRows },
      { id: 'ui-usage-indicators', title: tr('settings.sec.usageIndicators'), rows: usageIndicatorRows },
    ];
  }

  if (pageId === 'defaults') {
    const inheritLabel = isZh ? '继承 agy 默认值' : 'Inherit agy default';
    const modelOptions: PrefsOption[] = [
      { value: '', label: inheritLabel },
      ...controls.availableModels.map(m => ({
        value: m.value,
        label: m.name,
        ...(m.value !== m.name ? { detail: m.value } : {}),
      })),
    ];
    if (
      config.default_model &&
      !modelOptions.some(opt => opt.value === config.default_model)
    ) {
      modelOptions.push({ value: config.default_model, label: config.default_model });
    }

    const configuredModelThoughtChoices = config.default_model.trim()
      ? resolveThoughtLevelsForModel(config.default_model, controls, state.modelThoughtLevels)
      : [];
    const fallbackThoughtChoices = (() => {
      const merged = new Map<string, PrefsOption>();
      for (const c of DEFAULT_FULL_THOUGHT_LEVELS) {
        merged.set(c.value.toLowerCase(), { value: c.value, label: c.name });
      }
      for (const c of controls.availableThoughtLevels) {
        merged.set(c.value.toLowerCase(), { value: c.value, label: c.name });
      }
      return [...merged.values()];
    })();
    const thoughtOptions: PrefsOption[] = [
      { value: '', label: inheritLabel },
      ...(configuredModelThoughtChoices.length > 0
        ? configuredModelThoughtChoices.map(t => ({ value: t.value, label: t.name }))
        : fallbackThoughtChoices),
    ];
    if (
      config.default_thought &&
      !thoughtOptions.some(opt => opt.value === config.default_thought)
    ) {
      thoughtOptions.push({ value: config.default_thought, label: config.default_thought });
    }

    const modeOptions: PrefsOption[] = [
      { value: '', label: inheritLabel },
      ...getModeFallbackOptions(locale),
    ];

    const startupRows: PrefsRow[] = [
      {
        id: 'defaults.model',
        label: tr('settings.row.defaults.model.label'),
        hint: isZh ? '新建 oma 会话时自动应用' : 'Applied automatically when starting a new oma session',
        changed: config.default_model !== DEFAULT_CONFIG.default_model,
        defaultLabel: inheritLabel,
        control: {
          k: 'choice',
          value: config.default_model,
          options: modelOptions,
          style: 'menu',
          mono: true,
        },
      },
      {
        id: 'defaults.thought',
        label: tr('settings.row.defaults.thought.label'),
        hint: isZh ? '启动时请求的初始思考深度' : 'Initial thought_level requested on startup',
        changed: config.default_thought !== DEFAULT_CONFIG.default_thought,
        defaultLabel: inheritLabel,
        control: {
          k: 'choice',
          value: config.default_thought,
          options: thoughtOptions,
          style: 'auto',
        },
      },
      {
        id: 'defaults.mode',
        label: tr('settings.row.defaults.mode.label'),
        hint: isZh ? '启动时请求的初始权限模式' : 'Initial permission mode requested on startup',
        changed: config.default_mode !== DEFAULT_CONFIG.default_mode,
        defaultLabel: inheritLabel,
        control: {
          k: 'choice',
          value: config.default_mode,
          options: modeOptions,
          style: 'auto',
        },
      },
    ];

    const binaryRows: PrefsRow[] = [
      {
        id: 'defaults.agy_bin',
        label: isZh ? '自定义 agy 可执行路径' : 'Custom agy Binary Path',
        hint: isZh ? '留空则从系统 PATH 自动解析 `agy`' : 'Leave empty to resolve `agy` from PATH',
        warning: config.agy_bin ? (isZh ? '将在下次启动或重连时生效' : 'Applies on next launch or reconnect') : undefined,
        changed: config.agy_bin !== DEFAULT_CONFIG.agy_bin,
        defaultLabel: isZh ? 'PATH 查找' : 'PATH lookup',
        control: {
          k: 'text',
          value: config.agy_bin,
          placeholder: isZh ? 'agy（从 PATH 查找）' : 'agy (from PATH)',
          mono: true,
        },
      },
    ];

    return [
      { id: 'defaults-startup', title: tr('settings.sec.startupDefaults'), rows: startupRows },
      { id: 'defaults-binary', title: isZh ? '可执行程序与进程' : 'Binary & Process', rows: binaryRows },
    ];
  }

  if (pageId === 'permissions') {
    const toolOptionMap = new Map<string, PrefsOption>();
    for (const opt of getCommonAutoAllowTools(locale)) {
      toolOptionMap.set(opt.value, opt);
    }
    for (const toolName of config.approval.auto_allow_tools) {
      if (!toolOptionMap.has(toolName)) {
        toolOptionMap.set(toolName, { value: toolName, label: toolName });
      }
    }

    const omaRows: PrefsRow[] = [
      {
        id: 'approval.auto_allow_tools',
        label: isZh ? '自动放行工具列表' : 'Auto-allow Tools',
        hint: isZh
          ? '在 oma 中无需弹窗询问直接放行的工具'
          : 'Tools approved automatically without prompting in oma',
        changed: config.approval.auto_allow_tools.length > 0,
        defaultLabel: isZh ? '无' : 'None',
        control: {
          k: 'multi',
          values: config.approval.auto_allow_tools,
          options: [...toolOptionMap.values()],
        },
      },
    ];

    const toolPermissionLabels = getToolPermissionLabels(locale);
    const artifactReviewLabels = getArtifactReviewLabels(locale);

    const effectiveToolPerm =
      agy.toolPermission ?? DEFAULT_AGY_SAFE_SETTINGS.toolPermission;
    const effectiveSandbox =
      agy.enableTerminalSandbox ?? DEFAULT_AGY_SAFE_SETTINGS.enableTerminalSandbox;
    const effectiveNonWs =
      agy.allowNonWorkspaceAccess ?? DEFAULT_AGY_SAFE_SETTINGS.allowNonWorkspaceAccess;
    const effectiveArtifact =
      agy.artifactReviewPolicy ?? DEFAULT_AGY_SAFE_SETTINGS.artifactReviewPolicy;
    const effectiveG1 =
      agy.useG1Credits ?? DEFAULT_AGY_SAFE_SETTINGS.useG1Credits;

    const agyRows: PrefsRow[] = [
      {
        id: 'agy.toolPermission',
        label: tr('settings.row.agy.toolPermission.label'),
        hint: tr('settings.row.agy.toolPermission.hint'),
        changed: effectiveToolPerm !== DEFAULT_AGY_SAFE_SETTINGS.toolPermission,
        defaultLabel: toolPermissionLabels[DEFAULT_AGY_SAFE_SETTINGS.toolPermission],
        control: {
          k: 'choice',
          value: effectiveToolPerm,
          options: AGY_TOOL_PERMISSION_VALUES.map(v => ({
            value: v,
            label: toolPermissionLabels[v] ?? v,
          })),
          style: 'menu',
        },
      },
      {
        id: 'agy.enableTerminalSandbox',
        label: tr('settings.row.agy.sandbox.label'),
        hint: tr('settings.row.agy.sandbox.hint'),
        changed: effectiveSandbox !== DEFAULT_AGY_SAFE_SETTINGS.enableTerminalSandbox,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: effectiveSandbox,
        },
      },
      {
        id: 'agy.allowNonWorkspaceAccess',
        label: tr('settings.row.agy.nonWs.label'),
        hint: tr('settings.row.agy.nonWs.hint'),
        changed: effectiveNonWs !== DEFAULT_AGY_SAFE_SETTINGS.allowNonWorkspaceAccess,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: effectiveNonWs,
        },
      },
      {
        id: 'agy.artifactReviewPolicy',
        label: tr('settings.row.agy.artifact.label'),
        hint: tr('settings.row.agy.artifact.hint'),
        changed: effectiveArtifact !== DEFAULT_AGY_SAFE_SETTINGS.artifactReviewPolicy,
        defaultLabel: artifactReviewLabels[DEFAULT_AGY_SAFE_SETTINGS.artifactReviewPolicy],
        control: {
          k: 'choice',
          value: effectiveArtifact,
          options: AGY_ARTIFACT_REVIEW_POLICY_VALUES.map(v => ({
            value: v,
            label: artifactReviewLabels[v] ?? v,
          })),
          style: 'segmented',
        },
      },
      {
        id: 'agy.useG1Credits',
        label: tr('settings.row.agy.g1.label'),
        hint: tr('settings.row.agy.g1.hint'),
        changed: effectiveG1 !== DEFAULT_AGY_SAFE_SETTINGS.useG1Credits,
        defaultLabel: tr('common.off'),
        control: {
          k: 'switch',
          on: effectiveG1,
        },
      },
      {
        id: 'agy.reconnect',
        label: tr('settings.row.agy.reconnect.label'),
        hint: tr('settings.row.agy.reconnect.hint'),
        control: {
          k: 'action',
          act: 'reconnect',
          label: tr('settings.row.agy.reconnect.btn'),
        },
      },
    ];

    return [
      { id: 'perm-oma', title: tr('settings.sec.omaAutoAllow'), rows: omaRows },
      { id: 'perm-agy', title: tr('settings.sec.agySafety'), rows: agyRows },
    ];
  }

  // `ecosystem`
  const extRows: PrefsRow[] = [
    {
      id: 'eco.mcp',
      label: tr('settings.row.eco.mcp.label'),
      hint: tr('settings.row.eco.mcp.hint'),
      control: { k: 'action', act: 'open-mcp', label: tr('settings.row.eco.mcp.btn') },
    },
    {
      id: 'eco.plugins',
      label: tr('settings.row.eco.plugins.label'),
      hint: tr('settings.row.eco.plugins.hint'),
      control: { k: 'action', act: 'open-plugins', label: tr('settings.row.eco.plugins.btn') },
    },
    {
      id: 'eco.skills',
      label: tr('settings.row.eco.skills.label'),
      hint: tr('settings.row.eco.skills.hint'),
      control: { k: 'action', act: 'open-skills', label: tr('settings.row.eco.skills.btn') },
    },
    {
      id: 'eco.agents',
      label: tr('settings.row.eco.agents.label'),
      hint: tr('settings.row.eco.agents.hint'),
      control: { k: 'action', act: 'open-agents', label: tr('settings.row.eco.agents.btn') },
    },
  ];

  const authRows: PrefsRow[] = [
    {
      id: 'eco.tier',
      label: tr('settings.row.eco.tier.label'),
      hint: tr('settings.row.eco.tier.hint'),
      disabled: state.tier?.name ? state.tier.name : (isZh ? '后端未上报' : 'Not reported by backend'),
      control: {
        k: 'text',
        value: state.tier?.name ?? tr('settings.row.eco.tier.fallback'),
      },
    },
    {
      id: 'eco.login',
      label: tr('settings.row.eco.login.label'),
      hint: isSemverAtLeast(state.agentVersion, 1, 5, 28)
        ? (isZh ? '通过官方 agy login 登录或切换账号' : 'Authenticate or switch account via official agy login')
        : (isZh ? '通过官方 agy acp --login 登录或切换账号' : 'Authenticate or switch account via official agy acp --login'),
      control: { k: 'action', act: 'login', label: tr('settings.row.eco.login.btn') },
    },
    {
      id: 'eco.logout',
      label: tr('settings.row.eco.logout.label'),
      hint: state.supportsLogout
        ? (isZh ? '通过官方 ACP auth/logout RPC 登出' : 'Sign out via official ACP auth/logout RPC')
        : (isZh ? '当前 agy acp 版本不支持' : 'Not supported by current agy acp version'),
      disabled: state.supportsLogout ? undefined : (isZh ? '当前 agy acp 不支持' : 'Unsupported by current agy acp'),
      control: { k: 'action', act: 'logout', label: tr('settings.row.eco.logout.btn') },
    },
  ];

  const pathRows: PrefsRow[] = [
    {
      id: 'eco.oma_config_path',
      label: 'oma config.toml',
      hint: isZh ? '本地 oma 配置文件（只读路径）' : 'Local oma configuration file (read-only path)',
      disabled: isZh ? '只读路径' : 'Read-only path',
      control: {
        k: 'text',
        value: configPath || 'config.toml',
        mono: true,
      },
    },
    {
      id: 'eco.agy_settings_path',
      label: 'agy settings.json',
      hint: isZh ? '允许写入白名单键的 agy 设置文件（只读路径）' : 'Allowlisted agy safety settings file (read-only path)',
      disabled: isZh ? '只读路径' : 'Read-only path',
      control: {
        k: 'text',
        value: agySettingsPath || '~/.gemini/antigravity-cli/settings.json',
        mono: true,
      },
    },
    {
      id: 'eco.reset_defaults',
      label: tr('settings.row.eco.reset.label'),
      hint: isZh ? '将 oma 界面、启动默认值与自动放行规则恢复为默认' : 'Restore oma UI, startup defaults, and auto-allow list to defaults',
      control: { k: 'action', act: 'reset-defaults', label: tr('settings.row.eco.reset.btn') },
    },
  ];

  return [
    { id: 'eco-ext', title: isZh ? '扩展功能' : 'Extensions', rows: extRows },
    { id: 'eco-auth', title: isZh ? '账号与认证' : 'Account & Auth', rows: authRows },
    { id: 'eco-paths', title: isZh ? '配置文件' : 'Configuration Files', rows: pathRows },
  ];
}

/**
 * Pure computation shared by `SettingsView` and `AppController` keyboard routing
 * so page tabs, search filtering, changed badges, and row navigation stay in sync.
 */
export function computeSettingsData(
  state: AppState,
  settings: SettingsPanelState,
  config: OmaConfig,
  configPath?: string,
  agySettingsPath?: string
): ComputedSettingsData {
  const sectionsByPage = new Map<SettingsPageId, readonly SettingsSectionData[]>();
  const rowById = new Map<string, PrefsRow>();

  const localizedPages = getLocalizedSettingsPages(state.locale);
  const pages = localizedPages.map(pageDef => {
    const pageSections = buildPageSections(
      pageDef.id,
      state,
      settings,
      config,
      configPath,
      agySettingsPath
    );
    sectionsByPage.set(pageDef.id, pageSections);

    let changedCount = 0;
    for (const sec of pageSections) {
      for (const row of sec.rows) {
        rowById.set(row.id, row);
        if (row.changed) changedCount++;
      }
    }

    return {
      id: pageDef.id,
      label: pageDef.label,
      icon: pageDef.icon,
      ...(changedCount > 0 ? { changed: changedCount } : {}),
    };
  });

  const activePageDef =
    localizedPages.find(p => p.id === settings.page) ?? localizedPages[0]!;
  const query = settings.query.trim().toLowerCase();

  let sections: SettingsSectionData[];
  if (query.length > 0) {
    sections = [];
    for (const pageDef of localizedPages) {
      const pageSections = sectionsByPage.get(pageDef.id) ?? [];
      for (const sec of pageSections) {
        const matchedRows = sec.rows.filter(row => {
          const hay = `${row.id} ${row.label ?? ''} ${row.hint ?? ''} ${sec.title}`.toLowerCase();
          return hay.includes(query);
        });
        if (matchedRows.length > 0) {
          sections.push({
            id: `${pageDef.id}.${sec.id}`,
            title: sec.title,
            page: pageDef.label,
            rows: matchedRows,
          });
        }
      }
    }
  } else {
    sections = [...(sectionsByPage.get(activePageDef.id) ?? [])];
  }

  const visibleRowIds: string[] = [];
  for (const sec of sections) {
    for (const row of sec.rows) {
      visibleRowIds.push(row.id);
    }
  }

  return {
    pages,
    page: activePageDef.id,
    lead:
      query.length > 0
        ? state.locale === 'zh-CN'
          ? `“${settings.query.trim()}” 的搜索结果`
          : `Search results for “${settings.query.trim()}”`
        : activePageDef.lead,
    sections,
    visibleRowIds,
    rowById,
  };
}

/**
 * `/settings` & `/config` `<prefs>` panel aligned 1:1 with `omp`:
 * - When `state.supportsAside === true` (desktop Tern), returns top-level
 *   `<prefs key="settings" title="oma settings" ... />` mounted directly in `layer`
 *   (NEVER wrapped in `<overlay>`) so Tern docks it as a live side sheet beside the chat.
 * - When `state.supportsAside === false`, falls back to a centered modal `<overlay>`.
 */
export function SettingsView(props: SettingsViewProps): JSX.Element {
  const { state, settings, config, configPath, agySettingsPath, callbacks } = props;
  const computed = computeSettingsData(state, settings, config, configPath, agySettingsPath);
  const tr = createTranslator(state.locale);

  const forwardAction = (act: string) => (ev: { value?: unknown; item?: string }) => {
    callbacks.onAction(act, ev.value ?? ev.item);
  };

  const prefsNode = (
    <prefs
      key={state.supportsAside ? 'settings' : 'prefs'}
      title={state.locale === 'zh-CN' ? 'oma 设置' : 'oma settings'}
      pages={computed.pages}
      page={computed.page}
      lead={computed.lead}
      sections={computed.sections}
      query={settings.query}
      cursor={settings.cursor}
      focus={settings.focus ?? undefined}
      editing={settings.editing ?? undefined}
      onChange={ev => {
        if (ev.item !== undefined) {
          callbacks.onChange(ev.item, ev.value);
        }
      }}
      onSelect={ev => callbacks.onSelect(ev.item)}
      onActivate={ev => callbacks.onActivate(ev.item)}
      onAction={{
        page: ev => {
          if (typeof ev.value === 'string' && ev.value.length > 0) {
            callbacks.onPageChange(ev.value as SettingsPageId);
          }
        },
        close: ev => {
          if (typeof ev.value === 'string' && ev.value.length > 0) {
            callbacks.onAction('close-edit', ev.value);
          } else {
            callbacks.onClose();
          }
        },
        edit: ev => callbacks.onAction('edit', ev.value ?? ev.item),
        'pick-planner': forwardAction('pick-planner'),
        'pick-executor': forwardAction('pick-executor'),
        'save-defaults': forwardAction('save-defaults'),
        reconnect: forwardAction('reconnect'),
        'open-mcp': forwardAction('open-mcp'),
        'open-plugins': forwardAction('open-plugins'),
        'open-skills': forwardAction('open-skills'),
        'open-agents': forwardAction('open-agents'),
        login: forwardAction('login'),
        logout: forwardAction('logout'),
        'reset-defaults': forwardAction('reset-defaults'),
      }}
    />
  );

  // Degrade gracefully when the connected terminal does not advertise the native `prefs` kind
  if (!state.supportsPrefs) {
    return (
      <overlay key="settings" anchor="center" size="lg" modal>
        <card
          key="fallback-card"
          head={tr('settings.title')}
          meta={computed.lead ? [{ t: computed.lead, s: 'muted' }] : undefined}
          end={
            <button
              key="close"
              text={tr('common.close')}
              size="sm"
              variant="quiet"
              onClick={() => callbacks.onClose()}
            />
          }
        >
          <col key="body" gap="sm">
            <tabs
              key="pages"
              active={computed.page}
              items={computed.pages.map(p => ({ id: p.id, label: p.label ?? p.id }))}
              onSelect={ev => callbacks.onPageChange(ev.item as SettingsPageId)}
            />
            {computed.sections.map((section, sIdx) => (
              <col key={`sec-${sIdx}`} gap="xs">
                {section.title ? (
                  <text key="title" spans={[{ t: section.title, s: 'strong muted' }]} />
                ) : null}
                {section.rows.map(row => {
                  const ctrl = row.control;
                  const valueText =
                    ctrl?.k === 'switch'
                      ? ctrl.on
                        ? tr('common.on')
                        : tr('common.off')
                      : ctrl?.k === 'choice'
                        ? ctrl.options?.find(o => o.value === ctrl.value)?.label ?? String(ctrl.value ?? '')
                        : ctrl?.k === 'number'
                          ? String(ctrl.value ?? '')
                          : ctrl?.k === 'text'
                            ? String(ctrl.value || ctrl.placeholder || '')
                            : ctrl?.k === 'action'
                              ? ctrl.label
                              : '';
                  return (
                    <row key={`row-${row.id}`} gap="sm" align="center" justify="between">
                      <col key="info">
                        <text
                          key="lbl"
                          spans={[{ t: row.label ?? row.id, s: row.id === settings.focus ? 'accent strong' : 'strong' }]}
                        />
                        {row.hint ? (
                          <text key="hint" spans={[{ t: row.hint, s: 'muted' }]} wrap="word" />
                        ) : null}
                      </col>
                      {ctrl && !row.disabled ? (
                        <button
                          key="act"
                          text={valueText || (state.locale === 'zh-CN' ? '切换' : 'Toggle')}
                          size="sm"
                          variant={row.id === settings.focus ? 'primary' : 'quiet'}
                          onClick={() => callbacks.onActivate(row.id)}
                        />
                      ) : valueText ? (
                        <text key="val" spans={[{ t: valueText, s: 'muted' }]} />
                      ) : null}
                    </row>
                  );
                })}
              </col>
            ))}
          </col>
        </card>
      </overlay>
    );
  }

  if (state.supportsAside) {
    return prefsNode;
  }

  return (
    <overlay key="settings" anchor="center" size="lg" modal>
      {prefsNode}
    </overlay>
  );
}
