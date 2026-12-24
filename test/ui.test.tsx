import { afterEach, describe, expect, test } from 'bun:test';
import {
  callTodoMcp,
  createTestController,
  DEFAULT_TEST_CONFIG_OPTIONS,
  replayWire,
  TestTernHost,
} from './helpers/controller_harness';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  blobId,
  connect,
  encodeJson,
  type Op,
  type TermInput,
  type WireNode,
} from '@stencil-hq/tern';
import type { AcpChildProcess, AcpSpawnFn } from '../src/acp/client';
import type {
  ConfigOption,
  ElicitationCreateResult,
  RequestPermissionResult,
} from '../src/acp/protocol';
import { AppController, isSemverAtLeast } from '../src/app/controller';
import { parseCliArgs } from '../src/app/fallback';
import { DEFAULT_CONFIG, parseConfigToml } from '../src/config/config';
import { formatQuotaResetClock, type ExecCommandFn } from '../src/ecosystem/cli';
import { PreviewStore } from '../src/preview/store';
import type { GitExecFn } from '../src/state/git_status';
import { getTranscriptPath } from '../src/state/session_metrics';
import {
  COMPLETION_LIST_PREFIX,
  EDITOR_NODE_ID,
  GIT_FILTER_NODE_ID,
  inferModelProvider,
} from '../src/state/store';
import { HIDE_CURSOR, SHOW_CURSOR } from '../src/termio/osc';
import { SafeTermOutput } from '../src/termio/output';
import {
  ANTIGRAVITY_LOGO_PATH,
  getAntigravityLogoAsset,
  getMemberBeeAssetPair,
  getSwarmBeeAssets,
  SWARM_BEE_EFFECT_CSS,
  WELCOME_LOGO_HEIGHT,
  WELCOME_LOGO_STYLESHEET,
  WELCOME_LOGO_WIDTH,
} from '../src/ui/assets';
import {
  buildContextMeterModel,
  computeContextThresholds,
  CONTEXT_CANCEL_COMPACTION_ACT,
} from '../src/ui/context_meter';
import { computePickerData } from '../src/ui/PickerView';
import { computeSettingsData } from '../src/ui/SettingsView';
import { SWARM_POSTS_LIST_PREFIX } from '../src/ui/SwarmBoardView';
import { parseReadToolOutput } from '../src/ui/TranscriptView';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oma-ui-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {
      // Ignore transient Windows EBUSY lock on temp dir cleanup after test assertions passed
    }
  }
});

// ---------------------------------------------------------------------------
// In-memory Fake Terminal driving real `@stencil-hq/tern` Session & Surface
// ---------------------------------------------------------------------------

interface CapturedTspMessage {
  verb: string;
  body: Record<string, unknown>;
}

class FakeTermInput implements TermInput {
  isTTY = true;
  isRaw = false;
  readonly #listeners = new Set<(chunk: Uint8Array | string) => void>();

  on(event: 'data', listener: (chunk: Uint8Array | string) => void): void {
    if (event === 'data') this.#listeners.add(listener);
  }

  off(event: 'data', listener: (chunk: Uint8Array | string) => void): void {
    if (event === 'data') this.#listeners.delete(listener);
  }

  setRawMode(mode: boolean): void {
    this.isRaw = mode;
  }

  resume(): void {}
  pause(): void {}

  emit(chunk: Uint8Array | string): void {
    for (const listener of [...this.#listeners]) {
      listener(chunk);
    }
  }

  emitTspReply(body: Record<string, unknown>): void {
    this.emit(`\x1b_tsp;r;${JSON.stringify(body)}\x1b\\`);
  }

  emitTspEvent(body: Record<string, unknown>): void {
    this.emit(`\x1b_tsp;e;${JSON.stringify(body)}\x1b\\`);
  }
}

class FakeTernHost {
  readonly input = new FakeTermInput();
  readonly safeOutput: SafeTermOutput;
  readonly rawWrites: string[] = [];
  readonly tspMessages: CapturedTspMessage[] = [];
  readonly osc7501: string[] = [];
  readonly osc1337: string[] = [];
  readonly oscTitles: string[] = [];
  readonly allOps: Op[] = [];

  #decoder = new TextDecoder();
  #autoAck: boolean;
  readonly #features: readonly string[];
  readonly #kinds?: readonly string[];
  readonly #credits: number;
  readonly #hour12: boolean;
  readonly #dark: boolean;

  constructor(
    options: {
      features?: readonly string[];
      kinds?: readonly string[];
      credits?: number;
      autoAck?: boolean;
      hour12?: boolean;
      dark?: boolean;
    } = {}
  ) {
    this.#features = options.features ?? ['blobs', 'settle', 'dock', 'scroll', 'font', 'aside'];
    this.#kinds = options.kinds;
    this.#credits = options.credits ?? 8;
    this.#autoAck = options.autoAck ?? true;
    this.#hour12 = options.hour12 ?? false;
    this.#dark = options.dark ?? true;
    this.safeOutput = new SafeTermOutput({
      isTTY: true,
      columns: 120,
      write: (data: Uint8Array | string) => {
        const text = typeof data === 'string' ? data : this.#decoder.decode(data);
        this.rawWrites.push(text);
        this.#parseOutput(text);
      },
    });
  }

  setAutoAck(enabled: boolean): void {
    this.#autoAck = enabled;
  }

  ackFrame(sf: string, s: number): void {
    this.input.emitTspEvent({ ev: 'ack', sf, s });
  }

  get rawStream(): string {
    return this.rawWrites.join('');
  }

  #parseOutput(chunk: string): void {
    // Parse OSC 2 window/pane title sequences
    for (const m of chunk.matchAll(/\x1b\]2;([^\x1b\x07]*)(?:\x1b\\|\x07)/g)) {
      if (m[1] !== undefined) this.oscTitles.push(m[1]);
    }
    // Parse OSC 7501 sequences
    for (const m of chunk.matchAll(/\x1b\]7501;([^\x1b\x07]+)(?:\x1b\\|\x07)/g)) {
      if (m[1]) this.osc7501.push(m[1]);
    }
    // Parse OSC 1337 SetUserVar sequences
    for (const m of chunk.matchAll(/\x1b\]1337;SetUserVar=([^\x1b\x07]+)(?:\x1b\\|\x07)/g)) {
      if (m[1]) this.osc1337.push(m[1]);
    }
    // Parse TSP APC frames: ESC _ tsp;<verb>;<body> ESC \
    for (const m of chunk.matchAll(/\x1b_tsp;([^;]+);([^\x1b]*)\x1b\\/g)) {
      const verb = m[1] ?? '';
      const rawBody = m[2] ?? '';
      let body: Record<string, unknown> = {};
      try {
        if (verb !== 'b') {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } else {
          const mimeMatch = /^mime=([^;]+);(.*)$/s.exec(rawBody);
          body = mimeMatch
            ? { blob: rawBody, mime: mimeMatch[1], base64: mimeMatch[2] }
            : { blob: rawBody, base64: rawBody };
        }
      } catch {
        body = { raw: rawBody };
      }
      this.tspMessages.push({ verb, body });

      if (verb === 'q' && body['q'] === 'hello') {
        queueMicrotask(() => {
          this.input.emitTspReply({
            r: 'hello',
            v: 1,
            term: 'tern-fake',
            ver: '0.9.29',
            apc: 65536,
            credits: this.#credits,
            cols: 120,
            cell: { w: 8, h: 16 },
            dark: this.#dark,
            reduceMotion: false,
            hour12: this.#hour12,
            ...(this.#kinds ? { kinds: [...this.#kinds] } : {}),
            features: [...this.#features],
          });
        });
      } else if (verb === 'f') {
        const ops = body['ops'] as Op[] | undefined;
        if (Array.isArray(ops)) {
          this.allOps.push(...ops);
        }
        if (this.#autoAck && typeof body['sf'] === 'string' && typeof body['s'] === 'number') {
          const sf = body['sf'];
          const s = body['s'];
          queueMicrotask(() => {
            this.input.emitTspEvent({ ev: 'ack', sf, s });
          });
        }
      }
    }
  }

  getFocusOps(): Array<string | null> {
    return this.allOps
      .filter((op): op is readonly ['focus', string | null] => op[0] === 'focus')
      .map(op => op[1]);
  }

  findWireNodes(predicate: (node: WireNode) => boolean): WireNode[] {
    const matches: WireNode[] = [];
    const visit = (n: WireNode): void => {
      if (predicate(n)) matches.push(n);
      if (n.c) {
        for (const child of n.c) visit(child);
      }
    };
    for (const op of this.allOps) {
      if (op[0] === 'add') {
        visit(op[4]);
      }
    }
    return matches;
  }
}

// ---------------------------------------------------------------------------
// In-memory Mock ACP Server for deterministic E2E tests
// ---------------------------------------------------------------------------

interface RpcEnvelope {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

class MockAcpHarness {
  readonly received: RpcEnvelope[] = [];
  readonly spawnCount = { value: 0 };

  #stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
  #exitResolve: ((code: number) => void) | null = null;
  #encoder = new TextEncoder();
  #onMessage?: (msg: RpcEnvelope, harness: MockAcpHarness) => void;

  setHandler(fn: (msg: RpcEnvelope, harness: MockAcpHarness) => void): void {
    this.#onMessage = fn;
  }

  send(payload: Record<string, unknown>): void {
    if (!this.#stdoutController) return;
    this.#stdoutController.enqueue(this.#encoder.encode(`${JSON.stringify(payload)}\n`));
  }

  crash(exitCode = 1): void {
    try {
      this.#stdoutController?.close();
    } catch {}
    this.#stdoutController = null;
    this.#exitResolve?.(exitCode);
    this.#exitResolve = null;
  }

  createSpawnFn(): AcpSpawnFn {
    return (): AcpChildProcess => {
      this.spawnCount.value += 1;
      const exited = Promise.withResolvers<number>();
      this.#exitResolve = exited.resolve;

      const stdout = new ReadableStream<Uint8Array>({
        start: controller => {
          this.#stdoutController = controller;
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start: controller => {
          controller.enqueue(this.#encoder.encode('mock stderr diagnostic\n'));
        },
      });

      let buf = '';
      return {
        stdout,
        stderr,
        exited: exited.promise,
        pid: 9999,
        stdin: {
          write: (chunk: string | Uint8Array) => {
            buf += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
            for (;;) {
              const nl = buf.indexOf('\n');
              if (nl < 0) break;
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as RpcEnvelope;
              this.received.push(msg);
              this.#onMessage?.(msg, this);
            }
          },
          flush: () => {},
          end: () => {},
        },
        kill: () => {
          this.crash(0);
        },
      };
    };
  }
}

const DEFAULT_CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Flagship reasoning model' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon', description: 'Orchestrator' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thought Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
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
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  },
];

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('waitFor timed out');
}

async function createConnectedSession(host: FakeTernHost) {
  const session = await connect({
    app: 'oma',
    version: '0.1.0',
    features: ['edit', 'undo', 'send'],
    input: host.input,
    output: host.safeOutput,
    exitHooks: false,
    timeout: 1000,
    env: {},
  });
  expect(session).not.toBeNull();
  return session!;
}

// ---------------------------------------------------------------------------
// E2E Tests
// ---------------------------------------------------------------------------

describe('UI + Controller + Real @stencil-hq/tern Session/Surface E2E', () => {
  test('initialization sendable/typeahead transition, dock.ed focus, OSC 7501/1337, and clean /quit', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const releaseNewSession = Promise.withResolvers<void>();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity', version: '1.5.13' },
            agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
          },
        });
      } else if (msg.method === 'session/new') {
        void releaseNewSession.promise.then(() => {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'sess-init-1',
              configOptions: DEFAULT_CONFIG_OPTIONS,
            },
          });
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();

    // Verify 1:1 omp surface open options (`role: 'omp.session'`, no `font: 'sans'`, `chat: true`)
    const openMsg = host.tspMessages.find(m => m.verb === 'o');
    expect(openMsg).toBeDefined();
    expect(openMsg!.body['id']).toBe('oma');
    expect(openMsg!.body['role']).toBe('omp.session');
    expect(openMsg!.body['chat']).toBe(true);
    expect(openMsg!.body['font']).toBeUndefined();

    // Before session/new finishes: editor must be sendable=false, typeahead=true, no prompt="> ", and focused on EDITOR_NODE_ID
    await waitFor(() => host.findWireNodes(n => n.id === EDITOR_NODE_ID).length > 0);
    const initialEd = host.findWireNodes(n => n.id === EDITOR_NODE_ID)[0]!;
    expect(initialEd.p?.['sendable']).toBe(false);
    expect(initialEd.p?.['typeahead']).toBe(true);
    expect(initialEd.p?.['prompt']).toBeUndefined();
    expect(host.getFocusOps()[0]).toBe(EDITOR_NODE_ID);

    // Verify 1:1 omp Welcome card & Antigravity A-mark logo uploaded via `b` frame
    const mainRoot = host.findWireNodes(n => n.id === 'main')[0];
    expect(mainRoot?.p?.['role']).toBe('omp.transcript');
    const welcomeCard = host.findWireNodes(n => n.id === 'main.welcome' && n.k === 'card')[0];
    expect(welcomeCard?.p?.['role']).toBe('omp.welcome');
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.lockup').length).toBeGreaterThan(0);
    const darkLogo = getAntigravityLogoAsset(true);
    const expectedDarkBlobId = blobId(darkLogo.bytes);
    const blobFrames = host.tspMessages.filter(m => m.verb === 'b');
    expect(blobFrames.length).toBeGreaterThanOrEqual(1);
    expect(blobFrames[0]?.body['mime']).toBe('image/svg+xml');
    const uploadedSvg = Buffer.from(String(blobFrames[0]?.body['base64'] ?? ''), 'base64').toString('utf8');
    expect(uploadedSvg).toContain('<svg');
    expect(uploadedSvg).toContain(ANTIGRAVITY_LOGO_PATH);
    expect(uploadedSvg).not.toContain('currentColor');
    const logoNode = host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.logo')[0];
    expect(logoNode?.k).toBe('image');
    expect(logoNode?.p?.['blob']).toBe(expectedDarkBlobId);
    expect(logoNode?.p?.['builtin']).toBeUndefined();
    expect(logoNode?.p?.['w']).toBe(WELCOME_LOGO_WIDTH);
    expect(logoNode?.p?.['h']).toBe(WELCOME_LOGO_HEIGHT);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.wordmark').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.version').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.tip').length).toBeGreaterThan(0);

    // Verify Welcome (.sf-fresh) hides duplicate cwd segment in omp.composer.extras
    expect(host.findWireNodes(n => n.id === 'dock.composer.bar.extras.cwd').length).toBe(0);

    // Verify 1:1 omp Composer card hierarchy & bar roles
    const composerCard = host.findWireNodes(n => n.id === 'dock.composer')[0];
    expect(composerCard?.p?.['role']).toBe('omp.editor');
    const composerLine = host.findWireNodes(n => n.id === 'dock.composer.line')[0];
    expect(composerLine?.p?.['role']).toBe('omp.composer.line');
    const composerBar = host.findWireNodes(n => n.id === 'dock.composer.bar')[0];
    expect(composerBar?.p?.['role']).toBe('omp.composer.bar');
    const modelBtn = host.findWireNodes(n => n.id === 'dock.composer.bar.model')[0];
    expect(modelBtn?.p?.['role']).toBe('omp.composer.model');
    expect((modelBtn?.p?.['actions'] as Record<string, unknown> | undefined)?.['click']).toBe('status.model');
    const sendKbd = host.findWireNodes(n => n.id === 'dock.composer.bar.send')[0];
    expect(sendKbd?.p?.['role']).toBe('omp.composer.send');
    expect((sendKbd?.p?.['actions'] as Record<string, unknown> | undefined)?.['click']).toBe('submit');

    // Now resolve session/new -> ready state
    releaseNewSession.resolve();
    await controller.readyPromise;

    await waitFor(() =>
      host.allOps.some(
        op => op[0] === 'set' && op[1] === EDITOR_NODE_ID && op[2]['sendable'] === true && op[2]['typeahead'] === false
      )
    );
    const welcomeVersionNode = replayWire(host).get('main.welcome.lockup.mark.omp.welcome.version');
    expect(welcomeVersionNode?.p?.['spans']).toEqual([
      { t: expect.stringMatching(/^v\d+\.\d+\.\d+/), s: 'dim mono' },
      { t: ' · ', s: 'dim' },
      { t: 'Antigravity Cli v1.5.13', s: 'dim mono' },
    ]);
    expect(host.osc7501).toContain('state=idle');
    expect(host.osc1337.some(v => v.startsWith('omp_restore=MQ=='))).toBe(true);
    expect(host.osc1337.some(v => v.startsWith('omp_session_file=') && v.length > 'omp_session_file='.length)).toBe(true);

    // Clean exit via /quit -> must clear reopen anchor, emit OSC 7501 state=clear, send session/close BEFORE session.close()
    await controller.submitInput('/quit');
    const code = await runPromise;

    expect(code).toBe(0);
    expect(host.osc1337).toContain('omp_restore=');
    expect(host.osc1337).toContain('omp_session_file=');
    expect(host.osc7501).toContain('state=clear');
    expect(acp.received.some(m => m.method === 'session/close')).toBe(true);
    expect(host.tspMessages.some(m => m.verb === 'x')).toBe(true);
    expect(host.input.isRaw).toBe(false);
    expect(host.safeOutput.closed).toBe(true);
  });

  test('welcome card displays initialAgentVersion on Frame #1 and refreshes immediately when initialize reports a new version', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const releaseInit = Promise.withResolvers<void>();
    const releaseNewSession = Promise.withResolvers<void>();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        void releaseInit.promise.then(() => {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity', version: '1.5.18' },
              agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } },
            },
          });
        });
      } else if (msg.method === 'session/new') {
        void releaseNewSession.promise.then(() => {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'sess-init-ver-1',
              configOptions: DEFAULT_CONFIG_OPTIONS,
            },
          });
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      initialAgentVersion: '1.5.17',
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();

    // Frame #1 renders BEFORE initialize resolves, showing pre-probed initialAgentVersion immediately
    await waitFor(() => host.findWireNodes(n => n.id === EDITOR_NODE_ID).length > 0);
    expect(
      replayWire(host).get('main.welcome.lockup.mark.omp.welcome.version')?.p?.['spans'],
    ).toEqual([
      { t: expect.stringMatching(/^v\d+\.\d+\.\d+/), s: 'dim mono' },
      { t: ' · ', s: 'dim' },
      { t: 'Antigravity Cli v1.5.17', s: 'dim mono' },
    ]);

    // Resolving initialize with a newer version updates welcome card immediately while session/new is still pending
    releaseInit.resolve();
    await waitFor(() => {
      const spans = replayWire(host).get('main.welcome.lockup.mark.omp.welcome.version')?.p?.['spans'] as
        | Array<{ t?: string }>
        | undefined;
      return Boolean(spans?.some(s => s.t === 'Antigravity Cli v1.5.18'));
    });

    releaseNewSession.resolve();
    await controller.readyPromise;

    await controller.submitInput('/quit');
    expect(await runPromise).toBe(0);
  });

  test('dual-track Key + EditEvent (strict len guard) + UndoEvent + caret completion popup', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-ed', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Key-track typing "/re" triggers 1:1 omp caret-anchored completion popup
    host.input.emit('/re');
    await waitFor(() => controller.store.draft.text === '/re');

    const overlays = host.findWireNodes(n => n.id === 'layer.complete' && n.k === 'overlay');
    expect(overlays.length).toBeGreaterThan(0);
    expect(overlays[0]!.p?.['anchor']).toEqual({ caret: EDITOR_NODE_ID });
    expect(overlays[0]!.p?.['role']).toBe('omp.autocomplete');
    expect(overlays[0]!.p?.['size']).toBeUndefined();

    const selectWrap = host.findWireNodes(n => n.id === 'layer.complete.select' && n.k === 'col');
    expect(selectWrap.length).toBeGreaterThan(0);
    expect(selectWrap[0]!.p?.['role']).toBe('omp.select');

    const lists = host.findWireNodes(n => n.id === 'layer.complete.select.list' && n.k === 'list');
    expect(lists.length).toBeGreaterThan(0);
    const selectedProp = lists[lists.length - 1]!.p?.['selected'];
    expect(typeof selectedProp).toBe('string');
    expect(String(selectedProp).startsWith(COMPLETION_LIST_PREFIX)).toBe(true);
    // Incremental typing '/re' updates item label with `s: 'mark'` highlight spans via `set` op
    const markUpdateOp = host.allOps.find(
      op =>
        op[0] === 'set' &&
        op[1] === `${COMPLETION_LIST_PREFIX}cmd_resume` &&
        JSON.stringify(op[2]['label'] ?? '').includes('"s":"mark"')
    );
    expect(markUpdateOp).toBeDefined();

    // 2. EditEvent with mismatched len MUST be ignored
    host.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: EDITOR_NODE_ID,
      from: 0,
      to: 3,
      text: 'BROKEN',
      cursor: 6,
      len: 999,
    });
    await Bun.sleep(30);
    expect(controller.store.draft.text).toBe('/re');

    // 3. EditEvent with exact matching len replaces text cleanly
    host.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: EDITOR_NODE_ID,
      from: 0,
      to: 3,
      text: '你好世界',
      cursor: 4,
      len: 3,
    });
    await waitFor(() => controller.store.draft.text === '你好世界');

    // 4. UndoEvent restores previous text
    host.input.emitTspEvent({ ev: 'undo', sf: 'oma', id: EDITOR_NODE_ID });
    await waitFor(() => controller.store.draft.text === '/re');

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('streaming transcript (1:1 omp.user, omp.assistant, omp.thinking, omp.tool.* & omp.run, omp.tool.task, omp.tool.todo, omp.working Spindle, usage meter, settle, GoneEvent) & dynamic effort hiding', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.13' } },
        });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-stream', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        const sid = 'sess-stream';
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking deeply...' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-bash',
              kind: 'execute',
              name: 'run_command',
              title: 'bun test',
              args: { CommandLine: 'bun test' },
              status: 'completed',
              rawOutput: { output: 'all green', exit_code: 0 },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-edit',
              kind: 'edit',
              name: 'edit_file',
              title: 'File /D:/Projects/oh-my-agy/a.ts',
              locations: [{ path: '/D:/Projects/oh-my-agy/a.ts' }],
              status: 'completed',
              content: [{ type: 'diff', path: '/D:/Projects/oh-my-agy/a.ts', oldText: 'const a = 1;', newText: 'const a = 2;' }],
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-swarm',
              name: 'swarm',
              title: 'swarm add',
              status: 'in_progress',
              args: { action: 'add', name: 'worker', brief: 'Build UI' },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'plan',
              entries: [{ content: 'Implement UI', status: 'in_progress', priority: 'high' }],
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'usage_update', used: 14000, size: 1000000 },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'compaction_update', status: 'done', text: 'Compacted context' },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'compaction_summary_chunk', text: 'Compacted earlier turns.' },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'notice', level: 'warning', message: 'Quota notice' },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done implementing!' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Submit via SendEvent
    host.input.emitTspEvent({ ev: 'send', sf: 'oma', id: EDITOR_NODE_ID, text: 'Hello agent' });

    await waitFor(() =>
      host.allOps.some(op => op[0] === 'settle' && typeof op[1] === 'string' && op[1].startsWith('main.t0-'))
    );

    expect(host.osc7501.some(s => s.startsWith('state=working'))).toBe(true);
    expect(host.osc7501.some(s => s === 'state=done' || s.startsWith('state=done:'))).toBe(true);

    // Verify 1:1 omp.working Spindle animation trigger rendered during streaming
    const workingRow = host.findWireNodes(n => n.k === 'row' && n.p?.['role'] === 'omp.working')[0];
    expect(workingRow).toBeDefined();
    const starburstSpin = (workingRow?.c ?? []).find(c => c.k === 'spinner');
    expect(starburstSpin?.p?.['style']).toBe('starburst');
    expect(starburstSpin?.p?.['tone']).toBe('accent');

    // Verify 1:1 omp.user card & omp.assistant container (NOT <message> or <trace>)
    const userCards = host.findWireNodes(n => n.k === 'card' && n.p?.['role'] === 'omp.user');
    expect(userCards.length).toBeGreaterThanOrEqual(1);
    expect(userCards[0]!.p?.['tone']).toBe('user');
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.user.tools').length).toBeGreaterThan(0);

    const assistantCols = host.findWireNodes(n => n.k === 'col' && n.p?.['role'] === 'omp.assistant');
    expect(assistantCols.length).toBeGreaterThanOrEqual(1);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.turn.usage').length).toBeGreaterThan(0);

    // Verify 1:1 omp.thinking section WITH `took` duration prop
    const thinkingSections = host.findWireNodes(
      n => n.k === 'section' && (n.p?.['role'] === 'omp.thinking' || n.p?.['role'] === 'omp.thinking.live')
    );
    expect(thinkingSections.length).toBeGreaterThan(0);
    expect(typeof thinkingSections[0]!.p?.['took']).toBe('number');
    expect(host.findWireNodes(n => n.k === 'trace').length).toBe(0);

    // Verify bash tool has omp.tool.bash, frame='inline', normalized verb title ('Bash' vs target 'bun test'), exit=0, and omp.run internals
    const bashTool = host.findWireNodes(n => n.k === 'tool' && n.p?.['name'] === 'bash')[0];
    expect(bashTool?.p?.['role']).toBe('omp.tool.bash');
    expect(bashTool?.p?.['frame']).toBe('inline');
    expect(bashTool?.p?.['title']).toBe('Bash');
    expect(bashTool?.p?.['target']).toBe('bun test');
    expect(bashTool?.p?.['targetKind']).toBe('command');
    expect(bashTool?.p?.['exit']).toBeUndefined();
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.run').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.tool.bash.command').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.tool.bash.output').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.run.foot').length).toBeGreaterThan(0);

    // Verify edit tool has omp.tool.edit, frame='card', normalized verb title ('Edit'), and omp.tool.edit.file diff
    const editTool = host.findWireNodes(n => n.k === 'tool' && n.p?.['name'] === 'edit')[0];
    expect(editTool?.p?.['role']).toBe('omp.tool.edit');
    expect(editTool?.p?.['frame']).toBe('card');
    expect(editTool?.p?.['title']).toBe('Edit');

    // Duplicate cwd segment is intentionally omitted from omp.composer.extras (1:1 omp bar)
    expect(host.findWireNodes(n => n.id === 'dock.composer.bar.extras.cwd').length).toBe(0);
    const diffNodes = host.findWireNodes(n => n.k === 'diff');
    expect(diffNodes.length).toBeGreaterThan(0);
    expect(diffNodes[0]!.p?.['mode']).toBe('auto');
    expect(diffNodes[0]!.p?.['role']).toBe('omp.tool.edit.file');

    // Verify swarm/subagent inside omp.tool.task + <agent>
    const taskTool = host.findWireNodes(n => n.k === 'tool' && n.p?.['role'] === 'omp.tool.task')[0];
    expect(taskTool?.p?.['frame']).toBe('card');
    const agentNodes = host.findWireNodes(n => n.k === 'agent');
    expect(agentNodes.length).toBeGreaterThan(0);

    // Verify ACP plan renders in dock HUD (omp.hud.todo) without duplicating a floating main.plan card
    expect(host.findWireNodes(n => n.id === 'main.plan')).toHaveLength(0);
    const hudTodoNodes = host.findWireNodes(n => n.k === 'checklist' && n.p?.['role'] === 'omp.hud.todo');
    expect(hudTodoNodes.length).toBeGreaterThan(0);

    // Verify compaction & notice roles
    expect(host.findWireNodes(n => n.k === 'section' && n.p?.['role'] === 'omp.compaction').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.k === 'row' && n.p?.['role'] === 'omp.notice.warning').length).toBeGreaterThan(0);

    // Verify persistent context meter in Composer bar & 1:1 omp tooltip / compaction count suffix (unclamped 1M)
    const contextMeter = host.findWireNodes(n => n.id === 'dock.composer.context' && n.k === 'meter')[0];
    expect(contextMeter?.p?.['role']).toBe('omp.composer.context');
    const contextSetOps = host.allOps.filter(
      (op): op is Extract<Op, readonly ['set', ...unknown[]]> =>
        op[0] === 'set' &&
        op[1] === 'dock.composer.context' &&
        op[2]['title'] === 'Context 1% used\n14k of 1M tokens\nCompacted once'
    );
    expect(contextSetOps.length).toBeGreaterThan(0);
    expect(contextSetOps[0]![2]['total']).toEqual([{ t: '1M' }, { t: ' ×1', s: 'dim' }]);
    expect(contextSetOps[0]![2]['label']).toBe('1%');

    // Verify flat omp-aligned main children (`main.t0-user`, `main.t0-assistant-*`, `main.t0-<tool>`) with NO wrapper turn-0 col
    expect(host.findWireNodes(n => n.id === 'main.turn-0').length).toBe(0);
    expect(userCards[0]!.id).toBe('main.t0-user');

    // Verify GoneEvent evicts flat top-level node cleanly without breaking subsequent frames
    host.input.emitTspEvent({ ev: 'gone', sf: 'oma', ids: ['main.t0-user'] });
    await waitFor(() => controller.scheduler.isEvicted('main.t0-user'));
    expect(controller.store.transcript.evictedTurnIds.has('main.t0-user')).toBe(true);

    // Dynamic configOptions removing thought_level hides embedded dock.composer.bar.model.effort glyph
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: DEFAULT_CONFIG_OPTIONS.filter(o => o.id !== 'thought_level'),
        },
      },
    });
    await waitFor(() => !controller.store.getState().controls.supportsThoughtLevel);
    await waitFor(() =>
      host.allOps.some(op => op[0] === 'del' && op[1] === 'dock.composer.bar.model.effort')
    );

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('inline <tool status="ask"> approval: y/a/n guarded by empty draft, Esc cancels permission before session/cancel', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let promptCount = 0;
    const permResponses: RpcEnvelope[] = [];
    let promptIdToFinish: string | number | undefined;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-perm', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptCount += 1;
        promptIdToFinish = msg.id;
        h.send({
          jsonrpc: '2.0',
          id: `perm-${promptCount}`,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-perm',
            toolCall: { toolCallId: `tc-ask-${promptCount}`, name: 'run_command', kind: 'execute', title: 'rm -rf temp' },
            options: [
              { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'opt-always', name: 'Always allow', kind: 'allow_always' },
              { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
      } else if (msg.id === 'perm-1' && msg.result) {
        permResponses.push(msg);
        h.send({ jsonrpc: '2.0', id: promptIdToFinish, result: { stopReason: 'end_turn' } });
      } else if (msg.id === 'perm-2' && msg.result) {
        permResponses.push(msg);
      } else if (msg.method === 'session/cancel') {
        h.send({ jsonrpc: '2.0', id: promptIdToFinish, result: { stopReason: 'cancelled' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Turn 1: trigger permission card
    void controller.submitInput('run dangerous command');
    await waitFor(() => controller.store.approvals.hasPending());
    expect(host.osc7501.some(s => s.startsWith('state=blocked:kind=permission'))).toBe(true);

    const askTool = host.findWireNodes(n => n.k === 'tool' && n.p?.['status'] === 'ask')[0];
    expect(askTool).toBeDefined();
    expect(askTool?.p?.['confirm']).toBe('card');

    // Type text into editor so draft is non-empty, then press 'y' -> MUST NOT approve tool!
    host.input.emit('hi');
    await waitFor(() => controller.store.draft.text === 'hi');
    host.input.emit('y');
    await waitFor(() => controller.store.draft.text === 'hiy');
    expect(controller.store.approvals.hasPending()).toBe(true);
    expect(permResponses.length).toBe(0);

    // Clear draft, then press 'y' -> MUST approve pending tool!
    controller.store.draft.clear(false);
    host.input.emit('y');
    await waitFor(() => permResponses.length === 1);
    expect(permResponses[0]!.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-allow' },
    });
    await waitFor(() => !controller.store.getState().isStreaming);

    // Turn 2: trigger permission card, press Esc -> MUST reply cancelled BEFORE session/cancel
    void controller.submitInput('second command');
    await waitFor(() => controller.store.approvals.hasPending());

    const idxBefore = acp.received.length;
    host.input.emit('\x1b');
    await waitFor(() => !controller.store.getState().isStreaming);

    const afterEsc = acp.received.slice(idxBefore);
    const permReplyIdx = afterEsc.findIndex(m => m.id === 'perm-2');
    const cancelIdx = afterEsc.findIndex(m => m.method === 'session/cancel');
    expect(permReplyIdx).toBeGreaterThanOrEqual(0);
    expect(cancelIdx).toBeGreaterThan(permReplyIdx);
    expect(afterEsc[permReplyIdx]!.result).toEqual({ outcome: { outcome: 'cancelled' } });

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('/resume modal <picker> mounts directly under layer with children preview, focuses null -> restores dock.ed, and suspends replay during session/load', async () => {
    const tmp = makeTempDir();
    const sessionsDir = join(tmp, 'sessions');
    const previewStore = new PreviewStore({ sessionsDir });
    await previewStore.save({
      sessionId: 'sess-history-42',
      cwd: tmp,
      title: 'Design Discussion',
      model: 'gemini-4-neon',
      thoughtLevel: 'high',
      turnCount: 2,
      updatedAt: new Date().toISOString(),
      preview: [
        { role: 'user', text: 'How should we build oma?' },
        { role: 'assistant', text: 'Use TSP surfaces with agy acp.' },
      ],
    });

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-initial', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/list') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              {
                sessionId: 'sess-history-42',
                cwd: tmp,
                title: 'Design Discussion',
                updatedAt: new Date().toISOString(),
              },
            ],
          },
        });
      } else if (msg.method === 'session/load') {
        // Replay history before responding
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-history-42',
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Replayed user msg' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-history-42',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replayed assistant reply' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-history-42', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        if ((msg.params as { sessionId?: string })?.sessionId === 'sess-history-42') {
          h.crash(0);
        }
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore,
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Open /resume picker
    await controller.submitInput('/resume');
    await waitFor(() => !controller.store.getState().picker?.loading);

    // Focus MUST switch to null AFTER modal picker is rendered (consistent with openHelp)
    const layerAddIdx = host.allOps.findIndex(op => op[0] === 'add' && op[1] === 'layer');
    const nullFocusIdx = host.allOps.findIndex(op => op[0] === 'focus' && op[1] === null);
    expect(layerAddIdx).toBeGreaterThanOrEqual(0);
    expect(nullFocusIdx).toBeGreaterThan(layerAddIdx);
    expect(host.getFocusOps()).toContain(null);
    expect(controller.currentSurfaceFocus).toBeNull();

    // Picker MUST mount directly under `layer` as `layer.modal` (NOT inside any <overlay>)
    // and render right-side preview directly as `layer.modal` children (`layer.modal.preview`)
    const layerAddOp = host.allOps.find(
      (op): op is readonly ['add', string, string, string | null, WireNode] =>
        op[0] === 'add' && op[1] === 'layer'
    );
    expect(layerAddOp).toBeDefined();
    expect(layerAddOp![4].k).toBe('col');
    const directPicker = (layerAddOp![4].c ?? []).find(child => child.id === 'layer.modal');
    expect(directPicker).toBeDefined();
    expect(directPicker!.k).toBe('picker');
    expect(directPicker!.p?.['size']).toBe('lg');
    expect(directPicker!.p?.['layout']).toBe('cards');
    expect(directPicker!.p?.['preview']).toBe('side');
    expect(directPicker!.p?.['columns']).toEqual([
      { id: 'when', format: 'time' },
      { id: 'size', format: 'dim' },
    ]);

    // Wait for remote `session/list` to finish, then inspect the current settled preview subtree
    // (rather than the earliest progressive first-paint `add` op, which may show the newly created
    // `sess-initial` cached entry before `session/list` resolves on fast tmpfs runners).
    const currentPreviewNodes = new Map<string, { k: string; p: Record<string, unknown> }>();
    const addPreviewSubtree = (n: WireNode): void => {
      currentPreviewNodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
      if (n.c) for (const c of n.c) addPreviewSubtree(c);
    };
    const delPreviewSubtree = (id: string): void => {
      currentPreviewNodes.delete(id);
      const prefix = `${id}.`;
      for (const k of [...currentPreviewNodes.keys()]) {
        if (k.startsWith(prefix)) currentPreviewNodes.delete(k);
      }
    };
    for (const op of host.allOps) {
      if (op[0] === 'add') addPreviewSubtree(op[4]);
      else if (op[0] === 'del') delPreviewSubtree(op[1]);
      else if (op[0] === 'text') {
        const e = currentPreviewNodes.get(op[1]);
        if (e) {
          const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
          e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
        }
      } else if (op[0] === 'set') {
        const e = currentPreviewNodes.get(op[1]);
        if (e) {
          for (const [k, v] of Object.entries(op[2])) {
            if (v === null) delete e.p[k];
            else e.p[k] = v;
          }
        }
      }
    }
    const previewAddOp = host.allOps.find(
      (op): op is readonly ['add', string, string, string | null, WireNode] =>
        op[0] === 'add' && op[1] === 'layer.modal.preview'
    );
    expect(previewAddOp).toBeDefined();
    expect(previewAddOp![2]).toBe('layer.modal');
    const serializedPreview = JSON.stringify(
      [...currentPreviewNodes.entries()].filter(
        ([id]) => id === 'layer.modal.preview' || id.startsWith('layer.modal.preview.')
      )
    );
    expect(serializedPreview).toContain('omp.picker.title');
    expect(serializedPreview).toContain('Conversation');
    expect(serializedPreview).toContain('Design Discussion');
    expect(serializedPreview).toContain('Use TSP surfaces with agy acp.');
    // Ensure NO overlay wraps the picker
    const wrappingOverlays = host.findWireNodes(
      n => n.k === 'overlay' && JSON.stringify(n.c ?? []).includes('"k":"picker"')
    );
    expect(wrappingOverlays.length).toBe(0);

    // Press Enter to resume selected session -> closes picker, restores EDITOR_NODE_ID focus, loads & replays
    host.input.emit('\r');
    await waitFor(
      () =>
        controller.store.getState().sessionId === 'sess-history-42' &&
        !controller.scheduler.suspended &&
        host.allOps.some(op => op[0] === 'scroll' && op[1] === 'main' && op[2] === 'end')
    );

    expect(controller.store.getState().picker).toBeNull();
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);
    expect(host.getFocusOps()[host.getFocusOps().length - 1]).toBe(EDITOR_NODE_ID);
    expect(controller.store.transcript.turns.length).toBe(1);
    expect(controller.store.transcript.turns[0]!.assistantText).toBe('Replayed assistant reply');
    expect(host.allOps.some(op => op[0] === 'scroll' && op[1] === 'main' && op[2] === 'end')).toBe(true);

    // Verify 1:1 omp /help overlay (`role: 'omp.overlay.hotkeys'`, table with keycap spans, close button)
    await controller.submitInput('/help');
    await waitFor(() => controller.store.getState().helpOpen);
    expect(controller.currentSurfaceFocus).toBeNull();
    const helpOverlay = host.findWireNodes(n => n.id === 'layer.help' && n.k === 'overlay')[0];
    expect(helpOverlay?.p?.['role']).toBe('omp.overlay.hotkeys');
    expect(helpOverlay?.p?.['size']).toBe('lg');
    expect(host.findWireNodes(n => n.p?.['role'] === 'omp.hotkeys.group').length).toBeGreaterThanOrEqual(2);
    const hotkeyTables = host.findWireNodes(n => n.k === 'table' && n.p?.['role'] === 'omp.hotkeys.table');
    expect(hotkeyTables.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(hotkeyTables[0])).toContain('"s":"key"');
    for (const tbl of hotkeyTables) {
      const cols = tbl.p?.['cols'] as Array<Record<string, unknown>> | undefined;
      expect(cols?.[1]?.['truncate']).toBe('end');
    }
    expect(JSON.stringify(hotkeyTables[1])).not.toContain('[oma]');
    const helpCloseBtn = host.findWireNodes(n => n.p?.['role'] === 'omp.btn' && n.k === 'button')[0];
    expect(helpCloseBtn).toBeDefined();
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: helpCloseBtn!.id, act: 'close' });
    await waitFor(() => !controller.store.getState().helpOpen);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // Verify clicking fused Composer model pill opens Figure 1 compact model sheet (no title, composer-anchored, inline level slider)
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.model', act: 'status.model' });
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const modelPicker = host.findWireNodes(n => n.id === 'layer.modal' && n.p?.['icon'] === 'cpu')[0];
    expect(modelPicker?.p?.['title']).toBeUndefined();
    expect(modelPicker?.p?.['anchor']).toBe('composer');
    expect(modelPicker?.p?.['search']).toBe('list');
    expect(modelPicker?.p?.['density']).toBe('snug');
    expect(modelPicker?.p?.['scopeStyle']).toBe('rail');
    expect(modelPicker?.p?.['preview']).toBe('none');
    expect(modelPicker?.p?.['actions']).toEqual([]);
    expect(modelPicker?.p?.['level']).toBeDefined();
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // Verify `/thought` opens thinking level picker with depth bar column
    await controller.submitInput('/thought');
    await waitFor(() => controller.store.getState().picker?.kind === 'thought');
    const thoughtPicker = host.findWireNodes(n => n.id === 'layer.modal' && n.p?.['icon'] === 'brain')[0];
    expect(thoughtPicker?.p?.['title']).toBe('Thinking level');
    expect(thoughtPicker?.p?.['columns']).toEqual([{ id: 'depth', format: 'bar' }]);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('<questions> elicitation/create with <input key="<id>.other" />, remote SSH Ctrl+V toast, auth suspend/resume, and crash Retry', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let needAuth = true;
    let loginInvoked = 0;
    const elicitationReplies: RpcEnvelope[] = [];
    let promptId: string | number | undefined;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            authMethods: [{ id: 'oauth', name: 'Google OAuth' }],
          },
        });
      } else if (msg.method === 'session/new') {
        if (needAuth) {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Login required: unauthenticated' },
          });
        } else {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'sess-auth-ok', configOptions: DEFAULT_CONFIG_OPTIONS },
          });
        }
      } else if (msg.method === 'session/load') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-auth-ok', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptId = msg.id;
        h.send({
          jsonrpc: '2.0',
          id: 'elic-1',
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Need input',
            requestedSchema: {
              type: 'object',
              required: ['reason'],
              properties: {
                reason: { type: 'string', title: 'Why?' },
              },
            },
          },
        });
      } else if (msg.id === 'elic-1' && msg.result) {
        elicitationReplies.push(msg);
        h.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      clipboard: {
        readImage: async () => null,
        readText: async () => null,
        writeText: async () => false,
        isRemoteSshWithoutDisplay: () => true,
      },
      runLogin: async () => {
        loginInvoked += 1;
        needAuth = false;
        return 0;
      },
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Auth required state -> OSC 7501 blocked:kind=auth
    expect(controller.store.getState().authRequired).not.toBeNull();
    expect(host.osc7501).toContain('state=blocked:kind=auth');

    // Click Login button -> surface.suspend(), runLogin(), surface.resume(), auto reconnect
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.auth-required.body.actions.login',
      act: 'click',
    });
    await waitFor(() => controller.store.getState().isReady);
    expect(loginInvoked).toBe(1);
    expect(host.allOps.some(op => op[0] === 'suspend')).toBe(true);
    expect(host.allOps.some(op => op[0] === 'resume')).toBe(true);

    // 2. Remote SSH Ctrl+V shows graceful degradation warning toast
    host.input.emit('\x16'); // Ctrl+V
    await waitFor(() =>
      Boolean(controller.store.getState().activeToast?.text.includes('Remote SSH'))
    );

    // 3. Elicitation <questions> with <input key="reason.other" />
    void controller.submitInput('ask me something');
    await waitFor(() => controller.store.getState().activeQuestion !== null);
    expect(host.osc7501.some(s => s.startsWith('state=blocked:kind=question'))).toBe(true);

    const qNodes = host.findWireNodes(n => n.id === 'main.questions' && n.k === 'questions');
    expect(qNodes.length).toBeGreaterThan(0);
    const otherInput = host.findWireNodes(n => n.id === 'main.questions.reason.other' && n.k === 'input');
    expect(otherInput.length).toBeGreaterThan(0);
    expect(controller.currentSurfaceFocus).toBe('main.questions.reason.other');

    // Type answer into other input and submit with Enter
    host.input.emit('testing\r');
    await waitFor(() => elicitationReplies.length === 1);
    expect(elicitationReplies[0]!.result).toEqual({
      action: 'accept',
      content: { reason: 'testing' },
    });
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // 4. Unexpected agy acp crash -> OSC 7501 state=error + crash banner + Retry reloads session
    const spawnsBefore = acp.spawnCount.value;
    acp.crash(1);
    await waitFor(() => controller.store.getState().crashError !== null);
    expect(host.osc7501.some(s => s.startsWith('state=error'))).toBe(true);

    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'main.crash-banner.end',
      act: 'click',
    });
    await waitFor(() => controller.store.getState().isReady && acp.spawnCount.value > spawnsBefore);
    expect(acp.received.some(m => m.method === 'session/load')).toBe(true);

    // Verify encodeJson sanity import used without warning
    expect(encodeJson({ verb: 'x', body: { id: 'oma', keep: true } }).byteLength).toBeGreaterThan(0);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('regression: keyboard Enter prompt does not deadlock input loop (keyboard y approval & Esc cancel), stderr dedup, /resume loading Esc, surrogate-pair editing, and thought/mode hits safety', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let promptSeq = 0;
    let currentPromptId: string | number | undefined;
    const permReplies: RpcEnvelope[] = [];
    const releaseSessionList = Promise.withResolvers<void>();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-reg', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/list') {
        void releaseSessionList.promise.then(() => {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessions: [
                {
                  sessionId: 'sess-late',
                  cwd: tmp,
                  title: 'Late Result',
                  updatedAt: new Date().toISOString(),
                },
              ],
            },
          });
        });
      } else if (msg.method === 'session/prompt') {
        promptSeq += 1;
        currentPromptId = msg.id;
        if (promptSeq <= 2) {
          h.send({
            jsonrpc: '2.0',
            id: `reg-perm-${promptSeq}`,
            method: 'session/request_permission',
            params: {
              sessionId: 'sess-reg',
              toolCall: { toolCallId: `reg-tc-${promptSeq}`, name: 'run_command', kind: 'execute', title: 'echo hi' },
              options: [
                { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
              ],
            },
          });
        } else {
          h.send({
            jsonrpc: '2.0',
            id: 'reg-elic',
            method: 'elicitation/create',
            params: {
              mode: 'form',
              requestedSchema: {
                type: 'object',
                properties: { note: { type: 'string', title: 'Note' } },
              },
            },
          });
        }
      } else if (msg.id === 'reg-perm-1' && msg.result) {
        permReplies.push(msg);
        h.send({ jsonrpc: '2.0', id: currentPromptId, result: { stopReason: 'end_turn' } });
      } else if (msg.id === 'reg-perm-2' && msg.result) {
        permReplies.push(msg);
      } else if (msg.id === 'reg-elic' && msg.result) {
        permReplies.push(msg);
        h.send({ jsonrpc: '2.0', id: currentPromptId, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/cancel') {
        h.send({ jsonrpc: '2.0', id: currentPromptId, result: { stopReason: 'cancelled' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. P0 regression: submit prompt via keyboard Enter (`\r`), then approve with keyboard `y`
    host.input.emit('run via keyboard\r');
    await waitFor(() => controller.store.approvals.hasPending());
    host.input.emit('y');
    await waitFor(() => permReplies.length === 1 && !controller.store.getState().isStreaming);
    expect(permReplies[0]!.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });

    // 2. P0 regression: submit second prompt via keyboard Enter (`\r`), then cancel with keyboard Esc (`\x1b`)
    host.input.emit('second keyboard prompt\r');
    await waitFor(() => controller.store.approvals.hasPending());
    host.input.emit('\x1b');
    await waitFor(() => permReplies.length === 2 && !controller.store.getState().isStreaming);
    expect(permReplies[1]!.result).toEqual({ outcome: { outcome: 'cancelled' } });

    // 3. stderr deduplication: single mock stderr line must appear exactly once in TrafficBuffer
    const stderrEntries = controller.store.traffic.list({ direction: 'stderr' });
    expect(stderrEntries.length).toBe(1);
    expect(stderrEntries[0]!.summary).toContain('mock stderr diagnostic');

    // 4. `/resume` loading must NOT block Esc, and late session/list response must be ignored
    host.input.emit('/resume\r');
    await waitFor(() => controller.store.getState().picker?.kind === 'resume');
    expect(controller.store.getState().picker?.loading).toBe(true);
    expect(controller.currentSurfaceFocus).toBeNull();

    // Immediately press Esc while session/list is still pending
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // Late session/list resolution must not reopen or mutate closed picker
    releaseSessionList.resolve();
    await Bun.sleep(30);
    expect(controller.store.getState().picker).toBeNull();

    // 5. Surrogate-pair safe cursor/backspace/delete in modal picker search box
    //    (in `/model`, Alt+Left moves search cursor while unmodified Left/Right steps the inline level slider)
    host.input.emit('/model\r');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    host.input.emit('a🚀b');
    await waitFor(() => controller.store.getState().picker?.query === 'a🚀b');
    // Move left once past 'b' via Alt+Left (`\x1b[1;3D`), then Backspace must delete entire '🚀' (2 UTF-16 units) -> 'ab'
    host.input.emit('\x1b[1;3D\x7f');
    await waitFor(() => controller.store.getState().picker?.query === 'ab');
    expect(controller.store.getState().picker?.cursor).toBe(1);
    // Insert '🚀' at index 1 ('a🚀b'), move left once over '🚀' via Alt+Left -> cursor=1, Delete must remove full '🚀' -> 'ab'
    host.input.emit('🚀');
    await waitFor(() => controller.store.getState().picker?.query === 'a🚀b');
    host.input.emit('\x1b[1;3D\x1b[3~');
    await waitFor(() => controller.store.getState().picker?.query === 'ab');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // 6. Surrogate-pair safe backspace in <questions> Other input
    host.input.emit('ask emoji\r');
    await waitFor(() => controller.store.getState().activeQuestion !== null);
    host.input.emit('ok🚀\x7f\r');
    await waitFor(() => permReplies.length === 3 && !controller.store.getState().isStreaming);
    expect(permReplies[2]!.result).toEqual({
      action: 'accept',
      content: { note: 'ok' },
    });

    // 7. `/thought` & `/mode` picker hits safety when matching value vs name
    controller.store.updateConfigOptions([
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'accept-edits',
        options: [
          { value: 'accept-edits-verbose-id', name: 'Fast' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought',
        category: 'thought_level',
        type: 'select',
        currentValue: 'xhigh',
        options: [
          { value: 'super-deep-xhigh', name: 'Max' },
        ],
      },
    ]);
    const modeComputedByVal = computePickerData(
      controller.store.getState(),
      { kind: 'mode', query: 'verbose', cursor: 7, scope: 'default', selectedId: null, loading: false, sessions: [] },
      []
    );
    expect(modeComputedByVal.items.length).toBe(1);
    expect(modeComputedByVal.items[0]!.hits).toBeUndefined();
    expect(modeComputedByVal.hits).toBeUndefined();

    const thoughtComputedByVal = computePickerData(
      controller.store.getState(),
      { kind: 'thought', query: 'super-deep', cursor: 10, scope: 'default', selectedId: null, loading: false, sessions: [] },
      []
    );
    expect(thoughtComputedByVal.items.length).toBe(1);
    expect(thoughtComputedByVal.items[0]!.hits).toBeUndefined();
    expect(thoughtComputedByVal.hits).toBeUndefined();

    const thoughtComputedByName = computePickerData(
      controller.store.getState(),
      { kind: 'thought', query: 'Ma', cursor: 2, scope: 'default', selectedId: null, loading: false, sessions: [] },
      []
    );
    expect(thoughtComputedByName.items[0]!.hits).toEqual([[0, 2]]);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Swarm Board E2E: Alt+S toggle, native agy-style Roster + Retired + Split Posts/Detail, colored pixel bees, oma-swarm-fx, /swarm passthrough, live watch, and /help entries', async () => {
    const tmp = makeTempDir();
    const brainRoot = join(tmp, 'brain');
    const swarmSessionId = 'sess-swarm-e2e';
    const swarmDir = join(brainRoot, swarmSessionId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });

    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({
        version: 1,
        backend: 'local',
        swarm_id: swarmSessionId,
        created_at: '2026-11-21T00:00:00Z',
      }),
      'utf8'
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Swarm Board UI Sprint',
        members: {
          coordinator: {
            conversation_id: 'conv-coord',
            role: 'coordinator',
            phase: 'RUNNING',
            desired_state: 'RUNNING',
            wake_mode: 'mentions',
            applied_model: 'claude-opus-4-6',
            killed: false,
          },
          'swarm-ui': {
            conversation_id: 'conv-ui',
            role: 'worker',
            phase: 'RUNNING',
            desired_state: 'RUNNING',
            applied_model: 'gemini-3-pro',
            workspace_mode: 'inherit',
            killed: false,
          },
          'swarm-idle': {
            conversation_id: 'conv-idle',
            role: 'worker',
            phase: 'STOPPED',
            desired_state: 'STOPPED',
            applied_model: 'gemini-3-flash',
            killed: false,
          },
          'old-worker': {
            conversation_id: 'conv-old',
            role: 'worker',
            phase: 'KILLED',
            desired_state: 'KILLED',
            applied_model: 'gemini-2.5-pro',
            killed: true,
          },
        },
      }),
      'utf8'
    );
    const boardFile = join(swarmDir, 'board.jsonl');
    const initialLines = [
      JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        text: '@swarm-ui Build the native Swarm Board panel.',
        time: '2026-11-21 00:47:39',
        kind: 'brief',
      }),
      JSON.stringify({
        seq: 2,
        agent: 'swarm-ui',
        text: '@coordinator [done] Implemented **Swarm Board** preview!\n\n```ts\nconst ok = true;\n```',
        time: '2026-11-21 00:55:10',
      }),
      JSON.stringify({
        seq: 3,
        agent: 'old-worker',
        text: '@coordinator [stall] Waiting for earlier phase.',
        time: '2026-11-21 00:56:00',
      }),
    ];
    writeFileSync(boardFile, `${initialLines.join('\n')}\n`, 'utf8');

    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();
    const receivedPrompts: string[] = [];

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: swarmSessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        const blocks = (msg.params?.['prompt'] as Array<{ type?: string; text?: string }> | undefined) ?? [];
        const textBlock = blocks.find(b => b.type === 'text');
        if (textBlock?.text) receivedPrompts.push(textBlock.text);
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: swarmSessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Swarm task accepted.' } },
          },
        });
        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainRoot,
      swarmPollIntervalMs: 30,
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Background watcher automatically mounts on session start and picks up live swarm state
    await waitFor(
      () =>
        controller.isSwarmWatcherActive &&
        controller.store.getState().swarmSnapshot?.latestSeq === 3
    );
    expect(controller.store.isSwarmWorking).toBe(true);
    expect(controller.store.swarmWorkingNames).toContain('swarm-ui');

    // Pre-existing swarm directory on disk before any swarm trigger in this session:
    // HUD bee button is available, while `oma-swarm-fx` animation MUST NOT show until triggered in this session
    expect(controller.store.getState().hasSwarm).toBe(true);
    expect(controller.store.getState().swarmTriggeredInSession).toBe(false);
    expect(
      host.tspMessages.find(
        m => m.verb === 's' && m.body['name'] === 'oma-swarm-fx' && typeof m.body['css'] === 'string'
      )
    ).toBeUndefined();
    expect(host.findWireNodes(n => n.p?.['role'] === 'oma.swarm.fx')).toHaveLength(0);
    expect(host.findWireNodes(n => n.p?.['role'] === 'oma.bee.hud').length).toBeGreaterThan(0);

    // 1. `/swarm 做点事` MUST pass through untouched to `agy acp`, NEVER open Swarm Board overlay,
    //    and keeps orbiting `oma.swarm.fx` hidden while `ENABLE_SWARM_ORBIT_FX = false`
    await controller.submitInput('/swarm 做点事');
    await waitFor(() => receivedPrompts.includes('/swarm 做点事') && !controller.store.getState().isStreaming);
    expect(controller.store.getState().swarmTriggeredInSession).toBe(true);
    expect(SWARM_BEE_EFFECT_CSS).toContain('@keyframes oma-bee-orbit');
    expect(SWARM_BEE_EFFECT_CSS).not.toContain('url(');
    expect(SWARM_BEE_EFFECT_CSS).not.toContain('position: fixed');
    expect(
      host.tspMessages.find(
        m => m.verb === 's' && m.body['name'] === 'oma-swarm-fx' && typeof m.body['css'] === 'string'
      )
    ).toBeUndefined();
    expect(host.findWireNodes(n => n.p?.['role'] === 'oma.swarm.fx')).toHaveLength(0);
    expect(controller.store.getState().swarmBoardOpen).toBe(false);
    expect(controller.store.getState().picker).toBeNull();
    expect(controller.isSwarmWatcherActive).toBe(true);

    // 2. Press Alt+S (`\x1bs`) -> opens native `agy`-style SwarmBoardView (`layer.swarm`), renders BEFORE focus(null)
    const opsBeforeAltS = host.allOps.length;
    host.input.emit('\x1bs');
    await waitFor(() => controller.store.getState().swarmBoardOpen === true);

    const opsAfterAltS = host.allOps.slice(opsBeforeAltS);
    const swarmAddIdx = opsAfterAltS.findIndex(
      op => op[0] === 'add' && (op[1] === 'layer' || op[1] === 'layer.swarm')
    );
    const nullFocusIdx = opsAfterAltS.findIndex(op => op[0] === 'focus' && op[1] === null);
    expect(swarmAddIdx).toBeGreaterThanOrEqual(0);
    expect(nullFocusIdx).toBeGreaterThan(swarmAddIdx);
    expect(controller.currentSurfaceFocus).toBeNull();

    // Verify top Roster + colored pixel bee avatars + Retired line + bottom Split (Posts list + Detail Markdown) + lg dialog size
    const swarmOverlay = host.findWireNodes(n => n.id === 'layer.swarm' && n.p?.['role'] === 'oma.overlay.swarm').pop();
    expect(swarmOverlay).toBeDefined();
    expect(swarmOverlay?.p?.['size']).toBe('lg');
    expect(swarmOverlay?.p?.['head']).toBe('Swarm Board UI Sprint');

    const coordCard = host.findWireNodes(n => n.id === 'layer.swarm.body.roster.roster-grid.member-coordinator').pop();
    expect(coordCard).toBeDefined();
    expect(JSON.stringify(coordCard)).toContain('👑');
    const coordBeeBlob = blobId(getMemberBeeAssetPair('coordinator', true, 'coordinator').sleep.bytes);
    const coordBeeImg = host.findWireNodes(n => n.id === 'layer.swarm.body.roster.roster-grid.member-coordinator.bee').pop();
    expect(coordBeeImg?.p?.['blob']).toBe(coordBeeBlob);

    const uiBeeBlob = blobId(getMemberBeeAssetPair('swarm-ui', true, 'worker').active.bytes);
    const uiBeeImg = host.findWireNodes(n => n.id === 'layer.swarm.body.roster.roster-grid.member-swarm-ui.bee').pop();
    expect(uiBeeImg?.p?.['blob']).toBe(uiBeeBlob);
    expect(uiBeeBlob).not.toBe(coordBeeBlob);

    const retiredNode = host.findWireNodes(n => n.p?.['role'] === 'oma.swarm.retired').pop();
    expect(JSON.stringify(retiredNode)).toContain('Retired (1): ');
    expect(JSON.stringify(retiredNode)).toContain('old-worker');

    // Bottom split with Posts list (descending `seq` order: #3, #2, #1) & Detail Markdown showing newest post (#3) by default
    expect(controller.store.getFilteredSwarmPosts().map(m => m.seq)).toEqual([3, 2, 1]);
    expect(controller.store.getState().swarmBoardSelectedSeq).toBe(3);
    const postsList = host.findWireNodes(n => n.id === 'layer.swarm.body.split.posts-pane.posts').pop();
    expect(postsList?.k).toBe('list');
    expect((postsList?.c ?? []).map(c => c.id)).toEqual([
      `${SWARM_POSTS_LIST_PREFIX}seq-3`,
      `${SWARM_POSTS_LIST_PREFIX}seq-2`,
      `${SWARM_POSTS_LIST_PREFIX}seq-1`,
    ]);
    expect(postsList?.p?.['selected']).toBe(`${SWARM_POSTS_LIST_PREFIX}seq-3`);
    const detail3 = host.findWireNodes(n => n.id === 'layer.swarm.body.split.detail-pane.detail-3').pop();
    expect(JSON.stringify(detail3)).toContain('Waiting for earlier phase.');

    // 3. Down arrow selects next older post (#2) in descending list and renders full Markdown preview; click member card filters posts
    host.input.emit('\x1b[B');
    await waitFor(() => controller.store.getState().swarmBoardSelectedSeq === 2);
    const detail2 = host.findWireNodes(n => n.id === 'layer.swarm.body.split.detail-pane.detail-2').pop();
    expect(JSON.stringify(detail2)).toContain('Implemented **Swarm Board** preview!');

    // Click `swarm-ui` Roster card -> filters to swarm-ui posts only; click again clears filter
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.swarm.body.roster.roster-grid.member-swarm-ui',
      act: 'swarm.filter=swarm-ui',
    });
    await waitFor(() => controller.store.getState().swarmBoardFilterAgent === 'swarm-ui');
    expect(controller.store.getFilteredSwarmPosts().map(m => m.seq)).toEqual([2]);

    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.swarm.body.roster.roster-grid.member-swarm-ui',
      act: 'swarm.filter=swarm-ui',
    });
    await waitFor(() => controller.store.getState().swarmBoardFilterAgent === null);

    // Re-enable Follow via the actual header Follow button, append #4 to board.jsonl -> live watcher auto-refreshes & Follow selects #4
    const followBtn = host
      .findWireNodes(
        n =>
          n.k === 'button' &&
          (n.p?.['actions'] as Record<string, unknown> | undefined)?.['click'] === 'swarm.follow'
      )
      .pop();
    expect(followBtn).toBeDefined();
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: followBtn!.id,
      act: 'swarm.follow',
    });
    await waitFor(() => controller.store.getState().swarmBoardFollow === true);

    appendFileSync(
      boardFile,
      `${JSON.stringify({
        seq: 4,
        agent: 'swarm-ui',
        text: '@swarm-verifier [done] Live update arrived!',
        time: '2026-11-21 00:57:00',
      })}\n`,
      'utf8'
    );
    await waitFor(() => controller.store.getState().swarmSnapshot?.latestSeq === 4);
    expect(controller.store.getState().swarmBoardSelectedSeq).toBe(4);

    // Toggle Follow OFF, select #2 via list select event, append #5 -> preserves selection #2
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: followBtn!.id,
      act: 'swarm.follow',
    });
    await waitFor(() => controller.store.getState().swarmBoardFollow === false);
    host.input.emitTspEvent({
      ev: 'select',
      sf: 'oma',
      id: 'layer.swarm.body.split.posts-pane.posts',
      item: `${SWARM_POSTS_LIST_PREFIX}seq-2`,
    });
    await waitFor(() => controller.store.getState().swarmBoardSelectedSeq === 2);

    appendFileSync(
      boardFile,
      `${JSON.stringify({
        seq: 5,
        agent: 'coordinator',
        text: '@all Message #5 while Follow is paused.',
        time: '2026-11-21 00:58:00',
      })}\n`,
      'utf8'
    );
    await waitFor(() => controller.store.getState().swarmSnapshot?.latestSeq === 5);
    expect(controller.store.getState().swarmBoardSelectedSeq).toBe(2);

    // 4. Press Alt+S again -> closes Swarm Board & restores EDITOR_NODE_ID focus (background watcher stays active!)
    host.input.emit('\x1bs');
    await waitFor(() => controller.store.getState().swarmBoardOpen === false);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);
    expect(controller.isSwarmWatcherActive).toBe(true);

    // 5. `/swarm board swarm-ui` opens Swarm Board pre-filtered with query `swarm-ui` (descending order), typing & Backspace work, Esc closes
    await controller.submitInput('/swarm board swarm-ui');
    await waitFor(() => controller.store.getState().swarmBoardOpen === true);
    expect(controller.store.getState().swarmBoardQuery).toBe('swarm-ui');
    expect(controller.store.getFilteredSwarmPosts().map(m => m.seq)).toEqual([4, 2, 1]);

    // Backspace edits search query cleanly
    host.input.emit('\x7f');
    await waitFor(() => controller.store.getState().swarmBoardQuery === 'swarm-u');

    // Press Esc -> closes Swarm Board & restores EDITOR_NODE_ID focus
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().swarmBoardOpen === false);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // 6. `/help` overlay contains Alt+S (`Toggle swarm board`) & `/swarm board` (`Open swarm board`), all <= 28 chars
    await controller.submitInput('/help');
    await waitFor(() => controller.store.getState().helpOpen);
    const helpTables = host.findWireNodes(n => n.k === 'table' && n.p?.['role'] === 'omp.hotkeys.table');
    const shortcutTblJson = JSON.stringify(helpTables[helpTables.length - 2]);
    const cmdTblJson = JSON.stringify(helpTables[helpTables.length - 1]);
    expect(shortcutTblJson).toContain('alt+s');
    expect(shortcutTblJson).toContain('Toggle swarm board');
    expect(cmdTblJson).toContain('/swarm board');
    expect(cmdTblJson).toContain('Open swarm board');
    host.input.emit('\x1b');
    await waitFor(() => !controller.store.getState().helpOpen);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
    expect(controller.isSwarmWatcherActive).toBe(false);
  });

  test('Swarm Board empty state when session has no active swarm & shutdown stops active watcher', async () => {
    const tmp = makeTempDir();
    const emptyBrainRoot = join(tmp, 'empty-brain');
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-no-swarm', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: emptyBrainRoot,
      swarmPollIntervalMs: 30,
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    await controller.submitInput('/board');
    await waitFor(() => controller.store.getState().swarmBoardOpen === true);
    expect(controller.store.getState().swarmSnapshot).toBeNull();
    expect(controller.isSwarmWatcherActive).toBe(true);
    expect(controller.currentSurfaceFocus).toBeNull();

    const emptyNode = host.findWireNodes(n => n.id === 'layer.swarm.empty' && n.k === 'empty').pop();
    expect(emptyNode).toBeDefined();
    expect(String(emptyNode?.p?.['title'] ?? '')).toBe('No active swarm');
    expect(String(emptyNode?.p?.['text'] ?? '')).toContain('No active swarm in this session');
    expect(String(emptyNode?.p?.['text'] ?? '')).toContain('/swarm <task>');

    // Shutdown while Swarm Board is still open MUST stop the watcher cleanly
    await controller.shutdown({ cleanExit: true });
    await runPromise;
    expect(controller.isSwarmWatcherActive).toBe(false);
  });

  test('Figure 4 cursor hide/show + OSC 2 title, and Figure 1 fused model pill + compact model sheet + level slider + Recent persistence + Esc thinking commit', async () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, 'oma-config.toml');
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let currentModel = 'gemini-4-neon';
    let currentThought = 'high';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];

    const buildOpts = () => [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: currentThought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'XHigh' },
        ],
      },
      DEFAULT_CONFIG_OPTIONS[2]!,
    ];

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.13' } },
        });
      } else if (msg.method === 'session/new' || msg.method === 'session/load') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-fig14', configOptions: buildOpts() },
        });
      } else if (msg.method === 'session/set_config_option') {
        const configId = String(msg.params?.['configId'] ?? '');
        const value = String(msg.params?.['value'] ?? '');
        setConfigCalls.push({ configId, value });
        if (configId === 'model') currentModel = value;
        if (configId === 'thought_level') currentThought = value;
        h.send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildOpts() } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath,
      agySettingsPath: join(tmp, 'agy-settings.json'),
      runLogin: async () => 0,
      installSignals: false,
      throttleMs: 5,
    });

    // Figure 4: HIDE_CURSOR emitted BEFORE surface.open(), OSC 2 title emitted AFTER surface.open()
    const stream = host.rawStream;
    const hideIdx = stream.indexOf(HIDE_CURSOR);
    const openIdx = stream.indexOf('\x1b_tsp;o;');
    const titleIdx = stream.indexOf('\x1b]2;oma · Antigravity\x1b\\');
    expect(hideIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBeGreaterThan(hideIdx);
    expect(titleIdx).toBeGreaterThan(openIdx);
    expect(host.oscTitles).toContain('oma · Antigravity');

    const runPromise = controller.run();
    await controller.readyPromise;

    // Figure 1: Fused single pill `omp.composer.model` with embedded `omp.composer.model.effort` as its first child (before `name`)
    const modelPill = host.findWireNodes(n => n.id === 'dock.composer.bar.model')[0];
    expect(modelPill?.p?.['role']).toBe('omp.composer.model');
    const effortAddOp = host.allOps.find(
      (op): op is readonly ['add', string, string, string | null, WireNode] =>
        op[0] === 'add' && op[1] === 'dock.composer.bar.model.effort'
    );
    expect(effortAddOp).toBeDefined();
    expect(effortAddOp![2]).toBe('dock.composer.bar.model');
    expect(effortAddOp![3]).toBe('dock.composer.bar.model.name');
    expect(effortAddOp![4].k).toBe('effort');
    expect(effortAddOp![4].p?.['role']).toBe('omp.composer.model.effort');
    expect(String(effortAddOp![4].p?.['title'] ?? '')).toContain('click to cycle');
    expect(String(effortAddOp![4].p?.['title'] ?? '')).not.toContain('Shift+Tab');
    // No standalone effort chip outside model pill
    expect(host.findWireNodes(n => n.id === 'dock.composer.bar.effort').length).toBe(0);

    // Clicking `omp.composer.model.effort` directly cycles thought_level (high -> xhigh)
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.bar.model.effort',
      act: 'thinking.cycle',
    });
    await waitFor(() => controller.store.getState().controls.currentThoughtLevel === 'xhigh');
    expect(setConfigCalls).toContainEqual({ configId: 'thought_level', value: 'xhigh' });

    // Alt+P opens compact Figure 1 model sheet (`anchor=composer`, `search=list`, `density=snug`, `scopeStyle=rail`, `level`)
    host.input.emit('\x1bp');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const modelSheet = host.findWireNodes(n => n.id === 'layer.modal' && n.p?.['anchor'] === 'composer')[0];
    expect(modelSheet).toBeDefined();
    expect(modelSheet?.p?.['title']).toBeUndefined();
    expect(modelSheet?.p?.['search']).toBe('list');
    expect(modelSheet?.p?.['density']).toBe('snug');
    expect(modelSheet?.p?.['scopeStyle']).toBe('rail');
    expect(modelSheet?.p?.['preview']).toBe('none');
    expect(modelSheet?.p?.['actions']).toEqual([]);
    expect((modelSheet?.p?.['level'] as Record<string, unknown> | undefined)?.['value']).toBe('xhigh');

    // Unmodified Left arrow steps `level` slider (xhigh -> high), and Esc commits that thought_level to ACP!
    host.input.emit('\x1b[D');
    await waitFor(() => controller.store.getState().picker?.modelPickerThinking === 'high');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);
    await waitFor(() => controller.store.getState().controls.currentThoughtLevel === 'high');

    // Re-open with Alt+P, click level slider (`act: 'level'`), verify top `all` scope & toggle-to-all on second click, then select Claude Opus 4.6 & Enter
    host.input.emit('\x1bp');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const preScopeData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      []
    );
    expect(preScopeData.scopes?.[0]?.id).toBe('all');
    expect(preScopeData.scopes?.[0]?.icon).toBe('layers');
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'layer.modal', act: 'level', value: 'medium' });
    await waitFor(() => controller.store.getState().picker?.modelPickerThinking === 'medium');
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'layer.modal', act: 'scope', value: 'provider:anthropic' });
    await waitFor(() => controller.store.getState().picker?.scope === 'provider:anthropic');
    // Second click on active provider scope toggles back to `'all'`
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'layer.modal', act: 'scope', value: 'provider:anthropic' });
    await waitFor(() => controller.store.getState().picker?.scope === 'all');
    // Click Anthropic again and confirm selection
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'layer.modal', act: 'scope', value: 'provider:anthropic' });
    await waitFor(() => controller.store.getState().picker?.scope === 'provider:anthropic');
    host.input.emit('\r');

    await waitFor(
      () =>
        controller.store.getState().controls.currentModelId === 'claude-opus-4-6' &&
        controller.store.getState().controls.currentThoughtLevel === 'medium'
    );

    // Recent models persisted atomically to config.toml and shown in `Recent` group next time
    await waitFor(() => existsSync(configPath));
    const parsedCfg = parseConfigToml(readFileSync(configPath, 'utf8')).config;
    expect(parsedCfg.recent_models[0]).toBe('claude-opus-4-6');

    host.input.emit('\x1bp');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const modelComputed = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      []
    );
    expect(modelComputed.order?.[0]).toEqual({ group: 'recent', label: 'Recent', count: 1 });
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // `/login` emits SHOW_CURSOR before suspend and HIDE_CURSOR after resume
    const rawLenBeforeLogin = host.rawStream.length;
    await controller.submitInput('/login');
    await waitFor(() => host.rawStream.slice(rawLenBeforeLogin).includes(SHOW_CURSOR));
    const loginSlice = host.rawStream.slice(rawLenBeforeLogin);
    const loginShowIdx = loginSlice.indexOf(SHOW_CURSOR);
    const loginHideIdx = loginSlice.lastIndexOf(HIDE_CURSOR);
    expect(loginShowIdx).toBeGreaterThanOrEqual(0);
    expect(loginHideIdx).toBeGreaterThan(loginShowIdx);

    // Shutdown MUST restore native cursor (`\x1b[?25h`) before closing SafeTermOutput
    const rawLenBeforeQuit = host.rawStream.length;
    await controller.shutdown({ cleanExit: true });
    await runPromise;
    expect(host.rawStream.slice(rawLenBeforeQuit)).toContain(SHOW_CURSOR);
  });

  test('Figure 3 slash completion (no leading "/", semantic icons, live status values, skill: collapse/expand, 10-row cap) & sidebar-less /resume Tab toggle', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.13' } },
        });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-fig3',
            configOptions: DEFAULT_CONFIG_OPTIONS,
            _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-fig3',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'agy-customizations', description: 'Customize agy extensions' },
                { name: 'antigravity-guide', description: 'Antigravity reference guide' },
                { name: 'run-workflow', description: 'Execute workflow script' },
              ],
            },
          },
        });
      } else if (msg.method === 'session/list') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              { sessionId: 's-local', cwd: tmp, title: 'Local Session', updatedAt: new Date().toISOString() },
              { sessionId: 's-other', cwd: join(tmp, 'other-repo'), title: 'Other Repo Session', updatedAt: new Date().toISOString() },
            ],
          },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      agySettingsPath: join(tmp, 'settings.json'),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;
    await waitFor(() => controller.store.commands.getAcpSkillCommands().length === 3);

    // Type `/` -> Figure 3 completion popup opens with <= 10 items, `skill:` collapsed row, no leading `/`, semantic icons, muted live status values
    host.input.emit('/');
    await waitFor(() => controller.store.getState().completion.open);
    const popupItems = controller.store.getState().completion.items;
    expect(popupItems.length).toBeLessThanOrEqual(10);
    expect(popupItems[0]?.label).toBe('skill:');
    expect(popupItems[0]?.icon).toBe('skill');
    expect(popupItems[0]?.statusValue).toBe('3 skills');
    for (const item of popupItems) {
      expect(item.label.startsWith('/')).toBe(false);
      expect(item.icon).not.toBe('slash');
    }

    const listNodes = host.findWireNodes(n => n.id === 'layer.complete.select.list' && n.k === 'list');
    const latestList = listNodes[listNodes.length - 1]!;
    expect(latestList.p?.['max']).toEqual({ lines: 10 });
    const skillItemNode = (latestList.c ?? []).find(c => c.id === `${COMPLETION_LIST_PREFIX}cmd_skill_group`);
    expect(skillItemNode?.p?.['icon']).toBe('skill');
    expect(skillItemNode?.p?.['value']).toEqual([{ t: '3 skills', s: 'muted' }]);

    // Accept `skill:` row via Tab -> expands into `/skill:` sub-list
    host.input.emit('\t');
    await waitFor(() => controller.store.draft.text === '/skill:');
    expect(controller.store.getState().completion.open).toBe(true);
    expect(controller.store.getState().completion.items.every(i => i.label.startsWith('skill:'))).toBe(true);

    // Clear draft, type `/model` prefix to verify live right-hand model status value
    controller.store.draft.clear(false);
    host.input.emit('/mod');
    await waitFor(() => controller.store.draft.text === '/mod');
    const modelComp = controller.store.getState().completion.items.find(i => i.value === 'model');
    expect(modelComp?.label).toBe('model');
    expect(modelComp?.icon).toBe('model');
    expect(modelComp?.statusValue).toBe('Gemini 4 Neon');

    // Open `/resume` -> verify sidebar-less omp design (no title, no scopes rail, Tab toggles This folder <-> All projects)
    controller.store.draft.clear(false);
    await controller.submitInput('/resume');
    await waitFor(() => controller.store.getState().picker?.kind === 'resume' && !controller.store.getState().picker?.loading);
    const resumePicker = host.findWireNodes(n => n.id === 'layer.modal' && n.p?.['layout'] === 'cards').pop();
    expect(resumePicker?.p?.['title']).toBeUndefined();
    expect(resumePicker?.p?.['scopes']).toBeUndefined();
    expect(controller.store.getState().picker?.scope).toBe('this-folder');

    host.input.emit('\t');
    await waitFor(() => controller.store.getState().picker?.scope === 'all-folders');
    const allComputed = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      []
    );
    expect(allComputed.visibleIds).toContain('s-local');
    expect(allComputed.visibleIds).toContain('s-other');

    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('/settings (<prefs>) aside docking, FocusEvent coexistence, dynamic features event, config.toml & agy safe allowlist atomic persistence', async () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, 'config.toml');
    const agySettingsPath = join(tmp, 'agy-settings.json');
    // Seed existing agy settings.json with unknown keys that MUST be preserved verbatim
    writeFileSync(
      agySettingsPath,
      JSON.stringify({
        toolPermission: 'request-review',
        trustedWorkspaces: ['/safe/repo'],
        customFlag: 'keep-me',
      }),
      'utf8'
    );

    const host = new FakeTernHost({ features: ['blobs', 'settle', 'dock', 'aside'] });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let currentMode = 'default';
    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-prefs', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/set_config_option') {
        if (msg.params?.['configId'] === 'mode') {
          currentMode = String(msg.params['value']);
        }
        const nextOpts = DEFAULT_CONFIG_OPTIONS.map(o =>
          o.id === 'mode' ? { ...o, currentValue: currentMode } : o
        );
        h.send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: nextOpts } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath,
      agySettingsPath,
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;
    expect(controller.store.getState().supportsAside).toBe(true);

    // Open `/settings` -> top-level `<prefs key="settings">` directly under `layer` (NEVER inside `<overlay>`)
    await controller.submitInput('/settings');
    await waitFor(() => controller.store.getState().settings !== null);
    expect(controller.currentSurfaceFocus).toBeNull();

    const directPrefs = host.findWireNodes(n => n.id === 'layer.settings' && n.k === 'prefs');
    expect(directPrefs.length).toBeGreaterThan(0);
    const wrappedPrefs = host.findWireNodes(
      n => n.k === 'overlay' && JSON.stringify(n.c ?? []).includes('"k":"prefs"')
    );
    expect(wrappedPrefs.length).toBe(0);

    // FocusEvent coexistence: clicking editor shifts focus back to Composer while aside stays open; clicking settings returns focus to aside
    host.input.emitTspEvent({ ev: 'focus', sf: 'oma', id: EDITOR_NODE_ID });
    await waitFor(() => controller.store.getState().focusMode === 'editor');
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);
    expect(controller.store.getState().settings).not.toBeNull();

    host.input.emitTspEvent({ ev: 'focus', sf: 'oma', id: 'layer.settings' });
    await waitFor(() => controller.store.getState().focusMode === 'settings');
    expect(controller.currentSurfaceFocus).toBeNull();

    // 1. Session page live ACP change (`session.mode` -> `plan`)
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'session.mode',
      value: 'plan',
    });
    await waitFor(() => controller.store.getState().controls.currentModeId === 'plan');

    // 2. Interface page change -> hot-updates & atomically writes `config.toml`
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'ui.tool_preview_lines',
      value: 20,
    });
    await waitFor(() => controller.config.ui.tool_preview_lines === 20);
    await waitFor(() => existsSync(configPath));
    const savedOmaCfg = parseConfigToml(readFileSync(configPath, 'utf8')).config;
    expect(savedOmaCfg.ui.tool_preview_lines).toBe(20);

    // 3. `/permissions` jumps directly to permissions page; edit `agy` allowlisted key -> preserves unknown keys + shows reconnect toast
    await controller.submitInput('/permissions');
    await waitFor(() => controller.store.getState().settings?.page === 'permissions');

    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.enableTerminalSandbox',
      value: true,
    });
    await waitFor(() => controller.store.getState().settings?.agySettings.enableTerminalSandbox === true);
    const savedAgyJson = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as Record<string, unknown>;
    expect(savedAgyJson['enableTerminalSandbox']).toBe(true);
    expect(savedAgyJson['trustedWorkspaces']).toEqual(['/safe/repo']);
    expect(savedAgyJson['customFlag']).toBe('keep-me');
    expect(controller.store.getState().activeToast?.text).toContain('reconnect');

    // 4. Dynamic `features` event removing `aside` switches `<prefs>` into modal `<overlay>` fallback
    host.input.emitTspEvent({ ev: 'features', features: ['blobs', 'settle', 'dock'] });
    await waitFor(() => controller.store.getState().supportsAside === false);
    const fallbackOverlay = host.findWireNodes(
      n => n.id === 'layer.settings' && n.k === 'overlay'
    );
    expect(fallbackOverlay.length).toBeGreaterThan(0);

    // Esc closes settings & restores `surface.focus(EDITOR_NODE_ID)`
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().settings === null);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('P0/P1 commands (/status, /context, /usage, /mcp, /plugins, /skills, /agents, /export, /copy [n], /logout) + Ctrl+T/Ctrl+O + error actions + user menu', async () => {
    const tmp = makeTempDir();
    const workspaceSkillsDir = join(tmp, 'ws-skills');
    const skillDir = join(workspaceSkillsDir, 'deploy-helper');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: deploy-helper\ndescription: Deploy services safely\n---\n# Deploy Helper\nRun checks first.\n',
      'utf8'
    );

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let mcpEnabled = true;
    let pluginEnabled = true;
    const cliCalls: string[][] = [];
    const ecosystemRunner: ExecCommandFn = async cmd => {
      cliCalls.push([...cmd]);
      const [, sub, action] = cmd;
      if (sub === 'mcp' && action === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { name: 'github', enabled: mcpEnabled, type: 'stdio', command: 'npx @mcp/github' },
          ]),
          stderr: '',
        };
      }
      if (sub === 'mcp' && (action === 'disable' || action === 'enable')) {
        mcpEnabled = action === 'enable';
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      if (sub === 'plugin' && action === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { name: 'code-review', version: '1.2.0', enabled: pluginEnabled, description: 'Automated PR review' },
          ]),
          stderr: '',
        };
      }
      if (sub === 'plugin' && (action === 'disable' || action === 'enable')) {
        pluginEnabled = action === 'enable';
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      if (sub === 'agent') {
        return {
          exitCode: 0,
          stdout: 'coder  Default coding agent\nreviewer  Code review specialist\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const copiedTexts: string[] = [];
    let promptNum = 0;
    let logoutCalled = false;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'agy', version: '1.5.13' },
            agentCapabilities: { auth: { logout: {} } },
          },
        });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-p1',
            configOptions: DEFAULT_CONFIG_OPTIONS,
            _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'ultra' } } },
          },
        });
      } else if (msg.method === 'session/prompt') {
        promptNum += 1;
        if (promptNum === 1) {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p1',
              update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First thought' } },
            },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First answer markdown' } },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 2) {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second answer markdown' } },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 3) {
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32001, message: 'Rate limit exceeded' },
          });
        } else {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Retry succeeded!' } },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.method === 'auth/logout') {
        logoutCalled = true;
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      clipboard: {
        readImage: async () => null,
        readText: async () => null,
        writeText: async text => {
          copiedTexts.push(text);
          return true;
        },
        isRemoteSshWithoutDisplay: () => false,
      },
      ecosystemRunner,
      configPath: join(tmp, 'config.toml'),
      agySettingsPath: join(tmp, 'settings.json'),
      workspaceSkillsDir,
      globalSkillsDir: join(tmp, 'empty-global-skills'),
      dataDir: join(tmp, 'data'),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Produce 2 successful turns -> test `/copy` and `/copy 2`
    await controller.submitInput('Prompt one');
    await waitFor(() => !controller.store.getState().isStreaming && controller.store.transcript.turns.length === 1);
    await controller.submitInput('Prompt two');
    await waitFor(() => !controller.store.getState().isStreaming && controller.store.transcript.turns.length === 2);

    await controller.submitInput('/copy');
    await controller.submitInput('/copy 2');
    expect(copiedTexts).toEqual(['Second answer markdown', 'First answer markdown']);

    // `/export <path>` writes full Markdown transcript
    const exportPath = join(tmp, 'exported-chat.md');
    await controller.submitInput(`/export ${exportPath}`);
    expect(existsSync(exportPath)).toBe(true);
    const exportedMd = readFileSync(exportPath, 'utf8');
    expect(exportedMd).toContain('Prompt one');
    expect(exportedMd).toContain('Second answer markdown');

    // `Ctrl+T` toggles `showThinking`, `Ctrl+O` toggles `expandAllTools`
    expect(controller.store.getState().showThinking).toBe(true);
    host.input.emit('\x14'); // Ctrl+T
    await waitFor(() => controller.store.getState().showThinking === false);
    host.input.emit('\x0f'); // Ctrl+O
    await waitFor(() => controller.store.getState().expandAllTools === true);

    // `/status`, `/context`, `/usage` info overlays
    await controller.submitInput('/status');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'status');
    const statusOverlay = host.findWireNodes(n => n.id === 'layer.info' && n.p?.['role'] === 'omp.overlay.status')[0];
    expect(JSON.stringify(statusOverlay)).toContain('Google AI Ultra');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);

    await controller.submitInput('/context');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'context');
    expect(host.findWireNodes(n => n.id === 'layer.info' && n.p?.['role'] === 'omp.overlay.context').length).toBeGreaterThan(0);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);

    await controller.submitInput('/usage');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'usage');
    expect(host.findWireNodes(n => n.id === 'layer.info' && n.p?.['role'] === 'omp.overlay.usage').length).toBeGreaterThan(0);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);

    // `/mcp` list + Enter toggles disabled via injected ecosystemRunner
    await controller.submitInput('/mcp');
    await waitFor(() => controller.store.getState().picker?.kind === 'mcp' && !controller.store.getState().picker?.loading);
    expect(controller.store.getState().picker?.mcpServers?.[0]?.name).toBe('github');
    expect(controller.store.getState().picker?.mcpServers?.[0]?.enabled).toBe(true);
    host.input.emit('\r');
    await waitFor(() => mcpEnabled === false && controller.store.getState().picker?.mcpServers?.[0]?.enabled === false);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // `/plugins` list + Enter toggles disabled
    await controller.submitInput('/plugins');
    await waitFor(() => controller.store.getState().picker?.kind === 'plugins' && !controller.store.getState().picker?.loading);
    expect(controller.store.getState().picker?.plugins?.[0]?.name).toBe('code-review');
    host.input.emit('\r');
    await waitFor(() => pluginEnabled === false && controller.store.getState().picker?.plugins?.[0]?.enabled === false);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // `/skills` previews SKILL.md and Enter inserts `/deploy-helper ` into draft
    await controller.submitInput('/skills');
    await waitFor(() => controller.store.getState().picker?.kind === 'skills' && !controller.store.getState().picker?.loading);
    expect(controller.store.getState().picker?.skills?.some(s => s.name === 'deploy-helper')).toBe(true);
    const skillPv = host.findWireNodes(n => n.id === 'layer.modal.skills-pv');
    expect(JSON.stringify(skillPv)).toContain('Run checks first.');
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().picker === null && controller.store.draft.text === '/deploy-helper ');
    controller.store.draft.clear(false);

    // `/agents` lists CLI agents
    await controller.submitInput('/agents');
    await waitFor(() => controller.store.getState().picker?.kind === 'agents' && !controller.store.getState().picker?.loading);
    expect(controller.store.getState().picker?.agents?.some(a => a.name === 'coder')).toBe(true);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // Error card actions: trigger error turn -> Copy error, Switch model, Retry
    await controller.submitInput('Trigger rate limit');
    await waitFor(() => !controller.store.getState().isStreaming && controller.store.transcript.turns[2]?.status === 'error');
    const copyErrBtn = host.findWireNodes(n => n.p?.['role'] === 'omp.error.action' && n.p?.['text'] === 'Copy error')[0];
    const switchModelBtn = host.findWireNodes(n => n.p?.['role'] === 'omp.error.action' && n.p?.['text'] === 'Switch model')[0];
    const retryBtn = host.findWireNodes(n => n.p?.['role'] === 'omp.error.action' && n.p?.['text'] === 'Retry')[0];
    expect(copyErrBtn).toBeDefined();
    expect(switchModelBtn).toBeDefined();
    expect(retryBtn).toBeDefined();

    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: copyErrBtn!.id, act: 'error.copy' });
    await waitFor(() => copiedTexts.includes('Rate limit exceeded'));

    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: switchModelBtn!.id, act: 'error.switch-model' });
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: retryBtn!.id, act: 'error.retry' });
    await waitFor(() => !controller.store.getState().isStreaming && controller.store.transcript.turns.length === 4);
    expect(controller.store.transcript.turns[3]?.assistantText).toBe('Retry succeeded!');

    // User message context menu: Edit & resend populates composer draft
    const userCard = host.findWireNodes(n => n.k === 'card' && n.p?.['role'] === 'omp.user')[0];
    expect(userCard).toBeDefined();
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: userCard!.id, act: 'edit-resend' });
    await waitFor(() => controller.store.draft.text === 'Prompt one');
    controller.store.draft.clear(false);

    // `/logout` opens confirmation card -> confirm invokes ACP `auth/logout` RPC
    await controller.submitInput('/logout');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    host.input.emit('\r');
    await waitFor(() => logoutCalled === true);
    expect(controller.store.getState().infoOverlay).toBeNull();
    expect(controller.store.getState().authRequired).not.toBeNull();
    expect(cliCalls.length).toBeGreaterThanOrEqual(5);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Antigravity welcome logo switches dark/light blob on theme events, installs styles when supported, and falls back when blobs capability is absent', async () => {
    const tmp = makeTempDir();
    const darkAsset = getAntigravityLogoAsset(true);
    const lightAsset = getAntigravityLogoAsset(false);
    const darkBlobId = blobId(darkAsset.bytes);
    const lightBlobId = blobId(lightAsset.bytes);
    expect(darkBlobId).not.toBe(lightBlobId);

    // 1. Blob + styles capable terminal: starts dark -> switches to light -> switches back to dark
    const host = new FakeTernHost({
      dark: true,
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();
    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-logo-theme', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: {},
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // Stylesheet installed without `!important` when `styles` feature is advertised,
    // and disables pointer events on bee/logo `<image>` nodes so Tern lightbox never hijacks clicks
    const sheetMsg = host.tspMessages.find(
      m => m.verb === 's' && m.body['name'] === 'oma-welcome-logo'
    );
    expect(sheetMsg).toBeDefined();
    expect(String(sheetMsg?.body['css'] ?? '')).toContain('box-shadow: none');
    expect(String(sheetMsg?.body['css'] ?? '')).toContain('pointer-events: none');
    expect(String(sheetMsg?.body['css'] ?? '')).not.toContain('!important');

    // Initial dark logo + 3 core pixel bees uploaded once via `b` frames and rendered via `blob`
    const darkBees = getSwarmBeeAssets(true);
    const lightBees = getSwarmBeeAssets(false);
    expect(host.tspMessages.filter(m => m.verb === 'b').length).toBe(4);
    expect(controller.store.getState().welcomeLogoBlobId).toBe(darkBlobId);
    expect(controller.store.getState().beeHudBlobId).toBe(blobId(darkBees.hud.bytes));
    expect(controller.store.getState().beeActiveBlobId).toBe(blobId(darkBees.active.bytes));
    expect(controller.store.getState().beeSleepBlobId).toBe(blobId(darkBees.sleep.bytes));
    const initialLogo = host.findWireNodes(n => n.p?.['role'] === 'omp.welcome.logo')[0];
    expect(initialLogo?.p?.['blob']).toBe(darkBlobId);
    expect(initialLogo?.p?.['builtin']).toBeUndefined();

    // Switch to light theme -> uploads light logo + 3 light bee SVG blobs and patches `main.welcome.lockup.logo`
    host.input.emitTspEvent({ ev: 'theme', dark: false });
    await waitFor(() => controller.store.getState().welcomeLogoBlobId === lightBlobId);
    await waitFor(() =>
      host.allOps.some(
        op => op[0] === 'set' && op[1] === 'main.welcome.lockup.logo' && op[2]['blob'] === lightBlobId
      )
    );
    const blobFramesAfterLight = host.tspMessages.filter(m => m.verb === 'b');
    expect(blobFramesAfterLight.length).toBe(8);
    expect(blobFramesAfterLight[4]?.body['mime']).toBe('image/svg+xml');
    const lightSvg = Buffer.from(String(blobFramesAfterLight[4]?.body['base64'] ?? ''), 'base64').toString('utf8');
    expect(lightSvg).toContain(ANTIGRAVITY_LOGO_PATH);
    expect(lightSvg).not.toContain('currentColor');
    expect(controller.store.getState().beeHudBlobId).toBe(blobId(lightBees.hud.bytes));
    expect(controller.store.getState().beeActiveBlobId).toBe(blobId(lightBees.active.bytes));
    expect(controller.store.getState().beeSleepBlobId).toBe(blobId(lightBees.sleep.bytes));

    // Switch back to dark theme -> reuses cached blobs without re-sending any new `b` frame
    host.input.emitTspEvent({ ev: 'theme', dark: true });
    await waitFor(() => controller.store.getState().welcomeLogoBlobId === darkBlobId);
    await waitFor(() =>
      host.allOps.some(
        op => op[0] === 'set' && op[1] === 'main.welcome.lockup.logo' && op[2]['blob'] === darkBlobId
      )
    );
    expect(host.tspMessages.filter(m => m.verb === 'b').length).toBe(8);

    await controller.shutdown({ cleanExit: true });
    await runPromise;

    // 2. Non-blob terminal fallback: no `b` frame sent, safely falls back to `builtin: 'omp'`
    const noBlobHost = new FakeTernHost({
      dark: true,
      features: ['settle', 'dock', 'scroll'],
    });
    const noBlobSession = await createConnectedSession(noBlobHost);
    const noBlobAcp = new MockAcpHarness();
    noBlobAcp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-no-blob', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const noBlobController = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: noBlobSession,
      output: noBlobHost.safeOutput,
      acpSpawn: noBlobAcp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
    });

    const noBlobRun = noBlobController.run();
    await noBlobController.readyPromise;

    expect(noBlobHost.tspMessages.filter(m => m.verb === 'b').length).toBe(0);
    expect(noBlobHost.tspMessages.filter(m => m.verb === 's').length).toBe(0);
    expect(noBlobController.store.getState().welcomeLogoBlobId).toBeUndefined();
    const fallbackLogo = noBlobHost.findWireNodes(n => n.p?.['role'] === 'omp.welcome.logo')[0];
    expect(fallbackLogo?.k).toBe('image');
    expect(fallbackLogo?.p?.['builtin']).toBe('omp');
    expect(fallbackLogo?.p?.['blob']).toBeUndefined();

    await noBlobController.shutdown({ cleanExit: true });
    await noBlobRun;
  });

  test('thinking timer stops immediately on tool_call, agent_message_chunk, and Esc cancel with zero lingering live <elapsed> nodes', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 500_000;
    let activePromptId: string | number | undefined;
    let promptSeq = 0;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-think-timer', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptSeq += 1;
        activePromptId = msg.id;
      } else if (msg.method === 'session/cancel') {
        if (activePromptId !== undefined) {
          h.send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
          activePromptId = undefined;
        }
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    // Reconstruct the live wire node map by replaying all TSP frame ops in order
    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // --- Turn 0: thought1 -> tool_call (bash) -> tool_call_update -> thought2 -> agent_message_chunk -> end_turn ---
    await controller.submitInput('Debug thinking timer');
    await waitFor(() => promptSeq === 1);

    // 1. Thought 1 starts -> must render omp.thinking.live + live <elapsed age=...>
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Analyzing root cause...' },
        },
      },
    });
    await waitFor(() => {
      const current = replayCurrentWireNodes();
      return [...current.values()].some(
        n => n.k === 'section' && n.p['role'] === 'omp.thinking.live'
      );
    });

    let current = replayCurrentWireNodes();
    const liveThought1Entry = [...current.entries()].find(
      ([, n]) => n.k === 'section' && n.p['role'] === 'omp.thinking.live'
    );
    expect(liveThought1Entry).toBeDefined();
    const thought1Id = liveThought1Entry![0];
    expect(liveThought1Entry![1].p['took']).toBeUndefined();
    const liveElapsed1 = current.get(`${thought1Id}.head.age`);
    expect(liveElapsed1?.k).toBe('elapsed');
    expect(typeof liveElapsed1?.p['age']).toBe('number');
    expect(liveElapsed1?.p['stopped']).toBeUndefined();

    // 2. Advance 1500ms, then emit tool_call (bash in_progress) -> Thought 1 MUST freeze immediately!
    clock += 1500;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-bash-timer',
          name: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          title: 'bun test',
          args: { CommandLine: 'bun test' },
        },
      },
    });
    await waitFor(() => {
      const snap = replayCurrentWireNodes();
      return snap.get(thought1Id)?.p['role'] === 'omp.thinking';
    });

    current = replayCurrentWireNodes();
    const doneThought1 = current.get(thought1Id)!;
    expect(doneThought1.p['role']).toBe('omp.thinking');
    expect(doneThought1.p['took']).toBe(1500);
    // Aligned with `omp`: completed thoughts round to whole seconds (1500ms -> 2s)
    expect(JSON.stringify(doneThought1.p['head'])).toContain('Thought for 2s');
    // Old live head row, spinner, and live <elapsed> MUST be completely deleted!
    expect(current.has(`${thought1Id}.head`)).toBe(false);
    expect(current.has(`${thought1Id}.head.age`)).toBe(false);
    expect(current.has(`${thought1Id}.head.spin`)).toBe(false);

    // Bash tool is running -> live <elapsed role="omp.run.time" age=...> exists
    const runningBashElapsed = [...current.entries()].find(
      ([, n]) => n.k === 'elapsed' && n.p['role'] === 'omp.run.time'
    );
    expect(runningBashElapsed).toBeDefined();
    expect(typeof runningBashElapsed![1].p['age']).toBe('number');
    expect(runningBashElapsed![1].p['stopped']).toBeUndefined();

    // 3. Advance 2000ms and complete bash tool -> Bash <elapsed> switches to stopped=2000 without age
    clock += 2000;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bash-timer',
          status: 'completed',
          rawOutput: { output: 'pass', exit_code: 0 },
        },
      },
    });
    await waitFor(() => {
      const snap = replayCurrentWireNodes();
      return [...snap.values()].some(
        n => n.k === 'elapsed' && n.p['role'] === 'omp.run.time' && n.p['stopped'] === 2000
      );
    });
    current = replayCurrentWireNodes();
    const bashElapsedAfter = [...current.values()].filter(
      n => n.k === 'elapsed' && n.p['role'] === 'omp.run.time'
    );
    expect(bashElapsedAfter).toHaveLength(1);
    expect(bashElapsedAfter[0]!.p['stopped']).toBe(2000);
    expect(bashElapsedAfter[0]!.p['age']).toBeUndefined();

    // 4. Thought 2 starts -> Thought 1 stays frozen at took=1500, Thought 2 goes live
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Synthesizing answer...' },
        },
      },
    });
    await waitFor(() => {
      const snap = replayCurrentWireNodes();
      return [...snap.entries()].some(
        ([id, n]) => id !== thought1Id && n.k === 'section' && n.p['role'] === 'omp.thinking.live'
      );
    });
    current = replayCurrentWireNodes();
    const thought2Id = [...current.entries()].find(
      ([id, n]) => id !== thought1Id && n.k === 'section' && n.p['role'] === 'omp.thinking.live'
    )![0];
    expect(current.get(thought1Id)?.p['took']).toBe(1500);
    expect(current.get(`${thought2Id}.head.age`)?.k).toBe('elapsed');

    // 5. Advance 800ms, emit agent_message_chunk -> Thought 2 freezes at took=800 & deletes live elapsed
    clock += 800;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Timer bug is fixed.' },
        },
      },
    });
    await waitFor(() => replayCurrentWireNodes().get(thought2Id)?.p['role'] === 'omp.thinking');

    current = replayCurrentWireNodes();
    expect(current.get(thought2Id)?.p['took']).toBe(800);
    expect(current.has(`${thought2Id}.head`)).toBe(false);
    expect(current.has(`${thought2Id}.head.age`)).toBe(false);

    // Complete Turn 0
    acp.send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
    activePromptId = undefined;
    await waitFor(() => !controller.store.getState().isStreaming);

    // After Turn 0 completes: ZERO live <elapsed> without `stopped`, ZERO omp.thinking.live!
    current = replayCurrentWireNodes();
    const lingeringLiveElapsed0 = [...current.values()].filter(
      n => n.k === 'elapsed' && n.p['stopped'] === undefined
    );
    expect(lingeringLiveElapsed0).toHaveLength(0);
    expect([...current.values()].some(n => n.p['role'] === 'omp.thinking.live')).toBe(false);

    // --- Turn 1: thought -> Esc cancel immediately freezes thinking timer ---
    clock += 1000;
    await controller.submitInput('Cancel while thinking');
    await waitFor(() => promptSeq === 2);

    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-think-timer',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Long thought to cancel...' },
        },
      },
    });
    await waitFor(() =>
      [...replayCurrentWireNodes().values()].some(
        n => n.k === 'section' && n.p['role'] === 'omp.thinking.live'
      )
    );
    const thought3Id = [...replayCurrentWireNodes().entries()].find(
      ([, n]) => n.k === 'section' && n.p['role'] === 'omp.thinking.live'
    )![0];

    clock += 650;
    host.input.emit('\x1b'); // Esc
    await waitFor(() => !controller.store.getState().isStreaming);

    current = replayCurrentWireNodes();
    expect(current.get(thought3Id)?.p['role']).toBe('omp.thinking');
    expect(current.get(thought3Id)?.p['took']).toBe(650);
    expect(current.has(`${thought3Id}.head`)).toBe(false);
    expect(current.has(`${thought3Id}.head.age`)).toBe(false);
    expect([...current.values()].filter(n => n.k === 'elapsed' && n.p['stopped'] === undefined)).toHaveLength(0);
    expect([...current.values()].some(n => n.p['role'] === 'omp.thinking.live')).toBe(false);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Dock omp.hud 3-layer pill (agents + jobs segments), omp.overlay.jobs panel open/select/close focus restore, /jobs & /tasks, and zero lingering live <elapsed>', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 800_000;
    let activePromptId: string | number | undefined;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-hud-jobs', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        activePromptId = msg.id;
      } else if (msg.method === 'session/cancel') {
        if (activePromptId !== undefined) {
          h.send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
          activePromptId = undefined;
        }
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Empty session: `/jobs` renders omp.overlay.jobs empty state and Esc restores editor focus
    await controller.submitInput('/jobs');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'jobs');
    expect(controller.currentSurfaceFocus).toBeNull();
    let current = replayCurrentWireNodes();
    expect(current.get('layer.info')?.p['role']).toBe('omp.overlay.jobs');
    expect(current.get('layer.info')?.p['head']).toBe('Background jobs');
    expect(current.get('layer.info')?.p['foot']).toBe('layer.info.foot');
    expect(current.get('layer.info.foot.close')?.p['role']).toBe('omp.btn');
    expect(current.get('layer.info.body.empty')?.p['role']).toBe('omp.jobs.empty');
    expect(current.get('layer.info.body.empty.title')?.p['text']).toBe('No background jobs');

    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // 2. Start turn with 2 non-agent background jobs (run_command + run_workflow) + 1 subagent + plan
    await controller.submitInput('Run checks and subagent');
    await waitFor(() => activePromptId !== undefined);

    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-cmd-live',
          name: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          title: 'Run build & tests',
          args: { CommandLine: 'bun test --bail' },
          content: [{ type: 'content', content: { type: 'text', text: 'Running suite 1/2...' } }],
        },
      },
    });
    await waitFor(() => controller.store.transcript.getToolById('tc-cmd-live') !== undefined);
    clock += 200;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-wf-live',
          name: 'run_workflow',
          status: 'in_progress',
          title: 'Parallel lint',
          args: { Description: 'Lint workspace packages' },
        },
      },
    });
    await waitFor(() => controller.store.transcript.getToolById('tc-wf-live') !== undefined);
    clock += 200;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-sub-live',
          name: 'invoke_subagent',
          status: 'in_progress',
          args: { name: 'verifier', task: 'Inspect HUD layout' },
        },
      },
    });
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Verify HUD pill', status: 'in_progress' }],
        },
      },
    });

    await waitFor(() => {
      const m = replayCurrentWireNodes();
      return (
        m.has('dock.hud.running.jobs') &&
        m.has('dock.hud.running.agents') &&
        m.has('dock.activity.todo')
      );
    });

    // Verify 3-layer Dock structure: dock.hud (omp.hud) -> dock.hud.running (omp.hud.pill) -> agents + jobs segments
    current = replayCurrentWireNodes();
    expect(current.get('dock.hud')?.p['role']).toBe('omp.hud');
    expect(current.get('dock.hud')?.p['justify']).toBe('end');
    expect(current.get('dock.hud.running')?.p['role']).toBe('omp.hud.pill');
    // Must NOT nest omp.hud.pill inside omp.hud.activity
    expect(current.has('dock.activity.swarm')).toBe(false);
    expect(current.get('dock.activity')?.p['role']).toBe('omp.hud.activity');
    expect(current.get('dock.activity.status.working')?.p['role']).toBe('omp.working');
    expect(current.get('dock.activity.todo')?.p['role']).toBe('omp.hud.todo');

    // Agents segment: 1 running subagent (accent icon + pure numeric span)
    const agentsSeg = current.get('dock.hud.running.agents');
    expect(agentsSeg?.p['role']).toBe('omp.hud.seg');
    expect((agentsSeg?.p['actions'] as Record<string, unknown> | undefined)?.['click']).toBe('agents.open');
    expect(current.get('dock.hud.running.agents.icon')?.p['name']).toBe('users');
    expect(current.get('dock.hud.running.agents.icon')?.p['tone']).toBe('accent');
    expect(current.get('dock.hud.running.agents.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);

    // Jobs segment: 2 running non-agent jobs (excludes subagent!)
    const jobsSeg = current.get('dock.hud.running.jobs');
    expect(jobsSeg?.p['role']).toBe('omp.hud.seg');
    expect((jobsSeg?.p['actions'] as Record<string, unknown> | undefined)?.['click']).toBe('jobs.open');
    expect(String(jobsSeg?.p['title'] ?? '')).toContain('2 jobs running  /jobs');
    expect(String(jobsSeg?.p['title'] ?? '')).toContain('bun test --bail');
    expect(current.get('dock.hud.running.jobs.icon')?.p['name']).toBe('job');
    expect(current.get('dock.hud.running.jobs.icon')?.p['tone']).toBe('warning');
    expect(current.get('dock.hud.running.jobs.count')?.p['spans']).toEqual([{ t: '2', s: 'num' }]);

    // 3. Click `dock.hud.running.jobs` -> opens omp.overlay.jobs, steals focus to null
    clock += 1000;
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.hud.running.jobs',
      act: 'jobs.open',
    });
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'jobs');
    expect(controller.currentSurfaceFocus).toBeNull();

    current = replayCurrentWireNodes();
    expect(current.get('layer.info')?.p['role']).toBe('omp.overlay.jobs');
    expect(current.get('layer.info')?.p['meta']).toBe('3 running');
    expect(current.get('layer.info')?.p['foot']).toBe('layer.info.foot');
    expect(current.get('layer.info.body.split')).toBeUndefined();
    expect(current.get('layer.info.body.bar')?.p['role']).toBe('omp.jobs.bar');
    expect(current.get('layer.info.body.bar.prefix')?.p['role']).toBe('omp.jobs.prefix');
    const tabsNode = current.get('layer.info.body.bar.tabs');
    expect(tabsNode?.k).toBe('tabs');
    expect(tabsNode?.p['role']).toBe('omp.jobs.tabs');
    expect(
      (tabsNode?.p['items'] as Array<{ id: string }> | undefined)?.some(t => t.id === 'tc-cmd-live')
    ).toBe(true);
    expect(current.get('layer.info.foot.summary')?.p['role']).toBe('omp.jobs.summary');
    expect(current.get('layer.info.foot.summary')?.p['text']).toBe('3 running');

    // Select `tc-cmd-live` via tabs select event -> inspects bash command, live <elapsed>, and ANSI output
    host.input.emitTspEvent({
      ev: 'select',
      sf: 'oma',
      id: 'layer.info.body.bar.tabs',
      item: 'tc-cmd-live',
    });
    await waitFor(() => controller.store.getState().infoOverlay?.selectedJobId === 'tc-cmd-live');

    current = replayCurrentWireNodes();
    expect(current.get('layer.info.body.bar.tabs')?.p['active']).toBe('tc-cmd-live');
    const detailPrefix = 'layer.info.body.detail-tc-cmd-live';
    expect(current.get(detailPrefix)?.p['role']).toBe('omp.jobs.detail');
    expect(current.get(`${detailPrefix}.status.age-live`)?.k).toBe('elapsed');
    expect(typeof current.get(`${detailPrefix}.status.age-live`)?.p['age']).toBe('number');
    expect(current.get(`${detailPrefix}.status.age-live`)?.p['stopped']).toBeUndefined();
    expect(current.get(`${detailPrefix}.command`)?.p['role']).toBe('omp.jobs.command');
    expect(current.get(`${detailPrefix}.command`)?.p['text']).toBe('bun test --bail');
    expect(current.get(`${detailPrefix}.out.text-tc-cmd-live`)?.p['role']).toBe('omp.jobs.output');
    expect(current.get(`${detailPrefix}.out.text-tc-cmd-live`)?.p['text']).toBe('Running suite 1/2...');
    expect(current.get(`${detailPrefix}.out.text-tc-cmd-live`)?.p['follow']).toBe(true);

    // Horizontal (right/left) and vertical (down) arrows cycle through job tabs
    host.input.emit('\x1b[C');
    await waitFor(() => controller.store.getState().infoOverlay?.selectedJobId !== 'tc-cmd-live');
    host.input.emit('\x1b[D');
    await waitFor(() => controller.store.getState().infoOverlay?.selectedJobId === 'tc-cmd-live');
    host.input.emit('\x1b[B');
    await waitFor(() => controller.store.getState().infoOverlay?.selectedJobId !== 'tc-cmd-live');

    // Click Close button -> closes overlay & restores EDITOR_NODE_ID focus
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.info.foot.close',
      act: 'close',
    });
    await waitFor(() => controller.store.getState().infoOverlay === null);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // 4. Complete all tasks & finish turn -> jobs HUD segment disappears, agents segment stays muted (inspectable), ZERO live <elapsed>
    clock += 1600;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-cmd-live',
          status: 'completed',
          rawOutput: { output: 'Suite passed (12/12)', exit_code: 0 },
        },
      },
    });
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-wf-live',
          status: 'completed',
          rawOutput: { output: '0 lint issues' },
        },
      },
    });
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-hud-jobs',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-sub-live',
          status: 'completed',
          rawOutput: { output: 'HUD verified' },
        },
      },
    });
    acp.send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
    activePromptId = undefined;

    await waitFor(() => !controller.store.getState().isStreaming);

    current = replayCurrentWireNodes();
    // Jobs segment MUST vanish once runningJobs === 0
    expect(current.has('dock.hud.running.jobs')).toBe(false);
    // Agents segment stays in muted inspectable state (icon only, no numeric badge)
    expect(current.has('dock.hud.running.agents')).toBe(true);
    expect(current.get('dock.hud.running.agents.icon')?.p['tone']).toBe('muted');
    expect(current.has('dock.hud.running.agents.count')).toBe(false);

    // Open `/tasks` alias -> completed job shows `age-stopped` with `stopped`, follow=false, ZERO live `<elapsed>`
    await controller.submitInput('/tasks');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'jobs');
    host.input.emitTspEvent({
      ev: 'select',
      sf: 'oma',
      id: 'layer.info.body.bar.tabs',
      item: 'tc-cmd-live',
    });
    await waitFor(() => controller.store.getState().infoOverlay?.selectedJobId === 'tc-cmd-live');

    current = replayCurrentWireNodes();
    expect(current.has(`${detailPrefix}.status.age-live`)).toBe(false);
    expect(current.get(`${detailPrefix}.status.age-stopped`)?.k).toBe('elapsed');
    expect(current.get(`${detailPrefix}.status.age-stopped`)?.p['stopped']).toBe(3000);
    expect(current.get(`${detailPrefix}.status.age-stopped`)?.p['age']).toBeUndefined();
    expect(current.get(`${detailPrefix}.out.text-tc-cmd-live`)?.p['follow']).toBe(false);

    // Strict stopwatch invariant across entire live wire tree: ZERO live <elapsed> without `stopped`!
    const lingeringLiveElapsed = [...current.values()].filter(
      n => n.k === 'elapsed' && n.p['stopped'] === undefined
    );
    expect(lingeringLiveElapsed).toHaveLength(0);

    // Esc closes `/tasks` and restores editor focus
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    // Verify `/help` table lists `/jobs` with concise <= 28-char description
    await controller.submitInput('/help');
    await waitFor(() => controller.store.getState().helpOpen);
    const helpTables = host.findWireNodes(n => n.k === 'table' && n.p?.['role'] === 'omp.hotkeys.table');
    const cmdTblJson = JSON.stringify(helpTables[helpTables.length - 1]);
    expect(cmdTblJson).toContain('/jobs');
    expect(cmdTblJson).toContain('Inspect background jobs');
    host.input.emit('\x1b');
    await waitFor(() => !controller.store.getState().helpOpen);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('cursor suppression timing regression: pre-open + post-open OSC2+DECTCEM + first-frame force reassert + resize/theme/features/settleTurn reassert + /login & /quit restore', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();
    let clock = 10_000;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new' || msg.method === 'session/load') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-cursor-reg', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-cursor-reg',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Cursor check ok.' } },
          },
        });
        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      runLogin: async () => 0,
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    // 1. Double-lock: HIDE_CURSOR before `o` frame AND atomic `OSC 2 + HIDE_CURSOR` after `o` frame
    const startupStream = host.rawStream;
    const preHideIdx = startupStream.indexOf(HIDE_CURSOR);
    const openIdx = startupStream.indexOf('\x1b_tsp;o;');
    const atomicTitleHide = '\x1b]2;oma · Antigravity\x1b\\' + HIDE_CURSOR;
    const postTitleHideIdx = startupStream.indexOf(atomicTitleHide);
    expect(preHideIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBeGreaterThan(preHideIdx);
    expect(postTitleHideIdx).toBeGreaterThan(openIdx);
    expect(controller.osc.cursorHidden).toBe(true);

    const beforeRunLen = host.rawStream.length;
    const runPromise = controller.run();
    await controller.readyPromise;

    // 2. First render + syncFocus(true) forcefully reasserts HIDE_CURSOR
    expect(host.rawStream.slice(beforeRunLen)).toContain(HIDE_CURSOR);

    // 3. `resize`, `theme`, `features`, and `settleTurn` each reassert HIDE_CURSOR after throttle interval
    clock += 300;
    const beforeResize = host.rawStream.length;
    host.input.emitTspEvent({ ev: 'resize', cols: 132, rows: 40 });
    await waitFor(() => host.rawStream.slice(beforeResize).includes(HIDE_CURSOR));

    clock += 300;
    const beforeTheme = host.rawStream.length;
    host.input.emitTspEvent({ ev: 'theme', dark: false });
    await waitFor(() => host.rawStream.slice(beforeTheme).includes(HIDE_CURSOR));

    clock += 300;
    const beforeFeatures = host.rawStream.length;
    host.input.emitTspEvent({ ev: 'features', features: ['blobs', 'styles', 'settle', 'dock', 'aside'] });
    await waitFor(() => host.rawStream.slice(beforeFeatures).includes(HIDE_CURSOR));

    clock += 300;
    const beforeTurn = host.rawStream.length;
    await controller.submitInput('Check settle cursor reassert');
    await waitFor(() =>
      host.allOps.some(op => op[0] === 'settle' && typeof op[1] === 'string' && op[1].startsWith('main.t0-'))
    );
    expect(host.rawStream.slice(beforeTurn)).toContain(HIDE_CURSOR);

    // 4. `/login` suspends with SHOW_CURSOR and resumes with atomic OSC 2 + HIDE_CURSOR
    const beforeLogin = host.rawStream.length;
    await controller.submitInput('/login');
    await waitFor(() => host.rawStream.slice(beforeLogin).includes(atomicTitleHide));
    const loginSlice = host.rawStream.slice(beforeLogin);
    expect(loginSlice.indexOf(SHOW_CURSOR)).toBeGreaterThanOrEqual(0);
    expect(loginSlice.indexOf(atomicTitleHide)).toBeGreaterThan(loginSlice.indexOf(SHOW_CURSOR));
    expect(controller.osc.cursorHidden).toBe(true);

    // 5. `/quit` restores native terminal cursor (`SHOW_CURSOR`) and disarms cursor guard
    const beforeQuit = host.rawStream.length;
    await controller.submitInput('/quit');
    await runPromise;
    expect(host.rawStream.slice(beforeQuit)).toContain(SHOW_CURSOR);
    expect(controller.osc.cursorHidden).toBe(false);
  });

  test('background task & active swarm defer OSC 7501 done, keep Stop when draft empty, switch to Send on typing for steering (#90), emit done & unload oma-swarm-fx on completion', async () => {
    const tmp = makeTempDir();
    const brainRoot = join(tmp, 'brain');
    const sessionId = 'sess-bg-swarm';
    const swarmDir = join(brainRoot, sessionId, '.system_generated', 'swarm');

    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 900_000;
    let promptCount = 0;
    const receivedPrompts: string[] = [];
    let cancelCount = 0;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptCount += 1;
        const blocks = (msg.params?.['prompt'] as Array<{ type?: string; text?: string }> | undefined) ?? [];
        const text = blocks.find(b => b.type === 'text')?.text ?? '';
        receivedPrompts.push(text);

        if (promptCount === 1) {
          // Turn 1: launch a detached background run_command and immediately end_turn
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-bg-cmd',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'Run background build',
                args: { CommandLine: 'bun run build.ts', WaitMsBeforeAsync: 500 },
                rawOutput: { output: 'Command is running in the background. TaskId: bg-task-42' },
              },
            },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started in background.' } },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptCount === 2) {
          // Turn 2: standard ACP `manage_task` tool_call with `title` + `rawInput` (no `name`) finishes bg-task-42
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-manage-kill',
                title: 'manage_task',
                status: 'completed',
                rawInput: { Action: 'kill', TaskId: 'bg-task-42' },
                rawOutput: { output: 'Task bg-task-42 killed.' },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else {
          // Turn 3+: steering message during active swarm
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Forwarded steering context to swarm.' } },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.method === 'session/cancel') {
        cancelCount += 1;
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainRoot,
      swarmPollIntervalMs: 30,
      backgroundDoneGraceMs: 25,
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // --- Part A: Detached background task keeps Stop button & suppresses premature OSC 7501 done ---
    const oscLenBeforeBg = host.osc7501.length;
    await controller.submitInput('Start background server');
    await waitFor(() => !controller.store.getState().isStreaming && promptCount === 1);

    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    expect(controller.store.isBusy).toBe(true);
    const oscAfterBgPrompt = host.osc7501.slice(oscLenBeforeBg);
    expect(oscAfterBgPrompt.some(s => s.startsWith('state=working'))).toBe(true);
    expect(oscAfterBgPrompt.some(s => s.startsWith('state=done'))).toBe(false);

    // Empty draft -> bottom action button is Stop (`interrupt`), editor placeholder shows muted bg hint
    let current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.stop')).toBe(true);
    expect(current.has('dock.composer.bar.send')).toBe(false);
    expect(JSON.stringify(current.get(EDITOR_NODE_ID)?.p['placeholder'])).toContain('Background task running');

    // Typing steering text while background task runs -> button switches to Send (`submit`) & Enter sends prompt!
    host.input.emit('Please stop the server now');
    await waitFor(() => controller.store.draft.text === 'Please stop the server now');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.send')).toBe(true);
    expect(current.has('dock.composer.bar.stop')).toBe(false);

    host.input.emit('\r');
    await waitFor(() => promptCount === 2 && !controller.store.getState().isStreaming);
    expect(receivedPrompts[1]).toBe('Please stop the server now');
    expect(controller.store.hasActiveBackgroundTasks()).toBe(false);
    expect(host.osc7501.slice(oscLenBeforeBg).some(s => s.startsWith('state=done'))).toBe(true);
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.send')).toBe(true);
    expect(current.has('dock.composer.bar.stop')).toBe(false);

    // --- Part B: Swarm becomes active via live board directory creation -> oma-swarm-fx, HUD bee left of jobs, smart Stop/Send steering (#90), auto-done & stylesheet unload ---
    const oscLenBeforeSwarm = host.osc7501.length;
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: sessionId, created_at: '2026-11-21T01:00:00Z' }),
      'utf8'
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Live Bee Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          'worker-bee': { role: 'worker', phase: 'RUNNING', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker-bee Go!', time: '2026-11-21 01:00:01', kind: 'brief' })}\n`,
      'utf8'
    );

    await waitFor(() => controller.store.isSwarmWorking === true);

    // Orbiting bee CSS remains intact while `oma.swarm.fx` node & stylesheet are temporarily hidden;
    // HUD bee capsule and active swarm composer controls remain mounted.
    expect(SWARM_BEE_EFFECT_CSS).toContain('@keyframes oma-bee-orbit');
    expect(SWARM_BEE_EFFECT_CSS).not.toContain('oma-swarm-glow');
    const fx2Msg = host.tspMessages.filter(m => m.verb === 's' && m.body['name'] === 'oma-swarm-fx').pop();
    expect(fx2Msg).toBeUndefined();
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.swarm-fx')).toBe(false);
    expect(current.has('dock.hud.running.agents.bee')).toBe(true);
    expect(current.get('dock.hud.running.agents.bee')?.p['role']).toBe('oma.bee.hud');
    expect(current.has('dock.composer.bar.stop')).toBe(true);
    expect(current.has('dock.composer.bar.send')).toBe(false);
    expect(JSON.stringify(current.get(EDITOR_NODE_ID)?.p['placeholder'])).toContain('Swarm running');
    expect(JSON.stringify(current.get(EDITOR_NODE_ID)?.p['placeholder'])).toContain('worker-bee');

    // Adding more active swarm members dynamically increases orbiting bee count (2 -> 5)!
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Live Bee Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          'worker-bee': { role: 'worker', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon', killed: false },
          'worker-2': { role: 'worker', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon', killed: false },
          'worker-3': { role: 'worker', phase: 'RUNNING', wake_mode: 'working', applied_model: 'gemini-4-neon', killed: false },
          monitor: { role: 'worker', phase: 'RUNNING', wake_mode: 'anything', applied_model: 'gemini-4-neon', killed: false },
          retired: { role: 'worker', phase: 'KILLED', killed: true, applied_model: 'gemini-4-neon' },
        },
      }),
      'utf8'
    );
    await waitFor(() => controller.store.getState().swarmSnapshot?.counts.activeMembers === 5);
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.swarm-fx')).toBe(false);
    expect(
      host.tspMessages.filter(m => m.verb === 's' && m.body['name'] === 'oma-swarm-fx')
    ).toHaveLength(0);

    // Steering during active swarm (`!isStreaming && isSwarmWorking`): typing switches Stop -> Send & Enter succeeds!
    host.input.emit('Add extra unit test');
    await waitFor(() => controller.store.draft.text === 'Add extra unit test');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.send')).toBe(true);
    expect(current.has('dock.composer.bar.stop')).toBe(false);

    host.input.emit('\r');
    await waitFor(() => promptCount === 3 && !controller.store.getState().isStreaming);
    expect(receivedPrompts[2]).toBe('Add extra unit test');

    // Because swarm is STILL working after Turn 3 ended, OSC 7501 MUST NOT emit `state=done` yet & empty draft returns to Stop!
    expect(host.osc7501.slice(oscLenBeforeSwarm)).not.toContain('state=done');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.stop')).toBe(true);
    expect(current.has('dock.composer.bar.send')).toBe(false);

    // Clicking Stop / pressing Esc during background swarm sends `session/cancel`
    host.input.emit('\x1b');
    await waitFor(() => cancelCount >= 1);

    // When all swarm workers transition to `waiting` + post `[done]` (and workers retired leaving 2 active members):
    // - Swarm workers finishing on their own MUST NOT emit a spurious OSC 7501 `state=done`
    //   before the coordinator emits a user-facing reply (avoids false finish notifications on
    //   worker pauses, subtask handoffs, or monitor checks!)
    // - bottom button switches back to Send!
    // - because swarm is no longer actively running (`isSwarmWorking === false`), perimeter bee animation unmounts & unloads `oma-swarm-fx`!
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Live Bee Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          monitor: { role: 'worker', phase: 'RUNNING', wake_mode: 'anything', applied_model: 'gemini-4-neon', killed: false },
          'worker-bee': { role: 'worker', phase: 'KILLED', killed: true, applied_model: 'gemini-4-neon' },
        },
      }),
      'utf8'
    );
    appendFileSync(
      join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 2, agent: 'worker-bee', text: '@coordinator [done] All finished!', time: '2026-11-21 01:02:00' })}\n`,
      'utf8'
    );

    await waitFor(() => controller.store.isSwarmWorking === false);
    await Bun.sleep(60);
    expect(host.osc7501.slice(oscLenBeforeSwarm)).not.toContain('state=done');

    // Once the coordinator actually posts its user-facing final reply via ACP, OSC 7501 `state=done` fires cleanly
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'All swarm tasks finished and verified!' },
        },
      },
    });
    await waitFor(() =>
      host.osc7501
        .slice(oscLenBeforeSwarm)
        .some(s => s === 'state=done' || s.startsWith('state=done:')),
    );

    current = replayCurrentWireNodes();
    // Orbiting bee FX stays hidden while static HUD bee stays and Stop switches back to Send
    expect(current.has('dock.composer.swarm-fx')).toBe(false);
    expect(
      host.tspMessages.filter(m => m.verb === 's' && m.body['name'] === 'oma-swarm-fx')
    ).toHaveLength(0);
    expect(current.has('dock.hud.running.agents.bee')).toBe(true);
    expect(current.has('dock.composer.bar.send')).toBe(true);
    expect(current.has('dock.composer.bar.stop')).toBe(false);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
    expect(controller.isSwarmWatcherActive).toBe(false);
  });

  test('bottom status bar telemetry: mode semantic colors & click cycle, git branch/dirty/ahead-behind & non-git hide, live->calibrated TPS, cumulative tokens & cache hit + /context click, NO cache countdown, /new clear', async () => {
    const tmp = makeTempDir();
    const brainRoot = join(tmp, 'brain');
    const resumedSessionId = 'sess-bar-resumed';
    const freshSessionId = 'sess-bar-fresh';

    // Pre-populate historical agy transcript.jsonl for the resumed session:
    // Total input = 150,000 + 850,000 = 1,000,000 (cache hit = 85%), output = 10,000
    const resumedLogsDir = join(brainRoot, resumedSessionId, '.system_generated', 'logs');
    mkdirSync(resumedLogsDir, { recursive: true });
    const resumedTranscriptPath = join(resumedLogsDir, 'transcript.jsonl');
    writeFileSync(
      resumedTranscriptPath,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 100_000,
          cache_read_tokens: 400_000,
          output_tokens: 4_000,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 50_000,
          cache_read_tokens: 450_000,
          output_tokens: 6_000,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 500_000;
    let currentMode = 'default';
    let gitIsRepo = true;
    const releasePromptEnd = Promise.withResolvers<void>();

    const mockGitExec: GitExecFn = async () => {
      if (!gitIsRepo) {
        return { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
      }
      return {
        exitCode: 0,
        stdout: [
          '# branch.oid 1234567890abcdef',
          '# branch.head feat/status-bar',
          '# branch.upstream origin/feat/status-bar',
          '# branch.ab +2 -1',
          '1 M. N... 100644 100644 100644 aaa bbb src/a.ts',
          '1 .M N... 100644 100644 100644 aaa bbb src/b.ts',
          '? untracked.txt',
        ].join('\n'),
      };
    };

    const makeConfigWithMode = (modeVal: string) =>
      DEFAULT_CONFIG_OPTIONS.map(opt =>
        opt.id === 'mode' ? { ...opt, currentValue: modeVal } : opt
      );

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/load') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: resumedSessionId,
            configOptions: makeConfigWithMode(currentMode),
          },
        });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: freshSessionId,
            configOptions: makeConfigWithMode('default'),
          },
        });
      } else if (msg.method === 'session/set_config_option') {
        const configId = String(msg.params?.['configId'] ?? '');
        const value = String(msg.params?.['value'] ?? '');
        if (configId === 'mode') {
          currentMode = value;
        }
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { configOptions: makeConfigWithMode(currentMode) },
        });
      } else if (msg.method === 'session/prompt') {
        const sid = String(msg.params?.['sessionId'] ?? resumedSessionId);
        // Emit streamed chunks across clock ticks so sliding-window live TPS activates
        queueMicrotask(() => {
          clock += 200;
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Analyzing telemetry bar layout carefully... ' },
              },
            },
          });
          clock += 300;
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'Here is a detailed streaming answer with enough tokens to drive live TPS display.',
                },
              },
            },
          });
        });

        void releasePromptEnd.promise.then(() => {
          // Total turn duration = 2000ms (200 + 300 + 1500)
          clock += 1500;
          // Append authoritative PLANNER_RESPONSE: +50k uncached, +150k cache read, +500 output -> 500 / 2.0s = 250/s
          appendFileSync(
            resumedTranscriptPath,
            `${JSON.stringify({
              type: 'PLANNER_RESPONSE',
              input_tokens: 50_000,
              cache_read_tokens: 150_000,
              output_tokens: 500,
            })}\n`,
            'utf8'
          );
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        if (msg.params?.['sessionId'] === freshSessionId) {
          h.crash(0);
        }
      }
    });

    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs(['--resume', resumedSessionId]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainRoot,
      gitExec: mockGitExec,
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Resumed session immediately loads historical tokens + cache hit rate + git branch status
    await waitFor(
      () =>
        controller.store.getState().sessionMetrics?.totalInputTokens === 1_000_000 &&
        controller.store.getState().gitStatus?.branch === 'feat/status-bar'
    );
    await waitFor(() => {
      const nodes = replayCurrentWireNodes();
      return (
        nodes.has('dock.composer.bar.extras.tokens') &&
        nodes.has('dock.composer.bar.extras.git')
      );
    });

    let current = replayCurrentWireNodes();

    // 1a. Mode renders solely in the top `omp.composer.mode` tab (never duplicated in bottom extras) and starts as `default` -> muted + shield
    expect(current.has('dock.composer.bar.extras.mode')).toBe(false);
    expect(current.get('dock.composer.line.mode')?.p['role']).toBe('omp.composer.mode');
    expect(current.get('dock.composer.line.mode')?.p['tone']).toBe('muted');
    expect(current.get('dock.composer.line.mode.icon')?.p['name']).toBe('shield');
    expect(current.get('dock.composer.line.mode.label')?.p['text']).toBe('Default');

    // 1b. Git segment shows branch + dirty `*` + ahead/behind + hovercard
    const gitSeg = current.get('dock.composer.bar.extras.git');
    expect(gitSeg?.p['icon']).toBe('git-branch');
    expect(gitSeg?.p['priority']).toBe(3);
    expect(gitSeg?.p['min']).toEqual({ w: '10ch' });
    expect(gitSeg?.p['spans']).toEqual([
      { t: 'feat/status-bar', s: 'muted' },
      { t: '*', s: 'warning' },
      { t: ' ↑2', s: 'info' },
      { t: ' ↓1', s: 'warning' },
    ]);
    expect(gitSeg?.p['hovercard']).toBeDefined();
    expect(String(gitSeg?.p['title'] ?? '')).toContain('feat/status-bar');

    // 1c. Tokens segment shows `↑1M(85%) ↓10k` on right side with hovercard (no `num` token overriding semantic colors)
    const tokensSeg = current.get('dock.composer.bar.extras.tokens');
    expect(tokensSeg?.p['side']).toBe('right');
    expect(tokensSeg?.p['priority']).toBe(7);
    expect(tokensSeg?.p['icon']).toBe('tokens');
    expect(tokensSeg?.p['spans']).toEqual([
      { t: '↑1M', s: 'info' },
      { t: '(85%)', s: 'success' },
      { t: ' ↓10k', s: 'warning' },
    ]);
    expect(tokensSeg?.p['hovercard']).toBeDefined();

    // 1d. Explicitly verify NO 5-minute cache countdown segment exists
    const extrasChildren = [...current.keys()].filter(id =>
      id.startsWith('dock.composer.bar.extras.')
    );
    expect(
      extrasChildren.some(id => /cache|ttl|countdown/i.test(id))
    ).toBe(false);

    // 2. Click top `omp.composer.mode` tab to cycle through accept-edits (warning) -> auto (success) -> plan (info + plan icon)
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.line.mode',
      act: 'mode.cycle',
    });
    await waitFor(() => controller.store.getState().controls.currentModeId === 'accept-edits');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.extras.mode')).toBe(false);
    expect(current.get('dock.composer.line.mode')?.p['tone']).toBe('warning');
    expect(current.get('dock.composer.line.mode.icon')?.p['name']).toBe('shield');
    expect(current.get('dock.composer.line.mode.label')?.p['text']).toBe('Accept Edits');

    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.line.mode',
      act: 'mode.cycle',
    });
    await waitFor(() => controller.store.getState().controls.currentModeId === 'auto');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.extras.mode')).toBe(false);
    expect(current.get('dock.composer.line.mode')?.p['tone']).toBe('success');
    expect(current.get('dock.composer.line.mode.icon')?.p['name']).toBe('shield');
    expect(current.get('dock.composer.line.mode.label')?.p['text']).toBe('Auto');

    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.line.mode',
      act: 'mode.cycle',
    });
    await waitFor(() => controller.store.getState().controls.currentModeId === 'plan');
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.extras.mode')).toBe(false);
    expect(current.get('dock.composer.line.mode')?.p['tone']).toBe('info');
    expect(current.get('dock.composer.line.mode.icon')?.p['name']).toBe('plan');
    expect(current.get('dock.composer.line.mode.label')?.p['text']).toBe('Plan');

    // 3. Click `tokens` segment -> opens `/context` info overlay, then Esc closes it
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.bar.extras.tokens',
      act: 'status.context',
    });
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'context');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().infoOverlay === null);

    // 4. Streaming turn: live TPS lights up (`info`), then after end_turn calibrates from transcript (`250 tok/s`) & dims (`muted`), and tokens increment!
    await controller.submitInput('Show live TPS and calibrate');
    await waitFor(
      () =>
        controller.store.getState().sessionMetrics?.isStreamingTps === true &&
        (controller.store.getState().sessionMetrics?.currentTps ?? 0) > 0
    );
    await waitFor(() => {
      const tps = replayCurrentWireNodes().get('dock.composer.bar.extras.tps');
      return Boolean(tps && tps.p['tone'] === 'info');
    });
    current = replayCurrentWireNodes();
    const liveTpsSeg = current.get('dock.composer.bar.extras.tps');
    expect(liveTpsSeg?.p['side']).toBe('right');
    expect(liveTpsSeg?.p['priority']).toBe(5);
    expect(liveTpsSeg?.p['icon']).toBe('bolt');
    expect(liveTpsSeg?.p['tone']).toBe('info');
    expect(JSON.stringify(liveTpsSeg?.p['spans'])).toContain('"s":"info"');
    expect(JSON.stringify(liveTpsSeg?.p['spans'])).toContain(' tok/s');

    // Switch git mock to non-git before turn finishes (after >1500ms clock advance inside prompt) to verify non-git auto-hides
    gitIsRepo = false;
    releasePromptEnd.resolve();

    await waitFor(
      () =>
        !controller.store.getState().isStreaming &&
        controller.store.getState().sessionMetrics?.totalInputTokens === 1_200_000 &&
        controller.store.getState().sessionMetrics?.isStreamingTps === false &&
        controller.store.getState().gitStatus === null
    );
    await waitFor(() => {
      const nodes = replayCurrentWireNodes();
      const tps = nodes.get('dock.composer.bar.extras.tps');
      const tok = nodes.get('dock.composer.bar.extras.tokens');
      return (
        !nodes.has('dock.composer.bar.extras.git') &&
        tps?.p['tone'] === 'muted' &&
        JSON.stringify(tps?.p['spans'] ?? '').includes('250 tok/s') &&
        JSON.stringify(tok?.p['spans'] ?? '').includes('↑1.2M')
      );
    });
    current = replayCurrentWireNodes();
    expect(current.has('dock.composer.bar.extras.git')).toBe(false);
    expect(current.get('dock.composer.bar.extras.tps')?.p['spans']).toEqual([
      { t: '250 tok/s', s: 'muted' },
    ]);
    expect(current.get('dock.composer.bar.extras.tokens')?.p['spans']).toEqual([
      { t: '↑1.2M', s: 'info' },
      { t: '(83%)', s: 'success' },
      { t: ' ↓10.5k', s: 'warning' },
    ]);

    // Still zero cache countdown segments anywhere in extras
    const postTurnExtras = [...current.keys()].filter(id =>
      id.startsWith('dock.composer.bar.extras.')
    );
    expect(postTurnExtras.some(id => /cache|ttl|countdown/i.test(id))).toBe(false);

    // 5. `/new` clears sessionMetrics and hides `tps` & `tokens` segments
    await controller.submitInput('/new');
    await waitFor(() => controller.store.getState().sessionId === freshSessionId);
    expect(controller.store.getState().sessionMetrics).toBeNull();
    await waitFor(() => {
      const nodes = replayCurrentWireNodes();
      return (
        !nodes.has('dock.composer.bar.extras.tps') &&
        !nodes.has('dock.composer.bar.extras.tokens')
      );
    });

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('OSC 7501 state=done timing regression (#112): renderNow/settle precedes done, coordinator summarizing defers done, and late quiet-window chunks reset debounce', async () => {
    const tmp = makeTempDir();
    const brainRoot = join(tmp, 'brain');
    const sessionId = 'sess-done-timing';
    const swarmDir = join(brainRoot, sessionId, '.system_generated', 'swarm');

    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Synchronous final answer text.' },
            },
          },
        });
        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainRoot,
      swarmPollIntervalMs: 25,
      backgroundDoneGraceMs: 80,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // --- Case 1: Synchronous turn renders & settles final reply BEFORE emitting OSC 7501 state=done ---
    const streamBeforeTurn = host.rawStream.length;
    await controller.submitInput('Reply synchronously');
    await waitFor(() => host.rawStream.slice(streamBeforeTurn).includes('state=done'));

    const turnStream = host.rawStream.slice(streamBeforeTurn);
    const replyIdx = turnStream.indexOf('Synchronous final answer text.');
    const settleIdx = turnStream.indexOf('["settle","main.t0-');
    const doneIdx = turnStream.indexOf('\x1b]7501;state=done');
    expect(replyIdx).toBeGreaterThanOrEqual(0);
    expect(settleIdx).toBeGreaterThan(replyIdx);
    expect(doneIdx).toBeGreaterThan(settleIdx);

    // --- Case 2: Last swarm worker turns waiting while coordinator is still working -> MUST NOT emit state=done prematurely ---
    const oscLenBeforeSwarm = host.osc7501.length;
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: sessionId, created_at: '2026-11-22T00:00:00Z' }),
      'utf8'
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Timing Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          worker: { role: 'worker', phase: 'RUNNING', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '@worker Go', time: '2026-11-22 00:00:01' })}\n`,
      'utf8'
    );
    await waitFor(() => controller.store.isSwarmWorking === true);

    // Worker finishes (waiting), coordinator wakes up to synthesize summary (`working`, no wake_mode)
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Timing Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', applied_model: 'gemini-4-neon', killed: false },
          worker: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    await waitFor(
      () =>
        controller.store.isSwarmWorking === false &&
        controller.store.getState().swarmSnapshot?.memberByName['coordinator']?.status === 'working'
    );

    // Wait longer than backgroundDoneGraceMs (80ms) while coordinator is still working -> still NO state=done!
    await Bun.sleep(140);
    expect(host.osc7501.slice(oscLenBeforeSwarm)).not.toContain('state=done');

    // Now coordinator transitions to waiting WITHOUT having sent any user-facing reply ->
    // MUST NOT emit spurious state=done (e.g. worker pause / monitor wake-sleep cycle)
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Timing Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          worker: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    await waitFor(
      () => controller.store.getState().swarmSnapshot?.memberByName['coordinator']?.status === 'waiting'
    );
    await Bun.sleep(140);
    expect(host.osc7501.slice(oscLenBeforeSwarm)).not.toContain('state=done');

    // --- Case 3: Coordinator emits user-facing summary via ACP after workers finish -> renders BEFORE state=done ---
    const oscLenBeforeLate = host.osc7501.length;
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Timing Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          worker: { role: 'worker', phase: 'RUNNING', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    await waitFor(() => controller.store.isSwarmWorking === true);

    // All members go waiting (worker finished its subtask) -> still NO premature state=done!
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Timing Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
          worker: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', applied_model: 'gemini-4-neon', killed: false },
        },
      }),
      'utf8'
    );
    await waitFor(() => controller.store.isSwarmWorking === false);

    // Wait longer than backgroundDoneGraceMs -> still NO state=done until coordinator actually replies
    await Bun.sleep(120);
    expect(host.osc7501.slice(oscLenBeforeLate)).not.toContain('state=done');

    // Coordinator wakes up and emits user-facing summary via ACP -> debounce waits then fires state=done STRICTLY AFTER render
    const streamBeforeLateChunk = host.rawStream.length;
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Late coordinator summary rendered first!' },
        },
      },
    });

    await Bun.sleep(40);
    expect(host.osc7501.slice(oscLenBeforeLate)).not.toContain('state=done');

    // Once quiet window after chunk completes, state=done fires STRICTLY AFTER the late summary is rendered
    await waitFor(() =>
      host.osc7501
        .slice(oscLenBeforeLate)
        .some(s => s === 'state=done' || s.startsWith('state=done:')),
    );
    const lateStream = host.rawStream.slice(streamBeforeLateChunk);
    const lateTextIdx = lateStream.indexOf('Late coordinator summary rendered first!');
    const lateDoneIdx = lateStream.indexOf('\x1b]7501;state=done');
    expect(lateTextIdx).toBeGreaterThanOrEqual(0);
    expect(lateDoneIdx).toBeGreaterThan(lateTextIdx);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('clicking bottom git status segment (status.git) and /git open omp.app.git fullscreen UI with diff, stage/unstage, commit, and clean HEAD view', async () => {
    const tmp = makeTempDir();
    const repoDir = join(tmp, 'repo');
    mkdirSync(join(repoDir, 'src'), { recursive: true });

    const runGit = (args: string[]) => {
      const res = Bun.spawnSync(['git', ...args], {
        cwd: repoDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString('utf8')}`);
      }
      return res.stdout.toString('utf8');
    };

    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.name', 'OMA Tester']);
    runGit(['config', 'user.email', 'tester@oma.local']);
    writeFileSync(join(repoDir, 'src', 'hello.ts'), 'export const greeting = "hello";\n', 'utf8');
    runGit(['add', '.']);
    runGit(['commit', '-m', 'Initial commit']);

    // Modify tracked file so working tree is dirty
    writeFileSync(
      join(repoDir, 'src', 'hello.ts'),
      'export const greeting = "hello world";\nexport const version = 2;\n',
      'utf8'
    );

    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();
    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-git-ui', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: repoDir,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: join(tmp, 'brain'),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (node: WireNode): void => {
        nodes.set(node.id, { k: node.k, p: { ...(node.p ?? {}) } });
        if (Array.isArray(node.c)) {
          for (const child of node.c) {
            addSubtree(child);
          }
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const findDiffNode = (
      nodes: Map<string, { k: string; p: Record<string, unknown> }>
    ): { k: string; p: Record<string, unknown> } | undefined => {
      for (const [id, node] of nodes) {
        if (id.startsWith('layer.git.app.main.diff-')) return node;
      }
      return undefined;
    };

    // 1. Bottom composer git segment is rendered with clickable `status.git` action
    await waitFor(() => {
      const gitSeg = replayNodes().get('dock.composer.bar.extras.git');
      const spansJson = JSON.stringify(gitSeg?.p?.['spans'] ?? '');
      return Boolean(gitSeg && spansJson.includes('"main"') && spansJson.includes('"*"'));
    });
    const gitSeg = replayNodes().get('dock.composer.bar.extras.git');
    expect(gitSeg?.p?.['actions']).toEqual({ click: 'status.git' });

    // 2. Clicking bottom git segment opens fullscreen `omp.app.git` overlay
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.bar.extras.git',
      act: 'status.git',
    });
    await waitFor(() => {
      const g = controller.store.getState().gitOverlay;
      return Boolean(
        g &&
          !g.loading &&
          g.snapshot?.branch === 'main' &&
          g.snapshot.unstaged.length === 1 &&
          g.diff &&
          !g.diffLoading
      );
    });

    await waitFor(() => {
      const nodes = replayNodes();
      return nodes.has('layer.git') && Boolean(findDiffNode(nodes));
    });
    let nodes = replayNodes();
    expect(nodes.get('layer.git')?.p?.['size']).toBe('full');
    expect(nodes.get('layer.git')?.p?.['role']).toBe('oma.overlay.git');
    expect(nodes.get('layer.git.app')?.k).toBe('row');
    expect(nodes.get('layer.git.app')?.p?.['role']).toBe('omp.app.git');
    expect(nodes.get('layer.git.app.main.bar.tools.views')?.p?.['variant']).toBe('segmented');
    expect(nodes.get('layer.git.app.side.head.style')?.p?.['variant']).toBe('segmented');
    expect(nodes.get('layer.git.app.main.bar.tools.nav.prev')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.main.bar.tools.nav.next')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.main.bar.tools.whitespace')?.p?.['role']).toBe('omp.app.ibtn');
    expect(nodes.get('layer.git.app.main.bar.tools.whitespace')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.main.bar.tools.whitespace')?.p?.['icon']).toBe('type');
    expect(nodes.get('layer.git.app.main.bar.tools.wrap')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.main.bar.tools.refresh')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.main.bar.tools.close')?.p?.['variant']).toBe('quiet');
    expect(nodes.get('layer.git.app.side.changes.unstaged-head.acts.stage-all')?.p?.['variant']).toBe('quiet');

    // Unfocused filter, commit summary, and commit body render clean <text> previews until focused
    expect(nodes.get('layer.git.app.side.filter')?.p?.['role']).toBe('omp.app.git.field');
    expect(nodes.get('layer.git.app.side.filter.display')?.k).toBe('text');
    expect(nodes.get('layer.git.app.side.filter.input')).toBeUndefined();
    expect(nodes.get('layer.git.app.side.commit.summary')?.k).toBe('text');
    expect(nodes.get('layer.git.app.side.commit.summary')?.p?.['role']).toBe('omp.app.git.summary');
    expect(nodes.get('layer.git.app.side.commit.summary.input')).toBeUndefined();
    expect(nodes.get('layer.git.app.side.commit.body')?.k).toBe('text');
    expect(nodes.get('layer.git.app.side.commit.body')?.p?.['role']).toBe('omp.app.git.body');

    const diffNode = findDiffNode(nodes);
    expect(diffNode?.p?.['role']).toBe('omp.app.git.diff');
    expect(diffNode?.p?.['mode']).toBe('split');
    expect(String(diffNode?.p?.['text'] ?? '')).toContain('hello world');

    // Focus transitions mount `.on` WITHOUT `.sf-act` (`actions`) and switch to full-width <input>/<editor>
    host.input.emit('/');
    await waitFor(() => replayNodes().get('layer.git.app.side.filter')?.p?.['role'] === 'omp.app.git.field.on');
    expect(replayNodes().get('layer.git.app.side.filter')?.p?.['actions']).toBeUndefined();
    expect(replayNodes().get('layer.git.app.side.filter.input')?.k).toBe('input');
    expect(replayNodes().get('layer.git.app.side.filter.input')?.p?.['sendable']).toBe(false);
    expect(controller.store.getDesiredSurfaceFocus()).toBe(GIT_FILTER_NODE_ID);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().gitOverlay?.focusedField === null);

    host.input.emit('c');
    await waitFor(() => replayNodes().get('layer.git.app.side.commit.summary')?.p?.['role'] === 'omp.app.git.summary.on');
    expect(replayNodes().get('layer.git.app.side.commit.summary')?.k).toBe('row');
    expect(replayNodes().get('layer.git.app.side.commit.summary')?.p?.['actions']).toBeUndefined();
    expect(replayNodes().get('layer.git.app.side.commit.summary.input')?.k).toBe('input');
    expect(replayNodes().get('layer.git.app.side.commit.summary.input')?.p?.['sendable']).toBe(false);
    expect(replayNodes().get('layer.git.app.side.commit.summary.left')?.k).toBe('text');
    expect(controller.store.getDesiredSurfaceFocus()).toBe('layer.git.app.side.commit.summary.input');
    host.input.emit('\t');
    await waitFor(() => replayNodes().get('layer.git.app.side.commit.body')?.p?.['role'] === 'omp.app.git.body.on');
    expect(replayNodes().get('layer.git.app.side.commit.body')?.k).toBe('editor');
    expect(replayNodes().get('layer.git.app.side.commit.body')?.p?.['actions']).toBeUndefined();
    expect(replayNodes().get('layer.git.app.side.commit.body')?.p?.['sendable']).toBe(false);
    expect(replayNodes().get('layer.git.app.side.commit.body')?.p?.['maxLines']).toBe(5);
    expect(controller.store.getDesiredSurfaceFocus()).toBe('layer.git.app.side.commit.body');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().gitOverlay?.focusedField === null);

    // Ignore-whitespace toggle (`b`) updates button state & state.ignoreWhitespace
    host.input.emit('b');
    await waitFor(() => controller.store.getState().gitOverlay?.ignoreWhitespace === true);
    expect(replayNodes().get('layer.git.app.main.bar.tools.whitespace')?.p?.['role']).toBe('omp.app.ibtn.set');
    expect(replayNodes().get('layer.git.app.main.bar.tools.whitespace')?.p?.['on']).toBe(true);

    // Narrow viewport resize switches to vertical `omp.app.git-narrow` (hiding whitespace/wrap like omp) and wide resize restores `omp.app.git`
    host.input.emitTspEvent({ ev: 'resize', cols: 88, rows: 40 });
    await waitFor(() => replayNodes().get('layer.git.app')?.p?.['role'] === 'omp.app.git-narrow');
    expect(replayNodes().get('layer.git.app')?.k).toBe('col');
    expect(replayNodes().get('layer.git.app.main.bar.tools.whitespace')).toBeUndefined();
    expect(replayNodes().get('layer.git.app.main.bar.tools.wrap')).toBeUndefined();
    host.input.emitTspEvent({ ev: 'resize', cols: 120, rows: 40 });
    await waitFor(() => replayNodes().get('layer.git.app')?.p?.['role'] === 'omp.app.git');
    expect(replayNodes().get('layer.git.app')?.k).toBe('row');
    expect(replayNodes().get('layer.git.app.main.bar.tools.whitespace')).toBeDefined();

    // 3. View mode switching (`inline`, `split`) and sidebar style (`tree`)
    host.input.emitTspEvent({
      ev: 'select',
      sf: 'oma',
      id: 'layer.git.app.main.bar.tools.views',
      item: 'inline',
    });
    await waitFor(() => findDiffNode(replayNodes())?.p?.['mode'] === 'unified');

    host.input.emitTspEvent({
      ev: 'select',
      sf: 'oma',
      id: 'layer.git.app.side.head.style',
      item: 'tree',
    });
    await waitFor(() => controller.store.getState().gitOverlay?.sidebarStyle === 'tree');

    // 4. Stage file via `s` hotkey, commit via Commit form, and verify Clean Tree HEAD commit view
    host.input.emit('s');
    await waitFor(
      () =>
        controller.store.getState().gitOverlay?.snapshot?.staged.length === 1 &&
        controller.store.getState().gitOverlay?.snapshot?.unstaged.length === 0
    );

    controller.store.setGitCommitSummary('feat: update greeting');
    controller.scheduler.renderNow();
    await waitFor(
      () =>
        replayNodes().get('layer.git.app.side.commit.foot.commit-btn')?.p?.['disabled'] === false
    );
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'layer.git.app.side.commit.foot.commit-btn',
      act: 'git.commit',
    });
    await waitFor(() => {
      const g = controller.store.getState().gitOverlay;
      return Boolean(
        g &&
          !g.busy &&
          g.snapshot?.clean === true &&
          g.snapshot.headCommit?.subject === 'feat: update greeting'
      );
    });
    await waitFor(() => replayNodes().has('layer.git.app.side.head'));
    nodes = replayNodes();
    expect(nodes.get('layer.git.app.side.head')?.p?.['role']).toBe('omp.app.git.commit-info');
    expect(controller.store.getState().gitStatus?.isDirty).toBe(false);

    // 5. Esc closes Git overlay and restores composer editor focus
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().gitOverlay === null);
    expect(controller.store.getDesiredSurfaceFocus()).toBe(EDITOR_NODE_ID);

    // 6. `/git` slash command opens the same Git overlay and `q` closes it
    await controller.submitInput('/git');
    await waitFor(() => {
      const g = controller.store.getState().gitOverlay;
      return Boolean(g && !g.loading && g.snapshot?.headCommit?.subject === 'feat: update greeting');
    });
    host.input.emit('q');
    await waitFor(() => controller.store.getState().gitOverlay === null);

    // 7. zh-CN locale localizes all tabs, section headings, empty labels, and buttons
    controller.store.setLocalePreference('zh-CN');
    await controller.submitInput('/git');
    await waitFor(() => {
      const g = controller.store.getState().gitOverlay;
      return Boolean(g && !g.loading && replayNodes().has('layer.git.app.main.bar.tools.views'));
    });
    const zhNodes = replayNodes();
    const viewItems = zhNodes.get('layer.git.app.main.bar.tools.views')?.p?.['items'] as Array<{
      id: string;
      label: string;
    }>;
    expect(viewItems.map(i => `${i.id}:${i.label}`)).toEqual(['file:文件', 'split:分栏', 'inline:内联']);
    const styleItems = zhNodes.get('layer.git.app.side.files-head.style')?.p?.['items'] as Array<{
      id: string;
      label: string;
    }>;
    expect(styleItems.map(i => `${i.id}:${i.label}`)).toEqual(['path:路径', 'tree:目录树']);
    expect(String(zhNodes.get('layer.git.app.main.bar.tools.whitespace')?.p?.['title'] ?? '')).toContain(
      '忽略空格变更'
    );
    host.input.emit('q');
    await waitFor(() => controller.store.getState().gitOverlay === null);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('elicitation/create (ask_question): advertises clientCapabilities.elicitation.form, pairs qN + qN_other into Other inputs, supports back/next/skip/arrows/custom write-in', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let initClientCaps: Record<string, unknown> | undefined;
    let promptCount = 0;
    let activePromptId: string | number | undefined;
    const elicitationReplies: RpcEnvelope[] = [];

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        initClientCaps = msg.params?.['clientCapabilities'] as Record<string, unknown> | undefined;
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-ask-q', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptCount += 1;
        activePromptId = msg.id;
        if (promptCount === 1) {
          h.send({
            jsonrpc: '2.0',
            id: 'elic-multi-1',
            method: 'elicitation/create',
            params: {
              sessionId: 'sess-ask-q',
              mode: 'form',
              message: 'Clarify deployment choices',
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: 'Repository visibility?',
                    oneOf: [
                      { const: 'public', title: 'Public' },
                      { const: 'private', title: 'Private' },
                    ],
                  },
                  q1_other: {
                    type: 'string',
                    title: 'Other visibility notes',
                  },
                  q2: {
                    type: 'array',
                    title: 'Features to include?',
                    items: {
                      type: 'string',
                      oneOf: [
                        { const: 'installer', title: 'Install script' },
                        { const: 'updater', title: 'Self updater' },
                      ],
                    },
                  },
                  q2_other: {
                    type: 'string',
                    description: 'Extra feature',
                  },
                },
                required: ['q1'],
              },
            },
          });
        } else {
          h.send({
            jsonrpc: '2.0',
            id: 'elic-other-2',
            method: 'elicitation/create',
            params: {
              sessionId: 'sess-ask-q',
              mode: 'form',
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: 'Pick target',
                    enum: ['win', 'linux'],
                  },
                  q1_other: {
                    type: 'string',
                    description: 'Custom target',
                  },
                },
              },
            },
          });
        }
      } else if ((msg.id === 'elic-multi-1' || msg.id === 'elic-other-2') && msg.result) {
        elicitationReplies.push(msg);
        h.send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: join(tmp, 'brain'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Verify initialize handshake explicitly advertises elicitation form & url capabilities
    expect(initClientCaps).toEqual({
      elicitation: { form: {}, url: {} },
    });

    // 2. Round 1: q1 + q1_other and q2 + q2_other merge into 2 questions (not 4) with Other inputs
    void controller.submitInput('ask two paired questions');
    await waitFor(() => controller.store.getState().activeQuestion !== null);

    const card = controller.store.getState().activeQuestion!;
    expect(card.items.length).toBe(2);
    expect(card.items[0]?.id).toBe('q1');
    expect(card.items[0]?.writeInFieldId).toBe('q1_other');
    expect(card.items[0]?.other).toBeTruthy();
    expect(card.items[1]?.id).toBe('q2');
    expect(card.items[1]?.writeInFieldId).toBe('q2_other');
    expect(card.items[1]?.multi).toBe(true);
    expect(card.items[1]?.other).toBeTruthy();

    expect(host.findWireNodes(n => n.id === 'main.questions.q1.other').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.id === 'main.questions.q2.other').length).toBeGreaterThan(0);

    // ArrowDown selects first choice ('public'), ArrowDown again selects 'private', ArrowUp returns to 'public'
    host.input.emit('\x1b[B');
    await waitFor(() => controller.store.getState().activeQuestion?.answers['q1'] === 'public');
    host.input.emit('\x1b[B');
    await waitFor(() => controller.store.getState().activeQuestion?.answers['q1'] === 'private');
    host.input.emit('\x1b[A');
    await waitFor(() => controller.store.getState().activeQuestion?.answers['q1'] === 'public');

    // Step forward via Tern `next` action and test `back` -> `next`
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.questions', act: 'next' });
    await waitFor(() => controller.store.getState().activeQuestion?.step === 1);
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.questions', act: 'back' });
    await waitFor(() => controller.store.getState().activeQuestion?.step === 0);
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.questions', act: 'next' });
    await waitFor(() => controller.store.getState().activeQuestion?.step === 1);

    // Multi-select: press '1' for 'installer', then '3' (N+1) to focus q2.other and type 'homebrew'
    host.input.emit('1');
    await waitFor(() =>
      JSON.stringify(controller.store.getState().activeQuestion?.answers['q2']) ===
      JSON.stringify(['installer'])
    );
    host.input.emit('3');
    await waitFor(() => controller.currentSurfaceFocus === 'main.questions.q2.other');
    host.input.emit('homebrew\r');

    await waitFor(() => elicitationReplies.length === 1);
    expect(elicitationReplies[0]!.result).toEqual({
      action: 'accept',
      content: {
        q1: 'public',
        q2: ['installer'],
        q2_other: 'homebrew',
      },
    });
    await waitFor(() => !controller.store.getState().isBusy);

    // 3. Round 2: Single-select answered via Other write-in writes ONLY `q1_other` (never invalid enum value in `q1`)
    void controller.submitInput('ask single question with other');
    await waitFor(() => controller.store.getState().activeQuestion !== null);
    host.input.emit('3'); // N+1 focuses q1.other
    await waitFor(() => controller.currentSurfaceFocus === 'main.questions.q1.other');
    host.input.emit('macos-arm64\r');

    await waitFor(() => elicitationReplies.length === 2);
    expect(elicitationReplies[1]!.result).toEqual({
      action: 'accept',
      content: {
        q1_other: 'macos-arm64',
      },
    });
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(controller.currentSurfaceFocus).toBe(EDITOR_NODE_ID);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Tool Call Display modes (all / compact / hidden) via Alt+O & /settings: groups routine tools, hides completed tools while keeping running & ask tools visible, and persists to config.toml', async () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, 'config.toml');
    const host = new FakeTernHost({
      features: ['blobs', 'styles', 'settle', 'dock', 'scroll', 'font', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let turnCounter = 0;
    const releaseRunningTurn = Promise.withResolvers<void>();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-tool-display', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        turnCounter += 1;
        if (turnCounter === 1) {
          // Turn 1: 3 completed routine tools (2 bash + 1 read) + final answer
          const tools = [
            { id: 'tc-bash-1', name: 'run_command', kind: 'execute', title: 'python -c "print(1)"' },
            { id: 'tc-bash-2', name: 'run_command', kind: 'execute', title: 'python -c "print(2)"' },
            { id: 'tc-read-1', name: 'read_file', kind: 'read', title: 'README.md' },
          ];
          for (const t of tools) {
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-tool-display',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: t.id,
                  name: t.name,
                  kind: t.kind,
                  title: t.title,
                  status: 'in_progress',
                },
              },
            });
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-tool-display',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: t.id,
                  status: 'completed',
                  rawOutput: { output: 'ok', exit_code: 0 },
                },
              },
            });
          }
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-tool-display',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'All checks finished.' },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else {
          // Turn 2: an actively running bash tool to verify `hidden` keeps running tools visible
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-tool-display',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-live-bash',
                name: 'run_command',
                kind: 'execute',
                title: 'sleep 10',
                status: 'in_progress',
              },
            },
          });
          void releaseRunningTurn.promise.then(() => {
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-tool-display',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'tc-live-bash',
                  status: 'completed',
                  rawOutput: { output: 'done', exit_code: 0 },
                },
              },
            });
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-tool-display',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Second turn done.' },
                },
              },
            });
            h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        }
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      configPath,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: join(tmp, 'brain'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (node: WireNode): void => {
        nodes.set(node.id, { k: node.k, p: { ...(node.p ?? {}) } });
        if (Array.isArray(node.c)) {
          for (const child of node.c) addSubtree(child);
        }
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const hasNodeSuffix = (
      nodes: Map<string, { k: string; p: Record<string, unknown> }>,
      suffix: string
    ): boolean => {
      for (const key of nodes.keys()) {
        if (key === suffix || key.endsWith(`.${suffix}`) || key.endsWith(`-${suffix}`)) return true;
      }
      return false;
    };

    // 1. Default mode = 'all': all 3 routine tools render directly under main with full previews
    await controller.submitInput('run checks');
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => {
      const n = replayNodes();
      return (
        hasNodeSuffix(n, 'tc-bash-1') &&
        hasNodeSuffix(n, 'tc-bash-2') &&
        hasNodeSuffix(n, 'tc-read-1') &&
        n.get('main.t0-tc-bash-1')?.p['preview'] === 'children'
      );
    });

    // 2. Press Alt+O (`\x1bo`) -> switches to 'compact': keeps native top-level `<tool>` nodes
    // (no custom `oma.tool.group` wrapper that breaks Tern's `Worked for ...` folding),
    // rendered as compact single-line inline rows (`frame='inline'`, `preview='none'`).
    host.input.emit('\x1bo');
    await waitFor(() => controller.store.getState().toolDisplayMode === 'compact');
    await waitFor(() => {
      const n = replayNodes();
      const b1 = n.get('main.t0-tc-bash-1');
      const r1 = n.get('main.t0-tc-read-1');
      return (
        b1?.k === 'tool' &&
        b1?.p['frame'] === 'inline' &&
        b1?.p['preview'] === 'none' &&
        r1?.k === 'tool' &&
        r1?.p['frame'] === 'inline' &&
        r1?.p['preview'] === 'none'
      );
    });
    expect(replayNodes().has('main.t0-folded-tc-bash-1')).toBe(false);

    // 3. Press Alt+O again -> switches to 'hidden': wraps completed routine tools in native `omp.activity` (`hidden: true`) AND persists `tool_display = "hidden"` to config.toml
    const isHiddenNode = (
      nodes: Map<string, { k: string; p: Record<string, unknown> }>,
      suffix: string
    ): boolean => {
      for (const key of nodes.keys()) {
        if (key === suffix || key.endsWith(`.${suffix}`) || key.endsWith(`-${suffix}`)) {
          // Walk ancestor chain to see if mounted inside a `hidden: true` container
          let cur = key;
          while (cur.includes('.')) {
            if (nodes.get(cur)?.p['hidden'] === true) return true;
            cur = cur.slice(0, cur.lastIndexOf('.'));
          }
          return nodes.get(cur)?.p['hidden'] === true;
        }
      }
      return true;
    };

    host.input.emit('\x1bo');
    await waitFor(() => controller.store.getState().toolDisplayMode === 'hidden');
    await waitFor(() => {
      const n = replayNodes();
      return (
        !n.has('main.t0-folded-tc-bash-1') &&
        n.get('main.t0-activity-tc-bash-1')?.p['role'] === 'omp.activity' &&
        n.get('main.t0-activity-tc-bash-1')?.p['hidden'] === true &&
        isHiddenNode(n, 'tc-bash-1') &&
        isHiddenNode(n, 'tc-read-1')
      );
    });
    await waitFor(() => existsSync(configPath) && readFileSync(configPath, 'utf8').includes('tool_display = "hidden"'));
    const parsedSaved = parseConfigToml(readFileSync(configPath, 'utf8'));
    expect(parsedSaved.warnings).toEqual([]);
    expect(parsedSaved.config.ui.tool_display).toBe('hidden');

    // 4. In 'hidden' mode, actively running tools stay visible while streaming, then hide via `omp.activity` once completed
    void controller.submitInput('run live command');
    await waitFor(() => !isHiddenNode(replayNodes(), 'tc-live-bash'));
    releaseRunningTurn.resolve();
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => isHiddenNode(replayNodes(), 'tc-live-bash'));

    // 5. `/settings` `ui.tool_display` choice switches back to 'all' and restores visible individual tool rows
    await controller.submitInput('/settings');
    await waitFor(() => controller.store.getState().settings !== null);
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'ui.tool_display',
      value: 'all',
    });
    await waitFor(() => controller.store.getState().toolDisplayMode === 'all');
    await waitFor(() => !isHiddenNode(replayNodes(), 'tc-bash-1'));

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('regression: resumed thoughts omit fake 0ms, pre-tool text finalizes immediately (stream=false), and in-flight background tool at end_turn defers OSC done until tool_call_update + final reply', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 500_000;
    const resumeSessionId = 'sess-resume-bg-regression';
    const releaseToolFinish = Promise.withResolvers<void>();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/load') {
        // Replay a historical turn instantaneously (0ms wall-clock gap)
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Historical prompt' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Historical reasoning' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-hist-bash',
              name: 'run_command',
              kind: 'execute',
              status: 'completed',
              title: 'echo hist',
              args: { CommandLine: 'echo hist' },
              content: [
                {
                  type: 'content',
                  content: {
                    type: 'text',
                    text: 'Created At: 2026-11-22T12:41:22+08:00\nCompleted At: 2026-11-22T12:41:25+08:00\nCommand exited with code 0.\n\nhist',
                  },
                },
              ],
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-hist-read',
              name: 'read_file',
              kind: 'read',
              status: 'completed',
              title: 'README.md',
              args: { Path: 'README.md' },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Historical done.' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: resumeSessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        // Real agy acp pattern: text before tool -> in_progress run_command -> status msg -> end_turn while tool still running -> later completed + final reply
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting migration now...' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-bg-migrate',
              name: 'run_command',
              kind: 'execute',
              status: 'in_progress',
              title: 'python migrate.py',
              args: { CommandLine: 'python migrate.py', WaitMsBeforeAsync: 500 },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: resumeSessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Migrating in background, waiting for completion.' } },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 120 } },
        });

        void releaseToolFinish.promise.then(() => {
          clock += 2000;
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: resumeSessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-bg-migrate',
                name: 'run_command',
                status: 'completed',
                rawOutput: { output: 'Command exited with code 0.\n\nOK', exit_code: 0 },
              },
            },
          });
          setTimeout(() => {
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: resumeSessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\nMigration finished cleanly!' } },
              },
            });
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: resumeSessionId,
                update: { sessionUpdate: 'usage_update', used: 2000, size: 1048576 },
              },
            });
          }, 25);
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs(['--resume', resumeSessionId]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      backgroundDoneGraceMs: 60,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Resumed session: thought renders as plain 'Thought' (NO 'Thought for 0ms' and NO took=0)
    const nodesAfterResume = replayNodes();
    const replayedThought = [...nodesAfterResume.values()].find(
      n => n.k === 'section' && n.p['role'] === 'omp.thinking'
    );
    expect(replayedThought).toBeDefined();
    expect(JSON.stringify(replayedThought?.p['head'])).toContain('Thought');
    expect(JSON.stringify(replayedThought?.p['head'])).not.toContain('0ms');
    expect(replayedThought?.p['took']).toBeUndefined();

    // Resumed bash tool with Created At/Completed At recovers real 3000ms duration; read tool without timestamps has undefined took
    const histBash = [...nodesAfterResume.entries()].find(
      ([id, n]) => n.k === 'tool' && (id.endsWith('.tc-hist-bash') || id.endsWith('-tc-hist-bash'))
    )?.[1];
    const histRead = [...nodesAfterResume.entries()].find(
      ([id, n]) => n.k === 'tool' && (id.endsWith('.tc-hist-read') || id.endsWith('-tc-hist-read'))
    )?.[1];
    expect(histBash?.p['took']).toBe(3000);
    expect(histRead?.p['took']).toBeUndefined();

    // Resumed turn footer must NOT display fake '0ms'
    const turn0Usage = [...nodesAfterResume.entries()].find(
      ([id]) => id.startsWith('main.t0-') && id.endsWith('.turn-usage.text')
    )?.[1];
    expect(String(turn0Usage?.p['text'] ?? '')).toBe('2 tools');

    // 2. Live prompt with in-flight background tool at end_turn:
    const oscLenBefore = host.osc7501.length;
    await controller.submitInput('Migrate now');
    await waitFor(() => !controller.store.getState().isStreaming);

    // Pre-tool text segment MUST already have stream=false (not held in streaming buffer while tool runs)
    const nodesWhileRunning = replayNodes();
    const preToolMd = [...nodesWhileRunning.values()].find(
      n => n.k === 'md' && n.p['text'] === 'Starting migration now...'
    );
    expect(preToolMd).toBeDefined();
    expect(preToolMd?.p['stream']).toBe(false);

    // Tool MUST stay running, turn-1 MUST NOT settle prematurely, and OSC 7501 state=done MUST NOT fire!
    const bgTool = controller.store.transcript.getToolById('tc-bg-migrate');
    expect(bgTool?.status).toBe('running');
    expect(bgTool?.endedAt).toBeUndefined();
    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    await Bun.sleep(100);
    expect(host.osc7501.slice(oscLenBefore)).not.toContain('state=done');
    expect(
      host.allOps.some(op => op[0] === 'settle' && typeof op[1] === 'string' && op[1].startsWith('main.t1-'))
    ).toBe(false);

    // 3. Complete background tool + deliver post-tool final reply -> appended to SAME turn-1, settled, THEN state=done fires!
    releaseToolFinish.resolve();
    await waitFor(() =>
      host.osc7501
        .slice(oscLenBefore)
        .some(s => s === 'state=done' || s.startsWith('state=done:')),
    );

    expect(controller.store.transcript.turns).toHaveLength(2);
    expect(controller.store.transcript.turns[1]?.assistantText).toContain('Migration finished cleanly!');
    expect(controller.store.transcript.getToolById('tc-bg-migrate')?.status).toBe('done');
    expect(
      host.allOps.some(op => op[0] === 'settle' && typeof op[1] === 'string' && op[1].startsWith('main.t1-'))
    ).toBe(true);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('session/load drains trailing async replay updates emitted after RPC response without splitting turns, losing footer, or misplacing edits', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const resumeSessionId = 'sess-trailing-replay-1';
    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/load') {
        const sid = String((msg.params as { sessionId?: string })?.sessionId ?? resumeSessionId);
        // Batch 1 arrives BEFORE session/load RPC response
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'First historical question' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'First historical answer.' },
            },
          },
        });

        // Resolve session/load EARLY while trailing historical updates are still in flight (real agy acp behavior)
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid },
        });

        // Batch 2 arrives AFTER session/load RPC response in staggered async chunks
        setTimeout(() => {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'Second historical question' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Trailing replay thought' },
              },
            },
          });
        }, 15);

        setTimeout(() => {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-trailing-edit',
                name: 'edit_file',
                kind: 'edit',
                title: 'File /work/src/app/controller.ts',
                status: 'completed',
                locations: [{ path: '/work/src/app/controller.ts' }],
                content: [
                  {
                    type: 'diff',
                    path: '/work/src/app/controller.ts',
                    oldText: 'line1\nline2\n',
                    newText: 'line1\nline2\nline3\n',
                  },
                ],
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-trailing-bash',
                name: 'run_command',
                kind: 'execute',
                title: 'bun test',
                status: 'completed',
                rawOutput: { output: '162 pass', exit_code: 0 },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Final trailing historical summary.' },
              },
            },
          });
        }, 35);
      } else if (msg.method === 'session/close') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        server.crash(0);
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs(['--resume', resumeSessionId]),
      config: {
        ...DEFAULT_CONFIG,
        ui: { ...DEFAULT_CONFIG.ui, tool_display: 'compact' },
      },
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      replayDrainQuietMs: 60,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Both turns must be cleanly separated, marked replayed & finalized as done (not merged into a streaming turn!)
    const turns = controller.store.transcript.turns;
    expect(turns).toHaveLength(2);
    expect(turns[0]?.user?.text).toBe('First historical question');
    expect(turns[0]?.status).toBe('done');
    expect(turns[0]?.replayed).toBe(true);

    expect(turns[1]?.user?.text).toBe('Second historical question');
    expect(turns[1]?.status).toBe('done');
    expect(turns[1]?.replayed).toBe(true);
    expect(turns[1]?.thoughts[0]?.replayed).toBe(true);
    expect(turns[1]?.thoughts[0]?.tookMs).toBeUndefined();
    expect(turns[1]?.toolCalls.map(t => t.toolCallId)).toEqual([
      'tc-trailing-edit',
      'tc-trailing-bash',
    ]);
    expect(turns[1]?.assistantText).toBe('Final trailing historical summary.');

    // 2. Trailing replay must NOT trigger live TPS or spurious OSC 7501 state=done
    expect(controller.store.getState().sessionMetrics?.isStreamingTps ?? false).toBe(false);
    expect(host.osc7501).not.toContain('state=done');

    // 3. In compact mode, edit + bash fold together directly under `main` BEFORE the final assistant reply
    const lastTurnIdx = turns[1]!.index;
    const prefix = `main.t${lastTurnIdx}-`;
    const mainAddOps = host.allOps.filter(
      op => op[0] === 'add' && op[2] === 'main' && typeof op[1] === 'string' && op[1].startsWith(prefix)
    );
    // Note: reconcile.ts emits `add` in reverse order using `before` sibling ids; reconstruct visual order from `before`
    const orderedTopIds: string[] = [];
    for (const op of mainAddOps) {
      const id = op[1] as string;
      const beforeId = op[3] as string | null;
      const curIdx = orderedTopIds.indexOf(id);
      if (curIdx >= 0) orderedTopIds.splice(curIdx, 1);
      if (beforeId === null) {
        orderedTopIds.push(id);
      } else {
        const bIdx = orderedTopIds.indexOf(beforeId);
        if (bIdx >= 0) orderedTopIds.splice(bIdx, 0, id);
        else orderedTopIds.push(id);
      }
    }
    const editToolIdx = orderedTopIds.findIndex(id => id.endsWith('-tc-trailing-edit'));
    const finalReplyIdx = orderedTopIds.findIndex(id => id.includes('-assistant-msg-'));
    expect(editToolIdx).toBeGreaterThanOrEqual(0);
    expect(finalReplyIdx).toBeGreaterThan(editToolIdx);
    // No orphan edit tool after the final assistant reply
    expect(orderedTopIds.slice(finalReplyIdx + 1).some(id => id.includes('tc-trailing-edit'))).toBe(
      false
    );

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('omp-aligned thought & tool UX: live thought survives Ctrl+T with rate/tokens, whole-second Thought for Ns, Ctrl+O decoupled, toolSummary->intent, Bash preview=children, auto-expand running edit, Read(N) group, compact single edit preview=none, and Ctrl+Shift+O hidden toggle', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 1_000_000;
    const releaseLiveThought = Promise.withResolvers<void>();
    const releaseRunningEdit = Promise.withResolvers<void>();
    let promptCount = 0;

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-omp-ux' } });
      } else if (msg.method === 'session/prompt') {
        promptCount += 1;
        if (promptCount === 1) {
          // Turn 0: quick 400ms thought -> rounds to 'Thought for 1s', Bash with toolSummary -> intent + preview='children',
          // consecutive 2 Reads -> Read (2) group, running Edit -> auto-expanded then collapsed when done
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Inspecting project files and running tests.' },
              },
            },
          });
          clock += 400;
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-bash-intent',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'bun test',
                args: { CommandLine: 'bun test', toolSummary: 'Run unit test suite' },
                rawOutput: { output: '164 pass', exit_code: 0 },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-read-a',
                name: 'read_file',
                kind: 'read',
                status: 'completed',
                title: 'File /work/src/a.ts',
                locations: [{ path: '/work/src/a.ts' }],
                rawOutput: { output: 'export const a = 1;\n' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-read-b',
                name: 'read_file',
                kind: 'read',
                status: 'completed',
                title: 'File /work/src/b.ts',
                locations: [{ path: '/work/src/b.ts' }],
                rawOutput: { output: 'export const b = 2;\n' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-edit-live',
                name: 'edit_file',
                kind: 'edit',
                status: 'in_progress',
                title: 'File /work/src/a.ts',
                locations: [{ path: '/work/src/a.ts' }],
                content: [
                  {
                    type: 'diff',
                    path: '/work/src/a.ts',
                    oldText: 'export const a = 1;\n',
                    newText: 'export const a = 2;\n',
                  },
                ],
              },
            },
          });

          void releaseRunningEdit.promise.then(() => {
            clock += 600;
            server.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-omp-ux',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'tc-edit-live',
                  status: 'completed',
                },
              },
            });
            clock += 200;
            server.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-omp-ux',
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'Summarizing the final answer.' },
                },
              },
            });
            clock += 300;
            server.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-omp-ux',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Updated a.ts successfully.' },
                },
              },
            });
            server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        } else {
          // Turn 1: live streaming thought while showThinking === false -> must STILL render live thought + rate + tokens!
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: {
                  type: 'text',
                  text: 'Streaming deep reasoning tokens to verify live rate and tooltip display...',
                },
              },
            },
          });
          clock += 1000;
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-omp-ux',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: {
                  type: 'text',
                  text: ' More reasoning tokens arriving steadily over one second.',
                },
              },
            },
          });
          void releaseLiveThought.promise.then(() => {
            server.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-omp-ux',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Done.' },
                },
              },
            });
            server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        }
      } else if (msg.method === 'session/close') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        server.crash(0);
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: { ...DEFAULT_CONFIG, ui: { ...DEFAULT_CONFIG.ui, tool_display: 'all' } },
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    // 1. Start Turn 0 and inspect while edit_file is still in_progress:
    const p1 = controller.submitInput('update a.ts');
    await waitFor(() => replayNodes().has('main.t0-tc-edit-live'));

    const midNodes = replayNodes();
    // Flat main structure: direct top-level nodes under `main` (NO `main.turn-0` wrapper!)
    expect(midNodes.has('main.turn-0')).toBe(false);
    expect(midNodes.get('main.t0-user')?.p['role']).toBe('omp.user');
    // Running edit_file auto-expands (`collapsed === false`)
    expect(midNodes.get('main.t0-tc-edit-live')?.p['collapsed']).toBe(false);
    // Bash tool is direct child of `main`, maps `toolSummary` -> `intent`, and uses `preview: 'children'` in 'all' mode
    const bashNode = midNodes.get('main.t0-tc-bash-intent');
    expect(bashNode?.k).toBe('tool');
    expect(bashNode?.p['intent']).toBe('Run unit test suite');
    expect(bashNode?.p['preview']).toBe('children');
    // Consecutive 2 Reads aggregate into a native `<tool role="omp.tool.read" frame="inline">` directly under `main`
    // (aligned with `omp`'s `ReadToolGroupComponent`, so Tern's `Worked for ...` chain is never broken)
    const readGroup = midNodes.get('main.t0-read-group-tc-read-a');
    expect(readGroup?.k).toBe('tool');
    expect(readGroup?.p['role']).toBe('omp.tool.read');
    expect(readGroup?.p['name']).toBe('read');
    expect(readGroup?.p['title']).toBe('Read');
    expect(readGroup?.p['target']).toBe('2 files');
    expect(readGroup?.p['frame']).toBe('inline');
    expect(readGroup?.p['preview']).toBe('none');
    expect(JSON.stringify(readGroup?.p['meta'] ?? '')).toContain('a.ts, b.ts');

    // Finish Turn 0
    releaseRunningEdit.resolve();
    await p1;
    await waitFor(() => !controller.store.getState().isStreaming);

    const doneNodes = replayNodes();
    // Completed 400ms thought rounds to 'Thought for 1s' and has token tooltip
    const doneThought = [...doneNodes.values()].find(
      n => n.k === 'section' && n.p['role'] === 'omp.thinking'
    );
    expect(JSON.stringify(doneThought?.p['head'] ?? '')).toContain('Thought for 1s');
    expect(String(doneThought?.p['title'] ?? '')).toContain('tokens');
    // Completed edit returns to collapsed=true
    expect(doneNodes.get('main.t0-tc-edit-live')?.p['collapsed']).toBe(true);
    // Trailing thought right before final reply sits in its OWN thought-only `omp.assistant`
    // container (separate from prose `Done.` + `omp.turn.usage`) so Tern's `Worked for ...`
    // absorbs all thoughts cleanly without stranding a lone `Thought >` above the final answer.
    const trailingThoughtEntry = [...doneNodes.entries()].find(
      ([id, n]) =>
        n.k === 'section' &&
        n.p['role'] === 'omp.thinking' &&
        doneNodes.get(`${id}.body`)?.p['text'] === 'Summarizing the final answer.'
    );
    expect(trailingThoughtEntry).toBeDefined();
    const trailingThoughtParent = trailingThoughtEntry![0].slice(
      0,
      trailingThoughtEntry![0].lastIndexOf('.')
    );
    const proseMdEntry = [...doneNodes.entries()].find(
      ([, n]) => n.k === 'md' && n.p['text'] === 'Updated a.ts successfully.'
    );
    expect(proseMdEntry).toBeDefined();
    const proseParent = proseMdEntry![0].slice(0, proseMdEntry![0].lastIndexOf('.'));
    expect(trailingThoughtParent).not.toBe(proseParent);
    expect(doneNodes.get(`${proseParent}.turn-usage`)?.p['role']).toBe('omp.turn.usage');
    expect(doneNodes.has(`${trailingThoughtParent}.turn-usage`)).toBe(false);

    // 2. Ctrl+O expands tools ONLY — completed thought stays collapsed!
    host.input.emit('\x0f');
    await waitFor(() => controller.store.getState().expandAllTools === true);
    const afterCtrlO = replayNodes();
    expect(afterCtrlO.get('main.t0-tc-edit-live')?.p['collapsed']).toBe(false);
    const thoughtAfterCtrlO = [...afterCtrlO.values()].find(
      n => n.k === 'section' && n.p['role'] === 'omp.thinking'
    );
    expect(thoughtAfterCtrlO?.p['collapsed']).toBe(true);
    // Toggle Ctrl+O back off
    host.input.emit('\x0f');
    await waitFor(() => controller.store.getState().expandAllTools === false);

    // 3. Ctrl+Shift+O (`CSI 111;6u`) toggles directly to 'hidden' (using omp.activity hidden=true) and back to 'all'
    host.input.emit('\x1b[111;6u');
    await waitFor(() => controller.store.getState().toolDisplayMode === 'hidden');
    await waitFor(() => replayNodes().get('main.t0-activity-tc-bash-intent')?.p['hidden'] === true);
    host.input.emit('\x1b[111;6u');
    await waitFor(() => controller.store.getState().toolDisplayMode === 'all');

    // 4. Compact mode: standalone completed edit uses preview='none' (single-line collapsed header)
    controller.store.setToolDisplayMode('compact');
    // Inject a standalone turn with a single edit to test standalone compact edit
    const standaloneTurn = controller.store.transcript.beginUserTurn('single edit');
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-solo-edit',
      name: 'edit_file',
      kind: 'edit',
      status: 'completed',
      title: 'File /work/src/solo.ts',
      locations: [{ path: '/work/src/solo.ts' }],
      content: [
        { type: 'diff', path: '/work/src/solo.ts', oldText: 'a\n', newText: 'b\n' },
      ],
    });
    controller.store.transcript.finishActiveTurn('end_turn');
    controller.scheduler.renderNow();
    const compactSolo = replayNodes().get(`main.t${standaloneTurn.index}-tc-solo-edit`);
    expect(compactSolo?.p['preview']).toBe('none');

    // 5. Ctrl+T hides completed thoughts, yet Turn 1's LIVE streaming thought remains visible with <rate unit="tok/s"> + tokens tooltip!
    host.input.emit('\x14');
    await waitFor(() => controller.store.getState().showThinking === false);
    const afterCtrlT = replayNodes();
    expect(
      [...afterCtrlT.values()].some(n => n.k === 'section' && n.p['role'] === 'omp.thinking')
    ).toBe(false);

    const p2 = controller.submitInput('think live while hidden');
    await waitFor(() =>
      [...replayNodes().values()].some(n => n.k === 'section' && n.p['role'] === 'omp.thinking.live')
    );
    const liveNodes = replayNodes();
    const liveThoughtEntry = [...liveNodes.entries()].find(
      ([, n]) => n.k === 'section' && n.p['role'] === 'omp.thinking.live'
    );
    expect(liveThoughtEntry).toBeDefined();
    const liveHead = liveNodes.get(`${liveThoughtEntry![0]}.head`);
    expect(String(liveHead?.p['title'] ?? '')).toContain('tokens');
    const liveRate = liveNodes.get(`${liveThoughtEntry![0]}.head.rate`);
    expect(liveRate?.k).toBe('rate');
    expect(liveRate?.p['unit']).toBe('tok/s');
    expect(Number(liveRate?.p['value'] ?? 0)).toBeGreaterThanOrEqual(0.05);

    releaseLiveThought.resolve();
    await p2;
    await waitFor(() => !controller.store.getState().isStreaming);
    // Once finished while showThinking === false, the thought hides cleanly
    await waitFor(() =>
      ![...replayNodes().values()].some(
        n => n.k === 'section' && (n.p['role'] === 'omp.thinking' || n.p['role'] === 'omp.thinking.live')
      )
    );

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('P1 regressions: concurrent submit guard, attachment removal cancels file send, stale session updates filtered, broken config preserved, and rapid toggles serialize cleanly', async () => {
    const tmp = makeTempDir();
    const secretFile = join(tmp, 'secret.txt');
    writeFileSync(secretFile, 'SECRET_ATTACHMENT_BODY', 'utf8');
    const brokenConfigPath = join(tmp, 'broken-config.toml');
    const brokenToml = 'agy_bin = "/custom/agy"\n[ui\nbroken syntax ===\n';
    writeFileSync(brokenConfigPath, brokenToml, 'utf8');

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const promptCalls: Array<{ sessionId: string; prompt: unknown[] }> = [];
    let releaseFirstPrompt = Promise.withResolvers<void>();
    let currentServer: { send: (msg: Record<string, unknown>) => void; crash: (code: number) => void } | null = null;

    acp.setHandler((msg, server) => {
      currentServer = server;
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'agy', version: '2.0.0' },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, embeddedContext: true },
            },
          },
        });
      } else if (msg.method === 'session/new') {
        const sid = promptCalls.length === 0 ? 'sess-old' : 'sess-new';
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid, configOptions: [] },
        });
      } else if (msg.method === 'session/close') {
        // Simulate old session failing to close cleanly
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'close busy' },
        });
      } else if (msg.method === 'session/prompt') {
        const params = msg.params as { sessionId: string; prompt: unknown[] };
        promptCalls.push(params);
        if (promptCalls.length === 1) {
          void releaseFirstPrompt.promise.then(() => {
            server.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'First reply.' },
                },
              },
            });
            server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        } else {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Second reply.' },
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      configPath: brokenConfigPath,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // P1-5: Toggling tool display via Alt+O with a malformed config.toml must keep the change
    // in memory ONLY and must NOT overwrite or lose the user's original file (e.g. `agy_bin`).
    host.input.emit('\x1bo');
    await waitFor(() => controller.store.getState().toolDisplayMode === 'compact');
    await new Promise(r => setTimeout(r, 30));
    expect(readFileSync(brokenConfigPath, 'utf8')).toBe(brokenToml);

    // P1-1: Two concurrent `submitInput` calls while the first awaits launch queue the second cleanly instead of sending duplicate parallel primary RPCs
    const c1 = controller.submitInput('first concurrent');
    const c2 = controller.submitInput('second concurrent');
    await Promise.all([c1, c2]);
    await waitFor(() => promptCalls.length === 1);
    await new Promise(r => setTimeout(r, 30));
    expect(promptCalls).toHaveLength(1);
    expect(controller.store.getState().queuedMessages.map(item => item.text)).toEqual([
      'second concurrent',
    ]);
    releaseFirstPrompt.resolve();
    await waitFor(
      () =>
        promptCalls.length === 2 &&
        controller.store.getState().queuedMessages.length === 0 &&
        !controller.store.getState().isStreaming
    );

    // P1-3: Switch to a new session while old session fails to close; stale updates from `sess-old` must be ignored
    await controller.submitInput('/new');
    await waitFor(() => controller.store.getState().sessionId === 'sess-new');
    expect(controller.store.transcript.getVisibleTurns()).toHaveLength(0);
    currentServer!.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-old',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'STALE_LEAK_FROM_OLD_SESSION' },
        },
      },
    });
    await new Promise(r => setTimeout(r, 30));
    expect(controller.store.transcript.getVisibleTurns()).toHaveLength(0);

    // P1-4: Add file attachment + `@secret.txt` in draft, then remove attachment via TSP remove action ->
    // outbound `session/prompt` must NOT include `resource` or `resource_link` for `secret.txt`.
    controller.store.draft.setText('Inspect @secret.txt please');
    controller.store.addAttachment({
      id: 'file-rm-1',
      kind: 'file',
      name: 'secret.txt',
      ext: 'txt',
      mime: 'text/plain',
      path: 'secret.txt',
    });
    controller.scheduler.renderNow();
    const removeIconId = host.findWireNodes(
      n => n.k === 'icon' && n.p?.['title'] === 'Remove attachment'
    )[0]?.id;
    expect(removeIconId).toBeDefined();
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: removeIconId!,
      act: 'remove',
    });
    await waitFor(() => controller.store.getState().pendingAttachments.length === 0);
    // Removing the file attachment also strips `@secret.txt` from the draft AND suppresses it
    expect(controller.store.draft.text).not.toContain('@secret.txt');
    // Even if `@secret.txt` is passed again, removing the attachment suppresses file inclusion
    await controller.submitInput('Inspect @secret.txt please');
    await waitFor(() => promptCalls.length === 3);
    await waitFor(() => !controller.store.getState().isStreaming);
    const secondBlocks = promptCalls[2]!.prompt as Array<Record<string, unknown>>;
    expect(secondBlocks.some(b => b['type'] === 'resource' || b['type'] === 'resource_link')).toBe(false);
    expect(JSON.stringify(secondBlocks)).not.toContain('SECRET_ATTACHMENT_BODY');

    await controller.shutdown({ cleanExit: true });
    await runPromise;

    // P2-5: Rapid Alt+O toggles on a valid config.toml serialize writes and `shutdown()` flushes final state
    const tmp2 = makeTempDir();
    const validCfg = join(tmp2, 'config.toml');
    const host2 = new FakeTernHost();
    const session2 = await createConnectedSession(host2);
    const acp2 = new MockAcpHarness();
    acp2.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-ser', configOptions: [] } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });
    const controller2 = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      configPath: validCfg,
      cwd: tmp2,
      session: session2,
      output: host2.safeOutput,
      acpSpawn: acp2.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp2, 'sessions') }),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const runPromise2 = controller2.run();
    await controller2.readyPromise;
    // Rapidly toggle all -> compact -> hidden -> all -> compact (4 times) and immediately shut down
    host2.input.emit('\x1bo');
    host2.input.emit('\x1bo');
    host2.input.emit('\x1bo');
    host2.input.emit('\x1bo');
    await waitFor(() => controller2.store.getState().toolDisplayMode === 'compact');
    await controller2.shutdown({ cleanExit: true });
    await runPromise2;
    const saved = parseConfigToml(readFileSync(validCfg, 'utf8'));
    expect(saved.parseError).toBeUndefined();
    expect(saved.config.ui.tool_display).toBe('compact');
  });

  test('P1 regression: ACP process crash during session/load replay drain ends in crashed state (never ready)', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'agy', version: '2.0.0' },
            agentCapabilities: { loadSession: true },
          },
        });
      } else if (msg.method === 'session/load') {
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-crash-replay',
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'old turn' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-crash-replay', configOptions: [] },
        });
        // Crash the ACP child while `#waitForReplayDrain()` is still waiting
        setTimeout(() => {
          server.crash(137);
        }, 20);
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs(['--resume', 'sess-crash-replay']),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 120,
    });

    const runPromise = controller.run();
    await waitFor(() => controller.store.getState().connectionStatus === 'crashed');
    // Wait past the replay drain window to verify it NEVER transitions back to `ready`
    await new Promise(r => setTimeout(r, 180));
    const st = controller.store.getState();
    expect(st.connectionStatus).toBe('crashed');
    expect(st.isReady).toBe(false);
    expect(st.crashError).not.toBeNull();

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('P2 regressions: background handoff stays running, manual cancel marks tool+turn cancelled, ACP exit settles post-end_turn tool, and same-RPC swarm_wait reply emits OSC done', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let promptNum = 0;
    let latestServer: { send: (msg: Record<string, unknown>) => void; crash: (code: number) => void } | null = null;
    acp.setHandler((msg, server) => {
      latestServer = server;
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-p2-bg', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        promptNum += 1;
        if (promptNum === 1) {
          // Turn 0: Same-RPC `swarm_wait` + coordinator final reply -> must settle & emit OSC done!
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-bg',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-sw-wait',
                name: 'swarm_wait',
                kind: 'other',
                status: 'in_progress',
                title: 'swarm_wait',
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-bg',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-sw-wait',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: 'woke up' } }],
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-bg',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Coordinator final summary inside same RPC.' },
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 2) {
          // Turn 1: `run_command` starts in_progress, returns end_turn while still running ->
          // then completes with background task handoff (`task-handoff-1`) -> must stay running until manually cancelled!
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-bg',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-handoff',
                name: 'run_command',
                kind: 'execute',
                status: 'in_progress',
                title: 'long build',
                rawInput: { CommandLine: 'bun run build' },
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 3) {
          // Turn 2: Leaves an in-flight background tool after end_turn, then ACP exits unexpectedly
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-bg',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-crash-bg',
                name: 'run_command',
                kind: 'execute',
                status: 'in_progress',
                title: 'crash build',
                rawInput: { CommandLine: 'sleep 99' },
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      backgroundDoneGraceMs: 25,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // P2-4: Same-RPC swarm_wait + reply emits OSC 7501 done
    await controller.submitInput('coordinate swarm');
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => host.rawWrites.join('').includes('7501;state=done'));

    // P2-3: In-flight placeholder tool hands off to detached background task on `completed` -> stays running!
    await controller.submitInput('start bg build');
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    latestServer!.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-p2-bg',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-handoff',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Tool is running as a background task with task id: sess-p2-bg/task-999',
              },
            },
          ],
        },
      },
    });
    await new Promise(r => setTimeout(r, 30));
    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    expect(
      controller.store.transcript
        .getDetachedBackgroundTasks()
        .some(t => t.taskId === 'sess-p2-bg/task-999' && t.status === 'running')
    ).toBe(true);

    // P2-2 (manual stop): Manually cancel while background task + still-open tool exist ->
    // task, tool card, and turn all transition consistently to `cancelled` (never `done`)!
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-handoff-child',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      title: 'still running step',
    });
    await controller.cancelPendingAndTurn();
    expect(controller.store.hasActiveBackgroundTasks()).toBe(false);
    const turn1 = controller.store.transcript.getVisibleTurns()[1]!;
    expect(turn1.status).toBe('cancelled');
    expect(turn1.toolCalls.find(t => t.toolCallId === 'tc-handoff-child')?.status).toBe('cancelled');

    // P2-2 (ACP exit): Turn 2 ends RPC with background tool still running, then ACP crashes ->
    // active turn and running tool card must be finalized (not left running)!
    await controller.submitInput('crash bg');
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    latestServer!.crash(1);
    await waitFor(() => controller.store.getState().connectionStatus === 'crashed');
    const turn2 = controller.store.transcript.getVisibleTurns()[2]!;
    expect(turn2.status).toBe('error');
    expect(turn2.toolCalls.find(t => t.toolCallId === 'tc-crash-bg')?.status).not.toBe('running');
    expect(controller.store.hasActiveBackgroundTasks()).toBe(false);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('P2 regressions: hidden mode keeps pending tool visible, Ctrl+O + manual Read group collapse sticks, and Ctrl+T preserves non-evicted prose after GoneEvent', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const releaseTurn = Promise.withResolvers<void>();
    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-p2-ui', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Earlier prose block.' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Middle reasoning.' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Surviving later prose block.' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-r1',
              name: 'read_file',
              kind: 'read',
              status: 'completed',
              title: 'File /w/one.ts',
              locations: [{ path: '/w/one.ts' }],
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-r2',
              name: 'read_file',
              kind: 'read',
              status: 'completed',
              title: 'File /w/two.ts',
              locations: [{ path: '/w/two.ts' }],
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-p2-ui',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-pending-1',
              name: 'run_command',
              kind: 'execute',
              status: 'pending',
              title: 'Queued command',
            },
          },
        });
        void releaseTurn.promise.then(() => {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-p2-ui',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-pending-1',
                status: 'completed',
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: { ...DEFAULT_CONFIG, ui: { ...DEFAULT_CONFIG.ui, tool_display: 'hidden' } },
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const p = controller.submitInput('check ui edge cases');
    await waitFor(() => replayNodes().has('main.t0-tc-pending-1'));

    // P2-6a: In `hidden` mode, a `pending` tool is still mounted directly under `main` (not inside hidden `omp.activity`)
    const midNodes = replayNodes();
    expect(midNodes.get('main.t0-tc-pending-1')?.k).toBe('tool');
    expect(midNodes.get('main.t0-tc-pending-1')?.p['status']).toBe('pending');
    expect(midNodes.get('main.t0-activity-tc-r1')?.p['hidden']).toBe(true);

    releaseTurn.resolve();
    await p;
    await waitFor(() => !controller.store.getState().isStreaming);

    // Switch to `all`, expand all with Ctrl+O, then manually collapse the Read group -> must stick!
    controller.store.setToolDisplayMode('all');
    controller.scheduler.renderNow();
    await waitFor(() => replayNodes().has('main.t0-read-group-tc-r1'));
    host.input.emit('\x0f');
    await waitFor(() => replayNodes().get('main.t0-read-group-tc-r1')?.p['collapsed'] === false);
    host.input.emitTspEvent({
      ev: 'toggle',
      sf: 'oma',
      id: 'main.t0-read-group-tc-r1',
      collapsed: true,
    });
    await waitFor(() => replayNodes().get('main.t0-read-group-tc-r1')?.p['collapsed'] === true);
    expect(controller.store.getState().expandedToolGroups['turn-0:read-group-tc-r1']).toBe(false);

    // P2-6c: Evict the first prose node via Tern GoneEvent, then hide thoughts via Ctrl+T ->
    // the second (non-evicted) prose block must keep its own stable node ID and remain visible!
    const beforeEvict = replayNodes();
    const firstMdEntry = [...beforeEvict.entries()].find(
      ([, n]) => n.k === 'md' && n.p['text'] === 'Earlier prose block.'
    );
    const secondMdEntry = [...beforeEvict.entries()].find(
      ([, n]) => n.k === 'md' && n.p['text'] === 'Surviving later prose block.'
    );
    expect(firstMdEntry).toBeDefined();
    expect(secondMdEntry).toBeDefined();
    const firstParentId = firstMdEntry![0].slice(0, firstMdEntry![0].lastIndexOf('.'));
    const secondParentId = secondMdEntry![0].slice(0, secondMdEntry![0].lastIndexOf('.'));
    expect(firstParentId).not.toBe(secondParentId);

    const opsBeforeGone = host.allOps.length;
    host.input.emitTspEvent({ ev: 'gone', sf: 'oma', ids: [firstParentId] });
    await waitFor(() => controller.scheduler.isEvicted(firstParentId));

    host.input.emit('\x14'); // Ctrl+T hide thinking
    await waitFor(() => controller.store.getState().showThinking === false);
    const opsAfterGone = host.allOps.slice(opsBeforeGone);
    // Protocol-level Gone handling must emit zero ops (including no redundant `del`) targeting the evicted node
    expect(
      opsAfterGone.some(
        op =>
          typeof op[1] === 'string' &&
          (op[1] === firstParentId || op[1].startsWith(`${firstParentId}.`))
      )
    ).toBe(false);
    const afterCtrlT = replayNodes();
    expect(afterCtrlT.has(secondParentId)).toBe(true);
    expect(afterCtrlT.get(secondMdEntry![0])?.p['text']).toBe('Surviving later prose block.');

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Review Round 2 P1/P2 regressions: /new session epoch & buffered early updates, non-destructive draft mention removal, permanent cancelled/completed task state, and swarm reply/worker separation', async () => {
    const tmp = makeTempDir();
    const swarmDir = join(tmp, 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'worker-1': { role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false },
        },
      }),
      'utf8',
    );
    writeFileSync(join(swarmDir, 'board.jsonl'), '', 'utf8');

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let sessionNum = 0;
    const releaseOldPrompt = Promise.withResolvers<void>();
    const releaseNewSession = Promise.withResolvers<void>();
    let serverRef: { send: (msg: Record<string, unknown>) => void } | null = null;

    acp.setHandler((msg, server) => {
      serverRef = server;
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === 'session/new') {
        sessionNum += 1;
        if (sessionNum === 1) {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-r2-1', configOptions: [] } });
        } else {
          // While `session/new` for sess-r2-2 is in flight:
          // - stale old-session chunk arrives (must be discarded!)
          // - early new-session `available_commands_update` arrives (must be buffered & applied!)
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'STALE_INFLIGHT_LEAK' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-2',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'fresh-cmd', description: 'Early command for new session' }],
              },
            },
          });
          void releaseNewSession.promise.then(() => {
            server.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'sess-r2-2', configOptions: [] },
            });
          });
        }
      } else if (msg.method === 'session/prompt') {
        const params = msg.params as { sessionId: string };
        if (params.sessionId === 'sess-r2-1') {
          // Stays open across `/new`, then resolves late AFTER we switched to sess-r2-2
          void releaseOldPrompt.promise.then(() => {
            server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        } else {
          // On sess-r2-2: swarm_wait + empty whitespace chunk (must NOT clear wait) + visible reply
          // while worker snapshot still lags as `working` at `end_turn`!
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-2',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-sw-r2',
                name: 'swarm_wait',
                kind: 'other',
                status: 'in_progress',
                title: 'swarm_wait',
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-2',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-sw-r2',
                status: 'completed',
              },
            },
          });
          // Empty/whitespace chunk must NOT clear waiting state
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-2',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '   ' },
              },
            },
          });
          // Actual visible coordinator reply
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2-2',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'All swarm tasks finished!' },
              },
            },
          });
          server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      swarmDir,
      swarmPollIntervalMs: 25,
      backgroundDoneGraceMs: 30,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // P2-1: Removing a file attachment preserves Python indentation, double spaces inside strings, and cursor position!
    const pythonDraft = 'def f():\n    x = "a  b"\n    # ref @foo.py here\n    return x';
    controller.store.draft.setText(pythonDraft, 12); // cursor inside `"a  b"` line
    controller.store.addAttachment({
      id: 'att-py-1',
      kind: 'file',
      name: 'foo.py',
      ext: 'py',
      mime: 'text/x-python',
      path: 'foo.py',
    });
    controller.scheduler.renderNow();
    const rmIcon = host.findWireNodes(n => n.k === 'icon' && n.p?.['title'] === 'Remove attachment')[0];
    expect(rmIcon).toBeDefined();
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: rmIcon!.id, act: 'remove' });
    await waitFor(() => controller.store.getState().pendingAttachments.length === 0);
    expect(controller.store.draft.text).toBe('def f():\n    x = "a  b"\n    # ref here\n    return x');
    expect(controller.store.draft.cursor).toBe(12);
    controller.store.draft.reset();

    // P1-1: Start a slow prompt on sess-r2-1, then run `/new` while prompt is still in flight
    await controller.submitInput('long old turn');
    await waitFor(() => controller.store.getState().isStreaming);
    const newSessionPromise = controller.submitInput('/new');
    // Before `session/new` resolves, verify `sessionId` is already cleared and stale leak did NOT enter transcript
    await waitFor(() => controller.store.getState().sessionId === null);
    expect(controller.store.transcript.getVisibleTurns()).toHaveLength(0);

    releaseNewSession.resolve();
    await newSessionPromise;
    await waitFor(() => controller.store.getState().sessionId === 'sess-r2-2');
    // Stale old-session chunk was discarded, while early new-session command was buffered & applied!
    expect(controller.store.transcript.getVisibleTurns()).toHaveLength(0);
    expect(controller.store.commands.getAll().some(c => c.name === 'fresh-cmd')).toBe(true);

    // Now let the old session's late prompt response arrive -> must NOT emit `state=done` or touch sess-r2-2!
    const writesBeforeOldResolve = host.rawWrites.join('').length;
    releaseOldPrompt.resolve();
    await new Promise(r => setTimeout(r, 40));
    expect(host.rawWrites.join('').slice(writesBeforeOldResolve)).not.toContain('7501;state=done');

    // P2-2: Cancelled tool card stays `cancelled` on late `completed`; completed handoff task stays `completed` on late title update
    const tTool = controller.store.transcript.beginUserTurn('cancel & handoff test');
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-cancel-persist',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      title: 'slow job',
    });
    controller.store.transcript.finalizeBackgroundTurn({
      terminalToolStatus: 'cancelled',
      terminalTurnStatus: 'cancelled',
    });
    expect(tTool.toolCalls[0]?.status).toBe('cancelled');
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-cancel-persist',
      status: 'completed',
    });
    expect(tTool.toolCalls[0]?.status).toBe('cancelled');

    const tHandoff = controller.store.transcript.beginUserTurn('completed handoff stays terminal');
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-bg-done',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      title: 'bg job',
      content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: sess-r2-2/task-77' } }],
    });
    expect(controller.store.transcript.completeBackgroundTask('sess-r2-2/task-77', 'completed')).toBe(true);
    expect(controller.store.transcript.hasActiveBackgroundTasks()).toBe(false);
    // Late incremental title-only update on `tc-bg-done` must NOT resurrect the completed task back to `running`!
    controller.store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-bg-done',
      title: 'bg job (renamed)',
    });
    expect(controller.store.transcript.hasActiveBackgroundTasks()).toBe(false);
    controller.store.transcript.finishActiveTurn('end_turn');
    expect(tHandoff.status).toBe('done');

    // P2-3: On sess-r2-2, swarm worker is still `working` when coordinator emits visible reply + `end_turn`.
    // Once watcher sees worker transition to `waiting`, OSC 7501 `state=done` MUST fire!
    await waitFor(() => controller.store.isSwarmWorking === true);
    const writesBeforeSwarm = host.rawWrites.join('').length;
    await controller.submitInput('finish swarm');
    await waitFor(() => !controller.store.getState().isStreaming);
    // While worker-1 is still `working`, `done` must not have fired yet
    await new Promise(r => setTimeout(r, 40));
    expect(host.rawWrites.join('').slice(writesBeforeSwarm)).not.toContain('7501;state=done');

    // Transition swarm members to `waiting` (no second coordinator reply arrives!) -> deferred `done` must fire!
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Test Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'worker-1': { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
        },
      }),
      'utf8',
    );
    await waitFor(() => host.rawWrites.join('').slice(writesBeforeSwarm).includes('7501;state=done'));

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Review Round 3 P1/P2 regressions: rapid double /new preserves latest command buffer, late anchor save does not overwrite OSC anchor, and stale permission/elicitation requests are rejected cleanly', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let newCount = 0;
    const releaseNew2 = Promise.withResolvers<void>();
    const releaseNew3 = Promise.withResolvers<void>();
    const releaseOldSave = Promise.withResolvers<void>();
    const serverResponses: Array<{ id: unknown; result: unknown }> = [];
    let serverRef: { send: (msg: Record<string, unknown>) => void } | null = null;

    acp.setHandler((msg, server) => {
      serverRef = server;
      if (msg.id !== undefined && msg.method === undefined) {
        serverResponses.push({ id: msg.id, result: msg.result });
        return;
      }
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === 'session/new') {
        newCount += 1;
        if (newCount === 1) {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-kept', configOptions: [] } });
        } else if (newCount === 2) {
          void releaseNew2.promise.then(() => {
            server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-superseded', configOptions: [] } });
          });
        } else {
          // Third session (second `/new`) pushes an early slash command BEFORE resolving
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-current',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'final-cmd', description: 'Must survive superseded /new finally' }],
              },
            },
          });
          void releaseNew3.promise.then(() => {
            server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-current', configOptions: [] } });
          });
        }
      } else if (msg.method === 'session/prompt') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const basePreviewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    let holdKeptSave = false;
    const delayedPreviewStore = Object.assign(Object.create(Object.getPrototypeOf(basePreviewStore)), basePreviewStore, {
      async save(input: Parameters<PreviewStore['save']>[0]): Promise<string> {
        const savedPath = await basePreviewStore.save(input);
        if (input.sessionId === 'sess-kept' && holdKeptSave) {
          await releaseOldSave.promise;
        }
        return savedPath;
      },
    }) as PreviewStore;

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: delayedPreviewStore,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;
    expect(controller.store.getState().sessionId).toBe('sess-kept');

    // Trigger a prompt on `sess-kept` whose post-turn anchor `save()` will resolve LATE after we switch sessions
    holdKeptSave = true;
    await controller.submitInput('trigger delayed anchor save');
    await waitFor(() => !controller.store.getState().isStreaming);

    // P1-2: Trigger TWO consecutive `/new` calls while neither has resolved yet!
    const firstNew = controller.submitInput('/new');
    await waitFor(() => newCount === 2);
    const secondNew = controller.submitInput('/new');
    await waitFor(() => newCount === 3);

    // First (superseded) `/new` resolves FIRST and runs its `finally` block -> must NOT wipe second `/new`'s command buffer!
    releaseNew2.resolve();
    await firstNew;
    // Now second `/new` resolves -> must apply its buffered `final-cmd`!
    releaseNew3.resolve();
    await secondNew;
    await waitFor(() => controller.store.getState().sessionId === 'sess-current');
    expect(controller.store.commands.getAll().some(c => c.name === 'final-cmd')).toBe(true);

    // P2-1a: Now let `sess-kept`'s delayed anchor `save()` resolve -> OSC 1337 SetUserVar must NOT revert to `sess-kept.json`!
    const writesBeforeLateAnchor = host.rawWrites.join('').length;
    releaseOldSave.resolve();
    await new Promise(r => setTimeout(r, 40));
    const lateOsc = host.rawWrites.join('').slice(writesBeforeLateAnchor);
    expect(lateOsc).not.toContain('SetUserVar=omp_session_file=');

    // P2-1b: Stale reverse server requests (`session/request_permission` & `elicitation/create`) carrying old sessionId
    // must be automatically cancelled without mounting into `sess-current` UI!
    serverRef!.send({
      jsonrpc: '2.0',
      id: 9001,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-kept',
        toolCall: { toolCallId: 'tc-stale-perm', title: 'stale rm' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    serverRef!.send({
      jsonrpc: '2.0',
      id: 9002,
      method: 'elicitation/create',
      params: {
        sessionId: 'sess-kept',
        mode: 'form',
        message: 'Stale question',
        requestedSchema: { type: 'object', properties: { q1: { type: 'string' } } },
      },
    });
    await waitFor(
      () =>
        serverResponses.some(r => r.id === 9001) &&
        serverResponses.some(r => r.id === 9002)
    );
    expect(controller.store.approvals.hasPending()).toBe(false);
    expect(controller.store.getState().activeQuestion).toBeNull();
    expect(serverResponses.find(r => r.id === 9001)?.result).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(serverResponses.find(r => r.id === 9002)?.result).toEqual({ action: 'cancel' });

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('Review Round 4 P1 regression: interleaved /resume and /new in BOTH directions preserve latest session, discard old replay, keep early commands, and leave scheduler unsuspended', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let newCount = 0;
    let loadCount = 0;
    let closeStarted = 0;
    let holdFirstClose = true;
    const releaseFirstClose = Promise.withResolvers<void>();
    const releaseReplay2 = Promise.withResolvers<void>();
    const releaseNewAfterReplay = Promise.withResolvers<void>();
    const loadedSessionIds: string[] = [];

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/list') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              {
                sessionId: 'sess-hist-1',
                cwd: tmp,
                title: 'Historical Session 1',
                updatedAt: '2026-11-22T10:00:00Z',
              },
              {
                sessionId: 'sess-hist-2',
                cwd: tmp,
                title: 'Historical Session 2',
                updatedAt: '2026-11-22T11:00:00Z',
              },
            ],
          },
        });
      } else if (msg.method === 'session/new') {
        newCount += 1;
        if (newCount === 1) {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-init', configOptions: [] } });
        } else if (newCount === 2) {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-new-wins', configOptions: [] } });
        } else {
          // Third `/new` (started WHILE `sess-hist-2` is mid-replay):
          // Old replay emits a trailing message, while new session emits its early slash command!
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-hist-2',
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'STALE_REPLAY_MESSAGE_MUST_NOT_LEAK' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-after-replay',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'after-replay-cmd', description: 'Early command after replay' }],
              },
            },
          });
          void releaseNewAfterReplay.promise.then(() => {
            server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-after-replay', configOptions: [] } });
          });
        }
      } else if (msg.method === 'session/close') {
        closeStarted += 1;
        if (holdFirstClose) {
          holdFirstClose = false;
          void releaseFirstClose.promise.then(() => {
            server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
          });
        } else {
          server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      } else if (msg.method === 'session/load') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        loadedSessionIds.push(sid);
        loadCount += 1;
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: `History turn of ${sid}` },
            },
          },
        });
        void releaseReplay2.promise.then(() => {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } });
        });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 80,
    });

    const runPromise = controller.run();
    await controller.readyPromise;
    expect(controller.store.getState().sessionId).toBe('sess-init');

    // Direction 1: Activate `/resume` for `sess-hist-1` -> blocks on `session/close` ->
    // `/new` completes -> release old `/resume`'s `closeSession` -> MUST NOT load `sess-hist-1` or revert UI!
    await controller.submitInput('/resume sess-hist-1');
    await waitFor(() => controller.store.getState().picker?.selectedId === 'sess-hist-1');
    host.input.emit('\r');
    await waitFor(() => closeStarted === 1);

    await controller.submitInput('/new');
    await waitFor(() => controller.store.getState().sessionId === 'sess-new-wins');
    releaseFirstClose.resolve();
    await new Promise(r => setTimeout(r, 40));
    expect(controller.store.getState().sessionId).toBe('sess-new-wins');
    expect(loadedSessionIds).not.toContain('sess-hist-1');
    expect(controller.scheduler.suspended).toBe(false);

    // Direction 2: Activate `/resume` for `sess-hist-2` -> actively replaying -> trigger `/new` mid-replay ->
    // new session must NOT inherit old replay message, MUST keep its own early command,
    // and scheduler MUST NOT remain suspended!
    await controller.submitInput('/resume sess-hist-2');
    await waitFor(() => controller.store.getState().picker?.selectedId === 'sess-hist-2');
    host.input.emit('\r');
    await waitFor(() => loadCount === 1 && controller.store.getState().isReplaying === true);
    expect(controller.scheduler.suspended).toBe(true);

    const newDuringReplay = controller.submitInput('/new');
    await waitFor(() => newCount === 3);
    releaseReplay2.resolve();
    await new Promise(r => setTimeout(r, 30));
    releaseNewAfterReplay.resolve();
    await newDuringReplay;

    await waitFor(() => controller.store.getState().sessionId === 'sess-after-replay');
    expect(controller.store.getState().isReplaying).toBe(false);
    expect(controller.scheduler.suspended).toBe(false);
    expect(controller.store.transcript.getVisibleTurns()).toHaveLength(0);
    expect(controller.store.commands.getAll().some(c => c.name === 'after-replay-cmd')).toBe(true);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('OMP parity P1/P2 regressions: isolated SendEvent, /resume crash recovery + Retry, 1-credit Gone filtering, model Esc guard, quoted @mentions, Git wrap, progressive /resume search, and no-prefs /settings fallback', async () => {
    const tmp = makeTempDir();
    const spacedDir = join(tmp, 'my folder');
    mkdirSync(spacedDir, { recursive: true });
    const spacedFile = join(spacedDir, 'space note.txt');
    writeFileSync(spacedFile, 'SPACED_FILE_CONTENT_OK\n', 'utf8');

    // -----------------------------------------------------------------------
    // Part A: Isolated SendEvent, Model Picker Esc guard, quoted @mention +
    //         completion refresh, Git wrap prop, and progressive /resume search
    // -----------------------------------------------------------------------
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await previewStore.save({
      sessionId: 'sess-cached-preview',
      cwd: tmp,
      title: 'Cached Title',
      updatedAt: '2026-11-22T12:00:00Z',
      turnCount: 2,
      preview: [
        { role: 'user', text: 'Investigate quantum_flux_capacitor timeout' },
      ],
    });

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const promptsReceived: Array<Array<Record<string, unknown>>> = [];
    const configOptionCalls: Array<{ configId: string; value: string }> = [];
    const releaseRemoteList = Promise.withResolvers<void>();
    let crashOnNextClose = false;
    const loadedSessionsOnRetry: string[] = [];

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          },
        });
      } else if (msg.method === 'session/new') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-main-1',
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'model-a',
                options: [
                  { value: 'model-a', name: 'Model A' },
                  { value: 'model-b', name: 'Model B' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thinking',
                type: 'select',
                currentValue: 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        });
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId: string; value: string };
        configOptionCalls.push(p);
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                type: 'select',
                currentValue: p.configId === 'model' ? p.value : 'model-a',
                options: [
                  { value: 'model-a', name: 'Model A' },
                  { value: 'model-b', name: 'Model B' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thinking',
                type: 'select',
                currentValue: p.configId === 'thought_level' ? p.value : 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          },
        });
      } else if (msg.method === 'session/prompt') {
        const p = msg.params as { prompt: Array<Record<string, unknown>> };
        promptsReceived.push(p.prompt);
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/list') {
        void releaseRemoteList.promise.then(() => {
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessions: [
                {
                  sessionId: 'sess-cached-preview',
                  cwd: tmp,
                  title: 'Cached Title',
                  updatedAt: '2026-11-22T12:00:00Z',
                },
              ],
            },
          });
        });
      } else if (msg.method === 'session/close') {
        if (crashOnNextClose) {
          crashOnNextClose = false;
          server.crash(1);
          return;
        }
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/load') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        loadedSessionsOnRetry.push(sid);
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid, configOptions: [] },
        });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore,
      configPath: join(tmp, 'config.toml'),
      gitExec: async args => {
        if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${tmp}\n` };
        if (args[0] === 'status') return { exitCode: 0, stdout: ' M a.ts\0' };
        if (args[0] === 'symbolic-ref') return { exitCode: 0, stdout: 'main\n' };
        if (args.includes('--numstat')) return { exitCode: 0, stdout: '1\t0\ta.ts\n' };
        if (args.includes('diff')) return { exitCode: 0, stdout: '@@ -1,1 +1,2 @@\n a\n+b\n' };
        return { exitCode: 0, stdout: '' };
      },
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 20,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1) P1-1: Native `send` event isolation — draft text + image attachment stay untouched!
    controller.store.draft.setText('my unfinished draft');
    controller.store.addAttachment({
      id: 'img-draft-1',
      kind: 'image',
      name: 'draft.png',
      mime: 'image/png',
      base64Data: 'AAAA',
    });
    // Blank native send must be rejected without touching draft or attachments
    host.input.emitTspEvent({ ev: 'send', sf: 'oma', id: EDITOR_NODE_ID, text: '   ' });
    await new Promise(r => setTimeout(r, 30));
    expect(promptsReceived).toHaveLength(0);
    expect(controller.store.draft.text).toBe('my unfinished draft');
    expect(controller.store.getState().pendingAttachments).toHaveLength(1);

    // Standalone non-blank send must NOT include draft image and must preserve draft + attachment
    host.input.emitTspEvent({ ev: 'send', sf: 'oma', id: EDITOR_NODE_ID, text: 'standalone prompt' });
    await waitFor(() => promptsReceived.length === 1);
    expect(promptsReceived[0]!.some(b => b['type'] === 'image')).toBe(false);
    expect(promptsReceived[0]!.some(b => b['type'] === 'text' && b['text'] === 'standalone prompt')).toBe(true);
    expect(controller.store.draft.text).toBe('my unfinished draft');
    expect(controller.store.getState().pendingAttachments).toHaveLength(1);
    controller.store.draft.reset();
    controller.store.clearAttachments();

    // 2) Quoted @mention with spaces resolves standalone (e.g. recalled from history) without attachment sidecar
    await controller.submitInput('Check @"my folder/space note.txt" please');
    await waitFor(() => promptsReceived.length === 2);
    const spacedResBlock = promptsReceived[1]!.find(b => b['type'] === 'resource') as
      | { resource?: { text?: string } }
      | undefined;
    expect(spacedResBlock?.resource?.text).toContain('SPACED_FILE_CONTENT_OK');

    // 3) P2-2: Model picker Esc while highlighting a DIFFERENT model must NOT mutate current model thinking
    await controller.submitInput('/model');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    // Move selection to `model-b` (NOT current `model-a`), change thinking to `high`, press Esc
    controller.store.setPickerSelected('model-b');
    controller.store.setModelPickerThinking('high');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);
    expect(configOptionCalls).toHaveLength(0);
    expect(controller.store.getState().controls.currentThoughtLevel).toBe('low');

    // Highlighting the CURRENT model `model-a`, changing thinking to `high`, pressing Esc DOES commit
    await controller.submitInput('/model');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    expect(controller.store.getState().picker?.selectedId).toBe('model-a');
    controller.store.setModelPickerThinking('high');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().controls.currentThoughtLevel === 'high');
    expect(configOptionCalls.some(c => c.configId === 'thought_level' && c.value === 'high')).toBe(true);

    // 4) Git overlay passes `wrap` prop directly onto `<diff>` node
    await controller.submitInput('/git');
    await waitFor(() => controller.store.getState().gitOverlay?.diff?.kind === 'diff');
    host.input.emit('w');
    await waitFor(() => controller.store.getState().gitOverlay?.wrap === true);
    const hasWrapSetOp = host.allOps.some(
      op =>
        op[0] === 'set' &&
        typeof op[1] === 'string' &&
        op[1].includes('diff-') &&
        (op[2] as Record<string, unknown>)?.['wrap'] === true
    );
    expect(hasWrapSetOp).toBe(true);
    host.input.emit('q');
    await waitFor(() => controller.store.getState().gitOverlay === null);

    // 5) Progressive /resume displays local cached preview BEFORE remote session/list returns,
    //    AND searches preview body text (`quantum_flux_capacitor`)!
    await controller.submitInput('/resume quantum_flux_capacitor');
    await waitFor(
      () =>
        controller.store.getState().picker?.kind === 'resume' &&
        controller.store.getState().picker?.selectedId === 'sess-cached-preview'
    );
    expect(controller.store.getState().picker?.loading).toBe(true);
    releaseRemoteList.resolve();
    await waitFor(() => controller.store.getState().picker?.loading === false);

    // 6) P1-2: ACP exits during `session/close` of `/resume` -> renderer MUST NOT stay suspended,
    //    crash banner MUST render on wire, and Retry MUST recover last committed session ID (`sess-main-1`)!
    crashOnNextClose = true;
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().connectionStatus === 'crashed');
    expect(controller.scheduler.suspended).toBe(false);
    expect(controller.store.getState().isReplaying).toBe(false);
    const crashNodes = host.findWireNodes(n => n.id.endsWith('crash-banner'));
    expect(crashNodes.length).toBeGreaterThan(0);

    // Trigger Retry button -> reloads `sess-main-1`
    const retryBtn = host.findWireNodes(n => n.id.endsWith('crash-banner.end'));
    expect(retryBtn.length).toBeGreaterThan(0);
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: retryBtn[retryBtn.length - 1]!.id, act: 'click' });
    await waitFor(
      () =>
        loadedSessionsOnRetry.includes('sess-main-1') &&
        controller.store.getState().sessionId === 'sess-main-1' &&
        controller.store.getState().connectionStatus === 'ready'
    );
    expect(controller.store.getState().sessionId).toBe('sess-main-1');

    await controller.shutdown({ cleanExit: true });
    await runPromise;

    // -----------------------------------------------------------------------
    // Part B: P1-3 (1-credit Gone filtering before ACK flush) & no-prefs /settings fallback
    // -----------------------------------------------------------------------
    const hostB = new FakeTernHost({
      credits: 1,
      autoAck: true,
      kinds: ['col', 'row', 'text', 'md', 'card', 'button', 'tabs', 'overlay', 'editor', 'status'],
      features: ['blobs', 'settle', 'dock', 'scroll'],
    });
    const sessionB = await createConnectedSession(hostB);
    const acpB = new MockAcpHarness();
    acpB.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-b', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-b',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First reply chunk' } },
          },
        });
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controllerB = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: sessionB,
      output: hostB.safeOutput,
      acpSpawn: acpB.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions-b') }),
      configPath: join(tmp, 'config-b.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const runB = controllerB.run();
    await controllerB.readyPromise;

    // Verify no-prefs fallback: `/settings` opens fallback card overlay with ZERO `k: 'prefs'` nodes
    expect(controllerB.store.getState().supportsPrefs).toBe(false);
    await controllerB.submitInput('/settings');
    await waitFor(() => controllerB.store.getState().settings !== null);
    expect(hostB.findWireNodes(n => n.k === 'prefs')).toHaveLength(0);
    expect(hostB.findWireNodes(n => n.id === 'layer.settings.fallback-card')).not.toHaveLength(0);
    hostB.input.emit('\x1b');
    await waitFor(() => controllerB.store.getState().settings === null);

    // P1-3: 1-credit flow control + Gone BEFORE ACK flush
    await controllerB.submitInput('hi');
    await waitFor(
      () =>
        controllerB.store.transcript.turns.length === 1 &&
        !controllerB.store.getState().isStreaming &&
        hostB.findWireNodes(n => n.k === 'md' && n.p?.['text'] === 'First reply chunk').length > 0 &&
        !controllerB.surface.blocked
    );
    const replyMdNode = hostB.findWireNodes(
      n => n.k === 'md' && n.p?.['text'] === 'First reply chunk'
    )[0]!;
    const evictedAssistantId = replyMdNode.id.slice(0, replyMdNode.id.lastIndexOf('.'));
    expect(evictedAssistantId.startsWith('main.t0-')).toBe(true);

    // Pause autoAck, send one frame to exhaust the 1 credit, then mutate the evicted turn + trigger Gone BEFORE ACK!
    hostB.setAutoAck(false);
    controllerB.store.pushToast('fill-credit', 'info');
    controllerB.scheduler.renderNow();
    const blockedSeq = controllerB.surface.seq;
    expect(controllerB.surface.blocked).toBe(true);

    // Append text to the soon-to-be-evicted node while blocked, then deliver Gone followed immediately by ACK
    controllerB.store.transcript.turns[0]!.assistantSegments[0]!.text += ' TRAILING_AFTER_GONE';
    controllerB.scheduler.renderNow();

    const opsBeforeGoneAck = hostB.allOps.length;
    hostB.input.emitTspEvent({ ev: 'gone', ids: [evictedAssistantId] });
    hostB.ackFrame('oma', blockedSeq);
    await new Promise(r => setTimeout(r, 30));

    // Re-enable autoAck and render another frame to ensure NO trailing `del` is emitted either!
    hostB.setAutoAck(true);
    controllerB.store.pushToast('after-gone-frame', 'info');
    controllerB.scheduler.renderNow();
    await new Promise(r => setTimeout(r, 30));

    const opsAfterGone = hostB.allOps.slice(opsBeforeGoneAck);
    const offendingOps = opsAfterGone.filter(op => {
      const target = typeof op[1] === 'string' ? op[1] : '';
      return target === evictedAssistantId || target.startsWith(`${evictedAssistantId}.`);
    });
    expect(offendingOps).toHaveLength(0);
    // Semantic transcript history remains intact for `/copy` and `/export`
    expect(controllerB.store.transcript.getAssistantMarkdownByReverseIndex(1)).toContain('First reply chunk');

    await controllerB.shutdown({ cleanExit: true });
    await runB;
  });

  test('OMP parity Round 2 regressions: isolated passthrough send, comma @mention round-trip, suspended ACK guard, /resume fast-fail rejection handling, deferred settleTurn, equal-length tool output update, and per-surface Gone routing', async () => {
    const tmp = makeTempDir();
    writeFileSync(join(tmp, 'a'), 'UNRELATED_FILE_A_CONTENT\n', 'utf8');
    writeFileSync(join(tmp, 'a,b.txt'), 'TARGET_COMMA_FILE_CONTENT\n', 'utf8');

    const host = new FakeTernHost({ credits: 1, autoAck: true });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const promptsReceived: Array<Array<Record<string, unknown>>> = [];
    let failNextSessionList = false;
    const holdReplayLoad = Promise.withResolvers<void>();
    let promptSeq = 0;

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          },
        });
      } else if (msg.method === 'session/new') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-r2', configOptions: [] },
        });
      } else if (msg.method === 'session/list') {
        if (failNextSessionList) {
          failNextSessionList = false;
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'fast session/list failure' },
          });
          return;
        }
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              {
                sessionId: 'sess-replay-hold',
                cwd: tmp,
                title: 'Held Replay Session',
                updatedAt: '2026-11-22T15:00:00Z',
              },
            ],
          },
        });
      } else if (msg.method === 'session/load') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'PARTIAL_REPLAY_MUST_NOT_LEAK_ON_ACK' },
            },
          },
        });
        void holdReplayLoad.promise.then(() => {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } });
        });
      } else if (msg.method === 'session/prompt') {
        promptSeq += 1;
        const p = msg.params as { prompt: Array<Record<string, unknown>> };
        promptsReceived.push(p.prompt);
        if (promptSeq === 3) {
          // Turn with tool call whose output will later be replaced with equal-length string
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-eqlen',
                title: 'Run check',
                kind: 'execute',
                status: 'completed',
                rawOutput: 'before',
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done turn 3' },
              },
            },
          });
        } else if (promptSeq === 4) {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r2',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Turn 4 active' },
              },
            },
          });
        }
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const slowPreviewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const origLoadMap = slowPreviewStore.loadMap.bind(slowPreviewStore);
    let delayPreviewLoad = false;
    slowPreviewStore.loadMap = async () => {
      if (delayPreviewLoad) {
        delayPreviewLoad = false;
        await new Promise(r => setTimeout(r, 40));
      }
      return origLoadMap();
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: slowPreviewStore,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 20,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1) P1-1: Standalone native `send('/compact')` passthrough MUST preserve draft + image attachment
    controller.store.draft.setText('keep this draft');
    controller.store.addAttachment({
      id: 'img-keep-1',
      kind: 'image',
      name: 'keep.png',
      mime: 'image/png',
      base64Data: 'BBBB',
    });
    host.input.emitTspEvent({ ev: 'send', sf: 'oma', id: EDITOR_NODE_ID, text: '/compact' });
    await waitFor(() => promptsReceived.length === 1);
    expect(promptsReceived[0]!.some(b => b['type'] === 'text' && b['text'] === '/compact')).toBe(true);
    expect(promptsReceived[0]!.some(b => b['type'] === 'image')).toBe(false);
    expect(controller.store.draft.text).toBe('keep this draft');
    expect(controller.store.getState().pendingAttachments).toHaveLength(1);
    controller.store.draft.reset();
    controller.store.clearAttachments();

    // 2) P1-2: `@` completion for `a,b.txt` quotes as `@"a,b.txt"` so submission attaches ONLY `a,b.txt` (never `a`)
    const { applyTriggerReplacement, detectCompletionTrigger } = await import('../src/editor/trigger');
    const trig = detectCompletionTrigger('check @a,b', 10);
    expect(trig?.kind).toBe('file');
    const rep = applyTriggerReplacement('check @a,b', trig!, 'a,b.txt');
    expect(rep.text).toBe('check @"a,b.txt" ');
    await controller.submitInput(rep.text);
    await waitFor(() => promptsReceived.length === 2);
    const resBlocks = promptsReceived[1]!.filter(b => b['type'] === 'resource') as Array<{
      resource?: { text?: string; uri?: string };
    }>;
    expect(resBlocks).toHaveLength(1);
    expect(resBlocks[0]!.resource?.text).toContain('TARGET_COMMA_FILE_CONTENT');
    expect(resBlocks.some(b => b.resource?.text?.includes('UNRELATED_FILE_A_CONTENT'))).toBe(false);

    // 3) P2-2: Historical completed tool output replaced with equal-length string (`before` -> `after!`) MUST re-render
    await controller.submitInput('run tool turn');
    await waitFor(
      () =>
        promptsReceived.length === 3 &&
        !controller.store.getState().isStreaming &&
        !controller.surface.blocked
    );
    await controller.submitInput('next turn to make turn 2 historical');
    await waitFor(
      () =>
        promptsReceived.length === 4 &&
        !controller.store.getState().isStreaming &&
        !controller.surface.blocked
    );
    const opsBeforeEqualReplace = host.allOps.length;
    controller.store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-eqlen',
      status: 'completed',
      rawOutput: 'after!',
    });
    controller.scheduler.renderNow();
    await waitFor(() => !controller.surface.blocked);
    const opsAfterEqualReplace = JSON.stringify(host.allOps.slice(opsBeforeEqualReplace));
    expect(opsAfterEqualReplace).toContain('after!');

    // 4) P1-4: `/resume` fast ACP failure while preview load is still in flight MUST NOT trigger unhandledRejection
    const unhandledErrors: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandledErrors.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      failNextSessionList = true;
      delayPreviewLoad = true;
      await controller.submitInput('/resume');
      await waitFor(() =>
        Boolean(controller.store.getState().picker?.error?.includes('fast session/list failure'))
      );
      await new Promise(r => setTimeout(r, 30));
      expect(unhandledErrors).toHaveLength(0);
      host.input.emit('\x1b');
      await waitFor(() => controller.store.getState().picker === null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // 5) P2-1: `settleTurn` while blocked on 1-credit deferred render MUST settle real `main.t<idx>-*` (never `main.turn-<idx>`)
    await waitFor(() => !controller.surface.blocked);
    host.setAutoAck(false);
    controller.store.pushToast('exhaust-credit-for-settle', 'info');
    controller.scheduler.renderNow();
    const settleBlockedSeq = controller.surface.seq;
    expect(controller.surface.blocked).toBe(true);

    // Add a new turn while blocked, schedule deferred render, and call settleTurn(newTurnIdx) before ACK
    const deferredTurn = controller.store.transcript.beginUserTurn('deferred settle prompt', []);
    controller.store.applySessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Deferred turn body' },
    });
    controller.store.transcript.finishActiveTurn('end_turn');
    controller.scheduler.renderNow();
    controller.scheduler.settleTurn(deferredTurn.index);

    const opsBeforeSettleAck = host.allOps.length;
    host.ackFrame('oma', settleBlockedSeq);
    await new Promise(r => setTimeout(r, 30));
    const settleOps = host.allOps
      .slice(opsBeforeSettleAck)
      .filter(op => op[0] === 'settle')
      .map(op => op[1]);
    expect(settleOps).not.toContain(`main.turn-${deferredTurn.index}`);
    expect(settleOps.some(id => typeof id === 'string' && id.startsWith(`main.t${deferredTurn.index}-`))).toBe(true);

    // 6) P1-3: While blocked on 1 credit with a deferred builder queued, switching session & suspending
    //    replay MUST cancel the old builder so an incoming ACK emits ZERO partial replay frames!
    const currentSeq = controller.surface.seq;
    host.ackFrame('oma', currentSeq);
    await waitFor(() => !controller.surface.blocked);

    // Fill credit again, queue a deferred render, then start `/resume` (which suspends replay)
    controller.store.pushToast('fill-before-resume', 'info');
    controller.scheduler.renderNow();
    const preResumeSeq = controller.surface.seq;
    expect(controller.surface.blocked).toBe(true);
    controller.store.pushToast('queued-deferred-builder', 'info');
    controller.scheduler.renderNow(); // queued as deferred builder on surface

    // Suspend for replay (simulating `/resume` transition) and add partial replayed turn
    controller.scheduler.resetSession();
    controller.scheduler.suspendForReplay();
    controller.store.transcript.clear();
    controller.store.transcript.beginUserTurn('PARTIAL_REPLAY_MUST_NOT_LEAK_ON_ACK', []);

    const opsBeforeSuspendedAck = host.allOps.length;
    host.ackFrame('oma', preResumeSeq);
    await new Promise(r => setTimeout(r, 30));
    const leakedDuringSuspend = JSON.stringify(host.allOps.slice(opsBeforeSuspendedAck));
    expect(leakedDuringSuspend).not.toContain('PARTIAL_REPLAY_MUST_NOT_LEAK_ON_ACK');

    // 7) P2-5: Per-surface `Gone` routing — a `gone` event for surface `other-sf` MUST NOT evict
    //    a same-named node or disable its callback on surface `oma`!
    host.setAutoAck(true);
    controller.scheduler.resumeAfterReplay(false);
    await waitFor(() => !controller.surface.blocked);

    const otherSurface = session.open({ id: 'other-sf', mode: 'inline' });
    let otherClicked = 0;
    otherSurface.render({
      main: (
        <col>
          <button
            key="shared-btn"
            text="Other"
            actions={{ click: 'click' }}
            onClick={() => {
              otherClicked += 1;
            }}
          />
        </col>
      ),
    });
    await waitFor(() => !otherSurface.blocked);

    // Evict `main.shared-btn` ONLY on `oma` — `other-sf`'s `main.shared-btn` callback must remain alive!
    host.input.emitTspEvent({ ev: 'gone', sf: 'oma', ids: ['main.shared-btn'] });
    await new Promise(r => setTimeout(r, 20));
    host.input.emitTspEvent({ ev: 'action', sf: 'other-sf', id: 'main.shared-btn', act: 'click' });
    await waitFor(() => otherClicked === 1);
    expect(otherClicked).toBe(1);

    // 8) P2 (cancelDeferred): cancelling a blocked pending view MUST:
    //    (a) restore event routing to the on-screen `#sent` view (never fire cancelled view's callback), AND
    //    (b) drop queued `settle` ops targeting nodes that were never flushed!
    host.setAutoAck(false);
    let sentBtnClicks = 0;
    let cancelledBtnClicks = 0;
    otherSurface.render({
      main: (
        <col>
          <button
            key="live-btn"
            text="Sent v1"
            actions={{ click: 'click' }}
            onClick={() => {
              sentBtnClicks += 1;
            }}
          />
        </col>
      ),
    });
    const otherSentSeq = otherSurface.seq;
    expect(otherSurface.blocked).toBe(true);

    // Queue an un-flushed replacement view with a DIFFERENT callback + a `settle` for an unsent node
    otherSurface.render({
      main: (
        <col>
          <button
            key="live-btn"
            text="Cancelled v2"
            actions={{ click: 'click' }}
            onClick={() => {
              cancelledBtnClicks += 1;
            }}
          />
          <text key="never-sent" text="ghost" />
        </col>
      ),
    });
    otherSurface.settle('main.never-sent');
    otherSurface.cancelDeferred();

    // Clicking the on-screen button MUST invoke the `#sent` v1 callback, NOT the cancelled v2 callback!
    host.input.emitTspEvent({ ev: 'action', sf: 'other-sf', id: 'main.live-btn', act: 'click' });
    await waitFor(() => sentBtnClicks === 1);
    expect(sentBtnClicks).toBe(1);
    expect(cancelledBtnClicks).toBe(0);

    // Flushing ACK MUST NOT emit `settle main.never-sent`
    const opsBeforeCancelAck = host.allOps.length;
    host.ackFrame('other-sf', otherSentSeq);
    await new Promise(r => setTimeout(r, 25));
    const cancelledSettleOps = host.allOps
      .slice(opsBeforeCancelAck)
      .filter(op => op[0] === 'settle' && op[1] === 'main.never-sent');
    expect(cancelledSettleOps).toHaveLength(0);

    host.setAutoAck(true);
    await otherSurface.close({ keep: false });

    holdReplayLoad.resolve();
    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('OMP parity Round 3 regressions: leading-@ filename mention isolation and historical tool kind/tookMs metadata update', async () => {
    const tmp = makeTempDir();
    writeFileSync(join(tmp, '@draft.md'), 'AT_PREFIX_DRAFT_CONTENT\n', 'utf8');
    writeFileSync(join(tmp, 'draft.md'), 'PLAIN_DRAFT_MUST_NOT_SEND\n', 'utf8');

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clockNow = 10_000;
    const promptsReceived: Array<Array<Record<string, unknown>>> = [];
    let promptCount = 0;

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-r3', configOptions: [] } });
      } else if (msg.method === 'session/prompt') {
        promptCount += 1;
        const p = msg.params as { prompt: Array<Record<string, unknown>> };
        promptsReceived.push(p.prompt);
        if (promptCount === 2) {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r3',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-meta-1',
                title: 'Inspect',
                kind: 'read',
                status: 'completed',
                rawOutput: 'ok',
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-r3',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn 2 done' } },
            },
          });
        }
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      now: () => clockNow,
      installSignals: false,
      throttleMs: 5,
    });
    const runPromise = controller.run();
    await controller.readyPromise;

    // 1) P1: Completing `@draft.md` quotes as `@"@draft.md"` so ONLY `@draft.md` is attached (never `draft.md`)
    const { applyTriggerReplacement, detectCompletionTrigger, formatFileMention, extractFileMentions } =
      await import('../src/editor/trigger');
    expect(formatFileMention('@draft.md')).toBe('@"@draft.md"');
    expect(extractFileMentions('check @"@draft.md" now').map(m => m.path)).toEqual(['@draft.md']);

    const trig = detectCompletionTrigger('read @@draft', 12);
    expect(trig?.kind).toBe('file');
    const rep = applyTriggerReplacement('read @@draft', trig!, '@draft.md');
    expect(rep.text).toBe('read @"@draft.md" ');
    await controller.submitInput(rep.text);
    await waitFor(() => promptsReceived.length === 1);
    const resBlocks = promptsReceived[0]!.filter(b => b['type'] === 'resource') as Array<{
      resource?: { text?: string };
    }>;
    expect(resBlocks).toHaveLength(1);
    expect(resBlocks[0]!.resource?.text).toContain('AT_PREFIX_DRAFT_CONTENT');
    expect(resBlocks.some(b => b.resource?.text?.includes('PLAIN_DRAFT_MUST_NOT_SEND'))).toBe(false);

    // 2) P2: Historical completed tool changes kind (`read` -> `search`) and tookMs (`0` -> `1150`) -> MUST re-render!
    await controller.submitInput('turn with read tool');
    await waitFor(() => promptsReceived.length === 2 && !controller.store.getState().isStreaming);
    await controller.submitInput('make previous turn historical');
    await waitFor(() => promptsReceived.length === 3 && !controller.store.getState().isStreaming);

    clockNow = 11_150;
    const opsBeforeMetaUpdate = host.allOps.length;
    controller.store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-meta-1',
      kind: 'search',
      status: 'completed',
      rawOutput: 'ok',
    });
    // Explicitly update elapsed duration as ACP completion metadata arrives
    const updatedTool = controller.store.transcript.getToolById('tc-meta-1');
    expect(updatedTool?.displayName).toBe('search');
    if (updatedTool) updatedTool.tookMs = 1150;
    controller.scheduler.renderNow();
    await new Promise(r => setTimeout(r, 25));

    const metaUpdateOps = host.allOps.slice(opsBeforeMetaUpdate);
    const serializedMetaOps = JSON.stringify(metaUpdateOps);
    expect(serializedMetaOps).toContain('"name":"search"');
    expect(serializedMetaOps).toContain('"took":1150');

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('agy 1.5.14 parity: real per-model thought levels (4 vs 3 vs 0), Orchestrator Plan capsule, /thinking stream, and Swarm Overview height guard', async () => {
    const tmp = makeTempDir();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    const swarmDir = join(tmp, 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      agySettingsPath,
      JSON.stringify(
        {
          orchestrator: {
            planner: 'Gemini 4 Carbon (High)',
            executor: 'Gemini 4 Hydrogen (High)',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'acp', swarm_id: 'sw-1514', created_at: '2026-11-23T00:00:00Z' }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Swarm 1.5.14',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'worker-a': { role: 'worker', phase: 'RUNNING', wake_mode: 'none', killed: false },
          'worker-b': { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'worker-b', text: '[done] Completed task B', time: '2026-11-23 00:01:00' })}\n`,
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'plan.json'),
      JSON.stringify({
        goal: {
          title: 'Ship Swarm Overview',
          line: 'Track goal progress and up to 6 threads in real time.',
        },
        tasks: {
          'worker-a': 'Implement core',
          'worker-b': 'Verify tests',
        },
        threads: [
          { id: 'core', title: 'Core', goal: 'Build', tasks: ['worker-a'] },
          { id: 'verify', title: 'Verify', goal: 'Test', tasks: ['worker-b'] },
        ],
      }),
      'utf8',
    );

    const host = new FakeTernHost({ features: ['edit', 'undo', 'send', 'styles', 'blobs', 'aside'] });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const MODEL_CHOICES = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
      { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];
    const FOUR_LEVELS = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ];
    const THREE_LEVELS = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ];
    let activeModel = 'gemini-4-neon';
    let activeThought = 'xhigh';

    const buildConfigOptions = () => {
      const opts: Array<Record<string, unknown>> = [
        {
          id: 'model',
          category: 'model',
          name: 'Model',
          type: 'select',
          currentValue: activeModel,
          options: MODEL_CHOICES,
        },
      ];
      if (activeModel === 'gemini-4-neon' || activeModel === 'gemini-4-hydrogen') {
        opts.push({
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thinking',
          type: 'select',
          currentValue: activeThought,
          options: FOUR_LEVELS,
        });
      } else if (activeModel === 'gemini-4-carbon' || activeModel === 'claude-opus-5-5') {
        opts.push({
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thinking',
          type: 'select',
          currentValue: activeThought === 'xhigh' ? 'high' : activeThought,
          options: THREE_LEVELS,
        });
      }
      return opts;
    };

    acp.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-1514', configOptions: buildConfigOptions() },
        });
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId: string; value: string };
        if (p.configId === 'model') {
          activeModel = p.value;
          if (activeModel !== 'gemini-4-neon' && activeModel !== 'gemini-4-hydrogen' && activeThought === 'xhigh') {
            activeThought = 'high';
          }
        } else if (p.configId === 'thought_level') {
          activeThought = p.value;
        }
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { configOptions: buildConfigOptions() },
        });
      } else if (msg.method === 'session/prompt') {
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1514',
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Full real-time reasoning trace.' },
            },
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-1514',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Final answer.' },
            },
          },
        });
        server.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      agySettingsPath,
      swarmDir,
      swarmPollIntervalMs: 40,
      terminalRows: 34,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const runPromise = controller.run();
    await controller.readyPromise;
    await waitFor(() => controller.store.getState().orchestratorSettings.planner === 'Gemini 4 Carbon (High)');

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    // 1) `/model` merges all Orchestrator variants into ONE `orchestrator` entry with NO thinking level,
    // while dynamically showing 4 / 3 / 0 thought levels for regular models
    await controller.submitInput('/model');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const neonData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(neonData.items.filter(i => i.id.includes('orchestrator')).map(i => i.id)).toEqual([
      'orchestrator',
    ]);
    expect(neonData.items.find(i => i.id === 'orchestrator')?.mark).toEqual({
      text: 'GO',
      seed: 'google',
      icon: 'provider:google',
    });
    expect(neonData.scopes?.some(s => s.id === 'provider:antigravity')).toBe(false);
    expect(neonData.scopes?.find(s => s.id === 'provider:google')?.count).toBe(6);
    expect(neonData.level?.steps.map(s => s.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(neonData.level?.value).toBe('xhigh');

    // Highlight `gemini-4-carbon`: drops to 3 steps and clamps value from `xhigh` -> `high`
    controller.store.setPickerSelected('gemini-4-carbon');
    const carbonData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(carbonData.level?.steps.map(s => s.id)).toEqual(['low', 'medium', 'high']);
    expect(carbonData.level?.value).toBe('high');
    expect(controller.store.stepModelPickerThinking(1)).toBe('high');

    // Highlight `claude-opus-5-5`: 3 steps
    controller.store.setPickerSelected('claude-opus-5-5');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, [])
        .level?.steps.map(s => s.id),
    ).toEqual(['low', 'medium', 'high']);

    // Highlight `gemini-4-hydrogen`: 4 steps
    controller.store.setPickerSelected('gemini-4-hydrogen');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, [])
        .level?.steps.map(s => s.id),
    ).toEqual(['low', 'medium', 'high', 'xhigh']);

    // Highlight merged `orchestrator` & `gpt-oss-120b-medium`: disabled (0 steps)
    controller.store.setPickerSelected('orchestrator');
    const orchPickedData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(orchPickedData.level?.disabled).toBe('Configure effort in Plan / Exec pills');
    expect(orchPickedData.level?.detail).toBe('Google');
    controller.store.setPickerSelected('gpt-oss-120b-medium');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, [])
        .level?.disabled,
    ).toBe('Not supported by this model');

    // Select merged `orchestrator` and press Enter -> activates Orchestrator matching Planner (`Carbon` -> `gemini-pro-orchestrator`)
    controller.store.setPickerSelected('orchestrator');
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().picker === null);
    await waitFor(() => controller.store.getState().controls.currentModelId === 'gemini-pro-orchestrator');

    // 2) Bottom bar shows glowing `Orchestrator` pill (no effort) + compact `Plan` (short name) + compact `Exec` (short name)
    await waitFor(
      () => replayNodes().has('dock.composer.bar.planner') && replayNodes().has('dock.composer.bar.executor'),
    );
    const orchNodes = replayNodes();
    expect(orchNodes.get('dock.composer.bar.model')?.p['role']).toBe('oma.composer.model.orchestrator');
    expect(orchNodes.get('dock.composer.bar.model')?.p['mark']).toBe('working');
    expect(orchNodes.has('dock.composer.bar.model.effort')).toBe(false);
    expect(orchNodes.get('dock.composer.bar.planner')?.p['role']).toBe('oma.composer.planner');
    expect(orchNodes.get('dock.composer.bar.planner')?.p['mark']).toBe('working');
    expect(orchNodes.get('dock.composer.bar.planner.tag')?.p['text']).toBe('Plan');
    expect(orchNodes.get('dock.composer.bar.planner.name')?.p['text']).toBe('Carbon');
    expect(orchNodes.get('dock.composer.bar.planner.effort')?.p['level']).toBe('high');
    expect(orchNodes.get('dock.composer.bar.executor')?.p['role']).toBe('oma.composer.executor');
    expect(orchNodes.get('dock.composer.bar.executor')?.p['mark']).toBe('working');
    expect(orchNodes.get('dock.composer.bar.executor.tag')?.p['text']).toBe('Exec');
    expect(orchNodes.get('dock.composer.bar.executor.name')?.p['text']).toBe('Hydrogen');
    expect(orchNodes.get('dock.composer.bar.executor.effort')?.p['level']).toBe('high');

    // Verify enhanced multi-layer Orchestrator animations stay within Tern CSS allowlist
    expect(WELCOME_LOGO_STYLESHEET).toContain('@keyframes oma-orch-glow');
    expect(WELCOME_LOGO_STYLESHEET).toContain('@keyframes oma-orch-sheen');
    expect(WELCOME_LOGO_STYLESHEET).toContain('@keyframes oma-orch-text');
    expect(WELCOME_LOGO_STYLESHEET).toContain('@keyframes oma-orch-planner-pulse');
    expect(WELCOME_LOGO_STYLESHEET).toContain('@keyframes oma-orch-executor-pulse');
    expect(WELCOME_LOGO_STYLESHEET).toContain("[data-mark='working']");
    expect(WELCOME_LOGO_STYLESHEET).toContain('prefers-reduced-motion: reduce');
    for (const disallowed of ['url(', 'position: fixed', '@font-face', '@import', 'text-shadow']) {
      expect(WELCOME_LOGO_STYLESHEET).not.toContain(disallowed);
    }

    // Hover feedback uses cohesive luminosity/border polish with zero fractional vertical translate jitter
    expect(WELCOME_LOGO_STYLESHEET).not.toContain('translateY(');
    for (const role of [
      'oma.composer.model.orchestrator',
      'oma.composer.planner',
      'oma.composer.executor',
    ]) {
      const baseMarker = `"[data-role='${role}'] {"`;
      const workingMarker = `[data-role='${role}'][data-mark='working']`;
      const hoverMarker = `[data-role='${role}']:hover {`;
      const basePos = WELCOME_LOGO_STYLESHEET.indexOf(`[data-role='${role}'] {`);
      const workingPos = WELCOME_LOGO_STYLESHEET.indexOf(workingMarker);
      const hoverPos = WELCOME_LOGO_STYLESHEET.indexOf(hoverMarker);
      expect(baseMarker.length).toBeGreaterThan(0);
      expect(basePos).toBeGreaterThan(-1);
      expect(workingPos).toBeGreaterThan(basePos);
      expect(hoverPos).toBeGreaterThan(workingPos);
      const baseEnd = WELCOME_LOGO_STYLESHEET.indexOf('}', basePos);
      const baseBlock = WELCOME_LOGO_STYLESHEET.slice(basePos, baseEnd);
      expect(baseBlock).toContain('height: 24px;');
      expect(baseBlock).not.toContain('transform');
      const hoverEnd = WELCOME_LOGO_STYLESHEET.indexOf('}', hoverPos);
      const hoverBlock = WELCOME_LOGO_STYLESHEET.slice(hoverPos, hoverEnd);
      expect(hoverBlock).toContain('animation: none;');
      expect(hoverBlock).not.toContain('transform:');
    }
    expect(WELCOME_LOGO_STYLESHEET).toContain("[data-role='oma.composer.model.orchestrator'] > .sf-icon:last-child");
    expect(WELCOME_LOGO_STYLESHEET).toContain('width: 12px;');
    expect(WELCOME_LOGO_STYLESHEET).toContain('height: 12px;');
    expect(WELCOME_LOGO_STYLESHEET).toContain("[data-role='oma.composer.planner.effort']:hover");
    expect(WELCOME_LOGO_STYLESHEET).toContain("[data-role='oma.composer.executor.effort']:hover");
    expect(WELCOME_LOGO_STYLESHEET).toContain('width: 13px;');
    expect(WELCOME_LOGO_STYLESHEET).toContain('height: 13px;');

    // Clicking `Plan` effort icon cycles Planner thinking (Carbon: high -> low); `/thought` defaults to Planner
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner.effort', act: 'planner.thinking.cycle' });
    await waitFor(
      () => controller.store.getState().orchestratorSettings.planner === 'Gemini 4 Carbon (Low)',
    );
    await waitFor(() => replayNodes().get('dock.composer.bar.planner.effort')?.p['level'] === 'low');

    await controller.submitInput('/thought high');
    await waitFor(
      () => controller.store.getState().orchestratorSettings.planner === 'Gemini 4 Carbon (High)',
    );

    // Clicking `Exec` effort icon cycles Executor thinking (Hydrogen: high -> xhigh)
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.executor.effort', act: 'executor.thinking.cycle' });
    await waitFor(
      () => controller.store.getState().orchestratorSettings.executor === 'Gemini 4 Hydrogen (Extra)',
    );
    await waitFor(() => replayNodes().get('dock.composer.bar.executor.effort')?.p['level'] === 'xhigh');

    // Click `Plan` capsule -> shows all non-orchestrator models ordered with Planner favorites first
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner', act: 'status.planner' });
    await waitFor(() => controller.store.getState().picker?.kind === 'planner');
    const plannerData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(plannerData.items.map(i => i.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'claude-opus-5-5',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'claude-sonnet-5-5',
      'gpt-oss-120b-medium',
    ]);
    expect(plannerData.selectedId).toBe('gemini-4-carbon');
    expect(plannerData.level?.steps.map(s => s.id)).toEqual(['low', 'medium', 'high']);

    // Pressing Esc in planner picker cancels without modifying settings.json
    controller.store.setPickerSelected('claude-opus-5-5');
    controller.store.stepModelPickerThinking(-1);
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);
    expect(controller.store.getState().orchestratorSettings.planner).toBe('Gemini 4 Carbon (High)');

    // Re-open `Plan` capsule, choose `claude-opus-5-5` (medium) -> persists & shows short name `Opus 5.5`
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner', act: 'status.planner' });
    await waitFor(() => controller.store.getState().picker?.kind === 'planner');
    controller.store.setPickerSelected('claude-opus-5-5');
    controller.store.stepModelPickerThinking(-1); // high -> medium
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().picker === null);
    await waitFor(
      () => controller.store.getState().orchestratorSettings.planner === 'Claude Opus 5.5 (Medium)',
    );
    await waitFor(() => replayNodes().get('dock.composer.bar.planner.name')?.p['text'] === 'Opus 5.5');
    expect(replayNodes().get('dock.composer.bar.planner.effort')?.p['level']).toBe('medium');

    // Re-opening `Plan` capsule preserves saved `medium` instead of falling back to `high`
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner', act: 'status.planner' });
    await waitFor(() => controller.store.getState().picker?.kind === 'planner');
    const reopenedOpusData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(reopenedOpusData.selectedId).toBe('claude-opus-5-5');
    expect(reopenedOpusData.level?.value).toBe('medium');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // Click `Exec` capsule -> shows all non-orchestrator models ordered with Executor favorites first and preserves saved `xhigh` (Extra)
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.executor', act: 'status.executor' });
    await waitFor(() => controller.store.getState().picker?.kind === 'executor');
    const execData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(execData.items.map(i => i.id)).toEqual([
      'gemini-4-hydrogen',
      'claude-sonnet-5-5',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'gpt-oss-120b-medium',
    ]);
    expect(execData.selectedId).toBe('gemini-4-hydrogen');
    expect(execData.level?.value).toBe('xhigh');
    expect(execData.level?.steps.find(s => s.id === 'xhigh')?.label).toBe('Extra');
    expect(execData.level?.steps.map(s => s.id)).toEqual(['low', 'medium', 'high', 'xhigh']);

    // Moving onto a 3-level Executor clamps to `high`, and moving back restores saved `xhigh` (`Extra`)
    controller.store.setPickerSelected('claude-sonnet-5-5');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, []).level?.value,
    ).toBe('high');
    controller.store.setPickerSelected('gemini-4-hydrogen');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, []).level?.value,
    ).toBe('xhigh');

    // Select `claude-sonnet-5-5` (clamps xhigh -> high) and press Enter -> persists & shows short name `Sonnet 5.5`
    controller.store.setPickerSelected('claude-sonnet-5-5');
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().picker === null);
    await waitFor(
      () => controller.store.getState().orchestratorSettings.executor === 'Claude Sonnet 5.5 (High)',
    );
    const savedAgyAfterOrch = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as Record<string, unknown>;
    expect(savedAgyAfterOrch['orchestrator']).toEqual({
      planner: 'Claude Opus 5.5 (Medium)',
      executor: 'Claude Sonnet 5.5 (High)',
    });
    await waitFor(() => replayNodes().get('dock.composer.bar.executor.name')?.p['text'] === 'Sonnet 5.5');
    expect(replayNodes().get('dock.composer.bar.executor.effort')?.p['level']).toBe('high');

    // Selecting 4-level Planner `gemini-4-neon` at `xhigh` (`Extra`) persists & re-opens at `xhigh` (`Extra`)
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner', act: 'status.planner' });
    await waitFor(() => controller.store.getState().picker?.kind === 'planner');
    controller.store.setPickerSelected('gemini-4-neon');
    controller.store.setModelPickerThinking('xhigh');
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().picker === null);
    await waitFor(
      () => controller.store.getState().orchestratorSettings.planner === 'Gemini 4 Neon (Extra)',
    );
    await waitFor(() => replayNodes().get('dock.composer.bar.planner.effort')?.p['level'] === 'xhigh');

    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.planner', act: 'status.planner' });
    await waitFor(() => controller.store.getState().picker?.kind === 'planner');
    const reopenedNeonData = computePickerData(
      controller.store.getState(),
      controller.store.getState().picker!,
      [],
    );
    expect(reopenedNeonData.selectedId).toBe('gemini-4-neon');
    expect(reopenedNeonData.level?.value).toBe('xhigh');
    expect(reopenedNeonData.level?.steps.find(s => s.id === 'xhigh')?.label).toBe('Extra');
    controller.store.setPickerSelected('gemini-4-carbon');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, []).level?.value,
    ).toBe('high');
    controller.store.setPickerSelected('gemini-4-neon');
    expect(
      computePickerData(controller.store.getState(), controller.store.getState().picker!, []).level?.value,
    ).toBe('xhigh');
    host.input.emit('\x1b');
    await waitFor(() => controller.store.getState().picker === null);

    // 3) `/thinking on` enables live thinking stream, persists `showThinking: true`, and keeps completed thoughts expanded
    await controller.submitInput('/thinking on');
    await waitFor(() => !controller.store.autoCollapseThought && controller.store.getState().showThinking);
    const savedAgyThinkingOn = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as Record<string, unknown>;
    expect(savedAgyThinkingOn['showThinking']).toBe(true);

    await controller.submitInput('Explain with expanded thought');
    await waitFor(() => !controller.store.getState().isStreaming && controller.store.transcript.turns.length === 1);
    const nodesAfterThink = replayNodes();
    const completedThought = [...nodesAfterThink.values()].find(
      n => n.k === 'section' && n.p['role'] === 'omp.thinking',
    );
    expect(completedThought).toBeDefined();
    expect(completedThought?.p['collapsed']).toBe(false);

    // `/thinking off` disables and removes default false key from settings.json
    await controller.submitInput('/thinking off');
    await waitFor(() => !controller.store.getState().showThinking);
    const savedAgyThinkingOff = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as Record<string, unknown>;
    expect('showThinking' in savedAgyThinkingOff).toBe(false);

    // 4) `/swarm board` renders Overview when `terminalRows >= 28` and hides it when `< 28`
    await controller.submitInput('/swarm board');
    await waitFor(() => controller.store.getState().swarmBoardOpen);
    await waitFor(() => replayNodes().has('layer.swarm.body.overview'));
    const ovNodes = replayNodes();
    expect(ovNodes.get('layer.swarm.body.overview')?.p['role']).toBe('oma.swarm.overview');
    expect(JSON.stringify(ovNodes.get('layer.swarm.body.overview.overview-head.goal')?.p['spans'] ?? '')).toContain(
      'Ship Swarm Overview',
    );
    expect(ovNodes.get('layer.swarm.body.overview.overview-head.progress.done')?.p['text']).toBe('1/2 done');
    expect(ovNodes.has('layer.swarm.body.overview.threads.thread-core')).toBe(true);
    expect(ovNodes.has('layer.swarm.body.overview.threads.thread-verify')).toBe(true);

    // Resize below 28 rows -> Overview hides gracefully while Roster stays visible
    controller.store.setTerminalRows(24);
    controller.scheduler.renderNow();
    await waitFor(() => !replayNodes().has('layer.swarm.body.overview'));
    expect(replayNodes().has('layer.swarm.body.roster')).toBe(true);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('/new and /clear carry over model, thought_level, Orchestrator variant, and mode (including diff skipping, rapid double /new, error fallback, and legacy track)', async () => {
    // -----------------------------------------------------------------------
    // Part A: configOptions track (full carry-over, diff skip, Orchestrator,
    //         rapid double /new race, and graceful degradation on failure)
    // -----------------------------------------------------------------------
    const tmpA = makeTempDir();
    const agySettingsPath = join(tmpA, 'agy-settings.json');
    writeFileSync(
      agySettingsPath,
      JSON.stringify({
        orchestrator: {
          planner: 'Gemini 4 Neon (Extra)',
          executor: 'Claude Sonnet 5.5 (High)',
        },
      }),
      'utf8',
    );
    const hostA = new FakeTernHost();
    const sessionA = await createConnectedSession(hostA);
    const acpA = new MockAcpHarness();

    let sessionSeq = 0;
    const sessionState = new Map<string, { model: string; thought: string; mode: string }>();
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];
    let holdNextModelSet: PromiseWithResolvers<void> | null = null;
    let failNextModelSet = false;

    const buildConfigOptionsFor = (sid: string) => {
      const cur = sessionState.get(sid) ?? {
        model: 'gemini-4-neon',
        thought: 'high',
        mode: 'default',
      };
      const isOrch = cur.model.includes('orchestrator');
      const opts: Array<Record<string, unknown>> = [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: cur.model,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon' },
          ],
        },
      ];
      if (!isOrch) {
        opts.push({
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: cur.thought,
          options:
            cur.model === 'gemini-4-carbon'
              ? [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ]
              : [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                  { value: 'xhigh', name: 'Extra' },
                ],
        });
      }
      opts.push({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: cur.mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept Edits' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
        ],
      });
      return opts;
    };

    acpA.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        sessionSeq += 1;
        const sid = `sess-co-${sessionSeq}`;
        // Server always initializes new sessions with defaults
        sessionState.set(sid, { model: 'gemini-4-neon', thought: 'high', mode: 'default' });
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid, configOptions: buildConfigOptionsFor(sid) },
        });
      } else if (msg.method === 'session/set_config_option') {
        const p = msg.params as { sessionId: string; configId: string; value: string };
        setConfigCalls.push({ sessionId: p.sessionId, configId: p.configId, value: p.value });
        const reply = () => {
          if (p.configId === 'model' && failNextModelSet) {
            failNextModelSet = false;
            server.send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: 'Model unavailable' },
            });
            return;
          }
          const cur = sessionState.get(p.sessionId) ?? {
            model: 'gemini-4-neon',
            thought: 'high',
            mode: 'default',
          };
          if (p.configId === 'model') {
            cur.model = p.value;
            if (cur.model === 'gemini-4-carbon' && cur.thought === 'xhigh') {
              cur.thought = 'high';
            }
          } else if (p.configId === 'thought_level') {
            cur.thought = p.value;
          } else if (p.configId === 'mode') {
            cur.mode = p.value;
          }
          sessionState.set(p.sessionId, cur);
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: buildConfigOptionsFor(p.sessionId) },
          });
        };
        if (p.configId === 'model' && holdNextModelSet) {
          const gate = holdNextModelSet;
          holdNextModelSet = null;
          void gate.promise.then(reply);
          return;
        }
        reply();
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controllerA = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmpA,
      session: sessionA,
      output: hostA.safeOutput,
      acpSpawn: acpA.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmpA, 'sessions') }),
      configPath: join(tmpA, 'config.toml'),
      agySettingsPath,
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runA = controllerA.run();
    await controllerA.readyPromise;
    await waitFor(
      () => controllerA.store.getState().orchestratorSettings.planner === 'Gemini 4 Neon (Extra)',
    );

    // 1. Switch model + thought + mode, then run `/new` -> carries all three over
    await controllerA.submitInput('/model gemini-4-carbon');
    await controllerA.submitInput('/thought low');
    await controllerA.submitInput('/mode accept-edits');
    expect(controllerA.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(controllerA.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(controllerA.store.getState().controls.currentModeId).toBe('accept-edits');

    await controllerA.submitInput('/new');
    await waitFor(() => controllerA.store.getState().sessionId === 'sess-co-2');
    expect(controllerA.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(controllerA.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(controllerA.store.getState().controls.currentModeId).toBe('accept-edits');
    expect(setConfigCalls.filter(c => c.sessionId === 'sess-co-2')).toEqual([
      { sessionId: 'sess-co-2', configId: 'model', value: 'gemini-4-carbon' },
      { sessionId: 'sess-co-2', configId: 'thought_level', value: 'low' },
      { sessionId: 'sess-co-2', configId: 'mode', value: 'accept-edits' },
    ]);

    // 2. Diff-skip check: switch back to server default model + mode while keeping `low` thought,
    //    then run `/clear` -> only `thought_level` RPC is sent
    await controllerA.submitInput('/model gemini-4-neon');
    await controllerA.submitInput('/mode default');
    await controllerA.submitInput('/clear');
    await waitFor(() => controllerA.store.getState().sessionId === 'sess-co-3');
    expect(controllerA.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(controllerA.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(controllerA.store.getState().controls.currentModeId).toBe('default');
    expect(setConfigCalls.filter(c => c.sessionId === 'sess-co-3')).toEqual([
      { sessionId: 'sess-co-3', configId: 'thought_level', value: 'low' },
    ]);

    // 3. Orchestrator variant + mode carry-over without `thought_level`, preserving orchestratorSettings
    await controllerA.submitInput('/model gemini-pro-orchestrator-neon');
    await controllerA.submitInput('/mode plan');
    await controllerA.submitInput('/new');
    await waitFor(() => controllerA.store.getState().sessionId === 'sess-co-4');
    expect(controllerA.store.getState().controls.currentModelId).toBe(
      'gemini-pro-orchestrator-neon',
    );
    expect(controllerA.store.getState().controls.supportsThoughtLevel).toBe(false);
    expect(controllerA.store.getState().controls.currentModeId).toBe('plan');
    expect(controllerA.store.getState().orchestratorSettings).toEqual({
      planner: 'Gemini 4 Neon (Extra)',
      executor: 'Claude Sonnet 5.5 (High)',
    });
    expect(setConfigCalls.filter(c => c.sessionId === 'sess-co-4')).toEqual([
      { sessionId: 'sess-co-4', configId: 'model', value: 'gemini-pro-orchestrator-neon' },
      { sessionId: 'sess-co-4', configId: 'mode', value: 'plan' },
    ]);

    // Idle Orchestrator session: `mark` stays unset; active streaming activates `mark="working"`, then clears
    const replayNodesA = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of hostA.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') deleteSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };
    expect(controllerA.store.isBusy).toBe(false);
    await waitFor(() => {
      const n = replayNodesA();
      return (
        n.get('dock.composer.bar.model')?.p['role'] === 'oma.composer.model.orchestrator' &&
        n.has('dock.composer.bar.planner') &&
        n.has('dock.composer.bar.executor') &&
        n.get('dock.composer.bar.model')?.p['mark'] === undefined &&
        n.get('dock.composer.bar.planner')?.p['mark'] === undefined &&
        n.get('dock.composer.bar.executor')?.p['mark'] === undefined
      );
    });
    controllerA.store.setStreaming(true);
    controllerA.scheduler.renderNow();
    await waitFor(() => {
      const n = replayNodesA();
      return (
        n.get('dock.composer.bar.model')?.p['mark'] === 'working' &&
        n.get('dock.composer.bar.planner')?.p['mark'] === 'working' &&
        n.get('dock.composer.bar.executor')?.p['mark'] === 'working'
      );
    });
    controllerA.store.setStreaming(false);
    controllerA.scheduler.renderNow();
    await waitFor(() => {
      const n = replayNodesA();
      return (
        n.get('dock.composer.bar.model')?.p['mark'] === undefined &&
        n.get('dock.composer.bar.planner')?.p['mark'] === undefined &&
        n.get('dock.composer.bar.executor')?.p['mark'] === undefined
      );
    });

    // 4. Rapid double `/new` while carry-over `set_config_option(model)` is still in flight
    await controllerA.submitInput('/model gemini-4-carbon');
    await controllerA.submitInput('/thought medium');
    await controllerA.submitInput('/mode auto');
    const heldCarryOver = Promise.withResolvers<void>();
    holdNextModelSet = heldCarryOver;
    const firstNew = controllerA.submitInput('/new');
    await waitFor(() => setConfigCalls.some(c => c.sessionId === 'sess-co-5' && c.configId === 'model'));
    const secondNew = controllerA.submitInput('/new');
    await waitFor(() => controllerA.store.getState().sessionId === 'sess-co-6');
    heldCarryOver.resolve();
    await Promise.all([firstNew, secondNew]);
    expect(controllerA.store.getState().sessionId).toBe('sess-co-6');
    expect(controllerA.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(controllerA.store.getState().controls.currentThoughtLevel).toBe('medium');
    expect(controllerA.store.getState().controls.currentModeId).toBe('auto');

    // 5. Graceful degradation when carry-over `model` RPC fails: new session succeeds,
    //    `thought_level` is skipped, warning toast is shown, and `mode` is still restored
    failNextModelSet = true;
    await controllerA.submitInput('/new');
    await waitFor(() => controllerA.store.getState().sessionId === 'sess-co-7');
    expect(controllerA.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    expect(controllerA.store.getState().controls.currentModeId).toBe('auto');
    expect(
      controllerA.store
        .getState()
        .toasts.some(t => t.tone === 'warning' && t.text.includes('Failed to carry over model')),
    ).toBe(true);
    expect(setConfigCalls.filter(c => c.sessionId === 'sess-co-7')).toEqual([
      { sessionId: 'sess-co-7', configId: 'model', value: 'gemini-4-carbon' },
      { sessionId: 'sess-co-7', configId: 'mode', value: 'auto' },
    ]);

    await controllerA.shutdown({ cleanExit: true });
    await runA;

    // -----------------------------------------------------------------------
    // Part B: Legacy `models` / `modes` track (no `configOptions`)
    // -----------------------------------------------------------------------
    const tmpB = makeTempDir();
    const hostB = new FakeTernHost();
    const sessionB = await createConnectedSession(hostB);
    const acpB = new MockAcpHarness();

    let legacySeq = 0;
    const legacySetModelCalls: Array<{ sessionId: string; modelId: string }> = [];
    const legacySetModeCalls: Array<{ sessionId: string; modeId: string }> = [];

    acpB.setHandler((msg, server) => {
      if (msg.method === 'initialize') {
        server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        legacySeq += 1;
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `sess-legacy-${legacySeq}`,
            models: {
              currentModelId: 'gemini-4-neon',
              availableModels: [
                { modelId: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { modelId: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              ],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'plan', name: 'Plan' },
              ],
            },
          },
        });
      } else if (msg.method === 'session/set_model') {
        const p = msg.params as { sessionId: string; modelId: string };
        legacySetModelCalls.push({ sessionId: p.sessionId, modelId: p.modelId });
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/set_mode') {
        const p = msg.params as { sessionId: string; modeId: string };
        legacySetModeCalls.push({ sessionId: p.sessionId, modeId: p.modeId });
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controllerB = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmpB,
      session: sessionB,
      output: hostB.safeOutput,
      acpSpawn: acpB.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmpB, 'sessions') }),
      configPath: join(tmpB, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });

    const runB = controllerB.run();
    await controllerB.readyPromise;
    expect(controllerB.store.getState().sessionId).toBe('sess-legacy-1');

    await controllerB.submitInput('/model gemini-4-carbon');
    await controllerB.submitInput('/mode plan');
    expect(controllerB.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(controllerB.store.getState().controls.currentModeId).toBe('plan');

    await controllerB.submitInput('/new');
    await waitFor(() => controllerB.store.getState().sessionId === 'sess-legacy-2');
    expect(controllerB.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(controllerB.store.getState().controls.currentModeId).toBe('plan');
    expect(legacySetModelCalls).toEqual([
      { sessionId: 'sess-legacy-1', modelId: 'gemini-4-carbon' },
      { sessionId: 'sess-legacy-2', modelId: 'gemini-4-carbon' },
    ]);
    expect(legacySetModeCalls).toEqual([
      { sessionId: 'sess-legacy-1', modeId: 'plan' },
      { sessionId: 'sess-legacy-2', modeId: 'plan' },
    ]);

    await controllerB.shutdown({ cleanExit: true });
    await runB;
  });

  test('oma -c (--continue) and /resume restore saved model, thoughtLevel, Orchestrator variant, and mode (with CLI overrides and transcript.jsonl fallback)', async () => {
    const tmp = makeTempDir();
    const sessionsDir = join(tmp, 'sessions');
    const brainDir = join(tmp, 'brain');
    const previewStore = new PreviewStore({ sessionsDir });

    // Pre-populate saved oma anchors for `sess-resume-c1` and `sess-resume-orch`
    await previewStore.save({
      sessionId: 'sess-resume-c1',
      cwd: tmp,
      title: 'Saved Carbon Session',
      model: 'gemini-4-carbon',
      thoughtLevel: 'low',
      mode: 'accept-edits',
      turnCount: 1,
      updatedAt: '2026-11-23T08:00:00.000Z',
      preview: [{ role: 'user', text: 'Continue carbon work' }],
    });
    await previewStore.save({
      sessionId: 'sess-resume-orch',
      cwd: tmp,
      title: 'Saved Orchestrator Session',
      model: 'gemini-pro-orchestrator-neon',
      mode: 'plan',
      turnCount: 2,
      updatedAt: '2026-11-23T07:00:00.000Z',
      preview: [{ role: 'user', text: 'Resume orchestrator work' }],
    });

    // Pre-populate agy transcript.jsonl without oma anchor for `sess-no-anchor-1` and `sess-no-anchor-2`
    const noAnchor1Logs = join(brainDir, 'sess-no-anchor-1', '.system_generated', 'logs');
    mkdirSync(noAnchor1Logs, { recursive: true });
    writeFileSync(
      join(noAnchor1Logs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const noAnchor2Logs = join(brainDir, 'sess-no-anchor-2', '.system_generated', 'logs');
    mkdirSync(noAnchor2Logs, { recursive: true });
    writeFileSync(
      join(noAnchor2Logs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const makeMockServer = (
      sessionList: Array<{ sessionId: string; cwd: string; title: string; updatedAt: string }>,
    ) => {
      const harness = new MockAcpHarness();
      const loadedState = new Map<string, { model: string; thought: string; mode: string }>();
      const setCalls: Array<{ sessionId: string; configId: string; value: string }> = [];

      const buildConfigOptionsFor = (sid: string) => {
        const cur = loadedState.get(sid) ?? {
          model: 'gemini-4-neon',
          thought: 'high',
          mode: 'default',
        };
        const isOrch = cur.model.includes('orchestrator');
        const opts: Array<Record<string, unknown>> = [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: cur.model,
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
              { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator Neon' },
            ],
          },
        ];
        if (!isOrch) {
          opts.push({
            id: 'thought_level',
            name: 'Thought Level',
            category: 'thought_level',
            type: 'select',
            currentValue: cur.thought,
            options: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          });
        }
        opts.push({
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: cur.mode,
          options: [
            { value: 'default', name: 'Default' },
            { value: 'accept-edits', name: 'Accept Edits' },
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        });
        return opts;
      };

      harness.setHandler((msg, server) => {
        if (msg.method === 'initialize') {
          server.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/list') {
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessions: sessionList },
          });
        } else if (msg.method === 'session/new') {
          const sid = 'sess-fresh-init';
          loadedState.set(sid, { model: 'gemini-4-neon', thought: 'high', mode: 'default' });
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: sid, configOptions: buildConfigOptionsFor(sid) },
          });
        } else if (msg.method === 'session/load') {
          const p = msg.params as { sessionId: string };
          // Server returns default config on session/load rather than previous selection
          loadedState.set(p.sessionId, {
            model: 'gemini-4-neon',
            thought: 'high',
            mode: 'default',
          });
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: p.sessionId, configOptions: buildConfigOptionsFor(p.sessionId) },
          });
        } else if (msg.method === 'session/set_config_option') {
          const p = msg.params as { sessionId: string; configId: string; value: string };
          setCalls.push({ sessionId: p.sessionId, configId: p.configId, value: p.value });
          const cur = loadedState.get(p.sessionId) ?? {
            model: 'gemini-4-neon',
            thought: 'high',
            mode: 'default',
          };
          if (p.configId === 'model') cur.model = p.value;
          else if (p.configId === 'thought_level') cur.thought = p.value;
          else if (p.configId === 'mode') cur.mode = p.value;
          loadedState.set(p.sessionId, cur);
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: buildConfigOptionsFor(p.sessionId) },
          });
        } else if (msg.id !== undefined) {
          server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });

      return { harness, setCalls };
    };

    const conflictingDefaults = {
      ...DEFAULT_CONFIG,
      default_model: 'gemini-4-neon',
      default_thought: 'xhigh',
      default_mode: 'default',
    };

    // 1) `oma -c` restores saved model + thoughtLevel + mode over conflicting config.toml defaults
    const s1 = makeMockServer([
      {
        sessionId: 'sess-resume-c1',
        cwd: tmp,
        title: 'Saved Carbon Session',
        updatedAt: '2026-11-23T08:00:00.000Z',
      },
    ]);
    const host1 = new FakeTernHost();
    const term1 = await createConnectedSession(host1);
    const ctrl1 = new AppController({
      cli: parseCliArgs(['-c']),
      config: conflictingDefaults,
      cwd: tmp,
      session: term1,
      output: host1.safeOutput,
      acpSpawn: s1.harness.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run1 = ctrl1.run();
    await ctrl1.readyPromise;
    expect(ctrl1.store.getState().sessionId).toBe('sess-resume-c1');
    expect(ctrl1.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctrl1.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(ctrl1.store.getState().controls.currentModeId).toBe('accept-edits');
    // Anchor file on disk retains restored controls rather than getting overwritten with defaults
    const anchorAfterC1 = await previewStore.load('sess-resume-c1');
    expect(anchorAfterC1?.model).toBe('gemini-4-carbon');
    expect(anchorAfterC1?.thoughtLevel).toBe('low');
    expect(anchorAfterC1?.mode).toBe('accept-edits');
    await ctrl1.shutdown({ cleanExit: true });
    await run1;

    // 2) `oma -c --model gemini-4-neon` explicit CLI flag overrides saved model
    const s2 = makeMockServer([
      {
        sessionId: 'sess-resume-c1',
        cwd: tmp,
        title: 'Saved Carbon Session',
        updatedAt: '2026-11-23T08:00:00.000Z',
      },
    ]);
    const host2 = new FakeTernHost();
    const term2 = await createConnectedSession(host2);
    const ctrl2 = new AppController({
      cli: parseCliArgs(['-c', '--model', 'gemini-4-neon']),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: term2,
      output: host2.safeOutput,
      acpSpawn: s2.harness.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run2 = ctrl2.run();
    await ctrl2.readyPromise;
    expect(ctrl2.store.getState().controls.currentModelId).toBe('gemini-4-neon');
    await ctrl2.shutdown({ cleanExit: true });
    await run2;

    // Restore saved anchor for `sess-resume-c1` before Part 3
    await previewStore.save({
      sessionId: 'sess-resume-c1',
      cwd: tmp,
      title: 'Saved Carbon Session',
      model: 'gemini-4-carbon',
      thoughtLevel: 'low',
      mode: 'accept-edits',
      turnCount: 1,
      updatedAt: '2026-11-23T08:00:00.000Z',
      preview: [{ role: 'user', text: 'Continue carbon work' }],
    });

    // 3) In-session `/resume` restores Orchestrator anchor, `/mode` persists mode, and missing anchor falls back to transcript.jsonl
    const s3 = makeMockServer([
      {
        sessionId: 'sess-resume-orch',
        cwd: tmp,
        title: 'Saved Orchestrator Session',
        updatedAt: '2026-11-23T07:00:00.000Z',
      },
      {
        sessionId: 'sess-no-anchor-1',
        cwd: tmp,
        title: 'Transcript Only Session',
        updatedAt: '2026-11-23T06:00:00.000Z',
      },
    ]);
    const host3 = new FakeTernHost();
    const term3 = await createConnectedSession(host3);
    const ctrl3 = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: term3,
      output: host3.safeOutput,
      acpSpawn: s3.harness.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run3 = ctrl3.run();
    await ctrl3.readyPromise;

    await ctrl3.submitInput('/resume sess-resume-orch');
    await waitFor(() => ctrl3.store.getState().picker?.selectedId === 'sess-resume-orch');
    host3.input.emit('\r');
    await waitFor(
      () => ctrl3.store.getState().sessionId === 'sess-resume-orch' && !ctrl3.store.getState().isReplaying,
    );
    expect(ctrl3.store.getState().controls.currentModelId).toBe('gemini-pro-orchestrator-neon');
    expect(ctrl3.store.getState().controls.supportsThoughtLevel).toBe(false);
    expect(ctrl3.store.getState().controls.currentModeId).toBe('plan');

    // Switching `/mode` updates anchor JSON on disk
    await ctrl3.submitInput('/mode auto');
    await waitFor(() => ctrl3.store.getState().controls.currentModeId === 'auto');
    expect((await previewStore.load('sess-resume-orch'))?.mode).toBe('auto');

    // Resuming a session with no oma anchor recovers model + thought from transcript.jsonl (skipping worker model)
    await ctrl3.submitInput('/resume sess-no-anchor-1');
    await waitFor(() => ctrl3.store.getState().picker?.selectedId === 'sess-no-anchor-1');
    host3.input.emit('\r');
    await waitFor(
      () => ctrl3.store.getState().sessionId === 'sess-no-anchor-1' && !ctrl3.store.getState().isReplaying,
    );
    expect(ctrl3.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctrl3.store.getState().controls.currentThoughtLevel).toBe('low');
    await ctrl3.shutdown({ cleanExit: true });
    await run3;

    // 4) `oma -c` on a transcript-only session recovers Orchestrator variant (skipping internal worker model)
    const s4 = makeMockServer([
      {
        sessionId: 'sess-no-anchor-2',
        cwd: tmp,
        title: 'Transcript Only Orch',
        updatedAt: '2026-11-23T09:00:00.000Z',
      },
    ]);
    const host4 = new FakeTernHost();
    const term4 = await createConnectedSession(host4);
    const ctrl4 = new AppController({
      cli: parseCliArgs(['-c']),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: term4,
      output: host4.safeOutput,
      acpSpawn: s4.harness.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run4 = ctrl4.run();
    await ctrl4.readyPromise;
    expect(ctrl4.store.getState().sessionId).toBe('sess-no-anchor-2');
    expect(ctrl4.store.getState().controls.currentModelId).toBe('gemini-pro-orchestrator-neon');
    expect(ctrl4.store.getState().controls.supportsThoughtLevel).toBe(false);
    await ctrl4.shutdown({ cleanExit: true });
    await run4;
  });

  test('post-compaction history hiding for live agy CHECKPOINT /compact, [Show earlier]/[Hide earlier], /settings toggle, explicit ACP compaction, auto-compaction, and /resume replay', async () => {
    const tmp = makeTempDir();
    const brainDir = join(tmp, 'brain');
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const configPath = join(tmp, 'config.toml');

    const replayLiveNodes = (host: FakeTernHost): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'text') {
          const e = nodes.get(op[1]);
          if (e) {
            const prev = typeof e.p['text'] === 'string' ? e.p['text'] : '';
            e.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const e = nodes.get(op[1]);
          if (e) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete e.p[k];
              else e.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    // -----------------------------------------------------------------------
    // Part 1: Live `/compact` (agy 1.5.14 transcript.jsonl CHECKPOINT flow),
    //         [Show earlier]/[Hide earlier], /copy & /export, /settings toggle,
    //         and mid-turn auto-compaction via usage_update drop
    // -----------------------------------------------------------------------
    const sidLive = 'sess-compact-live';
    const transcriptFileLive = getTranscriptPath(sidLive, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptFileLive, '..'), { recursive: true });
    let stepSeq = 0;

    const copiedTexts: string[] = [];
    const host1 = new FakeTernHost();
    const session1 = await createConnectedSession(host1);
    const acp1 = new MockAcpHarness();

    acp1.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity', version: '1.5.14' },
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          },
        });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sidLive, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        const blocks = (msg.params?.['prompt'] as Array<{ type: string; text?: string }> | undefined) ?? [];
        const promptText = blocks.find(b => b.type === 'text')?.text ?? '';
        appendFileSync(
          transcriptFileLive,
          JSON.stringify({
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            step_index: stepSeq++,
            content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>`,
          }) + '\n',
          'utf8',
        );

        if (promptText.trim() === '/compact') {
          // Real agy 1.5.14 behavior: NO compaction_update / agent_message_chunk over ACP,
          // only CHECKPOINT in transcript.jsonl + usage_update + end_turn
          appendFileSync(
            transcriptFileLive,
            JSON.stringify({
              type: 'CHECKPOINT',
              source: 'SYSTEM',
              status: 'DONE',
              step_index: stepSeq++,
              created_at: '2026-11-23T10:30:00Z',
              input_tokens: 800,
              cache_read_tokens: 180000,
              output_tokens: 450,
              content:
                '# Resuming from a compaction\n\n<summary>\nKey context summarized cleanly.\n</summary>\n\n# Conversation Logs',
            }) + '\n',
            'utf8',
          );
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 12000, size: 1000000 } },
          });
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { outputTokens: 450 } },
          });
        } else if (promptText === 'Auto-compact mid turn') {
          appendFileSync(
            transcriptFileLive,
            JSON.stringify({
              type: 'CHECKPOINT',
              source: 'SYSTEM',
              status: 'DONE',
              step_index: stepSeq++,
              created_at: '2026-11-23T10:31:00Z',
              input_tokens: 500,
              cache_read_tokens: 90000,
              output_tokens: 300,
              content: '<summary>\nAuto-compacted summary mid-turn.\n</summary>',
            }) + '\n',
            'utf8',
          );
          // Drop usage from 180k -> 14k mid-turn while streaming
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 14000, size: 1000000 } },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sidLive,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continuing after auto-compaction' } },
            },
          });
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          });
        } else {
          appendFileSync(
            transcriptFileLive,
            JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 200, cache_read_tokens: 1000, output_tokens: 50 }) + '\n',
            'utf8',
          );
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 180000, size: 1000000 } },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sidLive,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `Reply to: ${promptText}` },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const ctrl1 = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: session1,
      output: host1.safeOutput,
      acpSpawn: acp1.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath,
      clipboard: {
        readImage: async () => null,
        readText: async () => null,
        writeText: async text => {
          copiedTexts.push(text);
          return true;
        },
        isRemoteSshWithoutDisplay: () => false,
      },
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run1 = ctrl1.run();
    await ctrl1.readyPromise;

    await ctrl1.submitInput('First question');
    await waitFor(() => !ctrl1.store.getState().isStreaming && ctrl1.store.transcript.turns.length === 1);
    await ctrl1.submitInput('Second question');
    await waitFor(() => !ctrl1.store.getState().isStreaming && ctrl1.store.transcript.turns.length === 2);

    // Before compaction, both Turn 0 and Turn 1 are mounted in main
    expect(replayLiveNodes(host1).has('main.t0-user')).toBe(true);
    expect(replayLiveNodes(host1).has('main.t1-user')).toBe(true);
    expect(replayLiveNodes(host1).has('main.compacted-history')).toBe(false);

    // Send `/compact`
    await ctrl1.submitInput('/compact');
    await waitFor(() => !ctrl1.store.getState().isStreaming && ctrl1.store.transcript.turns.length === 3);
    await waitFor(() => replayLiveNodes(host1).has('main.compacted-history'));

    const liveAfterCompact = replayLiveNodes(host1);
    expect(liveAfterCompact.has('main.t0-user')).toBe(false);
    expect(liveAfterCompact.has('main.t1-user')).toBe(false);
    expect(liveAfterCompact.has('main.t2-user')).toBe(true);
    expect(
      host1.allOps.some(op => op[0] === 'del' && (op[1] === 'main.t0-user' || op[1] === 'main.t1-user')),
    ).toBe(true);

    // Banner text & summary card present
    expect(JSON.stringify(liveAfterCompact.get('main.compacted-history.label')?.p['spans'])).toContain(
      '2 earlier turns hidden after compaction',
    );
    expect(liveAfterCompact.get('main.compacted-history.toggle')?.p['text']).toBe('Show earlier');
    const compactSection = [...liveAfterCompact.entries()].find(
      ([, v]) => v.k === 'section' && v.p['role'] === 'omp.compaction',
    );
    expect(compactSection).toBeDefined();
    expect(JSON.stringify(liveAfterCompact.get(`${compactSection![0]}.summary`)?.p ?? {})).toContain(
      'Key context summarized cleanly.',
    );

    // Toggle `[Show earlier]` mounts Turns 0 & 1 and switches button to `[Hide earlier]`
    host1.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.compacted-history.toggle', act: 'click' });
    await waitFor(() => replayLiveNodes(host1).has('main.t0-user'));
    const liveExpanded = replayLiveNodes(host1);
    expect(liveExpanded.has('main.t1-user')).toBe(true);
    expect(liveExpanded.get('main.compacted-history.toggle')?.p['text']).toBe('Hide earlier');

    // Toggle `[Hide earlier]` hides Turns 0 & 1 again
    host1.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.compacted-history.toggle', act: 'click' });
    await waitFor(() => !replayLiveNodes(host1).has('main.t0-user'));

    // Underlying transcript remains intact for `/copy 2` (Turn 0, since Turn 2 `/compact` has empty assistant reply) & `/export`
    await ctrl1.submitInput('/copy 2');
    expect(copiedTexts).toEqual(['Reply to: First question']);
    const exportPath = join(tmp, 'compacted-export.md');
    await ctrl1.submitInput(`/export ${exportPath}`);
    expect(readFileSync(exportPath, 'utf8')).toContain('First question');

    // `/settings` `ui.collapse_compacted` false reveals hidden turns & persists to config.toml
    await ctrl1.submitInput('/settings');
    await waitFor(() => ctrl1.store.getState().settings !== null);
    host1.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'ui.collapse_compacted',
      value: false,
    });
    await waitFor(() => replayLiveNodes(host1).has('main.t0-user'));
    await waitFor(() => existsSync(configPath));
    expect(parseConfigToml(readFileSync(configPath, 'utf8')).config.ui.collapse_compacted).toBe(false);

    // Toggle `ui.collapse_compacted` back on and close settings
    host1.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'ui.collapse_compacted',
      value: true,
    });
    await waitFor(() => !replayLiveNodes(host1).has('main.t0-user'));
    expect(parseConfigToml(readFileSync(configPath, 'utf8')).config.ui.collapse_compacted).toBe(true);
    host1.input.emit('\x1b');
    await waitFor(() => ctrl1.store.getState().settings === null);

    // Mid-turn automatic compaction (Turn 3) collapses Turn 2 while keeping Turn 3 visible
    await ctrl1.submitInput('Auto-compact mid turn');
    await waitFor(() => !ctrl1.store.getState().isStreaming && ctrl1.store.transcript.turns.length === 4);
    await waitFor(() => !replayLiveNodes(host1).has('main.t2-user'));
    const liveAfterAuto = replayLiveNodes(host1);
    expect(liveAfterAuto.has('main.t3-user')).toBe(true);
    expect(JSON.stringify(liveAfterAuto.get('main.compacted-history.label')?.p['spans'])).toContain(
      '3 earlier turns hidden after compaction',
    );

    await ctrl1.shutdown({ cleanExit: true });
    await run1;

    // -----------------------------------------------------------------------
    // Part 2: Explicit ACP `compaction_update` / `compaction_summary_chunk` on Turn 1
    // -----------------------------------------------------------------------
    const host2 = new FakeTernHost();
    const session2 = await createConnectedSession(host2);
    const acp2 = new MockAcpHarness();
    let promptIdx2 = 0;

    acp2.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'sess-explicit-compact', configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        const idx = promptIdx2++;
        if (idx === 1) {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-explicit-compact',
              update: { sessionUpdate: 'compaction_update', status: 'done', text: 'Compacted via ACP' },
            },
          });
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-explicit-compact',
              update: { sessionUpdate: 'compaction_summary_chunk', text: 'Explicit ACP summary' },
            },
          });
        }
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-explicit-compact',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Resp ${idx}` } },
          },
        });
        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const ctrl2 = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: session2,
      output: host2.safeOutput,
      acpSpawn: acp2.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config-explicit.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
    });
    const run2 = ctrl2.run();
    await ctrl2.readyPromise;
    await ctrl2.submitInput('Turn zero');
    await waitFor(() => !ctrl2.store.getState().isStreaming && ctrl2.store.transcript.turns.length === 1);
    await ctrl2.submitInput('Turn one');
    await waitFor(() => !ctrl2.store.getState().isStreaming && ctrl2.store.transcript.turns.length === 2);
    await waitFor(() => !replayLiveNodes(host2).has('main.t0-user'));
    expect(replayLiveNodes(host2).has('main.compacted-history')).toBe(true);
    expect(replayLiveNodes(host2).has('main.t1-user')).toBe(true);
    await ctrl2.shutdown({ cleanExit: true });
    await run2;

    // -----------------------------------------------------------------------
    // Part 3: `/resume` / `session/load` on compacted session hides pre-compaction turns
    //         on the initial rendered Tern frame (and does not settle hidden turns)
    // -----------------------------------------------------------------------
    const sidResume = 'sess-resume-compacted';
    const transcriptResume = getTranscriptPath(sidResume, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptResume, '..'), { recursive: true });
    writeFileSync(
      transcriptResume,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\nOld 1\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 2, content: '<USER_REQUEST>\nOld 2\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 4, content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
        JSON.stringify({
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          step_index: 5,
          content: '<summary>\nResumed compaction summary\n</summary>',
        }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 6, content: '<USER_REQUEST>\nFollow up\n</USER_REQUEST>' }),
      ].join('\n') + '\n',
      'utf8',
    );
    await previewStore.save({
      sessionId: sidResume,
      cwd: tmp,
      title: 'Compacted Resume Session',
      updatedAt: '2026-11-23T10:32:00.000Z',
      preview: [{ role: 'user', text: 'Follow up' }],
    });

    const host3 = new FakeTernHost();
    const session3 = await createConnectedSession(host3);
    const acp3 = new MockAcpHarness();

    acp3.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/load') {
        const sid = msg.params?.['sessionId'] as string;
        const sendReplay = (sessionUpdate: string, text: string) => {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate, content: { type: 'text', text } } },
          });
        };
        sendReplay('user_message_chunk', 'Old 1');
        sendReplay('agent_message_chunk', 'Old answer 1');
        sendReplay('user_message_chunk', 'Old 2');
        sendReplay('agent_message_chunk', 'Old answer 2');
        sendReplay('user_message_chunk', '/compact');
        sendReplay('user_message_chunk', 'Follow up');
        sendReplay('agent_message_chunk', 'Follow up answer');
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const ctrl3 = new AppController({
      cli: parseCliArgs(['--resume', sidResume]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: session3,
      output: host3.safeOutput,
      acpSpawn: acp3.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config-resume.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      replayDrainQuietMs: 15,
      installSignals: false,
      throttleMs: 5,
    });
    const run3 = ctrl3.run();
    await ctrl3.readyPromise;
    await waitFor(() => ctrl3.store.transcript.turns.length === 4 && !ctrl3.store.getState().isReplaying);
    expect(ctrl3.store.transcript.turns[2]?.user?.text).toBe('/compact');
    expect(ctrl3.store.transcript.turns[3]?.user?.text).toBe('Follow up');

    const resumedLive = replayLiveNodes(host3);
    expect(resumedLive.has('main.compacted-history')).toBe(true);
    expect(resumedLive.has('main.t0-user')).toBe(false);
    expect(resumedLive.has('main.t1-user')).toBe(false);
    expect(resumedLive.has('main.t2-user')).toBe(true);
    expect(resumedLive.has('main.t3-user')).toBe(true);

    // Pre-compaction turns were never even added or settled on the resumed Tern frame
    expect(
      host3.allOps.some(
        op => (op[0] === 'add' && (op[4].id === 'main.t0-user' || op[4].id === 'main.t1-user')) ||
              (op[0] === 'settle' && (String(op[1]).startsWith('main.t0-') || String(op[1]).startsWith('main.t1-') || op[1] === 'main.turn-0' || op[1] === 'main.turn-1')),
      ),
    ).toBe(false);
    // Boundary turn t2 WAS settled
    expect(host3.allOps.some(op => op[0] === 'settle' && String(op[1]).startsWith('main.t2-'))).toBe(true);

    await ctrl3.shutdown({ cleanExit: true });
    await run3;

    // -----------------------------------------------------------------------
    // Part 4: `/resume` / `oma -c` with mid-turn auto-compaction renders `omp.compaction`
    //         at chronological position (before post-compaction tool & final reply)
    //         and installs pre-compaction blur neutralization rules
    // -----------------------------------------------------------------------
    expect(WELCOME_LOGO_STYLESHEET).toContain('omp.compaction.hidden');
    expect(WELCOME_LOGO_STYLESHEET).toContain('filter: none;');

    const sidMid = 'sess-resume-midturn-compacted';
    const transcriptMid = getTranscriptPath(sidMid, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptMid, '..'), { recursive: true });
    writeFileSync(
      transcriptMid,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: '<USER_REQUEST>\nFirst topic\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, content: 'First answer', input_tokens: 100, output_tokens: 10 }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 2, content: '<USER_REQUEST>\nSecond topic\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, content: 'Second answer', input_tokens: 100, output_tokens: 10 }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 4, content: '<USER_REQUEST>\nInvestigate bug\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 5, content: 'Initial plan before compaction', input_tokens: 150, output_tokens: 20 }),
        JSON.stringify({ type: 'GENERIC', step_index: 6, status: 'DONE', content: 'Tool 1 out' }),
        JSON.stringify({ type: 'GENERIC', step_index: 7, status: 'DONE', content: 'Tool 2 out' }),
        JSON.stringify({
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          step_index: 8,
          content: '<summary>\nMid-turn resumed compaction\n</summary>',
        }),
        JSON.stringify({ type: 'GENERIC', step_index: 9, status: 'DONE', content: 'Post-compaction tool out' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 10, content: 'Final answer after compaction', input_tokens: 220, output_tokens: 30 }),
      ].join('\n') + '\n',
      'utf8',
    );

    const host4 = new FakeTernHost();
    const session4 = await createConnectedSession(host4);
    const acp4 = new MockAcpHarness();

    acp4.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        });
      } else if (msg.method === 'session/load') {
        const sid = msg.params?.['sessionId'] as string;
        const sendChunk = (sessionUpdate: string, text: string) => {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate, content: { type: 'text', text } } },
          });
        };
        const sendTool = (toolCallId: string, title: string) => {
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId,
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title,
              },
            },
          });
        };
        sendChunk('user_message_chunk', 'First topic');
        sendChunk('agent_message_chunk', 'First answer');
        sendChunk('user_message_chunk', 'Second topic');
        sendChunk('agent_message_chunk', 'Second answer');
        sendChunk('user_message_chunk', 'Investigate bug');
        sendChunk('agent_message_chunk', 'Initial plan before compaction');
        sendTool('mid-resume-t1', 'cmd 1');
        sendTool('mid-resume-t2', 'cmd 2');
        sendTool('mid-resume-t3', 'post-compact cmd');
        sendChunk('agent_message_chunk', 'Final answer after compaction');
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sid, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const replayMainChildOrder = (host: FakeTernHost): string[] => {
      let order: string[] = [];
      const insertBefore = (id: string, before: string | null): void => {
        if (before === null) {
          order.push(id);
          return;
        }
        const idx = order.indexOf(before);
        if (idx >= 0) order.splice(idx, 0, id);
        else order.push(id);
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          const parent = op[2];
          if (op[4].id === 'main') {
            order = (op[4].c ?? []).map(c => c.id);
          } else if (parent === 'main') {
            insertBefore(op[4].id, op[3]);
          }
        } else if (op[0] === 'del') {
          order = order.filter(id => id !== op[1]);
        } else if (op[0] === 'move' && op[2] === 'main') {
          order = order.filter(id => id !== op[1]);
          insertBefore(op[1], op[3]);
        }
      }
      return order;
    };

    const ctrl4 = new AppController({
      cli: parseCliArgs(['--resume', sidMid]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: session4,
      output: host4.safeOutput,
      acpSpawn: acp4.createSpawnFn(),
      previewStore,
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config-resume-mid.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      replayDrainQuietMs: 15,
      installSignals: false,
      throttleMs: 5,
    });
    const run4 = ctrl4.run();
    await ctrl4.readyPromise;
    await waitFor(() => ctrl4.store.transcript.turns.length === 3 && !ctrl4.store.getState().isReplaying);

    const midResumedLive = replayLiveNodes(host4);
    expect(midResumedLive.has('main.compacted-history')).toBe(true);
    expect(midResumedLive.has('main.t0-user')).toBe(false);
    expect(midResumedLive.has('main.t1-user')).toBe(false);
    expect(midResumedLive.has('main.t2-user')).toBe(true);

    const compactNodeEntry = [...midResumedLive.entries()].find(
      ([, v]) => v.k === 'section' && v.p['role'] === 'omp.compaction',
    );
    expect(compactNodeEntry).toBeDefined();
    const compactNodeId = compactNodeEntry![0];
    const mainOrder = replayMainChildOrder(host4);
    const compactIdx = mainOrder.indexOf(compactNodeId);
    const preToolIdx = mainOrder.indexOf('main.t2-mid-resume-t2');
    const postToolIdx = mainOrder.indexOf('main.t2-mid-resume-t3');
    const finalReplyId = mainOrder.find(id => id.startsWith('main.t2-assistant-') && mainOrder.indexOf(id) > postToolIdx);

    expect(compactIdx).toBeGreaterThan(preToolIdx);
    expect(postToolIdx).toBeGreaterThan(compactIdx);
    expect(finalReplyId).toBeDefined();
    expect(mainOrder[mainOrder.length - 1]).not.toBe(compactNodeId);

    await ctrl4.shutdown({ cleanExit: true });
    await run4;
  });

  test('detects real agy 1.5.14 silent >10s transcript RUNNING tasks, MCP commands, >=10s unclassified tool promotion, and hidden-mode background cards', async () => {
    const tmp = makeTempDir();
    const brainDir = join(tmp, 'brain');
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 2_000_000;
    const sessionId = 'sess-bg-live-e2e';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: brainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    const promptResolvers: Array<(res: { stopReason: string }) => void> = [];
    let promptNum = 0;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
      } else if (msg.method === 'session/prompt') {
        promptNum += 1;
        if (promptNum === 1) {
          // Scenario 1: Real agy 1.5.14 acp pattern - starts `run_command` in_progress and waits silently
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-agy-bg',
                name: 'run_command',
                kind: 'execute',
                status: 'in_progress',
                title: 'echo step completed && sleep 13',
                args: {
                  CommandLine: 'echo step completed && sleep 13',
                  WaitMsBeforeAsync: 10000,
                },
              },
            },
          });
          promptResolvers.push(res => h.send({ jsonrpc: '2.0', id: msg.id, result: res }));
        } else if (promptNum === 2) {
          // Scenario 2: MCP command (`onessh:exec` with kind: 'other') -> immediate jobs HUD
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-mcp-exec',
                name: 'onessh:exec',
                kind: 'other',
                status: 'in_progress',
                title: 'onessh:exec',
              },
            },
          });
          promptResolvers.push(res => h.send({ jsonrpc: '2.0', id: msg.id, result: res }));
        } else if (promptNum === 3) {
          // Scenario 3: Unclassified slow tool (`search_web` with kind: 'search') -> promotes >= 10s
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-slow-web',
                name: 'search_web',
                kind: 'search',
                status: 'in_progress',
                title: 'Deep search',
              },
            },
          });
          promptResolvers.push(res => h.send({ jsonrpc: '2.0', id: msg.id, result: res }));
        } else if (promptNum === 4) {
          // Scenario 4: Detached handoff in `hidden` toolDisplayMode must stay visible as background
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-handoff-hidden',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'bun run watch',
                args: { CommandLine: 'bun run watch', WaitMsBeforeAsync: 500 },
                rawOutput: {
                  exit_code: 0,
                  output: [
                    'Created At: 2026-11-23T11:35:28+08:00',
                    'Tool is running as a background task with task id: sess-bg-live-e2e/task-91',
                    'Task Description: bun run watch',
                    'Log output:',
                    'step completed cleanly',
                  ].join('\n'),
                },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 5) {
          // Scenario 5: Completed run_command printing background text in stdout must NOT light jobs
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-stdout-fp-e2e',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'rg background task src/',
                args: { CommandLine: 'rg background task src/' },
                rawOutput: {
                  exit_code: 0,
                  output: [
                    'Command exited with code 0.',
                    '',
                    'Command output:',
                    'Tool is running as a background task with task id: fake/task-999',
                  ].join('\n'),
                },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 6) {
          // Scenario 6: Detached bash settles via `was canceled` transcript SYSTEM_MESSAGE
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-cancel-e2e',
                name: 'run_command',
                kind: 'execute',
                status: 'in_progress',
                title: 'sleep 99',
                args: { CommandLine: 'sleep 99', WaitMsBeforeAsync: 10000 },
              },
            },
          });
          promptResolvers.push(res => h.send({ jsonrpc: '2.0', id: msg.id, result: res }));
        } else if (promptNum === 7) {
          // Scenario 7: Detached bash settles via server-restart SYSTEM_MESSAGE
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-restart-e2e',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'tail -f app.log',
                args: { CommandLine: 'tail -f app.log', WaitMsBeforeAsync: 500 },
                rawOutput: {
                  output: 'Tool is running as a background task with task id: sess-bg-live-e2e/task-702',
                },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (promptNum === 8) {
          // Scenario 8: Detached invoke_subagent lights up agents WITHOUT lighting up jobs
          h.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call-subagent-only-e2e',
                name: 'invoke_subagent',
                status: 'completed',
                title: 'invoke_subagent',
                args: { name: 'explorer', task: 'Scan repo' },
                rawOutput: { conversationId: 'sub-conv-88', status: 'running' },
              },
            },
          });
          h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.method === 'session/cancel') {
        const resolve = promptResolvers.shift();
        resolve?.({ stopReason: 'cancelled' });
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/close') {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
        h.crash(0);
      }
    });

    const replayNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const c of n.c) addSubtree(c);
      };
      const delSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const k of [...nodes.keys()]) {
          if (k.startsWith(prefix)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      toolWatchIntervalMs: 15,
      backgroundDoneGraceMs: 25,
      now: () => clock,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // --- 1. Real agy 1.5.14 acp silent >10s transcript RUNNING task ---
    const p1 = controller.submitInput('Run slow build');
    await waitFor(() => controller.store.transcript.getToolById('call-agy-bg') !== undefined);
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));

    // agy writes RUNNING entry into transcript.jsonl after 10s without emitting ACP tool_call_update
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-23T11:35:28+08:00',
        content: [
          'Created At: 2026-11-23T11:35:28+08:00',
          `Tool is running as a background task with task id: ${sessionId}/task-2`,
          'Task Description: echo step completed && sleep 13',
          'Task logs are available at: file:///tmp/task-2.log',
          'Log output:',
          'step completed',
        ].join('\n'),
      }) + '\n',
      'utf8',
    );

    await waitFor(() => controller.store.transcript.getToolById('call-agy-bg')?.backgroundRunning === true);
    expect(controller.store.transcript.getToolById('call-agy-bg')?.backgroundTaskId).toBe(
      `${sessionId}/task-2`,
    );
    await waitFor(() => {
      const m = replayNodes();
      const toolNode = m.get('main.t0-call-agy-bg');
      const stateNode = m.get('main.t0-call-agy-bg.run.foot.state');
      return (
        JSON.stringify(toolNode?.p['meta'] ?? []).includes('background · task-2') &&
        JSON.stringify(stateNode?.p['spans'] ?? []).includes('background')
      );
    });
    expect(replayNodes().get('dock.hud.running.jobs.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);

    // Command completes via ACP tool_call_update + transcript SYSTEM_MESSAGE -> clears HUD & must not resurrect
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-23T11:35:43+08:00',
        content: `<SYSTEM_MESSAGE>\nTask id "${sessionId}/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8',
    );
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-agy-bg',
          status: 'completed',
          rawOutput: { output: 'Command exited with code 0.\n', exit_code: 0 },
        },
      },
    });
    promptResolvers.shift()?.({ stopReason: 'end_turn' });
    await p1;
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));
    await new Promise(r => setTimeout(r, 45));
    expect(controller.store.transcript.getToolById('call-agy-bg')?.backgroundRunning).toBe(false);
    expect(replayNodes().has('dock.hud.running.jobs')).toBe(false);

    // --- 2. MCP command tool (`onessh:exec`) lights up HUD jobs immediately ---
    const p2 = controller.submitInput('Run remote command');
    await waitFor(() => controller.store.transcript.getToolById('call-mcp-exec') !== undefined);
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));
    expect(replayNodes().get('dock.hud.running.jobs.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);

    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-mcp-exec', status: 'completed' },
      },
    });
    promptResolvers.shift()?.({ stopReason: 'end_turn' });
    await p2;
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));

    // --- 3. Unclassified slow tool (`search_web`) promotes at >= 10s via watch timer ---
    const p3 = controller.submitInput('Run deep search');
    await waitFor(() => controller.store.transcript.getToolById('call-slow-web') !== undefined);
    clock += 2000;
    await new Promise(r => setTimeout(r, 40));
    expect(replayNodes().has('dock.hud.running.jobs')).toBe(false);

    clock += 9000;
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));
    expect(replayNodes().get('dock.hud.running.jobs.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);

    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-slow-web', status: 'completed' },
      },
    });
    promptResolvers.shift()?.({ stopReason: 'end_turn' });
    await p3;
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));

    // --- 4. Detached handoff stays visible as background in `hidden` mode with HUD jobs lit ---
    controller.store.setToolDisplayMode('hidden');
    await controller.submitInput('Start hidden watch');
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));
    const hiddenNodes = replayNodes();
    expect(hiddenNodes.has('main.t3-call-handoff-hidden')).toBe(true);
    expect(hiddenNodes.get('main.t3-call-handoff-hidden')?.p['status']).toBe('running');
    expect(JSON.stringify(hiddenNodes.get('main.t3-call-handoff-hidden')?.p['meta'] ?? [])).toContain(
      'background · task-91',
    );

    await controller.cancelPendingAndTurn();
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));

    // --- 5. Completed `run_command` with stdout fake background text must NOT trigger HUD jobs ---
    await controller.submitInput('Search background string');
    await waitFor(() => !controller.store.getState().isStreaming);
    await new Promise(r => setTimeout(r, 35));
    expect(replayNodes().has('dock.hud.running.jobs')).toBe(false);

    // --- 6. `was canceled with result` transcript SYSTEM_MESSAGE clears HUD jobs & backgroundRunning ---
    const p6 = controller.submitInput('Run cancellable command');
    await waitFor(() => controller.store.transcript.getToolById('call-cancel-e2e') !== undefined);
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 20,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-11-23T11:40:00+08:00',
        content: [
          'Created At: 2026-11-23T11:40:00+08:00',
          `Tool is running as a background task with task id: ${sessionId}/task-601`,
          'Task Description: sleep 99',
        ].join('\n'),
      }) + '\n',
      'utf8',
    );
    await waitFor(() => controller.store.transcript.getToolById('call-cancel-e2e')?.backgroundRunning === true);
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 21,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-23T11:40:05+08:00',
        content: `<SYSTEM_MESSAGE>\nTask id "${sessionId}/task-601" was canceled with result:\nTool execution was canceled\n</SYSTEM_MESSAGE>`,
      }) + '\n',
      'utf8',
    );
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-cancel-e2e',
          status: 'failed',
          rawOutput: { output: 'Tool execution was canceled' },
        },
      },
    });
    promptResolvers.shift()?.({ stopReason: 'end_turn' });
    await p6;
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));
    expect(controller.store.transcript.getToolById('call-cancel-e2e')?.backgroundRunning).toBe(false);

    // --- 7. Server-restart notice clears detached task from HUD jobs ---
    await controller.submitInput('Start tail log');
    await waitFor(() => replayNodes().has('dock.hud.running.jobs'));
    expect(controller.store.transcript.getToolById('call-restart-e2e')?.backgroundRunning).toBe(true);
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'notice',
          level: 'warning',
          message: '[Notice] All your subagents and background tasks have been stopped due to server restart.',
        },
      },
    });
    await waitFor(() => !replayNodes().has('dock.hud.running.jobs'));
    expect(controller.store.transcript.getToolById('call-restart-e2e')?.backgroundRunning).toBe(false);

    // --- 8. Detached `invoke_subagent` lights up `agents` WITHOUT lighting up `jobs` ---
    await controller.submitInput('Launch background explorer');
    await waitFor(() => replayNodes().has('dock.hud.running.agents'));
    const subOnlyNodes = replayNodes();
    expect(subOnlyNodes.get('dock.hud.running.agents.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);
    expect(subOnlyNodes.has('dock.hud.running.jobs')).toBe(false);

    await controller.cancelPendingAndTurn();
    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('embedded HTTP MCP todo tool, live HUD checklist, 60s auto-clear & /todo expand, silent auto-allow, /todo slash suite + <system-reminder>, and /resume replay', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let capturedNewSessionParams: Record<string, unknown> | undefined;
    let capturedLoadSessionParams: Record<string, unknown> | undefined;
    const sentPrompts: Array<Array<{ type?: string; text?: string }>> = [];
    const sentPermissions: unknown[] = [];

    const replaySessionId = 'sess-todo-replay';
    const liveSessionId = 'sess-todo-live';

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'agy', version: '1.5.14' },
          },
        });
        return;
      }

      if (msg.method === 'session/new') {
        capturedNewSessionParams = msg.params;
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: liveSessionId,
            configOptions: DEFAULT_CONFIG_OPTIONS,
          },
        });
        return;
      }

      if (msg.method === 'session/list') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              {
                sessionId: replaySessionId,
                cwd: tmp,
                title: 'Resumed Todo Session',
                updatedAt: '2026-11-23T14:00:00.000Z',
              },
            ],
          },
        });
        return;
      }

      if (msg.method === 'session/load') {
        capturedLoadSessionParams = msg.params;
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: replaySessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'Plan migration' },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: replaySessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'replay-todo-1',
              name: 'mcp_oma_todo_todo',
              title: 'Run mcp_oma_todo_todo',
              kind: 'other',
              status: 'in_progress',
              rawInput: {
                op: 'init',
                list: [
                  { phase: 'Prep', items: ['Audit API', 'Check schema'] },
                  { phase: 'Ship', items: ['Deploy build'] },
                ],
              },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: replaySessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'replay-todo-1',
              status: 'completed',
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: replaySessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'replay-todo-2',
              name: 'mcp_oma_todo_todo',
              title: 'Run mcp_oma_todo_todo',
              kind: 'other',
              status: 'completed',
              rawInput: {
                op: 'done',
                task: ['Audit API', 'Check schema'],
              },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: replaySessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Prep finished.' },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: replaySessionId,
            configOptions: DEFAULT_CONFIG_OPTIONS,
          },
        });
        return;
      }

      if (msg.method === 'session/prompt') {
        const blocks = ((msg.params?.prompt as Array<{ type?: string; text?: string }>) ?? []).map(
          b => ({ type: b.type, text: b.text }),
        );
        sentPrompts.push(blocks);
        const promptText = blocks.map(b => b.text ?? '').join('\n');
        const mcpServers = (capturedNewSessionParams?.mcpServers as Array<{ name?: string; url?: string }>) ?? [];
        const todoUrl = mcpServers.find(s => s.name === 'oma_todo')?.url;

        if (promptText.includes('Start multi-phase work')) {
          void (async () => {
            // Simulate permission prompt for todo -> must be auto-allowed silently
            h.send({
              jsonrpc: '2.0',
              id: 701,
              method: 'session/request_permission',
              params: {
                sessionId: liveSessionId,
                toolCall: {
                  toolCallId: 'todo-live-1',
                  name: 'mcp_oma_todo_todo',
                  title: 'Run mcp_oma_todo_todo',
                },
                options: [{ optionId: 'allow-once-id', name: 'Allow once', kind: 'allow_once' }],
              },
            });

            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: liveSessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'todo-live-1',
                  name: 'mcp_oma_todo_todo',
                  title: 'Run mcp_oma_todo_todo',
                  kind: 'other',
                  status: 'in_progress',
                  rawInput: {
                    op: 'init',
                    list: [
                      { phase: 'Phase 1', items: ['Step A'] },
                      { phase: 'Phase 2', items: ['Step B'] },
                    ],
                  },
                },
              },
            });

            await fetch(todoUrl!, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 11,
                method: 'tools/call',
                params: {
                  _meta: {
                    'antigravity.google/root_conversation_id': liveSessionId,
                  },
                  name: 'todo',
                  arguments: {
                    op: 'init',
                    list: [
                      { phase: 'Phase 1', items: ['Step A'] },
                      { phase: 'Phase 2', items: ['Step B'] },
                    ],
                  },
                },
              }),
            });

            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: liveSessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'todo-live-1',
                  status: 'completed',
                },
              },
            });

            // Complete Step A so Phase 1 is collapsed in HUD and Step B becomes active
            await fetch(todoUrl!, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 12,
                method: 'tools/call',
                params: {
                  _meta: {
                    'antigravity.google/root_conversation_id': liveSessionId,
                  },
                  name: 'todo',
                  arguments: { op: 'done', task: 'Step A' },
                },
              }),
            });

            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: liveSessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'todo-live-2',
                  name: 'mcp_oma_todo_todo',
                  title: 'Run mcp_oma_todo_todo',
                  kind: 'other',
                  status: 'completed',
                  rawInput: { op: 'done', task: 'Step A' },
                },
              },
            });

            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: liveSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Phase 1 complete.' },
                },
              },
            });
            h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          })();
          return;
        }

        if (promptText.includes('Finish remaining work')) {
          void (async () => {
            await fetch(todoUrl!, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 13,
                method: 'tools/call',
                params: {
                  _meta: {
                    'antigravity.google/root_conversation_id': liveSessionId,
                  },
                  name: 'todo',
                  arguments: { op: 'done', task: 'Step B' },
                },
              }),
            });
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: liveSessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'todo-live-3',
                  name: 'mcp_oma_todo_todo',
                  title: 'Run mcp_oma_todo_todo',
                  kind: 'other',
                  status: 'completed',
                  rawInput: { op: 'done', task: 'Step B' },
                },
              },
            });
            h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          })();
          return;
        }

        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (msg.id === 701) {
        sentPermissions.push(msg.result);
        return;
      }

      if (msg.id !== undefined) {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    type ReplayedWireNode = { id: string; k: string; p: Record<string, unknown> };
    const replayNodes = () => {
      const nodes = new Map<string, ReplayedWireNode>();
      const addSubtree = (n: WireNode) => {
        nodes.set(n.id, { id: n.id, k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) for (const child of n.c) addSubtree(child);
      };
      const delSubtree = (prefix: string) => {
        for (const k of [...nodes.keys()]) {
          if (k === prefix || k.startsWith(`${prefix}.`)) nodes.delete(k);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') addSubtree(op[4]);
        else if (op[0] === 'del') delSubtree(op[1]);
        else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const clipboardWritten: string[] = [];
    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      clipboard: {
        isRemoteSshWithoutDisplay: () => false,
        readImage: async () => null,
        readText: async () => '',
        writeText: async text => {
          clipboardWritten.push(text);
          return true;
        },
      },
      editTodoExternal: async () => '# Edited Phase\n- [x] Task X\n- [ ] Task Y\n',
      todoAutoClearDelayMs: 50,
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Verify session/new injected oma_todo HTTP MCP + _meta.antigravity.systemPrompt.append
    const newMcp = capturedNewSessionParams?.mcpServers as Array<{ type?: string; name?: string; url?: string }>;
    expect(newMcp).toHaveLength(1);
    expect(newMcp[0]?.type).toBe('http');
    expect(newMcp[0]?.name).toBe('oma_todo');
    expect(newMcp[0]?.url).toContain('http://127.0.0.1:');
    const newMeta = capturedNewSessionParams?._meta as { antigravity?: { systemPrompt?: { append?: string } } };
    expect(newMeta?.antigravity?.systemPrompt?.append).toContain('mcp_oma_todo_todo');

    // 2. Run multi-phase live MCP tool calls -> in-place omp.tool.todo + live HUD + silent auto-allow
    await controller.submitInput('Start multi-phase work');
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => {
      const m = replayNodes();
      return m.has('dock.activity.todo') && m.has('main.t0-todo-live-2');
    });

    // Silent auto-allow responded without creating approval card
    expect(sentPermissions).toEqual([{ outcome: { outcome: 'selected', optionId: 'allow-once-id' } }]);

    const liveNodes = replayNodes();
    const card2 = liveNodes.get('main.t0-todo-live-2');
    expect(card2?.p['role']).toBe('omp.tool.todo');
    expect(card2?.p['title']).toBe('Todo');
    expect(card2?.p['target']).toBe('1/2');
    expect(card2?.p['preview']).toBe('none');
    expect(liveNodes.has('main.plan')).toBe(false);
    expect(liveNodes.has('dock.hud.running.jobs')).toBe(false);

    const hudTodo = liveNodes.get('dock.activity.todo');
    expect(hudTodo?.p['role']).toBe('omp.hud.todo');
    expect(hudTodo?.p['mode']).toBe('hud');
    const hudPhases = hudTodo?.p['phases'] as Array<{ title: string; collapsed?: boolean; items: Array<{ status: string }> }>;
    expect(hudPhases).toHaveLength(2);
    expect(hudPhases[0]?.collapsed).toBe(true);
    expect(hudPhases[0]?.items[0]?.status).toBe('done');
    expect(hudPhases[1]?.collapsed).toBeUndefined();
    expect(hudPhases[1]?.items[0]?.status).toBe('active');

    // 3. Complete remaining work -> 50ms auto-dismiss hides HUD, `/todo expand` reveals uncollapsed
    await controller.submitInput('Finish remaining work');
    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => !replayNodes().has('dock.activity.todo'));

    await controller.submitInput('/todo expand');
    await waitFor(() => replayNodes().has('dock.activity.todo'));
    const revealedPhases = replayNodes().get('dock.activity.todo')?.p['phases'] as Array<{ collapsed?: boolean }>;
    expect(revealedPhases.every(p => p.collapsed === undefined)).toBe(true);

    // 4. Full `/todo` slash commands + next-turn <system-reminder> injection
    await controller.submitInput('/todo copy');
    expect(clipboardWritten[0]).toContain('# Phase 1');

    const exportPath = join(tmp, 'custom-todo.md');
    await controller.submitInput(`/todo export ${exportPath}`);
    expect(existsSync(exportPath)).toBe(true);

    await controller.submitInput('/todo edit');
    await waitFor(() => {
      const p = replayNodes().get('dock.activity.todo')?.p['phases'] as Array<{ title: string }> | undefined;
      return Boolean(p && p[0]?.title === 'Edited Phase');
    });

    await controller.submitInput('/todo append "Verify" Run final smoke check');
    await controller.submitInput('/todo start smoke');
    await controller.submitInput('/todo drop smoke');
    await controller.submitInput('/todo rm smoke');
    expect(controller.store.transcript.todoPhases.some(p => p.name === 'Verify')).toBe(false);

    await controller.submitInput('Continue after manual todo edit');
    await waitFor(() => !controller.store.getState().isStreaming);
    const lastOutbound = sentPrompts[sentPrompts.length - 1] ?? [];
    expect(lastOutbound.some(b => (b.text ?? '').includes('<system-reminder>'))).toBe(true);
    expect(lastOutbound.some(b => b.text === 'Continue after manual todo edit')).toBe(true);

    await controller.submitInput('/todo import custom-todo.md');
    expect(controller.store.transcript.todoPhases[0]?.name).toBe('Phase 1');

    await controller.submitInput('/todo rm');
    await waitFor(() => !replayNodes().has('dock.activity.todo'));

    // 5. Switch session -> `session/load` receives mcpServers & deterministically reconstructs todo HUD/cards
    await controller.submitInput('/resume');
    await waitFor(
      () =>
        controller.store.getState().picker?.kind === 'resume' &&
        !controller.store.getState().picker?.loading
    );
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().sessionId === replaySessionId);
    await waitFor(() => replayNodes().has('dock.activity.todo'));

    const loadMcp = capturedLoadSessionParams?.mcpServers as Array<{ name?: string; url?: string }>;
    expect(loadMcp?.[0]?.name).toBe('oma_todo');
    const replayedNodes = replayNodes();
    expect(replayedNodes.get('main.t0-replay-todo-2')?.p['target']).toBe('2/3');
    expect(replayedNodes.has('main.plan')).toBe(false);
    const replayedHudPhases = replayedNodes.get('dock.activity.todo')?.p['phases'] as Array<{ title: string; collapsed?: boolean }>;
    expect(replayedHudPhases.map(p => p.title)).toEqual(['1. Prep', '2. Ship']);
    expect(replayedHudPhases[0]?.collapsed).toBe(true);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('todo edge guards: unquoted append, non-oma todo approval, reminder separation/retry/replay, anchor persistence across /resume, disabled MCP, collapse re-arm, and edit error handling', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    const sessId = 'sess-todo-guards';
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const sentPrompts: Array<Array<{ type?: string; text?: string }>> = [];
    const permissionResponses: unknown[] = [];
    let failNextPrompt = false;
    let replayReminderText = '';
    let loadCount = 0;
    let newCount = 0;
    let todoMcpUrl: string | undefined;
    let pendingExternalPromptId: number | string | undefined;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'agy', version: '1.5.14' },
          },
        });
        return;
      }

      if (msg.method === 'session/new') {
        newCount += 1;
        const p = msg.params as { mcpServers?: Array<{ name?: string; url?: string }> } | undefined;
        const url = p?.mcpServers?.find(s => s.name === 'oma_todo')?.url;
        if (url) todoMcpUrl = url;
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: newCount === 1 ? sessId : 'sess-todo-other',
            configOptions: DEFAULT_CONFIG_OPTIONS,
          },
        });
        return;
      }

      if (msg.method === 'session/list') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [{ sessionId: sessId, cwd: tmp, title: 'Guard Session', updatedAt: '2026-11-23T14:20:00.000Z' }],
          },
        });
        return;
      }

      if (msg.method === 'session/load') {
        loadCount += 1;
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sessId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: {
                type: 'text',
                text: replayReminderText
                  ? `${replayReminderText}Hello resumed`
                  : 'Hello resumed',
              },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sessId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'old-todo-1',
              name: 'mcp_oma_todo_todo',
              title: 'Run mcp_oma_todo_todo',
              kind: 'other',
              status: 'completed',
              rawInput: { op: 'init', items: ['Old phantom task'] },
            },
          },
        });
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: sessId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
        return;
      }

      if (msg.method === 'session/prompt') {
        const blocks = ((msg.params?.prompt as Array<{ type?: string; text?: string }>) ?? []).map(
          b => ({ type: b.type, text: b.text }),
        );
        sentPrompts.push(blocks);

        if (failNextPrompt) {
          failNextPrompt = false;
          h.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'transient prompt failure' },
          });
          return;
        }

        const joined = blocks.map(b => b.text ?? '').join('\n');
        if (joined.includes('Retry succeeds')) {
          void (async () => {
            if (todoMcpUrl) {
              await fetch(todoMcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 777,
                  method: 'tools/call',
                  params: {
                    _meta: {
                      'antigravity.google/root_conversation_id': sessId,
                    },
                    name: 'todo',
                    arguments: { op: 'init', items: ['Old phantom task'] },
                  },
                }),
              });
            }
            h.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sessId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'old-todo-1',
                  name: 'mcp_oma_todo_todo',
                  title: 'Run mcp_oma_todo_todo',
                  kind: 'other',
                  status: 'completed',
                  rawInput: { op: 'init', items: ['Old phantom task'] },
                },
              },
            });
            h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          })();
          return;
        }
        if (joined.includes('Ask external todo')) {
          pendingExternalPromptId = msg.id;
          h.send({
            jsonrpc: '2.0',
            id: 888,
            method: 'session/request_permission',
            params: {
              sessionId: sessId,
              toolCall: {
                toolCallId: 'ext-todo-1',
                name: 'todo',
                title: 'Todo',
              },
              options: [{ optionId: 'allow-ext', name: 'Allow', kind: 'allow_once' }],
            },
          });
          return;
        }

        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (msg.id === 888) {
        permissionResponses.push(msg.result);
        if (pendingExternalPromptId !== undefined) {
          const replyId = pendingExternalPromptId;
          pendingExternalPromptId = undefined;
          h.send({ jsonrpc: '2.0', id: replyId, result: { stopReason: 'end_turn' } });
        }
        return;
      }

      if (msg.id !== undefined) {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      clipboard: {
        isRemoteSshWithoutDisplay: () => false,
        readImage: async () => null,
        readText: async () => '',
        writeText: async () => true,
      },
      editTodoExternal: async () => {
        throw new Error('editor binary missing');
      },
      todoAutoClearDelayMs: 40,
      installSignals: false,
      throttleMs: 5,
      replayDrainQuietMs: 5,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    // 1. Unquoted multi-word `/todo append` must NOT create phase "Fix"
    await controller.submitInput('/todo append Fix login bug');
    expect(controller.store.transcript.todoPhases).toEqual([
      { name: 'Todos', tasks: [{ content: 'Fix login bug', status: 'in_progress' }] },
    ]);

    // Existing phase fuzzy match still works without quotes
    await controller.submitInput('/todo append todo Second check');
    expect(controller.store.transcript.todoPhases[0]?.tasks).toHaveLength(2);

    // `/todo edit` editor launch error is caught gracefully with toast
    await controller.submitInput('/todo edit');
    expect(controller.store.getState().toasts.some(t => t.text.includes('editor binary missing'))).toBe(true);

    // `/todo expand` then `/todo collapse` after completing all tasks re-arms auto-clear
    await controller.submitInput('/todo done');
    await controller.submitInput('/todo expand');
    expect(controller.store.transcript.plan?.phases?.[0]?.items.length).toBe(2);
    const opsBeforeCollapse = host.allOps.length;
    await controller.submitInput('/todo collapse');
    await waitFor(() =>
      host.allOps
        .slice(opsBeforeCollapse)
        .some(op => op[0] === 'del' && (op[1] === 'dock.activity.todo' || op[1] === 'dock.activity'))
    );

    // 2. Failed prompt preserves `<system-reminder>`, next prompt delivers it with `\n\n` separator
    failNextPrompt = true;
    await controller.submitInput('First attempt fails');
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]?.[0]?.text).toContain('<system-reminder>');
    expect(sentPrompts[0]?.[0]?.text?.endsWith('\n\n')).toBe(true);

    await controller.submitInput('Retry succeeds');
    await waitFor(() => !controller.store.getState().isStreaming);
    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]?.[0]?.text).toContain('<system-reminder>');
    replayReminderText = sentPrompts[1]![0]!.text!;

    // 3. Bare external `name: 'todo'` must NOT be silently auto-allowed
    await controller.submitInput('Ask external todo');
    await waitFor(() => controller.store.approvals.hasPending());
    expect(permissionResponses).toEqual([]);
    expect(controller.store.transcript.getToolById('ext-todo-1')?.isOmaTodo).toBeUndefined();
    const decided = controller.store.approvals.decide('allow');
    expect(decided?.optionId).toBe('allow-ext');
    await waitFor(() => !controller.store.getState().isStreaming && permissionResponses.length === 1);

    // 4. `/todo rm` without subsequent prompt persists cleared state across `/resume`,
    //    and replayed `<system-reminder>` is stripped from user bubble
    await controller.submitInput('/todo rm');
    expect(controller.store.transcript.todoPhases).toEqual([]);
    let persistedTodo: Awaited<ReturnType<PreviewStore['load']>> = null;
    for (let i = 0; i < 50; i++) {
      persistedTodo = await previewStore.load(sessId);
      if (
        persistedTodo?.todoState?.toolCallCount === 1 &&
        persistedTodo.todoState.phases.length === 0
      ) {
        break;
      }
      await Bun.sleep(10);
    }
    expect(persistedTodo?.todoState).toEqual({ phases: [], toolCallCount: 1, source: 'user' });

    await controller.submitInput('/new');
    await waitFor(
      () =>
        controller.store.getState().sessionId === 'sess-todo-other' &&
        controller.store.getState().isReady
    );

    await controller.submitInput('/resume');
    await waitFor(
      () =>
        controller.store.getState().picker?.kind === 'resume' &&
        !controller.store.getState().picker?.loading
    );
    controller.store.setPickerSelected(sessId);
    host.input.emit('\r');
    await waitFor(
      () =>
        loadCount === 1 &&
        controller.store.getState().sessionId === sessId &&
        !controller.store.getState().isReplaying &&
        controller.store.transcript.turns.length === 1
    );
    expect(controller.store.transcript.todoPhases).toEqual([]);
    const replayedUserText = controller.store.transcript.turns[0]?.user?.text ?? '';
    expect(replayedUserText).toBe('Hello resumed');
    expect(replayedUserText).not.toContain('<system-reminder>');

    await controller.shutdown({ cleanExit: true });
    await runPromise;

    // 5. Disabled MCP does not inject todo prompt append into session/new
    const host2 = new FakeTernHost();
    const session2 = await createConnectedSession(host2);
    const acp2 = new MockAcpHarness();
    let disabledNewParams: Record<string, unknown> | undefined;
    acp2.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'agy', version: '1.5.14' } },
        });
        return;
      }
      if (msg.method === 'session/new') {
        disabledNewParams = msg.params;
        h.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-disabled', configOptions: DEFAULT_CONFIG_OPTIONS } });
        return;
      }
      if (msg.id !== undefined) h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
    });
    const controller2 = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session: session2,
      output: host2.safeOutput,
      acpSpawn: acp2.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions2') }),
      configPath: join(tmp, 'config2.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      enableTodoMcp: false,
      installSignals: false,
      throttleMs: 5,
    });
    const run2 = controller2.run();
    await controller2.readyPromise;
    expect(disabledNewParams?.mcpServers).toEqual([]);
    expect(disabledNewParams?._meta).toBeUndefined();
    await controller2.shutdown({ cleanExit: true });
    await run2;
  });

  test('post-background wakeup holds OSC 7501 state=done across pre-tool progress text, planner tool calls, and error retries until authoritative planner_final in transcript.jsonl', async () => {
    const tmp = makeTempDir();
    const brainDir = join(tmp, 'brain');
    const sessionId = 'sess-bg-osc-authority';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: brainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'agy', version: '1.5.14' },
          },
        });
        return;
      }
      if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
        return;
      }
      if (msg.method === 'session/prompt') {
        h.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-osc-1',
              name: 'run_command',
              title: 'Run tests',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { CommandLine: 'bun test' },
            },
          },
        });
        // Scenario 1: agy already promoted task to RUNNING in transcript.jsonl before end_turn arrives
        writeFileSync(
          transcriptFile,
          [
            JSON.stringify({
              type: 'USER_INPUT',
              step_index: 1,
              source: 'USER_EXPLICIT',
              content: '<USER_REQUEST>Fix all</USER_REQUEST>',
            }),
            JSON.stringify({
              type: 'GENERIC',
              step_index: 2,
              status: 'RUNNING',
              created_at: '2026-11-23T14:40:00+08:00',
              content: [
                `Tool is running as a background task with task id: ${sessionId}/task-1`,
                'Task Description: bun test',
              ].join('\n'),
            }),
          ].join('\n') + '\n',
          'utf8',
        );
        h.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      if (msg.id !== undefined) {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      toolWatchIntervalMs: 15,
      backgroundDoneGraceMs: 40,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const countOscDone = () => host.osc7501.filter(s => s.includes('state=done')).length;

    await controller.submitInput('Fix all');
    await waitFor(() => !controller.store.getState().isStreaming);
    // Must stay busy with 0 OSC done notifications right after end_turn
    expect(controller.store.hasActiveBackgroundTasks()).toBe(true);
    expect(countOscDone()).toBe(0);

    // Scenario 2: background task finishes via SYSTEM_MESSAGE; model emits mid-turn progress text,
    // enters silent pause longer than backgroundDoneGraceMs, invokes planner tool_call + hits empty retry
    appendFileSync(
      transcriptFile,
      `${JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        status: 'DONE',
        step_index: 3,
        content: `<SYSTEM_MESSAGE>\nTask id "${sessionId}/task-1" finished with result:\nok\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    );
    await waitFor(() => !controller.store.hasActiveBackgroundTasks());
    expect(countOscDone()).toBe(0);

    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Continuing edits now.' },
        },
      },
    });
    appendFileSync(
      transcriptFile,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 4,
        status: 'DONE',
        content: 'Continuing edits now.',
        tool_calls: [{ name: 'edit_file' }],
      }) + '\n',
      'utf8',
    );
    await Bun.sleep(100);
    expect(countOscDone()).toBe(0);

    // Empty output error + retry step still holds OSC done
    appendFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: 'GENERIC', status: 'DONE', step_index: 5, content: 'edited' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 6, status: 'DONE', thinking: 'thinking' }),
        JSON.stringify({ type: 'ERROR_MESSAGE', step_index: 7, status: 'DONE', content: 'empty output' }),
      ].join('\n') + '\n',
      'utf8',
    );
    await Bun.sleep(100);
    expect(countOscDone()).toBe(0);

    // Scenario 3: Authoritative final PLANNER_RESPONSE (no tool_calls + non-empty content) -> emits OSC done once
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'All done.' },
        },
      },
    });
    appendFileSync(
      transcriptFile,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 8,
        status: 'DONE',
        content: 'All done.',
        input_tokens: 100,
        output_tokens: 20,
      })}\n`,
      'utf8',
    );

    await waitFor(() => countOscDone() === 1);
    await Bun.sleep(90);
    expect(countOscDone()).toBe(1);

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('background schedule timers, cron max-iterations, manage_task kill/list, and same-poll unlabeled task completion decrement HUD jobs count to 0 and settle /jobs overlay', async () => {
    const tmp = makeTempDir();
    const brainDir = join(tmp, 'brain');
    const sessionId = '6af6570b-schedule-e2e';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: brainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });

    const host = new FakeTernHost();
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();
    let activePromptId: string | number | undefined;
    let promptSeq = 0;

    acp.setHandler((msg, h) => {
      if (msg.method === 'initialize') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: 'agy', version: '1.5.14' },
          },
        });
        return;
      }
      if (msg.method === 'session/new') {
        h.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS },
        });
        return;
      }
      if (msg.method === 'session/prompt') {
        activePromptId = msg.id;
        promptSeq += 1;
        return;
      }
      if (msg.id !== undefined) {
        h.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore: new PreviewStore({ sessionsDir: join(tmp, 'sessions') }),
      baseBrainDir: brainDir,
      configPath: join(tmp, 'config.toml'),
      gitExec: async () => ({ exitCode: 128, stdout: '' }),
      installSignals: false,
      throttleMs: 5,
      toolWatchIntervalMs: 15,
      backgroundDoneGraceMs: 40,
    });

    const runPromise = controller.run();
    await controller.readyPromise;

    const emitScheduleTool = (
      toolCallId: string,
      rawInput: Record<string, unknown>,
      outputText: string,
    ) => {
      acp.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId,
            name: 'schedule',
            title: 'schedule',
            kind: 'other',
            status: 'in_progress',
            rawInput,
          },
        },
      });
      acp.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: outputText } }],
          },
        },
      });
    };

    // Turn 1: launch one labeled one-shot timer (task-1) + one recurring cron (task-3)
    await controller.submitInput('Start monitors');
    await waitFor(() => promptSeq === 1 && activePromptId !== undefined);
    emitScheduleTool(
      'tc-sched-1',
      { DurationSeconds: 20, Prompt: 'Check server d73d9d79 status' },
      `Tool is running as a background task with task id: ${sessionId}/task-1\nTask Description: Timer: 20s, Prompt: Check server d73d9d79 status`,
    );
    emitScheduleTool(
      'tc-sched-3',
      { CronExpression: '*/2 * * * *', MaxIterations: 2, Prompt: 'Poll panel HTTP 200 and cancel when ready' },
      `Tool is running as a background task with task id: ${sessionId}/task-3\nTask Description: Cron: */2 * * * *, Prompt: Poll panel HTTP 200 and cancel when ready`,
    );
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>Start monitors</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 2,
          status: 'RUNNING',
          created_at: '2026-11-23T06:00:00Z',
          content: `Tool is running as a background task with task id: ${sessionId}/task-1\nTask Description: Timer: 20s, Prompt: Check server d73d9d79 status`,
        }),
        JSON.stringify({
          type: 'GENERIC',
          step_index: 3,
          status: 'RUNNING',
          created_at: '2026-11-23T06:00:01Z',
          content: `Tool is running as a background task with task id: ${sessionId}/task-3\nTask Description: Cron: */2 * * * *, Prompt: Poll panel HTTP 200 and cancel when ready`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const p1 = activePromptId!;
    activePromptId = undefined;
    acp.send({ jsonrpc: '2.0', id: p1, result: { stopReason: 'end_turn' } });

    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 2);
    await waitFor(() =>
      replayCurrentWireNodes().get('dock.hud.running.jobs.count')?.p['spans'] !== undefined,
    );
    expect(replayCurrentWireNodes().get('dock.hud.running.jobs.count')?.p['spans']).toEqual([
      { t: '2', s: 'num' },
    ]);

    // Timer task-1 fires -> completes; Cron task-3 ticks -> stays running (runningJobCount === 1)
    appendFileSync(
      transcriptFile,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          status: 'DONE',
          step_index: 4,
          created_at: '2026-11-23T06:00:20Z',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T06:00:20Z sender=${sessionId}/task-1 priority=MESSAGE_PRIORITY_HIGH content=Check server d73d9d79 status\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          status: 'DONE',
          step_index: 5,
          created_at: '2026-11-23T06:02:00Z',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T06:02:00Z sender=${sessionId}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Poll panel HTTP 200 and cancel when ready\n</SYSTEM_MESSAGE>`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 1);
    await waitFor(() => {
      const spans = replayCurrentWireNodes().get('dock.hud.running.jobs.count')?.p['spans'];
      return Array.isArray(spans) && (spans[0] as { t?: string } | undefined)?.t === '1';
    });

    // Turn 2: unlabeled one-shot timer (no taskId in ACP tool output) starts & fires in the same transcript poll
    await controller.submitInput('Unlabeled same-poll timer');
    await waitFor(() => promptSeq === 2 && activePromptId !== undefined);
    emitScheduleTool(
      'tc-sched-unlabeled',
      { DurationSeconds: 5, Prompt: 'Quick unlabeled check' },
      'Timer scheduled in background.',
    );
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 2);

    const p2 = activePromptId!;
    activePromptId = undefined;
    acp.send({ jsonrpc: '2.0', id: p2, result: { stopReason: 'end_turn' } });
    await waitFor(() => !controller.store.getState().isStreaming);

    appendFileSync(
      transcriptFile,
      [
        JSON.stringify({
          type: 'GENERIC',
          step_index: 6,
          status: 'RUNNING',
          created_at: new Date().toISOString(),
          content: `Tool is running as a background task with task id: ${sessionId}/task-2\nTask Description: Timer: 5s, Prompt: Quick unlabeled check`,
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          status: 'DONE',
          step_index: 7,
          created_at: new Date().toISOString(),
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T06:02:10Z sender=${sessionId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Quick unlabeled check\n</SYSTEM_MESSAGE>`,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    await waitFor(() => {
      const snap = controller.store.transcript.getBackgroundJobsSnapshot();
      return snap.runningJobCount === 1 && snap.recent.some((j) => j.toolCallId === 'tc-sched-unlabeled' && j.status === 'completed');
    });

    // Turn 3: launch two more timers (task-4 & task-5), then kill task-5 via manage_task, complete cron task-3, and sweep via manage_task list
    await controller.submitInput('Two more timers and cleanup');
    await waitFor(() => promptSeq === 3 && activePromptId !== undefined);
    emitScheduleTool(
      'tc-sched-4',
      { DurationSeconds: 45, Prompt: 'Wait 45s for server' },
      `Tool is running as a background task with task id: ${sessionId}/task-4\nTask Description: Timer: 45s, Prompt: Wait 45s for server`,
    );
    emitScheduleTool(
      'tc-sched-5',
      { DurationSeconds: 45, Prompt: 'dummy timer' },
      `Tool is running as a background task with task id: ${sessionId}/task-5\nTask Description: Timer: 45s, Prompt: dummy timer`,
    );
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 3);

    // Kill task-5 via manage_task(Action="kill") -> runningJobCount decrements to 2
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-kill-5',
          name: 'manage_task',
          title: 'manage_task',
          kind: 'other',
          status: 'in_progress',
          rawInput: { Action: 'kill', TaskId: `${sessionId}/task-5` },
        },
      },
    });
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-kill-5',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: `Task "${sessionId}/task-5" cancelled.` } }],
        },
      },
    });
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 2);
    expect(
      controller.store.transcript.getBackgroundJobsSnapshot().recent.find((j) => j.toolCallId === 'tc-sched-5')?.status,
    ).toBe('cancelled');

    // Cron task-3 reaches max iterations -> runningJobCount decrements to 1
    appendFileSync(
      transcriptFile,
      `${JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        status: 'DONE',
        step_index: 8,
        created_at: new Date().toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-23T06:04:00Z sender=${sessionId}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Cron schedule completed after reaching its maximum of 2 iterations.\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    );
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 1);

    // manage_task(Action="list") reports "No background tasks are currently running." -> remaining task-4 settles and count hits 0
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-list-empty',
          name: 'manage_task',
          title: 'manage_task',
          kind: 'other',
          status: 'in_progress',
          rawInput: { Action: 'list' },
        },
      },
    });
    acp.send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-list-empty',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'No background tasks are currently running.' } }],
        },
      },
    });
    appendFileSync(
      transcriptFile,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 9,
        status: 'DONE',
        content: 'All scheduled monitors have finished.',
      })}\n`,
      'utf8',
    );
    const p3 = activePromptId!;
    activePromptId = undefined;
    acp.send({ jsonrpc: '2.0', id: p3, result: { stopReason: 'end_turn' } });

    await waitFor(() => !controller.store.getState().isStreaming);
    await waitFor(() => controller.store.transcript.getBackgroundJobsSnapshot().runningJobCount === 0);
    await waitFor(() => replayCurrentWireNodes().get('dock.hud.running.jobs') === undefined);

    const finalSnap = controller.store.transcript.getBackgroundJobsSnapshot();
    expect(finalSnap.running).toEqual([]);
    expect(finalSnap.runningJobCount).toBe(0);
    expect(finalSnap.recent.length).toBe(7);
    const settledSchedules = finalSnap.recent.filter((j) => j.type === 'schedule');
    expect(settledSchedules.length).toBe(5);
    expect(finalSnap.recent.every((j) => j.status !== 'running')).toBe(true);

    // Open `/jobs` overlay and verify settled counts and list
    await controller.submitInput('/jobs');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'jobs');
    const nodes = replayCurrentWireNodes();
    expect(nodes.get('layer.info')?.p['role']).toBe('omp.overlay.jobs');
    expect(nodes.get('layer.info.body.bar.tabs')?.k).toBe('tabs');
    expect(nodes.get('layer.info.foot.summary')?.p['text']).toBe('7 recent');

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('agy 1.5.15 parity: reattached session/load prompts, passthrough command attachments + trailing todo reminder, -32002 anchor cleanup, merged-turn TPS & auto-compact display', async () => {
    expect(isSemverAtLeast('1.5.15', 1, 5, 15)).toBe(true);
    expect(isSemverAtLeast('v1.6.0-rc1', 1, 5, 15)).toBe(true);
    expect(isSemverAtLeast('1.5.14', 1, 5, 15)).toBe(false);
    expect(isSemverAtLeast(undefined, 1, 5, 15)).toBe(false);

    const tmp = makeTempDir();
    const sessionsDir = join(tmp, 'sessions');
    const previewStore = new PreviewStore({ sessionsDir });
    const imgFile = join(tmp, 'shot.png');
    writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Seed stale anchor for sess-missing (-32002 cleanup) and active running session sess-attach
    await previewStore.save({
      sessionId: 'sess-missing',
      cwd: tmp,
      title: 'Deleted session',
      preview: [{ role: 'user', text: 'gone' }],
    });
    await previewStore.save({
      sessionId: 'sess-attach',
      cwd: tmp,
      title: 'Running session',
      preview: [{ role: 'user', text: 'run check' }],
    });

    const host = new FakeTernHost({
      features: ['edit', 'undo', 'send', 'styles', 'blobs', 'aside'],
    });
    const session = await createConnectedSession(host);
    const acp = new MockAcpHarness();

    let clock = 500_000;
    const sentPrompts: Array<{ sessionId: string; prompt: Array<{ type: string; text?: string; uri?: string }> }> = [];
    const serverReplies: Array<{ id: number | string; result?: unknown }> = [];
    let currentSessionId = 'sess-init';
    let loadCount = 0;

    acp.setHandler((msg, server) => {
      if (msg.id !== undefined && msg.method === undefined) {
        serverReplies.push({ id: msg.id, result: (msg as { result?: unknown }).result });
        return;
      }
      if (msg.method === 'initialize') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'agy', version: '1.5.15' },
          },
        });
      } else if (msg.method === 'session/new') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-init',
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thinking',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                  { value: 'xhigh', name: 'Extra' },
                ],
              },
            ],
          },
        });
        server.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-init',
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'swarm', description: 'Run swarm' }],
            },
          },
        });
      } else if (msg.method === 'session/list') {
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              { sessionId: 'sess-missing', cwd: tmp, title: 'Deleted session', updatedAt: '2026-11-23T01:00:00Z' },
              { sessionId: 'sess-attach', cwd: tmp, title: 'Running session', updatedAt: '2026-11-23T02:00:00Z' },
            ],
            nextCursor: null,
          },
        });
      } else if (msg.method === 'session/load') {
        const p = msg.params as { sessionId: string };
        loadCount += 1;
        if (p.sessionId === 'sess-missing') {
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32002, message: 'Session not found' },
          });
          return;
        }
        currentSessionId = p.sessionId;
        if (p.sessionId === 'sess-attach') {
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '/plan build feature\n\n<system-reminder>\nThe user manually modified the todo list (manual).\nCurrent todo list:\n\n# Todos\n- [/] First task\n</system-reminder>' },
              },
            },
          });
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-attach-perm',
                name: 'run_command',
                kind: 'execute',
                status: 'pending',
                title: 'Run echo ok',
              },
            },
          });
          // Reattached active permission & foreign-session stale permission during session/load replay
          server.send({
            jsonrpc: '2.0',
            id: 7001,
            method: 'session/request_permission',
            params: {
              sessionId: p.sessionId,
              toolCall: { toolCallId: 'tc-attach-perm', name: 'run_command', kind: 'execute', title: 'Run echo ok' },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            },
          });
          server.send({
            jsonrpc: '2.0',
            id: 7002,
            method: 'session/request_permission',
            params: {
              sessionId: 'sess-other-stale',
              toolCall: { toolCallId: 'tc-stale', title: 'Stale' },
              options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
            },
          });
        }
        server.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: p.sessionId },
        });
      } else if (msg.method === 'session/prompt') {
        const p = msg.params as { sessionId: string; prompt: Array<{ type: string; text?: string; uri?: string }> };
        sentPrompts.push(p);
        // Merged turn: 1s output -> tool -> 20s wait -> 1s output -> end_turn with usage.outputTokens
        void (async () => {
          await Bun.sleep(15);
          clock += 1000;
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting subagent...' } },
            },
          });
          await Bun.sleep(15);
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-sub-1',
                name: 'invoke_subagent',
                kind: 'other',
                status: 'in_progress',
                title: 'invoke_subagent',
              },
            },
          });
          await Bun.sleep(15);
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-sub-1',
                status: 'completed',
                rawOutput: { output: 'Launched subagent' },
              },
            },
          });
          // Wait 20s for background subagent wakeup before model resumes streaming
          await Bun.sleep(15);
          clock += 20_000;
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' All done.' } },
            },
          });
          await Bun.sleep(15);
          clock += 1000;
          server.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: p.sessionId,
              update: { sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 },
            },
          });
          server.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn', usage: { outputTokens: 200 } },
          });
        })();
      } else if (msg.id !== undefined) {
        server.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const controller = new AppController({
      cli: parseCliArgs([]),
      config: DEFAULT_CONFIG,
      cwd: tmp,
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '1200K' },
      session,
      output: host.safeOutput,
      acpSpawn: acp.createSpawnFn(),
      previewStore,
      configPath: join(tmp, 'config.toml'),
      agySettingsPath: join(tmp, 'agy-settings.json'),
      now: () => clock,
      installSignals: false,
    });

    const runPromise = controller.run();
    await controller.readyPromise;
    await waitFor(() => controller.store.getState().isReady);

    // 1. Passthrough `/swarm` with attachment + pending todo sync reminder:
    //    - preserves attachment in outbound prompt blocks
    //    - appends todo reminder AFTER the leading `/swarm` text block
    //    - excludes 20s tool wait from merged-turn TPS (~200 / 2s = 100 tok/s, NOT ~9 tok/s)
    controller.store.transcript.setTodoPhases(
      [{ name: 'Todos', tasks: [{ content: 'Verify 1.5.15', status: 'in_progress' }] }],
      { source: 'user' },
    );
    await controller.submitInput('/todo done Verify 1.5.15');
    controller.store.addAttachment({
      id: 'att-img',
      kind: 'image',
      name: 'shot.png',
      mime: 'image/png',
      base64Data: Buffer.from('png').toString('base64'),
    });
    await controller.submitInput('/swarm inspect screenshot');
    await waitFor(() => sentPrompts.length === 1 && !controller.store.getState().isStreaming);

    expect(controller.store.getState().hasSwarm).toBe(true);
    const p0Blocks = sentPrompts[0]!.prompt;
    expect(p0Blocks[0]!.type).toBe('image');
    expect(p0Blocks[1]).toEqual({ type: 'text', text: '/swarm inspect screenshot' });
    expect(p0Blocks[2]!.type).toBe('text');
    expect(p0Blocks[2]!.text).toContain('<system-reminder>');

    const tps = controller.store.getState().sessionMetrics?.currentTps ?? 0;
    expect(tps).toBeGreaterThan(50);

    // 2. Startup toast, `/context`, and `/model` warn that AGY_CLI_AUTO_COMPACT_OVERRIDE is ignored by agy acp
    expect(
      controller.store
        .getState()
        .toasts.some(
          t =>
            t.tone === 'warning' &&
            t.text.includes('AGY_CLI_AUTO_COMPACT_OVERRIDE=1200K') &&
            t.text.includes('agy acp'),
        ),
    ).toBe(true);

    const replayCurrentWireNodes = (): Map<string, { k: string; p: Record<string, unknown> }> => {
      const nodes = new Map<string, { k: string; p: Record<string, unknown> }>();
      const addSubtree = (n: WireNode): void => {
        nodes.set(n.id, { k: n.k, p: { ...(n.p ?? {}) } });
        if (n.c) {
          for (const child of n.c) addSubtree(child);
        }
      };
      const deleteSubtree = (id: string): void => {
        nodes.delete(id);
        const prefix = `${id}.`;
        for (const key of [...nodes.keys()]) {
          if (key.startsWith(prefix)) nodes.delete(key);
        }
      };
      for (const op of host.allOps) {
        if (op[0] === 'add') {
          addSubtree(op[4]);
        } else if (op[0] === 'del') {
          deleteSubtree(op[1]);
        } else if (op[0] === 'text') {
          const entry = nodes.get(op[1]);
          if (entry) {
            const prev = typeof entry.p['text'] === 'string' ? entry.p['text'] : '';
            entry.p['text'] = op[2] === 'append' ? prev + op[3] : op[3];
          }
        } else if (op[0] === 'set') {
          const entry = nodes.get(op[1]);
          if (entry) {
            for (const [k, v] of Object.entries(op[2])) {
              if (v === null) delete entry.p[k];
              else entry.p[k] = v;
            }
          }
        }
      }
      return nodes;
    };

    await controller.submitInput('/context');
    await waitFor(() => controller.store.getState().infoOverlay?.kind === 'context');
    const ctxNodes = replayCurrentWireNodes();
    expect(ctxNodes.get('layer.info.context-body.meter')?.p['total']).toBe('1M');
    expect(ctxNodes.get('layer.info.context-body.meter')?.p['label']).toBe('200k (20%)');
    expect(ctxNodes.get('layer.info.context-body.compaction')?.p['items']).toEqual([
      {
        k: [{ t: 'Auto-compact', s: 'muted' }],
        v: [
          {
            t: 'Default (managed by agy acp; AGY_CLI_AUTO_COMPACT_OVERRIDE=1200K ignored)',
            s: 'warning mono',
          },
        ],
      },
    ]);
    const warningCard = ctxNodes.get('layer.info.context-body.compaction-warning');
    expect(warningCard?.p['tone']).toBe('warning');
    const warningCardText = JSON.stringify(
      ctxNodes.get('layer.info.context-body.compaction-warning.inner.lbl')?.p ?? {},
    );
    expect(warningCardText).toContain('AGY_CLI_AUTO_COMPACT_OVERRIDE=1200K');
    expect(warningCardText).toContain('1M (100%), clamped');
    expect(warningCardText).toContain('agy acp');
    expect(warningCardText).toContain('/compact');
    controller.store.closeInfoOverlay();

    await controller.submitInput('/model');
    await waitFor(() => controller.store.getState().picker?.kind === 'model');
    const modelNodes = replayCurrentWireNodes();
    expect(modelNodes.get('layer.modal')?.p['subtitle']).toBe(
      'Auto-compact: Default (AGY_CLI_AUTO_COMPACT_OVERRIDE=1200K ignored by agy acp)',
    );
    controller.store.closePicker();

    // 3. Switching to deleted session (-32002) cleans stale local anchor, restores previous session, and warns cleanly
    await controller.submitInput('/resume');
    await waitFor(
      () =>
        controller.store.getState().picker?.kind === 'resume' &&
        controller.store.getState().picker?.loading === false,
    );
    controller.store.setPickerSelected('sess-missing');
    host.input.emit('\r');
    await waitFor(
      () =>
        loadCount >= 2 &&
        !existsSync(previewStore.getFilePath('sess-missing')) &&
        controller.store.getState().sessionId === 'sess-init' &&
        controller.store.getState().isReady &&
        Boolean(controller.store.getState().activeToast?.text.includes('not found')) &&
        Boolean(controller.store.getState().activeToast?.text.includes('restored previous session')),
    );
    expect(controller.store.getState().activeToast?.text).toContain('not found');

    // 4. Reattaching to running session preserves buffered permission prompt, sets OSC blocked,
    //    rejects foreign-session request, and strips trailing `<system-reminder>` on replay
    await controller.submitInput('/resume');
    await waitFor(
      () =>
        controller.store.getState().picker?.kind === 'resume' &&
        controller.store.getState().picker?.loading === false,
    );
    controller.store.setPickerSelected('sess-attach');
    host.input.emit('\r');
    await waitFor(() => controller.store.getState().sessionId === 'sess-attach' && controller.store.approvals.hasPending());

    expect(serverReplies.find(r => r.id === 7002)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(serverReplies.some(r => r.id === 7001)).toBe(false);
    expect(host.osc7501[host.osc7501.length - 1]).toBe(
      'state=blocked:kind=permission:title=Running session:model=Gemini-4-Neon:tokens=200000',
    );
    expect(controller.store.transcript.getVisibleTurns()[0]?.user?.text).toBe('/plan build feature');
    expect(controller.store.transcript.todoPhases[0]?.tasks[0]?.content).toBe('First task');

    // Approve reattached permission -> replies selected
    controller.handleApprovalDecision('allow');
    await waitFor(() => serverReplies.some(r => r.id === 7001));
    expect(serverReplies.find(r => r.id === 7001)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });

    await controller.shutdown({ cleanExit: true });
    await runPromise;
  });

  test('agy 1.5.16 parity: concurrent elicitation queue & meta banner, phase-aware omp.working timers, update_steps plan card, and Swarm system posts', async () => {
    const tmp = makeTempDir();
    const sessionId = 'sess-1516';
    const swarmDir = join(tmp, 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(join(swarmDir, 'swarm.json'), JSON.stringify({ version: 1, backend: 'local', swarm_id: sessionId, created_at: '2026-11-24T00:00:00Z' }), 'utf8');
    writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({ title: '1.5.16 Swarm', members: { coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions' } } }), 'utf8');
    writeFileSync(join(swarmDir, 'board.jsonl'), `${JSON.stringify({ seq: 1, agent: 'system', text: 'Board wakeup scheduled', time: '2026-11-24 12:00:00' })}\n`, 'utf8');

    let fakeNow = 100_000;
    const elicitationReplies: Array<{ id?: string | number; result?: unknown }> = [];
    let promptResolver: ((res: { stopReason: string }) => void) | null = null;

    const ctx = await createTestController({
      tmp,
      newSessionId: sessionId,
      controllerOptions: { swarmDir, now: () => fakeNow },
      onPrompt: (_rec, msg, acp) => {
        new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
        return true;
      },
      onRpc: msg => {
        if (msg.result !== undefined) {
          elicitationReplies.push({ id: msg.id, result: msg.result });
          return true;
        }
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('Check phase timers');
    await waitFor(() => promptResolver !== null);

    fakeNow = 102_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning…' } });
    await waitFor(() => JSON.stringify(ctx.replayWire().get('dock.activity.status.working.label')?.p['spans'] ?? '').includes('Thinking…'));
    fakeNow = 107_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' more' } });
    await waitFor(() => ctx.replayWire().get('dock.activity.status.working.elapsed')?.p['age'] === 5000);

    fakeNow = 108_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-phase-bash', kind: 'execute', name: 'run_command', status: 'in_progress', title: 'echo hi' });
    await waitFor(() => JSON.stringify(ctx.replayWire().get('dock.activity.status.working.label')?.p['spans'] ?? '').includes('Running command…'));
    fakeNow = 111_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-phase-bash', status: 'in_progress', rawOutput: { output: 'hi\n' } });
    await waitFor(() => ctx.replayWire().get('dock.activity.status.working.elapsed')?.p['age'] === 3000);

    ctx.acp.sendUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-steps-ui',
      name: 'update_steps',
      status: 'completed',
      rawInput: { steps: [{ title: 'Step A', status: 'done' }, { title: 'Step B', status: 'skipped' }, { title: 'Step C', status: 'failed' }] },
    });
    await waitFor(() => ctx.replayWire().get('main.t0-tc-steps-ui')?.p['target'] === '1/3 (1 skipped, 1 failed)');
    const stepsToolUi = ctx.replayWire().get('main.t0-tc-steps-ui');
    expect(stepsToolUi?.p['role']).toBe('omp.tool.todo');
    expect(stepsToolUi?.p['title']).toBe('Todo');
    expect(stepsToolUi?.p['status']).toBe('error');
    expect(stepsToolUi?.p['collapsed']).toBe(true);
    expect(stepsToolUi?.p['collapsible']).toBe(true);
    expect(stepsToolUi?.p['frame']).toBe('inline');
    expect(ctx.replayWire().has('main.plan')).toBe(false);
    expect(ctx.replayWire().get('dock.activity.todo')?.p['role']).toBe('omp.hud.todo');

    fakeNow = 112_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-phase-bash', status: 'completed', rawOutput: { output: 'hi', exit_code: 0 } });
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } });
    await waitFor(() => JSON.stringify(ctx.replayWire().get('dock.activity.status.working.label')?.p['spans'] ?? '').includes('Responding…'));
    fakeNow = 114_000;
    ctx.acp.sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' done' } });
    await waitFor(() => ctx.replayWire().get('dock.activity.status.working.elapsed')?.p['age'] === 2000);

    ctx.acp.send({
      jsonrpc: '2.0',
      id: 9001,
      method: 'elicitation/create',
      params: { sessionId, mode: 'form', message: 'Subagent researcher asks:', requestedSchema: { type: 'object', properties: { choice1: { type: 'string', title: 'Pick mode', enum: ['fast', 'deep'] } } } },
    });
    await waitFor(() => ctx.controller.store.getState().activeQuestion?.requestId === 9001);

    ctx.acp.send({
      jsonrpc: '2.0',
      id: 9002,
      method: 'elicitation/create',
      params: { sessionId, mode: 'form', message: 'Subagent verifier asks:', requestedSchema: { type: 'object', properties: { note2: { type: 'string', title: 'Provide note' } } } },
    });
    await waitFor(() => ctx.controller.store.getState().queuedQuestionCount === 1);
    expect(elicitationReplies).toHaveLength(0);
    const metaNodes = ctx.replayWire();
    expect(metaNodes.get('main.questions-meta.msg')?.p['spans']).toEqual([{ t: 'Subagent researcher asks:', s: 'muted' }]);
    expect(metaNodes.get('main.questions-meta.queued')?.p['text']).toBe('+1 queued');

    ctx.testHost!.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.questions', act: 'submit', value: { choice1: 'fast' } });
    await waitFor(() => elicitationReplies.length === 1);
    expect(elicitationReplies[0]?.id).toBe(9001);
    expect(elicitationReplies[0]?.result).toEqual({ action: 'accept', content: { choice1: 'fast' } });
    await waitFor(() => ctx.controller.store.getState().activeQuestion?.requestId === 9002);
    expect(ctx.controller.currentSurfaceFocus).toBe('main.questions.note2.other');

    ctx.testHost!.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'main.questions', act: 'submit', value: { note2: 'looks good' } });
    await waitFor(() => elicitationReplies.length === 2);
    expect(elicitationReplies[1]?.id).toBe(9002);
    expect(elicitationReplies[1]?.result).toEqual({ action: 'accept', content: { note2: 'looks good' } });

    promptResolver!({ stopReason: 'end_turn' });
    await waitFor(() => !ctx.controller.store.getState().isStreaming);

    await ctx.controller.submitInput('/swarm board');
    await waitFor(() => ctx.controller.store.getState().swarmBoardOpen);
    const swarmNodes = ctx.replayWire();
    expect(swarmNodes.get('layer.swarm.body.split.posts-pane.posts.seq-1')?.p['icon']).toBe('bell');
    expect(swarmNodes.get('layer.swarm.body.split.posts-pane.posts.seq-1')?.p['tone']).toBe('info');
    expect(swarmNodes.get('layer.swarm.body.split.detail-pane.detail-1.head.who.icon')?.p['name']).toBe('bell');
    expect(swarmNodes.get('layer.swarm.body.split.detail-pane.detail-1.meta-row.system')?.p['text']).toBe('system');

    await ctx.shutdown();
  });

  test('ui.todo_provider setting switches between native update_steps and embedded MCP oma_todo across /settings and /new', async () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, 'config.toml');
    let promptResolver: ((res: { stopReason: string }) => void) | null = null;

    const ctx = await createTestController({
      tmp,
      todoProvider: 'native',
      newSessionId: n => `sess-todo-mode-${n}`,
      controllerOptions: { configPath },
      onPrompt: (_rec, msg, acp) => {
        new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
        return true;
      },
    });
    await ctx.boot();

    expect(ctx.acp.newParams).toHaveLength(1);
    expect(ctx.acp.newParams[0]?.['mcpServers']).toEqual([]);
    expect(ctx.acp.newParams[0]?.['_meta']).toBeUndefined();

    await ctx.controller.submitInput('Track with native update_steps');
    await waitFor(() => promptResolver !== null);
    ctx.acp.sendUpdate(ctx.controller.store.getState().sessionId!, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-native-steps',
      name: 'update_steps',
      status: 'completed',
      rawInput: { steps: [{ title: 'Step 1', status: 'done' }, { title: 'Step 2', status: 'in_progress' }] },
    });
    promptResolver!({ stopReason: 'end_turn' });
    promptResolver = null;
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    await waitFor(() => ctx.replayWire().has('dock.activity.todo') && ctx.replayWire().get('main.t0-tc-native-steps')?.p['target'] === '1/2');
    expect(ctx.replayWire().has('main.plan')).toBe(false);
    const nativeStepsNode = ctx.replayWire().get('main.t0-tc-native-steps');
    expect(nativeStepsNode?.p['role']).toBe('omp.tool.todo');
    expect(nativeStepsNode?.p['status']).toBe('done');
    expect(nativeStepsNode?.p['collapsed']).toBe(true);
    expect(nativeStepsNode?.p['frame']).toBe('inline');

    ctx.testHost!.input.emitTspEvent({ ev: 'toggle', sf: 'oma', id: 'main.t0-tc-native-steps', collapsed: false });
    await waitFor(() => ctx.replayWire().get('main.t0-tc-native-steps')?.p['collapsed'] === false);
    expect(ctx.replayWire().get('main.t0-tc-native-steps')?.p['frame']).toBe('card');
    expect(ctx.replayWire().get('main.t0-tc-native-steps.checklist')?.p['mode']).toBe('full');

    await ctx.controller.submitInput('/todo');
    const latestNotice = ctx.controller.store.transcript.turns.flatMap(t => t.notices).at(-1);
    expect(latestNotice?.text).toContain('# Plan');
    expect(latestNotice?.text).toContain('- [x] Step 1');
    expect(latestNotice?.text).toContain('- [/] Step 2');

    await ctx.controller.submitInput('/todo done Step 2');
    expect(ctx.controller.store.getState().toasts.some(t => t.tone === 'warning' && t.text.includes('Native (update_steps)'))).toBe(true);

    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');
    ctx.testHost!.input.emitTspEvent({ ev: 'change', sf: 'oma', id: 'layer.settings', item: 'ui.todo_provider', value: 'mcp' });
    await waitFor(() => existsSync(configPath) && readFileSync(configPath, 'utf8').includes('todo_provider = "mcp"'));
    expect(ctx.controller.store.getState().toasts.some(t => t.tone === 'info' && t.text.includes('/new'))).toBe(true);

    ctx.testHost!.input.emit('\x1b');
    await waitFor(() => ctx.controller.store.getState().settings === null);
    await ctx.controller.submitInput('/new');
    await waitFor(() => ctx.acp.newParams.length === 2);
    const mcpServers = ctx.acp.newParams[1]?.['mcpServers'] as Array<{ name?: string }> | undefined;
    expect(mcpServers?.some(s => s.name === 'oma_todo')).toBe(true);
    const meta1 = ctx.acp.newParams[1]?.['_meta'] as { antigravity?: { systemPrompt?: { append?: string } } } | undefined;
    expect(meta1?.antigravity?.systemPrompt?.append).toContain('mcp_oma_todo_todo');

    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');
    ctx.testHost!.input.emitTspEvent({ ev: 'change', sf: 'oma', id: 'layer.settings', item: 'ui.todo_provider', value: 'native' });
    await waitFor(() => readFileSync(configPath, 'utf8').includes('todo_provider = "native"'));
    ctx.testHost!.input.emit('\x1b');
    await waitFor(() => ctx.controller.store.getState().settings === null);

    await ctx.controller.submitInput('/new');
    await waitFor(() => ctx.acp.newParams.length === 3);
    expect(ctx.acp.newParams[2]?.['mcpServers']).toEqual([]);
    expect(ctx.acp.newParams[2]?.['_meta']).toBeUndefined();

    await ctx.shutdown();
  });

  test('resuming an unfinished mcp_oma_todo session in native mode skips stale anchor reminder and lets update_steps take over HUD and /todo', async () => {
    const tmp = makeTempDir();
    const oldSessionId = 'sess-legacy-mcp-unfinished';
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await previewStore.save({
      sessionId: oldSessionId,
      cwd: tmp,
      title: 'Legacy MCP Session',
      turnCount: 1,
      updatedAt: '2026-11-24T06:00:00.000Z',
      preview: [{ role: 'user', text: 'Run legacy MCP tasks' }],
      todoState: { phases: [{ name: 'Anchor Phase', tasks: [{ content: 'Stale anchor task', status: 'in_progress' }] }], toolCallCount: 2, source: 'user' },
    });

    let promptResolver: ((res: { stopReason: string }) => void) | null = null;
    const ctx = await createTestController({
      tmp,
      previewStore,
      cliArgs: ['--resume', oldSessionId],
      todoProvider: 'native',
      replayUpdates: () => [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Old MCP work' } },
        { sessionUpdate: 'tool_call', toolCallId: 'tc-legacy-oma', name: 'mcp_oma_todo_todo', status: 'completed', rawInput: { op: 'init', items: ['Old MCP task A', 'Old MCP task B'] } },
      ],
      onPrompt: (_rec, msg, acp) => {
        new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
        return true;
      },
    });
    await ctx.boot();

    expect(ctx.acp.loadParams[0]?.['mcpServers']).toEqual([]);
    expect(ctx.acp.loadParams[0]?.['_meta']).toBeUndefined();
    expect(ctx.controller.store.transcript.todoPhases[0]?.tasks[0]?.content).toBe('Old MCP task A');

    await ctx.controller.submitInput('Continue with native update_steps');
    await waitFor(() => promptResolver !== null);
    expect(ctx.acp.sentPrompts).toHaveLength(1);
    expect(ctx.acp.sentPrompts[0]?.text.includes('<system-reminder>')).toBe(false);

    ctx.acp.sendUpdate(oldSessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-failed-legacy-oma', title: 'Run mcp_oma_todo_todo', status: 'failed', rawInput: { op: 'init', items: ['Failed fallback attempt'] } });
    ctx.acp.sendUpdate(oldSessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-resumed-native-steps',
      title: 'Run update_steps',
      status: 'completed',
      rawInput: { steps: [{ title: 'Native Step 1', status: 'done' }, { title: 'Native Step 2', status: 'in_progress' }] },
    });
    promptResolver!({ stopReason: 'end_turn' });
    promptResolver = null;
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    await waitFor(() => ctx.replayWire().get('main.t1-tc-resumed-native-steps')?.p['target'] === '1/2');
    expect(ctx.replayWire().has('main.plan')).toBe(false);

    const hudPhases = ctx.replayWire().get('dock.activity.todo')?.p['phases'] as Array<{ title: string; items: Array<{ text: string; status: string }> }>;
    expect(hudPhases).toHaveLength(1);
    expect(hudPhases[0]?.title).toBe('Plan');
    expect(hudPhases[0]?.items.map(i => `${i.text}:${i.status}`)).toEqual(['Native Step 1:done', 'Native Step 2:active']);

    await ctx.controller.submitInput('/todo');
    const latestNotice = ctx.controller.store.transcript.turns.flatMap(t => t.notices).at(-1);
    expect(latestNotice?.text).toContain('- [x] Native Step 1');
    expect(latestNotice?.text).toContain('- [/] Native Step 2');
    expect(latestNotice?.text).not.toContain('Old MCP task A');
    expect(latestNotice?.text).not.toContain('Stale anchor task');

    await ctx.shutdown();
    const anchorAfterNativeTurn = await previewStore.load(oldSessionId);
    expect(anchorAfterNativeTurn?.turnCount).toBeGreaterThanOrEqual(2);
    expect(anchorAfterNativeTurn?.todoState).toEqual({
      phases: [{ name: 'Anchor Phase', tasks: [{ content: 'Stale anchor task', status: 'in_progress' }] }],
      toolCallCount: 2,
      source: 'user',
    });
  });

  test('ui.todo_provider supports off mode and gates /settings options by agy version (1.5.15 Off/MCP vs 1.5.16 Off/MCP/Native)', async () => {
    type PrefsSectionWire = { id: string; rows: Array<{ id: string; warning?: string; control?: { k: string; value?: unknown; options?: Array<{ value: string; label: string }> } }> };
    const findTodoProviderRow = (nodes: Map<string, { p: Record<string, unknown> }>) =>
      ((nodes.get('layer.settings')?.p['sections'] as PrefsSectionWire[] | undefined) ?? []).flatMap(s => s.rows).find(r => r.id === 'ui.todo_provider');

    {
      const tmp = makeTempDir();
      const configPath = join(tmp, 'config.toml');
      let promptResolver: ((res: { stopReason: string }) => void) | null = null;
      const ctx = await createTestController({
        tmp,
        agentVersion: '1.5.16',
        todoProvider: 'native',
        controllerOptions: { configPath },
        onPrompt: (_rec, msg, acp) => {
          new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
          return true;
        },
      });
      await ctx.boot();

      await ctx.controller.submitInput('Show native plan');
      await waitFor(() => promptResolver !== null);
      ctx.acp.sendUpdate(ctx.controller.store.getState().sessionId!, { sessionUpdate: 'tool_call', toolCallId: 'tc-on-off', name: 'update_steps', status: 'completed', rawInput: { steps: [{ title: 'Active task', status: 'in_progress' }] } });
      promptResolver!({ stopReason: 'end_turn' });
      promptResolver = null;
      await waitFor(() => ctx.replayWire().has('dock.activity.todo'));
      expect(ctx.replayWire().has('main.plan')).toBe(false);

      await ctx.controller.submitInput('/settings interface');
      await waitFor(() => Boolean(findTodoProviderRow(ctx.replayWire())));
      const rowNew = findTodoProviderRow(ctx.replayWire());
      expect(rowNew?.control?.options?.map(o => o.value)).toEqual(['off', 'mcp', 'native']);
      expect(rowNew?.control?.value).toBe('native');
      expect(rowNew?.warning).toBeUndefined();

      ctx.testHost!.input.emitTspEvent({ ev: 'change', sf: 'oma', id: 'layer.settings', item: 'ui.todo_provider', value: 'off' });
      await waitFor(() => existsSync(configPath) && readFileSync(configPath, 'utf8').includes('todo_provider = "off"'));
      await waitFor(() => !ctx.replayWire().has('dock.activity.todo') && !ctx.replayWire().has('main.plan'));
      ctx.testHost!.input.emit('\x1b');
      await waitFor(() => ctx.controller.store.getState().settings === null);

      await ctx.controller.submitInput('/todo');
      expect(ctx.controller.store.getState().toasts.some(t => t.tone === 'warning' && t.text.includes('Todo tracking is Off'))).toBe(true);
      await ctx.controller.submitInput('/todo help');
      expect(ctx.controller.store.transcript.turns.flatMap(t => t.notices).at(-1)?.text).toContain('Usage: /todo');

      await ctx.controller.submitInput('/new');
      await waitFor(() => ctx.acp.newParams.length === 2);
      expect(ctx.acp.newParams[1]?.['mcpServers']).toEqual([]);
      await ctx.shutdown();
    }

    {
      const tmp = makeTempDir();
      const configPath = join(tmp, 'config.toml');
      let promptResolver: ((res: { stopReason: string }) => void) | null = null;
      const ctx = await createTestController({
        tmp,
        agentVersion: '1.5.15',
        todoProvider: 'native',
        controllerOptions: { configPath },
        onPrompt: (_rec, msg, acp) => {
          new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
          return true;
        },
      });
      await ctx.boot();
      expect(ctx.acp.newParams[0]?.['mcpServers']).toEqual([]);

      await ctx.controller.submitInput('Check suppressed plan on 1.5.15');
      await waitFor(() => promptResolver !== null);
      ctx.acp.sendUpdate(ctx.controller.store.getState().sessionId!, { sessionUpdate: 'plan', entries: [{ content: 'Should stay hidden when fallback off', status: 'in_progress' }] });
      promptResolver!({ stopReason: 'end_turn' });
      promptResolver = null;
      await waitFor(() => !ctx.controller.store.getState().isStreaming);
      expect(ctx.replayWire().has('dock.activity.todo')).toBe(false);
      expect(ctx.replayWire().has('main.plan')).toBe(false);

      await ctx.controller.submitInput('/settings interface');
      await waitFor(() => Boolean(findTodoProviderRow(ctx.replayWire())));
      const rowOld = findTodoProviderRow(ctx.replayWire());
      expect(rowOld?.control?.options?.map(o => o.value)).toEqual(['off', 'mcp']);
      expect(rowOld?.control?.value).toBe('off');
      expect(rowOld?.warning).toContain('1.5.16');

      ctx.testHost!.input.emitTspEvent({ ev: 'change', sf: 'oma', id: 'layer.settings', item: 'ui.todo_provider', value: 'native' });
      await waitFor(() => ctx.controller.store.getState().toasts.some(t => t.tone === 'warning' && t.text.includes('1.5.16')));
      expect(existsSync(configPath)).toBe(false);

      ctx.testHost!.input.emitTspEvent({ ev: 'change', sf: 'oma', id: 'layer.settings', item: 'ui.todo_provider', value: 'mcp' });
      await waitFor(() => existsSync(configPath) && readFileSync(configPath, 'utf8').includes('todo_provider = "mcp"'));
      ctx.testHost!.input.emit('\x1b');
      await waitFor(() => ctx.controller.store.getState().settings === null);

      await ctx.controller.submitInput('/new');
      await waitFor(() => ctx.acp.newParams.length === 2);
      const mcpServers = ctx.acp.newParams[1]?.['mcpServers'] as Array<{ name?: string }> | undefined;
      expect(mcpServers?.some(s => s.name === 'oma_todo')).toBe(true);
      await ctx.shutdown();
    }
  });

  test('P1 regression: OSC 1337/7501 sequences across queued /todo saves, initialization sendable gating, and unsendable recovery UI', async () => {
    {
      const tmp = makeTempDir();
      const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
      const origSave = previewStore.save.bind(previewStore);
      const ctxQuit = await createTestController({ tmp, previewStore, todoProvider: 'mcp', newSessionId: 'sess-quit-todo' });
      await ctxQuit.boot();

      let blockFirst = true;
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      previewStore.save = async input => {
        if (blockFirst) {
          blockFirst = false;
          entered.resolve();
          await gate.promise;
        }
        return origSave(input);
      };

      await ctxQuit.controller.submitInput('/todo append "Phase 1" First queued');
      await entered.promise;
      await ctxQuit.controller.submitInput('/todo append "Phase 1" Second before quit');
      const quitPromise = ctxQuit.shutdown();
      gate.resolve();
      await quitPromise;

      const persisted = await previewStore.load('sess-quit-todo');
      expect(persisted?.todoState?.phases[0]?.tasks.map(t => t.content)).toEqual(['First queued', 'Second before quit']);
      expect(ctxQuit.host.osc1337.filter(v => v.startsWith('omp_session_file=')).at(-1)).toBe('omp_session_file=');
      expect(ctxQuit.host.osc7501.length).toBeGreaterThan(0);
    }

    {
      const tmp = makeTempDir();
      let bootNewId: string | number | undefined;
      let failNextNew = false;
      let failPrevLoad = false;

      const ctx = await createTestController({
        tmp,
        todoProvider: 'mcp',
        onRpc: (msg, acp) => {
          if (msg.method === 'session/new') {
            acp.newCount += 1;
            if (acp.newCount === 1) {
              bootNewId = msg.id;
              return true;
            }
            if (failNextNew) {
              acp.replyError(msg.id, -32603, 'backend unavailable');
              return true;
            }
            acp.reply(msg.id, { sessionId: `sess-new-${acp.newCount}`, configOptions: [] });
            return true;
          }
          if (msg.method === 'session/load' && failPrevLoad) {
            acp.replyError(msg.id, -32603, 'reload failed');
            return true;
          }
        },
      });

      const runPromise = ctx.start();
      await waitFor(() => bootNewId !== undefined && replayWire(ctx.host).has(EDITOR_NODE_ID));
      expect(replayWire(ctx.host).get(EDITOR_NODE_ID)?.p['sendable']).toBe(false);
      expect(replayWire(ctx.host).get(EDITOR_NODE_ID)?.p['placeholder']).toBe('Connecting to agy acp… (you can start typing)');

      ctx.acp.reply(bootNewId, { sessionId: 'sess-new-1', configOptions: [] });
      await ctx.controller.readyPromise;
      await waitFor(() => ctx.controller.store.getState().isReady && replayWire(ctx.host).get(EDITOR_NODE_ID)?.p['sendable'] === true);

      await ctx.controller.submitInput('/new');
      await waitFor(() => ctx.controller.store.getState().sessionId === 'sess-new-2' && ctx.controller.store.getState().isReady);
      const lastSessionB64 = ctx.host.osc1337.filter(v => v.startsWith('omp_session_file=')).at(-1)?.slice('omp_session_file='.length) ?? '';
      const lastSessionPath = Buffer.from(lastSessionB64, 'base64').toString('utf8');
      expect(lastSessionPath).toContain('sess-new-2.jsonl');
      expect(lastSessionPath.endsWith('.jsonl')).toBe(true);

      failNextNew = true;
      failPrevLoad = true;
      await ctx.controller.submitInput('/new');
      await waitFor(() => {
        const st = ctx.controller.store.getState();
        const ed = replayWire(ctx.host).get(EDITOR_NODE_ID);
        return st.sessionId === null && st.connectionStatus === 'ready' && !st.isReady && ed?.p['sendable'] === false && ed?.p['typeahead'] === false && ed?.p['placeholder'] === 'No active session — use /new or /resume';
      });

      await ctx.controller.submitInput('Blocked while unsendable');
      expect(ctx.acp.sentPrompts).toHaveLength(0);
      expect(ctx.controller.store.getState().activeToast?.text).toBe('No active session — use /new or /resume');

      failNextNew = false;
      failPrevLoad = false;
      await ctx.controller.submitInput('/new');
      await waitFor(() => {
        const ed = replayWire(ctx.host).get(EDITOR_NODE_ID);
        return ctx.controller.store.getState().sessionId === 'sess-new-4' && ctx.controller.store.getState().isReady && ed?.p['sendable'] === true && ed?.p['typeahead'] === false;
      });

      await ctx.shutdown();
      await runPromise;
    }
  });

  test('P1 regression: oma_todo and update_steps failure preview isolation, multi-line error spans, and HUD auto-dismiss in UI', async () => {
    {
      let promptResolver: ((res: { stopReason: string }) => void) | null = null;
      const ctxMcp = await createTestController({
        tmp: makeTempDir(),
        todoProvider: 'mcp',
        onPrompt: (_rec, msg, acp) => {
          new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
          return true;
        },
      });
      await ctxMcp.boot();
      const sessionId = ctxMcp.controller.store.getState().sessionId!;
      const mcpUrl = ctxMcp.acp.mcpUrls[0]!;

      await ctxMcp.controller.submitInput('Check MCP failure card rendering');
      await waitFor(() => promptResolver !== null);

      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-fail-nosnap', name: 'mcp_oma_todo_todo', status: 'in_progress', rawInput: { op: 'init', items: ['Task'] }, rawOutput: { output: 'Transient preview' } });
      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-nosnap', status: 'failed', rawOutput: {} });
      await waitFor(() => ctxMcp.replayWire().get('main.t0-tc-fail-nosnap')?.p['status'] === 'error');
      expect(ctxMcp.replayWire().has('main.t0-tc-fail-nosnap.err')).toBe(false);

      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-nosnap', status: 'failed', rawOutput: { error: 'Actual failure' } });
      await waitFor(() => Boolean(ctxMcp.replayWire().get('main.t0-tc-fail-nosnap.err')));
      expect(ctxMcp.replayWire().get('main.t0-tc-fail-nosnap')?.p['collapsed']).toBe(false);
      expect(ctxMcp.replayWire().get('main.t0-tc-fail-nosnap.err')?.p['spans']).toEqual([{ t: 'Actual failure', s: 'error' }]);

      const snapRes = await callTodoMcp(mcpUrl, { op: 'init', items: ['Snap task'] });
      expect(snapRes.status).toBe(200);
      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-fail-snap', name: 'mcp_oma_todo_todo', status: 'in_progress', rawInput: { op: 'init', items: ['Snap task'] } });
      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-snap', status: 'failed', rawOutput: { error: 'Diagnostic part 1' } });
      ctxMcp.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-fail-snap', status: 'failed', rawOutput: { error: 'Diagnostic part 1\nDiagnostic part 2' } });
      await waitFor(() => JSON.stringify(ctxMcp.replayWire().get('main.t0-tc-fail-snap.err')?.p['spans'] ?? '').includes('Diagnostic part 2'));
      expect(ctxMcp.replayWire().get('main.t0-tc-fail-snap.err')?.p['spans']).toEqual([{ t: 'Diagnostic part 1\nDiagnostic part 2', s: 'error' }]);

      promptResolver!({ stopReason: 'end_turn' });
      await waitFor(() => !ctxMcp.controller.store.getState().isStreaming);
      await ctxMcp.shutdown();
    }

    {
      let promptResolver: ((res: { stopReason: string }) => void) | null = null;
      const ctxNat = await createTestController({
        tmp: makeTempDir(),
        todoProvider: 'native',
        controllerOptions: { todoAutoClearDelayMs: 15 },
        onPrompt: (_rec, msg, acp) => {
          new Promise<{ stopReason: string }>(resolve => { promptResolver = resolve; }).then(res => acp.reply(msg.id, res));
          return true;
        },
      });
      await ctxNat.boot();
      const sessionId = ctxNat.controller.store.getState().sessionId!;

      await ctxNat.controller.submitInput('Check native failure card and HUD auto-dismiss');
      await waitFor(() => promptResolver !== null);

      ctxNat.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-steps-fail', name: 'update_steps', status: 'in_progress', rawInput: { steps: [{ title: 'Preview only', status: 'in_progress' }] }, rawOutput: { output: 'Pre-failure progress' } });
      ctxNat.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-steps-fail', status: 'failed', rawOutput: { error: 'Native step schema rejected' } });
      await waitFor(() => Boolean(ctxNat.replayWire().get('main.t0-tc-steps-fail.err')));
      const failedStepsNode = ctxNat.replayWire().get('main.t0-tc-steps-fail');
      expect(failedStepsNode?.p['status']).toBe('error');
      expect(failedStepsNode?.p['frame']).toBe('card');
      expect(failedStepsNode?.p['collapsed']).toBe(false);
      expect(ctxNat.replayWire().has('main.t0-tc-steps-fail.checklist')).toBe(false);
      expect(ctxNat.replayWire().get('main.t0-tc-steps-fail.err')?.p['spans']).toEqual([{ t: 'Native step schema rejected', s: 'error' }]);
      expect(ctxNat.replayWire().has('dock.activity.todo')).toBe(false);

      ctxNat.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-steps-open', name: 'update_steps', status: 'completed', rawInput: { steps: [{ title: 'Step 1', status: 'in_progress' }] } });
      await waitFor(() => ctxNat.replayWire().has('dock.activity.todo'));

      ctxNat.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-steps-done', name: 'update_steps', status: 'completed', rawInput: { steps: [{ title: 'Step 1', status: 'done' }] } });
      await waitFor(() => !ctxNat.replayWire().has('dock.activity.todo'));

      ctxNat.acp.sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-steps-reopen', name: 'update_steps', status: 'completed', rawInput: { steps: [{ title: 'Step 2', status: 'in_progress' }] } });
      await waitFor(() => ctxNat.replayWire().has('dock.activity.todo'));

      promptResolver!({ stopReason: 'end_turn' });
      await waitFor(() => !ctxNat.controller.store.getState().isStreaming);
      await ctxNat.shutdown();
    }
  });

  test('agy 1.5.17 parity: Orchestrator shared model pool, single-agent collapse on identical model+effort, and plugin: slash completion', async () => {
    const tmp = makeTempDir();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    writeFileSync(
      agySettingsPath,
      JSON.stringify({
        orchestrator: {
          planner: 'Gemini 4 Neon (Extra)',
          executor: 'Gemini 4 Hydrogen (High)',
        },
      }),
      'utf8',
    );

    const MODEL_CHOICES = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    ];
    const FOUR_LEVELS = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ];
    let activeModel = 'gemini-pro-orchestrator-neon';
    let activeThought = 'xhigh';

    const buildConfigOptions = () => {
      const opts: Array<Record<string, unknown>> = [
        {
          id: 'model',
          category: 'model',
          name: 'Model',
          type: 'select',
          currentValue: activeModel,
          options: MODEL_CHOICES,
        },
      ];
      if (!activeModel.includes('orchestrator')) {
        opts.push({
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thinking',
          type: 'select',
          currentValue: activeThought,
          options: FOUR_LEVELS,
        });
      }
      return opts;
    };

    const ctx = await createTestController({
      tmp,
      agentVersion: '1.5.17',
      controllerOptions: { agySettingsPath },
      onRpc: (msg, acp) => {
        if (msg.method === 'initialize') {
          acp.reply(msg.id, {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.17' },
            agentCapabilities: { loadSession: true },
          });
          return true;
        }
        if (msg.method === 'session/new') {
          acp.reply(msg.id, {
            sessionId: 'sess-1517',
            configOptions: buildConfigOptions(),
          });
          acp.sendUpdate('sess-1517', {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'plugin:deploy', description: 'Deploy plugin' },
              { name: 'plugin:lint', description: 'Lint plugin' },
              { name: 'antigravity-guide', description: 'Docs skill' },
            ],
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId: string; value: string };
          if (p.configId === 'model') activeModel = p.value;
          if (p.configId === 'thought_level') activeThought = p.value;
          acp.reply(msg.id, { configOptions: buildConfigOptions() });
          return true;
        }
        return false;
      },
    });
    await ctx.boot();
    const host = ctx.testHost!;
    const replay = () => ctx.replayWire();

    // 1. Same model (Gemini 4 Neon) with DIFFERENT effort (Extra vs Medium) stays in two-phase Orchestrator
    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.executor', act: 'status.executor' });
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'executor');
    ctx.controller.store.setPickerSelected('gemini-4-neon');
    ctx.controller.store.setModelPickerThinking('medium');
    host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);
    await waitFor(() => ctx.controller.store.getState().orchestratorSettings.executor === 'Gemini 4 Neon (Medium)');
    expect(ctx.controller.store.getState().controls.currentModelId).toBe('gemini-pro-orchestrator-neon');
    expect(replay().get('dock.composer.bar.planner')).toBeDefined();
    expect(replay().get('dock.composer.bar.executor')).toBeDefined();

    // 2. Setting Executor effort to Extra (matching Planner `Gemini 4 Neon (Extra)`) collapses directly to single-agent `gemini-4-neon` + `xhigh`
    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    const modelDataDifferent = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(modelDataDifferent.items.find(i => i.id === 'orchestrator')?.detail).toBe('Neon (Extra) → Neon (Medium)');
    host.input.emit('\x1b');
    await waitFor(() => ctx.controller.store.getState().picker === null);

    host.input.emitTspEvent({ ev: 'action', sf: 'oma', id: 'dock.composer.bar.executor', act: 'status.executor' });
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'executor');
    ctx.controller.store.setPickerSelected('gemini-4-neon');
    ctx.controller.store.setModelPickerThinking('xhigh');
    host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);
    await waitFor(() => ctx.controller.store.getState().controls.currentModelId === 'gemini-4-neon');
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');
    expect(replay().get('dock.composer.bar.planner')).toBeUndefined();
    expect(replay().get('dock.composer.bar.executor')).toBeUndefined();

    // 3. Re-opening `/model` displays `(single-agent)` on the Orchestrator row, and selecting it activates single-agent directly
    await ctx.controller.submitInput('/model gemini-4-carbon');
    await waitFor(() => ctx.controller.store.getState().controls.currentModelId === 'gemini-4-carbon');
    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    const modelDataMatched = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(modelDataMatched.items.find(i => i.id === 'orchestrator')?.detail).toBe('Neon (Extra) (single-agent)');
    ctx.controller.store.setPickerSelected('orchestrator');
    host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().picker === null);
    await waitFor(() => ctx.controller.store.getState().controls.currentModelId === 'gemini-4-neon');
    expect(ctx.controller.store.getState().controls.currentThoughtLevel).toBe('xhigh');

    // 4. `/` completion collapses `plugin:*`, Tab expands `/plugin:`, Down + Tab completes highlighted item and closes popup
    await waitFor(() => ctx.controller.store.commands.getAcpPluginCommands().length === 2);
    ctx.controller.store.draft.setText('/');
    ctx.controller.store.refreshCompletion();
    await waitFor(() => ctx.controller.store.getState().completion.open);
    const pluginGroupItem = ctx.controller.store.getState().completion.items.find(i => i.label === 'plugin:');
    expect(pluginGroupItem).toBeDefined();
    ctx.controller.store.selectCompletionByKey(pluginGroupItem!.key);
    host.input.emit('\t');
    await waitFor(() => ctx.controller.store.draft.text === '/plugin:');
    expect(ctx.controller.store.getState().completion.items.map(i => i.label)).toEqual([
      'plugin:deploy',
      'plugin:lint',
    ]);
    host.input.emit('\x1b[B'); // Down -> plugin:lint
    host.input.emit('\t'); // Tab -> completes & closes
    await waitFor(() => ctx.controller.store.draft.text === '/plugin:lint ');
    expect(ctx.controller.store.getState().completion.open).toBe(false);

    await ctx.shutdown();
  });

  test('/usage overlay fetches and renders quota via agy usage, supports Ctrl+R refresh, and handles fetch errors', async () => {
    const tmp = makeTempDir();
    let callCount = 0;
    let failNext = false;
    const weeklyResetIso = new Date(Date.now() + (5 * 24 + 11) * 3_600_000 + 12 * 60_000).toISOString();
    const fiveHourResetIso = new Date(Date.now() + 2 * 3_600_000 + 49 * 60_000).toISOString();

    const ctx = await createTestController({
      tmp,
      controllerOptions: {
        ecosystemRunner: async (cmd) => {
          if (
            (cmd[1] === 'usage' && cmd.includes('--json')) ||
            (cmd[1] === '-p' && cmd[2] === '/usage')
          ) {
            callCount += 1;
            if (failNext) {
              return { exitCode: 1, stdout: '', stderr: 'OAuth token expired' };
            }
            const geminiWeeklyFrac = callCount === 1 ? 0.87077 : 0.72;
            const gemini5hFrac = callCount === 1 ? 0.9899 : 0.84;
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
                        description: 'Gemini 4 Neon, Gemini 4 Carbon',
                        buckets: [
                          {
                            id: 'gemini-weekly',
                            name: 'Weekly Limit Remaining',
                            window: 'weekly',
                            remaining_fraction: geminiWeeklyFrac,
                            reset_time: weeklyResetIso,
                          },
                          {
                            id: 'gemini-5h',
                            name: 'Five Hour Limit Remaining',
                            window: '5h',
                            remaining_fraction: gemini5hFrac,
                            reset_time: fiveHourResetIso,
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
              }),
              stderr: '',
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    });
    await ctx.boot();
    const host = ctx.testHost!;

    await ctx.controller.submitInput('/usage');
    await waitFor(
      () =>
        ctx.controller.store.getState().infoOverlay?.kind === 'usage' &&
        ctx.controller.store.getState().infoOverlay?.quotaLoading === false,
    );
    expect(callCount).toBe(1);

    const overlayWireJson = () =>
      JSON.stringify([...ctx.replayWire().entries()].filter(([id]) => id.startsWith('layer.info')));

    await waitFor(() => overlayWireJson().includes('87.08%'));
    const firstOverlayJson = overlayWireJson();
    expect(firstOverlayJson).toContain('"k":"meter"');
    expect(firstOverlayJson).toContain('"k":"card"');
    expect(firstOverlayJson).toContain('"role":"oma.usage.group"');
    expect(firstOverlayJson).toContain('"role":"oma.usage.bucket"');
    expect(firstOverlayJson).toContain('Model quota');
    expect(firstOverlayJson).toContain('Gemini Models');
    expect(firstOverlayJson).toContain('Gemini 4 Neon · Gemini 4 Carbon');
    expect(firstOverlayJson).toContain('Weekly Limit');
    expect(firstOverlayJson).toContain('5-Hour Limit');
    expect(firstOverlayJson).toContain('87.08%');
    expect(firstOverlayJson).toContain('87.08% min');
    expect(firstOverlayJson).toContain('98.99%');
    expect(firstOverlayJson).toContain('Claude and GPT models');
    expect(firstOverlayJson).toContain('100.00%');
    expect(firstOverlayJson).toContain('Full');
    expect(firstOverlayJson).toContain('in 5d');
    expect(firstOverlayJson).toContain('in 2h');
    expect(firstOverlayJson).toContain(formatQuotaResetClock(Date.parse(weeklyResetIso)));
    expect(firstOverlayJson).toContain(formatQuotaResetClock(Date.parse(fiveHourResetIso)));

    // Ctrl+R refreshes quota in place
    host.input.emit('\x12');
    await waitFor(
      () =>
        callCount === 2 &&
        ctx.controller.store.getState().infoOverlay?.quotaLoading === false &&
        overlayWireJson().includes('72.00%'),
    );
    const secondOverlayJson = overlayWireJson();
    expect(secondOverlayJson).toContain('72.00%');
    expect(secondOverlayJson).toContain('84.00%');

    // Error state shows warning while keeping cached rows if already fetched, or standalone error after clearUsageQuota
    failNext = true;
    ctx.controller.store.clearUsageQuota();
    host.input.emit('\x12');
    await waitFor(
      () =>
        callCount === 3 &&
        ctx.controller.store.getState().infoOverlay?.quotaLoading === false &&
        overlayWireJson().includes('OAuth token expired'),
    );
    const errOverlayJson = overlayWireJson();
    expect(errOverlayJson).toContain('OAuth token expired');

    await ctx.shutdown();
  });

  test('non-swarm invoke_subagent renders <tool role="omp.tool.task"> + <agent>, keeps detached running state, routes HUD click / Alt+S to /agents session scope, and settles cleanly', async () => {
    let clock = 1_700_000_000_000;
    let promptResolver: ((res: { stopReason: string }) => void) | null = null;
    const ctx = await createTestController({
      newSessionId: 'sess-subagent-e2e',
      controllerOptions: {
        now: () => clock,
        ecosystemRunner: async args => {
          if (args.includes('agents') || args.includes('agent')) {
            return { exitCode: 0, stdout: 'coder (builtin) - Default coding agent\n', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      onPrompt: (_rec, msg, acp) => {
        new Promise<{ stopReason: string }>(resolve => {
          promptResolver = resolve;
        }).then(res => acp.reply(msg.id, res));
        return true;
      },
    });
    await ctx.boot();
    const host = ctx.testHost!;
    const sid = ctx.controller.store.getState().sessionId!;

    await ctx.controller.submitInput('Research token refresh using a subagent');
    await waitFor(() => promptResolver !== null);

    // 1. Standard ACP tool_call omitting `name` with PascalCase rawInput (`TypeName`, `Role`, `Prompt`, `Model`, `Workspace`)
    ctx.acp.sendUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub-e2e',
      kind: 'other',
      status: 'in_progress',
      title: 'invoke_subagent',
      rawInput: {
        TypeName: 'research',
        Role: 'Codebase Researcher',
        Prompt: 'Inspect auth token refresh flow',
        Model: 'flash',
        Workspace: 'share',
      },
    });

    await waitFor(() => ctx.replayWire().has('main.t0-tc-sub-e2e'));
    let nodes = ctx.replayWire();
    const taskNode = nodes.get('main.t0-tc-sub-e2e');
    expect(taskNode?.p['role']).toBe('omp.tool.task');
    expect(taskNode?.p['name']).toBe('task');
    expect(taskNode?.p['status']).toBe('running');
    expect(taskNode?.p['target']).toBe('Codebase Researcher (research)');

    const agentNode = nodes.get('main.t0-tc-sub-e2e.tc-sub-e2e:Codebase Researcher');
    expect(agentNode?.k).toBe('agent');
    expect(agentNode?.p['name']).toBe('Codebase Researcher');
    expect(agentNode?.p['agent']).toBe('research');
    expect(agentNode?.p['model']).toBe('flash');
    expect(agentNode?.p['status']).toBe('running');
    expect(agentNode?.p['badges']).toEqual([{ text: 'share', tone: 'muted' }]);

    expect(nodes.get('dock.activity.status.working.label')?.p['spans']).toEqual([
      { t: 'Running subagent (Codebase Researcher)…', s: 'muted' },
    ]);

    // 2. Async subagent launch returns `Created At / Completed At` + `conversationId`, then turn hits `end_turn`
    clock += 1000;
    ctx.acp.sendUpdate(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-sub-e2e',
      status: 'completed',
      rawOutput: {
        output: [
          'Created At: 2026-11-26T17:00:00+08:00',
          'Completed At: 2026-11-26T17:00:01+08:00',
          'Subagent launched asynchronously.',
          'conversationId: conv-sub-e2e-77',
        ].join('\n'),
      },
    });
    promptResolver!({ stopReason: 'end_turn' });
    await waitFor(() => !ctx.controller.store.getState().isStreaming);

    nodes = ctx.replayWire();
    expect(nodes.get('main.t0-tc-sub-e2e')?.p['status']).toBe('running');
    expect(nodes.get('main.t0-tc-sub-e2e.tc-sub-e2e:Codebase Researcher')?.p['status']).toBe('running');
    expect(typeof nodes.get('main.t0-tc-sub-e2e.tc-sub-e2e:Codebase Researcher')?.p['stats']).toBe('object');
    expect(nodes.get('dock.activity.status.working.label')?.p['spans']).toEqual([
      { t: 'Subagent running (Codebase Researcher)…', s: 'muted' },
    ]);
    expect(nodes.get('dock.hud.running.agents.count')?.p['spans']).toEqual([{ t: '1', s: 'num' }]);
    expect(String(nodes.get('dock.hud.running.agents')?.p['title'] ?? '')).toContain(
      'Codebase Researcher: Inspect auth token refresh flow',
    );
    expect(nodes.has('dock.hud.running.jobs')).toBe(false);

    // 3. Clicking `dock.hud.running.agents` opens `/agents` on `session` scope (NOT empty SwarmBoardView)
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.hud.running.agents',
      act: 'agents.open',
    });
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'agents' &&
        !ctx.controller.store.getState().picker?.loading,
    );
    expect(ctx.controller.store.getState().swarmBoardOpen).toBe(false);
    expect(ctx.controller.store.getState().picker?.scope).toBe('session');
    const pickerJson = JSON.stringify([...ctx.replayWire().entries()].filter(([id]) => id.startsWith('layer.modal')));
    expect(pickerJson).toContain('Codebase Researcher');
    expect(pickerJson).toContain('research');
    expect(pickerJson).toContain('conv-sub-e2e-77');
    expect(pickerJson).toContain('Inspect auth token refresh flow');

    // Alt+S toggles `/agents` session inspector closed, then opens it again when no swarm exists
    host.input.emit('\x1bs');
    await waitFor(() => ctx.controller.store.getState().picker === null);
    host.input.emit('\x1bs');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'agents');
    expect(ctx.controller.store.getState().picker?.scope).toBe('session');
    host.input.emit('\x1b');
    await waitFor(() => ctx.controller.store.getState().picker === null);

    // 4. Completion notice settles the detached subagent, freezes tookMs, and clears the active HUD count
    clock += 4500;
    ctx.acp.sendUpdate(sid, {
      sessionUpdate: 'notice',
      level: 'info',
      message: 'Subagent conv-sub-e2e-77 finished with summary.',
    });
    await waitFor(() => !ctx.controller.store.getState().hasActiveBackgroundTasks);

    nodes = ctx.replayWire();
    expect(nodes.get('main.t0-tc-sub-e2e')?.p['status']).toBe('done');
    expect(nodes.get('main.t0-tc-sub-e2e.tc-sub-e2e:Codebase Researcher')?.p['status']).toBe('done');
    expect(nodes.has('dock.hud.running.agents.count')).toBe(false);
    expect(nodes.get('dock.hud.running.agents.icon')?.p['tone']).toBe('muted');

    await ctx.shutdown();
  });

  test('agy 1.5.19: parseReadToolOutput strips metadata headers & line-number prefixes and renders <code> with start line and preview cap', async () => {
    const parsedHeadered = parseReadToolOutput(
      [
        'Created At: 2026-11-29T10:00:00+08:00',
        'Completed At: 2026-11-29T10:00:01+08:00',
        'Showing lines 42-44 of 100',
        '42:   const x = 1;',
        '43:   const y = 2;',
        '44: return x + y;',
      ].join('\n')
    );
    expect(parsedHeadered).toEqual({
      codeText: ['  const x = 1;', '  const y = 2;', 'return x + y;'].join('\n'),
      startLine: 42,
      lineCount: 3,
      totalLines: 100,
      hasLineNumbers: true,
    });

    const parsedPlain = parseReadToolOutput('alpha\nbeta\n');
    expect(parsedPlain).toEqual({
      codeText: 'alpha\nbeta',
      startLine: 1,
      lineCount: 2,
      hasLineNumbers: false,
    });

    const parsedGuard = parseReadToolOutput('8080: http');
    expect(parsedGuard).toEqual({
      codeText: '8080: http',
      startLine: 1,
      lineCount: 1,
      hasLineNumbers: false,
    });

    let resolvePrompt: ((res: { stopReason: string }) => void) | null = null;
    const ctx = await createTestController({
      newSessionId: 'sess-read-1519',
      onPrompt: (_rec, msg, acp) => {
        new Promise<{ stopReason: string }>(resolve => {
          resolvePrompt = resolve;
        }).then(res => acp.reply(msg.id, res));
        return true;
      },
    });
    await ctx.boot();
    const sid = ctx.controller.store.getState().sessionId!;

    await ctx.controller.submitInput('Inspect read_file output');
    await waitFor(() => resolvePrompt !== null);

    ctx.acp.sendUpdate(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-read-1519',
      kind: 'read',
      name: 'read_file',
      status: 'in_progress',
      title: 'src/sample.ts',
      rawInput: { Path: '/repo/src/sample.ts', StartLine: 42, EndLine: 44 },
    });
    ctx.acp.sendUpdate(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-read-1519',
      status: 'completed',
      rawOutput: {
        output: [
          'Created At: 2026-11-29T10:00:00+08:00',
          'Completed At: 2026-11-29T10:00:01+08:00',
          'Showing lines 42-44 of 100',
          '42:   const x = 1;',
          '43:   const y = 2;',
          '44: return x + y;',
        ].join('\n'),
      },
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: [
              'Showing lines 42-44 of 100',
              '42:   const x = 1;',
              '43:   const y = 2;',
              '44: return x + y;',
            ].join('\n'),
          },
        },
      ],
    });
    resolvePrompt!({ stopReason: 'end_turn' });
    await waitFor(() => !ctx.controller.store.getState().isStreaming);

    const nodes = ctx.replayWire();
    const toolNode = nodes.get('main.t0-tc-read-1519');
    expect(toolNode?.p['role']).toBe('omp.tool.read');
    expect(JSON.stringify(toolNode?.p['meta'] ?? '')).toContain('3 lines');
    expect(nodes.get('main.t0-tc-read-1519.file.lines')?.p['text']).toBe('3 lines');
    expect(JSON.stringify(nodes.get('main.t0-tc-read-1519.file.path')?.p['spans'] ?? '')).toContain(':42');

    const codeNode = nodes.get('main.t0-tc-read-1519.out');
    expect(codeNode?.k).toBe('code');
    expect(codeNode?.p['text']).toBe('  const x = 1;\n  const y = 2;\nreturn x + y;');
    expect(codeNode?.p['numbers']).toBe(true);
    expect(codeNode?.p['start']).toBe(42);
    expect(codeNode?.p['preview']).toEqual({ lines: 8 });

    await ctx.shutdown();
  });

  test('agy 1.5.20: custom model URLs classify under Google provider and offer xhigh & max in /model and Settings defaults.thought', async () => {
    const customUrl = 'gemini-api://generativelanguage.googleapis.com/models/custom-pro';
    expect(inferModelProvider(customUrl)).toBe('google');

    const customConfigOptions = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-carbon',
        options: [
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: customUrl, name: 'Custom Pro' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ];

    const ctx = await createTestController({
      newSessionId: 'sess-custom-1520',
      onRpc: (msg, h) => {
        if (msg.method === 'session/new') {
          h.newCount += 1;
          h.reply(msg.id, {
            sessionId: 'sess-custom-1520',
            configOptions: customConfigOptions,
          });
          return true;
        }
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    ctx.controller.store.setPickerSelected(customUrl);
    await waitFor(() => ctx.controller.store.getState().picker?.selectedId === customUrl);

    const pickerData = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      []
    );
    expect(pickerData.level?.steps.map(s => s.id)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(pickerData.items.find(i => i.id === customUrl)?.mark?.seed).toBe('google');
    ctx.controller.store.closePicker();

    await ctx.controller.submitInput('/settings defaults');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'defaults');
    const settingsData = computeSettingsData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().settings!,
      DEFAULT_CONFIG
    );
    const defaultThoughtRow = settingsData.rowById.get('defaults.thought');
    expect(defaultThoughtRow?.control?.k).toBe('choice');
    if (defaultThoughtRow?.control?.k === 'choice') {
      expect(defaultThoughtRow.control.options?.map(o => o.value)).toEqual([
        '',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    }

    await ctx.shutdown();
  });

  test('agy 1.5.20: -32002 cross-app/deleted session error cleans stale anchors, updates error text on startup and /resume, and syncs harness baseline to 1.5.20', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await previewStore.save({
      sessionId: 'sess-desktop-startup',
      cwd: tmp,
      title: 'Desktop App Session',
      preview: [],
    });
    await previewStore.save({
      sessionId: 'sess-desktop-switch',
      cwd: tmp,
      title: 'Other App Session',
      preview: [],
    });

    const ctx = await createTestController({
      tmp,
      previewStore,
      agentVersion: '1.5.20',
      newSessionId: 'sess-fresh-1520',
      cliArgs: ['--resume', 'sess-desktop-startup'],
      sessions: [
        {
          sessionId: 'sess-desktop-switch',
          cwd: tmp,
          title: 'Other App Session',
          updatedAt: '2026-11-29T10:00:00Z',
        },
      ],
      onRpc: (msg, h) => {
        if (msg.method === 'session/load') {
          const sid = String(msg.params?.['sessionId'] ?? '');
          if (sid === 'sess-desktop-startup' || sid === 'sess-desktop-switch') {
            h.replyError(msg.id, -32002, 'Session not found');
            return true;
          }
        }
      },
    });
    await ctx.boot();

    expect(ctx.controller.store.getState().agentInfo?.version).toBe('1.5.20');
    expect(ctx.controller.store.getState().sessionId).toBe('sess-fresh-1520');
    await waitFor(() => !existsSync(previewStore.getFilePath('sess-desktop-startup')));
    const startupToast = ctx.controller.store.getState().activeToast?.text ?? '';
    expect(startupToast).toContain('not found');
    expect(startupToast).toContain('another Antigravity app');

    await ctx.controller.submitInput('/resume');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'resume' &&
        ctx.controller.store.getState().picker?.loading === false
    );
    ctx.controller.store.setPickerSelected('sess-desktop-switch');
    ctx.testHost!.input.emit('\r');

    await waitFor(
      () =>
        !existsSync(previewStore.getFilePath('sess-desktop-switch')) &&
        ctx.controller.store.getState().sessionId === 'sess-fresh-1520' &&
        ctx.controller.store.getState().isReady &&
        (ctx.controller.store.getState().activeToast?.text ?? '').includes('restored previous session')
    );

    const switchToast = ctx.controller.store.getState().activeToast?.text ?? '';
    expect(switchToast).toContain('not found');
    expect(switchToast).toContain('another Antigravity app');
    expect(switchToast).toContain('restored previous session');

    await ctx.shutdown();
  });

  test('running turn Enter queuing, omp.queue UI, Alt+Up/Edit, Now steer, FIFO drain, deferred OSC done, and Esc restore', async () => {
    const mkKey = (
      name: string,
      mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}
    ) =>
      ({
        name,
        ctrl: mods.ctrl ?? false,
        alt: mods.alt ?? false,
        shift: mods.shift ?? false,
        meta: mods.meta ?? false,
        raw: '',
      }) as never;

    const deferredPrompts = new Map<
      string,
      Array<{ id: string | number; resolve: (stopReason?: string) => void }>
    >();
    let cancelCount = 0;

    const ctx = await createTestController({
      newSessionId: 'sess-queue-e2e',
      onRpc: (msg, h) => {
        if (msg.method === 'session/cancel') {
          cancelCount += 1;
          for (const entries of deferredPrompts.values()) {
            const head = entries.shift();
            if (head) head.resolve('cancelled');
          }
          h.reply(msg.id, {});
          return true;
        }
      },
      onPrompt: (rec, msg, h) => {
        const list = deferredPrompts.get(rec.text) ?? [];
        list.push({
          id: msg.id!,
          resolve: (stopReason = 'end_turn') => h.reply(msg.id, { stopReason }),
        });
        deferredPrompts.set(rec.text, list);
        return true;
      },
    });
    await ctx.boot();

    const oscOffset = ctx.host.osc7501.length;

    // 1. Start primary turn 1 -> streaming with empty draft shows Stop (`interrupt`)
    await ctx.controller.submitInput('turn 1 primary');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 1 && ctx.controller.store.getState().isStreaming
    );
    expect(
      (ctx.replayWire().get('dock.composer.bar.stop')?.p?.['actions'] as
        | Record<string, unknown>
        | undefined)?.['click']
    ).toBe('interrupt');
    expect(ctx.replayWire().get('dock.composer.bar.send')).toBeUndefined();

    // 2. Typing while streaming switches Composer button to Send (`submit`)
    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: EDITOR_NODE_ID,
      from: 0,
      to: 0,
      text: 'queued alpha',
      cursor: 12,
      len: 0,
    });
    await waitFor(
      () =>
        (ctx.replayWire().get('dock.composer.bar.send')?.p?.['actions'] as
          | Record<string, unknown>
          | undefined)?.['click'] === 'submit'
    );

    // 3. Plain Enter queues `'queued alpha'` in `omp.queue` without starting a second RPC
    ctx.testHost!.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 1);
    expect(ctx.acp.sentPrompts).toHaveLength(1);
    expect(ctx.controller.store.draft.text).toBe('');

    const queueNodes1 = [...ctx.replayWire().values()];
    expect(queueNodes1.some(n => n.p['role'] === 'omp.queue')).toBe(true);
    expect(queueNodes1.some(n => n.p['role'] === 'omp.queue.item')).toBe(true);
    expect(queueNodes1.some(n => n.p['role'] === 'omp.queue.icon.follow-up')).toBe(true);
    expect(queueNodes1.some(n => n.p['role'] === 'omp.queue.edit')).toBe(true);

    // 4. Queue second message -> badge shows `'2 queued'`
    ctx.controller.store.draft.setText('queued beta');
    await ctx.controller.handleKey(mkKey('enter'));
    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 2);
    const countBadge = [...ctx.replayWire().values()].find(
      n => n.p['role'] === 'omp.queue.count'
    );
    expect(countBadge?.p['text']).toBe('2 queued');

    // 5. Alt+Up pops last queued item into editor while preserving existing draft
    ctx.controller.store.draft.setText('still typing');
    await ctx.controller.handleKey(mkKey('up', { alt: true }));
    expect(ctx.controller.store.draft.text).toBe('queued beta\n\nstill typing');
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'queued alpha',
    ]);

    // 6. Clicking `Now` (`queue.steer`) promotes queued item to concurrent steer while preserving draft
    ctx.controller.store.draft.setText('keep my draft');
    await ctx.controller.submitInput('queued gamma', { mode: 'queue', isolated: true });
    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 2);
    const steerBtn = [...ctx.replayWire().values()].find(
      n =>
        n.p['role'] === 'omp.queue.edit' &&
        (n.p['actions'] as Record<string, unknown> | undefined)?.['click'] === 'queue.steer' &&
        n.id.includes(ctx.controller.store.getState().queuedMessages[1]!.id)
    );
    expect(steerBtn).toBeDefined();
    ctx.testHost!.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: steerBtn!.id,
      act: 'queue.steer',
    });
    await waitFor(() => ctx.acp.sentPrompts.length === 2);
    expect(ctx.acp.sentPrompts[1]?.text).toBe('queued gamma');
    expect(ctx.controller.store.draft.text).toBe('keep my draft');
    expect(cancelCount).toBe(0);

    // 7. Resolve primary & steer -> queued alpha drains FIFO, OSC state=done only after final drain
    deferredPrompts.get('turn 1 primary')?.shift()?.resolve();
    await Bun.sleep(20);
    expect(ctx.controller.store.getState().isStreaming).toBe(true);
    expect(ctx.host.osc7501.slice(oscOffset).some(v => v.startsWith('state=done'))).toBe(false);

    deferredPrompts.get('queued gamma')?.shift()?.resolve();
    await waitFor(() => ctx.acp.sentPrompts.length === 3);
    expect(ctx.acp.sentPrompts[2]?.text).toBe('queued alpha');
    expect(ctx.host.osc7501.slice(oscOffset).some(v => v.startsWith('state=done'))).toBe(false);

    deferredPrompts.get('queued alpha')?.shift()?.resolve();
    await waitFor(
      () =>
        !ctx.controller.store.getState().isStreaming &&
        ctx.host.osc7501.slice(oscOffset).some(v => v.startsWith('state=done'))
    );

    // 8. Esc (`cancelPendingAndTurn`) restores queued messages to editor and suppresses auto-drain
    ctx.controller.store.draft.reset();
    await ctx.controller.submitInput('turn 2 cancellable');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 4 && ctx.controller.store.getState().isStreaming
    );
    await ctx.controller.submitInput('cancel restore me', { mode: 'queue' });
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(1);

    await ctx.controller.cancelPendingAndTurn();
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.draft.text).toBe('cancel restore me');
    await Bun.sleep(30);
    expect(ctx.acp.sentPrompts).toHaveLength(4);

    await ctx.shutdown();
  });

  test('concurrent steer (Ctrl+Enter / Ctrl+G), early steer ack, and -32003 busy rollback-to-queue fallback', async () => {
    const mkKey = (
      name: string,
      mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}
    ) =>
      ({
        name,
        ctrl: mods.ctrl ?? false,
        alt: mods.alt ?? false,
        shift: mods.shift ?? false,
        meta: mods.meta ?? false,
        raw: '',
      }) as never;

    const deferredPrompts = new Map<
      string,
      Array<{ resolve: () => void }>
    >();
    let rejectedBusyOnce = false;
    let cancelCount = 0;

    const ctx = await createTestController({
      newSessionId: 'sess-steer-e2e',
      onRpc: msg => {
        if (msg.method === 'session/cancel') {
          cancelCount += 1;
        }
      },
      onPrompt: (rec, msg, h) => {
        if (rec.text === 'steer busy fallback' && !rejectedBusyOnce) {
          rejectedBusyOnce = true;
          h.replyError(msg.id, -32003, 'session_busy');
          return true;
        }
        const list = deferredPrompts.get(rec.text) ?? [];
        list.push({
          resolve: () => h.reply(msg.id, { stopReason: 'end_turn' }),
        });
        deferredPrompts.set(rec.text, list);
        return true;
      },
    });
    await ctx.boot();

    // 1. Ctrl+Enter steers immediately; early steer completion keeps streaming open until primary finishes
    await ctx.controller.submitInput('turn A primary');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 1 && ctx.controller.store.getState().isStreaming
    );

    ctx.controller.store.draft.setText('steer via ctrl-enter');
    await ctx.controller.handleKey(mkKey('enter', { ctrl: true }));
    await waitFor(() => ctx.acp.sentPrompts.length === 2);
    expect(ctx.acp.sentPrompts[1]?.text).toBe('steer via ctrl-enter');
    expect(cancelCount).toBe(0);

    deferredPrompts.get('steer via ctrl-enter')?.shift()?.resolve();
    await Bun.sleep(25);
    expect(ctx.controller.store.getState().isStreaming).toBe(true);

    deferredPrompts.get('turn A primary')?.shift()?.resolve();
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    expect(ctx.controller.store.transcript.turns).toHaveLength(2);

    // 2. Ctrl+G alternates from default queue -> steer; -32003 rolls back empty turn and queues at front
    await ctx.controller.submitInput('turn B primary');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 3 && ctx.controller.store.getState().isStreaming
    );
    const turnsBeforeBusySteer = ctx.controller.store.transcript.turns.length;

    ctx.controller.store.draft.setText('steer busy fallback');
    await ctx.controller.handleKey(mkKey('g', { ctrl: true }));

    await waitFor(
      () =>
        rejectedBusyOnce &&
        ctx.controller.store.getState().queuedMessages.length === 1 &&
        ctx.controller.store.transcript.turns.length === turnsBeforeBusySteer
    );
    expect(ctx.controller.store.getState().queuedMessages[0]?.text).toBe(
      'steer busy fallback'
    );
    expect(ctx.controller.store.getState().queuedMessages[0]?.mode).toBe('follow-up');
    expect(
      ctx.controller.store.transcript.turns[turnsBeforeBusySteer - 1]?.status
    ).toBe('streaming');

    deferredPrompts.get('turn B primary')?.shift()?.resolve();
    await waitFor(() => ctx.acp.sentPrompts.length === 5);
    expect(ctx.acp.sentPrompts[4]?.text).toBe('steer busy fallback');

    deferredPrompts.get('steer busy fallback')?.shift()?.resolve();
    await waitFor(() => !ctx.controller.store.getState().isStreaming);

    await ctx.shutdown();
  });

  test('active Swarm with open swarm_wait sends plain Enter directly while Ctrl+Q and Ctrl+G queue behind Swarm', async () => {
    const mkKey = (
      name: string,
      mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}
    ) =>
      ({
        name,
        ctrl: mods.ctrl ?? false,
        alt: mods.alt ?? false,
        shift: mods.shift ?? false,
        meta: mods.meta ?? false,
        raw: '',
      }) as never;

    const deferredPrompts = new Map<
      string,
      Array<{ resolve: () => void }>
    >();
    let cancelCount = 0;

    const ctx = await createTestController({
      newSessionId: 'sess-swarm-e2e',
      controllerOptions: { backgroundDoneGraceMs: 25 },
      onRpc: msg => {
        if (msg.method === 'session/cancel') {
          cancelCount += 1;
        }
      },
      onPrompt: (rec, msg, h) => {
        const list = deferredPrompts.get(rec.text) ?? [];
        list.push({
          resolve: () => h.reply(msg.id, { stopReason: 'end_turn' }),
        });
        deferredPrompts.set(rec.text, list);
        return true;
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('/swarm coordinate work');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 1 && ctx.controller.store.getState().isStreaming
    );

    ctx.acp.sendUpdate('sess-swarm-e2e', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-swarm-wait-e2e',
      name: 'swarm_wait',
      kind: 'other',
      status: 'in_progress',
      title: 'swarm_wait',
      rawInput: { since: 0 },
    });

    const activeSwarmSnapshot = {
      sessionId: 'sess-swarm-e2e',
      swarmDir: ctx.tmp,
      title: 'Live Swarm',
      meta: { version: 1, backend: 'local' as const, swarmId: 'sess-swarm-e2e', createdAt: '' },
      members: [
        {
          name: 'coordinator',
          role: 'coordinator' as const,
          status: 'waiting' as const,
          killed: false,
          messageCount: 1,
          lastMessageSeq: 1,
        },
        {
          name: 'alpha',
          role: 'worker' as const,
          status: 'working' as const,
          killed: false,
          messageCount: 0,
        },
      ],
      memberByName: {
        coordinator: {
          name: 'coordinator',
          role: 'coordinator' as const,
          status: 'waiting' as const,
          killed: false,
          messageCount: 1,
          lastMessageSeq: 1,
        },
        alpha: {
          name: 'alpha',
          role: 'worker' as const,
          status: 'working' as const,
          killed: false,
          messageCount: 0,
        },
      },
      messageCounts: { coordinator: 1 },
      messages: [],
      latestSeq: 1,
      counts: {
        totalMembers: 2,
        activeMembers: 2,
        workingMembers: 1,
        waitingMembers: 1,
        stoppedMembers: 0,
        killedMembers: 0,
        totalMessages: 1,
        skippedCorruptLines: 0,
      },
      isSwarmActive: true,
      workingMembers: ['alpha'],
      loadedAt: Date.now(),
    };
    ctx.controller.store.setSwarmSnapshot(activeSwarmSnapshot);
    await waitFor(() => ctx.controller.store.getState().isSwarmWorking);

    // Typing while swarm_wait holds isStreaming=true switches Stop -> Send and plain Enter steers directly
    ctx.testHost!.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: EDITOR_NODE_ID,
      from: 0,
      to: 0,
      text: 'direct swarm ping',
      cursor: 17,
      len: 0,
    });
    await waitFor(
      () =>
        (ctx.replayWire().get('dock.composer.bar.send')?.p?.['actions'] as
          | Record<string, unknown>
          | undefined)?.['click'] === 'submit'
    );
    await ctx.controller.handleKey(mkKey('enter'));
    await waitFor(() => ctx.acp.sentPrompts.length === 2);
    expect(ctx.acp.sentPrompts[1]?.text).toBe('direct swarm ping');
    expect(cancelCount).toBe(0);

    // Ctrl+Q and Ctrl+G both queue behind Swarm
    ctx.controller.store.draft.setText('after swarm 1');
    await ctx.controller.handleKey(mkKey('q', { ctrl: true }));
    ctx.controller.store.draft.setText('after swarm 2');
    await ctx.controller.handleKey(mkKey('g', { ctrl: true }));
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'after swarm 1',
      'after swarm 2',
    ]);
    expect(ctx.acp.sentPrompts).toHaveLength(2);

    // Complete swarm_wait, mark swarm idle, and emit coordinator summary chunk before resolving RPCs -> queued messages drain FIFO
    ctx.acp.sendUpdate('sess-swarm-e2e', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-swarm-wait-e2e',
      status: 'completed',
      rawOutput: { output: 'Swarm finished' },
    });
    ctx.acp.sendUpdate('sess-swarm-e2e', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Swarm coordination summary complete.' },
    });
    ctx.controller.store.setSwarmSnapshot({
      ...activeSwarmSnapshot,
      members: activeSwarmSnapshot.members.map(m => ({ ...m, status: 'waiting' as const })),
      memberByName: {
        coordinator: { ...activeSwarmSnapshot.memberByName.coordinator, status: 'waiting' as const },
        alpha: { ...activeSwarmSnapshot.memberByName.alpha, status: 'waiting' as const },
      },
      counts: {
        ...activeSwarmSnapshot.counts,
        workingMembers: 0,
        waitingMembers: 2,
      },
      isSwarmActive: false,
      workingMembers: [],
    });
    await waitFor(() => !ctx.controller.store.getState().isSwarmWorking);

    deferredPrompts.get('/swarm coordinate work')?.shift()?.resolve();
    deferredPrompts.get('direct swarm ping')?.shift()?.resolve();

    await waitFor(() => ctx.acp.sentPrompts.length === 3);
    expect(ctx.acp.sentPrompts[2]?.text).toBe('after swarm 1');
    deferredPrompts.get('after swarm 1')?.shift()?.resolve();

    await waitFor(() => ctx.acp.sentPrompts.length === 4);
    expect(ctx.acp.sentPrompts[3]?.text).toBe('after swarm 2');
    deferredPrompts.get('after swarm 2')?.shift()?.resolve();

    await waitFor(
      () =>
        !ctx.controller.store.getState().isStreaming &&
        ctx.controller.store.getState().queuedMessages.length === 0
    );

    await ctx.shutdown();
  });

  test('/settings ui.queued_messages = steer persists to config and switches normal-turn Enter to steer', async () => {
    const mkKey = (
      name: string,
      mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}
    ) =>
      ({
        name,
        ctrl: mods.ctrl ?? false,
        alt: mods.alt ?? false,
        shift: mods.shift ?? false,
        meta: mods.meta ?? false,
        raw: '',
      }) as never;

    const deferredPrompts = new Map<
      string,
      Array<{ resolve: () => void }>
    >();

    const ctx = await createTestController({
      tag: 'queue-settings',
      newSessionId: 'sess-settings-queue',
      onPrompt: (rec, msg, h) => {
        const list = deferredPrompts.get(rec.text) ?? [];
        list.push({
          resolve: () => h.reply(msg.id, { stopReason: 'end_turn' }),
        });
        deferredPrompts.set(rec.text, list);
        return true;
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');

    ctx.testHost!.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'ui.queued_messages',
      value: 'steer',
    });
    await waitFor(() => ctx.controller.store.getState().queuedMessagesBehavior === 'steer');
    ctx.controller.store.closeSettings();

    const savedToml = await Bun.file(join(ctx.tmp, 'config-queue-settings.toml')).text();
    expect(savedToml).toContain('queued_messages = "steer"');

    // During a normal streaming turn, Enter now steers while Ctrl+G queues
    await ctx.controller.submitInput('turn settings primary');
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 1 && ctx.controller.store.getState().isStreaming
    );

    ctx.controller.store.draft.setText('enter steers now');
    await ctx.controller.handleKey(mkKey('enter'));
    await waitFor(() => ctx.acp.sentPrompts.length === 2);
    expect(ctx.acp.sentPrompts[1]?.text).toBe('enter steers now');

    ctx.controller.store.draft.setText('ctrl+g queues now');
    await ctx.controller.handleKey(mkKey('g', { ctrl: true }));
    expect(ctx.controller.store.getState().queuedMessages.map(m => m.text)).toEqual([
      'ctrl+g queues now',
    ]);
    expect(ctx.acp.sentPrompts).toHaveLength(2);

    deferredPrompts.get('turn settings primary')?.shift()?.resolve();
    deferredPrompts.get('enter steers now')?.shift()?.resolve();
    await waitFor(() => ctx.acp.sentPrompts.length === 3);
    expect(ctx.acp.sentPrompts[2]?.text).toBe('ctrl+g queues now');
    deferredPrompts.get('ctrl+g queues now')?.shift()?.resolve();
    await waitFor(() => !ctx.controller.store.getState().isStreaming);

    await ctx.shutdown();
  });

  test('agy 1.5.23: --fork uses session/fork when supported, carries over anchor controls, and keeps legacy fallback when unsupported', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    await previewStore.save({
      sessionId: 'sess-fork-source',
      cwd: tmp,
      title: 'Fork Anchor Title',
      titleSource: 'user',
      model: 'gemini-4-carbon',
      thoughtLevel: 'low',
      mode: 'plan',
      preview: [],
    });
    const anchorPath = previewStore.getFilePath('sess-fork-source');

    let forkConfigOptions = DEFAULT_TEST_CONFIG_OPTIONS.map(o => ({ ...o }));
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];

    const ctxFork = await createTestController({
      tmp,
      tag: 'fork-supported',
      previewStore,
      cliArgs: ['--fork', anchorPath],
      forkSessionId: 'sess-forked-1523',
      onRpc: (msg, h) => {
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as {
            sessionId?: string;
            configId?: string;
            value?: string;
          };
          setConfigCalls.push({
            sessionId: String(p.sessionId ?? ''),
            configId: String(p.configId ?? ''),
            value: String(p.value ?? ''),
          });
          forkConfigOptions = forkConfigOptions.map(o =>
            o.id === p.configId ? { ...o, currentValue: p.value ?? o.currentValue } : o,
          );
          h.reply(msg.id, { configOptions: forkConfigOptions });
          return true;
        }
      },
    });
    await ctxFork.boot();

    expect(ctxFork.controller.store.getState().agentInfo?.version).toBe('1.5.23');
    expect(ctxFork.acp.forkCount).toBe(1);
    expect(ctxFork.acp.loadCount).toBe(0);
    expect(ctxFork.acp.newCount).toBe(0);
    expect(ctxFork.acp.forkParams[0]?.['sessionId']).toBe('sess-fork-source');
    expect(setConfigCalls).toEqual([
      { sessionId: 'sess-forked-1523', configId: 'model', value: 'gemini-4-carbon' },
      { sessionId: 'sess-forked-1523', configId: 'thought_level', value: 'low' },
      { sessionId: 'sess-forked-1523', configId: 'mode', value: 'plan' },
    ]);
    expect(ctxFork.controller.store.getState().sessionId).toBe('sess-forked-1523');
    expect(ctxFork.controller.store.getState().sessionTitle).toBe('Fork Anchor Title');
    expect(ctxFork.controller.store.getState().controls.currentModelId).toBe('gemini-4-carbon');
    expect(ctxFork.controller.store.getState().controls.currentThoughtLevel).toBe('low');
    expect(ctxFork.controller.store.getState().controls.currentModeId).toBe('plan');
    expect(ctxFork.controller.store.getState().activeToast?.text).toContain('Forked session');

    await ctxFork.shutdown();

    const ctxLegacy = await createTestController({
      tmp,
      tag: 'fork-legacy',
      previewStore,
      agentVersion: '1.5.20',
      supportsFork: false,
      cliArgs: ['--fork', 'sess-fork-source'],
    });
    await ctxLegacy.boot();

    expect(ctxLegacy.acp.forkCount).toBe(0);
    expect(ctxLegacy.acp.loadCount).toBe(1);
    expect(ctxLegacy.controller.store.getState().sessionId).toBe('sess-fork-source');
    expect(ctxLegacy.controller.store.getState().activeToast?.text).toContain(
      'agy acp does not support independent fork; safely loading original session.',
    );

    await ctxLegacy.shutdown();
  });

  test('agy 1.5.23: active-session -32002 on prompt and config updates cleans stale anchor and shows recovery toast', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });

    const ctx = await createTestController({
      tmp,
      tag: 'active-32002',
      previewStore,
      newSessionId: 'sess-1523-active',
      onPrompt: (_rec, msg, h) => {
        h.replyError(msg.id, -32002, 'Session not found');
        return true;
      },
      onRpc: (msg, h) => {
        if (msg.method === 'session/set_config_option') {
          h.replyError(msg.id, -32002, 'Session not found');
          return true;
        }
      },
    });
    await ctx.boot();

    const anchorPath = previewStore.getFilePath('sess-1523-active');
    await waitFor(() => existsSync(anchorPath));

    await ctx.controller.submitInput('/model gemini-4-carbon');
    await waitFor(() => !existsSync(anchorPath));
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'expired or not found on backend while switching model',
    );
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'Use /new or /resume to continue.',
    );

    await ctx.controller.submitInput('/thought low');
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'expired or not found on backend while updating thought level',
    );

    await ctx.controller.submitInput('/mode plan');
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'expired or not found on backend while switching mode',
    );

    await previewStore.save({
      sessionId: 'sess-1523-active',
      cwd: tmp,
      title: 'Stale Active Anchor',
      preview: [],
    });
    expect(existsSync(anchorPath)).toBe(true);

    await ctx.controller.submitInput('hello after expiry');
    await waitFor(
      () => !ctx.controller.store.getState().isStreaming && !existsSync(anchorPath),
    );
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'expired or not found on backend while sending prompt',
    );
    expect(ctx.controller.store.getState().activeToast?.text).toContain(
      'Use /new or /resume to continue.',
    );

    await ctx.shutdown();
  });

  test('agy 1.5.25: autoReview renders escalated trigger ask text & warning badge and preserves auto-approved meta badge', async () => {
    const tmp = makeTempDir();
    const host = new FakeTernHost();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    let pendingPromptId: string | number | undefined;

    const ctx = await createTestController({
      tmp,
      tag: 'autoreview-ui',
      host,
      previewStore,
      newSessionId: 'sess-1525-ar',
      onPrompt: (_rec, msg, h) => {
        pendingPromptId = msg.id;
        // 1. Auto-approved tool_call carrying _meta.antigravity.autoReview
        h.sendUpdate('sess-1525-ar', {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-auto-ui',
          name: 'write_file',
          kind: 'edit',
          title: 'File note.txt',
          status: 'in_progress',
          _meta: {
            antigravity: {
              autoReview: {
                decision: 'approved',
                mode: 'accept-edits',
              },
            },
          },
        });
        h.sendUpdate('sess-1525-ar', {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-auto-ui',
          status: 'completed',
        });

        // 2. Escalated tool call followed by session/request_permission carrying _meta.antigravity.autoReview
        h.sendUpdate('sess-1525-ar', {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-esc-ui',
          name: 'run_command',
          kind: 'execute',
          title: 'echo probe',
          status: 'in_progress',
        });
        h.send({
          jsonrpc: '2.0',
          id: 'perm-ar-ui',
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-1525-ar',
            toolCall: {
              toolCallId: 'tc-esc-ui',
              name: 'run_command',
              kind: 'execute',
              title: 'echo probe',
              status: 'pending',
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
            _meta: {
              antigravity: {
                autoReview: {
                  decision: 'escalated',
                  mode: 'accept-edits',
                  trigger: { type: 'default_fallback' },
                },
              },
            },
          },
        });
        return true;
      },
      onRpc: (msg, h) => {
        if (msg.id === 'perm-ar-ui' && msg.result) {
          h.sendUpdate('sess-1525-ar', {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-esc-ui',
            status: 'completed',
          });
          h.reply(pendingPromptId, { stopReason: 'end_turn' });
          return true;
        }
      },
    });
    await ctx.boot();

    void ctx.controller.submitInput('trigger autoReview tools');
    await waitFor(() => ctx.controller.store.approvals.hasPending());
    await waitFor(() => host.findWireNodes(n => n.k === 'tool' && n.p?.['status'] === 'ask').length === 1);

    const askTools = host.findWireNodes(n => n.k === 'tool' && n.p?.['status'] === 'ask');
    expect(askTools.length).toBe(1);
    const askNode = askTools[0]!;
    expect((askNode.p?.['ask'] as { text?: string } | undefined)?.text).toBe(
      'Allow echo probe? (escalated from accept-edits: default fallback)',
    );
    const askMeta = askNode.p?.['meta'] as Array<Array<{ t?: string; s?: string }>> | undefined;
    expect(askMeta?.some(spans => spans.some(sp => sp.t === 'escalated · default fallback' && sp.s === 'warning mono'))).toBe(true);

    const autoToolNode = host.findWireNodes(
      n => n.k === 'tool' && n.p?.['title'] === 'File note.txt',
    )[0];
    expect(autoToolNode).toBeDefined();
    const autoMeta = autoToolNode?.p?.['meta'] as Array<Array<{ t?: string; s?: string }>> | undefined;
    expect(autoMeta?.some(spans => spans.some(sp => sp.t === 'auto-approved (accept-edits)' && sp.s === 'muted mono'))).toBe(true);

    host.input.emit('y');
    await waitFor(() => !ctx.controller.store.approvals.hasPending());
    await waitFor(() => !ctx.controller.store.getState().isStreaming);
    await ctx.shutdown();
  });

  test('paste_upload: @image completion & mention emit ACP image blocks, drag/drop paths attach chips, OSC 5522 streams loading state, and large pastes collapse cleanly', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    const promptsSent: Array<Array<Record<string, unknown>>> = [];
    let isRemoteClipboard = false;
    let fallbackClipImg: { data: Uint8Array; mimeType: 'image/png' } | null = null;
    let rawClipText: string | null = null;

    // Create real test PNG (120x80) and text file inside workspace
    const pngBytes = new Uint8Array(32);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const dv = new DataView(pngBytes.buffer);
    dv.setUint32(8, 13, false);
    pngBytes.set([0x49, 0x48, 0x44, 0x52], 12);
    dv.setUint32(16, 120, false);
    dv.setUint32(20, 80, false);
    const pngPath = join(tmp, 'shot.png');
    writeFileSync(pngPath, pngBytes);

    const notePath = join(tmp, 'notes.txt');
    writeFileSync(notePath, 'hello attachment file\n', 'utf8');

    const ctx = await createTestController({
      tmp,
      tag: 'paste-upload',
      host,
      previewStore,
      newSessionId: 'sess-paste-ui',
      controllerOptions: {
        clipboard: {
          readImage: async () => fallbackClipImg,
          readText: async () => rawClipText,
          writeText: async () => true,
          isRemoteSshWithoutDisplay: () => isRemoteClipboard,
          isTerminalLocal: () => !isRemoteClipboard,
        },
      },
      onPrompt: (rec, msg, h) => {
        const rawPrompt = (msg.params as { prompt?: Array<Record<string, unknown>> } | undefined)?.prompt ?? [];
        promptsSent.push(rawPrompt);
        void rec;
        h.reply(msg.id, { stopReason: 'end_turn' });
        return true;
      },
    });
    await ctx.boot();

    // 1. Pasting explicit @shot.png in text emits ACP ImageContentBlock (never resource_link)
    await ctx.controller.submitInput('Inspect @shot.png');
    await waitFor(() => promptsSent.length === 1);
    const firstBlocks = promptsSent[0]!;
    expect(firstBlocks.some(b => b['type'] === 'image' && b['mimeType'] === 'image/png')).toBe(true);
    expect(firstBlocks.some(b => b['type'] === 'resource_link')).toBe(false);

    // 2. Dragging / bracketed-pasting local PNG file path attaches image chip with <image> & dimensions
    await ctx.controller.handleKey({
      name: 'paste',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
      text: `file://${pngPath.replace(/\\/g, '/')}`,
    });
    await waitFor(() => ctx.controller.store.getState().pendingAttachments.length === 1);
    const imgAtt = ctx.controller.store.getState().pendingAttachments[0]!;
    expect(imgAtt.kind).toBe('image');
    expect(imgAtt.width).toBe(120);
    expect(imgAtt.height).toBe(80);
    expect(imgAtt.blobId).toBeDefined();
    expect(ctx.controller.store.draft.text).toBe('');

    const thumbNodes = host.findWireNodes(
      n => n.k === 'image' && n.p?.['blob'] === imgAtt.blobId && n.p?.['w'] === 120,
    );
    expect(thumbNodes.length).toBeGreaterThan(0);

    // Deduplicate when user also writes @shot.png alongside the image chip
    await ctx.controller.submitInput('Explain @shot.png');
    await waitFor(() => promptsSent.length === 2);
    expect(promptsSent[1]!.filter(b => b['type'] === 'image')).toHaveLength(1);
    expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(0);

    // 3. Tern native EditEvent with dropped regular file path removes literal path and attaches file chip
    host.input.emitTspEvent({
      ev: 'edit',
      sf: 'oma',
      id: EDITOR_NODE_ID,
      from: 0,
      to: 0,
      text: notePath,
      cursor: notePath.length,
      len: 0,
    });
    await waitFor(
      () =>
        ctx.controller.store.getState().pendingAttachments.some(a => a.kind === 'file' && a.name === 'notes.txt') &&
        ctx.controller.store.draft.text === '',
    );
    ctx.controller.store.clearAttachments();

    // 4. Local missing PNG path falls back to clipboard image (Win+Shift+S), while SSH missing path warns
    fallbackClipImg = { data: pngBytes, mimeType: 'image/png' };
    await ctx.controller.handleKey({
      name: 'paste',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
      text: join(tmp, 'TempState', 'gone.png'),
    });
    await waitFor(() => ctx.controller.store.getState().pendingAttachments.length === 1);
    ctx.controller.store.clearAttachments();
    fallbackClipImg = null;

    isRemoteClipboard = true;
    await ctx.controller.handleKey({
      name: 'paste',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
      text: '/local/client/gone.png',
    });
    await waitFor(() =>
      Boolean(ctx.controller.store.getState().activeToast?.text.includes('Over SSH this path is local')),
    );

    // 5. OSC 5522 remote image paste shows loading chip (<spinner>+<progress>), blocks submit until DONE, then sends image
    const pngB64 = Buffer.from(pngBytes).toString('base64');
    const pngMimeB64 = Buffer.from('image/png').toString('base64');
    const dotMimeB64 = Buffer.from('.').toString('base64');
    const dotListB64 = Buffer.from('image/png').toString('base64');

    ctx.controller.handleOsc5522Packet('\x1b]5522;type=read:status=OK\x07');
    ctx.controller.handleOsc5522Packet(
      `\x1b]5522;type=read:status=DATA:mime=${dotMimeB64};${dotListB64}\x07`,
    );
    ctx.controller.handleOsc5522Packet('\x1b]5522;type=read:status=DONE\x07');

    await waitFor(() => ctx.controller.store.hasLoadingAttachments());
    expect(host.findWireNodes(n => n.k === 'spinner').length).toBeGreaterThan(0);
    expect(host.findWireNodes(n => n.k === 'progress').length).toBeGreaterThan(0);

    // Start submit while image is still streaming -> waits until DONE lands the bytes
    const submitPromise = ctx.controller.submitInput('from ssh');
    ctx.controller.handleOsc5522Packet(
      `\x1b]5522;type=read:status=DATA:mime=${pngMimeB64};${pngB64}\x07`,
    );
    ctx.controller.handleOsc5522Packet('\x1b]5522;type=read:status=DONE\x07');
    await submitPromise;
    await waitFor(() => promptsSent.length === 3);
    expect(promptsSent[2]!.some(b => b['type'] === 'image' && b['data'] === pngB64)).toBe(true);
    expect(promptsSent[2]!.some(b => b['type'] === 'text' && b['text'] === 'from ssh')).toBe(true);

    // 6. Large paste collapses into chip and expands on submit; Alt+V inserts raw path without auto-attach
    isRemoteClipboard = false;
    const largePaste = Array.from({ length: 12 }, (_, i) => `log-line-${i + 1}`).join('\n');
    await ctx.controller.handleKey({
      name: 'paste',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
      text: largePaste,
    });
    await waitFor(() =>
      ctx.controller.store.getState().pendingAttachments.some(a => a.kind === 'paste' && a.lineCount === 12),
    );

    await ctx.controller.submitInput('Analyze this');
    await waitFor(() => promptsSent.length === 4);
    const fourthText = promptsSent[3]!.find(b => b['type'] === 'text')?.['text'] as string;
    expect(fourthText).toContain('Analyze this');
    expect(fourthText).toContain('log-line-12');

    rawClipText = notePath;
    await ctx.controller.handleKey({
      name: 'v',
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.draft.text).toBe(notePath);
    expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(0);

    await ctx.shutdown();
  });

  test('agy 1.5.28: usageIndicators status bar, unavailable quota overlay, and messageId per-turn fork', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    const ecosystemRunner: ExecCommandFn = async (cmd) => {
      if (cmd[1] === 'usage') {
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
                    description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                    buckets: [
                      {
                        id: 'gemini-5h',
                        name: 'Five Hour Limit Remaining',
                        window: '5h',
                        remaining_fraction: 0.64,
                        reset_time: new Date(Date.now() + 90 * 60_000).toISOString(),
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
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const ctx = await createTestController({
      tmp,
      tag: 'agy-1528-ui',
      host,
      previewStore,
      agentVersion: '1.5.28',
      newSessionId: 'sess-1528-root',
      forkSessionId: 'sess-1528-branch',
      onPrompt: (rec, msg, h) => {
        h.sendUpdate(rec.sessionId, {
          sessionUpdate: 'usage_update',
          used: 420_000,
          size: 1_000_000,
        });
        h.sendUpdate(rec.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'step-7-msg',
          content: { type: 'text', text: 'Branchable reply' },
        });
        h.reply(msg.id, { stopReason: 'end_turn' });
        return true;
      },
      replayUpdates: (sid) =>
        sid === 'sess-1528-branch'
          ? [
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'turn 1' },
              },
              {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'step-7-msg',
                content: { type: 'text', text: 'Branchable reply' },
              },
            ]
          : [],
      controllerOptions: {
        env: { ...process.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: '' },
        agySettingsPath,
        ecosystemRunner,
      },
    });
    await ctx.boot();

    // 1. Complete a turn carrying usage_update + messageId
    await ctx.controller.submitInput('turn 1');
    await waitFor(() => ctx.controller.store.transcript.turns[0]?.status === 'done');
    expect(ctx.controller.store.transcript.turns[0]?.forkMessageId).toBe('step-7-msg');

    // 2. Toggle usageIndicators (`context`, `quota`, `reset`) via /settings and verify status bar + persistence
    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.context',
      value: true,
    });
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.quota',
      value: true,
    });
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.reset',
      value: true,
    });

    await waitFor(() => Boolean(ctx.controller.store.getState().usageQuota));
    await waitFor(() => ctx.controller.store.getState().usageIndicators.length === 3);
    const savedSettings = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as Record<string, unknown>;
    expect(savedSettings['usageIndicators']).toEqual(['context', 'quota', 'reset']);

    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().settings);

    const statusSegs = Array.from(replayWire(host).values()).filter(
      n => n.p['role'] === 'omp.composer.fact',
    );
    const segTexts = statusSegs.map(n =>
      ((n.p['spans'] as Array<{ t?: string }> | undefined) ?? []).map(s => s.t ?? '').join(''),
    );
    expect(segTexts.some(t => t === 'ctx 42%')).toBe(true);
    expect(segTexts.some(t => /^64% · in /.test(t))).toBe(true);

    // 3. Open /usage and confirm unavailable bucket renders without error
    await ctx.controller.submitInput('/usage');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'usage');
    const unavailableNodes = Array.from(replayWire(host).values()).filter(
      n => n.p['role'] === 'oma.usage.unavailable',
    );
    expect(unavailableNodes.length).toBe(1);
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // 4. Trigger per-turn fork from assistant context menu -> sends _meta.jetbrains.air.fork.messageId
    const assistantCols = Array.from(replayWire(host).values()).filter(
      n => n.p['role'] === 'omp.assistant',
    );
    const forkableCol = assistantCols.find(n => Boolean(n.p['actions']));
    expect(forkableCol).toBeDefined();
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: forkableCol!.id,
      act: 'fork-turn',
    });

    await waitFor(() => ctx.controller.store.getState().sessionId === 'sess-1528-branch');
    expect(ctx.acp.forkParams.length).toBe(1);
    expect(ctx.acp.forkParams[0]).toMatchObject({
      sessionId: 'sess-1528-root',
      _meta: {
        jetbrains: {
          air: {
            fork: {
              messageId: 'step-7-msg',
            },
          },
        },
      },
    });

    await ctx.shutdown();
  });
});

describe('Turn dual-row usage telemetry (omp.usage.turn + omp.turn.usage)', () => {
  test('renders omp.usage.turn + omp.turn.usage with foreground tool TTFT/TPS isolation, post-turn calibration, and zh-CN localization', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const baseBrainDir = join(tmp, 'brain');
    const transcriptFile = getTranscriptPath('sess-dual-usage', { baseBrainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    let clock = Date.parse('2026-12-10T18:15:00.000Z');
    let releaseToolFinish!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseToolFinish = resolve;
    });

    const ctx = await createTestController({
      tmp,
      tag: 'dual-usage-live',
      previewStore,
      newSessionId: 'sess-dual-usage',
      config: {
        ...DEFAULT_CONFIG,
        ui: { ...DEFAULT_CONFIG.ui, locale: 'en' },
      },
      onPrompt: (rec, msg, h) => {
        const promptText = JSON.stringify(msg.params?.['prompt'] ?? '');
        if (promptText.includes('Inspect repo')) {
          void (async () => {
            await Bun.sleep(15);
            clock += 200;
            h.sendUpdate(rec.sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Running read...' },
            });
            await Bun.sleep(15);
            clock += 100;
            // Write USER_INPUT + Step 0 PLANNER_RESPONSE before tool finishes to verify live intermediate display
            appendFileSync(
              transcriptFile,
              [
                JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Inspect repo' }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  created_at: '2026-12-10T18:15:00Z',
                  input_tokens: 1_000,
                  cache_read_tokens: 0,
                  output_tokens: 25,
                }),
              ].join('\n') + '\n',
              'utf8',
            );
            h.sendUpdate(rec.sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-fg-read',
              title: 'Read',
              kind: 'read',
              status: 'in_progress',
            });
            await toolGate;
            // Foreground tool executes for 8s (must be excluded from Step 2 TTFT and TPS)
            clock += 8_000;
            h.sendUpdate(rec.sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-fg-read',
              status: 'completed',
              rawOutput: { content: 'ok' },
            });
            await Bun.sleep(15);
            // Step 2 waits 1.5s for TTFT, then finishes 3.0s after tool completion
            clock += 1_500;
            h.sendUpdate(rec.sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Here is the analysis.' },
            });
            await Bun.sleep(15);
            clock += 1_500;
            appendFileSync(
              transcriptFile,
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-12-10T18:15:11Z',
                input_tokens: 62_100,
                cache_read_tokens: 55_600,
                output_tokens: 375,
              }) + '\n',
              'utf8',
            );
            h.reply(msg.id, { stopReason: 'end_turn', usage: { costUsd: 0.19 } });
          })();
          return true;
        }
        void (async () => {
          await Bun.sleep(15);
          clock += 500;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Second localized answer.' },
          });
          await Bun.sleep(15);
          clock += 500;
          h.reply(msg.id, {
            stopReason: 'end_turn',
            usage: { inputTokens: 1_200, cachedInputTokens: 300, outputTokens: 200 },
          });
        })();
        return true;
      },
      controllerOptions: {
        baseBrainDir,
        now: () => clock,
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('Inspect repo');
    // Assert intermediate request row renders immediately while Turn 0 is still streaming Step 0 tool
    await waitFor(() => Boolean(replayWire(ctx.host).get('main.t0-step-usage-0')));
    expect(ctx.controller.store.transcript.turns[0]!.status).toBe('streaming');
    const midNodes = replayWire(ctx.host);
    const midMetrics = midNodes.get('main.t0-step-usage-0.usage.metrics');
    const midMetricsStr = ((midMetrics?.p['spans'] as Array<{ t?: string }> | undefined) ?? [])
      .map(s => s.t ?? '')
      .join('');
    expect(midMetricsStr).toMatch(/^\d{2}:\d{2} · in 1K · out 25 · ttft 200ms$/);
    const midRate = midNodes.get('main.t0-step-usage-0.usage.rate');
    expect(midRate?.p['unit']).toBe('tok/s');
    expect(Number(midRate?.p['value'])).toBeCloseTo(25 / 0.3, 1);

    releaseToolFinish();
    await waitFor(
      () =>
        ctx.controller.store.transcript.turns.length === 1 &&
        ctx.controller.store.transcript.turns[0]!.status === 'done' &&
        Boolean(replayWire(ctx.host).get('main.t0-usage')),
    );

    const nodesAfterCalibrate = replayWire(ctx.host);
    const usageRow = [...nodesAfterCalibrate.values()].find(
      n => n.k === 'row' && n.p['role'] === 'omp.usage.turn',
    );
    expect(usageRow).toBeDefined();
    expect(String(usageRow?.p['title'] ?? '')).toContain('2026-');

    const metricsText = nodesAfterCalibrate.get('main.t0-usage.usage.metrics');
    const spans = (metricsText?.p['spans'] as Array<{ t?: string; s?: string }> | undefined) ?? [];
    const metricsStr = spans.map(s => s.t ?? '').join('');
    expect(metricsStr).toMatch(/^\d{2}:\d{2} · in 62K · out 375 · cache 56K · ttft 1\.5s$/);

    const rateNode = nodesAfterCalibrate.get('main.t0-usage.usage.rate');
    expect(rateNode?.k).toBe('rate');
    expect(rateNode?.p['unit']).toBe('tok/s');
    expect(Number(rateNode?.p['value'])).toBeCloseTo(125, 2);

    const turnUsageText = [...nodesAfterCalibrate.entries()].find(
      ([id]) => id.startsWith('main.t0-') && id.endsWith('.turn-usage.text'),
    )?.[1];
    expect(String(turnUsageText?.p['text'] ?? '')).toBe('11.3s · 119K tok · $0.19 this turn');

    const turnUsageRow = [...nodesAfterCalibrate.entries()].find(
      ([id, n]) => id.startsWith('main.t0-') && n.p['role'] === 'omp.turn.usage',
    )?.[1];
    expect(String(turnUsageRow?.p['title'] ?? '')).toContain(
      'This turn: 11.3s · 119,100 tokens (63,100 in · 55,600 cache · 400 out) · $0.1900 · first token 1.5s',
    );

    // Verify `main.t0-usage` sits immediately after the final `omp.assistant` column in `main`
    const mainChildren: string[] = [];
    for (const op of ctx.host.allOps) {
      if ((op[0] === 'add' || op[0] === 'move') && op[2] === 'main') {
        const existingIdx = mainChildren.indexOf(op[1]);
        if (existingIdx >= 0) mainChildren.splice(existingIdx, 1);
        const beforeIdx = op[3] !== null ? mainChildren.indexOf(op[3]) : -1;
        if (beforeIdx >= 0) mainChildren.splice(beforeIdx, 0, op[1]);
        else mainChildren.push(op[1]);
      } else if (op[0] === 'del') {
        const existingIdx = mainChildren.indexOf(op[1]);
        if (existingIdx >= 0) mainChildren.splice(existingIdx, 1);
      }
    }
    const assistantChildIds = mainChildren.filter(
      id => nodesAfterCalibrate.get(id)?.p['role'] === 'omp.assistant',
    );
    const finalAssistantId = assistantChildIds.at(-1);
    expect(finalAssistantId).toBeDefined();
    const finalAssistantIdx = mainChildren.indexOf(finalAssistantId!);
    expect(mainChildren[finalAssistantIdx + 1]).toBe('main.t0-usage');
    // Intermediate step usage sits directly after `main.t0-tc-fg-read` so Tern folds it on next step
    const toolIdx = mainChildren.indexOf('main.t0-tc-fg-read');
    expect(toolIdx).toBeGreaterThan(-1);
    expect(mainChildren[toolIdx + 1]).toBe('main.t0-step-usage-0');

    // Switch locale to zh-CN and verify localized turn footer
    ctx.controller.store.setLocalePreference('zh-CN');
    await ctx.controller.submitInput('再来一轮');
    await waitFor(
      () =>
        ctx.controller.store.transcript.turns.length >= 2 &&
        ctx.controller.store.transcript.turns[1]!.status === 'done',
    );
    const zhTurnUsageText = [...replayWire(ctx.host).entries()].find(
      ([id]) => id.startsWith('main.t1-') && id.endsWith('.turn-usage.text'),
    )?.[1];
    expect(String(zhTurnUsageText?.p['text'] ?? '')).toBe('1.0s · 1.7K tok 本轮');

    await ctx.shutdown();
  });

  test('/resume backfills token rows from aligned transcript.jsonl without fake TTFT, TPS, or duration', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const baseBrainDir = join(tmp, 'brain');
    const transcriptFile = getTranscriptPath('sess-resume-usage', { baseBrainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Earlier turn' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-10T10:30:00Z',
          input_tokens: 4_900,
          cache_read_tokens: 12_000,
          output_tokens: 350,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const ctx = await createTestController({
      tmp,
      tag: 'resume-usage',
      previewStore,
      cliArgs: ['--resume', 'sess-resume-usage'],
      replayUpdates: () => [
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Earlier turn' } },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Historical answer' },
        },
      ],
      controllerOptions: { baseBrainDir },
    });
    await ctx.boot();

    const nodes = replayWire(ctx.host);
    const metricsNode = nodes.get('main.t0-usage.usage.metrics');
    expect(metricsNode).toBeDefined();
    const metricsStr = (
      (metricsNode?.p['spans'] as Array<{ t?: string }> | undefined) ?? []
    )
      .map(s => s.t ?? '')
      .join('');
    expect(metricsStr).toMatch(/^\d{2}:\d{2} · in 4\.9K · out 350 · cache 12K$/);
    expect(metricsStr).not.toContain('ttft');
    expect(nodes.get('main.t0-usage.usage.rate')).toBeUndefined();

    const turnUsageText = [...nodes.entries()].find(
      ([id]) => id.startsWith('main.t0-') && id.endsWith('.turn-usage.text'),
    )?.[1];
    expect(String(turnUsageText?.p['text'] ?? '')).toBe('17K tok this turn');

    await ctx.shutdown();
  });

  test('anchors single step-usage after parallel tool batch and nests consecutive read steps inside read-group', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const baseBrainDir = join(tmp, 'brain');
    const transcriptFile = getTranscriptPath('sess-multi-step-usage', { baseBrainDir });
    mkdirSync(dirname(transcriptFile), { recursive: true });
    writeFileSync(transcriptFile, '', 'utf8');

    let clock = Date.parse('2026-12-10T19:00:00.000Z');

    const ctx = await createTestController({
      tmp,
      tag: 'multi-step-usage',
      previewStore,
      newSessionId: 'sess-multi-step-usage',
      onPrompt: (rec, msg, h) => {
        void (async () => {
          await Bun.sleep(15);
          // Step 0: 200ms TTFT, 500ms total before emitting 2 parallel bash calls
          clock += 200;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Checking status...' },
          });
          await Bun.sleep(15);
          clock += 300;
          appendFileSync(
            transcriptFile,
            [
              JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Check all' }),
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-12-10T19:00:00Z',
                input_tokens: 1_500,
                cache_read_tokens: 500,
                output_tokens: 50,
              }),
            ].join('\n') + '\n',
            'utf8',
          );
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-b1',
            title: 'Bash',
            kind: 'execute',
            status: 'in_progress',
          });
          await Bun.sleep(15);
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-b2',
            title: 'Bash',
            kind: 'execute',
            status: 'in_progress',
          });
          await Bun.sleep(15);
          clock += 1_000;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-b1',
            status: 'completed',
            rawOutput: { exit_code: 0, output: 'ok1' },
          });
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-b2',
            status: 'completed',
            rawOutput: { exit_code: 0, output: 'ok2' },
          });
          await Bun.sleep(15);

          // Step 1 -> first read (tc-r1)
          clock += 400;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Reading first file' },
          });
          await Bun.sleep(15);
          clock += 600; // 1.0s step duration
          appendFileSync(
            transcriptFile,
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-10T19:00:02Z',
              input_tokens: 2_000,
              cache_read_tokens: 1_000,
              output_tokens: 100,
            }) + '\n',
            'utf8',
          );
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-r1',
            title: 'Read',
            kind: 'read',
            rawInput: { path: 'src/a.ts' },
            status: 'in_progress',
          });
          await Bun.sleep(15);
          clock += 200;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-r1',
            status: 'completed',
            rawOutput: { content: 'file a' },
          });
          await Bun.sleep(15);

          // Step 2 -> second consecutive read (tc-r2), merges with tc-r1 into read-group
          clock += 1_000; // 1.0s step duration without intermediate prose/thought
          appendFileSync(
            transcriptFile,
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-10T19:00:03Z',
              input_tokens: 2_500,
              cache_read_tokens: 2_000,
              output_tokens: 150,
            }) + '\n',
            'utf8',
          );
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-r2',
            title: 'Read',
            kind: 'read',
            rawInput: { path: 'src/b.ts' },
            status: 'in_progress',
          });
          await Bun.sleep(15);
          clock += 200;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-r2',
            status: 'completed',
            rawOutput: { content: 'file b' },
          });
          await Bun.sleep(15);

          // Step 3 -> final answer
          clock += 500;
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Finished inspecting all files.' },
          });
          await Bun.sleep(15);
          clock += 500;
          appendFileSync(
            transcriptFile,
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: '2026-12-10T19:00:05Z',
              input_tokens: 3_000,
              cache_read_tokens: 4_000,
              output_tokens: 200,
            }) + '\n',
            'utf8',
          );
          h.reply(msg.id, { stopReason: 'end_turn' });
        })();
        return true;
      },
      controllerOptions: {
        baseBrainDir,
        now: () => clock,
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('Check all');
    await waitFor(
      () =>
        ctx.controller.store.transcript.turns.length === 1 &&
        ctx.controller.store.transcript.turns[0]!.status === 'done' &&
        Boolean(replayWire(ctx.host).get('main.t0-usage')),
    );

    const nodes = replayWire(ctx.host);
    // Track `main` children order cleanly
    const mainChildren: string[] = [];
    for (const op of ctx.host.allOps) {
      if ((op[0] === 'add' || op[0] === 'move') && op[2] === 'main') {
        const existingIdx = mainChildren.indexOf(op[1]);
        if (existingIdx >= 0) mainChildren.splice(existingIdx, 1);
        const beforeIdx = op[3] !== null ? mainChildren.indexOf(op[3]) : -1;
        if (beforeIdx >= 0) mainChildren.splice(beforeIdx, 0, op[1]);
        else mainChildren.push(op[1]);
      } else if (op[0] === 'del') {
        const existingIdx = mainChildren.indexOf(op[1]);
        if (existingIdx >= 0) mainChildren.splice(existingIdx, 1);
      }
    }

    // Parallel bash batch produces ONE `step-usage-0` right after the 2nd parallel bash call `tc-b2`
    const b2Idx = mainChildren.indexOf('main.t0-tc-b2');
    expect(b2Idx).toBeGreaterThan(-1);
    expect(mainChildren[b2Idx + 1]).toBe('main.t0-step-usage-0');
    expect(nodes.get('main.t0-step-usage-1')).toBeUndefined();
    expect(nodes.get('main.t0-step-usage-2')).toBeUndefined();

    // Consecutive completed reads stay merged in ONE read-group with inline `omp.usage` rows
    const readGroupNode = nodes.get('main.t0-read-group-tc-r1');
    expect(readGroupNode?.k).toBe('tool');
    expect(readGroupNode?.p['role']).toBe('omp.tool.read');

    const inlineUsage1 = nodes.get('main.t0-read-group-tc-r1.items.usage-1');
    const inlineUsage2 = nodes.get('main.t0-read-group-tc-r1.items.usage-2');
    expect(inlineUsage1?.p['role']).toBe('omp.usage');
    expect(inlineUsage2?.p['role']).toBe('omp.usage');
    const text1 = ((inlineUsage1?.p['spans'] as Array<{ t?: string }> | undefined) ?? [])
      .map(s => s.t ?? '')
      .join('');
    const text2 = ((inlineUsage2?.p['spans'] as Array<{ t?: string }> | undefined) ?? [])
      .map(s => s.t ?? '')
      .join('');
    expect(text1).toContain('in 2K · out 100 · cache 1K · ttft 400ms · 100.0 tok/s');
    expect(text2).toContain('in 2.5K · out 150 · cache 2K · 150.0 tok/s');

    await ctx.shutdown();
  });
});

describe('agy 1.5.29 adaptation & UX parity', () => {
  test('renders count-based quota, local HTML <agent-embed>, Alt+C / /copy prompt, and /git f:/-f: filtering', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    const copiedTexts: string[] = [];

    writeFileSync(
      join(tmp, 'static-report.html'),
      '<h1>Daily Report</h1><table><tr><th>Item</th><th>Status</th></tr><tr><td>Build</td><td>Green</td></tr></table>',
      'utf8',
    );
    writeFileSync(
      join(tmp, 'static-report.md'),
      '# Daily Report\n\n| Item | Status |\n| --- | --- |\n| Build | Green |\n',
      'utf8',
    );
    writeFileSync(
      join(tmp, 'interactive-chart.html'),
      '<div><canvas id="c"></canvas><script>console.log(1)</script></div>',
      'utf8',
    );

    const ecosystemRunner: ExecCommandFn = async (cmd) => {
      if (cmd[1] === 'usage') {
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
                      {
                        id: 'gemini-counted',
                        name: 'Image Quota',
                        remaining_amount: 12,
                        reset_time: new Date(Date.now() + 30 * 60_000).toISOString(),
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
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const mockGitExec: GitExecFn = async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { exitCode: 0, stdout: `${tmp}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse') {
        return { exitCode: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'status' && args.includes('--porcelain=v1')) {
        return {
          exitCode: 0,
          stdout: ' M src/app/controller.ts\0 M src/app/updater.ts\0 M test/updater.test.ts\0',
          stderr: '',
        };
      }
      if (args[0] === 'symbolic-ref') {
        return { exitCode: 0, stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'log') {
        return {
          exitCode: 0,
          stdout: 'abc1234\x1fabc1234\x1finit\x1f\x1fDev\x1fdev@test\x1f2026-12-12T00:00:00Z\x1f',
          stderr: '',
        };
      }
      if (args[0] === 'diff' && args.includes('--numstat')) {
        return {
          exitCode: 0,
          stdout:
            '1\t0\tsrc/app/controller.ts\x001\t0\tsrc/app/updater.ts\x001\t0\ttest/updater.test.ts\x00',
          stderr: '',
        };
      }
      if (args[0] === 'diff') {
        const target = args[args.length - 1] ?? 'file';
        return {
          exitCode: 0,
          stdout: `diff --git a/${target} b/${target}\n--- a/${target}\n+++ b/${target}\n@@ -1 +1 @@\n-old\n+new ${target}\n`,
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const ctx = await createTestController({
      tmp,
      cwd: tmp,
      tag: 'agy-1529-parity',
      host,
      previewStore,
      agentVersion: '1.5.29',
      onPrompt: (rec, msg, h) => {
        const raw = JSON.stringify(msg.params?.['prompt'] ?? '');
        if (raw.includes('First prompt')) {
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: [
                'Report output:',
                '<agent-embed src="static-report.html" />',
                '<agent-embed path="interactive-chart.html" title="Perf Chart" />',
              ].join('\n'),
            },
          });
        } else {
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Second reply' },
          });
        }
        h.reply(msg.id, { stopReason: 'end_turn' });
        return true;
      },
      controllerOptions: {
        ecosystemRunner,
        agySettingsPath,
        gitExec: mockGitExec,
        clipboard: {
          readImage: async () => null,
          readText: async () => null,
          writeText: async text => {
            copiedTexts.push(text);
            return true;
          },
          isRemoteSshWithoutDisplay: () => false,
        },
      },
    });
    await ctx.boot();

    // 1. First prompt triggers static & interactive <agent-embed> rendering
    await ctx.controller.submitInput('First prompt');
    await waitFor(() => ctx.controller.store.transcript.turns.length === 1);
    await waitFor(() => !ctx.controller.store.getState().isBusy);

    const mdNodesAfterFirst = Array.from(replayWire(host).values()).filter(n => n.k === 'md');
    const mdCombined = mdNodesAfterFirst.map(n => String(n.p['text'] ?? '')).join('\n');
    expect(mdCombined).toContain('# Daily Report');
    expect(mdCombined).toContain('| Item | Status |');
    expect(mdCombined).toContain('> Interactive widget: [Perf Chart](file://');

    // 2. Enable quota status indicator -> shows `12 left`, and /usage distinguishes amount vs unavailable
    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings !== null);
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.quota',
      value: true,
    });
    await waitFor(() => Boolean(ctx.controller.store.getState().usageQuota));
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().settings);

    const statusFacts = Array.from(replayWire(host).values())
      .filter(n => n.p['role'] === 'omp.composer.fact')
      .map(n => ((n.p['spans'] as Array<{ t?: string }> | undefined) ?? []).map(s => s.t ?? '').join(''));
    expect(statusFacts.some(t => t === '12 left')).toBe(true);

    await ctx.controller.submitInput('/usage');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'usage');
    const usageAmountNodes = Array.from(replayWire(host).values()).filter(
      n => n.p['role'] === 'oma.usage.amount',
    );
    const usageUnavailableNodes = Array.from(replayWire(host).values()).filter(
      n => n.p['role'] === 'oma.usage.unavailable',
    );
    expect(usageAmountNodes.length).toBe(1);
    expect(JSON.stringify(usageAmountNodes[0]?.p)).toContain('12 remaining');
    expect(usageUnavailableNodes.length).toBe(1);

    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // 3. Second prompt + Alt+C & /copy prompt 2 copy exact user prompts with "Copied prompt" toast
    await ctx.controller.submitInput('Second prompt');
    await waitFor(() => ctx.controller.store.transcript.turns.length === 2);
    await waitFor(() => !ctx.controller.store.getState().isBusy);

    await ctx.controller.handleKey({
      name: 'c',
      text: 'c',
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
    });
    await waitFor(() => copiedTexts.length === 1);
    expect(copiedTexts[0]).toBe('Second prompt');
    expect(ctx.controller.store.getState().toasts.some(t => t.text === 'Copied prompt')).toBe(true);

    await ctx.controller.submitInput('/copy prompt 2');
    await waitFor(() => copiedTexts.length === 2);
    expect(copiedTexts[1]).toBe('First prompt');

    // 4. /git overlay `/` filter focus, `f:src/ -f:*updater*` filtering, `Enter` commit, `Esc` clear, `Esc` close
    await ctx.controller.submitInput('/git');
    await waitFor(() => Boolean(ctx.controller.store.getState().gitOverlay && !ctx.controller.store.getState().gitOverlay!.loading));

    await ctx.controller.handleKey({
      name: '/',
      text: '/',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.getState().gitOverlay?.focusedField).toBe('filter');
    expect(ctx.controller.store.getDesiredSurfaceFocus()).toBe(GIT_FILTER_NODE_ID);

    const filterText = 'f:src/ -f:*updater*';
    for (const ch of filterText) {
      await ctx.controller.handleKey({
        name: ch,
        text: ch,
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
    }
    await waitFor(() => ctx.controller.store.getState().gitOverlay?.selectedFileKey === 'unstaged:src/app/controller.ts');
    const filteredWireJson = JSON.stringify(Array.from(replayWire(host).values()));
    expect(filteredWireJson).toContain('1/3');

    await ctx.controller.handleKey({
      name: 'enter',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.getState().gitOverlay?.focusedField).toBeNull();

    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.getState().gitOverlay?.filterQuery).toBe('');
    expect(ctx.controller.store.getState().gitOverlay).not.toBeNull();

    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.getState().gitOverlay).toBeNull();

    await ctx.shutdown();
  });
});

describe('agy 1.5.30 adaptation', () => {
  test('renders ctx <N>% aligned to auto-compact ceiling, informational-only /usage groups, and multi-marketplace plugin toggle disambiguation', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    const pluginCmds: string[][] = [];

    const ecosystemRunner: ExecCommandFn = async (cmd) => {
      if (cmd[1] === 'usage') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Workspace Shared Pool',
                    description: 'Shared pool across workspace users.',
                    buckets: [],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      }
      if (cmd[1] === 'plugin' && cmd[2] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            plugins: [
              { name: 'review', version: '1.0.0', enabled: true, source: 'official' },
              { name: 'review', version: '2.0.0', enabled: true, source: 'internal' },
            ],
          }),
          stderr: '',
        };
      }
      if (cmd[1] === 'plugin') {
        pluginCmds.push([...cmd]);
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const ctx = await createTestController({
      tmp,
      cwd: tmp,
      tag: 'agy-1530-adapt',
      host,
      previewStore,
      agentVersion: '1.5.30',
      onPrompt: (rec, msg, h) => {
        h.sendUpdate(rec.sessionId, {
          sessionUpdate: 'usage_update',
          used: 200_000,
          size: 512_000,
        });
        h.sendUpdate(rec.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Done' },
        });
        h.reply(msg.id, { stopReason: 'end_turn' });
        return true;
      },
      controllerOptions: {
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '400K' },
        ecosystemRunner,
        agySettingsPath,
      },
    });
    await ctx.boot();

    // 1. Trigger a turn with 200k used under 400K auto-compact ceiling, then enable `context` & `quota` indicators
    await ctx.controller.submitInput('Check ceiling');
    await waitFor(() => ctx.controller.store.transcript.turns[0]?.status === 'done');

    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.context',
      value: true,
    });
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.quota',
      value: true,
    });
    await waitFor(() => Boolean(ctx.controller.store.getState().usageQuota));
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().settings);

    const wireNodesAfterSettings = Array.from(replayWire(host).values());
    const factTexts = wireNodesAfterSettings
      .filter(n => n.p['role'] === 'omp.composer.fact')
      .map(n => ((n.p['spans'] as Array<{ t?: string }> | undefined) ?? []).map(s => s.t ?? '').join(''));
    expect(factTexts).toContain('ctx 39%');
    expect(factTexts.some(t => t === 'quota n/a')).toBe(false);
    const ctxSegNode = wireNodesAfterSettings.find(
      n => n.p['role'] === 'omp.composer.fact' && n.id.endsWith('.ctx'),
    );
    expect(String(ctxSegNode?.p['title'] ?? '')).toContain(
      'AGY_CLI_AUTO_COMPACT_OVERRIDE=400K ignored by agy acp',
    );

    // 2. Open /context and confirm meter stays aligned to real 512k ACP window with warning card
    await ctx.controller.submitInput('/context');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'context');
    const ctxWireNodes = replayWire(host);
    const contextMeter = Array.from(ctxWireNodes.values()).find(
      n => n.k === 'meter' && n.id.startsWith('layer.info'),
    );
    expect(JSON.stringify(contextMeter?.p ?? {})).toContain('200k (39%)');
    const ctxWarningCard = ctxWireNodes.get('layer.info.context-body.compaction-warning');
    expect(ctxWarningCard?.p['tone']).toBe('warning');
    const ctxWarningText = JSON.stringify(
      ctxWireNodes.get('layer.info.context-body.compaction-warning.inner.lbl')?.p ?? {},
    );
    expect(ctxWarningText).toContain('400k (78%)');
    expect(ctxWarningText).toContain('agy acp');
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // 3. Open /usage and confirm informational-only group and auto-compact warning render cleanly
    await ctx.controller.submitInput('/usage');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'usage');
    const usageWireNodes = Array.from(replayWire(host).values());
    const infoNodes = usageWireNodes.filter(
      n => n.p['role'] === 'oma.usage.info',
    );
    expect(infoNodes.length).toBe(1);
    expect(JSON.stringify(infoNodes[0]?.p)).toContain('Shared pool across workspace users.');
    expect(JSON.stringify(usageWireNodes)).toContain(
      'AGY_CLI_AUTO_COMPACT_OVERRIDE=400K ignored',
    );
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // 4. Open /plugins with duplicate names across marketplaces and toggle internal entry
    await ctx.controller.submitInput('/plugins');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'plugins' &&
        !ctx.controller.store.getState().picker?.loading &&
        (ctx.controller.store.getState().picker?.plugins?.length ?? 0) === 2,
    );
    await ctx.controller.handleKey({
      name: 'down',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(ctx.controller.store.getState().picker?.selectedId).toBe('review@internal');
    await ctx.controller.handleKey({
      name: 'enter',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => pluginCmds.length === 1);
    expect(pluginCmds[0]?.slice(1)).toEqual(['plugin', 'disable', 'review@internal']);

    await ctx.shutdown();
  });

  test('adapts to agy 1.5.31 orphan interaction cleanup, usage link safety, and server-default model thought levels', async () => {
    const tmp = makeTempDir();
    const host = new TestTernHost();

    let serverModelId = 'gemini-4-neon';
    let serverThought = 'xhigh';
    const setConfigCalls: Array<{ configId: string; value: string }> = [];
    const permissionResponses: Array<{ id: string | number | undefined; result: RequestPermissionResult }> = [];
    const elicitationResponses: Array<{ id: string | number | undefined; result: ElicitationCreateResult }> = [];
    let promptTurn = 0;

    const buildDynamicOptions = (): ConfigOption[] => {
      const thoughtOpts =
        serverModelId === 'claude-opus-5-5'
          ? [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ]
          : [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ];
      return [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: serverModelId,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: serverThought,
          options: thoughtOpts,
        },
        DEFAULT_TEST_CONFIG_OPTIONS[2]!,
      ];
    };

    const ctx = await createTestController({
      tmp,
      host,
      agentVersion: '1.5.31',
      onRpc: (msg, acp) => {
        if (msg.method === 'initialize') {
          acp.reply(msg.id, {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.31' },
            agentCapabilities: { loadSession: true },
          });
          return true;
        }
        if (msg.method === 'session/new') {
          acp.reply(msg.id, {
            sessionId: 'sess-1531',
            configOptions: buildDynamicOptions(),
            _meta: {
              antigravity: {
                tier: { name: 'Free', upgradeUri: 'javascript:alert(1)' },
              },
            },
          });
          return true;
        }
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          if (p.configId && p.value) {
            setConfigCalls.push({ configId: p.configId, value: p.value });
            if (p.configId === 'model') {
              serverModelId = p.value;
              serverThought = p.value === 'claude-opus-5-5' ? 'medium' : 'xhigh';
            } else if (p.configId === 'thought_level') {
              serverThought = p.value;
            }
          }
          acp.reply(msg.id, { configOptions: buildDynamicOptions() });
          return true;
        }
        if (msg.method === 'session/prompt') {
          promptTurn += 1;
          if (promptTurn === 1) {
            acp.send({
              jsonrpc: '2.0',
              id: 'perm-orphan-1',
              method: 'session/request_permission',
              params: {
                sessionId: 'sess-1531',
                toolCall: { toolCallId: 'tc-orphan-1', name: 'run_command', title: 'echo 1' },
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
              },
            });
            acp.send({
              jsonrpc: '2.0',
              id: 'elicit-orphan-1',
              method: 'elicitation/create',
              params: {
                sessionId: 'sess-1531',
                mode: 'form',
                message: 'Pick one',
                requestedSchema: {
                  type: 'object',
                  properties: { choice: { type: 'string', enum: ['A', 'B'] } },
                  required: ['choice'],
                },
              },
            });
            setTimeout(() => {
              acp.replyError(msg.id, -32001, 'Authentication rebind aborted turn');
            }, 30);
            return true;
          }
          acp.send({
            jsonrpc: '2.0',
            id: 'elicit-orphan-2',
            method: 'elicitation/create',
            params: {
              sessionId: 'sess-1531',
              mode: 'form',
              message: 'Pick again',
              requestedSchema: {
                type: 'object',
                properties: { choice: { type: 'string', enum: ['X', 'Y'] } },
                required: ['choice'],
              },
            },
          });
          setTimeout(() => {
            acp.reply(msg.id, { stopReason: 'cancelled' });
          }, 30);
          return true;
        }
        if (msg.id === 'perm-orphan-1' && msg.result) {
          permissionResponses.push({ id: msg.id, result: msg.result as RequestPermissionResult });
          return true;
        }
        if ((msg.id === 'elicit-orphan-1' || msg.id === 'elicit-orphan-2') && msg.result) {
          elicitationResponses.push({ id: msg.id, result: msg.result as ElicitationCreateResult });
          return true;
        }
        return false;
      },
      controllerOptions: {
        ecosystemRunner: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'ERROR',
            command: {
              name: 'usage',
              data: {
                eligibilityMessage:
                  'Verify account at https://accounts.google.com/verify to view quota.',
              },
            },
          }),
          stderr: '',
        }),
      },
    });

    await ctx.boot();
    await waitFor(() => ctx.controller.store.getState().sessionId === 'sess-1531');

    // 1. Server-side prompt failure cleans up pending permission & question card and restores editor focus
    await ctx.controller.submitInput('trigger orphan abort');
    await waitFor(
      () =>
        Boolean(ctx.controller.store.getState().activeQuestion) &&
        ctx.controller.store.approvals.hasPending(),
    );
    await waitFor(
      () =>
        !ctx.controller.store.getState().isStreaming &&
        ctx.controller.store.getState().activeQuestion === null &&
        !ctx.controller.store.approvals.hasPending() &&
        ctx.controller.store.getState().focusMode === 'editor',
    );
    await waitFor(
      () =>
        permissionResponses.some(r => r.id === 'perm-orphan-1') &&
        elicitationResponses.some(r => r.id === 'elicit-orphan-1'),
    );
    expect(permissionResponses.find(r => r.id === 'perm-orphan-1')?.result).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(elicitationResponses.find(r => r.id === 'elicit-orphan-1')?.result).toEqual({
      action: 'cancel',
    });

    // 2. Server-side stopReason: 'cancelled' also cleans up active question card
    await ctx.controller.submitInput('trigger orphan cancel');
    await waitFor(() => Boolean(ctx.controller.store.getState().activeQuestion));
    await waitFor(
      () =>
        !ctx.controller.store.getState().isStreaming &&
        ctx.controller.store.getState().activeQuestion === null &&
        ctx.controller.store.getState().focusMode === 'editor',
    );

    // 3. Switching to Claude honors server-configured default effort ('medium'), shows it in toast,
    // caches per-model effort for future picker highlighting, and never sends thought_level override
    await ctx.controller.submitInput('/model claude-opus-5-5');
    await waitFor(() => ctx.controller.store.getState().controls.currentModelId === 'claude-opus-5-5');
    expect(setConfigCalls).toEqual([{ configId: 'model', value: 'claude-opus-5-5' }]);
    expect(
      ctx.controller.store.getState().toasts.some(t => t.text.includes('claude-opus-5-5 (medium)')),
    ).toBe(true);

    // Switch back to Neon (server default xhigh), then highlight Claude in /model picker -> previews medium!
    await ctx.controller.submitInput('/model gemini-4-neon');
    await waitFor(() => ctx.controller.store.getState().controls.currentModelId === 'gemini-4-neon');
    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    ctx.controller.store.setPickerSelected('claude-opus-5-5');
    const claudePreview = computePickerData(
      ctx.controller.store.getState(),
      ctx.controller.store.getState().picker!,
      [],
    );
    expect(claudePreview.level?.value).toBe('medium');
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => ctx.controller.store.getState().picker === null);

    // 4. /usage preserves eligibility verification https:// link and drops unsafe tier.upgradeUri
    await ctx.controller.submitInput('/usage');
    await waitFor(
      () =>
        ctx.controller.store.getState().infoOverlay?.kind === 'usage' &&
        !ctx.controller.store.getState().infoOverlay?.quotaLoading,
    );
    const wireNodes = Array.from(replayWire(host).values());
    const errorNode = wireNodes.find(n =>
      JSON.stringify(n.p).includes('https://accounts.google.com/verify'),
    );
    expect(errorNode).toBeDefined();
    expect(JSON.stringify(errorNode?.p)).toContain('"href":"https://accounts.google.com/verify"');
    expect(wireNodes.some(n => JSON.stringify(n.p).includes('javascript:alert(1)'))).toBe(false);

    await ctx.shutdown();
  });
});

describe('agy 1.5.32 adaptation', () => {
  test('honors AGY_CLI_AUTO_COMPACT_OVERRIDE natively on 1.5.32, locks admin-disabled MCP servers, and cancels active turn + queue before /logout', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    const agySettingsPath = join(tmp, 'agy-settings.json');
    const mcpToggleCalls: string[][] = [];
    const rpcOrder: string[] = [];
    let pendingPromptMsg: { id: string | number | undefined; sessionId: string } | null = null;
    let promptStep = 0;

    const ecosystemRunner: ExecCommandFn = async (cmd) => {
      if (cmd[1] === 'usage') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'SUCCESS',
            command: {
              name: 'usage',
              data: { groups: [] },
            },
          }),
          stderr: '',
        };
      }
      if (cmd[1] === 'mcp' && cmd[2] === 'list') {
        return {
          exitCode: 0,
          stdout: [
            '- corp-mcp (disabled by admin) - npx -y @corp/mcp',
            '- local-mcp (enabled) - npx -y @local/mcp',
          ].join('\n'),
          stderr: '',
        };
      }
      if (cmd[1] === 'mcp') {
        mcpToggleCalls.push([...cmd]);
        return { exitCode: 0, stdout: 'ok\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const ctx = await createTestController({
      tmp,
      cwd: tmp,
      tag: 'agy-1532-adapt',
      host,
      previewStore,
      agentVersion: '1.5.32',
      onPrompt: (rec, msg, h) => {
        promptStep += 1;
        if (promptStep === 1) {
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'usage_update',
            used: 200_000,
            size: 512_000,
          });
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Aligned on 1.5.32' },
          });
          h.reply(msg.id, { stopReason: 'end_turn' });
          return true;
        }
        pendingPromptMsg = { id: msg.id, sessionId: rec.sessionId };
        h.sendUpdate(rec.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working...' },
        });
        return true;
      },
      onRpc: (msg, h) => {
        if (msg.method === 'session/cancel') {
          rpcOrder.push('session/cancel');
          if (pendingPromptMsg) {
            const p = pendingPromptMsg;
            pendingPromptMsg = null;
            h.reply(p.id, { stopReason: 'cancelled' });
          }
          return true;
        }
        if (msg.method === 'auth/logout') {
          rpcOrder.push('auth/logout');
          h.reply(msg.id, {});
          return true;
        }
      },
      controllerOptions: {
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '400K' },
        ecosystemRunner,
        agySettingsPath,
      },
    });
    await ctx.boot();

    // 1. No ignored-override startup toast on agy >= 1.5.32
    expect(
      ctx.controller.store
        .getState()
        .toasts.some(t => t.text.includes('AGY_CLI_AUTO_COMPACT_OVERRIDE')),
    ).toBe(false);

    await ctx.controller.submitInput('Check 1.5.32 ceiling');
    await waitFor(() => ctx.controller.store.transcript.turns[0]?.status === 'done');

    await ctx.controller.submitInput('/settings interface');
    await waitFor(() => ctx.controller.store.getState().settings?.page === 'interface');
    host.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: 'layer.settings',
      item: 'agy.usageIndicator.context',
      value: true,
    });
    await waitFor(() => ctx.controller.store.getState().usageIndicators.includes('context'));
    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    await waitFor(() => !ctx.controller.store.getState().settings);

    const nodes = replayWire(host);
    const topMeter = nodes.get('dock.composer.context');
    expect(topMeter?.p['label']).toBe('39%');
    expect(topMeter?.p['total']).toBe('512k');
    expect(topMeter?.p['thresholds']).toEqual({ warn: 150_000 / 512_000, bad: 0.9 });
    expect(topMeter?.p['marks']).toEqual([
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
    ]);

    const factTexts = Array.from(nodes.values())
      .filter(n => n.p['role'] === 'omp.composer.fact')
      .map(n => ((n.p['spans'] as Array<{ t?: string }> | undefined) ?? []).map(s => s.t ?? '').join(''));
    expect(factTexts).toContain('ctx 39%');

    // /context keeps real 512k capacity on meter with auto-compact mark, accent override row, and NO ignored warning card
    await ctx.controller.submitInput('/context');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'context');
    const ctxNodes = replayWire(host);
    const contextMeter = ctxNodes.get('layer.info.context-body.meter');
    expect(contextMeter?.p['label']).toBe('200k (39%)');
    expect(contextMeter?.p['total']).toBe('512k');
    expect(contextMeter?.p['marks']).toEqual([
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
    ]);
    expect(ctxNodes.get('layer.info.context-body.compaction-warning')).toBeUndefined();
    expect(ctxNodes.get('layer.info.context-body.compaction')?.p['items']).toEqual([
      {
        k: [{ t: 'Auto-compact', s: 'muted' }],
        v: [
          {
            t: '400k (78%) · override (AGY_CLI_AUTO_COMPACT_OVERRIDE=400K)',
            s: 'accent mono',
          },
        ],
      },
    ]);
    ctx.controller.store.closeInfoOverlay();
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // /model shows override subtitle
    await ctx.controller.submitInput('/model');
    await waitFor(() => ctx.controller.store.getState().picker?.kind === 'model');
    expect(replayWire(host).get('layer.modal')?.p['subtitle']).toBe(
      'Auto-compact: 400k (78%) (override)',
    );
    ctx.controller.store.closePicker();
    await waitFor(() => !ctx.controller.store.getState().picker);

    // /usage shows real 512k capacity alongside 400k auto-compact override row
    await ctx.controller.submitInput('/usage');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'usage');
    const usageJson = JSON.stringify(Array.from(replayWire(host).values()));
    expect(usageJson).toContain('of 512k (39.1%)');
    expect(usageJson).toContain('400k (78%) · override (AGY_CLI_AUTO_COMPACT_OVERRIDE=400K)');
    ctx.controller.store.closeInfoOverlay();
    await waitFor(() => !ctx.controller.store.getState().infoOverlay);

    // 2. /mcp renders `disabled by admin` badge and blocks toggle
    await ctx.controller.submitInput('/mcp');
    await waitFor(
      () =>
        ctx.controller.store.getState().picker?.kind === 'mcp' &&
        !ctx.controller.store.getState().picker?.loading,
    );
    const mcpPicker = ctx.controller.store.getState().picker!;
    const mcpComputed = computePickerData(ctx.controller.store.getState(), mcpPicker, []);
    const corpItem = mcpComputed.items.find(i => i.id === 'corp-mcp');
    expect(corpItem?.badges).toContainEqual({ text: 'disabled by admin', tone: 'warning' });
    const toggleAction = mcpComputed.actions.find(a => a.id === 'toggle');
    expect(toggleAction?.disabled).toBe('Disabled by admin');
    const mcpJson = JSON.stringify(Array.from(replayWire(host).values()));
    expect(mcpJson).toContain('disabled by admin');
    expect(mcpJson).toContain('cannot be toggled locally');
    host.input.emit('\r');
    await Bun.sleep(20);
    expect(mcpToggleCalls).toHaveLength(0);
    ctx.controller.store.closePicker();
    await waitFor(() => !ctx.controller.store.getState().picker);

    // 3. /logout during active streaming turn cancels turn & clears queued input before auth/logout
    await ctx.controller.submitInput('long running prompt');
    await waitFor(() => ctx.controller.store.getState().isStreaming);
    await ctx.controller.submitInput('queued followup');
    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 1);

    await ctx.controller.submitInput('/logout');
    await waitFor(() => ctx.controller.store.getState().infoOverlay?.kind === 'logout_confirm');
    host.input.emit('\r');
    await waitFor(() => ctx.controller.store.getState().authRequired !== null);

    expect(rpcOrder).toEqual(['session/cancel', 'auth/logout']);
    expect(ctx.controller.store.getState().queuedMessages).toHaveLength(0);
    expect(ctx.controller.store.getState().isStreaming).toBe(false);

    await ctx.shutdown();
  });
});

describe('omp.composer.context 1:1 parity', () => {
  test('buildContextMeterModel matches omp thresholds, marks, parts, compaction suffix, and tooltips', () => {
    expect(computeContextThresholds(1_000_000)).toEqual({ warn: 0.15, bad: 0.5 });
    expect(computeContextThresholds(512_000)).toEqual({ warn: 150_000 / 512_000, bad: 0.9 });
    expect(computeContextThresholds(200_000)).toEqual({ warn: 0.5, bad: 0.9 });

    const model512 = buildContextMeterModel({
      usage: { used: 200_000, size: 512_000, percent: 39 },
      locale: 'en',
      autoCompactOverrideRaw: '400K',
      acpAutoCompactSupported: true,
      compactionCount: 2,
      speculationPercent: 65,
      speculationState: 'running',
      pendingCompaction: { queuedId: 'q1', targetTokens: 350_000, reason: 'queued-command' },
    });

    expect(model512.label).toBe('39%');
    expect(model512.value).toBeCloseTo(200_000 / 512_000, 6);
    expect(model512.total).toEqual([{ t: '512k' }, { t: ' ×2', s: 'dim' }]);
    expect(model512.marks).toEqual([
      {
        at: 0.65,
        icon: 'speculation',
        title: 'Compaction summary starts at 65%',
        tone: 'accent',
      },
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
      {
        at: 350_000 / 512_000,
        icon: 'shrink',
        tone: 'accent',
        title: 'Compaction pending on send (/compact) · click to cancel',
        act: CONTEXT_CANCEL_COMPACTION_ACT,
      },
    ]);
    expect(model512.title).toBe(
      [
        'Context 39% used',
        '200k of 512k tokens',
        'Compacted 2 times',
        'Auto-compact at 78% (400k · 400K)',
        'Compaction pending on send (/compact) · click shrink mark to cancel',
      ].join('\n'),
    );

    const modelZhWarning = buildContextMeterModel({
      usage: { used: 420_000, size: 512_000, percent: 82 },
      locale: 'zh-CN',
      autoCompactOverrideRaw: '400K',
      acpAutoCompactSupported: false,
      compactionCount: 1,
      speculationPercent: 60,
      speculationState: 'idle',
    });
    expect(modelZhWarning.total).toEqual([{ t: '512k' }, { t: ' ×1', s: 'dim' }]);
    expect(modelZhWarning.parts).toEqual([
      { value: 0.6 },
      { value: 420_000 / 512_000 - 0.6, token: 'accent' },
    ]);
    expect(modelZhWarning.marks?.[1]).toEqual({
      at: 400_000 / 512_000,
      icon: 'compaction',
      tone: 'warning',
      title: 'AGY_CLI_AUTO_COMPACT_OVERRIDE=400K（78% · 400k）在 agy acp (< 1.5.32) 中未生效',
    });
    expect(modelZhWarning.title).toContain('上下文已使用 82%\n420k / 512k tokens\n已压缩 1 次');

    const modelActiveHatch = buildContextMeterModel({
      usage: { used: 320_000, size: 512_000, percent: 62.5 },
      locale: 'en',
      acpAutoCompactSupported: true,
      isCompacting: true,
    });
    expect(modelActiveHatch.parts).toEqual([{ value: 320_000 / 512_000, hatch: true }]);
    expect(modelActiveHatch.marks).toEqual([
      {
        at: 320_000 / 512_000,
        icon: 'shrink',
        tone: 'accent',
        title: 'Compacting context…',
      },
    ]);
  });

  test('controller renders clickable shrink mark for queued /compact, hatched active compaction, and ×N suffix after completion', async () => {
    const tmp = makeTempDir();
    const previewStore = new PreviewStore({ sessionsDir: join(tmp, 'sessions') });
    const host = new FakeTernHost();
    let pendingTurn1: { id: string | number | undefined; sessionId: string } | null = null;

    const ctx = await createTestController({
      tmp,
      cwd: tmp,
      tag: 'ctx-meter-parity',
      host,
      previewStore,
      agentVersion: '1.5.32',
      onPrompt: (rec, msg, h) => {
        if (rec.text === 'first turn') {
          pendingTurn1 = { id: msg.id, sessionId: rec.sessionId };
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'usage_update',
            used: 200_000,
            size: 512_000,
          });
          h.sendUpdate(rec.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Working…' },
          });
          return true;
        }
        return false;
      },
      controllerOptions: {
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '400K' },
      },
    });
    await ctx.boot();

    await ctx.controller.submitInput('first turn');
    await waitFor(
      () =>
        ctx.controller.store.getState().isStreaming &&
        ctx.controller.store.getState().usage?.used === 200_000,
    );

    // Queue `/compact` while turn 1 is streaming
    await ctx.controller.submitInput('/compact focus on plan', { mode: 'queue' });
    await waitFor(
      () =>
        ctx.controller.store.getState().queuedMessages.length === 1 &&
        replayWire(host).get('dock.composer.context')?.p['label'] === '39%' &&
        (replayWire(host).get('dock.composer.context')?.p['marks'] as unknown[] | undefined)
          ?.length === 2,
    );

    const queuedMeter = replayWire(host).get('dock.composer.context');
    expect(queuedMeter?.p['label']).toBe('39%');
    expect(queuedMeter?.p['total']).toBe('512k');
    expect(queuedMeter?.p['marks']).toEqual([
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
      {
        at: 200_000 / 512_000,
        icon: 'shrink',
        tone: 'accent',
        title: 'Compaction pending on send (/compact) · click to cancel',
        act: CONTEXT_CANCEL_COMPACTION_ACT,
      },
    ]);

    // Clicking the shrink mark (`act: context.cancelCompaction`) cancels the queued /compact item
    host.input.emitTspEvent({
      ev: 'action',
      sf: 'oma',
      id: 'dock.composer.context',
      act: CONTEXT_CANCEL_COMPACTION_ACT,
    });
    await waitFor(() => ctx.controller.store.getState().queuedMessages.length === 0);

    const afterCancelMeter = replayWire(host).get('dock.composer.context');
    expect(afterCancelMeter?.p['marks']).toEqual([
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
    ]);

    // Active compaction renders shrink mark + hatched parts
    ctx.acp.sendUpdate(pendingTurn1!.sessionId, {
      sessionUpdate: 'compaction_update',
      status: 'running',
      content: { type: 'text', text: 'Compacting conversation history...' },
    });
    await waitFor(
      () =>
        (replayWire(host).get('dock.composer.context')?.p['parts'] as unknown[] | undefined)
          ?.length === 1,
    );
    const compactingMeter = replayWire(host).get('dock.composer.context');
    expect(compactingMeter?.p['parts']).toEqual([{ value: 200_000 / 512_000, hatch: true }]);
    expect(compactingMeter?.p['marks']).toEqual([
      {
        at: 400_000 / 512_000,
        icon: 'compaction',
        title: 'Auto-compact at 78% (400k)',
      },
      {
        at: 200_000 / 512_000,
        icon: 'shrink',
        tone: 'accent',
        title: 'Compacting context…',
      },
    ]);

    // Completing compaction adds dimmed ` ×1` suffix on `total` and `Compacted once` in tooltip
    ctx.acp.sendUpdate(pendingTurn1!.sessionId, {
      sessionUpdate: 'compaction_update',
      status: 'done',
      content: { type: 'text', text: 'Context compacted' },
    });
    await waitFor(() =>
      Array.isArray(replayWire(host).get('dock.composer.context')?.p['total']),
    );
    const compactedMeter = replayWire(host).get('dock.composer.context');
    expect(compactedMeter?.p['total']).toEqual([{ t: '512k' }, { t: ' ×1', s: 'dim' }]);
    expect(compactedMeter?.p['parts']).toBeUndefined();
    expect(String(compactedMeter?.p['title'] ?? '')).toContain('Compacted once');

    ctx.acp.reply(pendingTurn1!.id, { stopReason: 'end_turn' });
    await ctx.shutdown();
  });
});
