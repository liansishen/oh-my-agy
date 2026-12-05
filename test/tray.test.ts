import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Node } from '@stencil-hq/tern';
import { AppController } from '../src/app/controller';
import { SubagentActivityWatcher } from '../src/state/subagent_watcher';
import { getTranscriptPath, SessionMetricsTracker } from '../src/state/session_metrics';
import { TranscriptStore, type BackgroundJobsSnapshot } from '../src/state/transcript';
import {
  buildTapeView,
  buildTraySnapshot,
  extractJobLogPath,
  formatTrayAgentStats,
  formatTrayCaption,
  formatTrayModelLabel,
  TrayMemory,
} from '../src/state/tray';
import { extractMessageBadges, type SwarmBoardSnapshot } from '../src/swarm/board';
import { ENABLE_SWARM_ORBIT_FX, resolveStreamingWorkingPhase } from '../src/ui/ComposerView';
import { TrayView } from '../src/ui/TrayView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  TestTernHost,
  waitFor,
} from './helpers/controller_harness';

const localTempDirs: string[] = [];

function makeTempDir(prefix = 'oma-tray-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  localTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupHarnessTempDirs();
  while (localTempDirs.length > 0) {
    const dir = localTempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    } catch {}
  }
});

function emptyJobsSnapshot(): BackgroundJobsSnapshot {
  return {
    running: [],
    recent: [],
    all: [],
    runningJobCount: 0,
    runningDaemonCount: 0,
    runningSubagentCount: 0,
    runningSwarmAgentCount: 0,
    runningAgentCount: 0,
    inspectableAgentCount: 0,
    detachedTaskCount: 0,
    hasActiveBackgroundTasks: false,
    runningJobSummaries: [],
    runningSubagentSummaries: [],
    runningSubagentNames: [],
  };
}

function makeSwarmSnapshot(
  membersInput: ReadonlyArray<Omit<SwarmBoardSnapshot['members'][number], 'messageCount'> & { messageCount?: number }>,
  messages: SwarmBoardSnapshot['messages'] = [],
  latestSeq = messages.length,
): SwarmBoardSnapshot {
  const messageCounts: Record<string, number> = {};
  for (const m of messages) {
    messageCounts[m.agent] = (messageCounts[m.agent] ?? 0) + 1;
  }
  const members: SwarmBoardSnapshot['members'] = membersInput.map(m => ({
    ...m,
    messageCount: m.messageCount ?? messageCounts[m.name] ?? 0,
  }));
  const memberByName: Record<string, SwarmBoardSnapshot['members'][number]> = {};
  for (const m of members) {
    memberByName[m.name] = m;
  }
  const isSwarmActive = members.some(
    m => m.role !== 'coordinator' && m.name !== 'coordinator' && m.status === 'working',
  );
  return {
    sessionId: 'sess-swarm',
    swarmDir: '/tmp/swarm',
    title: 'Test Swarm',
    loadedAt: Date.now(),
    meta: {
      version: 1,
      backend: 'local',
      swarmId: 'sess-swarm',
      createdAt: '2026-12-03T10:00:00.000Z',
    },
    members,
    memberByName,
    messageCounts,
    messages,
    latestSeq,
    isSwarmActive,
    workingMembers: members
      .filter(m => m.role !== 'coordinator' && m.name !== 'coordinator' && m.status === 'working')
      .map(m => m.name),
    counts: {
      totalMembers: members.length,
      activeMembers: members.filter(m => !m.killed && m.status !== 'stopped').length,
      workingMembers: members.filter(m => m.status === 'working').length,
      waitingMembers: members.filter(m => m.status === 'waiting').length,
      stoppedMembers: members.filter(m => m.status === 'stopped').length,
      killedMembers: members.filter(m => m.status === 'killed').length,
      totalMessages: messages.length,
      skippedCorruptLines: 0,
    },
  };
}

describe('SubagentActivityWatcher', () => {
  test('extracts live PLANNER_RESPONSE tool calls before GENERIC, tails incrementally, detects swarm_wait, and tails job logs', async () => {
    const brainDir = makeTempDir('oma-watcher-brain-');
    const convId = 'conv-alpha';
    const transcriptFile = getTranscriptPath(convId, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptFile, '..'), { recursive: true });

    let nowMs = Date.parse('2026-12-03T10:00:05.000Z');
    let changeCount = 0;
    const watcher = new SubagentActivityWatcher({
      pathOpts: { baseBrainDir: brainDir },
      intervalMs: 25,
      now: () => nowMs,
      onChange: () => {
        changeCount += 1;
      },
    });

    try {
      // Initial PLANNER_RESPONSE arrives while read_file is still executing (before GENERIC)
      writeFileSync(
        transcriptFile,
        `${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          model: 'anthropic/claude-sonnet-4-6:high',
          created_at: '2026-12-03T10:00:00.000Z',
          input_tokens: 6000,
          cache_read_tokens: 2500,
          output_tokens: 200,
          content: 'Checking controller routes',
          tool_calls: [
            {
              name: 'read_file',
              args: { Path: '/repo/src/app/controller.ts', StartLine: 10, EndLine: 50 },
            },
          ],
        })}\n`,
        'utf8',
      );

      watcher.syncTargets([{ conversationId: convId, active: true }], []);
      await watcher.refreshNow();

      let snap = watcher.getSnapshot(convId);
      expect(snap).toBeDefined();
      expect(snap?.model).toBe('anthropic/claude-sonnet-4-6:high');
      expect(snap?.contextTokens).toBe(8700);
      expect(snap?.toolCount).toBe(1);
      expect(snap?.currentCall?.verb).toBe('Read');
      expect(snap?.currentCall?.subject).toBe('controller.ts:10-50');
      expect(snap?.currentCall?.state).toBe('run');
      expect(snap?.lastAssistantLine).toBe('Checking controller routes');
      expect(snap?.isWaitingOnOwnWork).toBe(false);

      // Append GENERIC completion + edit_file + failed run_command + swarm_wait
      nowMs = Date.parse('2026-12-03T10:00:12.000Z');
      appendFileSync(
        transcriptFile,
        [
          JSON.stringify({
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-12-03T10:00:02.000Z',
            content: 'Completed At: 2026-12-03T10:00:03.000Z\nRead 41 lines',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            model: 'anthropic/claude-sonnet-4-6:high',
            created_at: '2026-12-03T10:00:04.000Z',
            input_tokens: 7000,
            cache_read_tokens: 3000,
            output_tokens: 150,
            tool_calls: [
              {
                name: 'edit_file',
                args: { Path: '/repo/src/ui/TrayView.tsx', Target: 'a\nb', Replacement: 'a\nc\nd' },
              },
            ],
          }),
          JSON.stringify({
            type: 'GENERIC',
            status: 'ERROR',
            created_at: '2026-12-03T10:00:06.000Z',
            content: 'Command exited with code 2\nError: check failed',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-03T10:00:07.000Z',
            tool_calls: [{ name: 'swarm_wait', args: {} }],
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      await watcher.refreshNow();
      snap = watcher.getSnapshot(convId);
      expect(snap?.toolCount).toBe(3);
      expect(snap?.contextTokens).toBe(10150);
      expect(snap?.isWaitingOnOwnWork).toBe(true);
      expect(snap?.spans).toHaveLength(3);
      expect(snap?.spans[0]?.state).toBe('ok');
      expect(snap?.spans[0]?.t1).toBe(Date.parse('2026-12-03T10:00:03.000Z'));
      expect(snap?.spans[1]?.verb).toBe('Edit');
      expect(snap?.spans[1]?.state).toBe('err');
      expect(snap?.spans[1]?.added).toBe(2);
      expect(snap?.spans[1]?.removed).toBe(1);
      expect(changeCount).toBeGreaterThanOrEqual(2);

      // Background job log tailing
      const jobLog = join(brainDir, 'job-build.log');
      writeFileSync(jobLog, 'step 1\nstep 2\nstep 3\nstep 4\nstep 5\n', 'utf8');
      watcher.syncTargets([], [{ jobId: 'job-1', logPath: jobLog, active: true }]);
      await watcher.refreshNow();
      expect(watcher.getJobLogTail(jobLog)).toEqual(['step 2', 'step 3', 'step 4', 'step 5']);
    } finally {
      watcher.dispose();
    }
  });
});

describe('Tray snapshot and Work Tape builders', () => {
  test('maps Swarm workers 1:1, handles blocked/waiting/done states, quiet convergence, wakeup re-expansion, and Work Tape spans', async () => {
    const brainDir = makeTempDir('oma-tray-builder-');
    const alphaConv = 'conv-alpha';
    const alphaTranscript = getTranscriptPath(alphaConv, { baseBrainDir: brainDir });
    mkdirSync(join(alphaTranscript, '..'), { recursive: true });
    writeFileSync(
      alphaTranscript,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'anthropic/claude-sonnet-4-6:high',
        created_at: '2026-12-03T10:00:01.000Z',
        input_tokens: 12000,
        cache_read_tokens: 0,
        output_tokens: 400,
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/src/tray.ts', StartLine: 1, EndLine: 25 } },
        ],
      })}\n`,
      'utf8',
    );

    const nowMs = Date.parse('2026-12-03T10:00:15.000Z');
    const watcher = new SubagentActivityWatcher({
      pathOpts: { baseBrainDir: brainDir },
      now: () => nowMs,
      onChange: () => {},
    });
    watcher.syncTargets([{ conversationId: alphaConv, active: true }], []);
    await watcher.refreshNow();

    const memory = new TrayMemory();
    const activeSwarm = makeSwarmSnapshot(
      [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, conversationId: 'sess-main', lastReadSeq: 2 },
        { name: 'alpha', role: 'worker', status: 'working', killed: false, conversationId: alphaConv, model: 'anthropic/claude-sonnet-4-6:high', lastReadSeq: 0 },
        { name: 'beta', role: 'worker', status: 'waiting', killed: false, conversationId: 'conv-beta', model: 'gemini-4-neon', lastReadSeq: 2 },
      ],
      [
        { seq: 1, agent: 'alpha', time: '2026-12-03 10:00:00', text: 'Working on tray', badges: [], mentions: [], summary: 'Working on tray' },
        { seq: 2, agent: 'beta', time: '2026-12-03 10:00:04', text: '[blocked] missing schema', badges: extractMessageBadges('[blocked] missing schema'), mentions: [], summary: '[blocked] missing schema' },
      ],
      2,
    );

    const snap1 = buildTraySnapshot(
      {
        swarmSnapshot: activeSwarm,
        turns: [],
        jobs: emptyJobsSnapshot(),
        isStreaming: false,
        mainModelId: 'anthropic/claude-sonnet-4-6:high',
        mainUsageSize: 200_000,
        watcher,
        now: nowMs,
      },
      memory,
    );

    expect(snap1.quiet).toBe(false);
    expect(snap1.main).toBe('idle');
    expect(snap1.items).toHaveLength(2);
    // Urgency ordering: failed ('beta') before running ('alpha')
    const betaCard = snap1.items[0];
    const alphaCard = snap1.items[1];
    expect(betaCard?.item).toBe('agent');
    expect(betaCard?.ref).toBe('swarm:beta');
    expect(betaCard?.status).toBe('failed');
    expect(alphaCard?.item).toBe('agent');
    if (alphaCard?.item === 'agent') {
      expect(alphaCard.ref).toBe('swarm:alpha');
      expect(alphaCard.look).toBe(true);
      expect(alphaCard.status).toBe('running');
      expect(alphaCard.unread).toBe(2);
      expect(alphaCard.tool).toBe('Read');
      expect(alphaCard.text).toBe('tray.ts:1-25');
      expect(alphaCard.tools).toBe(1);
    }

    // Build Work Tape view
    const tape = buildTapeView(snap1, watcher, emptyJobsSnapshot(), nowMs);
    expect(tape.lanes).toHaveLength(2);
    expect(tape.lanes.find(l => l.ref === 'swarm:alpha')?.spans).toHaveLength(1);

    // When all Swarm workers settle (both waiting with clean summaries -> done), tray converges to quiet: true
    const settledSwarm = makeSwarmSnapshot(
      [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, conversationId: 'sess-main', lastReadSeq: 2 },
        { name: 'alpha', role: 'worker', status: 'waiting', killed: false, conversationId: alphaConv, model: 'anthropic/claude-sonnet-4-6:high', lastReadSeq: 2 },
        { name: 'beta', role: 'worker', status: 'waiting', killed: false, conversationId: 'conv-beta', model: 'gemini-4-neon', lastReadSeq: 2 },
      ],
      [
        { seq: 1, agent: 'alpha', time: '2026-12-03 10:00:06', text: '[done] Tray complete', badges: extractMessageBadges('[done] Tray complete'), mentions: [], summary: '[done] Tray complete' },
        { seq: 2, agent: 'beta', time: '2026-12-03 10:00:08', text: 'Waiting on next batch', badges: [], mentions: [], summary: 'Waiting on next batch' },
      ],
      2,
    );

    const snap2 = buildTraySnapshot(
      {
        swarmSnapshot: settledSwarm,
        turns: [],
        jobs: emptyJobsSnapshot(),
        isStreaming: false,
        watcher,
        now: nowMs + 5000,
      },
      memory,
    );
    expect(snap2.quiet).toBe(true);
    expect(snap2.items.every(i => i.status === 'done')).toBe(true);

    // Waking a worker re-expands tray (`quiet: false`)
    const reWokenSwarm = makeSwarmSnapshot(
      [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, conversationId: 'sess-main', lastReadSeq: 2 },
        { name: 'alpha', role: 'worker', status: 'waiting', killed: false, conversationId: alphaConv, model: 'anthropic/claude-sonnet-4-6:high', lastReadSeq: 2 },
        { name: 'beta', role: 'worker', status: 'working', killed: false, conversationId: 'conv-beta', model: 'gemini-4-neon', lastReadSeq: 2 },
      ],
      settledSwarm.messages,
      2,
    );
    const snap3 = buildTraySnapshot(
      {
        swarmSnapshot: reWokenSwarm,
        turns: [],
        jobs: emptyJobsSnapshot(),
        isStreaming: false,
        watcher,
        now: nowMs + 6000,
      },
      memory,
    );
    expect(snap3.quiet).toBe(false);

    watcher.dispose();
  });

  test('deduplicates swarm conversations from standalone subagents, sorts jobs, and honors dismiss by ref', () => {
    const now = Date.now();
    const memory = new TrayMemory();
    const store = new TranscriptStore();
    store.beginUserTurn('Run checks');
    // Inject standalone subagent + one sharing swarm conversationId (should be deduped) + non-agent job
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub-dup',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawInput: {
        Role: 'Alpha Worker',
        Prompt: 'work',
      },
      rawOutput: { conversationId: 'conv-alpha' },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sub-only',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: {
        TypeName: 'research',
        Role: 'Codebase Scout',
        Prompt: 'Inspect router.ts',
      },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-job-1',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { CommandLine: 'bun test' },
      rawOutput: { BackgroundTaskId: 'bg-1', Output: '1 passed' },
    });

    const swarm = makeSwarmSnapshot([
      { name: 'alpha', role: 'worker', status: 'working', killed: false, conversationId: 'conv-alpha' },
    ]);
    const baseJobs = store.getBackgroundJobsSnapshot();
    const settledJob = {
      id: 'job-test-1',
      toolCallId: 'tc-job-1',
      type: 'bash' as const,
      status: 'completed' as const,
      label: 'bun test',
      command: 'bun test',
      outputText: '1 passed',
      isDetached: true,
      startedAt: now - 4000,
      endedAt: now - 1000,
      tookMs: 3000,
      turnIndex: 0,
    };
    const jobs: BackgroundJobsSnapshot = {
      ...baseJobs,
      recent: [settledJob, ...baseJobs.recent],
      all: [...baseJobs.running, settledJob, ...baseJobs.recent],
    };

    const snap = buildTraySnapshot(
      {
        swarmSnapshot: swarm,
        turns: store.turns,
        jobs,
        isStreaming: true,
        now,
      },
      memory,
    );

    const agentRefs = snap.items.filter(i => i.item === 'agent').map(i => i.ref);
    expect(agentRefs).toContain('swarm:alpha');
    expect(agentRefs).toContain('subagent:tc-sub-only:Codebase Scout');
    // Deduped because conv-alpha belongs to swarm:alpha
    expect(agentRefs).not.toContain('subagent:conv-alpha');
    expect(snap.main).toBe('working');

    const jobRef = snap.items.find(i => i.item === 'job')?.ref;
    expect(jobRef).toBe('job:job-test-1');
    if (jobRef) {
      memory.dismissed.add(jobRef);
      const afterDismiss = buildTraySnapshot(
        {
          swarmSnapshot: swarm,
          turns: store.turns,
          jobs,
          isStreaming: false,
          now: now + 1000,
        },
        memory,
      );
      expect(afterDismiss.items.some(i => i.ref === jobRef)).toBe(false);
    }
  });

  test('excludes synchronous run_command and settled replayed history from tray, strips agy metadata headers, and formats short task ids', () => {
    const now = Date.now();
    const memory = new TrayMemory();

    // 1. Live synchronous failed `run_command` stays in `/jobs` (`jobs.all`) but NEVER enters `omp.tray`
    const liveStore = new TranscriptStore();
    liveStore.beginUserTurn('Check types');
    liveStore.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_138175676398864111',
      title: 'run_command',
      kind: 'execute',
      status: 'failed',
      rawInput: { CommandLine: 'rg missing src/' },
      rawOutput: {
        Output: 'Created At: 2026-12-03T13:44:00Z\nCompleted At: 2026-12-03T13:44:01Z\nCommand exited with code 1',
      },
    });
    liveStore.finishActiveTurn('end_turn');
    const liveJobs = liveStore.getBackgroundJobsSnapshot();
    expect(liveJobs.all.some(j => j.toolCallId === 'call_138175676398864111')).toBe(true);
    expect(liveJobs.all.find(j => j.toolCallId === 'call_138175676398864111')?.isDetached).toBeUndefined();

    const syncOnlySnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: liveStore.turns,
        jobs: liveJobs,
        isStreaming: false,
        now,
      },
      memory,
    );
    expect(syncOnlySnap.items).toHaveLength(0);

    // 2. Replayed historical session with failed subagent & detached failed job starts clean in `omp.tray`
    const replayStore = new TranscriptStore();
    replayStore.beginUserTurn('Historical prompt', [], { isReplaying: true });
    replayStore.applySessionUpdate(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_replay_sub',
        title: 'invoke_subagent',
        kind: 'other',
        status: 'failed',
        rawInput: { Role: 'Old Scout', Prompt: 'search' },
        rawOutput: 'Timed out',
      },
      { isReplaying: true },
    );
    replayStore.finishActiveTurn('end_turn');
    const replayBaseJobs = replayStore.getBackgroundJobsSnapshot();
    const replayedDetachedFail = {
      id: 'sess-old/task-9',
      toolCallId: 'call_replay_detached',
      type: 'bash' as const,
      status: 'failed' as const,
      label: 'old build',
      command: 'bun run build',
      outputText: 'Created At: 2026-12-03T10:00:00Z\nError: stale failure',
      isDetached: true,
      replayed: true,
      startedAt: now - 60_000,
      endedAt: now - 50_000,
      turnIndex: 0,
    };
    const replaySnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: replayStore.turns,
        jobs: {
          ...replayBaseJobs,
          recent: [replayedDetachedFail, ...replayBaseJobs.recent],
          all: [replayedDetachedFail, ...replayBaseJobs.all],
        },
        isStreaming: false,
        now,
      },
      new TrayMemory(),
    );
    expect(replaySnap.items).toHaveLength(0);

    // 3. Live detached failed job + running `<session>/task-447` strip `Created At:` metadata and format short IDs in TrayView
    const detachedFailedJob = {
      id: 'call_138175676398864111',
      toolCallId: 'call_138175676398864111',
      type: 'bash' as const,
      status: 'failed' as const,
      label: 'bun test',
      command: 'bun test',
      outputText: [
        'Created At: 2026-12-03T13:44:00Z',
        'Completed At: 2026-12-03T13:44:02Z',
        'Task logs are available at: /tmp/task-fail.log',
        'Command exited with code 2',
        'Error: assertion mismatch',
      ].join('\n'),
      isDetached: true,
      startedAt: now - 5000,
      endedAt: now - 2000,
      tookMs: 3000,
      turnIndex: 0,
    };
    const detachedRunningJob = {
      id: 'transcript:96c05f7f-39ab-4a62-8a1f-ab3de0af0aed/task-447',
      toolCallId: 'transcript:96c05f7f-39ab-4a62-8a1f-ab3de0af0aed/task-447',
      type: 'bash' as const,
      status: 'running' as const,
      label: 'Run tests',
      command: 'bun test test/tray.test.ts',
      outputText: 'Created At: 2026-12-03T13:44:10Z\n119 pass',
      isDetached: true,
      startedAt: now - 1000,
      turnIndex: 0,
    };
    const mixedSnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: [],
        jobs: {
          ...liveJobs,
          running: [detachedRunningJob],
          recent: [detachedFailedJob],
          all: [detachedRunningJob, detachedFailedJob],
        },
        isStreaming: false,
        now,
      },
      new TrayMemory(),
    );
    expect(mixedSnap.items).toHaveLength(2);
    const failedCard = mixedSnap.items.find(i => i.ref === 'job:call_138175676398864111');
    const runningCard = mixedSnap.items.find(
      i => i.ref === 'job:transcript:96c05f7f-39ab-4a62-8a1f-ab3de0af0aed/task-447',
    );
    expect(failedCard?.item).toBe('job');
    if (failedCard?.item === 'job') {
      expect(failedCard.why).toBe('Command exited with code 2');
      expect(failedCard.output).not.toContain('Created At:');
      expect(failedCard.output).toContain('Error: assertion mismatch');
    }
    if (runningCard?.item === 'job') {
      expect(runningCard.output).toBe('119 pass');
    }

    // Caption reports `failed` clearly when only failed live items remain
    const failedOnlySnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: [],
        jobs: {
          ...liveJobs,
          running: [],
          recent: [detachedFailedJob],
          all: [detachedFailedJob],
        },
        isStreaming: false,
        now,
      },
      new TrayMemory(),
    );
    expect(failedOnlySnap.caption).toBe('1 job failed');
    expect(formatTrayCaption(failedOnlySnap.items)).toBe('1 job failed');

    // `TrayView` shortens `<uuid>/task-447` -> `task-447`, omits `call_...` IDs, and shows `Output` acts ONLY on failed cards
    const rendered = TrayView({ snapshot: mixedSnap, now, onAction: () => {} }) as Node;
    const idTexts: string[] = [];
    const cardsByRef = new Map<string, Node>();
    const visit = (n: Node): void => {
      if (n.props['role'] === 'omp.tray.id' && typeof n.props['text'] === 'string') {
        idTexts.push(n.props['text']);
      }
      if (n.props['role'] === 'omp.tray.card' && typeof n.props['ref'] === 'string') {
        cardsByRef.set(n.props['ref'], n);
      }
      for (const child of n.children) {
        if (child && typeof child === 'object' && 'props' in child) {
          visit(child as Node);
        }
      }
    };
    visit(rendered);
    expect(idTexts).toEqual(['task-447']);

    const hasRole = (root: Node | undefined, role: string): boolean => {
      if (!root) return false;
      if (root.props['role'] === role) return true;
      return root.children.some(
        c => Boolean(c && typeof c === 'object' && 'props' in c && hasRole(c as Node, role)),
      );
    };
    const renderedFailed = cardsByRef.get('job:call_138175676398864111');
    const renderedRunning = cardsByRef.get(
      'job:transcript:96c05f7f-39ab-4a62-8a1f-ab3de0af0aed/task-447',
    );
    expect(hasRole(renderedFailed, 'omp.tray.acts')).toBe(true);
    expect(hasRole(renderedFailed, 'omp.tray.out')).toBe(false);
    expect(hasRole(renderedRunning, 'omp.tray.acts')).toBe(false);
    expect(hasRole(renderedRunning, 'omp.tray.out')).toBe(true);
  });

  test('decodes file:// task log URIs for live tailing, propagates toolSummary to job title, and strips Log: metadata', async () => {
    const dir = makeTempDir('oma-job-uri-');
    const logPath = join(dir, 'task-3.log');
    const logUri = pathToFileURL(logPath).href;
    writeFileSync(
      logPath,
      'job-3 progress 1/6\njob-3 progress 2/6\njob-3 progress 3/6\njob-3 progress 4/6\njob-3 progress 5/6\n',
      'utf8',
    );

    const store = new TranscriptStore();
    store.beginUserTurn('Run staggered test jobs');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bg_3',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {
        CommandLine: 'for i in 1 2 3 4 5 6; do echo "job-3 progress $i/6"; sleep 5; done',
        toolSummary: 'Tray test job 3 (32s)',
      },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_bg_3',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: {
        output: [
          'Tool is running as a background task with task id: sess-1/task-3',
          `Task logs are available at: ${logUri}`,
          'Log output:',
          'job-3 progress 1/6',
        ].join('\n'),
      },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bg_1',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {
        CommandLine: 'for i in 1 2 3 4; do echo "job-1 progress $i/4"; sleep 3; done',
        toolSummary: 'Tray test job 1 (12s)',
      },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_bg_1',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: {
        output: [
          'Tool is running as a background task with task id: sess-1/task-1',
          `Log: ${logUri}`,
          'Log output:',
          'job-1 progress 4/4',
          'job-1 finished',
        ].join('\n'),
      },
    });
    store.completeBackgroundTask('sess-1/task-1', 'completed', Date.now());

    const jobs = store.getBackgroundJobsSnapshot();
    const bg3 = jobs.running.find(j => j.toolCallId === 'call_bg_3');
    const bg1 = jobs.recent.find(j => j.toolCallId === 'call_bg_1');
    expect(bg3).toBeDefined();
    expect(bg1).toBeDefined();
    expect(bg3?.title).toBe('Tray test job 3 (32s)');
    expect(bg1?.title).toBe('Tray test job 1 (12s)');
    expect(extractJobLogPath(bg3!)).toBe(logPath);
    expect(extractJobLogPath(bg1!)).toBe(logPath);

    // Pre-poll fallback strips `Log:` and `Log output:` headers
    const prePollSnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: store.turns,
        jobs,
        isStreaming: false,
        now: Date.now(),
      },
      new TrayMemory(),
    );
    const prePollBg3 = prePollSnap.items.find(i => i.ref === 'job:call_bg_3');
    expect(prePollBg3?.item).toBe('job');
    if (prePollBg3?.item === 'job') {
      expect(prePollBg3.name).toBe('Tray test job 3 (32s)');
      expect(prePollBg3.command).toContain('for i in 1 2 3 4 5 6');
      expect(prePollBg3.output).toBe('job-3 progress 1/6');
      expect(prePollBg3.output).not.toContain('file://');
    }

    // With SubagentActivityWatcher watching the `file://`-decoded path, running card gets live tail
    const watcher = new SubagentActivityWatcher({
      intervalMs: 25,
      onChange: () => {},
    });
    try {
      watcher.syncTargets([], [{ jobId: bg3!.id, logPath: logUri, active: true }]);
      await watcher.refreshNow();
      expect(watcher.getJobLogTail(logUri)).toEqual([
        'job-3 progress 2/6',
        'job-3 progress 3/6',
        'job-3 progress 4/6',
        'job-3 progress 5/6',
      ]);

      const tailedSnap = buildTraySnapshot(
        {
          swarmSnapshot: null,
          turns: store.turns,
          jobs,
          isStreaming: false,
          watcher,
          now: Date.now(),
        },
        new TrayMemory(),
      );
      const tailedBg3 = tailedSnap.items.find(i => i.ref === 'job:call_bg_3');
      if (tailedBg3?.item === 'job') {
        expect(tailedBg3.output).toContain('job-3 progress 5/6');
      }

      // Neither running nor done JobCards render inline `omp.tray.acts` buttons (preventing 4th-line clip)
      const rendered = TrayView({ snapshot: tailedSnap, now: Date.now(), onAction: () => {} }) as Node;
      const cards: Node[] = [];
      const walkCards = (n: Node): void => {
        if (n.props['role'] === 'omp.tray.card') cards.push(n);
        for (const child of n.children) {
          if (child && typeof child === 'object' && 'props' in child) walkCards(child as Node);
        }
      };
      walkCards(rendered);
      expect(cards.length).toBe(2);
      for (const card of cards) {
        const hasActs = card.children.some(
          c => Boolean(c && typeof c === 'object' && 'props' in c && (c as Node).props['role'] === 'omp.tray.acts'),
        );
        expect(hasActs).toBe(false);
      }
    } finally {
      watcher.dispose();
    }
  });

  test('backfills toolSummary from double-quoted transcript.jsonl PLANNER_RESPONSE args and uses short task IDs in Work Tape lane meta', async () => {
    const brainDir = makeTempDir('oma-summary-brain-');
    const sessionId = 'sess-summary-1';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptFile, '..'), { recursive: true });

    const commandLine = 'for i in 1 2 3 4; do echo "lint step $i/4"; sleep 3; done; echo "lint passed"';
    const plannerRecord = {
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-03T06:09:48Z',
      model: 'gemini-flash-worker-agy',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 100,
      tool_calls: [
        {
          name: 'run_command',
          args: {
            CommandLine: JSON.stringify(commandLine),
            toolSummary: JSON.stringify('Build lint pass (12s)'),
          },
        },
      ],
    };
    const genericRecord = {
      step_index: 11,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: '2026-12-03T06:09:56Z',
      content: [
        'Created At: 2026-12-03T14:09:56+08:00',
        `Tool is running as a background task with task id: ${sessionId}/task-678`,
        `Task Description: ${commandLine}`,
        'Task logs are available at: file:///tmp/task-678.log',
        'Log output:',
        'lint step 1/4',
      ].join('\n'),
    };
    writeFileSync(
      transcriptFile,
      `${JSON.stringify(plannerRecord)}\n${JSON.stringify(genericRecord)}\n`,
      'utf8',
    );

    const tracker = new SessionMetricsTracker({ baseBrainDir: brainDir, sessionId });
    await tracker.syncFromTranscript();

    const bgTasks = tracker.getTranscriptBackgroundTasks();
    expect(bgTasks).toHaveLength(1);
    expect(bgTasks[0]?.title).toBe('Build lint pass (12s)');
    expect(tracker.getCommandSummary(commandLine)).toBe('Build lint pass (12s)');

    // ACP `run_command` omits `toolSummary`; `applyTranscriptBackgroundTasks` backfills `title` onto existing task
    const store = new TranscriptStore();
    store.beginUserTurn('Start jobs');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1311051681938001',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: commandLine },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1311051681938001',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: {
        output: `Tool is running as a background task with task id: ${sessionId}/task-678\nLog output:\nlint step 1/4`,
      },
    });
    const backfilled = store.syncTranscriptBackgroundTasks(bgTasks);
    expect(backfilled).toBe(true);

    const jobs = store.getBackgroundJobsSnapshot();
    const snap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: store.turns,
        jobs,
        isStreaming: false,
        commandSummaries: tracker.getCommandSummaries(),
        now: Date.now(),
      },
      new TrayMemory(),
    );
    const jobCard = snap.items.find(i => i.ref === 'job:call_1311051681938001');
    expect(jobCard?.item).toBe('job');
    if (jobCard?.item === 'job') {
      expect(jobCard.name).toBe('Build lint pass (12s)');
    }

    // `commandSummaries` fallback works even on a job item lacking `title`
    const withoutTitleJobs: BackgroundJobsSnapshot = {
      ...jobs,
      running: jobs.running.map(j => ({ ...j, title: undefined })),
      all: jobs.all.map(j => ({ ...j, title: undefined })),
    };
    const fallbackSnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: [],
        jobs: withoutTitleJobs,
        isStreaming: false,
        commandSummaries: tracker.getCommandSummaries(),
        now: Date.now(),
      },
      new TrayMemory(),
    );
    const fallbackCard = fallbackSnap.items.find(i => i.ref === 'job:call_1311051681938001');
    if (fallbackCard?.item === 'job') {
      expect(fallbackCard.name).toBe('Build lint pass (12s)');
    }

    // Work Tape lane meta uses short `task-678 · bash` rather than raw `call_131105...`
    const tape = buildTapeView(snap, undefined, jobs, Date.now());
    const lane = tape.lanes.find(l => l.ref === 'job:call_1311051681938001');
    expect(lane?.name).toBe('Build lint pass (12s)');
    expect(lane?.meta).toBe('task-678 · bash');
  });
});

describe('ComposerView working phase intent & AppController Fleet Tray integration', () => {
  test('resolveStreamingWorkingPhase prioritizes explicit tool intent', () => {
    const store = new TranscriptStore();
    store.beginUserTurn('Check auth');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-intent-1',
      title: 'read_file src/auth.ts',
      kind: 'read',
      status: 'in_progress',
      rawInput: { intent: 'Reading authentication middleware' },
    });
    const activeTurn = store.turns[0];
    const phase = resolveStreamingWorkingPhase(activeTurn, Date.now() - 1000);
    expect(phase.label).toBe('Reading authentication middleware');
  });

  test('renders omp.tray when tern advertises tray, hides omp.hud and oma.swarm.fx, peeks Swarm card inline and opens detail overlay on tray.open, opens Swarm Board on agents.open, converges to quiet, toggles Work Tape, and falls back on FeaturesEvent', async () => {
    const tmp = makeTempDir('oma-tray-ctrl-');
    const brainDir = join(tmp, 'brain');
    const sessionId = 'sess-tray-swarm';
    const host = new TestTernHost(['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'tray']);

    const harness = await createTestController({
      tmp,
      host,
      newSessionId: sessionId,
      controllerOptions: {
        baseBrainDir: brainDir,
        swarmPollIntervalMs: 30,
      },
    });

    const swarmDir = join(brainDir, sessionId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    const alphaTranscript = getTranscriptPath('conv-alpha', { baseBrainDir: brainDir });
    mkdirSync(join(alphaTranscript, '..'), { recursive: true });
    writeFileSync(
      alphaTranscript,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'anthropic/claude-sonnet-4-6:high',
        created_at: new Date().toISOString(),
        input_tokens: 4000,
        cache_read_tokens: 1000,
        output_tokens: 120,
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/router.ts', StartLine: 1, EndLine: 20 } }],
      })}\n`,
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'swarm.json'),
      JSON.stringify({ version: 1, backend: 'local', swarm_id: sessionId, created_at: new Date().toISOString() }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Tray Swarm',
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: sessionId, killed: false },
          alpha: { role: 'worker', phase: 'RUNNING', wake_mode: 'working', conversation_id: 'conv-alpha', applied_model: 'anthropic/claude-sonnet-4-6:high', killed: false, last_read_seq: 0 },
          beta: { role: 'worker', phase: 'RUNNING', wake_mode: 'working', conversation_id: 'conv-beta', applied_model: 'gemini-4-neon', killed: false, last_read_seq: 1 },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '@alpha @beta Go!', time: '2026-12-03 10:00:00' })}\n`,
      'utf8',
    );

    await harness.boot();
    try {
      expect(ENABLE_SWARM_ORBIT_FX).toBe(false);
      await waitFor(() => {
        const items = harness.controller.store.getState().traySnapshot?.items ?? [];
        const alpha = items.find(i => i.ref === 'swarm:alpha');
        return items.length === 2 && Boolean(alpha && alpha.item === 'agent' && alpha.text.includes('router.ts:1-20'));
      });

      let wire = harness.replayWire();
      const trayNode = wire.get('dock.tray');
      const hudNode = wire.get('dock.hud');
      expect(trayNode?.p['role']).toBe('omp.tray');
      expect(trayNode?.p['quiet']).toBeUndefined();
      expect(hudNode?.p['role']).toBe('omp.hud');
      expect(hudNode?.p['hidden']).toBe(true);
      expect(wire.has('dock.activity')).toBe(true);
      expect(wire.has('dock.composer.swarm-fx')).toBe(false);

      // Live tool line from alpha's transcript.jsonl appears in alpha's card and Swarm cards allow Peek
      const alphaTextNode = [...wire.values()].find(
        n => n.p['role'] === 'omp.tray.card' && n.p['ref'] === 'swarm:alpha',
      );
      expect(alphaTextNode).toBeDefined();
      expect(alphaTextNode?.p['look']).toBeUndefined();
      const alphaDoingNode = [...wire.values()].find(
        n => alphaTextNode && n.id.startsWith(`${alphaTextNode.id}.doing.call`),
      );
      expect(JSON.stringify(alphaDoingNode?.p['spans'] ?? [])).toContain('router.ts:1-20');
      const alphaTimeNode = [...wire.values()].find(
        n => alphaTextNode && n.p['role'] === 'omp.tray.time' && n.id.startsWith(`${alphaTextNode.id}.`),
      );
      expect(alphaTimeNode?.p['format']).toBe('clock');
      const alphaToolCountNode = [...wire.values()].find(
        n => alphaTextNode && n.p['role'] === 'omp.tray.tools' && n.id.startsWith(`${alphaTextNode.id}.`),
      );
      expect(alphaToolCountNode).toBeDefined();

      // Clicking a Swarm card emits tray.peek -> expands inline Peek instead of opening Swarm Board
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: alphaTextNode!.id,
        act: 'tray.peek',
        value: 'swarm:alpha',
      });
      await waitFor(() => harness.controller.store.getState().traySnapshot?.peekRef === 'swarm:alpha');
      expect(harness.controller.store.getState().swarmBoardOpen).toBe(false);
      wire = harness.replayWire();
      expect(wire.get('dock.tray')?.p['peek']).toBe('swarm:alpha');
      const peekEvNodes = [...wire.values()].filter(n => n.p['role'] === 'omp.tray.ev.text');
      expect(peekEvNodes.some(n => String(n.p['text']).includes('router.ts:1-20'))).toBe(true);

      // Opening the Swarm card (`tray.open`) opens the read-only subagent detail overlay rather than Swarm Board
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: alphaTextNode!.id,
        act: 'tray.open',
        value: 'swarm:alpha',
      });
      await waitFor(() => harness.controller.store.getState().infoOverlay?.kind === 'subagent');
      expect(harness.controller.store.getState().swarmBoardOpen).toBe(false);
      const alphaDetail = harness.controller.store.getState().infoOverlay?.subagentDetail;
      expect(alphaDetail?.ref).toBe('swarm:alpha');
      expect(alphaDetail?.name).toBe('alpha');
      expect(alphaDetail?.agentType).toBe('worker');
      expect(alphaDetail?.task).toContain('Go!');
      expect(alphaDetail?.tail.some(ev => ev.text.includes('router.ts:1-20'))).toBe(true);

      // Close detail overlay via Esc, verify flat `act=ref` fallback (`tray.peek=swarm:beta`) also expands Peek inline
      host.input.emit('\x1b');
      await waitFor(() => harness.controller.store.getState().infoOverlay === null);
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: 'dock.composer',
        act: 'tray.peek=swarm:beta',
      });
      await waitFor(() => harness.controller.store.getState().traySnapshot?.peekRef === 'swarm:beta');
      expect(harness.controller.store.getState().swarmBoardOpen).toBe(false);
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: 'dock.composer',
        act: 'tray.peek=swarm:beta',
      });
      await waitFor(() => harness.controller.store.getState().traySnapshot?.peekRef === undefined);

      // `agents.open` (Alt+S) remains the dedicated Swarm Board shortcut when a Swarm is active
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: trayNode!.id,
        act: 'agents.open',
      });
      await waitFor(() => harness.controller.store.getState().swarmBoardOpen === true);
      host.input.emit('\x1b');
      await waitFor(() => harness.controller.store.getState().swarmBoardOpen === false);

      // Work Tape (`fleet.tape=on` -> Esc)
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: trayNode!.id,
        act: 'fleet.tape',
        value: 'on',
      });
      await waitFor(() => harness.controller.store.getState().tapeOpen === true);
      expect(harness.controller.currentSurfaceFocus).toBeNull();
      wire = harness.replayWire();
      expect(wire.get('layer.tape')?.p['role']).toBe('omp.overlay.tape');
      expect(wire.get('layer.tape.tape')?.p['role']).toBe('omp.tape');

      host.input.emit('\x1b');
      await waitFor(() => harness.controller.store.getState().tapeOpen === false);
      expect(harness.controller.currentSurfaceFocus).toBe(AppController.EDITOR_FOCUS_ID);

      // When all workers settle to wake_mode='mentions', tray enters quiet: true (`[✓ 2]` mode)
      writeFileSync(
        join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'Tray Swarm',
          members: {
            coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: sessionId, killed: false },
            alpha: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: 'conv-alpha', killed: false, last_read_seq: 2 },
            beta: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: 'conv-beta', killed: false, last_read_seq: 2 },
          },
        }),
        'utf8',
      );
      appendFileSync(
        join(swarmDir, 'board.jsonl'),
        `${JSON.stringify({ seq: 2, agent: 'alpha', text: '@coordinator [done] Complete', time: '2026-12-03 10:01:00' })}\n`,
        'utf8',
      );
      await waitFor(() => harness.controller.store.getState().traySnapshot?.quiet === true);
      wire = harness.replayWire();
      expect(wire.get('dock.tray')?.p['quiet']).toBe(true);

      // Waking beta back to working re-expands tray (`quiet` cleared)
      writeFileSync(
        join(swarmDir, 'members.json'),
        JSON.stringify({
          title: 'Tray Swarm',
          members: {
            coordinator: { role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: sessionId, killed: false },
            alpha: { role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', conversation_id: 'conv-alpha', killed: false, last_read_seq: 2 },
            beta: { role: 'worker', phase: 'RUNNING', wake_mode: 'working', conversation_id: 'conv-beta', killed: false, last_read_seq: 2 },
          },
        }),
        'utf8',
      );
      await waitFor(() => harness.controller.store.getState().traySnapshot?.quiet === false);
      wire = harness.replayWire();
      expect(wire.get('dock.tray')?.p['quiet']).toBeUndefined();

      // Removing `'tray'` feature falls back to legacy `omp.hud` (`oma.bee.hud`)
      host.input.emitTspEvent({
        ev: 'features',
        features: ['blobs', 'settle', 'dock', 'scroll', 'font', 'aside'],
      });
      await waitFor(() => harness.controller.store.getState().supportsTray === false);
      wire = harness.replayWire();
      expect(wire.has('dock.tray')).toBe(false);
      expect(wire.get('dock.hud')?.p['hidden']).toBeUndefined();
      expect(wire.has('dock.hud.running.agents.bee')).toBe(true);
    } finally {
      await harness.shutdown();
    }
  });

  test('isolates finished Wave 1 jobs and standalone subagents once Wave 2 starts after quiet settlement', () => {
    const memory = new TrayMemory();
    const store = new TranscriptStore();
    store.beginUserTurn('Wave 1');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_wave1_job',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'bun run build', toolSummary: 'Bundle check (32s)' },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_wave1_job',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: {
        output: 'Tool is running as a background task with task id: sess-1/task-wave1\nLog output:\nok',
      },
    });
    store.syncTranscriptBackgroundTasks([
      {
        taskId: 'sess-1/task-wave1',
        stepIndex: 1,
        description: 'bun run build',
        title: 'Bundle check (32s)',
        status: 'completed',
        endedAt: 4000,
      },
    ]);
    store.beginUserTurn('Wave 1 subagent');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_wave1',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'wave1-helper', Prompt: 'search' },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_sub_wave1',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawOutput: 'done',
    });
    store.finishActiveTurn('end_turn');

    // Wave 1 settles -> quiet: true
    const wave1Settled = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: store.turns,
        jobs: store.getBackgroundJobsSnapshot(),
        isStreaming: false,
        now: 5000,
      },
      memory,
    );
    expect(wave1Settled.quiet).toBe(true);
    expect(wave1Settled.items.map(i => i.ref)).toContain('job:call_wave1_job');
    expect(wave1Settled.items.map(i => i.ref)).toContain('subagent:call_sub_wave1:wave1-helper');

    // Wave 2 starts with a live Swarm -> Wave 1 settled items stay archived out of Wave 2
    const wave2Swarm: SwarmBoardSnapshot = {
      sessionId: 'sess-wave2',
      swarmDir: '/tmp/swarm',
      title: 'Audit',
      meta: { version: 1, backend: 'local', swarmId: 'swarm-w2', createdAt: '2026-12-03 10:05:00' },
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        { name: 'tray-ui', role: 'worker', status: 'working', killed: false, messageCount: 0 },
      ],
      memberByName: {
        coordinator: { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        'tray-ui': { name: 'tray-ui', role: 'worker', status: 'working', killed: false, messageCount: 0 },
      },
      messageCounts: { coordinator: 1 },
      messages: [
        {
          seq: 1,
          agent: 'coordinator',
          text: '@tray-ui Inspect TrayView.tsx',
          time: '2026-12-03 10:05:00',
          badges: [],
          mentions: ['tray-ui'],
          summary: '@tray-ui Inspect TrayView.tsx',
        },
      ],
      latestSeq: 1,
      counts: {
        totalMembers: 2,
        activeMembers: 2,
        workingMembers: 2,
        waitingMembers: 0,
        stoppedMembers: 0,
        killedMembers: 0,
        totalMessages: 1,
        skippedCorruptLines: 0,
      },
      isSwarmActive: true,
      workingMembers: ['coordinator', 'tray-ui'],
      loadedAt: 6000,
    };
    const wave2Active = buildTraySnapshot(
      {
        swarmSnapshot: wave2Swarm,
        turns: store.turns,
        jobs: store.getBackgroundJobsSnapshot(),
        isStreaming: true,
        now: 6500,
      },
      memory,
    );
    expect(wave2Active.quiet).toBe(false);
    expect(wave2Active.items.map(i => i.ref)).toEqual(['swarm:tray-ui']);

    // Wave 2 settles -> Wave 1 items remain excluded from quiet `[✓ N]`
    const wave2Settled = buildTraySnapshot(
      {
        swarmSnapshot: {
          ...wave2Swarm,
          members: wave2Swarm.members.map(m =>
            m.name === 'tray-ui' ? { ...m, status: 'waiting', messageCount: 1 } : m,
          ),
          messages: [
            ...wave2Swarm.messages,
            {
              seq: 2,
              agent: 'tray-ui',
              text: '[done] TrayView clean',
              time: '2026-12-03 10:05:10',
              badges: extractMessageBadges('[done] TrayView clean'),
              mentions: [],
              summary: '[done] TrayView clean',
            },
          ],
          isSwarmActive: false,
          workingMembers: ['coordinator'],
        },
        turns: store.turns,
        jobs: store.getBackgroundJobsSnapshot(),
        isStreaming: false,
        now: 10000,
      },
      memory,
    );
    expect(wave2Settled.quiet).toBe(true);
    expect(wave2Settled.items.map(i => i.ref)).toEqual(['swarm:tray-ui']);

    memory.reset();
    expect(memory.archived.size).toBe(0);
    expect(memory.wasQuiet).toBe(true);
  });

  test('SubagentActivityWatcher decodes double-quoted agy args, ignores Error: file lines on DONE calls, and resets on zero truncation', async () => {
    const brainDir = makeTempDir('oma-watch-decode-');
    const convId = 'conv-decode-1';
    const filePath = getTranscriptPath(convId, { baseBrainDir: brainDir });
    mkdirSync(join(filePath, '..'), { recursive: true });

    const records = [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:00Z',
        model: 'claude-sonnet-4-6-agy',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('rg "Search Tern" src/'),
              toolSummary: JSON.stringify('Search Tern'),
            },
          },
          {
            name: 'read_file',
            args: {
              Path: JSON.stringify('/repo/src/sample.ts'),
              StartLine: JSON.stringify('10'),
              EndLine: JSON.stringify('42'),
            },
          },
          {
            name: 'edit_file',
            args: {
              Path: '/repo/src/sample.ts',
              Target: JSON.stringify('line1\nline2'),
              Replacement: JSON.stringify('line1\nline2\nline3\nline4'),
            },
          },
        ],
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-03T10:00:01Z',
        content: 'Completed At: 2026-12-03T10:00:01Z',
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-03T10:00:02Z',
        content: 'Error: this comment line inside the read file must not mark ok reads as err',
      },
      {
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-03T10:00:03Z',
        content: 'Completed At: 2026-12-03T10:00:03Z',
      },
    ];
    writeFileSync(filePath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    const watcher = new SubagentActivityWatcher({
      pathOpts: { baseBrainDir: brainDir },
      now: () => 1_764_756_005_000,
      onChange: () => {},
    });
    try {
      watcher.syncTargets([{ conversationId: convId, active: true }], []);
      await watcher.refreshNow();

      const snap = watcher.getSnapshot(convId);
      expect(snap).toBeDefined();
      expect(snap?.toolCount).toBe(3);
      const [runEv, readEv, editEv] = snap?.spans ?? [];
      expect(runEv?.verb).toBe('Run');
      expect(runEv?.subject).toBe('Search Tern');
      expect(runEv?.state).toBe('ok');
      expect(readEv?.subject).toBe('sample.ts:10-42');
      expect(readEv?.state).toBe('ok');
      expect(editEv?.added).toBe(2);
      expect(editEv?.removed).toBe(0);

      // Truncate transcript cleanly to 0 bytes -> refreshNow must emit changed and clear spans
      writeFileSync(filePath, '', 'utf8');
      const changedOnTruncate = await watcher.refreshNow();
      expect(changedOnTruncate).toBe(true);
      const resetSnap = watcher.getSnapshot(convId);
      expect(resetSnap?.toolCount).toBe(0);
      expect(resetSnap?.recentTools).toHaveLength(0);
    } finally {
      watcher.dispose();
    }
  });

  test('polishes Swarm card text, strips -agy suffix, updates provisional duration with hintEnd, stabilizes DoneCard name, and keeps newest 8 settled jobs', () => {
    expect(formatTrayModelLabel('claude-sonnet-4-6-agy')).toBe('claude-sonnet-4-6');
    expect(formatTrayModelLabel('gemini-3-pro-agy-high')).toBe('gemini-3-pro · high');

    const memory = new TrayMemory();
    const t0 = Date.parse('2026-12-03T10:00:00Z');

    // Swarm worker settles initially without authoritative hintEnd -> provisional duration (now - start = 9s)
    const swarmBase: SwarmBoardSnapshot = {
      sessionId: 'sess-polish',
      swarmDir: '/tmp/swarm',
      title: 'Polish',
      meta: { version: 1, backend: 'local', swarmId: 'swarm-p', createdAt: '2026-12-03T10:00:00Z' },
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        {
          name: 'w1',
          role: 'worker',
          status: 'waiting',
          killed: false,
          model: 'claude-sonnet-4-6-agy',
          messageCount: 1,
        },
      ],
      memberByName: {
        coordinator: { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        w1: {
          name: 'w1',
          role: 'worker',
          status: 'waiting',
          killed: false,
          model: 'claude-sonnet-4-6-agy',
          messageCount: 1,
        },
      },
      messageCounts: { coordinator: 1, w1: 1 },
      messages: [
        {
          seq: 1,
          agent: 'coordinator',
          text: '@w1 Audit TrayView clock formatting',
          time: '2026-12-03T10:00:00Z',
          badges: [],
          mentions: ['w1'],
          summary: '@w1 Audit TrayView clock formatting',
        },
        {
          seq: 2,
          agent: 'w1',
          text: '@coordinator [done] Audited TrayView cleanly',
          time: '',
          badges: extractMessageBadges('[done]'),
          mentions: ['coordinator'],
          summary: '@coordinator [done] Audited TrayView cleanly',
        },
      ],
      latestSeq: 2,
      counts: {
        totalMembers: 2,
        activeMembers: 2,
        workingMembers: 1,
        waitingMembers: 1,
        stoppedMembers: 0,
        killedMembers: 0,
        totalMessages: 2,
        skippedCorruptLines: 0,
      },
      isSwarmActive: false,
      workingMembers: ['coordinator'],
      loadedAt: t0 + 9000,
    };

    const snapProvisional = buildTraySnapshot(
      {
        swarmSnapshot: swarmBase,
        turns: [],
        jobs: emptyJobsSnapshot(),
        isStreaming: false,
        now: t0 + 9000,
      },
      memory,
    );
    const w1Prov = snapProvisional.items.find(i => i.ref === 'swarm:w1');
    expect(w1Prov?.item).toBe('agent');
    if (w1Prov?.item === 'agent') {
      expect(w1Prov.text).toBe('Audited TrayView cleanly');
      expect(w1Prov.task).toBe('Audit TrayView clock formatting');
      expect(w1Prov.look).toBe(true);
      expect(w1Prov.model).toBe('claude-sonnet-4-6');
      expect(w1Prov.duration).toBe(9000);
    }

    // Next frame provides authoritative board message time (t0 + 5500ms) -> duration updates cleanly
    const snapAuthoritative = buildTraySnapshot(
      {
        swarmSnapshot: {
          ...swarmBase,
          messages: [
            swarmBase.messages[0]!,
            {
              ...swarmBase.messages[1]!,
              time: '2026-12-03T10:00:05.500Z',
            },
          ],
        },
        turns: [],
        jobs: emptyJobsSnapshot(),
        isStreaming: false,
        now: t0 + 12_000,
      },
      memory,
    );
    const w1Auth = snapAuthoritative.items.find(i => i.ref === 'swarm:w1');
    if (w1Auth?.item === 'agent') {
      expect(w1Auth.duration).toBe(5500);
    }

    // DoneCard name updates when `N done` transitions to `N more done` on active -> quiet overflow
    const manyMemory = new TrayMemory();
    const store = new TranscriptStore();
    for (let i = 1; i <= 49; i++) {
      store.beginUserTurn(`Agent ${i}`);
      store.applySessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: `done-${i}`,
        title: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Role: `worker-${i}`, Prompt: `task ${i}` },
      });
      if (i < 49) {
        store.applySessionUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: `done-${i}`,
          title: 'invoke_subagent',
          kind: 'other',
          status: 'completed',
          rawOutput: `ok ${i}`,
        });
      }
    }
    const activeDone = buildTraySnapshot(
      { swarmSnapshot: null, turns: store.turns, jobs: emptyJobsSnapshot(), isStreaming: true, now: 10000 },
      manyMemory,
    );
    expect(activeDone.items.find(i => i.item === 'done')?.name).toBe('48 done');

    // Finish agent 49 -> quiet limit = 48 so restDone = 1 (`1 more done`)
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'done-49',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawOutput: 'ok 49',
    });
    const quietDone = buildTraySnapshot(
      { swarmSnapshot: null, turns: store.turns, jobs: emptyJobsSnapshot(), isStreaming: false, now: 11000 },
      manyMemory,
    );
    expect(quietDone.items.find(i => i.item === 'done')?.name).toBe('1 more done');

    // Verify `keepStableFaces` compares `DoneCard.name` even when `count`, `names`, and `entries` match
    const disMem = new TrayMemory();
    disMem.dismissed.add('subagent:dis-1:dismissed-one');
    const disStore = new TranscriptStore();
    disStore.beginUserTurn('Dismissed + Live');
    disStore.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'dis-1',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'dismissed-one', Prompt: 'task 1' },
    });
    disStore.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'dis-1',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawOutput: 'ok 1',
    });
    disStore.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'dis-2',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'still-running', Prompt: 'task 2' },
    });
    const disActiveSnap = buildTraySnapshot(
      { swarmSnapshot: null, turns: disStore.turns, jobs: emptyJobsSnapshot(), isStreaming: true, now: 10000 },
      disMem,
    );
    const disActiveDone = disActiveSnap.items.find(i => i.item === 'done');
    expect(disActiveDone?.item).toBe('done');
    expect(disActiveDone?.name).toBe('1 done');

    disStore.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'dis-2',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'completed',
      rawOutput: 'ok 2',
    });
    const disQuietSnap = buildTraySnapshot(
      { swarmSnapshot: null, turns: disStore.turns, jobs: emptyJobsSnapshot(), isStreaming: false, now: 11000 },
      disMem,
    );
    const disQuietDone = disQuietSnap.items.find(i => i.item === 'done');
    expect(disQuietDone?.item).toBe('done');
    if (disActiveDone?.item === 'done' && disQuietDone?.item === 'done') {
      expect(disQuietDone.count).toBe(disActiveDone.count);
      expect(disQuietDone.names).toBe(disActiveDone.names);
      expect(disQuietDone.entries).toBe(disActiveDone.entries);
      expect(disQuietDone.name).toBe('1 more done');
    }

    // Keep newest 8 settled non-failed detached jobs (drops oldest 2 of 10)
    const manyJobs: BackgroundJobsSnapshot['all'][number][] = Array.from({ length: 10 }, (_, idx) => ({
      id: `job-${idx + 1}`,
      type: 'bash',
      label: `job-${idx + 1}`,
      title: `Job ${idx + 1}`,
      command: `echo ${idx + 1}`,
      status: 'completed',
      turnIndex: 0,
      startedAt: 1000 + idx * 100,
      endedAt: 1500 + idx * 100,
      outputText: `out ${idx + 1}`,
      toolCallId: `job-${idx + 1}`,
      isDetached: true,
    }));
    const jobsSnap = buildTraySnapshot(
      {
        swarmSnapshot: null,
        turns: [],
        jobs: {
          ...emptyJobsSnapshot(),
          all: manyJobs,
          recent: manyJobs,
        },
        isStreaming: false,
        now: 10_000,
      },
      new TrayMemory(),
    );
    expect(jobsSnap.items.filter(i => i.item === 'job').map(i => i.name)).toEqual([
      'Job 3',
      'Job 4',
      'Job 5',
      'Job 6',
      'Job 7',
      'Job 8',
      'Job 9',
      'Job 10',
    ]);
  });

  test('TrayView renders clock elapsed, dot-separated tool count, Peek waiting dot, and truncated non-empty job output', () => {
    const collectNodes = (root: Node): Node[] => {
      const out: Node[] = [];
      const walk = (n: Node) => {
        out.push(n);
        for (const child of n.children) {
          if (child && typeof child === 'object' && 'props' in child) {
            walk(child as Node);
          }
        }
      };
      walk(root);
      return out;
    };

    const view = TrayView({
      snapshot: {
        items: [
          {
            item: 'agent',
            source: 'swarm',
            key: 'agent:swarm:w',
            ref: 'swarm:w',
            name: 'tray-ui',
            status: 'running',
            aria: 'tray-ui',
            look: true,
            why: '',
            acted: 1000,
            waiting: true,
            unread: 0,
            tool: '',
            text: 'Waiting on board',
            added: 0,
            removed: 0,
            callFailed: false,
            type: '',
            model: 'claude-sonnet-4-6',
            tools: 53,
            stats: '18%',
            start: 1000,
            duration: 192_000,
            openable: true,
          },
          {
            item: 'job',
            key: 'job:empty',
            ref: 'job:empty',
            name: 'Silent job',
            status: 'running',
            aria: 'Silent job',
            look: false,
            start: 1000,
            duration: undefined,
            output: '',
            command: '',
            why: '',
          },
          {
            item: 'job',
            key: 'job:noisy',
            ref: 'job:noisy',
            name: 'Noisy job',
            status: 'running',
            aria: 'Noisy job',
            look: true,
            start: 1000,
            duration: undefined,
            output: 'running step 1',
            command: '',
            why: '',
          },
        ],
        quiet: false,
        main: 'idle',
        caption: undefined,
        focusSeq: 0,
        peekRef: 'swarm:w',
        peekDetail: { task: 'Check TrayView', tail: [] },
        revisionKey: 'rev-view',
      },
      now: 193_000,
      onAction: () => {},
    }) as Node;

    const nodes = collectNodes(view);
    const timeNodes = nodes.filter(n => n.props['role'] === 'omp.tray.time');
    expect(timeNodes.length).toBeGreaterThan(0);
    for (const tn of timeNodes) {
      expect(tn.props['format']).toBe('clock');
    }

    const toolRow = nodes.find(n => n.props['role'] === 'omp.tray.tools');
    const toolCountChild = collectNodes(toolRow!).find(
      n => n.kind === 'text' && Array.isArray(n.props['spans']),
    );
    expect(toolCountChild?.props['spans']).toEqual([{ t: ' · ', s: 'dim' }, { t: '53' }]);

    const peekHead = nodes.find(n => n.props['role'] === 'omp.tray.peek.head');
    const peekDot = collectNodes(peekHead!).find(n => n.props['role'] === 'omp.tray.dot');
    expect(peekDot?.props['spans']).toEqual([{ t: '●', s: 'accent' }]);

    const jobCards = nodes.filter(
      n => n.props['role'] === 'omp.tray.card' && n.props['item'] === 'job',
    );
    expect(jobCards).toHaveLength(2);
    expect(collectNodes(jobCards[0]!).some(n => n.props['role'] === 'omp.tray.out')).toBe(false);
    const noisyOut = collectNodes(jobCards[1]!).find(n => n.props['role'] === 'omp.tray.out');
    expect(noisyOut?.props['truncate']).toBe('end');
  });

  test('archives settled Swarm wave before standalone subagents, shows all 3 parallel invoke_subagent cards, and hides literal inherit model', () => {
    const memory = new TrayMemory();
    const settledSwarm: SwarmBoardSnapshot = {
      sessionId: 'sess-swarm-wave1',
      swarmDir: '/tmp/swarm-w1',
      title: 'Tray Audit',
      meta: { version: 1, backend: 'local', swarmId: 'swarm-w1', createdAt: '2026-12-03T10:00:00Z' },
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        { name: 'monitor', role: 'worker', status: 'waiting', killed: false, messageCount: 0 },
        { name: 'tray-ui', role: 'worker', status: 'waiting', killed: false, messageCount: 1 },
        { name: 'tray-state', role: 'worker', status: 'waiting', killed: false, messageCount: 1 },
      ],
      memberByName: {
        coordinator: { name: 'coordinator', role: 'coordinator', status: 'working', killed: false, messageCount: 1 },
        monitor: { name: 'monitor', role: 'worker', status: 'waiting', killed: false, messageCount: 0 },
        'tray-ui': { name: 'tray-ui', role: 'worker', status: 'waiting', killed: false, messageCount: 1 },
        'tray-state': { name: 'tray-state', role: 'worker', status: 'waiting', killed: false, messageCount: 1 },
      },
      messageCounts: { coordinator: 1, 'tray-ui': 1, 'tray-state': 1 },
      messages: [
        { seq: 1, agent: 'tray-ui', time: '2026-12-03T10:00:10Z', text: '[done] UI clean', badges: extractMessageBadges('[done]'), mentions: [], summary: '[done] UI clean' },
        { seq: 2, agent: 'tray-state', time: '2026-12-03T10:00:15Z', text: '[done] State clean', badges: extractMessageBadges('[done]'), mentions: [], summary: '[done] State clean' },
      ],
      latestSeq: 2,
      counts: {
        totalMembers: 4,
        activeMembers: 4,
        workingMembers: 1,
        waitingMembers: 3,
        stoppedMembers: 0,
        killedMembers: 0,
        totalMessages: 2,
        skippedCorruptLines: 0,
      },
      isSwarmActive: false,
      workingMembers: ['coordinator'],
      loadedAt: Date.parse('2026-12-03T10:00:20Z'),
    };

    // Wave 1 (Swarm) settles cleanly into quiet: true
    const wave1Quiet = buildTraySnapshot(
      { swarmSnapshot: settledSwarm, turns: [], jobs: emptyJobsSnapshot(), isStreaming: false, now: Date.parse('2026-12-03T10:00:20Z') },
      memory,
    );
    expect(wave1Quiet.quiet).toBe(true);
    expect(wave1Quiet.items.map(i => i.ref)).toEqual(['swarm:monitor', 'swarm:tray-ui', 'swarm:tray-state']);

    // Wave 2: launch 3 parallel standalone `invoke_subagent` calls with real agy JSON output and `Model: "inherit"`
    const store = new TranscriptStore();
    store.beginUserTurn('Launch 3 standalone subagents');
    const roles = ['UI Layout Reviewer', 'State Wave Reviewer', 'Controller Route Reviewer'];
    const convIds = ['conv-sub-1', 'conv-sub-2', 'conv-sub-3'];
    for (let i = 0; i < 3; i++) {
      const id = `tc-wave2-sub-${i + 1}`;
      store.applySessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'invoke_subagent',
        rawInput: { Role: JSON.stringify(roles[i]), TypeName: JSON.stringify('research'), Model: JSON.stringify('inherit'), Prompt: JSON.stringify(`Task ${i + 1}`) },
      });
      store.applySessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: id,
        status: 'completed',
        rawOutput: {
          output: [
            'Created At: 2026-12-03T14:48:55+08:00',
            'Completed At: 2026-12-03T14:49:00+08:00',
            'Created the following subagent:',
            JSON.stringify({ conversationId: convIds[i] }),
            'The subagent will send you a message when it has completed its task or requires guidance.',
          ].join('\n'),
        },
      });
    }
    store.finishActiveTurn('end_turn');

    const wave2Active = buildTraySnapshot(
      {
        swarmSnapshot: settledSwarm,
        turns: store.turns,
        jobs: store.getBackgroundJobsSnapshot(),
        isStreaming: false,
        now: Date.parse('2026-12-03T10:01:00Z'),
      },
      memory,
    );
    expect(wave2Active.quiet).toBe(false);
    expect(wave2Active.items.map(i => i.ref)).toEqual(['subagent:conv-sub-1', 'subagent:conv-sub-2', 'subagent:conv-sub-3']);
    for (const item of wave2Active.items) {
      if (item.item === 'agent') {
        expect(item.status).toBe('running');
        expect(item.model).toBe('');
      }
    }

    // Settle all 3 standalone subagents -> quiet: true with ONLY the 3 standalone subagents
    for (const cid of convIds) {
      store.completeBackgroundTask(cid, 'completed');
    }
    const wave2Quiet = buildTraySnapshot(
      {
        swarmSnapshot: settledSwarm,
        turns: store.turns,
        jobs: store.getBackgroundJobsSnapshot(),
        isStreaming: false,
        now: Date.parse('2026-12-03T10:01:20Z'),
      },
      memory,
    );
    expect(wave2Quiet.quiet).toBe(true);
    expect(wave2Quiet.items.map(i => i.ref)).toEqual(['subagent:conv-sub-1', 'subagent:conv-sub-2', 'subagent:conv-sub-3']);
  });

  test('backfills output-less ACP invoke_subagent calls from transcript.jsonl without mid-turn archival and settles all 3 via [Message]', async () => {
    const brainDir = makeTempDir('oma-empty-rawout-subagent-');
    const sessionId = 'sess-empty-rawout';
    const transcriptFile = getTranscriptPath(sessionId, { baseBrainDir: brainDir });
    mkdirSync(join(transcriptFile, '..'), { recursive: true });

    const tracker = new SessionMetricsTracker({ baseBrainDir: brainDir, sessionId });
    const store = new TranscriptStore();
    const memory = new TrayMemory();

    const roles = ['Tray Card Inspector', 'Transcript Sync Inspector', 'Wave Isolation Inspector'];
    const convIds = ['conv-empty-1', 'conv-empty-2', 'conv-empty-3'];

    writeFileSync(
      transcriptFile,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        step_index: 1,
        created_at: '2026-12-03T15:01:47Z',
        tool_calls: roles.map((role, idx) => ({
          name: 'invoke_subagent',
          args: {
            Role: JSON.stringify(role),
            TypeName: JSON.stringify('research'),
            Model: JSON.stringify('inherit'),
            Prompt: JSON.stringify(`Inspect task ${idx + 1}`),
          },
        })),
      })}\n`,
      'utf8',
    );

    store.beginUserTurn('Test 3 subagents');

    // Simulate real agy acp emitting sequential output-less completed updates during streaming (`isStreaming: true`)
    for (let i = 0; i < 3; i++) {
      const tcId = `tc-empty-${i + 1}`;
      store.applySessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: tcId,
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'invoke_subagent',
        rawInput: { Role: roles[i], TypeName: 'research', Model: 'inherit', Prompt: `Inspect task ${i + 1}` },
      });
      store.applySessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: tcId,
        status: 'completed',
      });
      // Mid-turn tray refresh while isStreaming: true must NOT seal earlier subagents into settled/archived
      const midSnap = buildTraySnapshot(
        { swarmSnapshot: null, turns: store.turns, jobs: store.getBackgroundJobsSnapshot(), isStreaming: true, now: 10_000 + i * 1000 },
        memory,
      );
      expect(midSnap.items).toHaveLength(i + 1);
      expect(memory.archived.size).toBe(0);

      appendFileSync(
        transcriptFile,
        `${JSON.stringify({
          type: 'GENERIC',
          source: 'MODEL',
          status: 'DONE',
          step_index: 2 + i,
          created_at: `2026-12-03T15:02:0${i}Z`,
          content: [
            'Created At: 2026-12-03T15:02:00+08:00',
            'Completed At: 2026-12-03T15:02:01+08:00',
            'Created the following subagent:',
            JSON.stringify({ conversationId: convIds[i] }),
            'The subagent will send you a message when it has completed its task.',
          ].join('\n'),
        })}\n`,
        'utf8',
      );
    }

    store.finishActiveTurn('end_turn');
    await tracker.syncFromTranscript();
    const synced = store.syncTranscriptBackgroundTasks(tracker.getTranscriptBackgroundTasks());
    expect(synced).toBe(true);

    const activeSnap = buildTraySnapshot(
      { swarmSnapshot: null, turns: store.turns, jobs: store.getBackgroundJobsSnapshot(), isStreaming: false, now: 15_000 },
      memory,
    );
    expect(activeSnap.quiet).toBe(false);
    expect(activeSnap.items).toHaveLength(3);
    expect(activeSnap.items.map(i => i.ref)).toEqual([
      'subagent:conv-empty-1',
      'subagent:conv-empty-2',
      'subagent:conv-empty-3',
    ]);
    for (let i = 0; i < 3; i++) {
      const card = activeSnap.items[i]!;
      expect(card.item).toBe('agent');
      if (card.item === 'agent') {
        expect(card.name).toBe(roles[i]!);
        expect(card.status).toBe('running');
        expect(card.model).toBe('');
      }
    }

    // Settle all 3 via transcript markdown [Message] envelopes
    appendFileSync(
      transcriptFile,
      convIds
        .map((cid, idx) =>
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM',
            step_index: 10 + idx,
            created_at: `2026-12-03T15:02:3${idx}Z`,
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T07:02:3${idx}Z sender=${cid} priority=MESSAGE_PRIORITY_HIGH content=- **Audit ${idx + 1}**: Done.\n</SYSTEM_MESSAGE>`,
          }),
        )
        .join('\n') + '\n',
      'utf8',
    );
    await tracker.syncFromTranscript();
    store.syncTranscriptBackgroundTasks(tracker.getTranscriptBackgroundTasks());

    const quietSnap = buildTraySnapshot(
      { swarmSnapshot: null, turns: store.turns, jobs: store.getBackgroundJobsSnapshot(), isStreaming: false, now: 40_000 },
      memory,
    );
    expect(quietSnap.quiet).toBe(true);
    expect(quietSnap.items.map(i => i.ref)).toEqual([
      'subagent:conv-empty-1',
      'subagent:conv-empty-2',
      'subagent:conv-empty-3',
    ]);
  });

  test('formatTrayAgentStats uses 512k window for Gemini models and preserves 200k for Claude', () => {
    const geminiStats = formatTrayAgentStats(
      {
        conversationId: 'conv-gemini',
        model: 'gemini-4-neon',
        contextTokens: 256_000,
        totalTokens: 256_000,
        toolCount: 0,
        recentTools: [],
        spans: [],
        isWaitingOnOwnWork: false,
        revision: 1,
      },
      undefined,
      undefined,
    );
    expect(geminiStats).toBe('50%');

    const claudeStats = formatTrayAgentStats(
      {
        conversationId: 'conv-claude',
        model: 'claude-sonnet-4-6',
        contextTokens: 100_000,
        totalTokens: 100_000,
        toolCount: 0,
        recentTools: [],
        spans: [],
        isWaitingOnOwnWork: false,
        revision: 1,
      },
      undefined,
      undefined,
    );
    expect(claudeStats).toBe('50%');
  });

  test('SubagentActivityWatcher tail-windows large transcripts and skips oversized lines across small read batches', async () => {
    const brainDir = makeTempDir('oma-watch-bounded-');
    const convId = 'conv-bounded-1';
    const filePath = getTranscriptPath(convId, { baseBrainDir: brainDir });
    mkdirSync(join(filePath, '..'), { recursive: true });

    const oldLines = Array.from({ length: 8 }, (_, idx) =>
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: `2026-12-03T10:00:0${idx}Z`,
        model: 'old-model',
        input_tokens: 1000,
        tool_calls: [{ name: 'read_file', args: { Path: `/old/file-${idx}.ts`, filler: 'x'.repeat(140) } }],
      }),
    );
    const oversizedMiddle = JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-03T10:01:00Z',
      content: 'Z'.repeat(500),
    });
    const recentResp = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-03T10:02:00Z',
      model: 'gemini-4-neon',
      input_tokens: 250,
      output_tokens: 50,
      content: 'Final summary line',
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: 15, Prompt: 'Check port' } }],
    });
    const recentDone = JSON.stringify({
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-03T10:02:15Z',
      content: 'Completed At: 2026-12-03T10:02:15Z',
    });

    const tailSlice = `${oversizedMiddle}\n${recentResp}\n${recentDone}\n`;
    const fullContent = `${oldLines.join('\n')}\n${tailSlice}`;
    writeFileSync(filePath, fullContent, 'utf8');

    const watcher = new SubagentActivityWatcher({
      pathOpts: { baseBrainDir: brainDir },
      maxSyncBytes: Buffer.byteLength(tailSlice, 'utf8') + 25,
      readBatchBytes: 40,
      maxLineBytes: 350,
      onChange: () => {},
    });
    try {
      watcher.syncTargets([{ conversationId: convId, active: true }], []);
      await watcher.refreshNow();

      const snap = watcher.getSnapshot(convId);
      expect(snap).toBeDefined();
      expect(snap?.model).toBe('gemini-4-neon');
      expect(snap?.totalTokens).toBe(300);
      expect(snap?.toolCount).toBe(1);
      expect(snap?.lastAssistantLine).toBe('Final summary line');
      expect(snap?.spans).toHaveLength(1);
      expect(snap?.spans[0]?.verb).toBe('Schedule');
      expect(snap?.spans[0]?.state).toBe('ok');
    } finally {
      watcher.dispose();
    }
  });
});
