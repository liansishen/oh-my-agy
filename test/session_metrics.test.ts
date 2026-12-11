import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  areGitStatusEqual,
  parseGitPorcelainV2,
  probeGitStatus,
  type GitExecFn,
  type GitStatusSnapshot,
} from '../src/state/git_status';
import {
  areSessionMetricsEqual,
  estimateTextTokens,
  formatTokenMetricsText,
  formatTpsText,
  getTranscriptPath,
  readTranscriptModelCandidates,
  SessionMetricsTracker,
  type SessionMetricsSnapshot,
} from '../src/state/session_metrics';
import { TranscriptStore } from '../src/state/transcript';
import { AppStore } from '../src/state/store';

// ---------------------------------------------------------------------------
// 1. Path resolution & Formatting helpers
// ---------------------------------------------------------------------------

describe('getTranscriptPath & formatters', () => {
  test('resolves default and overridden agy transcript.jsonl paths', () => {
    const defPath = getTranscriptPath('sess-123');
    expect(defPath).toBe(
      path.join(
        os.homedir(),
        '.gemini',
        'antigravity-cli',
        'brain',
        'sess-123',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    );

    const byBrain = getTranscriptPath('sess-123', { baseBrainDir: '/tmp/my-brain' });
    expect(byBrain).toBe(
      path.join(
        path.resolve('/tmp/my-brain'),
        'sess-123',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    );

    const byDirect = getTranscriptPath('sess-123', {
      baseBrainDir: '/tmp/ignored',
      transcriptPath: '/tmp/custom/transcript.jsonl',
    });
    expect(byDirect).toBe(path.resolve('/tmp/custom/transcript.jsonl'));
  });

  test('formats TPS and token telemetry strings cleanly', () => {
    expect(formatTpsText(null)).toBeNull();
    expect(formatTpsText(undefined)).toBeNull();
    expect(formatTpsText(0)).toBeNull();
    expect(formatTpsText(-5)).toBeNull();
    expect(formatTpsText(Number.NaN)).toBeNull();
    expect(formatTpsText(86.44)).toBe('86.4 tok/s');
    expect(formatTpsText(4.2)).toBe('4.2 tok/s');
    expect(formatTpsText(24.5)).toBe('24.5 tok/s');
    expect(formatTpsText(125.6)).toBe('126 tok/s');

    expect(formatTokenMetricsText(null)).toBeNull();
    expect(
      formatTokenMetricsText({
        totalInputTokens: 0,
        totalUncachedInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        cacheHitPercent: null,
        responseCount: 0,
        currentTps: null,
        isStreamingTps: false,
      }),
    ).toBeNull();

    expect(
      formatTokenMetricsText({
        totalInputTokens: 1_200_000,
        totalUncachedInputTokens: 132_000,
        totalCacheReadTokens: 1_068_000,
        totalOutputTokens: 45_000,
        cacheHitPercent: 89,
        responseCount: 12,
        currentTps: 86.4,
        isStreamingTps: false,
      }),
    ).toBe('↑1.2M(89%) ↓45k');

    // Output-only record without cache hit rate
    expect(
      formatTokenMetricsText({
        totalInputTokens: 0,
        totalUncachedInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 320,
        cacheHitPercent: null,
        responseCount: 1,
        currentTps: null,
        isStreamingTps: false,
      }),
    ).toBe('↑0 ↓320');
  });

  test('estimates ASCII and CJK/emoji tokens accurately', () => {
    expect(estimateTextTokens('')).toBe(0);
    // 12 ASCII chars -> 3 tokens
    expect(estimateTextTokens('hello world!')).toBeCloseTo(3, 5);
    // 3 CJK chars -> 2 tokens (3 / 1.5)
    expect(estimateTextTokens('你好啊')).toBeCloseTo(2, 5);
    // Surrogate-pair emoji counts as 1 non-ASCII code point -> 1 / 1.5
    expect(estimateTextTokens('🚀')).toBeCloseTo(1 / 1.5, 5);
  });
});

// ---------------------------------------------------------------------------
// 2. SessionMetricsTracker: Real agy transcript.jsonl incremental tailing
// ---------------------------------------------------------------------------

describe('SessionMetricsTracker (transcript.jsonl incremental tailing)', () => {
  test('parses real agy transcript.jsonl schema, tails incrementally by byte offset, handles partial UTF-8 lines, corrupt JSON, and truncation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-metrics-'));
    const sessionId = 'session-real-agy';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
    await mkdir(path.dirname(transcriptFile), { recursive: true });

    try {
      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir });
      tracker.setSession(sessionId);

      // Missing file returns empty snapshot without throwing
      const emptySnap = await tracker.syncFromTranscript();
      expect(emptySnap.totalInputTokens).toBe(0);
      expect(emptySnap.cacheHitPercent).toBeNull();
      expect(emptySnap.responseCount).toBe(0);

      // Step 1: Write real agy transcript lines (USER_INPUT + PLANNER_RESPONSE + GENERIC + PLANNER_RESPONSE)
      const initialLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-11-20T15:03:59Z',
          content: '<USER_REQUEST>\n分析代码\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-20T15:03:59Z',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 9898,
          cache_read_tokens: 0,
          output_tokens: 239,
          thinking: 'Initial assessment...',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-20T15:04:03Z',
          content: 'Command output...',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-20T15:04:04Z',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 2679,
          cache_read_tokens: 7844,
          output_tokens: 815,
          content: '已完成分析',
        }),
      ];
      await writeFile(transcriptFile, `${initialLines.join('\n')}\n`, 'utf8');

      const s1 = await tracker.syncFromTranscript();
      expect(s1.responseCount).toBe(2);
      expect(s1.totalUncachedInputTokens).toBe(9898 + 2679);
      expect(s1.totalCacheReadTokens).toBe(7844);
      expect(s1.totalInputTokens).toBe(9898 + 2679 + 7844);
      expect(s1.totalOutputTokens).toBe(239 + 815);
      expect(s1.cacheHitPercent).toBeCloseTo((7844 / (9898 + 2679 + 7844)) * 100, 6);

      // Step 2: Re-syncing unchanged file does not double-count
      const s1Repeat = await tracker.syncFromTranscript();
      expect(s1Repeat).toEqual(s1);

      // Step 3: Append a corrupt JSON line + a partial UTF-8 line split mid-character
      const fullNextLine = JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
        content: '中文压缩摘要测试',
      });
      const fullNextBuf = Buffer.from(`${fullNextLine}\n`, 'utf8');
      // Split right inside the UTF-8 bytes of '中'
      const zhPos = fullNextBuf.indexOf(Buffer.from('中文', 'utf8'));
      const splitPoint = zhPos + 1;
      const corruptPlusFirstHalf = Buffer.concat([
        Buffer.from('{"broken_json": [1, 2\n', 'utf8'),
        fullNextBuf.subarray(0, splitPoint),
      ]);
      await appendFile(transcriptFile, corruptPlusFirstHalf);

      const s2 = await tracker.syncFromTranscript();
      // Corrupt line skipped, incomplete line buffered in remainder
      expect(s2.responseCount).toBe(2);
      expect(s2.totalOutputTokens).toBe(239 + 815);

      // Step 4: Append second half of the split UTF-8 line
      await appendFile(transcriptFile, fullNextBuf.subarray(splitPoint));

      const s3 = await tracker.syncFromTranscript();
      expect(s3.responseCount).toBe(3);
      expect(s3.totalUncachedInputTokens).toBe(9898 + 2679 + 1000);
      expect(s3.totalCacheReadTokens).toBe(7844 + 9000);
      expect(s3.totalInputTokens).toBe(9898 + 2679 + 1000 + 7844 + 9000);
      expect(s3.totalOutputTokens).toBe(239 + 815 + 500);

      // Step 5: Truncate & rewrite with smaller content -> tracker resets offset=0 and re-reads
      const truncatedLine = JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        input_tokens: 200,
        cache_read_tokens: 800,
        output_tokens: 50,
      });
      await writeFile(transcriptFile, `${truncatedLine}\n`, 'utf8');

      const s4 = await tracker.syncFromTranscript();
      expect(s4.responseCount).toBe(1);
      expect(s4.totalUncachedInputTokens).toBe(200);
      expect(s4.totalCacheReadTokens).toBe(800);
      expect(s4.totalInputTokens).toBe(1000);
      expect(s4.totalOutputTokens).toBe(50);
      expect(s4.cacheHitPercent).toBeCloseTo(80, 6);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('computes 3s sliding window streaming TPS and calibrates with real output_tokens after endStreamTurn', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-tps-'));
    const sessionId = 'session-tps';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
    await mkdir(path.dirname(transcriptFile), { recursive: true });

    try {
      let clock = 10_000;
      const tracker = new SessionMetricsTracker({
        baseBrainDir: tmpDir,
        now: () => clock,
      });
      tracker.setSession(sessionId);

      // Existing baseline response before current turn
      await writeFile(
        transcriptFile,
        `${JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 100,
        })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getSnapshot().totalOutputTokens).toBe(100);
      expect(tracker.getSnapshot().currentTps).toBeNull();

      // Start streaming turn at t = 10_000
      tracker.beginStreamTurn();

      // Chunk at t = 10_050 (< 100ms elapsed): avoids artificial TPS spike
      clock = 10_050;
      const early = tracker.recordStreamText('a'.repeat(40)); // 10 est tokens
      expect(early.currentTps).toBeNull();
      expect(early.isStreamingTps).toBe(false);

      // Chunk at t = 11_000 (1.0s elapsed): 10 + 30 = 40 est tokens / 1.0s = 40 tok/s
      clock = 11_000;
      const mid = tracker.recordStreamText('b'.repeat(120)); // 30 est tokens
      expect(mid.isStreamingTps).toBe(true);
      expect(mid.currentTps).toBeCloseTo(40, 5);

      // Advance past 3s window to t = 14_000 (4.0s elapsed):
      // Cutoff is 11_000 -> sample at 10_050 (10 tok) is pruned; sample at 11_000 (30 tok) stays;
      // add 45 CJK chars = 30 est tokens -> total 60 est tokens over 3.0s window = 20 tok/s
      clock = 14_000;
      const slid = tracker.recordStreamText('中'.repeat(45)); // 30 est tokens
      expect(slid.isStreamingTps).toBe(true);
      expect(slid.currentTps).toBeCloseTo(20, 5);

      // End streaming turn at t = 14_000 (total turn duration = 4.0s)
      const ended = tracker.endStreamTurn();
      expect(ended.isStreamingTps).toBe(false);
      expect(ended.currentTps).toBeCloseTo(20, 5);

      // agy flushes authoritative output_tokens = 240 for this turn -> calibrated TPS = 240 / 4.0s = 60 tok/s
      await appendFile(
        transcriptFile,
        `${JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 240,
        })}\n`,
        'utf8',
      );
      const calibrated = await tracker.syncFromTranscript();
      expect(calibrated.totalOutputTokens).toBe(340);
      expect(calibrated.isStreamingTps).toBe(false);
      expect(calibrated.currentTps).toBeCloseTo(60, 5);

      // Very short turn (< 100ms) must NOT produce bogus calibration
      clock = 20_000;
      tracker.beginStreamTurn();
      clock = 20_050;
      tracker.recordStreamText('fast');
      tracker.endStreamTurn();
      await appendFile(
        transcriptFile,
        `${JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 100,
          cache_read_tokens: 1900,
          output_tokens: 50,
        })}\n`,
        'utf8',
      );
      const afterShortTurn = await tracker.syncFromTranscript();
      expect(afterShortTurn.totalOutputTokens).toBe(390);
      // Preserves previous valid calibrated TPS (60) rather than overwriting with 50 / 0.05 = 1000
      expect(afterShortTurn.currentTps).toBeCloseTo(60, 5);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('resets counters, byte offsets, remainder, and TPS on setSession() and reset()', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-sess-switch-'));
    const fileA = getTranscriptPath('sess-a', { baseBrainDir: tmpDir });
    const fileB = getTranscriptPath('sess-b', { baseBrainDir: tmpDir });
    await mkdir(path.dirname(fileA), { recursive: true });
    await mkdir(path.dirname(fileB), { recursive: true });

    try {
      await writeFile(
        fileA,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 500,
          cache_read_tokens: 500,
          output_tokens: 100,
        })}\n{"partial":true`,
        'utf8',
      );
      await writeFile(
        fileB,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 100,
          cache_read_tokens: 900,
          output_tokens: 40,
        })}\n`,
        'utf8',
      );

      let clock = 1000;
      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, now: () => clock });
      tracker.setSession('sess-a');
      const snapA = await tracker.syncFromTranscript();
      expect(snapA.totalInputTokens).toBe(1000);
      expect(snapA.totalOutputTokens).toBe(100);

      tracker.beginStreamTurn();
      clock = 2000;
      tracker.recordStreamText('x'.repeat(80));
      expect(tracker.getSnapshot().currentTps).toBeCloseTo(20, 5);

      // Switch to session B: old partial remainder, offsets, counters & TPS are completely cleared
      tracker.setSession('sess-b');
      expect(tracker.getSnapshot()).toEqual({
        totalInputTokens: 0,
        totalUncachedInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        cacheHitPercent: null,
        responseCount: 0,
        currentTps: null,
        isStreamingTps: false,
      });

      const snapB = await tracker.syncFromTranscript();
      expect(snapB.totalInputTokens).toBe(1000);
      expect(snapB.cacheHitPercent).toBeCloseTo(90, 5);
      expect(snapB.totalOutputTokens).toBe(40);
      expect(snapB.responseCount).toBe(1);

      // reset() clears stats while keeping session B bound so re-syncing reads from offset 0 again
      tracker.reset();
      expect(tracker.getSnapshot().responseCount).toBe(0);
      const snapBAgain = await tracker.syncFromTranscript();
      expect(snapBAgain.totalOutputTokens).toBe(40);

      // setSession(null) detaches completely
      tracker.setSession(null);
      expect(tracker.transcriptPath).toBeNull();
      const detached = await tracker.syncFromTranscript();
      expect(detached.responseCount).toBe(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('guards TPS against resumed history backfill, multi-step calibration reuse, implicit burst spikes, and tool wait distortion', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-tps-guard-'));
    const sessionId = 'session-tps-guard';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
    await mkdir(path.dirname(transcriptFile), { recursive: true });

    try {
      let clock = 50_000;
      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, now: () => clock });
      tracker.setSession(sessionId);

      // 1. Historical multi-response transcript (50,000 output tokens) read from offset 0
      //    AFTER a short turn ends must NOT produce a 50,000 / 1s = 50,000 tok/s spike!
      const histLines = Array.from({ length: 25 }, (_, i) =>
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          input_tokens: 1000,
          cache_read_tokens: 4000,
          output_tokens: 2000,
        }),
      );
      await writeFile(transcriptFile, `${histLines.join('\n')}\n`, 'utf8');

      tracker.beginStreamTurn();
      clock = 51_000;
      tracker.recordStreamText('a'.repeat(160)); // 40 est tokens / 1s = 40 tok/s
      tracker.endStreamTurn();
      const afterBackfill = await tracker.syncFromTranscript();
      expect(afterBackfill.totalOutputTokens).toBe(50_000);
      expect(afterBackfill.currentTps).toBeCloseTo(40, 5);

      // 2. One-shot post-turn calibration: once calibrated, subsequent appended responses
      //    within 15s must NOT accumulate against the old turn's short duration!
      clock = 60_000;
      tracker.beginStreamTurn();
      clock = 61_000;
      tracker.recordStreamText('b'.repeat(120)); // 30 est tok/s
      tracker.endStreamTurn();
      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 50 })}\n`,
        'utf8',
      );
      const cal1 = await tracker.syncFromTranscript();
      expect(cal1.currentTps).toBeCloseTo(50, 5);

      // Another 3000-token response arrives 2s later while idle -> must NOT overwrite 50 tok/s with 3050 tok/s!
      clock = 63_000;
      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 3000 })}\n`,
        'utf8',
      );
      const afterSecondAppend = await tracker.syncFromTranscript();
      expect(afterSecondAppend.currentTps).toBeCloseTo(50, 5);

      // 3. Implicit background wakeup burst chunk (< 500ms) must NOT flash huge tok/s
      clock = 70_000;
      tracker.recordStreamText('中'.repeat(600)); // 400 est tokens at t=0
      clock = 70_120;
      const burstSnap = tracker.recordStreamText('中'.repeat(600)); // 800 tokens in 120ms = 6667 tok/s if unguarded!
      expect(burstSnap.currentTps).toBeCloseTo(50, 5);
      tracker.endStreamTurn();

      // 4. Authoritative outputTokens + pauseForTools/resumeAfterTools excludes tool wait time
      clock = 80_000;
      tracker.beginStreamTurn();
      clock = 81_000; // 1s generation
      tracker.pauseForTools();
      clock = 91_000; // 10s tool execution (must be excluded)
      tracker.resumeAfterTools();
      clock = 92_000; // +1s generation -> total active gen = 2.0s
      const authEnded = tracker.endStreamTurn({ authoritativeOutputTokens: 160 });
      expect(authEnded.currentTps).toBeCloseTo(80, 5); // 160 / 2.0s = 80 tok/s
      expect(authEnded.isStreamingTps).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Git status parser & prober
// ---------------------------------------------------------------------------

describe('parseGitPorcelainV2 & probeGitStatus', () => {
  test('parses clean branch, dirty states, ahead/behind, slash branch names, and detached HEAD', () => {
    const cleanOut = [
      '# branch.oid 0123456789abcdef0123456789abcdef01234567',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +0 -0',
    ].join('\n');

    expect(parseGitPorcelainV2(cleanOut)).toEqual({
      branch: 'main',
      detached: false,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      isDirty: false,
    });

    const dirtyOut = [
      '# branch.oid 1111222233334444555566667777888899990000',
      '# branch.head feat/status-bar',
      '# branch.upstream origin/feat/status-bar',
      '# branch.ab +3 -2',
      // staged only (M.)
      '1 M. N... 100644 100644 100644 aaa bbb src/a.ts',
      // both staged & unstaged (MM)
      '1 MM N... 100644 100644 100644 aaa bbb src/b.ts',
      // unstaged only (.M)
      '1 .M N... 100644 100644 100644 aaa bbb src/c.ts',
      // renamed in index (R.)
      '2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts\tsrc/old.ts',
      // unmerged conflict (UU)
      'u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.ts',
      // untracked files
      '? src/untracked1.ts',
      '? src/untracked2.ts',
      // ignored entry (must NOT count as dirty)
      '! dist/ignored.bin',
    ].join('\n');

    expect(parseGitPorcelainV2(dirtyOut)).toEqual({
      branch: 'feat/status-bar',
      detached: false,
      ahead: 3,
      behind: 2,
      staged: 3, // M., MM, R.
      unstaged: 3, // MM, .M, u UU
      untracked: 2,
      isDirty: true,
    });

    // Detached HEAD uses 7-char short OID
    const detachedOut = [
      '# branch.oid abcdef1234567890abcdef1234567890abcdef12',
      '# branch.head (detached)',
    ].join('\n');

    expect(parseGitPorcelainV2(detachedOut)).toEqual({
      branch: 'abcdef1',
      detached: true,
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      isDirty: false,
    });

    // Initial repo without commits
    const initialOut = ['# branch.oid (initial)', '# branch.head main'].join('\n');
    expect(parseGitPorcelainV2(initialOut)?.branch).toBe('main');

    // Invalid / empty output -> null
    expect(parseGitPorcelainV2('')).toBeNull();
    expect(parseGitPorcelainV2('fatal: not a git repository')).toBeNull();
  });

  test('probeGitStatus supports injected exec, handles errors/non-zero/timeouts, and probes real dirs safely', async () => {
    let seenArgs: readonly string[] = [];
    const okExec: GitExecFn = async (args) => {
      seenArgs = args;
      return {
        exitCode: 0,
        stdout: '# branch.oid 1234567890abcdef\n# branch.head dev\n# branch.ab +1 -0\n? foo.ts\n',
      };
    };

    const parsed = await probeGitStatus('D:\\fake-repo', { exec: okExec });
    expect(seenArgs).toEqual(['status', '--porcelain=v2', '--branch']);
    expect(parsed).toEqual({
      branch: 'dev',
      detached: false,
      ahead: 1,
      behind: 0,
      staged: 0,
      unstaged: 0,
      untracked: 1,
      isDirty: true,
    });

    // Non-zero exit code -> null
    const failExec: GitExecFn = async () => ({
      exitCode: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    });
    expect(await probeGitStatus('D:\\not-a-repo', { exec: failExec })).toBeNull();

    // Thrown error -> null
    const throwExec: GitExecFn = async () => {
      throw new Error('ENOENT git');
    };
    expect(await probeGitStatus('D:\\missing', { exec: throwExec })).toBeNull();

    // Hung command exceeding timeoutMs -> null
    const hangExec: GitExecFn = () => new Promise(() => {});
    expect(await probeGitStatus('D:\\slow-repo', { exec: hangExec, timeoutMs: 30 })).toBeNull();

    // Empty cwd -> null
    expect(await probeGitStatus('   ', { exec: okExec })).toBeNull();

    // Real non-Git temp directory -> null
    const nonGitDir = await mkdtemp(path.join(os.tmpdir(), 'oma-nongit-'));
    try {
      const realNonGit = await probeGitStatus(nonGitDir);
      expect(realNonGit).toBeNull();
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }

    // Real temporary Git repository smoke test (if git is installed in PATH)
    let hasGit = false;
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      hasGit = true;
    } catch {
      hasGit = false;
    }

    if (hasGit) {
      const gitDir = await mkdtemp(path.join(os.tmpdir(), 'oma-realgit-'));
      try {
        execFileSync('git', ['init', '-b', 'main'], { cwd: gitDir, stdio: 'ignore' });
        await writeFile(path.join(gitDir, 'README.md'), 'hello\n', 'utf8');
        const probed = await probeGitStatus(gitDir);
        expect(probed).not.toBeNull();
        expect(probed?.branch).toBe('main');
        expect(probed?.untracked).toBe(1);
        expect(probed?.isDirty).toBe(true);
      } finally {
        await rm(gitDir, { recursive: true, force: true });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 4. AppStore integration: setSessionMetrics, setGitStatus, dedupe & reset
// ---------------------------------------------------------------------------

describe('AppStore sessionMetrics & gitStatus state management', () => {
  test('updates state, skips redundant emit() when unchanged, and resets sessionMetrics on resetSessionState()', () => {
    const store = new AppStore({ cwd: 'D:\\Projects\\oh-my-agy' });
    let emitCount = 0;
    store.subscribe(() => {
      emitCount += 1;
    });

    expect(store.getState().sessionMetrics).toBeNull();
    expect(store.getState().gitStatus).toBeNull();

    // Setting null -> null skips emit
    store.setSessionMetrics(null);
    store.setGitStatus(null);
    expect(emitCount).toBe(0);

    const metrics: SessionMetricsSnapshot = {
      totalInputTokens: 20_000,
      totalUncachedInputTokens: 4_000,
      totalCacheReadTokens: 16_000,
      totalOutputTokens: 1_200,
      cacheHitPercent: 80,
      responseCount: 3,
      currentTps: 65.5,
      isStreamingTps: true,
    };

    store.setSessionMetrics(metrics);
    expect(emitCount).toBe(1);
    expect(store.getState().sessionMetrics).toEqual(metrics);

    // Identical value (different object reference) skips emit
    store.setSessionMetrics({ ...metrics });
    expect(emitCount).toBe(1);
    expect(areSessionMetricsEqual(metrics, { ...metrics })).toBe(true);

    // Changing one field emits
    store.setSessionMetrics({ ...metrics, isStreamingTps: false });
    expect(emitCount).toBe(2);
    expect(store.getState().sessionMetrics?.isStreamingTps).toBe(false);

    const git: GitStatusSnapshot = {
      branch: 'main',
      detached: false,
      ahead: 2,
      behind: 0,
      staged: 1,
      unstaged: 0,
      untracked: 0,
      isDirty: true,
    };

    store.setGitStatus(git);
    expect(emitCount).toBe(3);
    expect(store.getState().gitStatus).toEqual(git);

    // Identical git snapshot skips emit
    store.setGitStatus({ ...git });
    expect(emitCount).toBe(3);
    expect(areGitStatusEqual(git, { ...git })).toBe(true);

    // resetSessionState resets sessionMetrics to null while preserving gitStatus
    store.resetSessionState();
    expect(store.getState().sessionMetrics).toBeNull();
    expect(store.getState().gitStatus).toEqual(git);
  });
});

// ---------------------------------------------------------------------------
// 5. readTranscriptModelCandidates: Tail model extraction from transcript.jsonl
// ---------------------------------------------------------------------------

describe('readTranscriptModelCandidates', () => {
  test('reads newest-to-oldest deduplicated model IDs, handles missing files, and scans only the tail on large transcripts', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-model-scan-'));
    try {
      expect(await readTranscriptModelCandidates('missing-sess', { baseBrainDir: tmpDir })).toEqual([]);
      expect(await readTranscriptModelCandidates('   ', { baseBrainDir: tmpDir })).toEqual([]);

      const sessA = 'sess-models-a';
      const pathA = getTranscriptPath(sessA, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(pathA), { recursive: true });
      await writeFile(
        pathA,
        [
          JSON.stringify({ type: 'USER_INPUT', content: 'hi' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-low' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy' }),
          '{broken json',
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-pro-orchestrator-neon' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-flash-worker-agy' }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(await readTranscriptModelCandidates(sessA, { baseBrainDir: tmpDir })).toEqual([
        'gemini-flash-worker-agy',
        'gemini-pro-orchestrator-neon',
        'gemini-4-carbon-low',
      ]);

      // Large transcript (> 512 KiB): only tail window is scanned and partial leading line is dropped
      const sessLarge = 'sess-models-large';
      const pathLarge = getTranscriptPath(sessLarge, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(pathLarge), { recursive: true });
      const oldLine = `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'old-early-model',
        content: 'x'.repeat(2048),
      })}\n`;
      const fillerLine = `${JSON.stringify({
        type: 'GENERIC',
        content: 'y'.repeat(16_384),
      })}\n`;
      const tailLine1 = `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh' })}\n`;
      const tailLine2 = `${JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high' })}\n`;
      await writeFile(
        pathLarge,
        oldLine + fillerLine.repeat(36) + tailLine1 + tailLine2,
        'utf8',
      );
      expect(await readTranscriptModelCandidates(sessLarge, { baseBrainDir: tmpDir })).toEqual([
        'gemini-4-hydrogen-high',
        'gemini-4-neon-xhigh',
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SessionMetricsTracker compaction CHECKPOINT tracking & TranscriptStore alignment', () => {
  test('extracts CHECKPOINT <summary>, counts USER_INPUT turns, handles incremental/truncation/reset, and aligns with TranscriptStore', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-checkpoint-test-'));
    try {
      const sessionId = 'sess-checkpoint-1';
      const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(transcriptFile), { recursive: true });

      const userLine = (step: number, text: string, source = 'USER_EXPLICIT') =>
        JSON.stringify({
          type: 'USER_INPUT',
          source,
          step_index: step,
          content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
        });
      const checkpointLine = (
        step: number,
        opts: { status?: string; content: string; inTok?: number; cacheTok?: number; outTok?: number },
      ) =>
        JSON.stringify({
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: opts.status ?? 'DONE',
          step_index: step,
          created_at: `2026-11-23T10:00:0${step}Z`,
          input_tokens: opts.inTok ?? 500,
          cache_read_tokens: opts.cacheTok ?? 12000,
          output_tokens: opts.outTok ?? 350,
          content: opts.content,
        });

      // Turn 0, Turn 1, then IN_PROGRESS checkpoint (ignored), then internal subagent input (ignored), then Turn 2 (/compact) + DONE checkpoint
      await writeFile(
        transcriptFile,
        [
          userLine(0, 'Hello project'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 20 }),
          userLine(2, 'Inspect codebase'),
          JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM_SUBAGENT', step_index: 3, content: 'internal helper' }),
          checkpointLine(4, { status: 'IN_PROGRESS', content: '<summary>\npartial\n</summary>' }),
          userLine(5, '/compact'),
          checkpointLine(6, {
            content:
              '# Resuming from a compaction\n\n<summary>\n## Summary\nKept key architecture decisions.\n</summary>\n\n# Conversation Logs',
            inTok: 400,
            cacheTok: 15000,
            outTok: 280,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, sessionId });
      await tracker.syncFromTranscript();

      const firstCp = tracker.getLatestCheckpoint();
      expect(firstCp).toEqual({
        stepIndex: 6,
        userInputsBefore: 3,
        precededByCompactCommand: true,
        toolCallsBeforeInTurn: 0,
        assistantResponsesBeforeInTurn: 0,
        summaryText: '## Summary\nKept key architecture decisions.',
        createdAt: '2026-11-23T10:00:06Z',
        tokensBefore: 15400,
        summaryTokens: 280,
      });

      // Incrementally append Turn 3 (auto-compaction without /compact command, no <summary> tags -> trimmed raw fallback)
      await appendFile(
        transcriptFile,
        [
          userLine(7, 'Continue implementing tests'),
          checkpointLine(9, {
            content: '  Plain fallback compaction summary  ',
            inTok: 200,
            cacheTok: 8000,
            outTok: 190,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      await tracker.syncFromTranscript();
      const secondCp = tracker.getLatestCheckpoint();
      expect(secondCp).toEqual({
        stepIndex: 9,
        userInputsBefore: 4,
        precededByCompactCommand: false,
        toolCallsBeforeInTurn: 0,
        assistantResponsesBeforeInTurn: 0,
        summaryText: 'Plain fallback compaction summary',
        createdAt: '2026-11-23T10:00:09Z',
        tokensBefore: 8200,
        summaryTokens: 190,
      });

      // Apply onto TranscriptStore: 4 turns, boundary advances to Turn 3, idempotent on re-apply
      const store = new TranscriptStore({ now: () => 1_700_000_000_000 });
      store.beginUserTurn('Hello project');
      store.finishActiveTurn('end_turn');
      store.beginUserTurn('Inspect codebase');
      store.finishActiveTurn('end_turn');
      store.beginUserTurn('/compact');
      store.finishActiveTurn('end_turn');
      store.beginUserTurn('Continue implementing tests');
      store.finishActiveTurn('end_turn');

      expect(store.applyTranscriptCompactionCheckpoint(firstCp!)).toBe(true);
      expect(store.compactedBeforeTurnIndex).toBe(2);
      expect(store.getVisibleTranscriptSlice(true).hiddenCompactedTurnCount).toBe(2);
      expect(store.getVisibleTranscriptSlice(true).turns.map(t => t.index)).toEqual([2, 3]);
      // Idempotent on same checkpoint
      expect(store.applyTranscriptCompactionCheckpoint(firstCp!)).toBe(false);

      // Advancing to second checkpoint hides Turns 0..2
      expect(store.applyTranscriptCompactionCheckpoint(secondCp!)).toBe(true);
      expect(store.compactedBeforeTurnIndex).toBe(3);
      expect(store.getVisibleTranscriptSlice(true).hiddenCompactedTurnCount).toBe(3);
      expect(store.getVisibleTranscriptSlice(true).turns.map(t => t.index)).toEqual([3]);

      // Disabling collapseCompacted reveals all 4 turns without mutating underlying turns
      expect(store.getVisibleTranscriptSlice(false).turns.map(t => t.index)).toEqual([0, 1, 2, 3]);
      expect(store.getVisibleTranscriptSlice(false).hasCompactedHistory).toBe(false);

      // Mid-turn auto-compaction places notice strictly after pre-checkpoint tool #2 and before post-checkpoint tools/reply
      await writeFile(
        transcriptFile,
        [
          userLine(0, 'Old turn'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, content: 'Old reply', input_tokens: 100, output_tokens: 10 }),
          userLine(2, 'Long investigative turn'),
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, content: 'Initial plan', input_tokens: 120, output_tokens: 15 }),
          JSON.stringify({ type: 'GENERIC', step_index: 4, status: 'DONE', content: 'Tool 1 out' }),
          JSON.stringify({ type: 'GENERIC', step_index: 5, status: 'DONE', content: 'Tool 2 out' }),
          checkpointLine(6, { content: '<summary>Mid-turn compacted</summary>', inTok: 500, cacheTok: 1000, outTok: 90 }),
          JSON.stringify({ type: 'GENERIC', step_index: 7, status: 'DONE', content: 'Tool 3 out' }),
          JSON.stringify({ type: 'GENERIC', step_index: 8, status: 'DONE', content: 'Tool 4 out' }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 9, content: 'Final answer after compaction', input_tokens: 300, output_tokens: 40 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      const midCp = tracker.getLatestCheckpoint();
      expect(midCp).toBeDefined();
      expect(midCp?.toolCallsBeforeInTurn).toBe(2);
      expect(midCp?.assistantResponsesBeforeInTurn).toBe(1);

      const midStore = new TranscriptStore({ now: () => 1_700_000_100_000 });
      midStore.beginUserTurn('Old turn', [], { isReplaying: true });
      midStore.applySessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Old reply' } }, { isReplaying: true });
      midStore.beginUserTurn('Long investigative turn', [], { isReplaying: true });
      midStore.applySessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Initial plan' } }, { isReplaying: true });
      for (let i = 1; i <= 4; i++) {
        midStore.applySessionUpdate(
          { sessionUpdate: 'tool_call', toolCallId: `mid-tc-${i}`, name: 'run_command', kind: 'execute', status: 'completed', title: `cmd ${i}` },
          { isReplaying: true },
        );
      }
      midStore.applySessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer after compaction' } }, { isReplaying: true });
      midStore.finalizeReplayedTurns();

      expect(midStore.applyTranscriptCompactionCheckpoint(midCp!)).toBe(true);
      const targetMidTurn = midStore.turns[1]!;
      expect(targetMidTurn.timeline.map(r => `${r.kind}:${r.id}`)).toEqual([
        `assistant:${targetMidTurn.assistantSegments[0]!.id}`,
        'tool:mid-tc-1',
        'tool:mid-tc-2',
        `notice:${targetMidTurn.notices[0]!.id}`,
        'tool:mid-tc-3',
        'tool:mid-tc-4',
        `assistant:${targetMidTurn.assistantSegments[1]!.id}`,
      ]);

      // File truncation resets checkpoint state cleanly
      await writeFile(
        transcriptFile,
        userLine(0, 'Fresh after truncate') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestCheckpoint()).toBeNull();

      // Re-add checkpoint, then verify reset() and setSession() clear it
      await appendFile(
        transcriptFile,
        checkpointLine(1, { content: '<summary>Reloaded</summary>' }) + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestCheckpoint()?.summaryText).toBe('Reloaded');
      tracker.reset();
      expect(tracker.getLatestCheckpoint()).toBeNull();
      tracker.setSession(null);
      expect(tracker.getLatestCheckpoint()).toBeNull();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SessionMetricsTracker background task tracking & resume baseline', () => {
  test('parses RUNNING background tasks & SYSTEM_MESSAGE completions, honors resume baseline, and resets on truncation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-bg-metrics-'));
    try {
      const sessionId = 'sess-bg-metrics-1';
      const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(transcriptFile), { recursive: true });

      const runningLine = (step: number, taskId: string, desc: string, logTail = 'step completed\r\n') =>
        JSON.stringify({
          step_index: step,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: `2026-11-23T11:35:0${Math.min(9, step)}Z`,
          content: [
            `Created At: 2026-11-23T11:35:0${Math.min(9, step)}+08:00`,
            `Tool is running as a background task with task id: ${taskId}`,
            `Task Description: ${desc}`,
            `Task logs are available at: file:///tmp/${taskId.replace('/', '_')}.log`,
            'Log output:',
            logTail,
          ].join('\n'),
        });

      const sysDoneLine = (step: number, taskId: string, verb = 'finished', extra = '') =>
        JSON.stringify({
          step_index: step,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: `2026-11-23T11:36:0${Math.min(9, step)}Z`,
          content: `<SYSTEM_MESSAGE>\nTask id "${taskId}" ${verb}${extra}\n</SYSTEM_MESSAGE>`,
        });

      await writeFile(
        transcriptFile,
        [
          runningLine(1, `${sessionId}/task-1`, 'historical orphaned server'),
          runningLine(2, `${sessionId}/task-2`, 'historical finished build'),
          sysDoneLine(3, `${sessionId}/task-2`, 'finished', ' with result:\nCommand exited with code 0.'),
        ].join('\n') + '\n',
        'utf8',
      );

      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, sessionId });
      await tracker.syncFromTranscript();

      const beforeBaseline = tracker.getTranscriptBackgroundTasks();
      expect(beforeBaseline.find(t => t.taskId === `${sessionId}/task-1`)?.status).toBe('running');
      expect(beforeBaseline.find(t => t.taskId === `${sessionId}/task-2`)?.status).toBe('completed');

      // Pin baseline on /resume so historical orphaned RUNNING tasks do not light up the live HUD
      tracker.markTranscriptBackgroundBaseline();
      const afterBaseline = tracker.getTranscriptBackgroundTasks();
      expect(afterBaseline.some(t => t.taskId === `${sessionId}/task-1`)).toBe(false);
      expect(afterBaseline.find(t => t.taskId === `${sessionId}/task-2`)?.status).toBe('completed');

      // New RUNNING tasks with terminal words inside CommandLine / Log output must still parse cleanly
      await appendFile(
        transcriptFile,
        [
          runningLine(5, `${sessionId}/task-5`, 'echo step completed && sleep 13', 'build finished step 1\ncancelled warning ignored'),
          runningLine(6, `${sessionId}/task-6`, 'sleep 20 && echo fail-test'),
          runningLine(7, `${sessionId}/task-7`, 'sleep 30'),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const live = tracker.getTranscriptBackgroundTasks();
      const t5 = live.find(t => t.taskId === `${sessionId}/task-5`);
      expect(t5?.status).toBe('running');
      expect(t5?.description).toBe('echo step completed && sleep 13');
      expect(t5?.logPath).toBe(`file:///tmp/${sessionId}_task-5.log`);
      expect(t5?.startedAt).toBe(Date.parse('2026-11-23T11:35:05Z'));

      // Terminal transitions: finished -> completed, failed -> failed, killed -> cancelled; duplicate RUNNING never resurrects
      await appendFile(
        transcriptFile,
        [
          sysDoneLine(8, `${sessionId}/task-5`, 'finished', ' with result: ok'),
          sysDoneLine(8, `${sessionId}/task-6`, 'failed', ' with error'),
          sysDoneLine(8, `${sessionId}/task-7`, 'killed'),
          runningLine(9, `${sessionId}/task-5`, 'duplicate stale line'),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const settled = tracker.getTranscriptBackgroundTasks();
      expect(settled.find(t => t.taskId === `${sessionId}/task-5`)?.status).toBe('completed');
      expect(settled.find(t => t.taskId === `${sessionId}/task-6`)?.status).toBe('failed');
      expect(settled.find(t => t.taskId === `${sessionId}/task-7`)?.status).toBe('cancelled');

      // Real agy `was canceled with result:`, `timed out`, and server-restart bulk stop notices
      await appendFile(
        transcriptFile,
        [
          runningLine(10, `${sessionId}/task-10`, 'sleep 100 && echo canceled'),
          runningLine(11, `${sessionId}/task-11`, 'sleep 200 && echo timeout'),
          runningLine(12, `${sessionId}/task-12`, 'sleep 300 && echo restart'),
          sysDoneLine(13, `${sessionId}/task-10`, 'was canceled', ' with result:\nTool execution was canceled'),
          sysDoneLine(14, `${sessionId}/task-11`, 'timed out', ' after 120s'),
          JSON.stringify({
            step_index: 15,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-11-23T11:37:00Z',
            content: '<SYSTEM_MESSAGE>\n[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const realVariants = tracker.getTranscriptBackgroundTasks();
      expect(realVariants.find(t => t.taskId === `${sessionId}/task-10`)?.status).toBe('cancelled');
      expect(realVariants.find(t => t.taskId === `${sessionId}/task-11`)?.status).toBe('failed');
      expect(realVariants.find(t => t.taskId === `${sessionId}/task-12`)?.status).toBe('cancelled');

      // NotificationTimeoutSeconds `still running` wakeup notices keep running tasks alive,
      // while genuine `timed out after 120s` notices still mark failed
      await appendFile(
        transcriptFile,
        [
          runningLine(16, `${sessionId}/task-16`, 'sleep 120 && echo still running'),
          JSON.stringify({
            step_index: 17,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-11-25T11:00:00Z',
            content: `<SYSTEM_MESSAGE>\nTask id "${sessionId}/task-16" notification timeout reached (still running after 30s).\n</SYSTEM_MESSAGE>`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(
        tracker.getTranscriptBackgroundTasks().find(t => t.taskId === `${sessionId}/task-16`)?.status,
      ).toBe('running');

      await appendFile(
        transcriptFile,
        `${sysDoneLine(18, `${sessionId}/task-16`, 'finished', ' with exit code 0')}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(
        tracker.getTranscriptBackgroundTasks().find(t => t.taskId === `${sessionId}/task-16`)?.status,
      ).toBe('completed');

      // Truncation clears background task tracker and baseline cleanly
      await writeFile(transcriptFile, JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'hi' }) + '\n', 'utf8');
      await tracker.syncFromTranscript();
      expect(tracker.getTranscriptBackgroundTasks()).toEqual([]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('parses one-shot Timer, recurring Cron, manage_task kill/status/list outputs, and ignores run_command false matches', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-bg-sched-'));
    try {
      const sessionId = '6af6570b-c084-4eb5-8f9f-fedaeb495f58';
      const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(transcriptFile), { recursive: true });

      const runningStep = (step: number, taskId: string, desc: string, ts: string) =>
        JSON.stringify({
          step_index: step,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: ts,
          content: [
            `Created At: ${ts}`,
            `Tool is running as a background task with task id: ${taskId}`,
            `Task Description: ${desc}`,
            `Task logs are available at: file:///tmp/task-${step}.log`,
          ].join('\n'),
        });

      const sysMsgStep = (step: number, sender: string, body: string, ts: string) =>
        JSON.stringify({
          step_index: step,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: ts,
          content: [
            '<SYSTEM_MESSAGE>',
            `[Message] timestamp=${ts} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}`,
            '</SYSTEM_MESSAGE>',
          ].join('\n'),
        });

      await writeFile(
        transcriptFile,
        [
          runningStep(80, `${sessionId}/task-80`, 'Timer: 20s, Prompt: Check server d73d9d79 status and logs', '2026-11-23T05:59:37Z'),
          runningStep(146, `${sessionId}/task-146`, 'Cron: */2 * * * *, Prompt: Check if panel returns 200. When ready, cancel this schedule task via manage_task.', '2026-11-23T06:11:17Z'),
        ].join('\n') + '\n',
        'utf8',
      );

      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, sessionId });
      await tracker.syncFromTranscript();

      const started = tracker.getTranscriptBackgroundTasks();
      const timer80 = started.find((t) => t.taskId === `${sessionId}/task-80`);
      const cron146 = started.find((t) => t.taskId === `${sessionId}/task-146`);
      expect(timer80?.status).toBe('running');
      expect(timer80?.scheduleKind).toBe('timer');
      expect(cron146?.status).toBe('running');
      expect(cron146?.scheduleKind).toBe('cron');

      // Cron tick stays running; one-shot timer fire settles to completed
      await appendFile(
        transcriptFile,
        [
          sysMsgStep(82, `${sessionId}/task-80`, 'Check server d73d9d79 status and logs', '2026-11-23T05:59:57Z'),
          sysMsgStep(149, `${sessionId}/task-146`, 'Check if panel returns 200. When ready, cancel this schedule task via manage_task.', '2026-11-23T06:12:35Z'),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const afterTick = tracker.getTranscriptBackgroundTasks();
      expect(afterTick.find((t) => t.taskId === `${sessionId}/task-80`)?.status).toBe('completed');
      expect(afterTick.find((t) => t.taskId === `${sessionId}/task-80`)?.endedAt).toBe(Date.parse('2026-11-23T05:59:57Z'));
      expect(afterTick.find((t) => t.taskId === `${sessionId}/task-146`)?.status).toBe('running');

      // Cron terminal completion settles cron job to completed
      await appendFile(
        transcriptFile,
        `${sysMsgStep(189, `${sessionId}/task-146`, 'Cron schedule completed after reaching its maximum of 10 iterations.', '2026-11-23T06:30:35Z')}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getTranscriptBackgroundTasks().find((t) => t.taskId === `${sessionId}/task-146`)?.status).toBe('completed');

      // Concurrent timers + manage_task kill + manage_task status + run_command non-match + manage_task list sweep
      await appendFile(
        transcriptFile,
        [
          runningStep(256, `${sessionId}/task-256`, 'Timer: 45s, Prompt: Check running state', '2026-11-23T06:41:09Z'),
          runningStep(259, `${sessionId}/task-259`, 'Timer: 45s, Prompt: dummy', '2026-11-23T06:41:18Z'),
          runningStep(260, `${sessionId}/task-260`, 'sleep 60', '2026-11-23T06:41:19Z'),
          JSON.stringify({
            step_index: 261,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-23T06:41:21Z',
            content: [
              'Created At: 2026-11-23T14:41:21+08:00',
              'Completed At: 2026-11-23T14:41:22+08:00',
              'Created At: 2026-11-23T14:41:21+08:00',
              'Completed At: 2026-11-23T14:41:22+08:00',
              `Task "${sessionId}/task-259" cancelled.`,
            ].join('\n'),
          }),
          JSON.stringify({
            step_index: 262,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-23T06:41:23Z',
            content: `Created At: 2026-11-23T14:41:23+08:00\nCompleted At: 2026-11-23T14:41:23+08:00\nTask: ${sessionId}/task-260 | Status: RUNNING | Log: file:///tmp/t260.log`,
          }),
          JSON.stringify({
            step_index: 263,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-23T06:41:24Z',
            content: 'Created At: 2026-11-23T14:41:24+08:00\nCompleted At: 2026-11-23T14:41:24+08:00\nCommand exited with code 0.\n\nCommand output:\nNo background tasks are currently running.',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const mid = tracker.getTranscriptBackgroundTasks();
      expect(mid.find((t) => t.taskId === `${sessionId}/task-259`)?.status).toBe('cancelled');
      expect(mid.find((t) => t.taskId === `${sessionId}/task-256`)?.status).toBe('running');
      expect(mid.find((t) => t.taskId === `${sessionId}/task-260`)?.status).toBe('running');

      // Status FAILED settles task-260, and manage_task(list) empty output settles remaining running tasks without resetAll
      await appendFile(
        transcriptFile,
        [
          JSON.stringify({
            step_index: 264,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-23T06:41:30Z',
            content: `Created At: 2026-11-23T14:41:30+08:00\nCompleted At: 2026-11-23T14:41:30+08:00\nTask: ${sessionId}/task-260 | Status: FAILED | Log: file:///tmp/t260.log`,
          }),
          JSON.stringify({
            step_index: 292,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-11-23T06:44:54Z',
            content: [
              'Created At: 2026-11-23T14:44:54+08:00',
              'Completed At: 2026-11-23T14:44:55+08:00',
              'Created At: 2026-11-23T14:44:54+08:00',
              'Completed At: 2026-11-23T14:44:55+08:00',
              'No background tasks are currently running.',
            ].join('\n'),
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const finalTasks = tracker.getTranscriptBackgroundTasks();
      expect(finalTasks.find((t) => t.taskId === `${sessionId}/task-259`)?.status).toBe('cancelled');
      expect(finalTasks.find((t) => t.taskId === `${sessionId}/task-260`)?.status).toBe('failed');
      expect(finalTasks.find((t) => t.taskId === `${sessionId}/task-256`)?.status).toBe('completed');
      expect(tracker.getLatestTurnActivity()?.resetAll).toBeUndefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('tracks hasTranscriptData and latest turn step activity across planner tool calls, empty/error thoughts, final replies, and truncation/reset', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-turn-act-'));
    try {
      const sessionId = 'sess-turn-act-1';
      const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: tmpDir });
      await mkdir(path.dirname(transcriptFile), { recursive: true });

      const tracker = new SessionMetricsTracker({ baseBrainDir: tmpDir, sessionId });
      expect(tracker.hasTranscriptData).toBe(false);
      expect(tracker.getLatestTurnActivity()).toBeNull();

      await writeFile(
        transcriptFile,
        `${JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>Fix</USER_REQUEST>' })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.hasTranscriptData).toBe(true);
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 1, latestKind: 'user_input' });

      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'GENERIC', status: 'RUNNING', step_index: 2, content: 'Tool is running as a background task with task id: s/t-1' })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 2, latestKind: 'tool_running' });

      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 3, content: '<SYSTEM_MESSAGE>Task id "s/t-1" finished</SYSTEM_MESSAGE>' })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 3, latestKind: 'system_message' });

      // Planner progress update WITH pending tool_calls must NOT classify as planner_final
      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 4, status: 'DONE', content: 'Checking...', tool_calls: [{ name: 'read_file' }] })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 4, latestKind: 'planner_tool_call' });

      // Empty thinking / empty output before retry error must NOT classify as planner_final
      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 5, status: 'DONE', thinking: 'hmm' }),
          JSON.stringify({ type: 'ERROR_MESSAGE', step_index: 6, content: 'empty output' }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 6, latestKind: 'system_message' });

      // Final assistant response with non-empty content and no tool_calls -> planner_final
      await appendFile(
        transcriptFile,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 7, status: 'DONE', content: 'All done.' })}\n`,
        'utf8',
      );
      await tracker.syncFromTranscript();
      expect(tracker.getLatestTurnActivity()).toEqual({ latestStepSeq: 7, latestKind: 'planner_final' });

      tracker.reset();
      expect(tracker.hasTranscriptData).toBe(false);
      expect(tracker.getLatestTurnActivity()).toBeNull();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('extracts subagent terminal records from SYSTEM_MESSAGE notices and Message envelopes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-subagent-metrics-'));
    const transcriptFile = path.join(tmpDir, 'transcript.jsonl');
    try {
      const tracker = new SessionMetricsTracker({ transcriptPath: transcriptFile });
      await writeFile(
        transcriptFile,
        [
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 1,
            created_at: '2026-11-26T17:01:00Z',
            content: '<SYSTEM_MESSAGE>\nSubagent conv-sub-alpha finished with summary.\n</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 2,
            created_at: '2026-11-26T17:02:00Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T17:02:00Z sender=conv-sub-beta priority=MESSAGE_PRIORITY_HIGH content=Subagent completed analysis.\n</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 3,
            created_at: '2026-11-26T17:03:00Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T17:03:00Z sender=9d9ccfb9-84be-4b15-8d08-71c1b446bb22 priority=MESSAGE_PRIORITY_HIGH content=- **Audit**: running tools checked cleanly.\n</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            type: 'GENERIC',
            source: 'MODEL',
            status: 'RUNNING',
            step_index: 4,
            created_at: '2026-11-26T17:03:10Z',
            content:
              'Tool is running as a background task with task id: sess-cron/task-146\nTask Description: Cron: */2 * * * *, Prompt: Watch panel\n',
          }),
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 5,
            created_at: '2026-11-26T17:04:00Z',
            content:
              '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T17:04:00Z sender=sess-cron/task-146 priority=MESSAGE_PRIORITY_HIGH content=Watch panel\n</SYSTEM_MESSAGE>',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      const tasks = tracker.getTranscriptBackgroundTasks();
      expect(tasks.find(t => t.taskId === 'conv-sub-alpha')?.status).toBe('completed');
      expect(tasks.find(t => t.taskId === 'conv-sub-beta')?.status).toBe('completed');
      expect(tasks.find(t => t.taskId === '9d9ccfb9-84be-4b15-8d08-71c1b446bb22')).toMatchObject({
        taskId: '9d9ccfb9-84be-4b15-8d08-71c1b446bb22',
        status: 'completed',
        exactIdOnly: true,
      });
      expect(tasks.find(t => t.taskId === 'sess-cron/task-146')?.status).toBe('running');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('backfills parallel invoke_subagent starts from PLANNER_RESPONSE + GENERIC JSON, ignores manage_task list sweep, and settles on Message envelopes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-subagent-backfill-'));
    const transcriptFile = path.join(tmpDir, 'transcript.jsonl');
    try {
      const roles = ['Tray Card Inspector', 'Transcript Sync Inspector', 'Wave Isolation Inspector'];
      const convIds = ['conv-sub-101', 'conv-sub-102', 'conv-sub-103'];
      const lines = [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          step_index: 10,
          created_at: '2026-12-03T15:01:47Z',
          tool_calls: roles.map((role, idx) => ({
            name: 'invoke_subagent',
            args: {
              Role: JSON.stringify(role),
              TypeName: JSON.stringify('research'),
              Model: JSON.stringify('inherit'),
              Prompt: JSON.stringify(`Inspect module ${idx + 1}`),
            },
          })),
        }),
        ...convIds.map((cid, idx) =>
          JSON.stringify({
            type: 'GENERIC',
            source: 'MODEL',
            status: 'DONE',
            step_index: 11 + idx,
            created_at: `2026-12-03T15:02:0${idx}Z`,
            content: [
              'Created At: 2026-12-03T15:02:00+08:00',
              'Completed At: 2026-12-03T15:02:01+08:00',
              'Created the following subagent:',
              JSON.stringify({ conversationId: cid, workspaceUris: ['file:///repo'] }, null, 2),
              'The subagent will send you a message when it has completed its task or requires guidance.',
            ].join('\n'),
          }),
        ),
        JSON.stringify({
          type: 'GENERIC',
          source: 'MODEL',
          status: 'DONE',
          step_index: 14,
          created_at: '2026-12-03T15:02:08Z',
          content: 'No background tasks are currently running.',
        }),
      ];
      await writeFile(transcriptFile, `${lines.join('\n')}\n`, 'utf8');

      const tracker = new SessionMetricsTracker({ transcriptPath: transcriptFile });
      await tracker.syncFromTranscript();
      const tasks = tracker.getTranscriptBackgroundTasks();
      expect(tasks).toHaveLength(3);
      for (let i = 0; i < 3; i++) {
        expect(tasks[i]).toMatchObject({
          taskId: convIds[i],
          agentKind: 'subagent',
          exactIdOnly: true,
          title: roles[i],
          description: `Inspect module ${i + 1}`,
          agentType: 'research',
          model: 'inherit',
          status: 'running',
        });
      }

      // Real markdown [Message] envelopes settle subagents one by one (prose mentioning `subagent` + `'cancelled'`/`'failed'` stays `completed`, while explicit leading `Subagent was cancelled.` maps to `cancelled`)
      await writeFile(
        transcriptFile,
        [
          ...lines,
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 15,
            created_at: '2026-12-03T15:02:35Z',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T07:02:35Z sender=${convIds[0]} priority=MESSAGE_PRIORITY_HIGH content=- **Summary**: Reviewed subagent start backfill.\n- **Transition**: tools transition to 'done'/'error'/'cancelled' and failed states.\n</SYSTEM_MESSAGE>`,
          }),
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 16,
            created_at: '2026-12-03T15:02:45Z',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T07:02:45Z sender=${convIds[1]} priority=MESSAGE_PRIORITY_HIGH content=Subagent was cancelled.\n</SYSTEM_MESSAGE>`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();
      const afterFirst = tracker.getTranscriptBackgroundTasks();
      expect(afterFirst.find(t => t.taskId === convIds[0])?.status).toBe('completed');
      expect(afterFirst.find(t => t.taskId === convIds[1])?.status).toBe('cancelled');
      expect(afterFirst.find(t => t.taskId === convIds[2])?.status).toBe('running');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('streams multi-batch UTF-8/BOM lines, tail-windows oversized files, and skips oversized JSONL lines without rejecting', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-metrics-bounded-'));
    try {
      // 1. Small readBatchBytes splitting UTF-8 BOM + multi-byte CJK across batches
      const batchFile = path.join(tmpDir, 'batch.jsonl');
      const l1 = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        model: 'gemini-4-neon',
        input_tokens: 100,
        cache_read_tokens: 40,
        output_tokens: 20,
        content: '你好世界，测试跨分片UTF-8解码与BOM剥离。',
      });
      const l2 = JSON.stringify({
        type: 'GENERIC',
        status: 'RUNNING',
        step_index: 2,
        content: 'Tool is running as a background task with task id: sess-b/task-2\nTask Description: Timer: 5s, Prompt: ping',
      });
      await writeFile(batchFile, `\uFEFF${l1}\n${l2}\n`, 'utf8');

      const batchTracker = new SessionMetricsTracker({
        transcriptPath: batchFile,
        readBatchBytes: 37,
        maxSyncBytes: 64 * 1024,
        maxLineBytes: 16 * 1024,
      });
      const batchSnap = await batchTracker.syncFromTranscript();
      expect(batchSnap.totalInputTokens).toBe(140);
      expect(batchSnap.totalOutputTokens).toBe(20);
      expect(batchSnap.responseCount).toBe(1);
      expect(batchTracker.getTranscriptBackgroundTasks()).toMatchObject([
        { taskId: 'sess-b/task-2', scheduleKind: 'timer', status: 'running' },
      ]);

      // 2. Oversized file (> maxSyncBytes) jumps to tail window, discards partial first line, and continues incremental appends
      const bigFile = path.join(tmpDir, 'huge.jsonl');
      const oldPadding = Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          step_index: idx + 1,
          input_tokens: 999,
          output_tokens: 99,
          content: `old-padding-${'x'.repeat(180)}`,
        }),
      );
      const recentLine = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 11,
        input_tokens: 210,
        cache_read_tokens: 90,
        output_tokens: 35,
        content: 'recent-entry',
      });
      await writeFile(bigFile, `${oldPadding.join('\n')}\n${recentLine}\n`, 'utf8');

      const tailTracker = new SessionMetricsTracker({
        transcriptPath: bigFile,
        maxSyncBytes: Buffer.byteLength(recentLine, 'utf8') + 40,
        readBatchBytes: 48,
        maxLineBytes: 4096,
      });
      const tailSnap = await tailTracker.syncFromTranscript();
      expect(tailSnap.totalInputTokens).toBe(300);
      expect(tailSnap.totalOutputTokens).toBe(35);
      expect(tailSnap.responseCount).toBe(1);

      const appendedLine = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 12,
        input_tokens: 50,
        output_tokens: 15,
        content: 'appended-after-tail-jump',
      });
      await appendFile(bigFile, `${appendedLine}\n`, 'utf8');
      const afterAppend = await tailTracker.syncFromTranscript();
      expect(afterAppend.totalInputTokens).toBe(350);
      expect(afterAppend.totalOutputTokens).toBe(50);
      expect(afterAppend.responseCount).toBe(2);

      // 3. Single oversized line (> maxLineBytes) is skipped cleanly across batches while following lines still parse
      const oversizedFile = path.join(tmpDir, 'oversized-line.jsonl');
      const beforeBig = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 1,
        input_tokens: 10,
        output_tokens: 5,
      });
      const hugeLine = JSON.stringify({
        type: 'GENERIC',
        status: 'DONE',
        step_index: 2,
        content: 'A'.repeat(600),
      });
      const afterBig = JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        step_index: 3,
        input_tokens: 40,
        output_tokens: 12,
      });
      await writeFile(oversizedFile, `${beforeBig}\n${hugeLine}\n${afterBig}\n`, 'utf8');

      const lineCapTracker = new SessionMetricsTracker({
        transcriptPath: oversizedFile,
        maxSyncBytes: 64 * 1024,
        readBatchBytes: 32,
        maxLineBytes: 180,
      });
      const lineCapSnap = await lineCapTracker.syncFromTranscript();
      expect(lineCapSnap.totalInputTokens).toBe(50);
      expect(lineCapSnap.totalOutputTokens).toBe(17);
      expect(lineCapSnap.responseCount).toBe(2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Per-turn telemetry, per-step TTFT/TPS, and transcript summaries
// ---------------------------------------------------------------------------

describe('Per-turn telemetry, per-step TTFT/TPS, and transcript summaries', () => {
  test('markRequestDispatched excludes pre-dispatch delay and endStreamTurn summarizes single-step cost and usage', () => {
    let clock = 10_000;
    const tracker = new SessionMetricsTracker({ now: () => clock });

    tracker.beginStreamTurn();
    // Simulate 2s attachment prep before dispatching client.prompt()
    clock = 12_000;
    tracker.markRequestDispatched();
    clock = 12_400; // 400ms TTFT from dispatch (NOT 2400ms from beginStreamTurn)
    tracker.recordStreamText('First token');
    clock = 14_400; // 2400ms total since dispatch
    tracker.endStreamTurn({
      authoritativeOutputTokens: 240,
      authoritativeInputTokens: 3_000,
      authoritativeCacheReadTokens: 1_500,
      costUsd: 0.19,
    });

    const summary = tracker.getLastCompletedTurnSummary();
    expect(summary).not.toBeNull();
    expect(summary!.ttftMs).toBe(400);
    expect(summary!.lastStepDurationMs).toBe(2_400);
    expect(summary!.turnElapsedMs).toBe(2_400);
    expect(summary!.stepTps).toBeCloseTo(100, 5);
    expect(summary!.stepInputTokens).toBe(3_000);
    expect(summary!.stepCacheReadTokens).toBe(1_500);
    expect(summary!.stepOutputTokens).toBe(240);
    expect(summary!.turnInputTokens).toBe(3_000);
    expect(summary!.turnCacheReadTokens).toBe(1_500);
    expect(summary!.turnOutputTokens).toBe(240);
    expect(summary!.costUsd).toBe(0.19);
  });

  test('multi-step turn with tool pause isolates final-step TTFT/TPS, excludes CHECKPOINT, and sums whole-turn tokens', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-turn-telemetry-'));
    try {
      const transcriptFile = path.join(tmpDir, 'transcript.jsonl');
      let clock = 20_000;
      const tracker = new SessionMetricsTracker({
        transcriptPath: transcriptFile,
        now: () => clock,
      });

      tracker.beginStreamTurn();
      clock = 20_100;
      tracker.markRequestDispatched();
      clock = 20_500;
      tracker.recordStreamText('Checking files...');
      clock = 20_700;
      tracker.pauseForTools();

      const step1Ts = '2026-12-10T18:10:00Z';
      const step2Ts = '2026-12-10T18:15:30Z';
      await writeFile(
        transcriptFile,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            content: '<USER_REQUEST>Inspect code</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: step1Ts,
            input_tokens: 1_000,
            cache_read_tokens: 500,
            output_tokens: 40,
          }),
          JSON.stringify({
            step_index: 2,
            type: 'CHECKPOINT',
            status: 'DONE',
            input_tokens: 9_999,
            cache_read_tokens: 8_888,
            output_tokens: 777,
            content: '<summary>compacted</summary>',
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      // 10s tool execution followed by Step 2
      clock = 30_700;
      tracker.resumeAfterTools();
      clock = 31_900; // Step 2 TTFT = 1200ms
      tracker.recordStreamText('Final answer.');
      clock = 33_700; // Step 2 total duration = 3000ms

      await appendFile(
        transcriptFile,
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: step2Ts,
          input_tokens: 1_500,
          cache_read_tokens: 12_000,
          output_tokens: 300,
        }) + '\n',
        'utf8',
      );

      await tracker.syncFromTranscript();
      tracker.endStreamTurn();

      const summary = tracker.getLastCompletedTurnSummary();
      expect(summary).not.toBeNull();
      expect(summary!.timestampMs).toBe(Date.parse(step2Ts));
      expect(summary!.ttftMs).toBe(1_200);
      expect(summary!.lastStepDurationMs).toBe(3_000);
      expect(summary!.turnElapsedMs).toBe(13_600);
      expect(summary!.stepInputTokens).toBe(1_500);
      expect(summary!.stepCacheReadTokens).toBe(12_000);
      expect(summary!.stepOutputTokens).toBe(300);
      expect(summary!.turnInputTokens).toBe(2_500);
      expect(summary!.turnCacheReadTokens).toBe(12_500);
      expect(summary!.turnOutputTokens).toBe(340);
      expect(summary!.stepTps).toBeCloseTo(100, 5);
      expect(summary!.transcriptRecordCount).toBe(2);

      const perTurn = tracker.getTurnTokenSummaries();
      expect(perTurn).toHaveLength(1);
      expect(perTurn[0]).toEqual({
        turnInputTokens: 2_500,
        turnCacheReadTokens: 12_500,
        turnOutputTokens: 340,
        stepInputTokens: 1_500,
        stepCacheReadTokens: 12_000,
        stepOutputTokens: 300,
        lastStepTimestampMs: Date.parse(step2Ts),
        recordCount: 2,
      });
      expect(tracker.isTranscriptHeadTruncated()).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('supports post-turn delayed transcript calibration and marks truncatedHead on oversized files', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-turn-calibrate-'));
    try {
      const transcriptFile = path.join(tmpDir, 'transcript.jsonl');
      await writeFile(transcriptFile, '', 'utf8');

      let clock = 50_000;
      const tracker = new SessionMetricsTracker({
        transcriptPath: transcriptFile,
        now: () => clock,
      });

      tracker.beginStreamTurn();
      clock = 50_100;
      tracker.markRequestDispatched();
      clock = 50_400;
      tracker.recordStreamText('Quick answer');
      clock = 52_100;
      // End turn BEFORE transcript.jsonl flushes
      tracker.endStreamTurn();

      const initial = tracker.getLastCompletedTurnSummary();
      expect(initial).not.toBeNull();
      expect(initial!.transcriptRecordCount).toBe(0);
      expect(initial!.lastStepDurationMs).toBe(2_000);

      // Late flush from agy
      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-10T18:20:00Z',
            input_tokens: 4_000,
            cache_read_tokens: 2_000,
            output_tokens: 240,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      await tracker.syncFromTranscript();

      const calibrated = tracker.getLastLiveTurnTokenSummary(initial!.transcriptSummaryIndex);
      expect(calibrated).toEqual({
        turnInputTokens: 4_000,
        turnCacheReadTokens: 2_000,
        turnOutputTokens: 240,
        stepInputTokens: 4_000,
        stepCacheReadTokens: 2_000,
        stepOutputTokens: 240,
        lastStepTimestampMs: Date.parse('2026-12-10T18:20:00Z'),
        recordCount: 1,
      });

      // Truncated head detection when tail-seeking past maxSyncBytes
      const bigFile = path.join(tmpDir, 'big.jsonl');
      const pad = JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1, output_tokens: 1, content: 'x'.repeat(200) });
      const tail = JSON.stringify({ type: 'USER_INPUT', content: 'last' });
      await writeFile(bigFile, `${pad}\n${pad}\n${tail}\n`, 'utf8');
      const tailTracker = new SessionMetricsTracker({
        transcriptPath: bigFile,
        maxSyncBytes: Buffer.byteLength(tail, 'utf8') + 10,
      });
      await tailTracker.syncFromTranscript();
      expect(tailTracker.isTranscriptHeadTruncated()).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('pauseForTools captures intermediate step timings across parallel tools and maps each step cleanly to transcript PLANNER_RESPONSE records', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'oma-step-telemetry-'));
    try {
      const transcriptFile = path.join(tmpDir, 'transcript.jsonl');
      await writeFile(transcriptFile, '', 'utf8');

      let clock = 100_000;
      const tracker = new SessionMetricsTracker({
        transcriptPath: transcriptFile,
        now: () => clock,
      });

      tracker.beginStreamTurn();
      clock = 100_100;
      tracker.markRequestDispatched();
      clock = 100_350;
      tracker.recordStreamText('Step 0 text');
      clock = 100_600;

      // First tool call captures Step 0 (ttft 250ms, duration 500ms)
      const step0 = tracker.pauseForTools({ captureStep: true });
      expect(step0).toEqual({
        stepOrdinal: 0,
        endedAt: 100_600,
        ttftMs: 250,
        durationMs: 500,
      });

      // Parallel second tool while already paused must NOT capture a duplicate step
      clock = 100_650;
      expect(tracker.pauseForTools({ captureStep: true })).toBeNull();
      // Even completion updates with captureStep=false keep pause active
      expect(tracker.pauseForTools({ captureStep: false })).toBeNull();

      clock = 105_000;
      tracker.markNextStepReady();
      clock = 105_900; // Step 1 TTFT = 900ms
      tracker.recordStreamText('Step 1 text');
      clock = 106_500; // Step 1 duration = 1500ms
      const step1 = tracker.pauseForTools({ captureStep: true });
      expect(step1).toEqual({
        stepOrdinal: 1,
        endedAt: 106_500,
        ttftMs: 900,
        durationMs: 1_500,
      });

      await appendFile(
        transcriptFile,
        [
          JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'multi step' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-10T18:30:01Z',
            input_tokens: 1_100,
            cache_read_tokens: 400,
            output_tokens: 50,
          }),
          JSON.stringify({
            type: 'CHECKPOINT',
            status: 'DONE',
            input_tokens: 9_999,
            output_tokens: 999,
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-10T18:30:06Z',
            input_tokens: 1_600,
            cache_read_tokens: 9_000,
            output_tokens: 180,
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      await tracker.syncFromTranscript();
      const stepRecords = tracker.getLiveTurnStepTokenRecords();
      expect(stepRecords).toEqual([
        {
          inputTokens: 1_100,
          cacheReadTokens: 400,
          outputTokens: 50,
          timestampMs: Date.parse('2026-12-10T18:30:01Z'),
        },
        {
          inputTokens: 1_600,
          cacheReadTokens: 9_000,
          outputTokens: 180,
          timestampMs: Date.parse('2026-12-10T18:30:06Z'),
        },
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
