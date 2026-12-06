import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { Key } from '@stencil-hq/tern';
import type {
  AvailableCommand,
  ConfigOption,
  SessionModeState,
  SessionModelState,
} from '../src/acp/protocol';
import { parseCliArgs, runPlainRepl, type PlainAcpAdapter } from '../src/app/fallback';
import {
  buildModelCatalogCache,
  buildSessionIndexCache,
  clearModelCatalogCache,
  clearSessionIndexCache,
  getModelCatalogCachePath,
  getSessionIndexCachePath,
  loadModelCatalogCache,
  loadModelCatalogCacheSync,
  loadSessionIndexCache,
  MAX_CACHED_SESSION_INDEX_ENTRIES,
  MODEL_CATALOG_CACHE_FILENAME,
  MODEL_CATALOG_CACHE_VERSION,
  parseModelCatalogCache,
  parseSessionIndexCache,
  sanitizeAvailableCommands,
  saveModelCatalogCache,
  saveSessionIndexCache,
  SESSION_INDEX_CACHE_FILENAME,
  SESSION_INDEX_CACHE_VERSION,
  type ModelCatalogCache,
} from '../src/config/model_cache';
import { PreviewStore } from '../src/preview/store';
import { computePickerData } from '../src/ui/PickerView';
import { computeSettingsData } from '../src/ui/SettingsView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  DEFAULT_TEST_CONFIG_OPTIONS,
  makeHarnessTempDir,
  waitFor,
} from './helpers/controller_harness';

afterEach(() => cleanupHarnessTempDirs());

function mkKey(
  name: string,
  mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {},
): Key {
  return {
    name,
    ctrl: Boolean(mods.ctrl),
    alt: Boolean(mods.alt),
    shift: Boolean(mods.shift),
    meta: Boolean(mods.meta),
  };
}

function makeSampleCatalog(
  overrides: {
    currentModelId?: string;
    currentThoughtLevel?: string;
    currentModeId?: string;
    configOptions?: ConfigOption[];
    models?: SessionModelState;
    modes?: SessionModeState;
    modelThoughtLevels?: Record<string, Array<{ value: string; name: string }>>;
    availableCommands?: readonly AvailableCommand[];
    agentVersion?: string;
  } = {},
): ModelCatalogCache {
  const configOptions: ConfigOption[] = overrides.configOptions ?? [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: overrides.currentModelId ?? 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Flagship' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', description: 'Balanced' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: 'Anthropic' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon', description: 'Orchestrator' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator Carbon', description: 'Orchestrator' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: overrides.currentThoughtLevel ?? 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: overrides.currentModeId ?? 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept Edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];

  const built = buildModelCatalogCache({
    configOptions,
    models: overrides.models,
    modes: overrides.modes,
    modelThoughtLevels: overrides.modelThoughtLevels ?? {
      'gemini-4-neon': [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
      'gemini-4-carbon': [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
      'gemini-pro-orchestrator-neon': [],
    },
    ...(overrides.availableCommands ? { availableCommands: overrides.availableCommands } : {}),
    agentVersion: overrides.agentVersion ?? '1.5.25',
    updatedAt: '2026-12-06T12:00:00.000Z',
  });
  if (!built) {
    throw new Error('Failed to build sample catalog cache');
  }
  return built;
}

describe('model_cache boundary module (src/config/model_cache.ts)', () => {
  test('resolves platform-appropriate cache paths for dataDir, POSIX, and Windows', () => {
    expect(getModelCatalogCachePath({ dataDir: '/tmp/custom-oma' })).toBe(
      join('/tmp/custom-oma', MODEL_CATALOG_CACHE_FILENAME),
    );
    expect(
      getModelCatalogCachePath({
        platform: 'darwin',
        homedir: '/Users/alice',
        env: {},
      }),
    ).toBe('/Users/alice/.local/share/oma/model_catalog.json');
    expect(
      getModelCatalogCachePath({
        platform: 'linux',
        homedir: '/home/alice',
        env: { XDG_DATA_HOME: '/srv/xdg' },
      }),
    ).toBe('/srv/xdg/oma/model_catalog.json');
    expect(
      getModelCatalogCachePath({
        platform: 'win32',
        homedir: 'C:\\Users\\alice',
        env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      }),
    ).toBe('C:\\Users\\alice\\AppData\\Local\\oma\\model_catalog.json');
  });

  test('round-trips atomically and strictly strips _meta, unknown fields, and credential-like data', async () => {
    const tmp = makeHarnessTempDir('oma-cache-unit-');
    const dataDir = join(tmp, 'data');

    const pollutedRaw = {
      version: MODEL_CATALOG_CACHE_VERSION,
      updatedAt: '2026-12-06T12:00:00.000Z',
      agentVersion: '1.5.25',
      oauthToken: 'ya29.secret-token',
      apiKey: 'sk-live-secret',
      messages: [{ role: 'user', text: 'private prompt' }],
      _meta: { credentials: 'top-secret' },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          _meta: { authHeader: 'Bearer xxx' },
          secretField: 'nope',
          options: [
            {
              group: 'google',
              name: 'Google',
              extraGroupKey: 'strip-me',
              options: [
                {
                  value: 'gemini-4-neon',
                  name: 'Gemini 4 Neon',
                  description: 'Flagship',
                  _meta: { token: 'drop-me' },
                },
              ],
            },
            {
              value: 'gemini-pro-orchestrator',
              name: 'Orchestrator',
              _meta: { hidden: true },
            },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-4-neon-high',
        _meta: { tierToken: 'strip' },
        availableModels: [
          {
            modelId: 'gemini-4-neon-high',
            name: 'Gemini 4 Neon (High)',
            description: 'Combined',
            _meta: { secret: '123' },
            unknownKey: 'drop',
          },
        ],
      },
      modes: {
        currentModeId: 'default',
        _meta: { internal: true },
        availableModes: [
          {
            id: 'default',
            name: 'Default',
            description: 'Standard',
            _meta: { secret: '456' },
          },
        ],
      },
      modelThoughtLevels: {
        'gemini-4-neon': [
          { value: 'low', name: 'Low', _meta: { x: 1 }, bonus: 'strip' },
          { value: 'high', name: 'High' },
        ],
        'gemini-pro-orchestrator': [],
        constructor: [{ value: 'bad', name: 'Bad' }],
        prototype: [{ value: 'bad', name: 'Bad' }],
      },
    };

    const parsed = parseModelCatalogCache(pollutedRaw);
    expect(parsed).not.toBeNull();
    expect(parsed!.version).toBe(MODEL_CATALOG_CACHE_VERSION);
    expect(parsed!.agentVersion).toBe('1.5.25');
    expect(parsed!.updatedAt).toBe('2026-12-06T12:00:00.000Z');
    expect(parsed!.configOptions).toEqual([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          {
            group: 'google',
            name: 'Google',
            options: [
              {
                value: 'gemini-4-neon',
                name: 'Gemini 4 Neon',
                description: 'Flagship',
              },
            ],
          },
          {
            value: 'gemini-pro-orchestrator',
            name: 'Orchestrator',
          },
        ],
      },
    ]);
    expect(parsed!.models).toEqual({
      currentModelId: 'gemini-4-neon-high',
      availableModels: [
        {
          modelId: 'gemini-4-neon-high',
          name: 'Gemini 4 Neon (High)',
          description: 'Combined',
        },
      ],
    });
    expect(parsed!.modes).toEqual({
      currentModeId: 'default',
      availableModes: [
        {
          id: 'default',
          name: 'Default',
          description: 'Standard',
        },
      ],
    });
    expect(parsed!.modelThoughtLevels['gemini-4-neon']).toEqual([
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ]);
    expect(parsed!.modelThoughtLevels['gemini-pro-orchestrator']).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(parsed!.modelThoughtLevels, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed!.modelThoughtLevels, 'prototype')).toBe(false);

    const saved = await saveModelCatalogCache(parsed!, { dataDir });
    expect(saved).toBe(true);

    const filePath = getModelCatalogCachePath({ dataDir });
    const diskText = readFileSync(filePath, 'utf8');
    expect(diskText).not.toContain('ya29.secret-token');
    expect(diskText).not.toContain('sk-live-secret');
    expect(diskText).not.toContain('private prompt');
    expect(diskText).not.toContain('_meta');
    expect(diskText).not.toContain('strip-me');
    expect(diskText).not.toContain('drop-me');
    expect(diskText).not.toContain('secretField');

    const loadedSync = loadModelCatalogCacheSync({ dataDir });
    const loadedAsync = await loadModelCatalogCache({ dataDir });
    expect(loadedSync).toEqual(parsed);
    expect(loadedAsync).toEqual(parsed);
    expect(readdirSync(dataDir)).toEqual([MODEL_CATALOG_CACHE_FILENAME]);

    await clearModelCatalogCache({ dataDir });
    expect(existsSync(filePath)).toBe(false);
    await expect(clearModelCatalogCache({ dataDir })).resolves.toBeUndefined();
  });

  test('returns null cleanly for missing, corrupt, incompatible version, empty catalog, and fails safely on unwritable path', async () => {
    const tmp = makeHarnessTempDir('oma-cache-err-');
    const dataDir = join(tmp, 'data');

    expect(loadModelCatalogCacheSync({ dataDir })).toBeNull();
    expect(await loadModelCatalogCache({ dataDir })).toBeNull();

    const filePath = getModelCatalogCachePath({ dataDir });
    writeFileSync(join(tmp, 'blocking-file'), 'not-a-dir', 'utf8');
    const sample = makeSampleCatalog();
    expect(await saveModelCatalogCache(sample, { dataDir: join(tmp, 'blocking-file') })).toBe(false);

    expect(await saveModelCatalogCache(sample, { dataDir })).toBe(true);
    writeFileSync(filePath, '{corrupt json', 'utf8');
    expect(loadModelCatalogCacheSync({ dataDir })).toBeNull();
    expect(await loadModelCatalogCache({ dataDir })).toBeNull();

    writeFileSync(
      filePath,
      JSON.stringify({ ...sample, version: 2 }),
      'utf8',
    );
    expect(loadModelCatalogCacheSync({ dataDir })).toBeNull();

    expect(
      buildModelCatalogCache({
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [{ value: 'default', name: 'Default' }],
          },
        ],
        modelThoughtLevels: {},
      }),
    ).toBeNull();
    expect(
      parseModelCatalogCache({
        version: 1,
        updatedAt: '2026-12-06T12:00:00.000Z',
        configOptions: [],
        models: { currentModelId: '', availableModels: [] },
        modelThoughtLevels: {},
      }),
    ).toBeNull();
  });

  test('sanitizes and round-trips availableCommands while staying backward compatible with v1 catalogs omitting them', async () => {
    const tmp = makeHarnessTempDir('oma-cmd-cache-');
    const dataDir = join(tmp, 'data');

    const sanitized = sanitizeAvailableCommands([
      {
        name: '/grill-with-spec',
        description: '  Interview and write spec  ',
        input: { hint: ' <topic> ', _meta: { secret: 'drop' }, extra: 1 },
        _meta: { token: 'nope' },
        unknownKey: true,
      },
      {
        name: 'GRILL-WITH-SPEC',
        description: 'duplicate case-insensitive',
      },
      {
        name: 'plugin:pstack:poteto-mode',
        description: 'Poteto mode',
        input: { hint: '   ' },
      },
      { name: '   ', description: 'empty name' },
      { name: '///', description: 'slashes only' },
      null,
      42,
    ]);

    expect(sanitized).toEqual([
      {
        name: 'grill-with-spec',
        description: 'Interview and write spec',
        input: { hint: '<topic>' },
      },
      {
        name: 'plugin:pstack:poteto-mode',
        description: 'Poteto mode',
      },
    ]);

    const legacyV1 = parseModelCatalogCache({
      version: 1,
      updatedAt: '2026-12-06T12:00:00.000Z',
      configOptions: makeSampleCatalog().configOptions,
      modelThoughtLevels: {},
    });
    expect(legacyV1).not.toBeNull();
    expect(legacyV1!.availableCommands).toBeUndefined();

    const withCmds = makeSampleCatalog({
      availableCommands: [
        {
          name: 'grill-with-spec',
          description: 'Interview and write spec',
          input: { hint: '<topic>' },
          _meta: { secretToken: 'must-not-write' },
        },
        {
          name: 'plugin:pstack:poteto-mode',
          description: 'Poteto mode',
        },
      ],
    });

    expect(await saveModelCatalogCache(withCmds, { dataDir })).toBe(true);
    const diskText = readFileSync(getModelCatalogCachePath({ dataDir }), 'utf8');
    expect(diskText).not.toContain('must-not-write');
    expect(diskText).not.toContain('_meta');
    expect(loadModelCatalogCacheSync({ dataDir })?.availableCommands).toEqual([
      {
        name: 'grill-with-spec',
        description: 'Interview and write spec',
        input: { hint: '<topic>' },
      },
      {
        name: 'plugin:pstack:poteto-mode',
        description: 'Poteto mode',
      },
    ]);
  });

  test('sessions_index.json validates, sanitizes, deduplicates, sorts newest first, caps at 500, and clears cleanly', async () => {
    const tmp = makeHarnessTempDir('oma-session-idx-');
    const dataDir = join(tmp, 'data');

    expect(getSessionIndexCachePath({ dataDir })).toBe(
      join(dataDir, SESSION_INDEX_CACHE_FILENAME),
    );
    expect(
      getSessionIndexCachePath({
        platform: 'darwin',
        homedir: '/Users/alice',
        env: {},
      }),
    ).toBe('/Users/alice/.local/share/oma/sessions_index.json');
    expect(
      getSessionIndexCachePath({
        platform: 'win32',
        homedir: 'C:\\Users\\alice',
        env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      }),
    ).toBe('C:\\Users\\alice\\AppData\\Local\\oma\\sessions_index.json');

    const rawSessions: unknown[] = [
      {
        sessionId: 'dup-1',
        cwd: '/repo/a',
        title: 'Older duplicate',
        updatedAt: '2026-12-06T09:00:00.000Z',
        _meta: { token: 'secret-1' },
        extraField: 'strip-me',
      },
      {
        sessionId: 'dup-1',
        cwd: '/repo/a',
        title: 'Newer duplicate',
        updatedAt: '2026-12-06T12:30:00.000Z',
        _meta: { token: 'secret-2' },
      },
      {
        sessionId: '   ',
        cwd: '/repo/bad',
      },
      {
        sessionId: 'no-cwd-num',
        cwd: 123,
      },
    ];
    for (let i = 0; i < 520; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      rawSessions.push({
        sessionId: `sess-${String(i).padStart(3, '0')}`,
        cwd: '/repo/many',
        title: `Session ${i}`,
        updatedAt: ts,
        _meta: { private: true },
      });
    }

    const parsed = parseSessionIndexCache({
      version: SESSION_INDEX_CACHE_VERSION,
      updatedAt: '2026-12-06T13:00:00.000Z',
      sessions: rawSessions,
      _meta: { rootSecret: 'drop' },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.sessions).toHaveLength(MAX_CACHED_SESSION_INDEX_ENTRIES);
    expect(parsed!.sessions[0]).toEqual({
      sessionId: 'dup-1',
      cwd: '/repo/a',
      title: 'Newer duplicate',
      updatedAt: '2026-12-06T12:30:00.000Z',
    });
    expect(parsed!.sessions[1]?.sessionId).toBe('sess-519');
    expect(parsed!.sessions.some(s => s.sessionId === 'sess-000')).toBe(false);

    expect(await saveSessionIndexCache(parsed!, { dataDir })).toBe(true);
    const filePath = getSessionIndexCachePath({ dataDir });
    const diskText = readFileSync(filePath, 'utf8');
    expect(diskText).not.toContain('secret-1');
    expect(diskText).not.toContain('secret-2');
    expect(diskText).not.toContain('strip-me');
    expect(diskText).not.toContain('_meta');

    const loaded = await loadSessionIndexCache({ dataDir });
    expect(loaded).toEqual(parsed);

    expect(parseSessionIndexCache({ version: 2, updatedAt: '2026-12-06T13:00:00.000Z', sessions: [] })).toBeNull();
    expect(parseSessionIndexCache({ version: 1, updatedAt: '', sessions: [] })).toBeNull();
    expect(parseSessionIndexCache({ version: 1, updatedAt: '2026-12-06T13:00:00.000Z', sessions: 'nope' })).toBeNull();

    writeFileSync(filePath, '{bad json', 'utf8');
    expect(await loadSessionIndexCache({ dataDir })).toBeNull();

    await clearSessionIndexCache({ dataDir });
    expect(existsSync(filePath)).toBe(false);
    await expect(clearSessionIndexCache({ dataDir })).resolves.toBeUndefined();

    writeFileSync(join(tmp, 'blocking'), 'not-a-dir', 'utf8');
    const built = buildSessionIndexCache([{ sessionId: 's1', cwd: '/repo' }], '2026-12-06T13:00:00.000Z');
    expect(built).not.toBeNull();
    expect(await saveSessionIndexCache(built!, { dataDir: join(tmp, 'blocking') })).toBe(false);
  });
});

describe('oma startup model catalog cache E2E (SWR hydration, pre-selection, reconciliation, UI)', () => {
  test('cold start shows connecting… then writes sanitized model_catalog.json; corrupt cache recovers cleanly', async () => {
    const tmp = makeHarnessTempDir('oma-cold-');
    const dataDir = join(tmp, 'shared-data');
    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-cold-1',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS.map(o => ({
                ...o,
                _meta: { secretToken: 'must-be-stripped' },
              })),
            });
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);

    const beforeState = ctx.controller.store.getState();
    expect(beforeState.controlsSource).toBe('empty');
    expect(beforeState.controls.availableModels).toEqual([]);
    expect(beforeState.isReady).toBe(false);

    const wireBefore = ctx.replayWire();
    const modelTextBefore = wireBefore.get('dock.composer.bar.model.name');
    expect(modelTextBefore?.p?.['spans']).toEqual([{ t: 'connecting…', s: 'muted' }]);

    await ctx.controller.submitInput('/settings session');
    await waitFor(() => Boolean(ctx.controller.store.getState().settings));
    const settingsBefore = computeSettingsData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().settings!,
      ctx.controller.config,
    );
    expect(settingsBefore.rowById.get('session.model')?.disabled).toBe('Waiting for session models');
    ctx.controller.store.closeSettings();

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);
    await ctx.shutdown();

    const cachePath = getModelCatalogCachePath({ dataDir });
    expect(existsSync(cachePath)).toBe(true);
    const rawDisk = readFileSync(cachePath, 'utf8');
    expect(rawDisk).not.toContain('must-be-stripped');
    const parsedDisk = loadModelCatalogCacheSync({ dataDir });
    expect(parsedDisk).not.toBeNull();
    expect(parsedDisk!.version).toBe(1);
    expect(parsedDisk!.agentVersion).toBe('1.5.23');
    expect(parsedDisk!.modelThoughtLevels['gemini-4-neon']?.map(c => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);

    writeFileSync(cachePath, '{broken-json!!!', 'utf8');
    const ctxRecover = await createTestController({
      tmp,
      tag: 'recover',
      controllerOptions: { dataDir },
    });
    expect(ctxRecover.controller.store.getState().controlsSource).toBe('empty');
    await ctxRecover.boot();
    await ctxRecover.shutdown();
    expect(loadModelCatalogCacheSync({ dataDir })?.version).toBe(1);
  });

  test('warm start hydrates cached model/thought/mode immediately with muted bar, Cached · connecting… pickers, and unlocked /settings', async () => {
    const tmp = makeHarnessTempDir('oma-warm-');
    const dataDir = join(tmp, 'shared-data');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: {
        dataDir,
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '800K' },
      },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-warm-1',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);

    const stateBefore = ctx.controller.store.getState();
    expect(stateBefore.controlsSource).toBe('cached');
    expect(stateBefore.isReady).toBe(false);
    expect(stateBefore.connectionStatus).toBe('initializing');
    expect(stateBefore.controls.currentModelId).toBe('gemini-4-neon');
    expect(stateBefore.controls.availableModels.length).toBeGreaterThanOrEqual(4);

    const wireBefore = ctx.replayWire();
    expect(wireBefore.get('dock.composer.bar.model.name')?.p?.['spans']).toEqual([
      { t: 'Gemini 4 Neon', s: 'muted' },
    ]);
    expect(wireBefore.get('dock.composer.line.input')?.p?.['sendable']).toBe(false);
    expect(wireBefore.get('dock.composer.line.input')?.p?.['typeahead']).toBe(false);

    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    const modelPickerData = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(modelPickerData.visibleIds).toContain('gemini-4-carbon');
    expect(modelPickerData.subtitle).toContain('Cached · connecting…');
    expect(modelPickerData.subtitle).toContain('Auto-compact:');
    expect(modelPickerData.level?.steps.map(s => s.id)).toEqual(['low', 'medium', 'high', 'xhigh']);

    await ctx.controller.submitInput('/thought');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'thought');
    const thoughtPickerData = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(thoughtPickerData.subtitle).toBe('Cached · connecting…');
    expect(thoughtPickerData.visibleIds).toEqual(['low', 'medium', 'high', 'xhigh']);

    await ctx.controller.submitInput('/mode');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'mode');
    const modePickerData = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(modePickerData.subtitle).toBe('Cached · connecting…');
    expect(modePickerData.visibleIds).toContain('plan');

    await ctx.controller.submitInput('/settings session');
    await waitFor(() => Boolean(ctx.controller.store.getState().settings));
    const settingsBefore = computeSettingsData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().settings!,
      ctx.controller.config,
    );
    expect(settingsBefore.rowById.get('session.model')?.disabled).toBeUndefined();
    expect(settingsBefore.rowById.get('session.model')?.hint).toContain('(cached · connecting…)');
    expect(settingsBefore.rowById.get('session.orchestrator.planner')?.disabled).toBeUndefined();
    ctx.controller.store.closeSettings();

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    const stateAfter = ctx.controller.store.getState();
    expect(stateAfter.controlsSource).toBe('authoritative');
    const wireAfter = ctx.replayWire();
    expect(wireAfter.get('dock.composer.bar.model.name')?.p?.['spans']).toEqual([
      { t: 'Gemini 4 Neon' },
    ]);
    expect(wireAfter.get('dock.composer.line.input')?.p?.['sendable']).toBe(true);
    expect(wireAfter.get('dock.composer.line.input')?.p?.['typeahead']).toBe(false);

    await ctx.shutdown();
  });

  test('enforces initial display precedence (D6): CLI > --resume anchor > config.toml default > cache stored current', async () => {
    const tmp = makeHarnessTempDir('oma-d6-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });

    await saveModelCatalogCache(
      makeSampleCatalog({
        currentModelId: 'gemini-4-neon',
        currentThoughtLevel: 'xhigh',
        currentModeId: 'default',
      }),
      { dataDir },
    );
    await previewStore.save({
      sessionId: 'sess-anchor-d6',
      cwd: tmp,
      title: 'Resumed Anchor',
      model: 'gemini-4-carbon',
      thoughtLevel: 'medium',
      mode: 'plan',
      preview: [],
    });

    const cCache = await createTestController({
      tmp,
      tag: 'p-cache',
      previewStore,
      controllerOptions: { dataDir },
    });
    expect(cCache.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(cCache.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');
    expect(cCache.controller.store.getState().controls.currentModeId).toBe('default');
    await cCache.shutdown();

    const cConfig = await createTestController({
      tmp,
      tag: 'p-config',
      previewStore,
      config: {
        default_model: 'claude-opus-5-5',
        default_thought: 'low',
        default_mode: 'auto',
      },
      controllerOptions: { dataDir },
    });
    expect(cConfig.controller.store.getState().controls.currentModelId).toBe('claude-opus-5-5');
    expect(cConfig.controller.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(cConfig.controller.store.getState().controls.currentModeId).toBe('auto');
    await cConfig.shutdown();

    const cResume = await createTestController({
      tmp,
      tag: 'p-resume',
      previewStore,
      cliArgs: ['--resume', 'sess-anchor-d6'],
      config: {
        default_model: 'claude-opus-5-5',
        default_thought: 'low',
        default_mode: 'auto',
      },
      controllerOptions: { dataDir },
    });
    expect(cResume.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(cResume.controller.store.getState().controls.currentThoughtLevel).toBe('medium');
    expect(cResume.controller.store.getState().controls.currentModeId).toBe('plan');
    await cResume.shutdown();

    const cCli = await createTestController({
      tmp,
      tag: 'p-cli',
      previewStore,
      cliArgs: [
        '--resume',
        'sess-anchor-d6',
        '--model',
        'gemini-4-neon',
        '--thought',
        'low',
        '--mode',
        'accept-edits',
      ],
      config: {
        default_model: 'claude-opus-5-5',
        default_thought: 'high',
        default_mode: 'auto',
      },
      controllerOptions: { dataDir },
    });
    expect(cCli.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(cCli.controller.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(cCli.controller.store.getState().controls.currentModeId).toBe('accept-edits');
    await cCli.shutdown();
  });

  test('persists observed modelThoughtLevels across sessions so next launch immediately knows custom and empty thought levels', async () => {
    const tmp = makeHarnessTempDir('oma-thought-persist-');
    const dataDir = join(tmp, 'shared-data');

    const buildSession1Opts = (modelId: string): ConfigOption[] => {
      const base: ConfigOption[] = [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: modelId,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'custom-2step-model', name: 'Custom Two-Step' },
            { value: 'fixed-no-thought', name: 'Fixed Model' },
          ],
        },
        DEFAULT_TEST_CONFIG_OPTIONS[2]!,
      ];
      if (modelId === 'gemini-4-neon') {
        base.push(DEFAULT_TEST_CONFIG_OPTIONS[1]!);
      } else if (modelId === 'custom-2step-model') {
        base.push({
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'max',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'max', name: 'Max' },
          ],
        });
      }
      return base;
    };

    const ctx1 = await createTestController({
      tmp,
      tag: 's1',
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          h.reply(msg.id, { sessionId: 'sess-t1', configOptions: buildSession1Opts('gemini-4-neon') });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          if (p.configId === 'model' && p.value) {
            h.reply(msg.id, { configOptions: buildSession1Opts(p.value) });
            return true;
          }
        }
      },
    });
    await ctx1.boot();
    await ctx1.controller.submitInput('/model custom-2step-model');
    await ctx1.controller.submitInput('/model fixed-no-thought');
    await ctx1.shutdown();

    const gate = Promise.withResolvers<void>();
    const ctx2 = await createTestController({
      tmp,
      tag: 's2',
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          void gate.promise.then(() =>
            h.reply(msg.id, { sessionId: 'sess-t2', configOptions: buildSession1Opts('gemini-4-neon') }),
          );
          return true;
        }
      },
    });
    ctx2.start();
    await waitFor(() => ctx2.controller.store.getState().controlsSource === 'cached');
    expect(ctx2.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(ctx2.controller.store.getState().controls.supportsThoughtLevel).toBe(true);

    await ctx2.controller.submitInput('/model');
    await waitFor(() => ctx2.controller.store.getState().picker?.kind === 'model');

    ctx2.controller.store.setPickerSelected('custom-2step-model');
    const customPicker = computePickerData(
      ctx2.controller.store.getState(),
      ctx2.controller.store.getState().picker!,
      [],
    );
    expect(customPicker.level?.steps.map(s => s.id)).toEqual(['low', 'max']);

    ctx2.controller.store.setPickerSelected('fixed-no-thought');
    const fixedPicker = computePickerData(
      ctx2.controller.store.getState(),
      ctx2.controller.store.getState().picker!,
      [],
    );
    expect(fixedPicker.level?.disabled).toBe('Not supported by this model');

    await ctx2.controller.submitInput('/model custom-2step-model');
    expect(ctx2.controller.store.getState().controls.supportsThoughtLevel).toBe(true);
    expect(ctx2.controller.store.getState().controls.availableThoughtLevels.map(c => c.value)).toEqual([
      'low',
      'max',
    ]);

    gate.resolve();
    await ctx2.controller.readyPromise;
    await ctx2.shutdown();
  });

  test('connection-phase pre-selection updates optimistically, defers recent_models, and overrides --model/default_model once ready', async () => {
    const tmp = makeHarnessTempDir('oma-preselect-');
    const dataDir = join(tmp, 'shared-data');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;
    let liveModel = 'gemini-4-neon';
    let liveThought = 'high';
    let liveMode = 'default';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const buildAuthoritative = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThought,
        options:
          liveModel === 'gemini-4-neon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      cliArgs: ['--model', 'claude-opus-5-5', '--thought', 'low', '--mode', 'auto'],
      config: {
        default_model: 'gemini-4-neon',
        default_thought: 'low',
        default_mode: 'accept-edits',
      },
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, { sessionId: 'sess-pre-1', configOptions: buildAuthoritative() });
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ configId: cid, value: val });
          if (cid === 'model') {
            liveModel = val;
            if (liveModel !== 'gemini-4-neon' && liveThought === 'xhigh') {
              liveThought = 'high';
            }
          } else if (cid === 'thought_level') {
            liveThought = val;
          } else if (cid === 'mode') {
            liveMode = val;
          }
          h.reply(msg.id, { configOptions: buildAuthoritative() });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);

    expect(ctx.controller.store.getState().controls.currentModelId).toBe('claude-opus-5-5');
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('auto');

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await ctx.controller.submitInput('/thought medium');
    await ctx.controller.submitInput('/mode plan');

    const stagedState = ctx.controller.store.getState();
    expect(stagedState.controlsSource).toBe('cached');
    expect(stagedState.controls.currentModelId).toBe('gemini-4-carbon');
    expect(stagedState.controls.currentThoughtLevel).toBe('medium');
    expect(stagedState.controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toEqual([]);
    expect(stagedState.recentModels).not.toContain('gemini-4-carbon');
    expect(ctx.controller.config.recent_models).not.toContain('gemini-4-carbon');

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    const readyState = ctx.controller.store.getState();
    expect(readyState.controlsSource).toBe('authoritative');
    expect(readyState.controls.currentModelId).toBe('gemini-4-carbon');
    expect(readyState.controls.currentThoughtLevel).toBe('medium');
    expect(readyState.controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'medium' },
      { configId: 'mode', value: 'plan' },
    ]);
    expect(readyState.recentModels).toContain('gemini-4-carbon');
    expect(ctx.controller.config.recent_models).toContain('gemini-4-carbon');

    await ctx.shutdown();
  });

  test('connection-phase pre-selection beats --resume anchor and supports /settings controls', async () => {
    const tmp = makeHarnessTempDir('oma-preselect-resume-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });
    await previewStore.save({
      sessionId: 'sess-res-pre',
      cwd: tmp,
      title: 'Old Session',
      model: 'claude-opus-5-5',
      thoughtLevel: 'low',
      mode: 'accept-edits',
      preview: [],
    });

    const loadGate = Promise.withResolvers<void>();
    let loadSeen = false;
    let liveModel = 'gemini-4-neon';
    let liveThought = 'high';
    let liveMode = 'default';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const buildOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      previewStore,
      cliArgs: ['--resume', 'sess-res-pre'],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/load') {
          loadSeen = true;
          void loadGate.promise.then(() => {
            h.reply(msg.id, { sessionId: 'sess-res-pre', configOptions: buildOpts() });
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ configId: cid, value: val });
          if (cid === 'model') liveModel = val;
          else if (cid === 'thought_level') liveThought = val;
          else if (cid === 'mode') liveMode = val;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => loadSeen);

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await ctx.controller.submitInput('/mode plan');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');

    loadGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toContainEqual({ configId: 'model', value: 'gemini-4-carbon' });
    expect(setConfigCalls).toContainEqual({ configId: 'mode', value: 'plan' });
    await ctx.shutdown();

    const settingsGate = Promise.withResolvers<void>();
    let settingsNewSeen = false;
    let liveSettingsModel = 'gemini-4-neon';
    let liveSettingsMode = 'default';
    const settingsRpcCalls: Array<{ configId: string; value: string }> = [];
    const buildSettingsOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveSettingsModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      DEFAULT_TEST_CONFIG_OPTIONS[1]!,
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveSettingsMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];
    const ctxSettings = await createTestController({
      tmp,
      tag: 'settings-pre',
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          settingsNewSeen = true;
          void settingsGate.promise.then(() =>
            h.reply(msg.id, { sessionId: 'sess-settings-pre', configOptions: buildSettingsOpts() }),
          );
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          settingsRpcCalls.push({ configId: cid, value: val });
          if (cid === 'model') liveSettingsModel = val;
          else if (cid === 'mode') liveSettingsMode = val;
          h.reply(msg.id, { configOptions: buildSettingsOpts() });
          return true;
        }
      },
    });
    ctxSettings.start();
    await waitFor(() => settingsNewSeen);
    await ctxSettings.controller.submitInput('/settings session');
    await waitFor(() => Boolean(ctxSettings.controller.store.getState().settings));
    ctxSettings.testHost!.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'session.model',
      value: 'gemini-4-carbon',
    });
    await waitFor(() => ctxSettings.controller.store.getState().controls.currentModelId === 'gemini-4-carbon');
    ctxSettings.testHost!.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'session.mode',
      value: 'plan',
    });
    await waitFor(() => ctxSettings.controller.store.getState().controls.currentModeId === 'plan');
    ctxSettings.controller.store.closeSettings();

    settingsGate.resolve();
    await ctxSettings.controller.readyPromise;
    await waitFor(() => ctxSettings.controller.store.getState().isReady);
    expect(settingsRpcCalls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'mode', value: 'plan' },
    ]);
    await ctxSettings.shutdown();
  });

  test('conflict fallback (FM-3 & FM-4): removed pre-selected model falls back with warning toast & clean recent_models; out-of-range thought clamps', async () => {
    const tmp = makeHarnessTempDir('oma-conflict-');
    const dataDirRemoved = join(tmp, 'data-removed');

    const cacheWithRemoved = makeSampleCatalog({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'retired-ultra-99', name: 'Retired Ultra 99' },
          ],
        },
        DEFAULT_TEST_CONFIG_OPTIONS[1]!,
        DEFAULT_TEST_CONFIG_OPTIONS[2]!,
      ],
      modelThoughtLevels: {
        'gemini-4-neon': [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
        ],
        'retired-ultra-99': [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    });
    await saveModelCatalogCache(cacheWithRemoved, { dataDir: dataDirRemoved });

    const gateA = Promise.withResolvers<void>();
    let newSeenA = false;
    const ctxA = await createTestController({
      tmp,
      tag: 'removed',
      controllerOptions: { dataDir: dataDirRemoved },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSeenA = true;
          void gateA.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-removed-1',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
      },
    });
    ctxA.start();
    await waitFor(() => newSeenA);

    await ctxA.controller.submitInput('/model retired-ultra-99');
    expect(ctxA.controller.store.getState().controls.currentModelId).toBe('retired-ultra-99');

    gateA.resolve();
    await ctxA.controller.readyPromise;
    await waitFor(() => ctxA.controller.store.getState().isReady);

    const stateA = ctxA.controller.store.getState();
    expect(stateA.controls.currentModelId).toBe('gemini-4-neon');
    expect(stateA.recentModels).not.toContain('retired-ultra-99');
    expect(
      stateA.toasts.some(
        t => t.tone === 'warning' && t.text.includes('retired-ultra-99') && t.text.includes('no longer available'),
      ),
    ).toBe(true);
    await ctxA.shutdown();

    const savedAfterA = loadModelCatalogCacheSync({ dataDir: dataDirRemoved });
    expect(savedAfterA?.modelThoughtLevels['retired-ultra-99']).toBeUndefined();

    const dataDirClamp = join(tmp, 'data-clamp');
    await saveModelCatalogCache(
      makeSampleCatalog({
        modelThoughtLevels: {
          'gemini-4-neon': [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
          'gemini-4-carbon': [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
        },
      }),
      { dataDir: dataDirClamp },
    );

    const gateB = Promise.withResolvers<void>();
    let newSeenB = false;
    let liveModelB = 'gemini-4-neon';
    let liveThoughtB = 'medium';
    const setConfigCallsB: Array<{ configId: string; value: string }> = [];

    const buildAuthB = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModelB,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThoughtB,
        options:
          liveModelB === 'gemini-4-carbon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ],
      },
      DEFAULT_TEST_CONFIG_OPTIONS[2]!,
    ];

    const ctxB = await createTestController({
      tmp,
      tag: 'clamp',
      controllerOptions: { dataDir: dataDirClamp },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSeenB = true;
          void gateB.promise.then(() => {
            h.reply(msg.id, { sessionId: 'sess-clamp-1', configOptions: buildAuthB() });
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCallsB.push({ configId: cid, value: val });
          if (cid === 'model') {
            liveModelB = val;
            liveThoughtB = 'medium';
          } else if (cid === 'thought_level') {
            liveThoughtB = val;
          }
          h.reply(msg.id, { configOptions: buildAuthB() });
          return true;
        }
      },
    });
    ctxB.start();
    await waitFor(() => newSeenB);

    await ctxB.controller.submitInput('/model gemini-4-carbon');
    await ctxB.controller.submitInput('/thought xhigh');
    expect(ctxB.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');

    gateB.resolve();
    await ctxB.controller.readyPromise;
    await waitFor(() => ctxB.controller.store.getState().isReady);

    expect(ctxB.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctxB.controller.store.getState().controls.currentThoughtLevel).toBe('high');
    expect(setConfigCallsB).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
    ]);
    await ctxB.shutdown();
  });

  test('open /model picker refreshes in place (D8 / FM-7) preserving query, scope, and selection (or falling back to first item if removed)', async () => {
    const tmp = makeHarnessTempDir('oma-live-picker-');
    const dataDir1 = join(tmp, 'data-keep');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir: dataDir1 });

    const gate1 = Promise.withResolvers<void>();
    let newSeen1 = false;
    const ctx1 = await createTestController({
      tmp,
      tag: 'picker-keep',
      controllerOptions: { dataDir: dataDir1 },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSeen1 = true;
          void gate1.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-picker-1',
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-4-neon',
                  options: [
                    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                    { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
                    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                  ],
                },
                DEFAULT_TEST_CONFIG_OPTIONS[1]!,
                DEFAULT_TEST_CONFIG_OPTIONS[2]!,
              ],
            });
          });
          return true;
        }
      },
    });

    ctx1.start();
    await waitFor(() => newSeen1);

    await ctx1.controller.submitInput('/model');
    await waitFor(() => ctx1.controller.store.getState().picker?.kind === 'model');
    ctx1.controller.store.setPickerScope('provider:google');
    ctx1.controller.store.updatePickerQuery('gemini');
    ctx1.controller.store.setPickerSelected('gemini-4-carbon');

    const beforeData = computePickerData(
      ctx1.controller.store.getState(),
      ctx1.controller.store.getState().picker!,
      [],
    );
    expect(beforeData.subtitle).toBe('Cached · connecting…');
    expect(beforeData.selectedId).toBe('gemini-4-carbon');
    expect(beforeData.visibleIds).not.toContain('gemini-4-argon');

    gate1.resolve();
    await ctx1.controller.readyPromise;
    await waitFor(() => ctx1.controller.store.getState().isReady);

    const pickerAfter = ctx1.controller.store.getState().picker;
    expect(pickerAfter?.kind).toBe('model');
    expect(pickerAfter?.query).toBe('gemini');
    expect(pickerAfter?.scope).toBe('provider:google');
    expect(pickerAfter?.selectedId).toBe('gemini-4-carbon');

    const afterData = computePickerData(
      ctx1.controller.store.getState(),
      pickerAfter!,
      [],
    );
    expect(afterData.subtitle).toBeUndefined();
    expect(afterData.visibleIds).toContain('gemini-4-argon');
    expect(afterData.selectedId).toBe('gemini-4-carbon');
    await ctx1.shutdown();

    const dataDir2 = join(tmp, 'data-drop');
    await saveModelCatalogCache(
      makeSampleCatalog({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-retired', name: 'Gemini 4 Retired' },
            ],
          },
          DEFAULT_TEST_CONFIG_OPTIONS[1]!,
          DEFAULT_TEST_CONFIG_OPTIONS[2]!,
        ],
      }),
      { dataDir: dataDir2 },
    );
    const gate2 = Promise.withResolvers<void>();
    let newSeen2 = false;
    const ctx2 = await createTestController({
      tmp,
      tag: 'picker-drop',
      controllerOptions: { dataDir: dataDir2 },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSeen2 = true;
          void gate2.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-picker-2',
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-4-neon',
                  options: [
                    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                  ],
                },
                DEFAULT_TEST_CONFIG_OPTIONS[1]!,
                DEFAULT_TEST_CONFIG_OPTIONS[2]!,
              ],
            });
          });
          return true;
        }
      },
    });
    ctx2.start();
    await waitFor(() => newSeen2);
    await ctx2.controller.submitInput('/model');
    await waitFor(() => ctx2.controller.store.getState().picker?.kind === 'model');
    ctx2.controller.store.updatePickerQuery('gemini');
    ctx2.controller.store.setPickerSelected('gemini-4-retired');

    gate2.resolve();
    await ctx2.controller.readyPromise;
    await waitFor(() => ctx2.controller.store.getState().isReady);

    const pickerAfter2 = ctx2.controller.store.getState().picker;
    expect(pickerAfter2?.kind).toBe('model');
    expect(pickerAfter2?.query).toBe('gemini');
    expect(pickerAfter2?.selectedId).toBe('gemini-4-neon');
    await ctx2.shutdown();
  });

  test('skips redundant set_config_option RPCs when startup defaults already match server defaults (D9)', async () => {
    const tmp = makeHarnessTempDir('oma-skip-rpc-');
    const dataDir = join(tmp, 'data-skip');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    const setConfigCalls: Array<{ configId: string; value: string }> = [];
    const ctx = await createTestController({
      tmp,
      tag: 'skip-defaults',
      config: {
        default_model: 'gemini-4-neon',
        default_thought: 'high',
        default_mode: 'default',
      },
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          setConfigCalls.push({ configId: String(p.configId ?? ''), value: String(p.value ?? '') });
          h.reply(msg.id, { configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
      },
    });

    await ctx.boot();
    expect(setConfigCalls).toEqual([]);
    await ctx.shutdown();

    const gate = Promise.withResolvers<void>();
    let seen = false;
    const preCalls: Array<{ configId: string; value: string }> = [];
    const ctxPreSame = await createTestController({
      tmp,
      tag: 'pre-same',
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          seen = true;
          void gate.promise.then(() =>
            h.reply(msg.id, { sessionId: 'sess-same-1', configOptions: DEFAULT_TEST_CONFIG_OPTIONS }),
          );
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          preCalls.push({ configId: String(p.configId ?? ''), value: String(p.value ?? '') });
          h.reply(msg.id, { configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
      },
    });
    ctxPreSame.start();
    await waitFor(() => seen);
    await ctxPreSame.controller.submitInput('/model gemini-4-neon');
    gate.resolve();
    await ctxPreSame.controller.readyPromise;
    await waitFor(() => ctxPreSame.controller.store.getState().isReady);
    expect(preCalls).toEqual([]);
    expect(ctxPreSame.controller.store.getState().recentModels).toContain('gemini-4-neon');
    await ctxPreSame.shutdown();
  });

  test('/logout deletes model_catalog.json and clears catalog + pending controls; auth_required clears pending controls (D5 / FM-5)', async () => {
    const tmp = makeHarnessTempDir('oma-logout-cache-');
    const dataDir = join(tmp, 'data-logout');

    const ctx = await createTestController({
      tmp,
      tag: 'logout',
      controllerOptions: { dataDir },
    });
    await ctx.boot();

    const cachePath = getModelCatalogCachePath({ dataDir });
    await waitFor(() => existsSync(cachePath));

    await ctx.controller.submitInput('/logout');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'auth_required');

    expect(existsSync(cachePath)).toBe(false);
    expect(ctx.controller.store.getState().controlsSource).toBe('empty');
    expect(ctx.controller.store.getState().controls.availableModels).toEqual([]);
    await ctx.shutdown();

    const dataDirAuth = join(tmp, 'data-auth');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir: dataDirAuth });
    const authGate = Promise.withResolvers<void>();
    let attempt = 0;
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const ctxAuth = await createTestController({
      tmp,
      tag: 'auth-req',
      controllerOptions: {
        dataDir: dataDirAuth,
        runLogin: async () => 0,
      },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          attempt += 1;
          if (attempt === 1) {
            void authGate.promise.then(() => {
              h.replyError(msg.id, -32000, 'Authentication required');
            });
            return true;
          }
          h.reply(msg.id, { sessionId: 'sess-after-login', configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          setConfigCalls.push({ configId: String(p.configId ?? ''), value: String(p.value ?? '') });
          h.reply(msg.id, { configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
      },
    });
    ctxAuth.start();
    await waitFor(() => attempt === 1);

    await ctxAuth.controller.submitInput('/model gemini-4-carbon');
    expect(ctxAuth.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');

    authGate.resolve();
    await waitFor(() => ctxAuth.controller.store.getState().connectionStatus === 'auth_required');

    await ctxAuth.controller.submitInput('/login');
    await waitFor(() => ctxAuth.controller.store.getState().isReady);
    expect(setConfigCalls).toEqual([]);
    expect(ctxAuth.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    await ctxAuth.shutdown();
  });

  test('crash and retry during startup preserves cached catalog and pending pre-selection (FM-6)', async () => {
    const tmp = makeHarnessTempDir('oma-crash-retry-');
    const dataDir = join(tmp, 'data-crash');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    let attempt = 0;
    let liveModel = 'gemini-4-neon';
    let liveMode = 'default';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const buildOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      DEFAULT_TEST_CONFIG_OPTIONS[1]!,
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          attempt += 1;
          if (attempt === 1) {
            return true;
          }
          h.reply(msg.id, { sessionId: 'sess-recovered-1', configOptions: buildOpts() });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ configId: cid, value: val });
          if (cid === 'model') liveModel = val;
          else if (cid === 'mode') liveMode = val;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => attempt === 1);

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await ctx.controller.submitInput('/mode plan');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');

    ctx.acp.crash(1);
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'crashed');
    expect(ctx.controller.store.getState().controlsSource).toBe('cached');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');

    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.crash-banner.end',
      act: 'click',
    });
    await waitFor(() => ctx.controller.store.getState().isReady);

    expect(attempt).toBe(2);
    expect(ctx.controller.store.getState().controlsSource).toBe('authoritative');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'mode', value: 'plan' },
    ]);
    await ctx.shutdown();
  });

  test('supports Orchestrator variant alignment, single-agent collapse, Shift+Tab / thinking cycle during connection, and config_option_update persistence', async () => {
    const tmp = makeHarnessTempDir('oma-orch-cycle-');
    const dataDir = join(tmp, 'data-orch');
    const agySettingsPath = join(tmp, 'agy-settings.json');
    await saveModelCatalogCache(
      makeSampleCatalog({
        currentModelId: 'gemini-pro-orchestrator',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-pro-orchestrator',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              { value: 'gemini-pro-orchestrator', name: 'Orchestrator Carbon' },
              { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon' },
            ],
          },
          DEFAULT_TEST_CONFIG_OPTIONS[2]!,
        ],
        modelThoughtLevels: {
          'gemini-4-neon': [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
          'gemini-pro-orchestrator': [],
          'gemini-pro-orchestrator-neon': [],
        },
      }),
      { dataDir },
    );

    const gate = Promise.withResolvers<void>();
    let newSeen = false;
    let liveModel = 'gemini-pro-orchestrator';
    let liveThought = 'high';
    let liveMode = 'default';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];
    const buildOpts = (extraModel?: { value: string; name: string }): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator Carbon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon' },
          ...(extraModel ? [extraModel] : []),
        ],
      },
      ...(liveModel.includes('orchestrator')
        ? []
        : [
            {
              id: 'thought_level',
              name: 'Thought Level',
              category: 'thought_level',
              type: 'select' as const,
              currentValue: liveThought,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ],
            },
          ]),
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir, agySettingsPath },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSeen = true;
          void gate.promise.then(() =>
            h.reply(msg.id, { sessionId: 'sess-orch-1', configOptions: buildOpts() }),
          );
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ configId: cid, value: val });
          if (cid === 'model') liveModel = val;
          else if (cid === 'thought_level') liveThought = val;
          else if (cid === 'mode') liveMode = val;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSeen);

    await ctx.controller.submitInput('/settings session');
    await waitFor(() => Boolean(ctx.controller.store.getState().settings));
    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.settings',
      act: 'pick-planner',
    });
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'planner');
    ctx.controller.store.setPickerSelected('gemini-4-neon');
    ctx.host.input.emit('\r');
    await waitFor(
      () => ctx.controller.store.getState().controls.currentModelId === 'gemini-pro-orchestrator-neon',
    );

    await ctx.controller.cycleThinkingLevel();
    expect(ctx.controller.store.getState().orchestratorSettings.planner).toBe('Gemini 4 Neon (Extra)');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-pro-orchestrator-neon');

    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.settings',
      act: 'pick-executor',
    });
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'executor');
    ctx.controller.store.setPickerSelected('gemini-4-neon');
    ctx.host.input.emit('\r');
    await waitFor(
      () => ctx.controller.store.getState().orchestratorSettings.executor === 'Gemini 4 Neon (High)',
    );
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-pro-orchestrator-neon');

    await ctx.controller.cycleThinkingLevel();
    await ctx.controller.cycleThinkingLevel();
    await ctx.controller.cycleThinkingLevel();
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('high');

    await ctx.controller.cycleThinkingLevel();
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');

    await ctx.controller.cycleMode();
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('accept-edits');

    gate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('accept-edits');
    expect(setConfigCalls).toEqual([
      { configId: 'model', value: 'gemini-4-neon' },
      { configId: 'thought_level', value: 'xhigh' },
      { configId: 'mode', value: 'accept-edits' },
    ]);

    ctx.acp.sendUpdate('sess-orch-1', {
      sessionUpdate: 'config_option_update',
      configOptions: buildOpts({ value: 'gemini-4-live-new', name: 'Gemini 4 Live New' }),
    });
    await waitFor(() =>
      ctx.controller.store.getState().controls.availableModels.some(m => m.value === 'gemini-4-live-new'),
    );
    await ctx.shutdown();

    const updatedDisk = loadModelCatalogCacheSync({ dataDir });
    const modelOpt = updatedDisk?.configOptions.find(o => o.id === 'model');
    expect(
      modelOpt?.options.some(o => 'value' in o && o.value === 'gemini-4-live-new'),
    ).toBe(true);
  });

  test('--plain mode (runPlainRepl) neither reads nor mutates model_catalog.json or sessions_index.json', async () => {
    const tmp = makeHarnessTempDir('oma-plain-iso-');
    const prevXdg = process.env['XDG_DATA_HOME'];
    const prevLocalAppData = process.env['LOCALAPPDATA'];
    const coldXdgDir = join(tmp, 'xdg-cold');
    const seededXdgDir = join(tmp, 'xdg-seeded');

    const makePlainAdapter = (): PlainAcpAdapter => ({
      async start() {},
      async initialize() {
        return { agentInfo: { name: 'agy', version: '1.5.25' } };
      },
      async newSession() {
        return {
          sessionId: 'plain-1',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'plain-live-model',
              options: [{ value: 'plain-live-model', name: 'Plain Live Model' }],
            },
            DEFAULT_TEST_CONFIG_OPTIONS[1]!,
            DEFAULT_TEST_CONFIG_OPTIONS[2]!,
          ],
        };
      },
      async loadSession() {
        return { sessionId: 'plain-1' };
      },
      async listSessions() {
        return [
          {
            sessionId: 'plain-remote-1',
            cwd: tmp,
            title: 'Plain Remote Session',
            updatedAt: '2026-12-06T12:30:00.000Z',
          },
        ];
      },
      async prompt() {
        return { stopReason: 'end_turn' };
      },
      async setConfigOption() {},
      async cancel() {},
      async closeSession() {},
      async shutdown() {},
      onUpdate() {},
      onPermission() {},
    });

    try {
      process.env['XDG_DATA_HOME'] = coldXdgDir;
      process.env['LOCALAPPDATA'] = coldXdgDir;
      const coldEnv = { XDG_DATA_HOME: coldXdgDir, LOCALAPPDATA: coldXdgDir };

      const stdin1 = new PassThrough();
      let out1 = '';
      const code1Promise = runPlainRepl({
        cli: parseCliArgs(['--plain']),
        cwd: tmp,
        adapter: makePlainAdapter(),
        stdin: stdin1,
        stdout: { write: (chunk: string) => { out1 += chunk; return true; } },
        stderr: { write: () => true },
      });
      stdin1.write('/quit\n');
      stdin1.end();
      expect(await code1Promise).toBe(0);
      expect(out1).toBeDefined();
      expect(existsSync(getModelCatalogCachePath({ env: coldEnv }))).toBe(false);
      expect(existsSync(getSessionIndexCachePath({ env: coldEnv }))).toBe(false);

      process.env['XDG_DATA_HOME'] = seededXdgDir;
      process.env['LOCALAPPDATA'] = seededXdgDir;
      const seededEnv = { XDG_DATA_HOME: seededXdgDir, LOCALAPPDATA: seededXdgDir };
      await saveModelCatalogCache(makeSampleCatalog({ currentModelId: 'gemini-4-carbon' }), {
        env: seededEnv,
      });
      await saveSessionIndexCache(
        buildSessionIndexCache(
          [{ sessionId: 'seeded-sess-1', cwd: tmp, title: 'Seeded', updatedAt: '2026-12-06T10:00:00.000Z' }],
          '2026-12-06T10:00:00.000Z',
        )!,
        { env: seededEnv },
      );
      const modelCachePath = getModelCatalogCachePath({ env: seededEnv });
      const sessionIndexPath = getSessionIndexCachePath({ env: seededEnv });
      const beforeModelBytes = readFileSync(modelCachePath, 'utf8');
      const beforeIndexBytes = readFileSync(sessionIndexPath, 'utf8');

      const stdin2 = new PassThrough();
      let out2 = '';
      const code2Promise = runPlainRepl({
        cli: parseCliArgs(['--plain']),
        cwd: tmp,
        adapter: makePlainAdapter(),
        stdin: stdin2,
        stdout: { write: (chunk: string) => { out2 += chunk; return true; } },
        stderr: { write: () => true },
      });
      stdin2.write('/quit\n');
      stdin2.end();
      expect(await code2Promise).toBe(0);
      expect(out2).not.toContain('gemini-4-carbon');
      expect(readFileSync(modelCachePath, 'utf8')).toBe(beforeModelBytes);
      expect(readFileSync(sessionIndexPath, 'utf8')).toBe(beforeIndexBytes);
    } finally {
      if (prevXdg === undefined) {
        delete process.env['XDG_DATA_HOME'];
      } else {
        process.env['XDG_DATA_HOME'] = prevXdg;
      }
      if (prevLocalAppData === undefined) {
        delete process.env['LOCALAPPDATA'];
      } else {
        process.env['LOCALAPPDATA'] = prevLocalAppData;
      }
    }
  });

  test('session/new returning no control fields clears stale cached controls instead of staying stuck in cached state', async () => {
    const tmp = makeHarnessTempDir('oma-empty-live-controls-');
    const dataDir = join(tmp, 'shared-data');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc(msg, h) {
        if (msg.method === 'session/new') {
          h.reply(msg.id, { sessionId: 'sess-no-controls' });
          return true;
        }
      },
    });

    expect(ctx.controller.store.getState().controlsSource).toBe('cached');
    expect(ctx.controller.store.getState().controls.availableModels.length).toBeGreaterThan(0);

    await ctx.boot();

    const state = ctx.controller.store.getState();
    expect(state.controlsSource).toBe('empty');
    expect(state.controls.availableModels).toEqual([]);
    expect(state.controls.currentModelId).toBeNull();

    await ctx.shutdown();
  });

  test('typing / during initializing opens slash completion immediately and /resume paints cached sessions before initialize and session/new resolve', async () => {
    const tmp = makeHarnessTempDir('oma-init-slash-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });
    await previewStore.save({
      sessionId: 'sess-cache-a',
      cwd: tmp,
      title: 'Cached Alpha',
      updatedAt: '2026-12-06T11:00:00.000Z',
      preview: [],
    });
    await previewStore.save({
      sessionId: 'sess-cache-b',
      cwd: tmp,
      title: 'Cached Beta',
      updatedAt: '2026-12-06T10:00:00.000Z',
      preview: [],
    });

    const initGate = Promise.withResolvers<void>();
    const newSessionGate = Promise.withResolvers<void>();
    let initSeen = false;
    let newSessionSeen = false;
    let listCalls = 0;

    const ctx = await createTestController({
      tmp,
      previewStore,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'initialize') {
          initSeen = true;
          void initGate.promise.then(() => {
            h.reply(msg.id, {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
              agentCapabilities: { loadSession: true },
            });
          });
          return true;
        }
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-init-new',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
        if (msg.method === 'session/list') {
          listCalls += 1;
          h.reply(msg.id, {
            sessions: [
              { sessionId: 'sess-cache-a', cwd: tmp, title: 'Cached Alpha', updatedAt: '2026-12-06T11:00:00.000Z' },
              { sessionId: 'sess-remote-c', cwd: tmp, title: 'Remote Gamma', updatedAt: '2026-12-06T12:00:00.000Z' },
            ],
            nextCursor: null,
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => initSeen);
    await waitFor(() => Boolean(ctx.replayWire().get('dock.composer.line.input')));

    const initialEditor = ctx.replayWire().get('dock.composer.line.input');
    expect(initialEditor?.p?.['typeahead']).toBe(false);
    expect(initialEditor?.p?.['sendable']).toBe(false);

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 0,
      to: 0,
      text: '/',
      cursor: 1,
      len: 0,
    });
    await waitFor(() => ctx.controller.store.getState().completion.open);
    const completionItems = ctx.controller.store.getState().completion.items.map(item => item.value);
    expect(completionItems).toContain('resume');
    expect(completionItems).toContain('model');

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 1,
      to: 1,
      text: 'resume',
      cursor: 7,
      len: 1,
    });
    await waitFor(() => ctx.controller.store.draft.text === '/resume');
    ctx.host.input.emit('\r');

    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.length === 2,
    );
    expect(ctx.controller.store.getState().connectionStatus).toBe('initializing');
    expect(ctx.controller.store.getState().picker?.sessions.map(s => s.sessionId).sort()).toEqual([
      'sess-cache-a',
      'sess-cache-b',
    ]);
    expect(listCalls).toBe(0);

    initGate.resolve();
    await waitFor(() => newSessionSeen && listCalls === 1 && ctx.controller.store.getState().picker?.loading === false);
    expect(ctx.controller.store.getState().isReady).toBe(false);
    expect(ctx.controller.store.getState().picker?.sessions.map(s => s.sessionId)).toContain('sess-remote-c');

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);
    await ctx.shutdown();
  });

  test('selecting a session in /resume during initializing queues resume, closes throwaway session, loads target, and applies staged controls', async () => {
    const tmp = makeHarnessTempDir('oma-queue-resume-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });
    await previewStore.save({
      sessionId: 'sess-target-1',
      cwd: tmp,
      title: 'Fix Auth Bug',
      model: 'claude-opus-5-5',
      thoughtLevel: 'low',
      mode: 'accept-edits',
      updatedAt: '2026-12-06T11:30:00.000Z',
      preview: [],
    });

    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;
    const closedSessionIds: string[] = [];
    const loadedSessionIds: string[] = [];
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
    let liveModel = 'gemini-4-neon';
    let liveThought = 'high';
    let liveMode = 'default';

    const buildOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      previewStore,
      sessions: [
        { sessionId: 'sess-target-1', cwd: tmp, title: 'Fix Auth Bug', updatedAt: '2026-12-06T11:30:00.000Z' },
      ],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, { sessionId: 'sess-throwaway-1', configOptions: buildOpts() });
          });
          return true;
        }
        if (msg.method === 'session/close') {
          const sid = String((msg.params ?? {})['sessionId'] ?? '');
          if (sid) closedSessionIds.push(sid);
          h.reply(msg.id, {});
          if (h.shuttingDown) h.crash(0);
          return true;
        }
        if (msg.method === 'session/load') {
          const sid = String((msg.params ?? {})['sessionId'] ?? '');
          loadedSessionIds.push(sid);
          h.sendUpdate(sid, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'Previous question' },
          });
          h.sendUpdate(sid, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Previous answer' },
          });
          h.reply(msg.id, { sessionId: sid, configOptions: buildOpts() });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { sessionId?: string; configId?: string; value?: string };
          const sid = String(p.sessionId ?? '');
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ sessionId: sid, configId: cid, value: val });
          if (cid === 'model') liveModel = val;
          else if (cid === 'thought_level') liveThought = val;
          else if (cid === 'mode') liveMode = val;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await ctx.controller.submitInput('/mode plan');

    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-target-1'),
    );
    ctx.controller.store.setPickerSelected('sess-target-1');
    ctx.host.input.emit('\r');

    await waitFor(() => ctx.controller.store.getState().picker === null);
    expect(loadedSessionIds).toEqual([]);
    expect(ctx.controller.store.getState().isReady).toBe(false);
    expect(
      ctx.controller.store.getState().toasts.some(t => t.text.includes('Queued resume: Fix Auth Bug')),
    ).toBe(true);

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    const readyState = ctx.controller.store.getState();
    expect(closedSessionIds).toContain('sess-throwaway-1');
    expect(loadedSessionIds).toEqual(['sess-target-1']);
    expect(readyState.sessionId).toBe('sess-target-1');
    expect(readyState.sessionTitle).toBe('Fix Auth Bug');
    expect(readyState.controls.currentModelId).toBe('gemini-4-carbon');
    expect(readyState.controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toEqual([
      { sessionId: 'sess-target-1', configId: 'model', value: 'gemini-4-carbon' },
      { sessionId: 'sess-target-1', configId: 'mode', value: 'plan' },
    ]);
    expect(readyState.toasts.some(t => t.text.includes('Resumed session Fix Auth Bug'))).toBe(true);
    expect(ctx.controller.store.transcript.turns.length).toBe(1);
    await ctx.shutdown();

    const clearGate = Promise.withResolvers<void>();
    let clearNewSeen = false;
    const clearLoads: string[] = [];
    const ctxClear = await createTestController({
      tmp,
      tag: 'clear-queue',
      previewStore,
      sessions: [
        { sessionId: 'sess-target-1', cwd: tmp, title: 'Fix Auth Bug', updatedAt: '2026-12-06T11:30:00.000Z' },
      ],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          clearNewSeen = true;
          void clearGate.promise.then(() => {
            h.reply(msg.id, { sessionId: 'sess-fresh-only', configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          });
          return true;
        }
        if (msg.method === 'session/load') {
          clearLoads.push(String((msg.params ?? {})['sessionId'] ?? ''));
          h.reply(msg.id, { sessionId: 'sess-target-1', configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
      },
    });
    ctxClear.start();
    await waitFor(() => clearNewSeen);
    await ctxClear.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctxClear.controller.store.getState().picker?.kind === 'resume' &&
        ctxClear.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-target-1'),
    );
    ctxClear.controller.store.setPickerSelected('sess-target-1');
    ctxClear.host.input.emit('\r');
    await waitFor(() => ctxClear.controller.store.getState().picker === null);

    await ctxClear.controller.submitInput('/new');
    expect(
      ctxClear.controller.store.getState().activeToast?.text,
    ).toBe('Cleared queued resume; starting a new session…');

    clearGate.resolve();
    await ctxClear.controller.readyPromise;
    await waitFor(() => ctxClear.controller.store.getState().isReady);
    expect(clearLoads).toEqual([]);
    expect(ctxClear.controller.store.getState().sessionId).toBe('sess-fresh-only');
    await ctxClear.shutdown();
  });

  test('queued resume failing with -32002 deletes stale anchor, warns user, and falls back cleanly to a ready new session', async () => {
    const tmp = makeHarnessTempDir('oma-queue-resume-404-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await previewStore.save({
      sessionId: 'sess-missing-404',
      cwd: tmp,
      title: 'Deleted Session',
      updatedAt: '2026-12-06T09:00:00.000Z',
      preview: [],
    });
    expect(await previewStore.load('sess-missing-404')).not.toBeNull();

    const firstNewGate = Promise.withResolvers<void>();
    let newCount = 0;
    const closedSessionIds: string[] = [];

    const ctx = await createTestController({
      tmp,
      previewStore,
      sessions: [
        { sessionId: 'sess-missing-404', cwd: tmp, title: 'Deleted Session', updatedAt: '2026-12-06T09:00:00.000Z' },
      ],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newCount += 1;
          const attempt = newCount;
          if (attempt === 1) {
            void firstNewGate.promise.then(() => {
              h.reply(msg.id, { sessionId: 'sess-throwaway-1', configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
            });
            return true;
          }
          h.reply(msg.id, { sessionId: 'sess-fallback-2', configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
        if (msg.method === 'session/close') {
          const sid = String((msg.params ?? {})['sessionId'] ?? '');
          if (sid) closedSessionIds.push(sid);
          h.reply(msg.id, {});
          if (h.shuttingDown) h.crash(0);
          return true;
        }
        if (msg.method === 'session/load') {
          h.replyError(msg.id, -32002, 'Session not found');
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newCount === 1);

    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-missing-404'),
    );
    ctx.controller.store.setPickerSelected('sess-missing-404');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);

    firstNewGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    const state = ctx.controller.store.getState();
    expect(closedSessionIds).toContain('sess-throwaway-1');
    expect(newCount).toBe(2);
    expect(state.sessionId).toBe('sess-fallback-2');
    expect(state.connectionStatus).toBe('ready');
    expect(
      state.toasts.some(
        t => t.tone === 'warning' && t.text.includes('Deleted Session') && t.text.includes('starting a new session'),
      ),
    ).toBe(true);
    await waitFor(async () => (await previewStore.load('sess-missing-404')) === null);
    await ctx.shutdown();
  });

  test('cached availableCommands enable instant / skill & plugin completion during initializing, refresh live on update, and clear on /logout', async () => {
    const tmp = makeHarnessTempDir('oma-init-skills-');
    const dataDir = join(tmp, 'shared-data');
    await saveModelCatalogCache(
      makeSampleCatalog({
        availableCommands: [
          {
            name: 'grill-with-spec',
            description: 'Interview and write a spec',
            input: { hint: '<topic>' },
          },
          {
            name: 'poteto-mode',
            description: 'Poteto workflow',
          },
          {
            name: 'plugin:pstack:review',
            description: 'Review diff',
          },
        ],
      }),
      { dataDir },
    );

    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-skills-1',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);
    expect(ctx.controller.store.getState().connectionStatus).toBe('initializing');
    expect(ctx.controller.store.commands.getAcpCommands().map(c => c.name)).toEqual([
      'grill-with-spec',
      'poteto-mode',
      'plugin:pstack:review',
    ]);

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 0,
      to: 0,
      text: '/',
      cursor: 1,
      len: 0,
    });
    await waitFor(() => ctx.controller.store.getState().completion.open);
    const rootItems = ctx.controller.store.getState().completion.items.map(i => i.value);
    expect(rootItems).toContain('skill:');
    expect(rootItems).toContain('plugin:');

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 1,
      to: 1,
      text: 'plugin:',
      cursor: 8,
      len: 1,
    });
    await waitFor(() =>
      ctx.controller.store.getState().completion.items.some(i => i.value === 'plugin:pstack:review'),
    );

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 1,
      to: 8,
      text: 'skill:',
      cursor: 7,
      len: 8,
    });
    await waitFor(() =>
      ctx.controller.store.getState().completion.items.some(i => i.value === 'grill-with-spec'),
    );

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);
    expect(ctx.controller.store.getState().completion.open).toBe(true);

    ctx.acp.sendUpdate('sess-skills-1', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        {
          name: 'live-new-skill',
          description: 'Fresh from backend',
          input: { hint: '<arg>' },
          _meta: { secret: 'strip-on-save' },
        },
        {
          name: 'plugin:pstack:ship',
          description: 'Ship stack',
        },
      ],
    });

    await waitFor(() =>
      ctx.controller.store.getState().completion.items.some(i => i.value === 'live-new-skill'),
    );
    expect(
      ctx.controller.store.getState().completion.items.some(i => i.value === 'grill-with-spec'),
    ).toBe(false);

    await waitFor(() =>
      Boolean(
        loadModelCatalogCacheSync({ dataDir })?.availableCommands?.some(
          c => c.name === 'live-new-skill',
        ),
      ),
    );
    const diskText = readFileSync(getModelCatalogCachePath({ dataDir }), 'utf8');
    expect(diskText).not.toContain('strip-on-save');
    expect(loadModelCatalogCacheSync({ dataDir })?.availableCommands).toEqual([
      {
        name: 'live-new-skill',
        description: 'Fresh from backend',
        input: { hint: '<arg>' },
      },
      {
        name: 'plugin:pstack:ship',
        description: 'Ship stack',
      },
    ]);

    await ctx.controller.submitInput('/logout');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'auth_required');
    expect(ctx.controller.store.commands.getAcpCommands()).toEqual([]);
    expect(existsSync(getModelCatalogCachePath({ dataDir }))).toBe(false);

    await ctx.shutdown();
  });

  test('sessions_index.json makes /resume render immediately with state=ready and syncing subtitle before session/list resolves, then updates and clears on /logout', async () => {
    const tmp = makeHarnessTempDir('oma-resume-index-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir });

    await previewStore.save({
      sessionId: 'sess-both',
      cwd: tmp,
      title: 'Local Preview Title',
      model: 'gemini-4-neon',
      turnCount: 1,
      updatedAt: '2026-12-06T10:00:00.000Z',
      preview: [{ role: 'user', text: 'Hello from preview' }],
    });
    await previewStore.save({
      sessionId: 'sess-fresh-local',
      cwd: tmp,
      title: 'Brand New Chat After Last Sync',
      turnCount: 1,
      updatedAt: '2026-12-06T11:40:00.000Z',
      preview: [{ role: 'user', text: 'Started after last session/list' }],
    });
    await previewStore.save({
      sessionId: 'sess-empty-anchor',
      cwd: tmp,
      title: 'New Session',
      turnCount: 0,
      updatedAt: '2026-12-06T11:45:00.000Z',
      preview: [],
    });
    await previewStore.save({
      sessionId: 'sess-stale-deleted',
      cwd: tmp,
      title: 'Deleted On Backend',
      turnCount: 2,
      updatedAt: '2026-12-06T09:00:00.000Z',
      preview: [{ role: 'user', text: 'Old deleted chat' }],
    });

    const seedIndex = buildSessionIndexCache(
      [
        {
          sessionId: 'sess-remote-index-only',
          cwd: tmp,
          title: 'Remote Index Only',
          updatedAt: '2026-12-06T11:30:00.000Z',
        },
        {
          sessionId: 'sess-both',
          cwd: tmp,
          title: 'Indexed Both',
          updatedAt: '2026-12-06T10:30:00.000Z',
        },
      ],
      '2026-12-06T11:35:00.000Z',
    );
    expect(await saveSessionIndexCache(seedIndex!, { dataDir })).toBe(true);

    const listGate = Promise.withResolvers<void>();
    const newSessionGate = Promise.withResolvers<void>();
    let listSeen = false;

    const ctx = await createTestController({
      tmp,
      previewStore,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-live-1',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
        if (msg.method === 'session/list') {
          listSeen = true;
          void listGate.promise.then(() => {
            h.reply(msg.id, {
              sessions: [
                {
                  sessionId: 'sess-fresh-remote',
                  cwd: tmp,
                  title: 'Fresh Authoritative',
                  updatedAt: '2026-12-06T12:00:00.000Z',
                  _meta: { secret: 'strip-me' },
                },
                {
                  sessionId: 'sess-both',
                  cwd: tmp,
                  title: 'Authoritative Both',
                  updatedAt: '2026-12-06T10:30:00.000Z',
                },
              ],
              nextCursor: null,
            });
          });
          return true;
        }
      },
    });

    ctx.start();
    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.length === 3,
    );

    const pickerBefore = ctx.controller.store.getState().picker!;
    expect(pickerBefore.loading).toBe(true);
    expect(pickerBefore.sessions.map(s => s.sessionId).sort()).toEqual([
      'sess-both',
      'sess-fresh-local',
      'sess-remote-index-only',
    ]);
    const mergedBoth = pickerBefore.sessions.find(s => s.sessionId === 'sess-both');
    expect(mergedBoth?.model).toBe('gemini-4-neon');
    expect(mergedBoth?.preview?.[0]?.text).toBe('Hello from preview');

    const wireBefore = ctx.replayWire();
    const pickerNodeBefore = wireBefore.get('layer.modal');
    expect(pickerNodeBefore?.p?.['state']).toBe('ready');
    expect(pickerNodeBefore?.p?.['subtitle']).toBe('Cached · syncing sessions…');
    const wireItemsBefore = (pickerNodeBefore?.p?.['items'] ?? []) as Array<{ id: string }>;
    expect(wireItemsBefore.map(i => i.id)).toContain('sess-remote-index-only');
    expect(wireItemsBefore.map(i => i.id)).toContain('sess-both');
    expect(wireItemsBefore.map(i => i.id)).toContain('sess-fresh-local');
    expect(wireItemsBefore.map(i => i.id)).not.toContain('sess-empty-anchor');
    expect(wireItemsBefore.map(i => i.id)).not.toContain('sess-stale-deleted');

    await waitFor(() => listSeen);
    listGate.resolve();
    await waitFor(() => ctx.controller.store.getState().picker?.loading === false);

    const wireAfter = ctx.replayWire();
    const pickerNodeAfter = wireAfter.get('layer.modal');
    expect(pickerNodeAfter?.p?.['state']).toBe('ready');
    expect(pickerNodeAfter?.p?.['subtitle']).toBeUndefined();
    const wireItemsAfter = (pickerNodeAfter?.p?.['items'] ?? []) as Array<{ id: string }>;
    expect(wireItemsAfter.map(i => i.id)).toEqual(['sess-fresh-remote', 'sess-both']);

    ctx.controller.store.closePicker();
    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => ctx.controller.store.getState().isReady);

    await waitFor(async () => {
      const idx = await loadSessionIndexCache({ dataDir });
      return Boolean(idx?.sessions.some(s => s.sessionId === 'sess-fresh-remote'));
    });
    const idxDiskText = readFileSync(getSessionIndexCachePath({ dataDir }), 'utf8');
    expect(idxDiskText).not.toContain('strip-me');
    expect(idxDiskText).not.toContain('_meta');

    await ctx.controller.submitInput('/logout');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'auth_required');
    expect(existsSync(getModelCatalogCachePath({ dataDir }))).toBe(false);
    expect(existsSync(getSessionIndexCachePath({ dataDir }))).toBe(false);

    await ctx.shutdown();
  });

  test('Option 3A: prompts and cached passthrough skills queue during initializing, support Alt+Up/Esc, survive queued /resume, hide Now until ready, and auto-drain FIFO', async () => {
    const tmp = makeHarnessTempDir('oma-init-queue-3a-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await saveModelCatalogCache(
      makeSampleCatalog({
        availableCommands: [
          {
            name: 'grill-with-spec',
            description: 'Interview and write a spec',
            input: { hint: '<topic>' },
          },
        ],
      }),
      { dataDir },
    );
    await previewStore.save({
      sessionId: 'sess-resume-target',
      cwd: tmp,
      title: 'Target Session',
      updatedAt: '2026-12-06T11:30:00.000Z',
      preview: [],
    });

    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;
    const promptGates = new Map<string, PromiseWithResolvers<void>>();
    const sentToSessions: Array<{ sessionId: string; text: string }> = [];

    const ctx = await createTestController({
      tmp,
      previewStore,
      sessions: [
        {
          sessionId: 'sess-resume-target',
          cwd: tmp,
          title: 'Target Session',
          updatedAt: '2026-12-06T11:30:00.000Z',
        },
      ],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-throwaway-q',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
        if (msg.method === 'session/load') {
          const sid = String((msg.params ?? {})['sessionId'] ?? '');
          h.reply(msg.id, { sessionId: sid, configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
        if (msg.method === 'session/prompt') {
          const p = (msg.params ?? {}) as {
            sessionId?: string;
            prompt?: Array<{ type: string; text?: string }>;
          };
          const sid = String(p.sessionId ?? '');
          const txt = (p.prompt ?? [])
            .filter(b => b.type === 'text')
            .map(b => b.text ?? '')
            .join('\n');
          sentToSessions.push({ sessionId: sid, text: txt });
          const gate = Promise.withResolvers<void>();
          promptGates.set(txt, gate);
          void gate.promise.then(() => {
            h.sendUpdate(sid, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `Ack: ${txt}` },
            });
            h.reply(msg.id, { stopReason: 'end_turn' });
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);
    expect(ctx.controller.store.getState().connectionStatus).toBe('initializing');

    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 0,
      to: 0,
      text: 'Explain how bootstrap works',
      cursor: 27,
      len: 0,
    });
    await waitFor(() => ctx.controller.store.draft.text === 'Explain how bootstrap works');
    ctx.host.input.emit('\r');

    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 1);
    expect(ctx.controller.store.draft.text).toBe('');
    expect(sentToSessions).toHaveLength(0);

    const queueNodesInit = [...ctx.replayWire().values()];
    expect(queueNodesInit.some(n => n.p['role'] === 'omp.queue')).toBe(true);
    const queueItemInit = queueNodesInit.find(n => n.p['role'] === 'omp.queue.item');
    expect(queueItemInit?.p['title']).toBe('Queued · sends once connected');
    expect(
      queueNodesInit.some(
        n =>
          n.p['role'] === 'omp.queue.edit' &&
          (n.p['actions'] as Record<string, unknown> | undefined)?.['click'] === 'queue.steer',
      ),
    ).toBe(false);
    expect(
      queueNodesInit.some(
        n =>
          n.p['role'] === 'omp.queue.edit' &&
          (n.p['actions'] as Record<string, unknown> | undefined)?.['click'] === 'queue.edit',
      ),
    ).toBe(true);

    await ctx.controller.submitInput('/grill-with-spec auth');
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'Explain how bootstrap works',
      '/grill-with-spec auth',
    ]);
    expect(sentToSessions).toHaveLength(0);

    await ctx.controller.handleKey(mkKey('up', { alt: true }));
    expect(ctx.controller.store.draft.text).toBe('/grill-with-spec auth');
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'Explain how bootstrap works',
    ]);

    ctx.controller.store.draft.setText('/grill-with-spec caching');
    await ctx.controller.handleKey(mkKey('enter'));
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'Explain how bootstrap works',
      '/grill-with-spec caching',
    ]);

    await ctx.controller.handleKey(mkKey('escape'));
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.draft.text).toBe(
      'Explain how bootstrap works\n\n/grill-with-spec caching',
    );

    ctx.controller.store.draft.reset();
    await ctx.controller.submitInput('First startup prompt');
    await ctx.controller.submitInput('/grill-with-spec final');
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'First startup prompt',
      '/grill-with-spec final',
    ]);

    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-resume-target'),
    );
    ctx.controller.store.setPickerSelected('sess-resume-target');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(2);
    expect(sentToSessions).toHaveLength(0);

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => sentToSessions.length === 1);
    expect(ctx.controller.store.getState().sessionId).toBe('sess-resume-target');
    expect(sentToSessions[0]).toEqual({
      sessionId: 'sess-resume-target',
      text: 'First startup prompt',
    });
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      '/grill-with-spec final',
    ]);

    const queueNodesReady = [...ctx.replayWire().values()];
    const queueItemReady = queueNodesReady.find(n => n.p['role'] === 'omp.queue.item');
    expect(queueItemReady?.p['title']).toBe('Queued · sends after current turn');
    expect(
      queueNodesReady.some(
        n =>
          n.p['role'] === 'omp.queue.edit' &&
          (n.p['actions'] as Record<string, unknown> | undefined)?.['click'] === 'queue.steer',
      ),
    ).toBe(true);

    promptGates.get('First startup prompt')!.resolve();
    await waitFor(() => sentToSessions.length === 2);
    expect(sentToSessions[1]).toEqual({
      sessionId: 'sess-resume-target',
      text: '/grill-with-spec final',
    });
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);

    promptGates.get('/grill-with-spec final')!.resolve();
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    await ctx.shutdown();
  });

  test('auth_required during initializing clears startup queued messages', async () => {
    const tmp = makeHarnessTempDir('oma-init-queue-auth-');
    const dataDir = join(tmp, 'shared-data');
    const newSessionGate = Promise.withResolvers<void>();
    let newSessionSeen = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.replyError(msg.id, -32000, 'Authentication required');
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => newSessionSeen);

    await ctx.controller.submitInput('Queued before auth error');
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(1);

    newSessionGate.resolve();
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'auth_required');
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    await ctx.shutdown();
  });

  test('post-ready no-session state blocks normal prompts and passthrough skills without swallowing draft/attachments or queueing', async () => {
    const tmp = makeHarnessTempDir('oma-no-session-guard-');
    const dataDir = join(tmp, 'shared-data');
    let failNew = false;
    let failLoad = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          if (failNew) {
            h.replyError(msg.id, -32603, 'Simulated new failure');
            return true;
          }
          h.reply(msg.id, {
            sessionId: 'sess-ok-1',
            configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
          });
          return true;
        }
        if (msg.method === 'session/load' && failLoad) {
          h.replyError(msg.id, -32002, 'Session not found');
          return true;
        }
      },
    });

    await ctx.boot();
    ctx.acp.sendUpdate('sess-ok-1', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        {
          name: 'grill-with-spec',
          description: 'Interview and write a spec',
          input: { hint: '<topic>' },
        },
      ],
    });
    await waitFor(() =>
      ctx.controller.store.commands.getAcpCommands().some(c => c.name === 'grill-with-spec'),
    );

    failNew = true;
    failLoad = true;
    await ctx.controller.submitInput('/new');
    await waitFor(() => {
      const st = ctx.controller.store.getState();
      return st.connectionStatus === 'ready' && st.sessionId === null && !st.isReady;
    });

    ctx.controller.store.addAttachment({
      id: 'att-keep-1',
      kind: 'file',
      name: 'spec.md',
      path: 'spec.md',
    });
    ctx.controller.store.draft.setText('/grill-with-spec keep-me');
    await ctx.controller.submitInput(ctx.controller.store.draft.text);

    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.draft.text).toBe('/grill-with-spec keep-me');
    expect(ctx.controller.store.getState().pendingAttachments.map(a => a.id)).toEqual(['att-keep-1']);
    expect(ctx.controller.store.getState().activeToast?.text).toBe(
      'No active session — use /new or /resume',
    );
    expect(ctx.acp.sentPrompts).toHaveLength(0);

    ctx.controller.store.draft.setText('Plain prompt keep-me');
    await ctx.controller.submitInput(ctx.controller.store.draft.text);
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.draft.text).toBe('Plain prompt keep-me');
    expect(ctx.acp.sentPrompts).toHaveLength(0);

    await ctx.shutdown();
  });

  test('mid-session model, thought, and mode switches preserve session/new baseline defaults in model_catalog.json while still saving observed modelThoughtLevels', async () => {
    const tmp = makeHarnessTempDir('oma-baseline-defaults-');
    const dataDir = join(tmp, 'shared-data');

    let liveModel = 'gemini-4-neon';
    let liveThought = 'high';
    let liveMode = 'default';
    const buildLiveOpts = (): ConfigOption[] => {
      const opts: ConfigOption[] = [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: liveModel,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B' },
          ],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: liveMode,
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ];
      if (liveModel === 'gemini-4-neon') {
        opts.splice(1, 0, {
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: liveThought,
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ],
        });
      } else if (liveModel === 'gemini-4-carbon') {
        opts.splice(1, 0, {
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: liveThought === 'xhigh' ? 'high' : liveThought,
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        });
      }
      return opts;
    };

    const ctx1 = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          liveModel = 'gemini-4-neon';
          liveThought = 'high';
          liveMode = 'default';
          h.reply(msg.id, { sessionId: 'sess-base-1', configOptions: buildLiveOpts() });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          if (p.configId === 'model' && p.value) liveModel = p.value;
          if (p.configId === 'thought_level' && p.value) liveThought = p.value;
          if (p.configId === 'mode' && p.value) liveMode = p.value;
          h.reply(msg.id, { configOptions: buildLiveOpts() });
          return true;
        }
      },
    });
    await ctx1.boot();

    await ctx1.controller.submitInput('/thought xhigh');
    await ctx1.controller.submitInput('/mode plan');
    await ctx1.controller.submitInput('/model gemini-4-carbon');
    await ctx1.controller.submitInput('/model gpt-oss-120b-medium');

    expect(ctx1.controller.store.getState().controls.currentModelId).toBe('gpt-oss-120b-medium');
    expect(ctx1.controller.store.getState().controls.supportsThoughtLevel).toBe(false);
    expect(ctx1.controller.store.getState().controls.currentModeId).toBe('plan');

    await ctx1.shutdown();

    const saved = await loadModelCatalogCache({ dataDir });
    expect(saved).not.toBeNull();
    expect(saved!.configOptions.find(o => o.id === 'model')?.currentValue).toBe('gemini-4-neon');
    expect(saved!.configOptions.find(o => o.id === 'thought_level')?.currentValue).toBe('high');
    expect(saved!.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('default');
    expect(saved!.modelThoughtLevels['gemini-4-carbon']?.map(c => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect(saved!.modelThoughtLevels['gpt-oss-120b-medium']).toEqual([]);

    const newSessionGate = Promise.withResolvers<void>();
    const ctx2 = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          void newSessionGate.promise.then(() => {
            liveModel = 'gemini-4-neon';
            liveThought = 'high';
            liveMode = 'default';
            h.reply(msg.id, { sessionId: 'sess-base-2', configOptions: buildLiveOpts() });
          });
          return true;
        }
      },
    });

    const initial2 = ctx2.controller.store.getState();
    expect(initial2.controlsSource).toBe('cached');
    expect(initial2.controls.currentModelId).toBe('gemini-4-neon');
    expect(initial2.controls.currentThoughtLevel).toBe('high');
    expect(initial2.controls.currentModeId).toBe('default');

    ctx2.start();
    newSessionGate.resolve();
    await ctx2.controller.readyPromise;
    await waitFor(() => ctx2.controller.store.getState().isReady);

    const ready2 = ctx2.controller.store.getState();
    expect(ready2.controls.currentModelId).toBe('gemini-4-neon');
    expect(ready2.controls.currentThoughtLevel).toBe('high');
    expect(ready2.controls.currentModeId).toBe('default');

    await ctx2.shutdown();
  });

  test('/logout racing against in-flight set_config_option RPC and trailing config_option_update never resurrects controls or rewrites cache files', async () => {
    const tmp = makeHarnessTempDir('oma-logout-race-');
    const dataDir = join(tmp, 'shared-data');
    const setConfigGate = Promise.withResolvers<void>();
    const logoutGate = Promise.withResolvers<void>();
    let setConfigSeen = false;
    let logoutSeen = false;

    const updatedOptions: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-carbon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      DEFAULT_TEST_CONFIG_OPTIONS[1]!,
      DEFAULT_TEST_CONFIG_OPTIONS[2]!,
    ];

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      sessions: [
        { sessionId: 'sess-race-idx', cwd: tmp, title: 'Indexed', updatedAt: '2026-12-06T12:00:00.000Z' },
      ],
      onRpc: (msg, h) => {
        if (msg.method === 'session/set_config_option') {
          setConfigSeen = true;
          void setConfigGate.promise.then(() => {
            h.reply(msg.id, { configOptions: updatedOptions });
          });
          return true;
        }
        if (msg.method === 'auth/logout') {
          logoutSeen = true;
          void logoutGate.promise.then(() => {
            h.reply(msg.id, {});
          });
          return true;
        }
      },
    });

    await ctx.boot();
    await ctx.controller.submitInput('/resume');
    await waitFor(
      () => ctx.controller.store.getState().picker?.kind === 'resume' && !ctx.controller.store.getState().picker?.loading,
    );
    ctx.host.input.emit('\x1b');
    await waitFor(() => ctx.controller.store.getState().picker === null);

    const modelCachePath = getModelCatalogCachePath({ dataDir });
    const sessionIndexPath = getSessionIndexCachePath({ dataDir });
    await waitFor(() => existsSync(modelCachePath) && existsSync(sessionIndexPath));

    const switchPromise = ctx.controller.submitInput('/model gemini-4-carbon');
    await waitFor(() => setConfigSeen);

    await ctx.controller.submitInput('/logout');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    ctx.host.input.emit('\r');
    await waitFor(() => logoutSeen);

    const activeSessionId = ctx.controller.store.getState().sessionId ?? 'sess-new-1';
    ctx.acp.sendUpdate(activeSessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: updatedOptions,
    });
    setConfigGate.resolve();
    logoutGate.resolve();

    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'auth_required');
    await switchPromise;

    ctx.acp.sendUpdate(activeSessionId, {
      sessionUpdate: 'config_option_update',
      configOptions: updatedOptions,
    });
    await Bun.sleep(40);

    const finalState = ctx.controller.store.getState();
    expect(finalState.connectionStatus).toBe('auth_required');
    expect(finalState.controlsSource).toBe('empty');
    expect(finalState.controls.availableModels).toEqual([]);
    expect(finalState.controls.currentModelId).toBeNull();
    expect(existsSync(modelCachePath)).toBe(false);
    expect(existsSync(sessionIndexPath)).toBe(false);
    await ctx.shutdown();
  });

  test('startup draft attachments and completion.selectedIndex survive initialize and queued /resume, and queued passthrough skill drains with attachment intact', async () => {
    const tmp = makeHarnessTempDir('oma-init-att-comp-');
    const dataDir = join(tmp, 'shared-data');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const noteFile = join(tmp, 'notes.md');
    writeFileSync(noteFile, 'Startup attachment content body\n', 'utf8');

    await saveModelCatalogCache(
      makeSampleCatalog({
        availableCommands: [
          {
            name: 'grill-with-spec',
            description: 'Interview and write a spec',
            input: { hint: '<topic>' },
          },
        ],
      }),
      { dataDir },
    );
    await saveSessionIndexCache(
      buildSessionIndexCache(
        [
          {
            sessionId: 'sess-att-resume',
            cwd: tmp,
            title: 'Attachment Resume Target',
            updatedAt: '2026-12-06T12:00:00.000Z',
          },
        ],
        '2026-12-06T12:00:00.000Z',
      )!,
      { dataDir },
    );

    const initGate = Promise.withResolvers<void>();
    const newSessionGate = Promise.withResolvers<void>();
    let initSeen = false;
    let newSessionSeen = false;
    const promptPayloads: Array<{ sessionId: string; blocks: unknown[] }> = [];

    const ctx = await createTestController({
      tmp,
      previewStore,
      sessions: [
        {
          sessionId: 'sess-att-resume',
          cwd: tmp,
          title: 'Attachment Resume Target',
          updatedAt: '2026-12-06T12:00:00.000Z',
        },
      ],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'initialize') {
          initSeen = true;
          void initGate.promise.then(() => {
            h.reply(msg.id, {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { embeddedContext: true },
              },
            });
          });
          return true;
        }
        if (msg.method === 'session/new') {
          newSessionSeen = true;
          void newSessionGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-throwaway-att',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
        if (msg.method === 'session/load') {
          const sid = String(msg.params?.['sessionId'] ?? '');
          h.reply(msg.id, {
            sessionId: sid,
            configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
          });
          return true;
        }
        if (msg.method === 'session/prompt') {
          const p = (msg.params ?? {}) as { sessionId?: string; prompt?: unknown[] };
          promptPayloads.push({
            sessionId: String(p.sessionId ?? ''),
            blocks: Array.isArray(p.prompt) ? p.prompt : [],
          });
          h.reply(msg.id, { stopReason: 'end_turn' });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => initSeen);

    ctx.controller.store.addAttachment({
      id: 'att-startup-1',
      kind: 'file',
      name: 'notes.md',
      path: noteFile,
    });
    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: 'dock.composer.line.input',
      from: 0,
      to: 0,
      text: '/',
      cursor: 1,
      len: 0,
    });
    await waitFor(() => ctx.controller.store.getState().completion.open);
    expect(ctx.controller.store.getState().completion.items.length).toBeGreaterThanOrEqual(2);
    ctx.host.input.emit('\x1b[B');
    await waitFor(() => ctx.controller.store.getState().completion.selectedIndex === 1);

    initGate.resolve();
    await waitFor(() => newSessionSeen);

    const creatingState = ctx.controller.store.getState();
    expect(creatingState.isCreatingSession).toBe(true);
    expect(creatingState.pendingAttachments.map(a => a.id)).toEqual(['att-startup-1']);
    expect(creatingState.completion.open).toBe(true);
    expect(creatingState.completion.selectedIndex).toBe(1);

    ctx.host.input.emit('\x1b');
    await waitFor(() => !ctx.controller.store.getState().completion.open);
    ctx.controller.store.draft.setText('/grill-with-spec review');
    await ctx.controller.submitInput('/grill-with-spec review');

    const queued = ctx.controller.store.getState().queuedMessages;
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toBe('/grill-with-spec review');
    expect(queued[0]?.attachments.map(a => a.id)).toEqual(['att-startup-1']);

    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-att-resume'),
    );
    ctx.controller.store.setPickerSelected('sess-att-resume');
    ctx.host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);

    ctx.controller.store.addAttachment({
      id: 'att-draft-keep',
      kind: 'file',
      name: 'notes.md',
      path: noteFile,
    });

    newSessionGate.resolve();
    await ctx.controller.readyPromise;
    await waitFor(() => promptPayloads.length === 1);

    expect(ctx.controller.store.getState().sessionId).toBe('sess-att-resume');
    expect(ctx.controller.store.getState().pendingAttachments.map(a => a.id)).toEqual(['att-draft-keep']);
    expect(promptPayloads[0]?.sessionId).toBe('sess-att-resume');
    const serializedBlocks = JSON.stringify(promptPayloads[0]?.blocks ?? []);
    expect(serializedBlocks).toContain('/grill-with-spec review');
    expect(serializedBlocks).toContain('Startup attachment content body');
    await ctx.shutdown();
  });

  test('startup non-auth RPC failure restores queued messages to editor so F5 retry preserves them', async () => {
    const tmp = makeHarnessTempDir('oma-init-rpc-fail-');
    const dataDir = join(tmp, 'shared-data');
    const firstNewGate = Promise.withResolvers<void>();
    let attempt = 0;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          attempt += 1;
          if (attempt === 1) {
            void firstNewGate.promise.then(() => {
              h.replyError(msg.id, -32603, 'Backend temporarily unavailable');
            });
            return true;
          }
          h.reply(msg.id, {
            sessionId: 'sess-recovered-2',
            configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
          });
          return true;
        }
      },
    });

    ctx.start();
    await waitFor(() => attempt === 1);

    await ctx.controller.submitInput('Do not lose this startup prompt');
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'Do not lose this startup prompt',
    ]);

    firstNewGate.resolve();
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'crashed');
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.draft.text).toBe('Do not lose this startup prompt');

    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.crash-banner.end',
      act: 'click',
    });
    await waitFor(() => ctx.controller.store.getState().isReady);
    expect(attempt).toBe(2);
    expect(ctx.controller.store.draft.text).toBe('Do not lose this startup prompt');
    await ctx.shutdown();
  });

  test('startup queued messages drain under slash initialPrompt and under F5 reconnect with CLI initialPrompt', async () => {
    const tmp = makeHarnessTempDir('oma-init-prompt-drain-');
    const dataDirA = join(tmp, 'data-a');
    const slashGate = Promise.withResolvers<void>();
    let slashNewSeen = false;

    const ctxSlash = await createTestController({
      tmp,
      tag: 'slash-init',
      cliArgs: ['/status'],
      controllerOptions: { dataDir: dataDirA },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          slashNewSeen = true;
          void slashGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: 'sess-slash-init',
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
      },
    });

    ctxSlash.start();
    await waitFor(() => slashNewSeen);
    await ctxSlash.controller.submitInput('Queued after slash initialPrompt');
    expect(ctxSlash.controller.store.getState().queuedMessages).toHaveLength(1);

    slashGate.resolve();
    await ctxSlash.controller.readyPromise;
    await waitFor(() => ctxSlash.acp.sentPrompts.length === 1);
    expect(ctxSlash.acp.sentPrompts[0]?.text).toBe('Queued after slash initialPrompt');
    await ctxSlash.shutdown();

    const dataDirB = join(tmp, 'data-b');
    const reconnectLoadGate = Promise.withResolvers<void>();
    let reconnectLoadSeen = false;

    const ctxRetry = await createTestController({
      tmp,
      tag: 'f5-init',
      cliArgs: ['Initial CLI prompt'],
      controllerOptions: { dataDir: dataDirB },
      onRpc: (msg, h) => {
        if (msg.method === 'session/load') {
          reconnectLoadSeen = true;
          void reconnectLoadGate.promise.then(() => {
            h.reply(msg.id, {
              sessionId: String(msg.params?.['sessionId'] ?? 'sess-new-1'),
              configOptions: DEFAULT_TEST_CONFIG_OPTIONS,
            });
          });
          return true;
        }
      },
    });

    await ctxRetry.boot();
    await waitFor(() => ctxRetry.acp.sentPrompts.length === 1);
    expect(ctxRetry.acp.sentPrompts[0]?.text).toBe('Initial CLI prompt');

    ctxRetry.acp.crash(1);
    await waitFor(() => ctxRetry.controller.store.getState().connectionStatus === 'crashed');

    ctxRetry.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.crash-banner.end',
      act: 'click',
    });
    await waitFor(() => reconnectLoadSeen);

    await ctxRetry.controller.submitInput('Queued during F5 reconnect');
    expect(ctxRetry.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'Queued during F5 reconnect',
    ]);

    reconnectLoadGate.resolve();
    await waitFor(() => ctxRetry.controller.store.getState().isReady);
    await waitFor(() => ctxRetry.acp.sentPrompts.length === 2);
    expect(ctxRetry.acp.sentPrompts.map(p => p.text)).toEqual([
      'Initial CLI prompt',
      'Queued during F5 reconnect',
    ]);
    await ctxRetry.shutdown();
  });

  test('queued /resume under --resume and --fork preserves staged controls and falls back to session/new on -32002 without re-entering CLI flags', async () => {
    const tmp = makeHarnessTempDir('oma-queued-resume-flags-');
    const dataDirA = join(tmp, 'data-resume-flag');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir: dataDirA });
    await saveSessionIndexCache(
      buildSessionIndexCache(
        [
          { sessionId: 'sess-target-b', cwd: tmp, title: 'Target B', updatedAt: '2026-12-06T12:00:00.000Z' },
        ],
        '2026-12-06T12:00:00.000Z',
      )!,
      { dataDir: dataDirA },
    );

    const origLoadGate = Promise.withResolvers<void>();
    let origLoadSeen = false;
    const setConfigBySession: Array<{ sessionId: string; configId: string; value: string }> = [];
    const closedSessions: string[] = [];

    const ctxResume = await createTestController({
      tmp,
      tag: 'flag-resume',
      cliArgs: ['--resume', 'sess-orig-a'],
      sessions: [
        { sessionId: 'sess-target-b', cwd: tmp, title: 'Target B', updatedAt: '2026-12-06T12:00:00.000Z' },
      ],
      controllerOptions: { dataDir: dataDirA },
      onRpc: (msg, h) => {
        if (msg.method === 'session/load') {
          const sid = String(msg.params?.['sessionId'] ?? '');
          if (sid === 'sess-orig-a') {
            origLoadSeen = true;
            void origLoadGate.promise.then(() => {
              h.reply(msg.id, { sessionId: sid, configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
            });
            return true;
          }
          h.reply(msg.id, { sessionId: sid, configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
        if (msg.method === 'session/close') {
          closedSessions.push(String(msg.params?.['sessionId'] ?? ''));
          h.reply(msg.id, {});
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { sessionId?: string; configId?: string; value?: string };
          setConfigBySession.push({
            sessionId: String(p.sessionId ?? ''),
            configId: String(p.configId ?? ''),
            value: String(p.value ?? ''),
          });
          h.reply(msg.id, {
            configOptions: [
              {
                ...DEFAULT_TEST_CONFIG_OPTIONS[0]!,
                currentValue: p.configId === 'model' ? String(p.value) : 'gemini-4-neon',
              },
              DEFAULT_TEST_CONFIG_OPTIONS[1]!,
              DEFAULT_TEST_CONFIG_OPTIONS[2]!,
            ],
          });
          return true;
        }
      },
    });

    ctxResume.start();
    await waitFor(() => origLoadSeen);

    await ctxResume.controller.submitInput('/model gemini-4-carbon');
    await ctxResume.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctxResume.controller.store.getState().picker?.kind === 'resume' &&
        ctxResume.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-target-b'),
    );
    ctxResume.controller.store.setPickerSelected('sess-target-b');
    ctxResume.host.input.emit('\r');

    origLoadGate.resolve();
    await ctxResume.controller.readyPromise;
    await waitFor(() => ctxResume.controller.store.getState().isReady);

    expect(ctxResume.controller.store.getState().sessionId).toBe('sess-target-b');
    expect(closedSessions).toContain('sess-orig-a');
    expect(setConfigBySession).toEqual([
      { sessionId: 'sess-target-b', configId: 'model', value: 'gemini-4-carbon' },
    ]);
    await ctxResume.shutdown();

    const dataDirB = join(tmp, 'data-fork-flag');
    await saveModelCatalogCache(makeSampleCatalog(), { dataDir: dataDirB });
    await saveSessionIndexCache(
      buildSessionIndexCache(
        [
          { sessionId: 'sess-gone-404', cwd: tmp, title: 'Deleted Target', updatedAt: '2026-12-06T12:00:00.000Z' },
        ],
        '2026-12-06T12:00:00.000Z',
      )!,
      { dataDir: dataDirB },
    );

    const forkGate = Promise.withResolvers<void>();
    let forkCalls = 0;
    let newCalls = 0;
    const forkSetConfigBySession: Array<{ sessionId: string; configId: string; value: string }> = [];

    const ctxFork = await createTestController({
      tmp,
      tag: 'flag-fork',
      cliArgs: ['--fork', 'sess-fork-src'],
      supportsFork: true,
      sessions: [
        { sessionId: 'sess-gone-404', cwd: tmp, title: 'Deleted Target', updatedAt: '2026-12-06T12:00:00.000Z' },
      ],
      controllerOptions: { dataDir: dataDirB },
      onRpc: (msg, h) => {
        if (msg.method === 'session/fork') {
          forkCalls += 1;
          void forkGate.promise.then(() => {
            h.reply(msg.id, { sessionId: `sess-forked-${forkCalls}`, configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          });
          return true;
        }
        if (msg.method === 'session/load') {
          h.replyError(msg.id, -32002, 'Session not found');
          return true;
        }
        if (msg.method === 'session/new') {
          newCalls += 1;
          h.reply(msg.id, { sessionId: `sess-fallback-new-${newCalls}`, configOptions: DEFAULT_TEST_CONFIG_OPTIONS });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { sessionId?: string; configId?: string; value?: string };
          forkSetConfigBySession.push({
            sessionId: String(p.sessionId ?? ''),
            configId: String(p.configId ?? ''),
            value: String(p.value ?? ''),
          });
          h.reply(msg.id, {
            configOptions: [
              {
                ...DEFAULT_TEST_CONFIG_OPTIONS[0]!,
                currentValue: p.configId === 'model' ? String(p.value) : 'gemini-4-neon',
              },
              DEFAULT_TEST_CONFIG_OPTIONS[1]!,
              DEFAULT_TEST_CONFIG_OPTIONS[2]!,
            ],
          });
          return true;
        }
      },
    });

    ctxFork.start();
    await waitFor(() => forkCalls === 1);

    await ctxFork.controller.submitInput('/model gemini-4-carbon');
    await ctxFork.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctxFork.controller.store.getState().picker?.kind === 'resume' &&
        ctxFork.controller.store.getState().picker!.sessions.some(s => s.sessionId === 'sess-gone-404'),
    );
    ctxFork.controller.store.setPickerSelected('sess-gone-404');
    ctxFork.host.input.emit('\r');

    forkGate.resolve();
    await ctxFork.controller.readyPromise;
    await waitFor(() => ctxFork.controller.store.getState().isReady);

    expect(forkCalls).toBe(1);
    expect(newCalls).toBe(1);
    expect(ctxFork.controller.store.getState().sessionId).toBe('sess-fallback-new-1');
    expect(forkSetConfigBySession).toEqual([
      { sessionId: 'sess-fallback-new-1', configId: 'model', value: 'gemini-4-carbon' },
    ]);
    await ctxFork.shutdown();
  });

  test('multi-page session/list onPage preserves unseen cached /resume entries until full listAllSessions resolves', async () => {
    const tmp = makeHarnessTempDir('oma-resume-multipage-');
    const dataDir = join(tmp, 'shared-data');
    await saveSessionIndexCache(
      buildSessionIndexCache(
        [
          { sessionId: 'sess-p1', cwd: tmp, title: 'Page One', updatedAt: '2026-12-06T12:00:00.000Z' },
          { sessionId: 'sess-p2', cwd: tmp, title: 'Page Two', updatedAt: '2026-12-06T11:00:00.000Z' },
          { sessionId: 'sess-stale', cwd: tmp, title: 'Stale Deleted', updatedAt: '2026-12-06T10:00:00.000Z' },
        ],
        '2026-12-06T12:00:00.000Z',
      )!,
      { dataDir },
    );

    const page2Gate = Promise.withResolvers<void>();
    let page2Seen = false;

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/list') {
          const cursor = (msg.params as { cursor?: string } | undefined)?.cursor;
          if (!cursor) {
            h.reply(msg.id, {
              sessions: [
                { sessionId: 'sess-p1', cwd: tmp, title: 'Page One Fresh', updatedAt: '2026-12-06T12:05:00.000Z' },
              ],
              nextCursor: 'cursor-page-2',
            });
            return true;
          }
          page2Seen = true;
          void page2Gate.promise.then(() => {
            h.reply(msg.id, {
              sessions: [
                { sessionId: 'sess-p2', cwd: tmp, title: 'Page Two Fresh', updatedAt: '2026-12-06T11:05:00.000Z' },
              ],
              nextCursor: null,
            });
          });
          return true;
        }
      },
    });

    await ctx.boot();
    await ctx.controller.submitInput('/resume');
    await waitFor(() => page2Seen);
    await waitFor(() =>
      ctx.controller.store.getState().picker?.sessions.some(s => s.title === 'Page One Fresh') ?? false,
    );

    const midPicker = ctx.controller.store.getState().picker!;
    expect(midPicker.loading).toBe(true);
    expect(midPicker.sessions.map(s => s.sessionId)).toEqual(['sess-p1', 'sess-p2', 'sess-stale']);

    page2Gate.resolve();
    await waitFor(() => ctx.controller.store.getState().picker?.loading === false);

    const finalPicker = ctx.controller.store.getState().picker!;
    expect(finalPicker.sessions.map(s => s.sessionId)).toEqual(['sess-p1', 'sess-p2']);
    await ctx.shutdown();
  });

  test('--resume-only launch preserves cached session/new baseline defaults across mid-session switches, and cold-index /resume filters empty anchors', async () => {
    const tmp = makeHarnessTempDir('oma-resume-baseline-cold-');
    const dataDir = join(tmp, 'shared-data');
    await saveModelCatalogCache(
      makeSampleCatalog({
        currentModelId: 'gemini-4-neon',
        currentThoughtLevel: 'high',
        currentModeId: 'default',
      }),
      { dataDir },
    );

    let liveModel = 'gemini-4-carbon';
    let liveThought = 'medium';
    let liveMode = 'plan';
    const buildOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThought,
        options:
          liveModel === 'claude-opus-5-5'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctxResume = await createTestController({
      tmp,
      tag: 'resume-only-base',
      cliArgs: ['--resume', 'sess-only-resumed'],
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/load') {
          h.reply(msg.id, { sessionId: 'sess-only-resumed', configOptions: buildOpts() });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          if (p.configId === 'model' && p.value) {
            liveModel = p.value;
            if (liveModel === 'claude-opus-5-5' && liveThought === 'medium') liveThought = 'high';
          }
          if (p.configId === 'thought_level' && p.value) liveThought = p.value;
          if (p.configId === 'mode' && p.value) liveMode = p.value;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    await ctxResume.boot();
    await ctxResume.controller.submitInput('/model claude-opus-5-5');
    expect(ctxResume.controller.store.getState().controls.currentModelId).toBe('claude-opus-5-5');
    await ctxResume.shutdown();

    const saved = await loadModelCatalogCache({ dataDir });
    expect(saved).not.toBeNull();
    expect(saved!.configOptions.find(o => o.id === 'model')?.currentValue).toBe('gemini-4-neon');
    expect(saved!.configOptions.find(o => o.id === 'thought_level')?.currentValue).toBe('high');
    expect(saved!.configOptions.find(o => o.id === 'mode')?.currentValue).toBe('default');
    expect(saved!.modelThoughtLevels['claude-opus-5-5']?.map(c => c.value)).toEqual(['low', 'high']);

    const coldDataDir = join(tmp, 'cold-index-data');
    const coldPreviewStore = new PreviewStore({ sessionsDir: join(tmp, 'cold-sessions') });
    await coldPreviewStore.save({
      sessionId: 'sess-empty-ghost',
      cwd: tmp,
      title: 'Empty Ghost',
      updatedAt: '2026-12-06T12:00:00.000Z',
      turnCount: 0,
      preview: [],
    });

    const listGate = Promise.withResolvers<void>();
    let listSeen = false;
    const ctxCold = await createTestController({
      tmp,
      tag: 'cold-index',
      previewStore: coldPreviewStore,
      controllerOptions: { dataDir: coldDataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/list') {
          listSeen = true;
          void listGate.promise.then(() => {
            h.reply(msg.id, {
              sessions: [
                { sessionId: 'sess-live-1', cwd: tmp, title: 'Live Session', updatedAt: '2026-12-06T12:10:00.000Z' },
              ],
              nextCursor: null,
            });
          });
          return true;
        }
      },
    });

    await ctxCold.boot();
    await ctxCold.controller.submitInput('/resume');
    await waitFor(() => listSeen);
    await Bun.sleep(30);

    const stateLoading = ctxCold.controller.store.getState();
    expect(stateLoading.picker?.kind).toBe('resume');
    expect(stateLoading.picker?.loading).toBe(true);
    expect(stateLoading.picker?.sessions).toEqual([]);
    const pickerNodeLoading = ctxCold.replayWire().get('layer.modal');
    expect(pickerNodeLoading?.p?.['state']).toBe('loading');

    listGate.resolve();
    await waitFor(() => ctxCold.controller.store.getState().picker?.loading === false);
    expect(ctxCold.controller.store.getState().picker?.sessions.map(s => s.sessionId)).toEqual([
      'sess-live-1',
    ]);
    await ctxCold.shutdown();
  });

  test('F5 reconnect allows staging model, thought, and mode while controlsSource is authoritative and sessionId is null without corrupting modelThoughtLevels', async () => {
    const tmp = makeHarnessTempDir('oma-f5-stage-auth-');
    const dataDir = join(tmp, 'shared-data');
    const reconnectLoadGate = Promise.withResolvers<void>();
    let reconnectLoadSeen = false;
    let liveModel = 'gemini-4-neon';
    let liveThought = 'high';
    let liveMode = 'default';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const buildOpts = (): ConfigOption[] => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: liveModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: liveThought,
        options:
          liveModel === 'gemini-4-carbon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: liveMode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];

    const ctx = await createTestController({
      tmp,
      controllerOptions: { dataDir },
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          h.reply(msg.id, { sessionId: 'sess-f5-1', configOptions: buildOpts() });
          return true;
        }
        if (msg.method === 'session/load') {
          reconnectLoadSeen = true;
          void reconnectLoadGate.promise.then(() => {
            liveModel = 'gemini-4-neon';
            liveThought = 'high';
            liveMode = 'default';
            h.reply(msg.id, { sessionId: 'sess-f5-1', configOptions: buildOpts() });
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          const cid = String(p.configId ?? '');
          const val = String(p.value ?? '');
          setConfigCalls.push({ configId: cid, value: val });
          if (cid === 'model') liveModel = val;
          else if (cid === 'thought_level') liveThought = val;
          else if (cid === 'mode') liveMode = val;
          h.reply(msg.id, { configOptions: buildOpts() });
          return true;
        }
      },
    });

    await ctx.boot();
    expect(ctx.controller.store.getState().controlsSource).toBe('authoritative');
    expect(ctx.controller.store.getState().modelThoughtLevels['gemini-4-neon']?.map(c => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);

    ctx.acp.crash(1);
    await waitFor(() => ctx.controller.store.getState().connectionStatus === 'crashed');

    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.crash-banner.end',
      act: 'click',
    });
    await waitFor(() => reconnectLoadSeen);

    const midReconnect = ctx.controller.store.getState();
    expect(midReconnect.connectionStatus).toBe('initializing');
    expect(midReconnect.sessionId).toBeNull();
    expect(midReconnect.controlsSource).toBe('authoritative');

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await ctx.controller.submitInput('/thought low');
    await ctx.controller.submitInput('/mode plan');

    const stagedState = ctx.controller.store.getState();
    expect(stagedState.controls.currentModelId).toBe('gemini-4-carbon');
    expect(stagedState.controls.currentThoughtLevel).toBe('low');
    expect(stagedState.controls.currentModeId).toBe('plan');
    expect(stagedState.modelThoughtLevels['gemini-4-carbon']).toBeUndefined();
    expect(stagedState.modelThoughtLevels['gemini-4-neon']?.map(c => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);

    reconnectLoadGate.resolve();
    await waitFor(() => ctx.controller.store.getState().isReady);

    const readyState = ctx.controller.store.getState();
    expect(readyState.controls.currentModelId).toBe('gemini-4-carbon');
    expect(readyState.controls.currentThoughtLevel).toBe('low');
    expect(readyState.controls.currentModeId).toBe('plan');
    expect(setConfigCalls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'low' },
      { configId: 'mode', value: 'plan' },
    ]);
    await ctx.shutdown();
  });
});
