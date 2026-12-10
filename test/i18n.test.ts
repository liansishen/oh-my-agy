import { afterEach, describe, expect, test } from 'bun:test';
import { decodeEvent, decodeReply } from '@stencil-hq/tern';
import { formatHelpText, parseCliArgs } from '../src/app/fallback';
import { ALL_BUILTIN_COMMANDS, CommandRegistry } from '../src/commands/registry';
import { DEFAULT_CONFIG, formatConfigToml, parseConfigToml } from '../src/config/config';
import {
  createTranslator,
  detectSystemLocale,
  formatMessage,
  normalizeLocalePreference,
  normalizeLocaleTag,
  resolveLocale,
} from '../src/i18n';
import { EN_MESSAGES } from '../src/i18n/locales/en';
import { ZH_CN_MESSAGES } from '../src/i18n/locales/zh-CN';
import { AppStore } from '../src/state/store';
import { computePickerData } from '../src/ui/PickerView';
import { computeSettingsData } from '../src/ui/SettingsView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  replayWire,
} from './helpers/controller_harness';

afterEach(() => {
  cleanupHarnessTempDirs();
});

describe('i18n core', () => {
  test('translation catalogs have identical keys and non-empty translations', () => {
    const enKeys = Object.keys(EN_MESSAGES).sort();
    const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
    expect(zhKeys).toEqual(enKeys);
    for (const key of enKeys as Array<keyof typeof EN_MESSAGES>) {
      expect(EN_MESSAGES[key].trim().length).toBeGreaterThan(0);
      expect(ZH_CN_MESSAGES[key].trim().length).toBeGreaterThan(0);
    }
  });

  test('normalizeLocaleTag and detectSystemLocale handle BCP-47 and POSIX locales', () => {
    expect(normalizeLocaleTag('zh_CN.UTF-8')).toBe('zh-CN');
    expect(normalizeLocaleTag('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocaleTag('zh')).toBe('zh-CN');
    expect(normalizeLocaleTag('en_US.UTF-8')).toBe('en');
    expect(normalizeLocaleTag('C.UTF-8')).toBeNull();
    expect(normalizeLocaleTag('POSIX')).toBeNull();

    expect(normalizeLocalePreference('auto')).toBe('auto');
    expect(normalizeLocalePreference('zh_CN.UTF-8')).toBe('zh-CN');
    expect(normalizeLocalePreference('unknown')).toBe('auto');

    expect(detectSystemLocale({ LC_ALL: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' })).toBe('zh-CN');
    expect(detectSystemLocale({ LC_MESSAGES: 'zh_SG.UTF-8' })).toBe('zh-CN');
    expect(detectSystemLocale({ LANG: 'en_US.UTF-8' })).toBe('en');
    expect(detectSystemLocale({ LANG: 'C' })).toBeNull();
  });

  test('resolveLocale respects explicit preference > ternLocale > env > en', () => {
    expect(
      resolveLocale({
        preference: 'en',
        ternLocale: 'zh-CN',
        env: { LANG: 'zh_CN.UTF-8' },
      }),
    ).toBe('en');

    expect(
      resolveLocale({
        preference: 'auto',
        ternLocale: 'zh-CN',
        env: { LANG: 'en_US.UTF-8' },
      }),
    ).toBe('zh-CN');

    expect(
      resolveLocale({
        preference: 'auto',
        env: { LANG: 'zh_CN.UTF-8' },
      }),
    ).toBe('zh-CN');

    expect(resolveLocale({ preference: 'auto', env: {} })).toBe('en');
  });

  test('formatMessage interpolates named parameters', () => {
    const trEn = createTranslator('en');
    const trZh = createTranslator('zh-CN');
    expect(trEn('settings.emptySearch', { query: 'lang' })).toBe('No settings match "lang"');
    expect(trZh('settings.emptySearch', { query: '语言' })).toBe('没有匹配 “语言” 的设置项');
    expect(formatMessage('zh-CN', 'transcript.thought.doneFor', { duration: '4s' })).toBe(
      '已思考 4s',
    );
  });
});

describe('i18n config & CLI & TSP protocol', () => {
  test('config.toml parses, validates, and serializes ui.locale', () => {
    expect(DEFAULT_CONFIG.ui.locale).toBe('auto');

    const parsedZh = parseConfigToml('[ui]\nlocale = "zh-CN"\n');
    expect(parsedZh.warnings).toEqual([]);
    expect(parsedZh.config.ui.locale).toBe('zh-CN');
    expect(formatConfigToml(parsedZh.config)).toContain('locale = "zh-CN"');

    const parsedInvalid = parseConfigToml('[ui]\nlocale = "fr-FR"\n');
    expect(parsedInvalid.config.ui.locale).toBe('auto');
    expect(parsedInvalid.warnings.some(w => w.includes('ui.locale'))).toBe(true);
  });

  test('CLI parses --locale and renders localized help text', () => {
    expect(parseCliArgs(['--locale', 'zh-CN']).locale).toBe('zh-CN');
    expect(parseCliArgs(['--locale=en']).locale).toBe('en');
    expect(parseCliArgs(['--locale=zh_CN.UTF-8']).locale).toBe('zh-CN');

    expect(formatHelpText('en')).toContain('Flags:');
    expect(formatHelpText('zh-CN')).toContain('参数:');
  });

  test('vendor/tern wire decodes hello.locale and locale event', () => {
    const hello = decodeReply({ r: 'hello', v: 1, locale: 'zh_CN.UTF-8' });
    expect(hello.r).toBe('hello');
    if (hello.r === 'hello') {
      expect(hello.locale).toBe('zh_CN.UTF-8');
    }

    const ev = decodeEvent({ ev: 'locale', locale: 'zh-CN' });
    expect(ev.ev).toBe('locale');
    if (ev.ev === 'locale') {
      expect(ev.locale).toBe('zh-CN');
    }
  });
});

describe('i18n store & UI integration', () => {
  test('AppStore updates locale and localizes built-in command descriptions', () => {
    const store = new AppStore({
      cwd: '/tmp/oma-i18n',
      localePreference: 'auto',
      env: { LANG: 'en_US.UTF-8' },
    });
    expect(store.getState().locale).toBe('en');
    expect(store.commands.getAll()[0]).toBeDefined();

    store.setTernLocale('zh-CN');
    expect(store.getState().locale).toBe('zh-CN');
    const zhSettingsCmd = store.commands.getAll().find(c => c.name === 'settings');
    expect(zhSettingsCmd?.description).toBe(ZH_CN_MESSAGES['cmd.settings']);

    store.setLocalePreference('en');
    expect(store.getState().locale).toBe('en');
    const enSettingsCmd = store.commands.getAll().find(c => c.name === 'settings');
    expect(enSettingsCmd?.description).toBe(EN_MESSAGES['cmd.settings']);

    const reg = new CommandRegistry(ALL_BUILTIN_COMMANDS, 'zh-CN');
    expect(reg.getAll().find(c => c.name === 'help')?.description).toBe(ZH_CN_MESSAGES['cmd.help']);

    // ACP passthrough `compact` & dynamic ACP commands must stay localized in zh-CN
    reg.setAcpCommands([
      {
        name: 'compact',
        description: 'Compact the conversation now (summarize history to free up the context window).',
      },
      { name: 'skill-one', description: 'Skill one' },
      { name: 'skill-two', description: 'Skill two' },
    ]);
    expect(reg.resolve('compact')?.description).toBe(ZH_CN_MESSAGES['cmd.compact']);

    store.setLocalePreference('zh-CN');
    store.commands.setAcpCommands([
      { name: 'compact', description: 'Compact the conversation now (summarize history to free up the context window).' },
      { name: 'skill-one', description: 'Skill one' },
      { name: 'skill-two', description: 'Skill two' },
    ]);
    store.draft.replaceRange(0, store.draft.text.length, '/', 1, true);
    const completion = store.refreshCompletion();
    const skillRow = completion.items.find(item => item.key === 'cmd_skill_group');
    expect(skillRow?.detail).toBe('浏览并调用可用技能');
    expect(skillRow?.statusValue).toBe('2 项技能');
    store.draft.replaceRange(0, store.draft.text.length, '/compact', 8, true);
    const compactCompletion = store.refreshCompletion();
    const compactRow = compactCompletion.items.find(item => item.value === 'compact');
    expect(compactRow?.detail).toBe(ZH_CN_MESSAGES['cmd.compact']);
  });

  test('SettingsView, PickerView, ComposerView, and InfoOverlayView render zh-CN when locale is zh-CN', async () => {
    const h = await createTestController({
      config: {
        ...DEFAULT_CONFIG,
        ui: {
          ...DEFAULT_CONFIG.ui,
          locale: 'zh-CN',
        },
      },
    });
    await h.boot();

    try {
      const state = h.controller.store.getState();
      expect(state.locale).toBe('zh-CN');

      await h.controller.submitInput('/settings');
      const settingsPanel = h.controller.store.getState().settings;
      expect(settingsPanel).not.toBeNull();

      const settingsData = computeSettingsData(
        state,
        {
          ...settingsPanel!,
          page: 'interface',
        },
        h.controller.config,
      );
      expect(settingsData.pages.find(p => p.id === 'interface')?.label).toBe('界面与交互');
      expect(settingsData.rowById.get('ui.locale')?.label).toBe('界面语言');

      const permSettings = computeSettingsData(
        state,
        {
          ...settingsPanel!,
          page: 'permissions',
        },
        h.controller.config,
      );
      expect(permSettings.sections.map(s => s.title)).toEqual([
        'oma 本地自动放行',
        'agy 后端安全预设',
      ]);
      expect(permSettings.rowById.get('approval.auto_allow_tools')?.label).toBe('自动放行工具列表');
      expect(permSettings.rowById.get('agy.toolPermission')?.label).toBe('工具权限预设');
      expect(permSettings.rowById.get('agy.reconnect')?.label).toBe('重连 agy acp');

      const pickerData = computePickerData(
        state,
        {
          kind: 'mode',
          query: '',
          cursor: 0,
          scope: 'all',
          selectedId: null,
          loading: false,
          sessions: [],
        },
        [],
      );
      expect(pickerData.title).toBe('选择权限模式');

      await h.controller.submitInput('/status');
      const statusNodes = Array.from(replayWire(h.host).values());
      const statusOverlay = statusNodes.find(n => n.p.role === 'omp.overlay.status');
      expect(statusOverlay?.p.head).toBe('会话状态');

      await h.controller.submitInput('/context');
      const ctxNodes = Array.from(replayWire(h.host).values());
      const ctxOverlay = ctxNodes.find(n => n.p.role === 'omp.overlay.context');
      expect(ctxOverlay?.p.head).toBe('上下文窗口');

      await h.controller.submitInput('/help');
      const helpNodes = Array.from(replayWire(h.host).values());
      const helpOverlay = helpNodes.find(n => n.p.role === 'omp.overlay.hotkeys');
      expect(helpOverlay?.p.head).toBe('快捷键与斜杠命令');
    } finally {
      await h.shutdown();
    }
  });
});
