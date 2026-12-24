import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FULL_THOUGHT_LEVELS,
  resolveAgyModelValue,
  resolveSavedAgyModel,
  resolveThoughtLevelsForModel,
} from '../src/acp/model';
import { classifyAgyNotice } from '../src/acp/notices';
import {
  buildAirForkMeta,
  computeForkFingerprint,
  extractToolExitCode,
  parseAcpQuotaStatus,
} from '../src/acp/protocol';
import { resolveAgyAppDataDir, resolveAgyGeminiDir } from '../src/config/agy_settings';
import {
  convertAcpQuotaStatusToSnapshot,
  supportsAgyUsageJson,
} from '../src/ecosystem/cli';
import {
  classifyChildProgress,
  queryChildConversations,
  verifySubagentLaunch,
} from '../src/state/agy_subagent_db';
import {
  extractTokenFields,
  readHistoricalTranscriptLines,
  resolveTranscriptReadPaths,
} from '../src/state/session_metrics';
import {
  cleanRunCommandOutput,
  TranscriptStore,
  unwrapCallMcpToolFields,
} from '../src/state/transcript';
import {
  encodeOsc1337TernAcpSession,
  encodeOsc7501,
  encodeOsc7577Clear,
  encodeOsc7577Resume,
} from '../src/termio/osc';
import { decodeEvent, TERMINAL_FEATURES } from '../vendor/tern/src/wire';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('0.6.0 agy adaptation regression suite', () => {
  test('ANTIGRAVITY_GEMINI_DIR overrides default .gemini paths', () => {
    const custom = makeTempDir('oma-custom-gemini-');
    expect(resolveAgyGeminiDir({ env: { ANTIGRAVITY_GEMINI_DIR: custom } })).toBe(custom);
    expect(resolveAgyAppDataDir({ env: { ANTIGRAVITY_GEMINI_DIR: custom } })).toBe(
      path.join(custom, 'antigravity-cli'),
    );
    // Explicit homeDir beats ambient env var for deterministic tests
    expect(
      resolveAgyGeminiDir({ homeDir: '/tmp/fake-home', env: { ANTIGRAVITY_GEMINI_DIR: custom } }),
    ).toBe('/tmp/fake-home/.gemini');
  });

  test('gemini-helium exposes 5 thought levels including minimal', () => {
    expect(DEFAULT_FULL_THOUGHT_LEVELS.map((c) => c.value)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    const levels = resolveThoughtLevelsForModel('gemini-helium', {
      currentModelId: 'gemini-4-neon',
      supportsThoughtLevel: true,
      availableThoughtLevels: [],
    });
    expect(levels.map((c) => c.value)).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh']);
  });

  test('resolveSavedAgyModel handles exact Orchestrator and effort-split strings', () => {
    const models = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ];
    const efforts = [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ];
    expect(resolveSavedAgyModel('Orchestrator (Neon)', models, efforts)).toEqual({
      modelId: 'gemini-pro-orchestrator-neon',
    });
    expect(resolveSavedAgyModel('Gemini 4 Neon (XHigh)', models, efforts)).toEqual({
      modelId: 'gemini-4-neon',
      thoughtLevel: 'xhigh',
    });
    expect(resolveSavedAgyModel('4 Neon (High)', models, efforts)).toEqual({
      modelId: 'gemini-4-neon',
      thoughtLevel: 'high',
    });
  });

  test('resolveAgyModelValue maps effort-suffixed model IDs when thought_level option is absent', () => {
    const advertised = ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'];
    expect(resolveAgyModelValue('gemini-4-hydrogen', 'high', advertised, false)).toBe(
      'gemini-4-hydrogen-high',
    );
    expect(resolveAgyModelValue('gemini-4-hydrogen', 'high', advertised, true)).toBe(
      'gemini-4-hydrogen',
    );
  });

  test('extractTokenFields supports cachedReadTokens, cachedWriteTokens, thoughtTokens', () => {
    expect(
      extractTokenFields({
        inputTokens: 100,
        cachedReadTokens: 400,
        cachedWriteTokens: 50,
        thoughtTokens: 30,
        outputTokens: 20,
      }),
    ).toEqual({ input: 100, cacheRead: 400, cacheWrite: 50, thought: 30, output: 20 });
  });

  test('classifyAgyNotice classifies retry, quota exhausted, unknown model, and final error', () => {
    expect(
      classifyAgyNotice('⚠ API error (attempt 3): RESOURCE_EXHAUSTED (code 429): quota exceeded'),
    ).toMatchObject({ kind: 'retry', attempt: 3, isQuotaExhausted: true });
    expect(
      classifyAgyNotice('⚠ Individual quota reached. Resets in 2h30m.'),
    ).toMatchObject({ kind: 'quota_exhausted', resetHint: '2h30m' });
    expect(classifyAgyNotice('Unknown model ID: gemini-9-ultra')).toMatchObject({
      kind: 'unknown_model',
      modelId: 'gemini-9-ultra',
    });
    expect(classifyAgyNotice('⚠ Connection reset by peer')).toMatchObject({
      kind: 'final_error',
      detail: 'Connection reset by peer',
    });
  });

  test('call_mcp_tool unwrapping, run_command cleanup, and exit_code -1 handling', () => {
    expect(
      unwrapCallMcpToolFields('call_mcp_tool', {
        ServerName: 'onessh',
        ToolName: 'exec',
        Arguments: '{"cmd":"ls"}',
      }, undefined),
    ).toEqual({
      canonicalName: 'mcp__onessh__exec',
      unwrappedArgs: { cmd: 'ls' },
    });
    expect(cleanRunCommandOutput('Command output:\nNo output from the command.\n')).toBe('');
    expect(cleanRunCommandOutput('Command output:\nhello\n')).toBe('hello\n');
    expect(extractToolExitCode({ exit_code: -1 })).toBeUndefined();
    expect(extractToolExitCode({ exit_code: 2 })).toBe(2);
  });

  test('AIR fork meta, computeForkPointMeta, and computeRewindPlan', () => {
    const fp = computeForkFingerprint('abc');
    expect(fp).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(buildAirForkMeta('msg-1', fp, 2)).toEqual({
      jetbrains: {
        air: {
          fork: { version: 1, messageId: 'msg-1', messageFingerprint: fp, messageOccurrence: 2 },
        },
      },
    });

    const store = new TranscriptStore({ now: () => 1000 });
    store.beginUserTurn('first prompt');
    store.applySessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'reply 1' },
    });
    store.finishActiveTurn('end_turn', 'done');
    store.beginUserTurn('second prompt');
    store.applySessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm2',
      content: { type: 'text', text: 'reply 1' },
    });
    store.finishActiveTurn('end_turn', 'done');

    const meta = store.computeForkPointMeta();
    expect(meta).toMatchObject({ turnIndex: 1, messageId: 'm2', messageOccurrence: 2 });
    expect(store.computeRewindPlan(2, true)).toMatchObject({
      kind: 'at',
      messageId: 'm1',
      promptText: 'second prompt',
    });
    expect(store.computeRewindPlan(2, false)).toMatchObject({
      kind: 'with_context',
      promptText: 'second prompt',
    });
  });

  test('agy_subagent_db queries SQLite read-only, guards symlinks, and classifies progress', () => {
    const appData = makeTempDir('oma-subdb-');
    const parent = '00000000-0000-0000-0000-000000000001';
    const child = '00000000-0000-0000-0000-000000000002';

    const db = new Database(path.join(appData, 'conversation_summaries.db'));
    db.exec(
      'CREATE TABLE conversation_summaries(conversation_id TEXT, parent_conversation_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER)',
    );
    db.run(
      'INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, 0, 1)',
      [child, parent, 'CASCADE_RUN_STATUS_IDLE'],
    );
    db.close();

    const rows = queryChildConversations(appData, parent);
    expect(rows).toEqual([
      { conversationId: child, status: 'CASCADE_RUN_STATUS_IDLE', notFullyIdle: false, killed: true },
    ]);

    const msgDir = path.join(appData, 'brain', child, '.system_generated', 'messages');
    mkdirSync(msgDir, { recursive: true });
    writeFileSync(
      path.join(msgDir, 'launch.json'),
      JSON.stringify({
        recipient: child,
        sourceMetadata: { tool: { conversationId: parent, toolCall: { name: 'invoke_subagent', id: 'tc-9' } } },
      }),
    );
    expect(verifySubagentLaunch(appData, parent, child)).toBe('tc-9');

    // Symlinked messages directory must be rejected
    if (process.platform !== 'win32') {
      const evil = makeTempDir('oma-evil-');
      const symChild = '00000000-0000-0000-0000-000000000003';
      const parentDir = path.join(appData, 'brain', symChild, '.system_generated');
      mkdirSync(parentDir, { recursive: true });
      symlinkSync(evil, path.join(parentDir, 'messages'));
      expect(verifySubagentLaunch(appData, parent, symChild)).toBeNull();
    }

    // Recovery after failed tool call followed by final DONE reply => completed
    expect(
      classifyChildProgress(
        [
          { type: 'SYSTEM_MESSAGE', status: 'DONE' },
          { type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }] },
          { type: 'GENERIC', status: 'ERROR' },
          { type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] },
        ],
        'CASCADE_RUN_STATUS_IDLE',
        false,
        true,
      ),
    ).toBe('completed');
    // Stopped before replying => cancelled
    expect(
      classifyChildProgress([{ type: 'SYSTEM_MESSAGE', status: 'DONE' }], 'CASCADE_RUN_STATUS_IDLE', false, true),
    ).toBe('cancelled');
  });

  test('resolveTranscriptReadPaths orders rolled chunks and falls back to transcript_full.jsonl', () => {
    const brainDir = makeTempDir('oma-chunks-');
    const sid = 'sess-chunk';
    const logsDir = path.join(brainDir, sid, '.system_generated', 'logs');
    const chunkDir = path.join(logsDir, 'chunks', 'transcript_full');
    mkdirSync(chunkDir, { recursive: true });
    writeFileSync(path.join(chunkDir, '00000002.jsonl'), '{"step_index":3,"type":"USER_INPUT"}\n');
    writeFileSync(path.join(chunkDir, '00000001.jsonl'), '{"step_index":1,"type":"USER_INPUT"}\n');
    writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), '{"step_index":2,"type":"PLANNER_RESPONSE"}\n');

    const paths = resolveTranscriptReadPaths(sid, { baseBrainDir: brainDir });
    expect(paths.map((p) => path.basename(p))).toEqual([
      '00000001.jsonl',
      '00000002.jsonl',
      'transcript_full.jsonl',
    ]);
    const lines = readHistoricalTranscriptLines(sid, { baseBrainDir: brainDir });
    expect(lines.map((l) => l['step_index'])).toEqual([1, 2, 3]);
  });

  test('supportsAgyUsageJson and convertAcpQuotaStatusToSnapshot', () => {
    expect(supportsAgyUsageJson('1.6.0')).toBe(false);
    expect(supportsAgyUsageJson('1.6.1')).toBe(true);
    expect(supportsAgyUsageJson('v1.6.2')).toBe(true);
    expect(supportsAgyUsageJson('1.6.1-rc.1')).toBe(false);

    const parsed = parseAcpQuotaStatus({
      pools: [
        {
          poolId: 'plan',
          label: 'Plan usage',
          meters: [
            { meterId: 'five_hour', label: '5h', usedPercent: 25, window: 'PT5H', resetsAt: 1_797_861_600 },
            { meterId: 'seven_day', label: 'weekly', usedPercent: 10, window: 'P7D' },
          ],
        },
      ],
    });
    expect(parsed).not.toBeNull();
    const snap = convertAcpQuotaStatusToSnapshot(parsed!, 123);
    expect(snap?.groups[0]?.buckets).toMatchObject([
      { window: '5h', remainingPercent: 75 },
      { window: '7d', remainingPercent: 90 },
    ]);
  });

  test('OSC 7501 model/tokens, OSC 7577 signing, OSC 1337 tern_acp_session, and vendor/tern InputEvent + locale', () => {
    expect(
      encodeOsc7501({ state: 'working', title: 'Task', model: 'Claude Opus 4.5', tokens: 12000 }),
    ).toBe('\x1b]7501;state=working:title=Task:model=Claude-Opus-4.5:tokens=12000\x1b\\');
    expect(
      encodeOsc7501({ state: 'idle', model: 'Gemini 4 Neon', tokens: 12000 }),
    ).toBe('\x1b]7501;state=idle:model=Gemini-4-Neon\x1b\\');

    const resumeSeq = encodeOsc7577Resume({
      pid: 42,
      timeSec: 1700000000,
      exe: '/usr/local/bin/oma',
      sessionId: 'sess-1',
      cwd: '/work/repo',
      token: 'secret',
    });
    expect(resumeSeq).toContain('\x1b]7577;pid=42:time=1700000000:argv=');
    expect(resumeSeq).toContain(':cwd=');
    expect(resumeSeq).toContain(':mac=');

    const clearSeq = encodeOsc7577Clear({ pid: 42, timeSec: 1700000000, token: 'secret' });
    expect(clearSeq).toContain('\x1b]7577;pid=42:time=1700000000:clear=1:mac=');
    expect(encodeOsc1337TernAcpSession('sess-1')).toBe(
      `\x1b]1337;SetUserVar=tern_acp_session=${Buffer.from('agy:sess-1').toString('base64')}\x07`,
    );

    expect(TERMINAL_FEATURES).toContain('window');
    expect(TERMINAL_FEATURES).toContain('picker-tap');
    expect(TERMINAL_FEATURES).toContain('inline');
    expect(decodeEvent({ ev: 'input', sf: 'oma', id: 'f1', value: 'hi' })).toMatchObject({
      ev: 'input',
      sf: 'oma',
      id: 'f1',
      value: 'hi',
    });
    expect(decodeEvent({ ev: 'locale', locale: 'zh-CN' })).toMatchObject({
      ev: 'locale',
      locale: 'zh-CN',
    });
  });
});
