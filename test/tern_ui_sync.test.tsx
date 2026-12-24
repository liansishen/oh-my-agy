import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Node } from '@stencil-hq/tern';
import { InputParser } from '../vendor/tern/src/input';
import { decodeEvent, TERMINAL_FEATURES } from '../vendor/tern/src/wire';
import { dispatchSlashCommand } from '../src/commands/handlers';
import { CommandRegistry } from '../src/commands/registry';
import {
  buildSecretPasteSummary,
  detectSecretsInPaste,
} from '../src/editor/paste';
import { addPlanComment, buildPlanReviewChoices, createPlanReviewState } from '../src/state/plan_review';
import { AppStore } from '../src/state/store';
import { buildTapeView, type TrayViewSnapshot } from '../src/state/tray';
import { WELCOME_LOGO_STYLESHEET } from '../src/ui/assets';
import { buildAppView } from '../src/ui/AppView';
import { ComposerView } from '../src/ui/ComposerView';
import { InfoOverlayView } from '../src/ui/InfoOverlayView';
import { HelpOverlayView, PickerView } from '../src/ui/PickerView';
import { PlanReviewView } from '../src/ui/PlanReviewView';
import { PopupView } from '../src/ui/PopupView';
import { buildRewindView } from '../src/ui/RewindView';
import { SwarmBoardView } from '../src/ui/SwarmBoardView';
import { TranscriptView } from '../src/ui/TranscriptView';
import { TrayView } from '../src/ui/TrayView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  makeHarnessTempDir,
  waitFor,
} from './helpers/controller_harness';

afterEach(() => cleanupHarnessTempDirs());

function toNodes(el: unknown): Node[] {
  if (!el) return [];
  if (el instanceof Node) {
    const out: Node[] = [el];
    for (const child of el.children) {
      out.push(...toNodes(child));
    }
    return out;
  }
  return [];
}

function findByRole(nodes: readonly Node[], role: string): Node | undefined {
  return nodes.find(n => n.props['role'] === role);
}

function makeBaseStore(overrides: Partial<ConstructorParameters<typeof AppStore>[0]> = {}): AppStore {
  return new AppStore({
    cwd: '/tmp/oma-ui-sync',
    autoAllowTools: [],
    autoCollapseThought: false,
    collapseCompacted: false,
    toolDisplayMode: 'all',
    recentModels: [],
    ...overrides,
  });
}

function noopTranscriptCallbacks() {
  return {
    onToggleThought: () => {},
    onToggleTool: () => {},
    onToggleNotice: () => {},
    onToggleAgent: () => {},
    onApproveTool: () => {},
    onCopyMessage: () => {},
    onCopyAnswer: () => {},
    onQuestionChange: () => {},
    onQuestionOtherEdit: () => {},
    onQuestionOtherFocus: () => {},
    onQuestionSubmit: () => {},
    onQuestionDecline: () => {},
    onQuestionCancel: () => {},
    onRetryCrash: () => {},
    onLoginAuth: () => {},
    onDismissAuth: () => {},
  };
}

function noopComposerCallbacks() {
  return {
    onEdit: () => {},
    onUndo: () => {},
    onSend: () => {},
    onFocus: () => {},
    onSubmit: () => {},
    onStop: () => {},
    onRemoveAttachment: () => {},
    onOpenPicker: () => {},
    onOpenContext: () => {},
    onCycleMode: () => {},
  };
}

function noopPickerCallbacks() {
  return {
    onSelect: () => {},
    onActivate: () => {},
    onScopeChange: () => {},
    onClose: () => {},
    onClearQuery: () => {},
    onExportLog: () => {},
    onClearLog: () => {},
    onRefreshSwarm: () => {},
    onToggleSwarmFollow: () => {},
    onCloseHelp: () => {},
  };
}

describe('U-01: Tern SDK v1.0.3 protocol & input sync', () => {
  test('declares annotate, hold, links features and decodes checkout/range/locale events', () => {
    expect(TERMINAL_FEATURES).toContain('annotate');
    expect(TERMINAL_FEATURES).toContain('hold');
    expect(TERMINAL_FEATURES).toContain('links');

    const checkout = decodeEvent({ ev: 'checkout', shown: true });
    expect(checkout).toMatchObject({ ev: 'checkout', shown: true });

    const range = decodeEvent({ ev: 'range', from: 10, to: 50, sf: 's1', id: 'picker' });
    expect(range).toMatchObject({ ev: 'range', from: 10, to: 50 });

    const locale = decodeEvent({ ev: 'locale', locale: 'zh-CN' });
    expect(locale).toMatchObject({ ev: 'locale', locale: 'zh-CN' });
  });

  test('InputParser parses OSC 5522 clipboard packet', () => {
    const parser = new InputParser();
    const packet = new TextEncoder().encode('\x1b]5522;type=read:status=DATA;aGVsbG8=\x1b\\');
    const items = parser.feed(packet);
    expect(items.some(i => i.type === 'clipboard')).toBe(true);
  });
});

describe('U-02 ~ U-06: Composer capabilities, git dedup, crumb, effort, rate, target, btw/ask', () => {
  test('emits composerPart, chatPart, responsive/markdown/foldUnfocused, hostChips and deduplicates git chip', () => {
    const store = makeBaseStore({ supportsLinks: true });
    store.setGitStatus({
      branch: '0.6.0',
      detached: false,
      ahead: 0,
      behind: 0,
      staged: 1,
      unstaged: 2,
      untracked: 0,
      isDirty: true,
    });
    store.setHostCheckoutShown(false);

    const nodesNoHost = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: false,
        callbacks: noopComposerCallbacks(),
      }),
    );
    expect(findByRole(nodesNoHost, 'omp.composer.bar')).toBeDefined();
    expect(nodesNoHost.some(n => n.props['composerPart'] === 'composer')).toBe(true);
    expect(nodesNoHost.some(n => n.props['composerPart'] === 'bar')).toBe(true);
    expect(nodesNoHost.some(n => n.props['composerPart'] === 'model')).toBe(true);
    expect(nodesNoHost.some(n => n.props['composerPart'] === 'extras')).toBe(true);
    expect(nodesNoHost.some(n => n.props['composerPart'] === 'fold-row')).toBe(true);
    expect(nodesNoHost.some(n => n.props['chatPart'] === 'composer')).toBe(true);
    expect(nodesNoHost.some(n => n.props['markdown'] === true)).toBe(true);
    expect(nodesNoHost.some(n => n.props['foldUnfocused'] === true)).toBe(true);
    expect(nodesNoHost.some(n => n.props['responsive'] === true)).toBe(true);
    expect(nodesNoHost.some(n => Array.isArray(n.props['hostChips']))).toBe(true);

    const withGitChip = nodesNoHost.some(
      n => n.props['key'] === 'git' || n.props['role'] === 'omp.composer.git',
    );
    store.setHostCheckoutShown(true);
    const nodesWithHost = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: false,
        callbacks: noopComposerCallbacks(),
      }),
    );
    const withHostGitChip = nodesWithHost.some(
      n => n.props['key'] === 'git' || n.props['role'] === 'omp.composer.git',
    );
    expect(withGitChip).toBe(true);
    expect(withHostGitChip).toBe(false);
  });

  test('renders crumb/exit, effort levels, standalone rate, target agent bar, btw/ask editor modes', () => {
    const store = makeBaseStore();
    store.updateConfigOptions([
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-3-pro',
        options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      },
      {
        id: 'thought_level',
        name: 'Effort',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]);
    store.setSessionMetrics({
      totalInputTokens: 1200,
      totalUncachedInputTokens: 1000,
      totalCacheReadTokens: 200,
      totalOutputTokens: 200,
      cacheHitPercent: 16.7,
      responseCount: 1,
      currentTps: 42.5,
      isStreamingTps: false,
    });
    store.setFocusedSubagent({
      ref: 'subagent:c1',
      name: 'Auditor',
      conversationId: 'c1',
      status: 'running',
      turns: [],
    });
    store.setComposerTargetAgent({
      ref: 'subagent:c1',
      name: 'Auditor',
      status: 'running',
      doing: 'scanning files',
    });

    const focusNodes = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: true,
        callbacks: noopComposerCallbacks(),
      }),
    );
    expect(findByRole(focusNodes, 'omp.composer.crumb')).toBeDefined();
    expect(findByRole(focusNodes, 'omp.composer.exit')).toBeDefined();

    store.setFocusedSubagent(null);
    const nodes = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: true,
        callbacks: noopComposerCallbacks(),
      }),
    );
    expect(findByRole(nodes, 'omp.composer.rate')).toBeDefined();
    expect(findByRole(nodes, 'omp.composer.to')).toBeDefined();
    const effortNode = nodes.find(n => n.kind === 'effort');
    expect(effortNode).toBeDefined();
    expect(Array.isArray(effortNode?.props['levels'])).toBe(true);

    store.draft.setText('/btw quick note');
    const btwNodes = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: true,
        callbacks: noopComposerCallbacks(),
      }),
    );
    const btw = findByRole(btwNodes, 'omp.editor.btw');
    expect(btw).toBeDefined();
    expect(btw?.props['stay']).toBe(true);

    store.draft.setText('');
    store.openQuestion(
      'q1',
      {
        mode: 'form',
        message: 'Proceed?',
        requestedSchema: {
          type: 'object',
          properties: {
            pick: {
              type: 'string',
              title: 'Proceed?',
              oneOf: [{ const: 'yes', title: 'Yes' }],
            },
          },
          required: ['pick'],
        },
      },
      () => {},
    );
    const askNodes = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: true,
        callbacks: noopComposerCallbacks(),
      }),
    );
    const askEditor = findByRole(askNodes, 'omp.editor.ask');
    expect(askEditor).toBeDefined();
    expect(askEditor?.props['ask']).toBe(true);
  });
});

describe('U-07 ~ U-14: Transcript roles, write_file diff, expired, reads, ask.fold, fleet, irc, links, doc', () => {
  test('renders chatPart, at, creation diff stream, expired, tool error/irc/wait, rewound/recovered/branch, ask.fold, fleet, irc, and md.links', () => {
    const store = makeBaseStore({ supportsLinks: true, supportsAnnotate: true });
    store.transcript.beginUserTurn('hello world');
    const turn = store.transcript.turns[0]!;
    turn.rewound = true;
    turn.recovered = true;
    turn.branched = true;
    turn.assistantText = 'See [docs](https://example.com) and answer.';
    turn.assistantSegments.push({
      id: 'seg-1',
      text: 'See [docs](https://example.com) and answer.',
      startedAt: 1000,
      updatedAt: 1100,
    });
    turn.timeline.push({ kind: 'assistant', id: 'seg-1' });
    turn.toolCalls.push(
      {
        toolCallId: 'w1',
        acpStatus: 'completed',
        status: 'done',
        rawName: 'write_file',
        displayName: 'write',
        targetKind: 'path',
        target: 'foo.ts',
        title: 'Write foo.ts',
        rawInput: { Path: 'foo.ts', Content: 'export const x = 1;\n' },
        outputText: '',
        diffs: [],
        locations: [],
        startedAt: 1000,
        endedAt: 1050,
        eventSeq: 1,
        collapsed: false,
        awaitingPermission: false,
        cancelled: false,
      },
      {
        toolCallId: 'e1',
        acpStatus: 'failed',
        status: 'error',
        rawName: 'fetch_url',
        displayName: 'web',
        targetKind: 'query',
        title: 'Timed out',
        timedOut: true,
        outputText: '',
        failureOutputText: 'timed out after 30s',
        diffs: [],
        locations: [],
        startedAt: 1000,
        endedAt: 31000,
        eventSeq: 2,
        collapsed: false,
        awaitingPermission: false,
        cancelled: false,
      },
      {
        toolCallId: 'irc1',
        acpStatus: 'completed',
        status: 'done',
        rawName: 'send_message',
        displayName: 'irc',
        targetKind: 'text',
        title: 'Send to peer',
        outputText: 'delivered',
        diffs: [],
        locations: [],
        startedAt: 1000,
        endedAt: 1020,
        eventSeq: 3,
        collapsed: true,
        awaitingPermission: false,
        cancelled: false,
      },
      {
        toolCallId: 'wait1',
        acpStatus: 'in_progress',
        status: 'running',
        rawName: 'wait',
        displayName: 'wait',
        targetKind: 'text',
        title: 'Waiting for build',
        outputText: '',
        diffs: [],
        locations: [],
        startedAt: 1000,
        eventSeq: 4,
        collapsed: false,
        awaitingPermission: false,
        cancelled: false,
      },
    );
    for (const tc of turn.toolCalls) {
      turn.timeline.push({ kind: 'tool', id: tc.toolCallId });
    }
    store.transcript.recordAnsweredQuestion({
      id: 'af1',
      prompt: 'Deploy?',
      answer: 'Yes',
      note: 'staging first',
      at: 1200,
    });
    store.transcript.appendFleetReceipt({
      id: 'fr1',
      ref: 'subagent:1',
      name: 'Researcher',
      status: 'done',
      verb: 'finished',
      line: 'Summary ready',
      openable: true,
      retryable: false,
      at: 1250,
    });
    store.transcript.appendFleetSent({
      id: 'fs1',
      ref: 'subagent:1',
      to: 'Researcher',
      text: 'Check edge cases',
      at: 1260,
    });
    store.transcript.appendIrcMessage({
      id: 'irc-in',
      direction: 'in',
      from: 'worker-1',
      text: 'All green',
      at: 1270,
      collapsed: false,
    });
    store.transcript.appendIrcMessage({
      id: 'irc-rl',
      direction: 'relay',
      from: 'worker-2',
      to: 'worker-3',
      text: 'Relayed ping',
      at: 1280,
      collapsed: false,
    });

    const nodes = toNodes(
      TranscriptView({
        state: store.getState(),
        turns: store.transcript.turns,
        version: '0.6.0-dev',
        toolPreviewLines: 10,
        now: 2000,
        callbacks: noopTranscriptCallbacks(),
      }),
    );

    expect(nodes.some(n => n.props['chatPart'] === 'prompt')).toBe(true);
    expect(nodes.some(n => n.props['chatPart'] === 'reply')).toBe(true);
    expect(nodes.some(n => typeof n.props['at'] === 'number')).toBe(true);
    expect(findByRole(nodes, 'omp.branch')).toBeDefined();
    expect(findByRole(nodes, 'omp.assistant.rewound')).toBeDefined();
    expect(findByRole(nodes, 'omp.assistant.rewound-tag')).toBeDefined();
    expect(findByRole(nodes, 'omp.assistant.recovered')).toBeDefined();
    expect(findByRole(nodes, 'omp.tool.error')).toBeDefined();
    expect(findByRole(nodes, 'omp.tool.irc')).toBeDefined();
    expect(findByRole(nodes, 'omp.wait.job')).toBeDefined();
    expect(findByRole(nodes, 'omp.ask.fold')).toBeDefined();
    expect(findByRole(nodes, 'omp.fleet.receipt')).toBeDefined();
    expect(findByRole(nodes, 'omp.fleet.sent')).toBeDefined();
    expect(findByRole(nodes, 'omp.irc.incoming')).toBeDefined();
    expect(findByRole(nodes, 'omp.irc.relay')).toBeDefined();
    const diffNode = nodes.find(n => n.kind === 'diff');
    expect(diffNode).toBeDefined();
    expect(String(diffNode?.props['text'] ?? '')).toContain('/dev/null');
    const mdNode = nodes.find(n => n.kind === 'md' && n.props['links'] !== undefined);
    expect(mdNode).toBeDefined();
    expect(nodes.some(n => n.props['expired'] === true)).toBe(true);

    turn.status = 'done';
    store.transcript.addTurnAnnotation(turn.index, {
      id: 'a1',
      quote: 'answer',
      at: 10,
      note: 'check',
    });
    const annotatedNodes = toNodes(
      TranscriptView({
        state: store.getState(),
        turns: store.transcript.turns,
        version: '0.6.0-dev',
        toolPreviewLines: 10,
        now: 2000,
        callbacks: {
          ...noopTranscriptCallbacks(),
          onAddAnnotation: () => {},
        },
      }),
    );
    expect(annotatedNodes.some(n => n.kind === 'doc' && n.props['comment'] === true)).toBe(true);
  });
});

describe('U-15 & U-16: TrayView readonly/actions and TapeView cmds/target', () => {
  test('TrayView sets readonly, chatPart=hud, and exposes Retry on failed items', () => {
    const snapshot: TrayViewSnapshot = {
      items: [
        {
          item: 'agent',
          source: 'subagent',
          key: 'f1',
          ref: 'subagent:f1',
          name: 'BrokenWorker',
          status: 'failed',
          aria: 'BrokenWorker failed',
          look: true,
          why: 'error',
          acted: 1500,
          waiting: false,
          unread: 1,
          type: 'worker',
          model: 'gemini',
          tools: 2,
          stats: '2 tools',
          start: 1000,
          duration: 500,
          openable: true,
          text: 'crashed',
          tool: '',
          added: 0,
          removed: 0,
          callFailed: true,
        },
      ],
      quiet: false,
      main: undefined,
      caption: '1 failed',
      focusSeq: 1,
      peekRef: undefined,
      peekDetail: undefined,
      revisionKey: 'r1',
    };
    const readonlyNodes = toNodes(
      TrayView({
        snapshot,
        readonly: true,
        now: 2000,
        onAction: () => {},
      }),
    );
    const readonlyRoot = readonlyNodes[0]!;
    expect(readonlyRoot.props['chatPart']).toBe('hud');
    expect(readonlyRoot.props['readonly']).toBe(true);
    expect(readonlyNodes.some(n => String(n.props['text'] ?? '') === 'Retry')).toBe(false);

    const interactiveNodes = toNodes(
      TrayView({
        snapshot,
        readonly: false,
        now: 2000,
        onAction: () => {},
      }),
    );
    expect(interactiveNodes.some(n => String(n.props['text'] ?? '') === 'Retry')).toBe(true);
  });

  test('buildTapeView parses chained shell commands and exposes file target', () => {
    const job = {
      id: 'j1',
      toolCallId: 'tc1',
      type: 'bash' as const,
      status: 'completed' as const,
      label: 'build and test',
      title: 'build and test',
      command: 'bun run typecheck && bun test',
      outputText: '',
      startedAt: 1000,
      endedAt: 2500,
      turnIndex: 0,
      isDetached: true,
      logPath: '/tmp/j1.log',
    };
    const emptySnapshot: TrayViewSnapshot = {
      items: [],
      quiet: false,
      main: undefined,
      caption: undefined,
      focusSeq: 0,
      peekRef: undefined,
      peekDetail: undefined,
      revisionKey: 'empty',
    };
    const tape = buildTapeView(
      emptySnapshot,
      undefined,
      {
        all: [job],
        running: [],
        recent: [job],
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
      },
      2600,
      { jobLogPaths: new Map([['j1', '/tmp/j1.log']]) },
    );
    const span = tape.lanes[0]?.spans[0];
    expect(span?.cmds?.length).toBeGreaterThanOrEqual(2);
    expect(span?.target).toEqual({ kind: 'file', value: '/tmp/j1.log' });
  });
});

describe('U-17 & U-18: RewindView & inPlace surface integration', () => {
  test('buildRewindView renders bar, here, fork, strip, branch roles', () => {
    const store = makeBaseStore();
    store.transcript.beginUserTurn('first prompt');
    store.transcript.beginUserTurn('branched prompt');
    store.transcript.turns[1]!.branched = true;
    const { main, dock } = buildRewindView({
      locale: 'en',
      turns: store.transcript.turns,
      rewind: { cursor: 0, filterOpen: true, query: '', branchIndex: 0 },
      callbacks: {
        onPick: () => {},
        onConfirm: () => {},
        onCancel: () => {},
      },
    });
    const allNodes = [...toNodes(main), ...toNodes(dock)];
    expect(findByRole(allNodes, 'omp.rewind.bar')).toBeDefined();
    expect(findByRole(allNodes, 'omp.rewind.here')).toBeDefined();
    expect(findByRole(allNodes, 'omp.rewind.fork')).toBeDefined();
    expect(findByRole(allNodes, 'omp.rewind.strip')).toBeDefined();
    expect(findByRole(allNodes, 'omp.rewind.branch')).toBeDefined();
  });

  test('controller opens inPlace surface for /rewind and handles rewind.undo', async () => {
    const dir = makeHarnessTempDir('oma-rewind-');
    const h = await createTestController({ cwd: dir });
    try {
      await h.boot();
      h.controller.store.setTernHostFeatures({ inline: true });
      h.controller.store.transcript.beginUserTurn('turn one prompt');
      h.controller.store.transcript.beginUserTurn('turn two prompt');
      h.controller.store.setUndoRewindSnapshot({
        sessionId: 's1',
        draftText: 'saved draft',
        createdAt: 1000,
        label: 'turn one',
      });
      h.controller.store.transcript.markTurnsRewoundFrom(1, true);

      await h.controller.handleTspEvent({ ev: 'action', act: 'rewind.undo', value: '', sf: 'oma', id: 'toast', raw: { ev: 'action', act: 'rewind.undo' } });
      expect(h.controller.store.draft.text).toBe('saved draft');
      expect(h.controller.store.transcript.turns[1]!.rewound).toBe(false);

      await h.controller.submitInput('/rewind');
      await waitFor(() => Boolean(h.controller.store.getState().rewindOverlay));
      expect(h.controller.store.getState().rewindOverlay).not.toBeNull();
      await h.controller.handleKey({ name: 'escape', ctrl: false, alt: false, shift: false, meta: false });
      expect(h.controller.store.getState().rewindOverlay).toBeNull();
    } finally {
      await h.shutdown();
    }
  });
});

describe('U-19 ~ U-27: Usage, Picker/Popup, Ask/Permission, PlanReview, SecretPaste, Overlays, CSS tokens', () => {
  test('U-19: /usage renders omp.usage.* roles', () => {
    const store = makeBaseStore();
    const info = store.openInfoOverlay('usage', {
      quotaLoading: false,
      quota: {
        fetchedAt: 1000,
        groups: [
          {
            name: 'Gemini Pro',
            buckets: [
              {
                id: 'b1',
                name: '5-Hour Limit',
                window: '5h',
                remainingFraction: 0.75,
                resetAtMs: 2_000_000,
              },
            ],
          },
        ],
      },
    });
    const nodes = toNodes(
      InfoOverlayView({
        state: store.getState(),
        info,
        turns: [],
        version: '0.6.0-dev',
        callbacks: { onClose: () => {} },
      }),
    );
    expect(findByRole(nodes, 'omp.usage.report')).toBeDefined();
    expect(findByRole(nodes, 'omp.usage.section')).toBeDefined();
    expect(findByRole(nodes, 'omp.usage.provider')).toBeDefined();
    expect(findByRole(nodes, 'omp.usage.window')).toBeDefined();
    expect(findByRole(nodes, 'omp.usage.pct')).toBeDefined();
  });

  test('U-20 & U-21: PickerView sessions/window/tap/aside, PopupView mention-picker, and lightDismiss', () => {
    const store = makeBaseStore({
      supportsWindowedPicker: true,
      supportsPickerTap: true,
      supportsAside: true,
    });
    store.openPicker('resume', { initialQuery: '' });
    store.setResumeSessions([
      {
        sessionId: 'sess-1',
        title: 'Refactor UI',
        cwd: '/tmp/oma-ui-sync',
        displayCwd: '/tmp/oma-ui-sync',
        updatedAt: '2026-12-24T12:00:00Z',
        turnCount: 4,
      },
    ]);
    const pickerNodes = toNodes(
      PickerView({
        state: store.getState(),
        picker: store.getState().picker!,
        trafficEntries: [],
        nowMs: 2000,
        callbacks: noopPickerCallbacks(),
      }),
    );
    const pickerRoot = findByRole(pickerNodes, 'omp.picker.sessions');
    expect(pickerRoot).toBeDefined();
    expect(pickerRoot?.props['density']).toBe('snug');
    expect(pickerRoot?.props['tap']).toBe('select');
    expect(pickerRoot?.props['preview']).toBe('aside');

    const popupNodes = toNodes(
      PopupView({
        completion: {
          open: true,
          trigger: { kind: 'file', start: 0, end: 4, query: 'src', raw: '@src' },
          items: [
            {
              key: 'f1',
              kind: 'file',
              value: 'src/index.ts',
              label: 'src/index.ts',
            },
          ],
          selectedIndex: 0,
          selectedKey: 'f1',
          selectedNodeId: 'layer.complete.select.list.f1',
        },
        callbacks: { onSelect: () => {}, onActivate: () => {} },
      }),
    );
    expect(findByRole(popupNodes, 'omp.mention-picker')).toBeDefined();

    const helpNodes = toNodes(
      HelpOverlayView({
        locale: 'en',
        commands: [],
        onClose: () => {},
      }),
    );
    expect(helpNodes[0]?.props['lightDismiss']).toBe(true);

    const swarmNodes = toNodes(
      SwarmBoardView({
        state: store.getState(),
        callbacks: {
          onClose: () => {},
          onRefresh: () => {},
          onToggleFollow: () => {},
          onToggleAgentFilter: () => {},
          onSelectPost: () => {},
          onClearQuery: () => {},
        },
      }),
    );
    expect(swarmNodes[0]?.props['lightDismiss']).toBe(true);
  });

  test('U-22: buildAppView renders omp.overlay.ask on narrow/tap host and omp.overlay.permission for orphaned approval', () => {
    const store = makeBaseStore({ supportsPickerTap: true, terminalCols: 60 });
    store.openQuestion(
      'rq1',
      {
        mode: 'form',
        message: 'Choose',
        requestedSchema: {
          type: 'object',
          properties: {
            c1: {
              type: 'string',
              title: 'Choose',
              oneOf: [{ const: 'a', title: 'A' }],
            },
          },
          required: ['c1'],
        },
      },
      () => {},
    );
    store.approvals.enqueue(
      'perm-1',
      {
        sessionId: 's1',
        toolCall: {
          toolCallId: 'orphan-tool',
          title: 'Run dangerous cmd',
          kind: 'execute',
        },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
      () => {},
    );
    const baseCallbacks = {
      transcript: noopTranscriptCallbacks(),
      composer: noopComposerCallbacks(),
      popup: { onSelect: () => {}, onActivate: () => {} },
      picker: noopPickerCallbacks(),
      swarm: {
        onClose: () => {},
        onRefresh: () => {},
        onToggleFollow: () => {},
        onToggleAgentFilter: () => {},
        onSelectPost: () => {},
        onClearQuery: () => {},
      },
      git: {
        onClose: () => {},
        onRefresh: () => {},
        onSelectFile: () => {},
        onStepFile: () => {},
        onSetViewMode: () => {},
        onToggleWrap: () => {},
        onToggleIgnoreWhitespace: () => {},
        onSetSidebarStyle: () => {},
        onToggleSectionFold: () => {},
        onToggleDirFold: () => {},
        onStageFile: () => {},
        onUnstageFile: () => {},
        onStageAll: () => {},
        onUnstageAll: () => {},
        onFocusField: () => {},
        onFilterEdit: () => {},
        onFilterUndo: () => {},
        onClearFilter: () => {},
        onSummaryEdit: () => {},
        onSummaryUndo: () => {},
        onBodyEdit: () => {},
        onBodyUndo: () => {},
        onToggleAmend: () => {},
        onCommit: () => {},
      },
      settings: {
        onPageChange: () => {},
        onChange: () => {},
        onSelect: () => {},
        onActivate: () => {},
        onAction: () => {},
        onClose: () => {},
      },
      info: { onClose: () => {} },
      planReview: {
        onDocChange: () => {},
        onAddComment: () => {},
        onUpdateComment: () => {},
        onRemoveComment: () => {},
        onDocEditingChange: () => {},
        onSelectToc: () => {},
        onSwitchArtifact: () => {},
        onApprove: () => {},
        onRefine: () => {},
        onSelectModel: () => {},
        onOpenSave: () => {},
        onSaveEdit: () => {},
        onSaveUndo: () => {},
        onConfirmSave: () => {},
        onCancelSave: () => {},
        onCancel: () => {},
      },
    };
    const baseConfig = {
      approval: { auto_allow_tools: [] },
      ui: {
        auto_collapse_thought: false,
        collapse_compacted: false,
        tool_display: 'all',
        tool_preview_lines: 5,
        queued_messages: 'queue',
        todo_provider: 'auto',
        locale: 'en',
      },
    } as never;

    const askRendered = buildAppView({
      state: store.getState(),
      draft: store.draft.getState(),
      turns: [],
      plan: null,
      version: '0.6.0-dev',
      commands: [],
      trafficEntries: [],
      toolPreviewLines: 5,
      hasPendingApproval: true,
      config: baseConfig,
      callbacks: baseCallbacks,
    });
    const askNodes = [
      ...toNodes(askRendered.main),
      ...toNodes(askRendered.dock),
      ...toNodes(askRendered.layer),
    ];
    expect(findByRole(askNodes, 'omp.overlay.ask')).toBeDefined();

    store.resolveActiveQuestion({ action: 'cancel' });
    const permRendered = buildAppView({
      state: store.getState(),
      draft: store.draft.getState(),
      turns: [],
      plan: null,
      version: '0.6.0-dev',
      commands: [],
      trafficEntries: [],
      toolPreviewLines: 5,
      hasPendingApproval: true,
      config: baseConfig,
      callbacks: baseCallbacks,
    });
    const permNodes = [
      ...toNodes(permRendered.main),
      ...toNodes(permRendered.dock),
      ...toNodes(permRendered.layer),
    ];
    expect(findByRole(permNodes, 'omp.overlay.permission')).toBeDefined();
  });

  test('U-23: PlanReviewView renders options, tools, feedback, note, slider with input=true', () => {
    const dir = makeHarnessTempDir('oma-plan-');
    const planPath = join(dir, 'implementation_plan.md');
    writeFileSync(planPath, '# Plan\n\n## Step 1\nDo work.\n');
    let plan = createPlanReviewState({
      artifactPath: planPath,
      artifactName: 'implementation_plan.md',
      content: '# Plan\n\n## Step 1\nDo work.\n',
      kind: 'plan_review',
      artifacts: [],
      selectedModelId: 'm1',
      returnModeId: 'default',
    });
    plan = addPlanComment(plan, 'Do work.', 10, 'Add test coverage');

    const nodes = toNodes(
      PlanReviewView({
        planReview: plan,
        approvalChoices: buildPlanReviewChoices(
          [{ value: 'default', name: 'Default' }],
          'default',
        ),
        modelOptions: [{ id: 'm1', label: 'Gemini' }],
        effortLevels: ['low', 'high'],
        selectedEffortLevel: 'high',
        supportsDoc: true,
        callbacks: {
          onDocChange: () => {},
          onAddComment: () => {},
          onUpdateComment: () => {},
          onRemoveComment: () => {},
          onDocEditingChange: () => {},
          onSelectToc: () => {},
          onSwitchArtifact: () => {},
          onApprove: () => {},
          onRefine: () => {},
          onSelectModel: () => {},
          onOpenSave: () => {},
          onSaveEdit: () => {},
          onSaveUndo: () => {},
          onConfirmSave: () => {},
          onCancelSave: () => {},
          onCancel: () => {},
        },
      }),
    );
    expect(findByRole(nodes, 'omp.plan.options')).toBeDefined();
    expect(findByRole(nodes, 'omp.plan.tools')).toBeDefined();
    expect(findByRole(nodes, 'omp.plan.feedback')).toBeDefined();
    expect(findByRole(nodes, 'omp.plan.note')).toBeDefined();
    const slider = findByRole(nodes, 'omp.plan.slider');
    expect(slider).toBeDefined();
    expect(slider?.props['input']).toBe(true);
    expect(nodes[0]?.props['lightDismiss']).toBe(false);
  });

  test('U-24: Secret paste detection redacts tokens and renders omp.secret-paste.* banner', () => {
    const sample = 'export OPENAI_API_KEY=sk-1234567890abcdefghijklmnop';
    const matches = detectSecretsInPaste(sample);
    expect(matches.length).toBe(1);
    const summary = buildSecretPasteSummary(sample, matches);
    expect(summary.redactedText).not.toContain('sk-1234567890abcdefghijklmnop');

    const store = makeBaseStore();
    store.setPendingSecretPaste({ rawText: sample, ...summary });
    const nodes = toNodes(
      ComposerView({
        state: store.getState(),
        draft: store.draft.getState(),
        plan: null,
        hasTurns: false,
        callbacks: noopComposerCallbacks(),
      }),
    );
    expect(findByRole(nodes, 'omp.secret-paste')).toBeDefined();
    expect(findByRole(nodes, 'omp.secret-paste.censor')).toBeDefined();
    expect(findByRole(nodes, 'omp.secret-paste.facts')).toBeDefined();
  });

  test('U-25 & U-26: login/mcpAdd/sessionInfo overlays, EditEvent splice, and /info command', () => {
    const registry = new CommandRegistry();
    const dispatched = dispatchSlashCommand('/info', registry);
    expect(dispatched.isCommand).toBe(true);
    if (dispatched.isCommand) {
      expect(dispatched.action.type).toBe('open_session_info');
    }

    const store = makeBaseStore();
    const loginInfo = store.openInfoOverlay('login');
    expect(
      findByRole(
        toNodes(
          InfoOverlayView({
            state: store.getState(),
            info: loginInfo,
            turns: [],
            version: '0.6.0-dev',
            callbacks: { onClose: () => {} },
          }),
        ),
        'omp.overlay.login',
      ),
    ).toBeDefined();

    const sessInfo = store.openInfoOverlay('session_info');
    expect(
      findByRole(
        toNodes(
          InfoOverlayView({
            state: store.getState(),
            info: sessInfo,
            turns: [],
            version: '0.6.0-dev',
            callbacks: { onClose: () => {} },
          }),
        ),
        'omp.overlay.sessionInfo',
      ),
    ).toBeDefined();

    store.openInfoOverlay('mcp_add');
    store.updateInfoOverlayMcpAddDraft({
      name: 'my',
      transport: 'stdio',
      command: 'npx',
      url: '',
      args: '',
    });
    const mcpInfo = store.getState().infoOverlay!;
    let patched: Record<string, unknown> | undefined;
    const mcpNodes = toNodes(
      InfoOverlayView({
        state: store.getState(),
        info: mcpInfo,
        turns: [],
        version: '0.6.0-dev',
        callbacks: {
          onClose: () => {},
          onUpdateMcpAddDraft: p => {
            patched = p as Record<string, unknown>;
          },
        },
      }),
    );
    expect(findByRole(mcpNodes, 'omp.overlay.mcpAdd')).toBeDefined();
    const nameInput = mcpNodes.find(n => n.kind === 'input' && n.props['placeholder'] === 'my-server');
    expect(nameInput).toBeDefined();
    nameInput?.handlers?.onEdit?.({
      from: 2,
      to: 2,
      len: 2,
      text: '-srv',
      cursor: 6,
      id: 'name',
      sf: 'oma',
      ev: 'edit',
      raw: { ev: 'edit' },
    });
    expect(patched?.['name']).toBe('my-srv');
  });

  test('U-27: WELCOME_LOGO_STYLESHEET maps colors to --omp-* tokens', () => {
    expect(WELCOME_LOGO_STYLESHEET).toContain('--omp-');
    expect(WELCOME_LOGO_STYLESHEET).toContain('var(--omp-');
  });
});
