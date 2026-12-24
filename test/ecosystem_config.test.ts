import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ui,
  type PickerAction,
  type PickerItem,
  type PickerLevel,
  type PickerProps,
  type PickerScope,
  type SectionProps,
  type StackProps,
  type ToolProps,
} from '@stencil-hq/tern';

import { AcpClient, type AcpChildProcess, type AcpSpawnFn } from '../src/acp/client.ts';
import {
  extractSessionTier,
  type InitializeResult,
  type JsonRpcMessage,
  type SessionMeta,
} from '../src/acp/protocol.ts';
import {
  AGY_SAFE_SETTING_KEYS,
  DEFAULT_AGY_SAFE_SETTINGS,
  formatAutoCompactSummary,
  formatOrchestratorModelSpec,
  getAgySettingsPath,
  loadAgySettings,
  parseAutoCompactOverride,
  parseOrchestratorModelSpec,
  resolveEffectiveContextCeiling,
  saveAgySettings,
  updateAgySetting,
} from '../src/config/agy_settings.ts';
import {
  DEFAULT_CONFIG,
  formatConfigToml,
  loadConfig,
  MAX_RECENT_MODELS,
  normalizeRecentModels,
  parseConfigToml,
  recordRecentModel,
  saveConfig,
  supportsAcpAutoCompactOverride,
  type OmaConfig,
} from '../src/config/config.ts';
import { isAcpSkillCommand, resolveAcpCommandIcon } from '../src/commands/registry.ts';
import {
  addMcpServer,
  checkAgyAuthStatus,
  defaultExecCommand,
  exportTranscriptMarkdown,
  fetchUsageQuota,
  formatQuotaPercent,
  formatQuotaResetClock,
  formatQuotaResetCountdown,
  formatQuotaResetDisplay,
  formatTranscriptMarkdown,
  isSafeHttpsUrl,
  isSafeMcpServerName,
  listAgents,
  listMcpServers,
  listPlugins,
  parseAgentsOutput,
  parseAgyVersionOutput,
  parseMcpListOutput,
  parsePluginsJsonOutput,
  parseUsageQuotaOutput,
  probeAgyVersion,
  removeMcpServer,
  resolveAgyLoginArgs,
  resolvePluginTargetId,
  sanitizeCliText,
  scanLocalSkills,
  setMcpServerEnabled,
  setPluginEnabled,
  type ExecCommandFn,
  type ExportableTurn,
} from '../src/ecosystem/cli.ts';
import {
  createOscWriter,
  encodeOscTitle,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from '../src/termio/osc.ts';
import { SafeTermOutput } from '../src/termio/output.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. vendor/tern TSP Props Type & Runtime Passthrough
// ---------------------------------------------------------------------------

describe('vendor/tern TSP props extensions', () => {
  test('accepts and serializes PickerLevel, PickerProps, SectionProps, StackProps, ToolProps extensions', () => {
    const level: PickerLevel = {
      label: 'Thinking',
      icon: 'brain',
      detail: 'google',
      steps: [
        { id: 'low', label: 'Low' },
        { id: 'high', label: 'High' },
      ],
      value: 'high',
      keys: ['left', 'right'],
    };

    const scope: PickerScope = {
      id: 'provider:google',
      label: 'Google',
      mark: { text: 'GO', seed: 'google', icon: 'provider:google' },
    };

    const item: PickerItem = {
      id: 'gemini-4-neon',
      label: 'gemini-4-neon',
      mono: true,
      mark: { text: 'GO', seed: 'google', icon: 'provider:google' },
    };

    const action: PickerAction = {
      id: 'refresh',
      label: 'Refresh',
      head: true,
      icon: 'repeat',
    };

    const pickerProps: PickerProps = {
      size: 'md',
      anchor: 'composer',
      search: 'list',
      density: 'snug',
      scopeStyle: 'rail',
      preview: 'none',
      level,
      scopes: [scope],
      items: [item],
      actions: [action],
    };

    const colProps: StackProps = { folded: true, gap: 'sm' };
    const sectionProps: SectionProps = { head: 'Thinking', collapsible: true, took: 4200 };
    const toolNone: ToolProps = { name: 'read', frame: 'inline', preview: 'none' };
    const toolChildren: ToolProps = { name: 'bash', frame: 'card', preview: 'children' };

    const pickerJson = ui.picker(pickerProps).toJSON();
    expect(pickerJson.p?.['anchor']).toBe('composer');
    expect(pickerJson.p?.['search']).toBe('list');
    expect(pickerJson.p?.['density']).toBe('snug');
    expect(pickerJson.p?.['scopeStyle']).toBe('rail');
    expect(pickerJson.p?.['level'] as unknown).toEqual(level);

    const colJson = ui.col(colProps).toJSON();
    expect(colJson.p?.['folded']).toBe(true);

    const secJson = ui.section(sectionProps).toJSON();
    expect(secJson.p?.['took']).toBe(4200);

    expect(ui.tool(toolNone).toJSON().p?.['preview']).toBe('none');
    expect(ui.tool(toolChildren).toJSON().p?.['preview']).toBe('children');
  });
});

// ---------------------------------------------------------------------------
// 2. OSC Cursor & Title Controls
// ---------------------------------------------------------------------------

describe('src/termio/osc.ts cursor & title sequences', () => {
  test('exports DECTCEM cursor constants and sanitizes OSC 2 title sequences', () => {
    expect(HIDE_CURSOR).toBe('\x1b[?25l');
    expect(SHOW_CURSOR).toBe('\x1b[?25h');

    expect(encodeOscTitle('oma · Antigravity')).toBe('\x1b]2;oma · Antigravity\x1b\\');
    expect(encodeOscTitle('evil\x1b]7501;state=error\x07title\r\n\x00\x9b31m')).toBe(
      '\x1b]2;evil]7501;state=errortitle31m\x1b\\',
    );
    expect(encodeOscTitle('')).toBe('\x1b]2;\x1b\\');
  });

  test('OscWriter hideCursor/showCursor/setTitle stay enabled even when osc7501/reopenAnchor/osc7 are disabled', () => {
    const writes: string[] = [];
    const safeOut = new SafeTermOutput({
      write(data) {
        writes.push(String(data));
      },
    });

    const writer = createOscWriter(safeOut, {
      osc7501: false,
      reopenAnchor: false,
      osc7: false,
    });

    expect(writer.setStatusWorking()).toBe(false);
    expect(writer.setReopenAnchor('/tmp/anchor.json')).toBe(false);
    expect(writer.setWorkingDirectory('/tmp')).toBe(false);

    expect(writer.hideCursor()).toBe(true);
    expect(writer.setTitle('oma · demo')).toBe(true);
    expect(writer.showCursor()).toBe(true);

    expect(writes).toEqual(['\x1b[?25l', '\x1b]2;oma · demo\x1b\\', '\x1b[?25h']);

    safeOut.close();
    expect(writer.hideCursor()).toBe(false);
    expect(writer.showCursor()).toBe(false);
    expect(writer.setTitle('ignored')).toBe(false);
    expect(writes.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 3. ACP Protocol Tier / Auth Capabilities & AcpClient.logout()
// ---------------------------------------------------------------------------

function createMiniMockAcp() {
  const encoder = new TextEncoder();
  let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
  let resolveExit!: (code: number) => void;
  let exited = false;
  let buf = '';
  let onMsg: ((msg: JsonRpcMessage) => void) | null = null;
  const sent: JsonRpcMessage[] = [];

  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      stdoutCtrl = c;
    },
  });
  const exitedPromise = new Promise<number>((r) => {
    resolveExit = r;
  });

  const spawn: AcpSpawnFn = () => {
    const child: AcpChildProcess = {
      pid: 9999,
      stdin: {
        write(chunk) {
          buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const parsed = JSON.parse(line) as JsonRpcMessage;
            sent.push(parsed);
            onMsg?.(parsed);
          }
          return 0;
        },
        flush() {},
        end() {},
      },
      stdout,
      stderr: null,
      exited: exitedPromise,
      kill() {
        if (!exited) {
          exited = true;
          try {
            stdoutCtrl.close();
          } catch {
            // ignore
          }
          resolveExit(0);
        }
      },
    };
    return child;
  };

  return {
    spawn,
    sent,
    onClientMessage(fn: (msg: JsonRpcMessage) => void) {
      onMsg = fn;
    },
    sendFromServer(msg: unknown) {
      if (!exited) {
        stdoutCtrl.enqueue(encoder.encode(`${JSON.stringify(msg)}\n`));
      }
    },
  };
}

describe('ACP tier metadata, auth capabilities & AcpClient.logout()', () => {
  test('extractSessionTier extracts typed AntigravityTierInfo and ignores invalid payloads', () => {
    const meta: SessionMeta = {
      antigravity: {
        tier: {
          id: 'ultra',
          name: ' Google AI Ultra ',
          upgradeUri: 'https://antigravity.google/upgrade',
        },
      },
    };
    expect(extractSessionTier(meta)).toEqual({
      id: 'ultra',
      name: 'Google AI Ultra',
      upgradeUri: 'https://antigravity.google/upgrade',
    });
    expect(extractSessionTier(undefined)).toBeNull();
    expect(extractSessionTier({})).toBeNull();
    expect(extractSessionTier({ antigravity: { tier: {} } })).toBeNull();
  });

  test('AcpClient tracks agentInfo, supportsLogout, currentTier, and sends auth/logout RPC', async () => {
    const mock = createMiniMockAcp();
    const client = new AcpClient({ spawn: mock.spawn });
    client.start();

    expect(client.agentInfo).toBeNull();
    expect(client.supportsLogout).toBe(false);
    expect(client.currentTier).toBeNull();

    mock.onClientMessage((msg) => {
      if (!('id' in msg) || !('method' in msg)) return;
      if (msg.method === 'initialize') {
        const result: InitializeResult = {
          protocolVersion: 1,
          agentInfo: { name: 'agy', version: '1.5.13' },
          agentCapabilities: {
            loadSession: true,
            auth: { logout: {} },
          },
        };
        mock.sendFromServer({ jsonrpc: '2.0', id: msg.id, result });
      } else if (msg.method === 'session/new') {
        mock.sendFromServer({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-tier-1',
            _meta: {
              antigravity: {
                tier: { id: 'ultra', name: 'Google AI Ultra' },
              },
            },
          },
        });
      } else if (msg.method === 'session/load') {
        mock.sendFromServer({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-tier-2',
            _meta: {
              antigravity: {
                tier: { id: 'pro', name: 'Google AI Pro' },
              },
            },
          },
        });
      } else if (msg.method === 'auth/logout') {
        mock.sendFromServer({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    await client.initialize();
    expect(client.agentInfo).toEqual({ name: 'agy', version: '1.5.13' });
    expect(client.supportsLogout).toBe(true);

    const created = await client.newSession({ cwd: '/work' });
    expect(created._meta?.antigravity?.tier?.name).toBe('Google AI Ultra');
    expect(client.currentTier).toEqual({ id: 'ultra', name: 'Google AI Ultra' });

    await client.loadSession({ sessionId: 'sess-tier-2', cwd: '/work' });
    expect(client.currentTier).toEqual({ id: 'pro', name: 'Google AI Pro' });

    await client.logout();
    expect(mock.sent.some((m) => 'method' in m && m.method === 'auth/logout')).toBe(true);
    expect(client.currentSessionId).toBeNull();
    expect(client.currentTier).toBeNull();

    await client.close({ timeoutMs: 50 });
    expect(client.agentInfo).toBeNull();
    expect(client.supportsLogout).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. OmaConfig recent_models, formatConfigToml & atomic saveConfig
// ---------------------------------------------------------------------------

describe('src/config/config.ts recent_models & atomic saveConfig', () => {
  test('deduplicates and caps recent_models at 12 entries', () => {
    const many = Array.from({ length: 18 }, (_, i) => `model-${i}`);
    const normalized = normalizeRecentModels(['model-0', '  ', 'model-1', ...many]);
    expect(normalized).toHaveLength(MAX_RECENT_MODELS);
    expect(normalized[0]).toBe('model-0');
    expect(normalized[11]).toBe('model-11');

    const promoted = recordRecentModel(normalized, 'model-5');
    expect(promoted).toHaveLength(MAX_RECENT_MODELS);
    expect(promoted[0]).toBe('model-5');
    expect(promoted.filter((m) => m === 'model-5')).toHaveLength(1);

    const added = recordRecentModel(normalized, 'brand-new');
    expect(added).toHaveLength(MAX_RECENT_MODELS);
    expect(added[0]).toBe('brand-new');
    expect(added.includes('model-11')).toBe(false);
  });

  test('round-trips formatConfigToml -> parseConfigToml and atomically writes via saveConfig', async () => {
    const dir = await makeTempDir('oma-save-cfg-');
    const nestedPath = join(dir, 'nested', 'dir', 'config.toml');

    const custom: OmaConfig = {
      agy_bin: 'C:\\Program Files\\Agy\\agy.exe',
      default_model: 'gemini-4-neon',
      default_thought: 'high',
      default_mode: 'accept-edits',
      recent_models: [
        'gemini-4-neon',
        'claude-opus-5-5',
        'gemini-4-neon',
        'gpt-oss-120b-medium',
      ],
      ui: {
        locale: 'auto',
        auto_collapse_thought: false,
        collapse_compacted: true,
        tool_display: 'compact',
        tool_preview_lines: 24,
        todo_provider: 'native',
        queued_messages: 'queue',
        osc_7501: true,
        reopen_anchor: false,
      },
      approval: {
        auto_allow_tools: ['read_file', 'list_dir', 'read_file'],
      },
    };

    const toml = formatConfigToml(custom);
    const parsed = parseConfigToml(toml);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.config).toEqual({
      ...custom,
      recent_models: ['gemini-4-neon', 'claude-opus-5-5', 'gpt-oss-120b-medium'],
      approval: { auto_allow_tools: ['read_file', 'list_dir'] },
    });

    const writtenPath = await saveConfig(custom, nestedPath);
    expect(writtenPath).toBe(nestedPath);

    // No leftover temp files
    const entries = await readdir(join(dir, 'nested', 'dir'));
    expect(entries).toEqual(['config.toml']);

    const reloaded = await loadConfig({ path: nestedPath });
    expect(reloaded.exists).toBe(true);
    expect(reloaded.warnings).toEqual([]);
    expect(reloaded.config).toEqual(parsed.config);
    expect(DEFAULT_CONFIG.recent_models).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 5. Agy Settings Safe Allowlist Persistence
// ---------------------------------------------------------------------------

describe('src/config/agy_settings.ts strict safe allowlist persistence', () => {
  test('resolves default path and refuses credential-like paths', () => {
    expect(getAgySettingsPath({ homedir: '/home/alice', platform: 'linux' })).toBe(
      '/home/alice/.gemini/antigravity-cli/settings.json',
    );
    expect(getAgySettingsPath({ homedir: 'C:\\Users\\alice', platform: 'win32' })).toBe(
      'C:\\Users\\alice\\.gemini\\antigravity-cli\\settings.json',
    );

    expect(() => getAgySettingsPath({ path: '/tmp/oauth_creds.json' })).toThrow();
    expect(() => getAgySettingsPath({ path: '/tmp/google_accounts.json' })).toThrow();
    expect(() =>
      getAgySettingsPath({ path: '/tmp/jetski-standalone-oauth-token' }),
    ).toThrow();
    expect(AGY_SAFE_SETTING_KEYS).toEqual([
      'toolPermission',
      'enableTerminalSandbox',
      'allowNonWorkspaceAccess',
      'artifactReviewPolicy',
      'useG1Credits',
      'showThinking',
      'orchestrator',
      'usageIndicators',
    ]);
  });

  test('preserves 100% of unknown keys, ignores non-allowlisted patch keys, and deletes keys reset to defaults', async () => {
    const dir = await makeTempDir('oma-agy-settings-');
    const settingsPath = join(dir, 'settings.json');

    // Missing file returns defaults cleanly
    const missing = await loadAgySettings({ path: settingsPath });
    expect(missing.exists).toBe(false);
    expect(missing.settings).toEqual(DEFAULT_AGY_SAFE_SETTINGS);
    expect(missing.warnings).toEqual([]);

    // Seed file with real-world unknown agy TUI keys
    const originalUnknown = {
      altScreenMode: 'auto',
      contextWindow: '1m',
      model: 'gemini-4-neon',
      permissions: { allow: ['read_file'] },
      statusLine: { type: 'command', command: 'echo hi', enabled: true },
      trustedWorkspaces: ['D:\\Projects\\oh-my-agy'],
      toolPermission: 'strict',
      useG1Credits: true,
    };
    await writeFile(settingsPath, `${JSON.stringify(originalUnknown, null, 2)}\n`, 'utf8');

    const loaded = await loadAgySettings({ path: settingsPath });
    expect(loaded.exists).toBe(true);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.settings).toEqual({
      toolPermission: 'strict',
      enableTerminalSandbox: false,
      allowNonWorkspaceAccess: false,
      artifactReviewPolicy: 'asks-for-review',
      useG1Credits: true,
      showThinking: false,
      orchestrator: {},
      usageIndicators: [],
    });
    expect(loaded.presentKeys).toEqual(['toolPermission', 'useG1Credits']);

    // Update safe keys + attempt to sneak non-allowlisted keys + reset one key to default
    const saved = await saveAgySettings(
      {
        toolPermission: 'request-review', // default -> must be DELETED
        enableTerminalSandbox: true,
        allowNonWorkspaceAccess: true,
        artifactReviewPolicy: 'always-proceed',
        useG1Credits: null, // null -> must be DELETED
        model: 'should-be-ignored',
        apiKey: 'secret-ignored',
      },
      { path: settingsPath },
    );

    expect(saved.updatedKeys).toEqual([
      'enableTerminalSandbox',
      'allowNonWorkspaceAccess',
      'artifactReviewPolicy',
    ]);
    expect(saved.deletedKeys).toEqual(['toolPermission', 'useG1Credits']);
    expect(saved.ignoredKeys).toEqual(['model', 'apiKey']);

    // Verify raw JSON on disk: unknown keys preserved 100%, defaults deleted, ignored keys absent
    const rawOnDisk = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(rawOnDisk['altScreenMode']).toBe('auto');
    expect(rawOnDisk['contextWindow']).toBe('1m');
    expect(rawOnDisk['model']).toBe('gemini-4-neon'); // untouched!
    expect(rawOnDisk['permissions']).toEqual({ allow: ['read_file'] });
    expect(rawOnDisk['statusLine']).toEqual({ type: 'command', command: 'echo hi', enabled: true });
    expect(rawOnDisk['trustedWorkspaces']).toEqual(['D:\\Projects\\oh-my-agy']);
    expect('apiKey' in rawOnDisk).toBe(false);
    expect('toolPermission' in rawOnDisk).toBe(false);
    expect('useG1Credits' in rawOnDisk).toBe(false);
    expect(rawOnDisk['enableTerminalSandbox']).toBe(true);
    expect(rawOnDisk['allowNonWorkspaceAccess']).toBe(true);
    expect(rawOnDisk['artifactReviewPolicy']).toBe('always-proceed');

    // Convenience single-key update & no leftover tmp files
    await updateAgySetting('enableTerminalSandbox', false, { path: settingsPath });
    const afterSingle = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect('enableTerminalSandbox' in afterSingle).toBe(false);
    expect(await readdir(dir)).toEqual(['settings.json']);
  });

  test('refuses to overwrite corrupted settings.json on save and warns on load', async () => {
    const dir = await makeTempDir('oma-agy-broken-');
    const settingsPath = join(dir, 'settings.json');
    await writeFile(settingsPath, '{ broken json', 'utf8');

    const loaded = await loadAgySettings({ path: settingsPath });
    expect(loaded.settings).toEqual(DEFAULT_AGY_SAFE_SETTINGS);
    expect(loaded.warnings.length).toBeGreaterThan(0);

    await expect(
      saveAgySettings({ enableTerminalSandbox: true }, { path: settingsPath }),
    ).rejects.toThrow();

    // Original file remains untouched
    expect(await readFile(settingsPath, 'utf8')).toBe('{ broken json');
  });

  test('persists showThinking and orchestrator planner/executor specs without touching unknown keys', async () => {
    expect(parseOrchestratorModelSpec('Gemini 4 Carbon (High)')).toEqual({
      modelName: 'Gemini 4 Carbon',
      thoughtLevel: 'high',
    });
    expect(parseOrchestratorModelSpec('Gemini 4 Neon (Extra)')).toEqual({
      modelName: 'Gemini 4 Neon',
      thoughtLevel: 'xhigh',
    });
    expect(parseOrchestratorModelSpec('GPT-OSS 120B (Medium)')).toEqual({
      modelName: 'GPT-OSS 120B',
      thoughtLevel: 'medium',
    });
    expect(parseOrchestratorModelSpec('Custom Model')).toEqual({
      modelName: 'Custom Model',
    });
    expect(formatOrchestratorModelSpec('Gemini 4 Carbon', 'high')).toBe('Gemini 4 Carbon (High)');
    expect(formatOrchestratorModelSpec('Gemini 4 Hydrogen', 'xhigh')).toBe('Gemini 4 Hydrogen (Extra)');
    expect(formatOrchestratorModelSpec('GPT-OSS 120B (Medium)', undefined)).toBe('GPT-OSS 120B (Medium)');

    const dir = await makeTempDir('oma-agy-orch-');
    const settingsPath = join(dir, 'settings.json');
    await writeFile(settingsPath, JSON.stringify({ model: 'gemini-4-neon', theme: 'dark' }, null, 2), 'utf8');

    const saved = await saveAgySettings(
      {
        showThinking: true,
        orchestrator: {
          planner: 'Gemini 4 Carbon (High)',
          executor: 'Gemini 4 Hydrogen (Extra)',
        },
      },
      { path: settingsPath },
    );
    expect(saved.updatedKeys).toEqual(['showThinking', 'orchestrator']);

    const raw = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(raw['model']).toBe('gemini-4-neon');
    expect(raw['theme']).toBe('dark');
    expect(raw['showThinking']).toBe(true);
    expect(raw['orchestrator']).toEqual({
      planner: 'Gemini 4 Carbon (High)',
      executor: 'Gemini 4 Hydrogen (Extra)',
    });

    const reloaded = await loadAgySettings({ path: settingsPath });
    expect(reloaded.presentKeys).toEqual(['showThinking', 'orchestrator']);
    expect(reloaded.settings.showThinking).toBe(true);
    expect(reloaded.settings.orchestrator).toEqual({
      planner: 'Gemini 4 Carbon (High)',
      executor: 'Gemini 4 Hydrogen (Extra)',
    });

    // Resetting showThinking to default false & orchestrator to empty removes keys cleanly
    const reset = await saveAgySettings(
      { showThinking: false, orchestrator: {} },
      { path: settingsPath },
    );
    expect(reset.deletedKeys).toEqual(['showThinking', 'orchestrator']);
    const rawAfterReset = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect('showThinking' in rawAfterReset).toBe(false);
    expect('orchestrator' in rawAfterReset).toBe(false);
    expect(rawAfterReset['theme']).toBe('dark');

    // agy 1.5.28 usageIndicators normalization & default deletion
    const savedIndicators = await saveAgySettings(
      { usageIndicators: ['reset', 'context', 'context'] },
      { path: settingsPath },
    );
    expect(savedIndicators.updatedKeys).toEqual(['usageIndicators']);
    expect(savedIndicators.settings.usageIndicators).toEqual(['context', 'reset']);
    const reloadedIndicators = await loadAgySettings({ path: settingsPath });
    expect(reloadedIndicators.settings.usageIndicators).toEqual(['context', 'reset']);
    const clearedIndicators = await saveAgySettings({ usageIndicators: [] }, { path: settingsPath });
    expect(clearedIndicators.deletedKeys).toEqual(['usageIndicators']);
    const rawAfterIndicators = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect('usageIndicators' in rawAfterIndicators).toBe(false);
  });

  test('parseAutoCompactOverride & formatAutoCompactSummary handle tokens, K/M shorthand, percentages, clamping & invalid inputs', () => {
    expect(parseAutoCompactOverride('700000')).toEqual({
      raw: '700000',
      kind: 'tokens',
      requestedTokens: 700_000,
      effectiveTokens: 700_000,
      clamped: false,
    });
    expect(parseAutoCompactOverride('800K', 1_000_000)).toEqual({
      raw: '800K',
      kind: 'tokens',
      requestedTokens: 800_000,
      effectiveTokens: 800_000,
      effectivePercent: 80,
      clamped: false,
    });
    expect(parseAutoCompactOverride('0.5M', 1_000_000)).toEqual({
      raw: '0.5M',
      kind: 'tokens',
      requestedTokens: 500_000,
      effectiveTokens: 500_000,
      effectivePercent: 50,
      clamped: false,
    });
    expect(parseAutoCompactOverride('80%', 1_000_000)).toEqual({
      raw: '80%',
      kind: 'percent',
      requestedPercent: 80,
      effectiveTokens: 800_000,
      effectivePercent: 80,
      clamped: false,
    });
    expect(parseAutoCompactOverride('2M', 1_000_000)).toEqual({
      raw: '2M',
      kind: 'tokens',
      requestedTokens: 2_000_000,
      effectiveTokens: 1_000_000,
      effectivePercent: 100,
      clamped: true,
    });

    for (const invalid of [undefined, '', '0', '-10%', 'abc', '120%']) {
      expect(parseAutoCompactOverride(invalid, 1_000_000)).toBeNull();
    }

    const summary800k = formatAutoCompactSummary('800K', 1_000_000);
    expect(summary800k.isOverride).toBe(true);
    expect(summary800k.compactLabel).toBe('800k (80%)');
    expect(summary800k.label).toBe('800k (80%) · override (AGY_CLI_AUTO_COMPACT_OVERRIDE=800K)');

    const summaryClamped = formatAutoCompactSummary('2M', 1_000_000);
    expect(summaryClamped.label).toContain('1M (100%)');
    expect(summaryClamped.label).toContain(', clamped');

    const summaryDefault = formatAutoCompactSummary('abc', 1_000_000);
    expect(summaryDefault.isOverride).toBe(false);
    expect(summaryDefault.compactLabel).toBe('Default');
    expect(summaryDefault.label).toBe('Default (managed by agy)');
  });
});

// ---------------------------------------------------------------------------
// 6. Ecosystem CLI Wrappers (MCP / Plugins / Agents / Skills / Export)
// ---------------------------------------------------------------------------

describe('src/ecosystem/cli.ts offline CLI wrappers & parsers', () => {
  test('lists, toggles, adds, and removes MCP servers via injected execCommand', async () => {
    const calls: string[][] = [];
    const execCommand: ExecCommandFn = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[1] === 'mcp' && cmd[2] === 'list') {
        return {
          exitCode: 0,
          stdout: [
            '✓ filesystem (stdio, enabled) - npx -y @modelcontextprotocol/server-filesystem /work',
            '✗ github (disabled) - https://api.github.com/mcp',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };

    const listed = await listMcpServers('/usr/bin/agy', { execCommand });
    expect(listed.ok).toBe(true);
    expect(listed.servers).toEqual([
      {
        name: 'filesystem',
        enabled: true,
        transport: 'stdio',
        target: 'npx -y @modelcontextprotocol/server-filesystem /work',
        status: 'enabled',
        detail: 'npx -y @modelcontextprotocol/server-filesystem /work',
      },
      {
        name: 'github',
        enabled: false,
        transport: 'http',
        target: 'https://api.github.com/mcp',
        status: 'disabled',
        detail: 'https://api.github.com/mcp',
      },
    ]);

    const toggled = await setMcpServerEnabled('/usr/bin/agy', 'github', true, { execCommand });
    expect(toggled.ok).toBe(true);

    const added = await addMcpServer(
      '/usr/bin/agy',
      {
        name: 'fs',
        commandOrUrl: 'npx',
        args: ['-y', '@mcp/fs', '/work'],
        type: 'stdio',
        env: { NODE_ENV: 'production' },
      },
      { execCommand },
    );
    expect(added.ok).toBe(true);

    const removed = await removeMcpServer('/usr/bin/agy', 'fs', { execCommand });
    expect(removed.ok).toBe(true);

    expect(calls).toEqual([
      ['/usr/bin/agy', 'mcp', 'list'],
      ['/usr/bin/agy', 'mcp', 'enable', 'github'],
      [
        '/usr/bin/agy',
        'mcp',
        'add',
        '--type',
        'stdio',
        '--env',
        'NODE_ENV=production',
        'fs',
        '--',
        'npx',
        '-y',
        '@mcp/fs',
        '/work',
      ],
      ['/usr/bin/agy', 'mcp', 'remove', 'fs'],
    ]);

    expect(parseMcpListOutput('No MCP servers configured.\n')).toEqual([]);
  });

  test('lists and toggles plugins via agy plugin list --json', async () => {
    const calls: string[][] = [];
    const execCommand: ExecCommandFn = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[2] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              name: 'code-review',
              version: '1.2.0',
              description: 'Automated PR review',
              enabled: true,
            },
            {
              name: 'legacy-pack',
              version: '0.9.0',
              disabled: true,
            },
          ]),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'disabled\n', stderr: '' };
    };

    const res = await listPlugins('agy', { execCommand });
    expect(res.ok).toBe(true);
    expect(res.plugins).toEqual([
      {
        name: 'code-review',
        version: '1.2.0',
        description: 'Automated PR review',
        enabled: true,
        source: undefined,
        path: undefined,
      },
      {
        name: 'legacy-pack',
        version: '0.9.0',
        description: undefined,
        enabled: false,
        source: undefined,
        path: undefined,
      },
    ]);

    const toggled = await setPluginEnabled('agy', 'code-review', false, { execCommand });
    expect(toggled.ok).toBe(true);
    expect(calls).toEqual([
      ['agy', 'plugin', 'list', '--json'],
      ['agy', 'plugin', 'disable', 'code-review'],
    ]);

    expect(parsePluginsJsonOutput('[]')).toEqual([]);

    const reviewParsed = parsePluginsJsonOutput(
      JSON.stringify([
        { name: 'hook-plugin', needsReview: true, description: 'Needs hook review' },
        { name: 'legacy-review', status: 'needs review' },
        { name: 'snake-review', needs_review: true, enabled: false },
      ]),
    );
    expect(reviewParsed).toEqual([
      {
        name: 'hook-plugin',
        version: undefined,
        description: 'Needs hook review',
        enabled: false,
        needsReview: true,
        source: undefined,
        path: undefined,
      },
      {
        name: 'legacy-review',
        version: undefined,
        description: undefined,
        enabled: false,
        needsReview: true,
        source: undefined,
        path: undefined,
      },
      {
        name: 'snake-review',
        version: undefined,
        description: undefined,
        enabled: false,
        needsReview: true,
        source: undefined,
        path: undefined,
      },
    ]);
  });

  test('lists agents from text or JSON output', async () => {
    const execCommand: ExecCommandFn = async () => ({
      exitCode: 0,
      stdout: [
        'Available agents:',
        '  reviewer   Reviews pull requests and diffs',
        '  planner (workspace) - Architectural planning agent',
      ].join('\n'),
      stderr: '',
    });

    const res = await listAgents('agy', { execCommand });
    expect(res.ok).toBe(true);
    expect(res.agents).toEqual([
      { name: 'reviewer', description: 'Reviews pull requests and diffs', source: undefined },
      { name: 'planner', description: 'Architectural planning agent', source: 'workspace' },
    ]);

    expect(parseAgentsOutput('')).toEqual([]);
  });

  test('scanLocalSkills merges workspace, global SKILL.md files and ACP commands by priority', async () => {
    const root = await makeTempDir('oma-skills-');
    const workspaceDir = join(root, 'repo');
    const fakeHome = join(root, 'home');

    // Workspace skill (also shadows global skill with same name)
    const wsSkillDir = join(workspaceDir, '.agents', 'skills', 'deploy-helper');
    await mkdir(wsSkillDir, { recursive: true });
    await writeFile(
      join(wsSkillDir, 'SKILL.md'),
      [
        '---',
        'name: deploy-helper',
        'description: Workspace deploy checklist',
        '---',
        '# Deploy Helper',
        '',
        'Run build and verify artifacts.',
      ].join('\n'),
      'utf8',
    );

    // Global skill (shadowed) + unique global skill
    const globalShadowDir = join(fakeHome, '.gemini', 'config', 'skills', 'deploy-helper');
    const globalOnlyDir = join(fakeHome, '.gemini', 'config', 'skills', 'rust-audit');
    await mkdir(globalShadowDir, { recursive: true });
    await mkdir(globalOnlyDir, { recursive: true });
    await writeFile(
      join(globalShadowDir, 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: Global version\n---\nGlobal body',
      'utf8',
    );
    await writeFile(
      join(globalOnlyDir, 'SKILL.md'),
      '# Rust Audit\n\nInspect unsafe blocks carefully.',
      'utf8',
    );

    const skills = await scanLocalSkills(
      workspaceDir,
      [
        { name: 'deploy-helper', description: 'ACP description', input: { hint: '<env>' } },
        { name: 'run-workflow', description: 'Run Python workflow script' },
      ],
      { homedir: fakeHome },
    );

    expect(skills.map((s) => `${s.source}:${s.name}`)).toEqual([
      'workspace:deploy-helper',
      'global:rust-audit',
      'acp:run-workflow',
    ]);
    expect(skills[0]?.description).toBe('Workspace deploy checklist');
    expect(skills[0]?.inputHint).toBe('<env>');
    expect(skills[0]?.preview).toContain('Run build and verify artifacts.');
    expect(skills[1]?.description).toBe('Inspect unsafe blocks carefully.');
    expect(skills[2]?.filePath).toBeUndefined();
  });

  test('scanLocalSkills discovers ~/.agents/skills (including symlinks) with ~/.gemini/config/skills precedence and respects test isolation', async () => {
    const root = await makeTempDir('oma-agents-skills-');
    const workspaceDir = join(root, 'repo');
    const fakeHome = join(root, 'home');

    // ~/.gemini/config/skills/shared-skill (must override ~/.agents/skills/shared-skill)
    const geminiShared = join(fakeHome, '.gemini', 'config', 'skills', 'shared-skill');
    await mkdir(geminiShared, { recursive: true });
    await writeFile(
      join(geminiShared, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Gemini global skill\n---\nFrom gemini',
      'utf8',
    );

    // ~/.agents/skills/shared-skill (shadowed) + symlinked ~/.agents/skills/apk-reverse
    const agentsSkillsRoot = join(fakeHome, '.agents', 'skills');
    const agentsShared = join(agentsSkillsRoot, 'shared-skill');
    const externalTarget = join(root, 'external-apk-reverse');
    await mkdir(agentsShared, { recursive: true });
    await mkdir(externalTarget, { recursive: true });
    await writeFile(
      join(agentsShared, 'SKILL.md'),
      '---\nname: shared-skill\ndescription: Agents shared skill\n---\nFrom agents',
      'utf8',
    );
    await writeFile(
      join(externalTarget, 'SKILL.md'),
      '---\nname: apk-reverse\ndescription: Reverse engineer APKs\n---\nInspect dex & smali.',
      'utf8',
    );
    await symlink(externalTarget, join(agentsSkillsRoot, 'apk-reverse'), 'dir');

    const skills = await scanLocalSkills(workspaceDir, [], { homedir: fakeHome });
    expect(skills.map((s) => `${s.source}:${s.name}`)).toEqual([
      'global:apk-reverse',
      'global:shared-skill',
    ]);
    expect(skills.find((s) => s.name === 'shared-skill')?.description).toBe('Gemini global skill');
    expect(skills.find((s) => s.name === 'apk-reverse')?.preview).toContain('Inspect dex & smali.');

    // When globalSkillsDir is overridden without homedir or agentsGlobalSkillsDir, host ~/.agents/skills is skipped
    const isolated = await scanLocalSkills(workspaceDir, [], {
      workspaceSkillsDir: join(root, 'empty-ws'),
      globalSkillsDir: join(root, 'empty-global'),
    });
    expect(isolated).toEqual([]);
  });

  test('agy 1.5.21: scanLocalSkills resolves versioned <package>/<version>/SKILL.md choosing stable or highest SemVer', async () => {
    const root = await makeTempDir('oma-versioned-skills-');
    const wsSkills = join(root, 'ws-skills');

    // 1. Package with `stable` and higher SemVer `2.0.0` -> prefers `stable`
    for (const [ver, desc] of [
      ['1.0.0', 'Old 1.0.0'],
      ['2.0.0', 'Unstable 2.0.0'],
      ['stable', 'Stable release'],
    ] as const) {
      const dir = join(wsSkills, 'pkg-stable', ver);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `---\ndescription: ${desc}\n---\nBody ${ver}`, 'utf8');
    }

    // 2. Package without `stable` -> chooses highest SemVer (2.0.0 > 2.0.0-rc.1 > 1.10.0 > 1.2.0)
    for (const [ver, desc] of [
      ['1.2.0', 'v1.2.0'],
      ['1.10.0', 'v1.10.0'],
      ['2.0.0-rc.1', 'v2.0.0 rc1'],
      ['2.0.0', 'v2.0.0 final'],
      ['notes', 'Not a version'],
    ] as const) {
      const dir = join(wsSkills, 'pkg-semver', ver);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `---\ndescription: ${desc}\n---\nBody ${ver}`, 'utf8');
    }

    // 3. Package comparing minor numbers numerically (1.10.0 > 1.2.0)
    for (const [ver, desc] of [
      ['1.2.0', 'Minor 2'],
      ['1.10.0', 'Minor 10'],
    ] as const) {
      const dir = join(wsSkills, 'pkg-minor', ver);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), `---\ndescription: ${desc}\n---\nBody ${ver}`, 'utf8');
    }

    // 4. Package with only non-SemVer subfolder -> ignored
    await mkdir(join(wsSkills, 'pkg-non-semver', 'drafts'), { recursive: true });
    await writeFile(
      join(wsSkills, 'pkg-non-semver', 'drafts', 'SKILL.md'),
      '---\ndescription: Ignored draft\n---\n',
      'utf8',
    );

    const skills = await scanLocalSkills(root, [], {
      workspaceSkillsDir: wsSkills,
      globalSkillsDir: join(root, 'empty-global'),
    });

    expect(skills.map((s) => s.name)).toEqual(['pkg-minor', 'pkg-semver', 'pkg-stable']);
    expect(skills.find((s) => s.name === 'pkg-stable')?.description).toBe('Stable release');
    expect(skills.find((s) => s.name === 'pkg-semver')?.description).toBe('v2.0.0 final');
    expect(skills.find((s) => s.name === 'pkg-minor')?.description).toBe('Minor 10');
  });

  test('exportTranscriptMarkdown renders full Markdown and writes atomically to default or custom path', async () => {
    const dir = await makeTempDir('oma-export-');
    const turns: ExportableTurn[] = [
      {
        index: 0,
        user: {
          text: 'Inspect `src/index.ts` please.',
          timeLabel: '14:20',
          attachments: [{ kind: 'file', name: 'index.ts', path: 'src/index.ts' }],
        },
        timeline: [
          { kind: 'thought', id: 'th-1' },
          { kind: 'tool', id: 'tc-1' },
          { kind: 'assistant', id: 'as-1' },
          { kind: 'notice', id: 'nt-1' },
        ],
        thoughts: [{ id: 'th-1', text: 'Need to read the file first.', tookMs: 1250 }],
        toolCalls: [
          {
            toolCallId: 'tc-1',
            displayName: 'bash',
            title: 'bun test',
            status: 'done',
            exitCode: 0,
            outputText: '```nested fence```\n12 pass',
            diffs: [{ path: 'src/index.ts', patchText: '+export const ok = true;' }],
          },
        ],
        assistantSegments: [{ id: 'as-1', text: 'All tests passed!' }],
        notices: [{ id: 'nt-1', kind: 'compaction', text: 'Compacted 4 turns.' }],
        assistantText: 'All tests passed!',
        status: 'done',
      },
    ];

    const md = formatTranscriptMarkdown(turns, {
      sessionId: 'sess-exp-1',
      title: 'Fix Cursor & Export',
      model: 'gemini-4-neon',
      thoughtLevel: 'high',
      mode: 'default',
      cwd: dir,
      exportedAt: '2026-11-21T01:30:00.000Z',
    });

    expect(md).toContain('# Fix Cursor & Export');
    expect(md).toContain('`sess-exp-1`');
    expect(md).toContain('Thinking (1.3s)');
    expect(md).toContain('````text'); // fence expanded beyond triple backtick
    expect(md).toContain('All tests passed!');
    expect(md).toContain('> **Compaction**: Compacted 4 turns.');

    // 1. Default path under <dataDir>/exports/<slug>.md
    const defaultExport = await exportTranscriptMarkdown(turns, {
      sessionId: 'sess-exp-1',
      title: 'Fix Cursor & Export',
      dataDir: dir,
      exportedAt: '2026-11-21T01:30:00.000Z',
    });
    expect(defaultExport.path.startsWith(join(dir, 'exports'))).toBe(true);
    expect(defaultExport.path.endsWith('.md')).toBe(true);
    expect(defaultExport.turnCount).toBe(1);
    expect(await readFile(defaultExport.path, 'utf8')).toBe(defaultExport.markdown);

    // 2. Explicit relative path resolved against meta.cwd
    const customExport = await exportTranscriptMarkdown(
      turns,
      { cwd: dir, title: 'Custom' },
      'out/transcript.md',
    );
    expect(customExport.path).toBe(join(dir, 'out', 'transcript.md'));
    expect(await readdir(join(dir, 'out'))).toEqual(['transcript.md']);
  });
});

describe('Usage quota parsing & fetching (agy -p /usage)', () => {
  test('parseUsageQuotaOutput handles --output-format json, response TSV, plain text, and empty output', () => {
    const fixedNow = Date.parse('2026-11-25T13:15:00Z');
    const jsonPayload = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-01T00:27:39Z',
      command: {
        name: 'usage',
        data: {
          description: 'Shared quota description',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini 4 Neon, Gemini 4 Carbon',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.87077,
                  reset_time: '2026-12-01T00:27:39Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.9899,
                  reset_time: '2026-11-25T16:05:15Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z',
                },
              ],
            },
          ],
        },
      },
    });

    const parsedJson = parseUsageQuotaOutput(jsonPayload, fixedNow);
    expect(parsedJson).not.toBeNull();
    expect(parsedJson?.description).toBe('Shared quota description');
    expect(parsedJson?.groups).toHaveLength(2);
    expect(parsedJson?.groups[0]?.buckets[0]).toMatchObject({
      id: 'gemini-weekly',
      window: 'weekly',
      remainingPercent: 87.08,
      resetTime: '2026-12-01T00:27:39Z',
    });
    expect(parsedJson?.groups[0]?.buckets[1]).toMatchObject({
      id: 'gemini-5h',
      window: '5h',
      remainingPercent: 98.99,
    });
    expect(parsedJson?.groups[1]?.buckets[0]).toEqual({
      id: '3p-weekly',
      name: 'Weekly Limit Remaining',
      window: 'weekly',
      remainingFraction: 1,
      remainingPercent: 100,
    });

    // JSON envelope with only response TSV lines
    const tsvEnvelope = JSON.stringify({
      status: 'SUCCESS',
      response:
        'Gemini Models\tWeekly Limit Remaining\t64%\t2026-12-01T00:27:39Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n',
    });
    const parsedTsv = parseUsageQuotaOutput(tsvEnvelope, fixedNow);
    expect(parsedTsv?.groups).toHaveLength(2);
    expect(parsedTsv?.groups[0]?.buckets[0]?.remainingPercent).toBe(64);
    expect(parsedTsv?.groups[1]?.buckets[0]?.resetTime).toBeUndefined();

    // Plain text output from `agy -p /usage`
    const plainOutput = [
      'Quota:',
      'Gemini Models          Weekly Limit Remaining     87%   2026-12-01 08:27 CST',
      'Gemini Models          Five Hour Limit Remaining  99%   2026-11-26 00:05 CST',
      'Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 08:00 CST',
    ].join('\n');
    const parsedPlain = parseUsageQuotaOutput(plainOutput, fixedNow);
    expect(parsedPlain?.groups).toHaveLength(2);
    expect(parsedPlain?.groups[0]?.buckets.map((b) => b.remainingPercent)).toEqual([87, 99]);
    expect(parsedPlain?.groups[0]?.buckets[0]?.resetTime).toBe('2026-12-01 08:27 CST');
    expect(parsedPlain?.groups[0]?.buckets[0]?.resetAtMs).toBeUndefined();
    expect(parsedPlain?.groups[1]?.buckets[0]?.resetTime).toBeUndefined();

    expect(parseUsageQuotaOutput('')).toBeNull();
    expect(parseUsageQuotaOutput(JSON.stringify({ status: 'ERROR' }))).toBeNull();
  });

  test('formatQuotaResetCountdown formats >=24h, <24h, <1h, Full, and fallback timestamps', () => {
    const now = Date.parse('2026-11-25T13:15:00Z');
    expect(
      formatQuotaResetCountdown(
        { remainingPercent: 87, resetAtMs: now + ((5 * 24 + 11) * 60 + 13) * 60_000 },
        now,
      ),
    ).toBe('in 5d 11h 13m');
    expect(
      formatQuotaResetCountdown(
        { remainingPercent: 99, resetAtMs: now + (2 * 60 + 49) * 60_000 },
        now,
      ),
    ).toBe('in 2h 49m');
    expect(
      formatQuotaResetCountdown(
        { remainingPercent: 40, resetAtMs: now + 15 * 60_000 },
        now,
      ),
    ).toBe('in 15m');
    expect(formatQuotaResetCountdown({ remainingPercent: 100 }, now)).toBe('Full');
    expect(
      formatQuotaResetCountdown({ remainingPercent: 87, resetTime: '2026-12-01 08:27 CST' }, now),
    ).toBe('2026-12-01 08:27 CST');
  });

  test('formatQuotaResetClock and formatQuotaResetDisplay format local clock and reset states', () => {
    const localNow = new Date(2026, 10, 25, 9, 15).getTime();
    const sameDayReset = new Date(2026, 10, 25, 14, 5).getTime();
    const sameYearReset = new Date(2026, 11, 1, 8, 27).getTime();
    const nextYearReset = new Date(2027, 0, 3, 6, 4).getTime();

    expect(formatQuotaResetClock(sameDayReset, localNow)).toBe('Today 14:05');
    expect(formatQuotaResetClock(sameYearReset, localNow)).toBe('12-01 08:27');
    expect(formatQuotaResetClock(nextYearReset, localNow)).toBe('2027-01-03 06:04');

    expect(
      formatQuotaResetDisplay({ remainingPercent: 87, resetAtMs: sameYearReset }, localNow),
    ).toEqual({
      kind: 'scheduled',
      countdown: 'in 5d 23h 12m',
      localTime: '12-01 08:27',
      text: 'Resets in 5d 23h 12m · 12-01 08:27',
    });
    expect(
      formatQuotaResetDisplay({ remainingPercent: 50, resetAtMs: localNow - 60_000 }, localNow),
    ).toEqual({
      kind: 'refreshing',
      text: 'Refreshing soon',
    });
    expect(
      formatQuotaResetDisplay({ remainingPercent: 100, resetAtMs: localNow - 60_000 }, localNow),
    ).toEqual({
      kind: 'full',
      text: 'Full',
    });
    expect(
      formatQuotaResetDisplay({ remainingPercent: 86, resetTime: '2026-12-01 08:27 CST' }, localNow),
    ).toEqual({
      kind: 'raw',
      localTime: '2026-12-01 08:27 CST',
      text: 'Resets 2026-12-01 08:27 CST',
    });
    expect(formatQuotaResetDisplay({ remainingPercent: 100 }, localNow)).toEqual({
      kind: 'full',
      text: 'Full',
    });
    expect(formatQuotaResetDisplay({ remainingPercent: 60 }, localNow)).toEqual({
      kind: 'unknown',
      text: '—',
    });
    expect(formatQuotaPercent(0.87077)).toBe('87.08%');
    expect(formatQuotaPercent(0.9899)).toBe('98.99%');
    expect(formatQuotaPercent(1)).toBe('100.00%');
    expect(formatQuotaPercent(0)).toBe('0.00%');
    expect(formatQuotaPercent(-0.1)).toBe('0.00%');
    expect(formatQuotaPercent(1.5)).toBe('100.00%');
  });

  test('agy 1.5.22: fetchUsageQuota invokes agy usage --json, falls back when unsupported, and reports errors', async () => {
    const calls: string[][] = [];
    const okRes = await fetchUsageQuota('/custom/agy', {
      execCommand: async (cmd, opts) => {
        calls.push([...cmd]);
        expect(opts?.timeoutMs).toBe(10_000);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    buckets: [
                      { id: 'g-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.75 },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.quota?.groups[0]?.buckets[0]?.remainingPercent).toBe(75);
    expect(calls[0]).toEqual(['/custom/agy', 'usage', '--json']);

    const fallbackCalls: string[][] = [];
    const fallbackRes = await fetchUsageQuota('agy', {
      execCommand: async (cmd) => {
        fallbackCalls.push([...cmd]);
        if (cmd[1] === 'usage') {
          return { exitCode: 2, stdout: '', stderr: 'unknown flag: --json' };
        }
        if (cmd.includes('--output-format')) {
          return { exitCode: 2, stdout: '', stderr: 'flag provided but not defined: -output-format' };
        }
        return {
          exitCode: 0,
          stdout: 'Quota:\nGemini Models          Weekly Limit Remaining     52%   2026-12-01 08:27 CST\n',
          stderr: '',
        };
      },
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.quota?.groups[0]?.buckets[0]?.remainingPercent).toBe(52);
    expect(fallbackCalls).toEqual([
      ['agy', 'usage', '--json'],
      ['agy', '-p', '/usage', '--output-format', 'json'],
      ['agy', '-p', '/usage'],
    ]);

    const errCalls: string[][] = [];
    const errRes = await fetchUsageQuota('agy', {
      execCommand: async (cmd) => {
        errCalls.push([...cmd]);
        return { exitCode: 1, stdout: '', stderr: 'Not signed in' };
      },
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.error).toContain('Not signed in');
    expect(errCalls).toEqual([['agy', 'usage', '--json']]);
  });

  test('parseAgyVersionOutput and probeAgyVersion extract version quickly with safe error handling', async () => {
    expect(parseAgyVersionOutput('1.5.17\n')).toBe('1.5.17');
    expect(parseAgyVersionOutput('\x1b[32mantigravity-cli v1.5.17-rc.1\x1b[0m\n')).toBe('1.5.17-rc.1');
    expect(parseAgyVersionOutput('')).toBeUndefined();
    expect(parseAgyVersionOutput('no version here')).toBeUndefined();

    const calls: Array<{ cmd: readonly string[]; timeoutMs?: number }> = [];
    const ok = await probeAgyVersion('/custom/agy', {
      execCommand: async (cmd, opts) => {
        calls.push({ cmd, timeoutMs: opts?.timeoutMs });
        return { exitCode: 0, stdout: '1.5.17\n', stderr: '' };
      },
    });
    expect(ok).toBe('1.5.17');
    expect(calls).toEqual([{ cmd: ['/custom/agy', '--version'], timeoutMs: 3_000 }]);

    expect(
      await probeAgyVersion('agy', {
        execCommand: async () => ({ exitCode: 1, stdout: '1.5.17', stderr: 'failed' }),
      }),
    ).toBeUndefined();

    expect(
      await probeAgyVersion('agy', {
        execCommand: async () => {
          throw new Error('spawn failed');
        },
      }),
    ).toBeUndefined();
  });

  test('defaultExecCommand resolves promptly on timeout even when descendants inherit stdout/stderr pipes', async () => {
    const inheritedPipeScript = [
      'process.stdout.write("partial\\n");',
      'const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 2500)"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });',
      'child.unref();',
      'process.exit(0);',
    ].join(' ');

    const t0 = Date.now();
    const exitedParentRes = await defaultExecCommand([process.execPath, '-e', inheritedPipeScript], {
      timeoutMs: 150,
    });
    const exitedElapsed = Date.now() - t0;

    expect(exitedParentRes.exitCode).toBe(124);
    expect(exitedParentRes.stdout).toContain('partial');
    expect(exitedParentRes.stderr).toContain('Command timed out after 150ms');
    expect(exitedElapsed).toBeLessThan(1200);

    const liveTreeScript = [
      'process.stdout.write("partial\\n");',
      'Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 2500)"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });',
      'setTimeout(() => {}, 2500);',
    ].join(' ');

    const t1 = Date.now();
    const liveTreeRes = await defaultExecCommand([process.execPath, '-e', liveTreeScript], {
      timeoutMs: 150,
    });
    const liveElapsed = Date.now() - t1;

    expect(liveTreeRes.exitCode).toBe(124);
    expect(liveTreeRes.stdout).toContain('partial');
    expect(liveTreeRes.stderr).toContain('Command timed out after 150ms');
    expect(liveElapsed).toBeLessThan(1200);
  });

  test('agy 1.5.28: parseUsageQuotaOutput preserves buckets when remaining_fraction is omitted or text prints quota info unavailable', () => {
    const jsonMissingFraction = JSON.stringify({
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\tquota info unavailable\t\n',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  reset_time: '2026-12-15T00:00:00Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.85,
                },
              ],
            },
          ],
        },
      },
    });
    const parsedJson = parseUsageQuotaOutput(jsonMissingFraction);
    expect(parsedJson?.groups).toHaveLength(2);
    expect(parsedJson?.groups[0]?.buckets[0]).toMatchObject({
      id: 'gemini-weekly',
      window: 'weekly',
      resetTime: '2026-12-15T00:00:00Z',
    });
    expect(parsedJson?.groups[0]?.buckets[0]?.remainingFraction).toBeUndefined();
    expect(parsedJson?.groups[0]?.buckets[0]?.remainingPercent).toBeUndefined();
    expect(parsedJson?.groups[1]?.buckets[0]?.remainingPercent).toBe(85);

    const tsvUnavailable = JSON.stringify({
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\tquota info unavailable\t2026-12-15T00:00:00Z\n',
    });
    const parsedTsv = parseUsageQuotaOutput(tsvUnavailable);
    expect(parsedTsv?.groups).toHaveLength(1);
    expect(parsedTsv?.groups[0]?.buckets[0]?.remainingFraction).toBeUndefined();
    expect(parsedTsv?.groups[0]?.buckets[0]?.resetTime).toBe('2026-12-15T00:00:00Z');

    const plainUnavailable = [
      'Quota:',
      'Gemini Models          Weekly Limit Remaining     quota info unavailable',
    ].join('\n');
    const parsedPlain = parseUsageQuotaOutput(plainUnavailable);
    expect(parsedPlain?.groups).toHaveLength(1);
    expect(parsedPlain?.groups[0]?.buckets[0]?.name).toBe('Weekly Limit Remaining');
    expect(parsedPlain?.groups[0]?.buckets[0]?.remainingPercent).toBeUndefined();
  });

  test('agy 1.5.28: resolveAgyLoginArgs and checkAgyAuthStatus integrate top-level agy login', async () => {
    expect(resolveAgyLoginArgs('1.5.28')).toEqual(['login']);
    expect(resolveAgyLoginArgs('1.5.28', { noBrowser: true })).toEqual(['login', '--no-browser']);
    expect(resolveAgyLoginArgs('1.5.27')).toEqual(['acp', '--login']);
    expect(resolveAgyLoginArgs(undefined)).toEqual(['acp', '--login']);

    const signedIn = await checkAgyAuthStatus('/bin/agy', {
      execCommand: async (cmd) => {
        expect(cmd).toEqual(['/bin/agy', 'login', '--status']);
        return { exitCode: 0, stdout: 'Signed in\n', stderr: '' };
      },
    });
    expect(signedIn).toEqual({ supported: true, signedIn: true, exitCode: 0 });

    const signedOut = await checkAgyAuthStatus('agy', {
      execCommand: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    });
    expect(signedOut).toEqual({ supported: true, signedIn: false, exitCode: 1 });

    const unsupported = await checkAgyAuthStatus('agy', {
      execCommand: async () => ({ exitCode: 2, stdout: '', stderr: 'unknown command "login"' }),
    });
    expect(unsupported.supported).toBe(false);
  });

  test('agy 1.5.29: parseUsageQuotaOutput parses count-based remaining_amount and "<N> remaining" buckets', () => {
    const jsonCounted = JSON.stringify({
      status: 'SUCCESS',
      response: 'Image Credits\tDaily Quota\t12 remaining\t\n',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Image Credits',
              buckets: [
                {
                  id: 'img-daily',
                  name: 'Daily Quota',
                  remaining_amount: 12,
                  reset_time: '2026-12-15T00:00:00Z',
                },
              ],
            },
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.72,
                },
              ],
            },
          ],
        },
      },
    });
    const parsedJson = parseUsageQuotaOutput(jsonCounted);
    expect(parsedJson?.groups).toHaveLength(2);
    expect(parsedJson?.groups[0]?.buckets[0]).toMatchObject({
      id: 'img-daily',
      name: 'Daily Quota',
      remainingAmount: 12,
      resetTime: '2026-12-15T00:00:00Z',
    });
    expect(parsedJson?.groups[0]?.buckets[0]?.remainingFraction).toBeUndefined();
    expect(parsedJson?.groups[1]?.buckets[0]?.remainingPercent).toBe(72);

    const plainCounted = [
      'Quota:',
      'Image Credits          Daily Quota     8 remaining     2026-12-15T00:00:00Z',
      'Audio Credits          Weekly Quota    quota info unavailable',
    ].join('\n');
    const parsedPlain = parseUsageQuotaOutput(plainCounted);
    expect(parsedPlain?.groups).toHaveLength(2);
    expect(parsedPlain?.groups[0]?.buckets[0]?.remainingAmount).toBe(8);
    expect(parsedPlain?.groups[0]?.buckets[0]?.resetTime).toBe('2026-12-15T00:00:00Z');
    expect(parsedPlain?.groups[1]?.buckets[0]?.remainingAmount).toBeUndefined();
  });

  test('agy 1.5.30: informational-only quota groups, resolveEffectiveContextCeiling, and multi-marketplace plugin disambiguation', () => {
    const infoGroupJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Workspace Shared Pool',
              description: 'Shared quota pool managed by your organization.',
              buckets: [],
            },
          ],
        },
      },
    });
    const parsedGroup = parseUsageQuotaOutput(infoGroupJson);
    expect(parsedGroup?.groups).toEqual([
      {
        name: 'Workspace Shared Pool',
        description: 'Shared quota pool managed by your organization.',
        buckets: [],
      },
    ]);

    const topDescOnlyJson = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          description: 'Unlimited enterprise plan pool.',
          groups: [],
        },
      },
    });
    const parsedTopDesc = parseUsageQuotaOutput(topDescOnlyJson);
    expect(parsedTopDesc?.groups).toEqual([
      {
        name: 'Plan Quota',
        description: 'Unlimited enterprise plan pool.',
        buckets: [],
      },
    ]);

    expect(resolveEffectiveContextCeiling(512_000)).toEqual({
      ceiling: 512_000,
      isOverride: false,
      rawCapacity: 512_000,
    });
    expect(resolveEffectiveContextCeiling(512_000, '400K')).toEqual({
      ceiling: 400_000,
      isOverride: true,
      rawCapacity: 512_000,
    });
    expect(resolveEffectiveContextCeiling(500_000, '80%')).toEqual({
      ceiling: 400_000,
      isOverride: true,
      rawCapacity: 500_000,
    });
    expect(resolveEffectiveContextCeiling(512_000, '900K')).toEqual({
      ceiling: 512_000,
      isOverride: true,
      rawCapacity: 512_000,
    });

    const plugins = [
      { name: 'review', source: 'official' },
      { name: 'review', source: 'internal' },
      { name: 'unique-tool', source: 'official' },
    ];
    expect(resolvePluginTargetId(plugins[0]!, plugins)).toBe('review@official');
    expect(resolvePluginTargetId(plugins[1]!, plugins)).toBe('review@internal');
    expect(resolvePluginTargetId(plugins[2]!, plugins)).toBe('unique-tool');
  });

  test('adapts to agy 1.5.31 usage command classification, text sanitization, URL guard, and eligibility error capture', async () => {
    expect(isAcpSkillCommand('usage')).toBe(false);
    expect(resolveAcpCommandIcon('usage')).toBe('stats');

    const polluted =
      '\x1b[33mModel\x1b[0m\t\x1b]8;;https://evil.example\x07Bucket\x1b]8;;\x07\u202E\u200B\x07\nLine2';
    expect(sanitizeCliText(polluted)).toBe('Model\tBucket\nLine2');

    expect(isSafeHttpsUrl('https://antigravity.google/upgrade')).toBe(true);
    expect(isSafeHttpsUrl('http://antigravity.google/upgrade')).toBe(false);
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpsUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeHttpsUrl('https://user:pass@antigravity.google/upgrade')).toBe(false);
    expect(isSafeHttpsUrl('https://antigravity.google/\u200Bupgrade')).toBe(false);

    const eligibilityMsg =
      'Account verification required before quota access. Verify at https://accounts.google.com/verify';
    const jsonEligibilityExec: ExecCommandFn = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ERROR',
        command: {
          name: 'usage',
          data: {
            eligibilityMessage: `\x1b[31m${eligibilityMsg}\x1b[0m\u200B`,
          },
        },
      }),
      stderr: '',
    });
    const jsonEligibilityRes = await fetchUsageQuota('agy', { execCommand: jsonEligibilityExec });
    expect(jsonEligibilityRes.ok).toBe(false);
    expect(jsonEligibilityRes.error).toBe(eligibilityMsg);

    const plainAppealText = 'Quota unavailable for this account. Appeal: https://support.google.com/appeal';
    const plainEligibilityExec: ExecCommandFn = async () => ({
      exitCode: 0,
      stdout: `\x1b[33m${plainAppealText}\x1b[0m`,
      stderr: '',
    });
    const plainEligibilityRes = await fetchUsageQuota('agy', { execCommand: plainEligibilityExec });
    expect(plainEligibilityRes.ok).toBe(false);
    expect(plainEligibilityRes.error).toBe(plainAppealText);
  });

  test('adapts to agy 1.5.32: supportsAcpAutoCompactOverride, admin-disabled MCP parsing, symlink-safe saveAgySettings, and eligibility prefix cleanup', async () => {
    expect(supportsAcpAutoCompactOverride(undefined)).toBe(false);
    expect(supportsAcpAutoCompactOverride('1.5.31')).toBe(false);
    expect(supportsAcpAutoCompactOverride('1.5.32')).toBe(true);
    expect(supportsAcpAutoCompactOverride('1.5.33')).toBe(true);

    const parsedMcp = parseMcpListOutput(
      [
        '- corp-mcp (disabled by admin) - npx -y @corp/mcp',
        'corp-tbl   stdio   disabled by admin   npx -y @corp/tbl',
        '- local-mcp (enabled) - npx -y @local/mcp',
      ].join('\n'),
    );
    expect(parsedMcp).toEqual([
      {
        name: 'corp-mcp',
        enabled: false,
        disabledByAdmin: true,
        transport: 'stdio',
        target: 'npx -y @corp/mcp',
        status: 'disabled by admin',
        detail: 'npx -y @corp/mcp',
      },
      {
        name: 'corp-tbl',
        enabled: false,
        disabledByAdmin: true,
        transport: 'stdio',
        target: 'npx -y @corp/tbl',
        status: 'disabled by admin',
        detail: 'npx -y @corp/tbl',
      },
      {
        name: 'local-mcp',
        enabled: true,
        transport: 'stdio',
        target: 'npx -y @local/mcp',
        status: 'enabled',
        detail: 'npx -y @local/mcp',
      },
    ]);

    const jsonMcp = parseMcpListOutput(
      JSON.stringify({
        servers: [
          {
            name: 'corp-json',
            enabled: false,
            status: 'disabled by admin',
            command: 'node server.js',
          },
        ],
      }),
    );
    expect(jsonMcp[0]).toMatchObject({
      name: 'corp-json',
      enabled: false,
      disabledByAdmin: true,
      status: 'disabled by admin',
    });

    const dir = await makeTempDir('oma-agy-1532-');
    const realPath = join(dir, 'real-settings.json');
    const linkPath = join(dir, 'settings.json');
    await writeFile(realPath, JSON.stringify({ keepUnknown: 1 }, null, 2), 'utf8');
    if (process.platform !== 'win32') {
      await chmod(realPath, 0o600);
    }
    await symlink(realPath, linkPath);

    await saveAgySettings({ showThinking: true }, { path: linkPath });
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(realPath, 'utf8'))).toEqual({
      keepUnknown: 1,
      showThinking: true,
    });
    if (process.platform !== 'win32') {
      expect((await stat(realPath)).mode & 0o777).toBe(0o600);
    }

    const dirTarget = join(dir, 'not-a-file');
    const dirLink = join(dir, 'dir-link.json');
    await mkdir(dirTarget);
    await symlink(dirTarget, dirLink);
    await expect(saveAgySettings({ showThinking: true }, { path: dirLink })).rejects.toThrow();

    const prefixedEligibility =
      'Eligibility check failed: PERMISSION_DENIED (code 403): Your workspace plan lacks quota access. Run /logout to sign in with another account.';
    const strippedExec: ExecCommandFn = async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        status: 'ERROR',
        command: {
          name: 'usage',
          data: { eligibilityMessage: prefixedEligibility },
        },
      }),
      stderr: '',
    });
    const strippedRes = await fetchUsageQuota('agy', { execCommand: strippedExec });
    expect(strippedRes.ok).toBe(false);
    expect(strippedRes.error).toBe(
      'Your workspace plan lacks quota access. Run /logout to sign in with another account.',
    );
  });

  test('adapts to agy 1.6.0: isSafeMcpServerName validation, unsafe MCP rejection, and Remote Control credential guard', async () => {
    expect(isSafeMcpServerName('github')).toBe(true);
    expect(isSafeMcpServerName('corp-mcp')).toBe(true);
    expect(isSafeMcpServerName('my.server')).toBe(true);
    expect(isSafeMcpServerName('team@prod')).toBe(true);

    for (const unsafeName of [
      '',
      '   ',
      '.',
      '..',
      '../escape',
      'foo..bar',
      'org/server',
      'org\\server',
      'bad\0name',
      'bad\nname',
      'bad\u202ename',
    ]) {
      expect(isSafeMcpServerName(unsafeName)).toBe(false);
    }

    const parsedText = parseMcpListOutput(
      [
        '- github (enabled) - npx -y @mcp/github',
        '- bad/server (enabled) - npx -y @bad/server',
        '- ../escape (enabled) - npx -y @bad/escape',
        'evil\\name   stdio   enabled   npx -y @bad/win',
      ].join('\n'),
    );
    expect(parsedText.map((s) => s.name)).toEqual(['github']);

    const parsedJson = parseMcpListOutput(
      JSON.stringify({
        servers: [
          { name: 'corp-mcp', enabled: true, command: 'node ok.js' },
          { name: 'bad/name', enabled: true, command: 'node bad.js' },
          { name: '..\\traverse', enabled: true, command: 'node bad2.js' },
          { name: 'bad\x00ctrl', enabled: true, command: 'node bad3.js' },
        ],
      }),
    );
    expect(parsedJson.map((s) => s.name)).toEqual(['corp-mcp']);

    const calls: string[][] = [];
    const execCommand: ExecCommandFn = async (cmd) => {
      calls.push([...cmd]);
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const addBad = await addMcpServer(
      '/usr/bin/agy',
      { name: '../evil', commandOrUrl: 'npx', args: ['-y', '@bad/mcp'] },
      { execCommand },
    );
    expect(addBad.ok).toBe(false);
    expect(addBad.error).toContain('Invalid MCP server name');

    const toggleBad = await setMcpServerEnabled('/usr/bin/agy', 'org/server', true, { execCommand });
    expect(toggleBad.ok).toBe(false);
    expect(toggleBad.error).toContain('Invalid MCP server name');

    const removeBad = await removeMcpServer('/usr/bin/agy', 'bad\nname', { execCommand });
    expect(removeBad.ok).toBe(false);
    expect(removeBad.error).toContain('Invalid MCP server name');

    expect(calls).toEqual([]);

    expect(() => getAgySettingsPath({ path: '/tmp/remote-control.json' })).toThrow();
    expect(() => getAgySettingsPath({ path: '/tmp/remote_control_state.json' })).toThrow();
    expect(() => getAgySettingsPath({ path: '/tmp/remote-control/creds.json' })).toThrow();
    expect(() => getAgySettingsPath({ path: '/tmp/remote_auth.json' })).toThrow();
  });
});
