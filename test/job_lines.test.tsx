import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Node } from '@stencil-hq/tern';
import {
  buildJobLines,
  extractJobTailLine,
  JOB_LINES_SHOWN,
  layoutJobLines,
  sameJobLines,
  stripAnsiSequences,
  type JobLineItem,
} from '../src/state/job_lines';
import { AppStore } from '../src/state/store';
import { SubagentActivityWatcher } from '../src/state/subagent_watcher';
import { TranscriptStore, type BackgroundJobItem, type BackgroundJobsSnapshot } from '../src/state/transcript';
import { buildTraySnapshot, TrayMemory } from '../src/state/tray';
import {
  ComposerView,
  resolveBackgroundWaitingLabel,
  resolveStreamingWorkingPhase,
  STREAMING_ASSISTANT_IDLE_MS,
} from '../src/ui/ComposerView';
import { JobLinesView } from '../src/ui/JobLinesView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  TestTernHost,
  waitFor,
} from './helpers/controller_harness';

const localTempDirs: string[] = [];

function makeTempDir(prefix = 'oma-job-lines-test-'): string {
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

function collectNodes(root: Node): Node[] {
  const out: Node[] = [root];
  for (const child of root.children) {
    if (child && typeof child === 'object' && 'props' in child) {
      out.push(...collectNodes(child as Node));
    }
  }
  return out;
}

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

function makeJob(overrides: Partial<BackgroundJobItem> & { id: string }): BackgroundJobItem {
  return {
    toolCallId: `tc-${overrides.id}`,
    type: 'bash',
    status: 'running',
    label: overrides.id,
    outputText: '',
    isDetached: true,
    startedAt: 1_000,
    turnIndex: 0,
    ...overrides,
  };
}

describe('job_lines state & layout helpers', () => {
  test('filters running detached non-agent jobs, resolves names, cleans ANSI/CR/metadata tails, and prioritizes holds in layout', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'vet.log');
    writeFileSync(
      logPath,
      'Created At: 2026-12-10T01:00:00Z\n\x1b[32mok\x1b[0m pkg/a\nspinner 10%\r\x1b[36mrunning\x1b[0m pkg/b\n',
      'utf8',
    );

    const blockingOld = makeJob({
      id: 'job-vet',
      title: 'Running go vet and full test suite',
      command: 'go vet ./...',
      outputText: `Tool is running as a background task with task id: sess/task-1\nTask logs are available at: ${pathToFileURL(logPath).href}`,
      startedAt: 2_000,
    });
    const blockingNew = makeJob({
      id: 'job-lint',
      label: 'bun run lint',
      command: 'bun run lint',
      outputText: 'Created At: 2026-12-10T01:00:05Z\nLog output:\nstep 1\rstep 2 \x1b[33mwarn\x1b[0m',
      startedAt: 4_000,
    });
    const daemonJob = makeJob({
      id: 'job-daemon',
      title: 'Dev server',
      isDaemon: true,
      outputText: 'Listening on :3000',
      startedAt: 3_000,
    });
    const subagentJob = makeJob({
      id: 'job-subagent',
      agentId: 'sub-1',
      agentKind: 'subagent',
      startedAt: 1_500,
    });
    const syncRunning = makeJob({
      id: 'job-sync',
      isDetached: false,
      startedAt: 1_800,
    });

    const watcher = new SubagentActivityWatcher({ intervalMs: 25, onChange: () => {} });
    try {
      watcher.syncTargets([], [{ jobId: blockingOld.id, logPath, active: true }]);
      await watcher.refreshNow();

      const snapshot: BackgroundJobsSnapshot = {
        ...emptyJobsSnapshot(),
        running: [blockingNew, daemonJob, blockingOld, subagentJob, syncRunning],
        all: [blockingNew, daemonJob, blockingOld, subagentJob, syncRunning],
        runningJobCount: 4,
        runningDaemonCount: 1,
      };

      const lines = buildJobLines({
        jobs: snapshot,
        watcher,
        commandSummaries: new Map([['bun run lint', 'Lint workspace']]),
      });

      expect(lines.map(l => l.id)).toEqual(['job-vet', 'job-daemon', 'job-lint']);
      expect(lines[0]).toEqual({
        id: 'job-vet',
        name: 'Running go vet and full test suite',
        tail: 'running pkg/b',
        start: 2_000,
        queued: false,
        holds: true,
      });
      expect(lines[1]?.holds).toBe(false);
      expect(lines[2]?.name).toBe('Lint workspace');
      expect(lines[2]?.tail).toBe('step 2 warn');

      const layout = layoutJobLines(lines);
      expect(JOB_LINES_SHOWN).toBe(2);
      expect(layout.more).toBe(1);
      // Both blocking jobs (`holds: true`) win over the daemon, preserving chronological order
      expect(layout.shown.map(l => l.id)).toEqual(['job-vet', 'job-lint']);

      expect(sameJobLines(lines, lines.map(l => ({ ...l })))).toBe(true);
      expect(sameJobLines(lines, lines.slice(0, 2))).toBe(false);
      expect(stripAnsiSequences('\x1b]0;title\x07\x1b[31merr\x1b[0m')).toBe('err');
      expect(
        extractJobTailLine('Created At: now\nLog output:\nprogress\rfinal line'),
      ).toBe('final line');
      expect(
        extractJobTailLine('\x1b[32mbuild\x1b[0m step 1/15\r\x1b[32mbuild\x1b[0m step 2/15\r'),
      ).toBe('build step 2/15');
      expect(
        extractJobTailLine('step 1/15\r\x1b[K'),
      ).toBe('step 1/15');
      expect(
        extractJobTailLine('first\r\ncrlf line\r\n'),
      ).toBe('crlf line');
    } finally {
      watcher.dispose();
    }
  });

  test('tails progress log files that end with trailing \\r without newlines and updates on append', async () => {
    const dir = makeTempDir();
    const crLogPath = join(dir, 'cr-progress.log');
    writeFileSync(
      crLogPath,
      '\x1b[32mbuild\x1b[0m step 1/15\r\x1b[32mbuild\x1b[0m step 2/15\r',
      'utf8',
    );

    const crJob = makeJob({
      id: 'job-cr',
      title: 'CR progress build',
      command: 'printf ...',
      outputText: `Tool is running as a background task with task id: sess/task-cr\nTask logs are available at: ${pathToFileURL(crLogPath).href}`,
      startedAt: 5_000,
    });
    const baseSnap: BackgroundJobsSnapshot = {
      ...emptyJobsSnapshot(),
      running: [crJob],
      all: [crJob],
      runningJobCount: 1,
    };

    const watcher = new SubagentActivityWatcher({ intervalMs: 25, onChange: () => {} });
    try {
      watcher.syncTargets([], [{ jobId: crJob.id, logPath: crLogPath, active: true }]);
      await watcher.refreshNow();

      const lines1 = buildJobLines({ jobs: baseSnap, watcher });
      expect(lines1[0]?.tail).toBe('build step 2/15');

      appendFileSync(crLogPath, '\x1b[32mbuild\x1b[0m step 3/15\r', 'utf8');
      await watcher.refreshNow();

      const lines2 = buildJobLines({ jobs: baseSnap, watcher });
      expect(lines2[0]?.tail).toBe('build step 3/15');
    } finally {
      watcher.dispose();
    }
  });
});

describe('JobLinesView TSP tree & ComposerView Waiting label', () => {
  test('renders omp.hud.jobs tree with hook when hanging, omits hook when standalone, and fires jobs.open', () => {
    const clicked: Array<string | undefined> = [];
    const lines: JobLineItem[] = [
      { id: 'job-a', name: 'Build app', tail: 'compiling 3/5', start: 90_000, queued: false, holds: true },
      { id: 'job-b', name: 'Queued job', tail: 'queued', start: 95_000, queued: true, holds: true },
      { id: 'job-c', name: 'Old daemon', tail: 'ready', start: 80_000, queued: false, holds: false },
    ];

    const hanging = JobLinesView({
      lines,
      hangs: true,
      now: 100_000,
      onOpenJobs: id => clicked.push(id),
    }) as Node;
    expect(hanging.props['role']).toBe('omp.hud.jobs');

    const rows = hanging.children as Node[];
    expect(rows.map(r => r.props['role'])).toEqual(['omp.hud.job', 'omp.hud.job', 'omp.hud.job.more']);

    const firstRow = rows[0]!;
    expect(firstRow.props['ref']).toBe('job-a');
    expect(firstRow.props['status']).toBe('running');
    expect(firstRow.props['actions']).toEqual({ click: 'jobs.open=job-a' });
    expect(firstRow.children.map(c => (c as Node).props['role'])).toEqual([
      'omp.hud.job.hook',
      'omp.hud.job.dot',
      'omp.hud.job.name',
      'omp.hud.job.tail',
      'omp.hud.job.time',
    ]);
    expect((firstRow.children[0] as Node).props['spans']).toEqual([]);
    expect((firstRow.children[1] as Node).props['spans']).toEqual([]);
    expect((firstRow.children[3] as Node).props['spans']).toEqual([{ t: 'compiling 3/5', s: 'dim' }]);
    expect((firstRow.children[4] as Node).props['format']).toBe('short');

    const queuedRow = rows[1]!;
    expect(queuedRow.props['status']).toBe('queued');
    expect((queuedRow.children[1] as Node).props['role']).toBe('omp.hud.job.dot.queued');

    const moreRow = rows[2]!;
    expect(moreRow.props['actions']).toEqual({ click: 'jobs.open' });
    expect(moreRow.children.map(c => (c as Node).props['role'])).toEqual(['omp.hud.job.hook', undefined]);

    // Click handlers invoke onOpenJobs with job id or undefined
    firstRow.handlers?.onClick?.({
      ev: 'action',
      sf: 's1',
      id: 'n1',
      act: 'jobs.open',
      value: 'job-a',
      raw: {},
    });
    moreRow.handlers?.onClick?.({
      ev: 'action',
      sf: 's1',
      id: 'n2',
      act: 'jobs.open',
      raw: {},
    });
    expect(clicked).toEqual(['job-a', undefined]);

    const standalone = JobLinesView({
      lines: [lines[0]!],
      hangs: false,
      now: 100_000,
      onOpenJobs: () => {},
    }) as Node;
    expect(
      collectNodes(standalone).some(n => n.props['role'] === 'omp.hud.job.hook'),
    ).toBe(false);
  });

  test('resolveBackgroundWaitingLabel formats single and multiple blocking jobs and ComposerView places jobs below activity without hook when daemon-only idle', () => {
    expect(
      resolveBackgroundWaitingLabel(undefined, [
        { id: '1', name: 'go vet and go test…', tail: '', start: 100, queued: false, holds: true },
      ]),
    ).toBe('Waiting for go vet and go test…');
    expect(
      resolveBackgroundWaitingLabel(undefined, [
        { id: '1', name: 'go vet', tail: '', start: 100, queued: false, holds: true },
        { id: '2', name: 'bun test', tail: '', start: 200, queued: false, holds: true },
      ]),
    ).toBe('Waiting for 2 background tasks…');
    expect(resolveBackgroundWaitingLabel(emptyJobsSnapshot(), [])).toBe('Background task running…');

    // Blocking background task while idle renders `Waiting for …` and `omp.hud.jobs` with `hook`
    const store = new AppStore({ supportsTray: true, supportsJobs: true, now: () => 50_000 });
    store.applySessionSnapshot({ sessionId: 'sess-blocking' });
    store.markSessionReady();
    store.transcript.beginUserTurn('Run go test');
    store.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-vet',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawInput: {
        CommandLine: 'go test ./...',
        toolSummary: 'go vet and go test',
      },
      rawOutput: {
        output: 'Tool is running as a background task with task id: sess/task-1\nLog output:\nok pkg/a',
      },
    });
    store.transcript.finishActiveTurn('end_turn');
    const jobsSnap = store.transcript.getBackgroundJobsSnapshot();
    store.setJobLines(buildJobLines({ jobs: jobsSnap }));

    const composerBlocking = ComposerView({
      state: store.getState(),
      draft: store.draft.getState(),
      plan: null,
      jobs: jobsSnap,
      hasTurns: true,
      workingStartedAt: 40_000,
      now: 50_000,
      callbacks: {
        onEdit() {},
        onUndo() {},
        onSend() {},
        onFocus() {},
        onSubmit() {},
        onStop() {},
        onRemoveAttachment() {},
        onOpenPicker() {},
        onOpenContext() {},
        onCycleMode() {},
      },
    }) as Node;

    const childRoles = (composerBlocking.children as Node[]).map(c => c.props['role']);
    expect(childRoles).toContain('omp.hud.activity');
    expect(childRoles).toContain('omp.hud.jobs');
    expect(childRoles.indexOf('omp.hud.jobs')).toBeGreaterThan(childRoles.indexOf('omp.hud.activity'));
    const allNodes = collectNodes(composerBlocking);
    const shimmerNode = allNodes.find(n => n.props['role'] === 'omp.working.label');
    expect(shimmerNode?.props['spans']).toEqual([{ t: 'Waiting for go vet and go test…', s: 'muted' }]);
    expect(allNodes.some(n => n.props['role'] === 'omp.hud.job.hook')).toBe(true);
    const editorNode = allNodes.find(n => n.kind === 'editor');
    expect(JSON.stringify(editorNode?.props['placeholder'])).toContain('Background task running…');

    // Daemon-only idle job renders standalone `omp.hud.jobs` without `omp.working` and without `hook`
    const daemonStore = new AppStore({ supportsTray: false, supportsJobs: true, now: () => 50_000 });
    daemonStore.transcript.beginUserTurn('Start daemon');
    daemonStore.transcript.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-d1',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      title: 'Start dev server',
      args: { CommandLine: 'bun run dev', IsDaemon: true },
      rawOutput: { output: 'Tool is running as a background task with task id: sess/task-d1\nLog output:\nready' },
    });
    daemonStore.transcript.finishActiveTurn('end_turn');
    const daemonJobs = daemonStore.transcript.getBackgroundJobsSnapshot();
    daemonStore.setJobLines(buildJobLines({ jobs: daemonJobs }));
    const composerDaemon = ComposerView({
      state: daemonStore.getState(),
      draft: daemonStore.draft.getState(),
      plan: null,
      jobs: daemonJobs,
      hasTurns: true,
      now: 50_000,
      callbacks: {
        onEdit() {},
        onUndo() {},
        onSend() {},
        onFocus() {},
        onSubmit() {},
        onStop() {},
        onRemoveAttachment() {},
        onOpenPicker() {},
        onOpenContext() {},
        onCycleMode() {},
      },
    }) as Node;
    const daemonNodes = collectNodes(composerDaemon);
    expect(daemonNodes.some(n => n.props['role'] === 'omp.working')).toBe(false);
    expect(daemonNodes.some(n => n.props['role'] === 'omp.hud.jobs')).toBe(true);
    expect(daemonNodes.some(n => n.props['role'] === 'omp.hud.job.hook')).toBe(false);
  });
});

describe('AppController omp.hud.jobs integration', () => {
  test('renders omp.hud.jobs under omp.working, tails logs live, opens /jobs on selected id, gates on FeaturesEvent, and keeps tray agents-only', async () => {
    const tmp = makeTempDir('oma-jobs-ctrl-');
    const logPath = join(tmp, 'task-vet.log');
    writeFileSync(logPath, 'Created At: now\nstep 1: go vet\n', 'utf8');

    const host = new TestTernHost(['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'tray', 'jobs']);
    const harness = await createTestController({
      tmp,
      host,
      newSessionId: 'sess-jobs-1',
      controllerOptions: {
        baseBrainDir: join(tmp, 'brain'),
      },
      onPrompt: async (prompt, msg, acp) => {
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-bg-vet',
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'go vet ./... && go test ./...',
            toolSummary: 'go vet and go test',
          },
        });
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bg-vet',
          title: 'run_command',
          kind: 'execute',
          status: 'completed',
          rawOutput: {
            output: [
              'Tool is running as a background task with task id: sess-jobs-1/task-vet',
              `Task logs are available at: ${pathToFileURL(logPath).href}`,
              'Log output:',
              'step 1: go vet',
            ].join('\n'),
          },
        });
        acp.reply(msg.id, { stopReason: 'end_turn' });
      },
    });

    await harness.boot();
    try {
      await harness.controller.submitInput('run vet and tests');

      await waitFor(() => {
        const st = harness.controller.store.getState();
        return st.jobLines.length === 1 && st.jobLines[0]?.tail === 'step 1: go vet';
      });

      let wire = harness.replayWire();
      const jobsContainer = [...wire.values()].find(n => n.p['role'] === 'omp.hud.jobs');
      const jobRow = [...wire.values()].find(n => n.p['role'] === 'omp.hud.job');
      const jobHook = [...wire.values()].find(n => n.p['role'] === 'omp.hud.job.hook');
      const workingLabel = [...wire.values()].find(n => n.p['role'] === 'omp.working.label');
      expect(jobsContainer).toBeDefined();
      expect(jobRow?.p['ref']).toBe('tc-bg-vet');
      expect(jobRow?.p['status']).toBe('running');
      expect(jobHook).toBeDefined();
      expect(workingLabel?.p['spans']).toEqual([{ t: 'Waiting for go vet and go test…', s: 'muted' }]);

      // Tray remains agents-only (no job cards in omp.tray)
      expect(harness.controller.store.getState().traySnapshot?.items).toEqual([]);
      expect([...wire.values()].some(n => n.p['role'] === 'omp.tray.card' && n.p['item'] === 'job')).toBe(false);

      // Appending ANSI + CR progress to the log updates `omp.hud.job.tail` live
      appendFileSync(logPath, '42% running\r\x1b[32mok\x1b[0m internal/sync\n', 'utf8');
      await waitFor(
        () => harness.controller.store.getState().jobLines[0]?.tail === 'ok internal/sync',
      );

      // Clicking the job row (`jobs.open=<id>`) opens `omp.overlay.jobs` focused on that job
      host.input.emitTspEvent({
        ev: 'action',
        sf: 'oma',
        id: jobRow!.id,
        act: 'jobs.open',
        value: 'tc-bg-vet',
      });
      await waitFor(() => harness.controller.store.getState().infoOverlay?.kind === 'jobs');
      expect(harness.controller.store.getState().infoOverlay?.selectedJobId).toBe('tc-bg-vet');
      host.input.emit('\x1b');
      await waitFor(() => harness.controller.store.getState().infoOverlay === null);

      // Dropping `jobs` via `FeaturesEvent` hides `omp.hud.jobs`; restoring `jobs` brings it back
      host.input.emitTspEvent({
        ev: 'features',
        features: ['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'tray'],
      });
      await waitFor(() => harness.controller.store.getState().supportsJobs === false);
      wire = harness.replayWire();
      expect([...wire.values()].some(n => n.p['role'] === 'omp.hud.jobs')).toBe(false);
      expect([...wire.values()].some(n => n.p['role'] === 'omp.tray.card' && n.p['item'] === 'job')).toBe(false);

      // Removing `tray` while keeping `jobs` still renders `omp.hud.jobs` and tails logs
      host.input.emitTspEvent({
        ev: 'features',
        features: ['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'jobs'],
      });
      await waitFor(
        () =>
          harness.controller.store.getState().supportsJobs === true &&
          harness.controller.store.getState().supportsTray === false &&
          harness.controller.store.getState().jobLines.length === 1,
      );
      wire = harness.replayWire();
      expect([...wire.values()].some(n => n.p['role'] === 'omp.hud.jobs')).toBe(true);
    } finally {
      await harness.shutdown();
    }
  });

  test('renders omp.hud.jobs and tails logs on a jobs-only host without tray feature from startup', async () => {
    const tmp = makeTempDir('oma-jobs-only-');
    const logPath = join(tmp, 'task-build.log');
    writeFileSync(logPath, 'compiling step 1\n', 'utf8');

    const host = new TestTernHost(['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'jobs']);
    const harness = await createTestController({
      tmp,
      host,
      newSessionId: 'sess-jobs-only',
      controllerOptions: {
        baseBrainDir: join(tmp, 'brain'),
      },
      onPrompt: async (prompt, msg, acp) => {
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-bg-only',
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'bun run build',
            toolSummary: 'Build project',
          },
        });
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-bg-only',
          title: 'run_command',
          kind: 'execute',
          status: 'completed',
          rawOutput: {
            output: [
              'Tool is running as a background task with task id: sess-jobs-only/task-1',
              `Task logs are available at: ${pathToFileURL(logPath).href}`,
            ].join('\n'),
          },
        });
        acp.reply(msg.id, { stopReason: 'end_turn' });
      },
    });

    await harness.boot();
    try {
      await harness.controller.submitInput('build');
      await waitFor(() => harness.controller.store.getState().jobLines[0]?.tail === 'compiling step 1');
      appendFileSync(logPath, 'compiling step 2\n', 'utf8');
      await waitFor(() => harness.controller.store.getState().jobLines[0]?.tail === 'compiling step 2');

      const wire = harness.replayWire();
      expect([...wire.values()].some(n => n.p['role'] === 'omp.hud.jobs')).toBe(true);
      expect(wire.has('dock.tray')).toBe(false);
    } finally {
      await harness.shutdown();
    }
  });

  test('resolveStreamingWorkingPhase switches from Responding to Waiting for after idle threshold when blocking jobs run', () => {
    let clock = 10_000;
    const store = new TranscriptStore({ now: () => clock });
    store.beginUserTurn('Run background vet');
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-vet',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'go vet ./...', toolSummary: 'go vet and go test' },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-vet',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: { output: 'Tool is running as a background task with task id: sess/task-1' },
    });

    // 1. No trailing assistant text -> immediately Waiting for …
    const jobs1 = store.getBackgroundJobsSnapshot();
    const lines1 = buildJobLines({ jobs: jobs1 });
    expect(
      resolveStreamingWorkingPhase(store.turns[0], 9_500, { jobs: jobs1, jobLines: lines1, now: clock }),
    ).toEqual({ label: 'Waiting for go vet and go test…', startedAt: 9_500 });

    // 2. Trailing assistant chunk arrived just now -> Responding…
    clock = 10_200;
    store.applySessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Started background check.' },
    });
    expect(
      resolveStreamingWorkingPhase(store.turns[0], 9_500, { jobs: jobs1, jobLines: lines1, now: 10_500 }),
    ).toMatchObject({ label: 'Responding…' });

    // 3. After STREAMING_ASSISTANT_IDLE_MS without more chunks -> flips to Waiting for …
    const idleAt = 10_200 + STREAMING_ASSISTANT_IDLE_MS;
    expect(
      resolveStreamingWorkingPhase(store.turns[0], 9_500, { jobs: jobs1, jobLines: lines1, now: idleAt }),
    ).toEqual({ label: 'Waiting for go vet and go test…', startedAt: 10_200 });

    // 4. Multiple blocking jobs -> Waiting for N background tasks…
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-lint',
      title: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'bun run lint', toolSummary: 'lint project' },
    });
    store.applySessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-lint',
      title: 'run_command',
      kind: 'execute',
      status: 'completed',
      rawOutput: { output: 'Tool is running as a background task with task id: sess/task-2' },
    });
    const jobs2 = store.getBackgroundJobsSnapshot();
    const lines2 = buildJobLines({ jobs: jobs2 });
    expect(
      resolveStreamingWorkingPhase(store.turns[0], 9_500, { jobs: jobs2, jobLines: lines2, now: idleAt }).label,
    ).toBe('Waiting for 2 background tasks…');

    // 5. Active foreground tool still takes precedence over background wait
    store.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-read',
      title: 'read_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: { Path: 'src/app.ts', intent: 'Reading src/app.ts' },
    });
    expect(
      resolveStreamingWorkingPhase(store.turns[0], 9_500, { jobs: jobs2, jobLines: lines2, now: idleAt }).label,
    ).toBe('Reading src/app.ts');

    // 6. Daemon-only or no background jobs stays Responding…
    const daemonStore = new TranscriptStore({ now: () => 10_000 });
    daemonStore.beginUserTurn('Daemon');
    daemonStore.applySessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-daemon',
      name: 'run_command',
      kind: 'execute',
      status: 'completed',
      args: { CommandLine: 'bun run dev', IsDaemon: true },
      rawOutput: { output: 'Tool is running as a background task with task id: sess/task-d' },
    });
    daemonStore.applySessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Server started.' },
    });
    const daemonJobs = daemonStore.getBackgroundJobsSnapshot();
    expect(
      resolveStreamingWorkingPhase(daemonStore.turns[0], 9_500, {
        jobs: daemonJobs,
        jobLines: buildJobLines({ jobs: daemonJobs }),
        now: 20_000,
      }).label,
    ).toBe('Responding…');
  });

  test('AppController transitions omp.working.label from Responding to Waiting for during open session/prompt and back on new chunk', async () => {
    const tmp = makeTempDir('oma-open-prompt-wait-');
    let clock = 20_000;
    let promptMsgId: string | number | undefined;
    let activeSid = '';

    const host = new TestTernHost(['blobs', 'settle', 'dock', 'scroll', 'font', 'aside', 'tray', 'jobs']);
    const harness = await createTestController({
      tmp,
      host,
      newSessionId: 'sess-open-wait',
      controllerOptions: {
        baseBrainDir: join(tmp, 'brain'),
        now: () => clock,
        toolWatchIntervalMs: 25,
      },
      onPrompt: async (prompt, msg, acp) => {
        promptMsgId = msg.id;
        activeSid = prompt.sessionId;
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-open-vet',
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: {
            CommandLine: 'go vet ./... && go test ./...',
            toolSummary: 'go vet and go test',
          },
        });
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-open-vet',
          title: 'run_command',
          kind: 'execute',
          status: 'completed',
          rawOutput: {
            output: 'Tool is running as a background task with task id: sess-open-wait/task-1',
          },
        });
        acp.sendUpdate(prompt.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Started vet in background.' },
        });
        // Leave session/prompt open intentionally to mirror agy acp waiting on background task
      },
    });

    await harness.boot();
    try {
      const promptPromise = harness.controller.submitInput('run vet');

      const readWorkingLabel = () => {
        const wire = harness.replayWire();
        const node = [...wire.values()].find(n => n.p['role'] === 'omp.working.label');
        const spans = node?.p['spans'] as Array<{ t?: string }> | undefined;
        return spans?.[0]?.t;
      };

      await waitFor(() => readWorkingLabel() === 'Responding…');

      // Advance clock past STREAMING_ASSISTANT_IDLE_MS with zero log changes
      clock = 20_000 + STREAMING_ASSISTANT_IDLE_MS + 100;
      await waitFor(() => readWorkingLabel() === 'Waiting for go vet and go test…');

      // New assistant chunk flips back to Responding…
      harness.acp.sendUpdate(activeSid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '\nDone!' },
      });
      await waitFor(() => readWorkingLabel() === 'Responding…');

      harness.acp.reply(promptMsgId, { stopReason: 'end_turn' });
      await promptPromise;
    } finally {
      await harness.shutdown();
    }
  });
});
