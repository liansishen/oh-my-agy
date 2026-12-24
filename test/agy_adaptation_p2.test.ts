import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { AcpClient } from '../src/acp/client';
import { filterMcpServers } from '../src/acp/protocol';
import {
  installManagedAgyBinary,
  resolveAgyPlatformKey,
  runAgyBinaryCommand,
  validateAgyReleaseManifest,
  verifySha512Hex,
} from '../src/ecosystem/agy_binary';
import {
  checkUnseenAgyNews,
  formatAgyReleaseNotesMarkdown,
  loadAgyReleaseNotes,
  parseAgyChangelog,
} from '../src/ecosystem/agy_news';
import {
  decodeSummaryHidden,
  decodeTrajectoryMetadataHidden,
  isTrajectoryHidden,
  querySessionVisibilityIndex,
  readAnnotationTitle,
} from '../src/state/agy_subagent_db';
import { formatMultimodalReadDetail, loadSubagentTranscriptTurns } from '../src/state/subagent_watcher';
import {
  buildSnippetDiffsFromEditInput,
  extractWriteContentFromInput,
  mapToolDisplayMeta,
  type ToolCallItem,
} from '../src/state/transcript';
import { resolveStreamingWorkingPhase } from '../src/ui/ComposerView';
import { parseReadToolOutput, resolveEffectiveToolDiffs } from '../src/ui/TranscriptView';

const tempDirs: string[] = [];
function makeTmp(prefix = 'oma-p2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Minimal protobuf encoding helpers for testing #27
function encVarint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}
function encTag(fieldNo: number, wireType: number): number[] {
  return encVarint((fieldNo << 3) | wireType);
}
function encBytes(fieldNo: number, payload: Uint8Array | number[]): number[] {
  return [...encTag(fieldNo, 2), ...encVarint(payload.length), ...payload];
}
function encString(fieldNo: number, text: string): number[] {
  return encBytes(fieldNo, Buffer.from(text, 'utf8'));
}
function encVarintField(fieldNo: number, val: number): number[] {
  return [...encTag(fieldNo, 0), ...encVarint(val)];
}

describe('P2 agy adaptations', () => {
  test('#3 filterMcpServers and AcpClient capability gating', () => {
    const servers = [
      { name: 'local-stdio', type: 'stdio', command: 'node' },
      { name: 'implicit-stdio', command: 'python' },
      { name: 'oma_todo', type: 'http', url: 'http://127.0.0.1:9999/mcp' },
      { name: 'remote-sse', type: 'sse', url: 'https://example.com/sse' },
      { name: 'weird', type: 'grpc', url: 'grpc://example.com' },
    ];
    expect(filterMcpServers(servers, { http: false, sse: false })).toEqual({
      kept: [
        { name: 'local-stdio', type: 'stdio', command: 'node' },
        { name: 'implicit-stdio', command: 'python' },
      ],
      skipped: ['oma_todo', 'remote-sse', 'weird'],
    });
    expect(filterMcpServers(servers, { http: true, sse: true }).kept.map(s => s.name)).toEqual([
      'local-stdio',
      'implicit-stdio',
      'oma_todo',
      'remote-sse',
    ]);

    const client = new AcpClient();
    // Uninitialized client (no declared mcpCapabilities) passes through unfiltered for legacy compat
    expect(client.filterMcpServersByCapabilities(servers).skipped).toEqual([]);
    // Explicit mcpCapabilities.http = false skips HTTP MCP
    (client as unknown as { lastInitializeResult: unknown }).lastInitializeResult = {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: false, sse: false } },
    };
    expect(client.hasDeclaredMcpCapabilities).toBe(true);
    expect(client.filterMcpServersByCapabilities(servers).skipped).toEqual([
      'oma_todo',
      'remote-sse',
      'weird',
    ]);
  });

  test('#7 AcpClient.setCwd updates active working directory', () => {
    const client = new AcpClient({ cwd: '/tmp/start' });
    expect(client.cwd).toBe('/tmp/start');
    client.setCwd('/tmp/moved');
    expect(client.cwd).toBe('/tmp/moved');
  });

  test('#15 edit_file pre-diff and write_file standalone shape', () => {
    expect(mapToolDisplayMeta('edit', 'write_file')).toEqual({
      displayName: 'write',
      targetKind: 'path',
    });
    expect(mapToolDisplayMeta('edit', 'edit_file')).toEqual({
      displayName: 'edit',
      targetKind: 'path',
    });
    expect(
      extractWriteContentFromInput({ Content: 'line 1\nline 2\n', Path: '/work/notes.txt' }),
    ).toBe('line 1\nline 2\n');

    const singleDiffs = buildSnippetDiffsFromEditInput({
      target: 'src/a.ts',
      rawInput: { Path: 'src/a.ts', Target: 'const a = 1;', Replacement: 'const a = 2;' },
    });
    expect(singleDiffs).toEqual([
      { path: 'src/a.ts', oldText: 'const a = 1;', newText: 'const a = 2;', isSnippet: true },
    ]);

    const multiDiffs = buildSnippetDiffsFromEditInput({
      rawInput: {
        Path: 'src/main.rs',
        Edits: [
          { Target: 'let b = 2;', Replacement: 'let b = 20;' },
          { Target: 'a + b', Replacement: 'a * b' },
        ],
      },
    });
    expect(multiDiffs.length).toBe(2);
    expect(multiDiffs.every(d => d.path === 'src/main.rs' && d.isSnippet === true)).toBe(true);

    const mockEditTool = {
      toolCallId: 'tc-e',
      acpStatus: 'in_progress',
      status: 'running',
      displayName: 'edit',
      targetKind: 'path',
      target: 'src/main.rs',
      title: 'Edit',
      rawInput: { Path: 'src/main.rs', Target: 'old', Replacement: 'new' },
      outputText: '',
      diffs: [],
      locations: [],
      startedAt: 0,
      collapsed: false,
      userToggled: false,
    } as unknown as ToolCallItem;
    expect(resolveEffectiveToolDiffs(mockEditTool)).toHaveLength(1);
  });

  test('#16 read_file Step Id, CLEARED, unasked truncation notice, and multimodal range', () => {
    const withStepId = [
      'Step Id: 42',
      'Created At: 2026-12-24T00:00:00Z',
      'Completed At: 2026-12-24T00:00:01Z',
      'Showing lines 1-2 of 100',
      '1: const a = 1;',
      '2: const b = 2;',
      '',
    ].join('\n');
    const unasked = parseReadToolOutput(withStepId);
    expect(unasked.codeText).toBe('const a = 1;\nconst b = 2;');
    expect(unasked.startLine).toBe(1);
    expect(unasked.lineCount).toBe(2);
    expect(unasked.totalLines).toBe(100);
    expect(unasked.truncationNotice).toBe('Showing lines 1-2 of 100');

    const asked = parseReadToolOutput(withStepId, { StartLine: 1, EndLine: 2 });
    expect(asked.truncationNotice).toBeUndefined();

    const cleared = parseReadToolOutput('Step Id: 7\nCreated At: 2026\nCLEARED\n');
    expect(cleared.cleared).toBe(true);
    expect(cleared.codeText).toBe('');
    expect(cleared.truncationNotice).toBe('(output cleared by Antigravity)');

    const footerTrunc = parseReadToolOutput('line 1\n[File truncated due to size]\n');
    expect(footerTrunc.codeText).toBe('line 1');
    expect(footerTrunc.truncationNotice).toBe('File truncated due to size');

    expect(formatMultimodalReadDetail({ DocumentOptions: { StartPage: 1, EndPage: 5 } })).toBe('p.1-5');
    expect(formatMultimodalReadDetail({ SpreadsheetOptions: { SheetIndex: 2, VisibleCells: 'A1:D10' } })).toBe(
      'sheet 2 A1:D10',
    );
    expect(formatMultimodalReadDetail({ VideoOptions: { StartTime: 0, EndTime: 90_000 } })).toBe('0:00-1:30');
  });

  test('#20 loadSubagentTranscriptTurns replays child transcript into TranscriptTurn[]', () => {
    const brainDir = makeTmp('oma-sub-turns-');
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(brainDir, convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nInspect router.ts\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Let me read router.ts',
          content: 'Checking router.ts now.',
          tool_calls: [{ id: 'c1', name: 'read_file', args: { Path: '/work/router.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          output: '1: export const route = 1;\n',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const turns = loadSubagentTranscriptTurns(convId, { baseBrainDir: brainDir });
    expect(turns.length).toBe(1);
    expect(turns[0]?.user?.text).toBe('Inspect router.ts');
    expect(turns[0]?.assistantText).toBe('Checking router.ts now.');
    expect(turns[0]?.toolCalls[0]?.displayName).toBe('read');
    expect(turns[0]?.toolCalls[0]?.status).toBe('done');
  });

  test('#21 resolveStreamingWorkingPhase uses active plan step between phases', () => {
    const turn = {
      index: 0,
      revision: 1,
      status: 'streaming',
      startedAt: 1000,
      thoughts: [],
      assistantSegments: [],
      assistantText: '',
      toolCalls: [],
      agents: [],
      notices: [],
      timeline: [],
    } as unknown as Parameters<typeof resolveStreamingWorkingPhase>[0];

    expect(resolveStreamingWorkingPhase(turn, 1000, { activePlanStep: 'Verify migrations' }).label).toBe(
      'Verify migrations',
    );
    expect(resolveStreamingWorkingPhase(turn, 1000).label).toBe('Working…');
  });

  test('#26 agy changelog parsing, unseen upgrade tracking, and binary manifest/SHA-512 validation', async () => {
    const sampleChangelog = [
      '# Changelog',
      '',
      '## 1.6.2',
      '- Added companion markdown agent-embed support',
      '- Fixed OSC 7501 preview cleanup',
      '',
      '## 1.6.1',
      '- Added tmux OSC 9;4 default',
      '',
      '## 1.6.0',
      '- Added ACP capability negotiation',
    ].join('\n');

    const unseen = parseAgyChangelog(sampleChangelog, '1.6.2', '1.6.0');
    expect(unseen?.version).toBe('1.6.2');
    expect(unseen?.releases).toBe(2);
    expect(unseen?.groups.map(g => g.name)).toEqual(['Added', 'Fixed']);
    expect(formatAgyReleaseNotesMarkdown(unseen!)).toContain('## Antigravity CLI v1.6.2 (2 releases)');

    const baseDir = makeTmp('oma-news-');
    let fetches = 0;
    const fakeFetch = async () => {
      fetches += 1;
      return new Response(sampleChangelog, { status: 200 });
    };

    // First run records 1.6.0 silently
    expect(await checkUnseenAgyNews({ currentVersion: '1.6.0', baseDir, fetchImpl: fakeFetch })).toBeNull();
    expect(fetches).toBe(0);
    // Upgrade 1.6.0 -> 1.6.2 fetches and returns unseen notes
    const upgraded = await checkUnseenAgyNews({ currentVersion: '1.6.2', baseDir, fetchImpl: fakeFetch });
    expect(upgraded?.version).toBe('1.6.2');
    expect(upgraded?.releases).toBe(2);
    expect(fetches).toBe(1);
    // Subsequent /changelog reuses cache without extra fetch
    const loaded = await loadAgyReleaseNotes({ currentVersion: '1.6.2', baseDir, fetchImpl: fakeFetch });
    expect(loaded.ok).toBe(true);
    expect(fetches).toBe(1);

    // Binary helper checks
    expect(resolveAgyPlatformKey('linux', 'x64', false)).toBe('linux_amd64');
    expect(resolveAgyPlatformKey('linux', 'arm64', true)).toBe('linux_arm64_musl');
    expect(resolveAgyPlatformKey('darwin', 'arm64')).toBe('darwin_arm64');
    expect(resolveAgyPlatformKey('win32', 'x64')).toBe('windows_amd64');

    const payload = Buffer.from('#!/bin/sh\necho agy 1.6.2\n');
    const sha512 = createHash('sha512').update(payload).digest('hex');
    expect(verifySha512Hex(payload, sha512)).toBe(true);
    expect(verifySha512Hex(payload, '0'.repeat(128))).toBe(false);

    expect(
      validateAgyReleaseManifest({
        version: '1.6.2',
        url: 'http://storage.googleapis.com/agy',
        sha512,
      }),
    ).toBeNull();
    expect(
      validateAgyReleaseManifest({
        version: '1.6.2',
        url: 'https://evil.example.com/agy',
        sha512,
      }),
    ).toBeNull();

    const binDir = makeTmp('oma-agy-bin-');
    const binFetch = async (url: string) => {
      if (url.endsWith('.json')) {
        return new Response(
          JSON.stringify({
            version: '1.6.2',
            url: 'https://storage.googleapis.com/antigravity/1.6.2/agy',
            sha512,
          }),
          { status: 200 },
        );
      }
      return new Response(payload, { status: 200 });
    };
    const installed = await installManagedAgyBinary(binDir, {
      fetchImpl: binFetch,
      platform: 'linux',
      arch: 'x64',
      hasMusl: false,
    });
    expect(existsSync(installed.binaryPath)).toBe(true);
    expect(readFileSync(installed.binaryPath, 'utf8')).toContain('agy 1.6.2');
    const out: string[] = [];
    expect(
      await runAgyBinaryCommand(['status'], { directory: binDir, writeOut: s => out.push(s) }),
    ).toBe(0);
    expect(out.join('')).toContain('Managed agy 1.6.2');
  });

  test('#27 hidden session filtering and annotations/*.pbtxt title fallback', () => {
    const sideQSummary = new Uint8Array(encVarintField(22, 22));
    expect(decodeSummaryHidden(sideQSummary)).toBe(true);

    const hiddenSourceMeta = encVarintField(3, 1);
    const trajHiddenMeta = new Uint8Array(encBytes(12, hiddenSourceMeta));
    expect(decodeTrajectoryMetadataHidden(trajHiddenMeta)).toBe(true);
    expect(decodeSummaryHidden(new Uint8Array(encBytes(17, trajHiddenMeta)))).toBe(true);

    const parentMeta = new Uint8Array(encString(5, 'parent-conv-id'));
    expect(decodeTrajectoryMetadataHidden(parentMeta)).toBe(true);

    const visibleSummary = new Uint8Array(encVarintField(22, 1));
    expect(decodeSummaryHidden(visibleSummary)).toBe(false);

    const appDataDir = makeTmp('oma-vis-');
    const db = new Database(join(appDataDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        parent_conversation_id TEXT,
        raw_summary BLOB
      );
    `);
    db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
      'conv-visible',
      'Visible Title',
      '',
      visibleSummary,
    );
    db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
      'conv-child',
      'Child',
      'conv-visible',
      null,
    );
    db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
      'conv-side',
      'Side Question',
      '',
      sideQSummary,
    );
    db.close();

    const idx = querySessionVisibilityIndex(appDataDir);
    expect(idx.get('conv-visible')).toEqual({ hidden: false, title: 'Visible Title' });
    expect(idx.get('conv-child')?.hidden).toBe(true);
    expect(idx.get('conv-side')?.hidden).toBe(true);

    // Trajectory DB fallback
    const unsyncedId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
    const cdb = new Database(join(appDataDir, 'conversations', `${unsyncedId}.db`));
    cdb.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);');
    cdb.query('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', trajHiddenMeta);
    cdb.close();
    expect(isTrajectoryHidden(appDataDir, unsyncedId)).toBe(true);

    // Annotation pbtxt fallback
    const annId = '99999999-8888-7777-6666-555555555555';
    mkdirSync(join(appDataDir, 'annotations'), { recursive: true });
    writeFileSync(
      join(appDataDir, 'annotations', `${annId}.pbtxt`),
      'title: "Fix \\"auth\\" redirect"\n',
      'utf8',
    );
    expect(readAnnotationTitle(appDataDir, annId)).toBe('Fix "auth" redirect');
  });
});
