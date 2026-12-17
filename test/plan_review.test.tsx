import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Node, type NodeJson } from '@stencil-hq/tern';
import { PLAN_REVIEW_TOC_PREFIX } from '../src/state/store';
import { dispatchSlashCommand } from '../src/commands/handlers';
import { CommandRegistry } from '../src/commands/registry';
import {
  addPlanComment,
  applyPlanDocChange,
  buildPlanApprovePrompt,
  buildPlanRefinePrompt,
  buildPlanReviewChoices,
  buildPlanReviewFeedback,
  createPlanReviewState,
  deletePlanTocSection,
  extractArtifactWriteFromToolUpdate,
  getPlanReviewDocComments,
  getPlanReviewDocJump,
  getPlanReviewDocText,
  getPlanReviewTitle,
  hasPlanReviewFeedback,
  isPlanReviewSidebarShown,
  listSessionArtifacts,
  parsePlanSections,
  readArtifactWithMetadata,
  selectPlanTocIndex,
  stripInlineMarkdown,
  undoPlanReviewChange,
  updatePlanComment,
  writeArtifactContentAtomic,
} from '../src/state/plan_review';
import { PlanReviewView, type PlanReviewCallbacks } from '../src/ui/PlanReviewView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  DEFAULT_TEST_CONFIG_OPTIONS,
  makeHarnessTempDir,
  waitFor,
} from './helpers/controller_harness';

afterEach(() => cleanupHarnessTempDirs());

const SAMPLE_PLAN = `# Refactor Auth Flow

Preamble note before sections.

## Step 1: Audit Token Parser

Inspect \`src/auth/token.ts\` carefully.

### Step 1.1: Verify Edge Cases

\`\`\`bash
# comment inside fence must be ignored
echo ok
\`\`\`

## Step 2: Update Tests

Add regression coverage.
`;

function flattenNodeJson(node: NodeJson): NodeJson[] {
  const out: NodeJson[] = [node];
  if (node.c) {
    for (const child of node.c) {
      out.push(...flattenNodeJson(child));
    }
  }
  return out;
}

describe('PlanReview pure state & helpers', () => {
  test('strips inline markdown and parses sections ignoring fenced headings', () => {
    expect(stripInlineMarkdown('**Goal** & [docs](https://example.com) with `code`')).toBe(
      'Goal & docs with code',
    );
    const sections = parsePlanSections(SAMPLE_PLAN);
    expect(sections.map(s => ({ level: s.level, title: s.title }))).toEqual([
      { level: 1, title: 'Refactor Auth Flow' },
      { level: 2, title: 'Step 1: Audit Token Parser' },
      { level: 3, title: 'Step 1.1: Verify Edge Cases' },
      { level: 2, title: 'Step 2: Update Tests' },
    ]);
  });

  test('strips H1 title for <doc>, aligns UTF-16 comments, preserves notes across edits & undo', () => {
    const base = createPlanReviewState({
      artifactPath: '/tmp/brain/s1/implementation_plan.md',
      artifactName: 'implementation_plan.md',
      kind: 'plan_review',
      artifacts: [],
      content: SAMPLE_PLAN,
      selectedModelId: 'gemini-4-neon',
      returnModeId: 'accept-edits',
    });

    expect(getPlanReviewTitle(base)).toBe('Refactor Auth Flow');
    const docText = getPlanReviewDocText(base);
    expect(docText.startsWith('# Refactor Auth Flow')).toBe(false);
    expect(docText).toContain('Preamble note before sections.');
    expect(isPlanReviewSidebarShown(base)).toBe(true);
    expect(hasPlanReviewFeedback(base)).toBe(false);

    // Jump to second TOC section ("Step 1.1: Verify Edge Cases") -> heading index 1 inside <doc>
    const jumped = selectPlanTocIndex(base, 1);
    expect(getPlanReviewDocJump(jumped)).toEqual({ heading: 1, n: 1 });

    // Comment anchors align between doc coordinates (no H1) and section-relative offsets
    const quote = 'Inspect `src/auth/token.ts` carefully.';
    const docAt = docText.indexOf(quote);
    expect(docAt).toBeGreaterThan(0);
    const commented = addPlanComment(jumped, quote, docAt, 'Check expiry handling');
    expect(isPlanReviewSidebarShown(commented)).toBe(false);
    expect(hasPlanReviewFeedback(commented)).toBe(true);

    const docComments = getPlanReviewDocComments(commented);
    expect(docComments).toHaveLength(1);
    expect(docComments[0]!.quote).toBe(quote);
    expect(docComments[0]!.at).toBe(docAt);
    expect(docComments[0]!.note).toBe('Check expiry handling');

    // Editing note text updates comment
    const editedNote = updatePlanComment(commented, docComments[0]!.id, 'Check skew + expiry');
    expect(getPlanReviewDocComments(editedNote)[0]!.note).toBe('Check skew + expiry');

    // Double-click <doc> edit preserves title line and updates comment offset cleanly
    const modifiedDocText = docText.replace(
      'Preamble note before sections.',
      'Extended preamble note before sections.',
    );
    const afterDocEdit = applyPlanDocChange(editedNote, modifiedDocText);
    expect(afterDocEdit.edited).toBe(true);
    expect(afterDocEdit.sections[0]!.title).toBe('Refactor Auth Flow');
    expect(getPlanReviewDocComments(afterDocEdit)[0]!.at).toBe(
      modifiedDocText.indexOf(quote),
    );

    // Deleting Step 1 removes Step 1 and its nested Step 1.1
    const withoutComment = updatePlanComment(base, 'nonexistent', '');
    const deleted = deletePlanTocSection(withoutComment);
    expect(deleted.deleted).toEqual([
      'Step 1: Audit Token Parser',
      'Step 1.1: Verify Edge Cases',
    ]);
    expect(deleted.toc.length).toBe(1);
    expect(hasPlanReviewFeedback(deleted)).toBe(true);

    const feedback = buildPlanReviewFeedback(deleted);
    expect(feedback).toContain('Remove these sections:');
    expect(feedback).toContain('- Step 1: Audit Token Parser');

    const undone = undoPlanReviewChange(deleted);
    expect(undone.deleted).toEqual([]);
    expect(undone.toc.length).toBe(3);

    const editedRefine = buildPlanRefinePrompt(afterDocEdit);
    expect(editedRefine).toContain('edited implementation_plan.md locally');
    expect(editedRefine).toContain('Refinement feedback on the plan:');
    expect(buildPlanApprovePrompt(afterDocEdit)).toContain('approved it');
    expect(buildPlanApprovePrompt(base)).toBe(
      'Plan approved. Proceed with executing implementation_plan.md.',
    );
  });

  test('detects only completed top-level session brain artifact writes with RequestFeedback=true', () => {
    const tmp = makeHarnessTempDir();
    const sid = 'sess-detect';
    const brainFile = join(tmp, sid, 'implementation_plan.md');
    const nestedFile = join(tmp, sid, 'scratch', 'implementation_plan.md');

    // Orchestrator planner pre-tool denial -> ignored
    expect(
      extractArtifactWriteFromToolUpdate(
        {
          sessionUpdate: 'tool_call_update',
          name: 'write_file',
          status: 'failed',
          rawInput: {
            Path: brainFile,
            ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
          },
        },
        sid,
        { baseBrainDir: tmp },
      ),
    ).toBeNull();

    // Orchestrator planner-to-executor handoff -> ignored
    expect(
      extractArtifactWriteFromToolUpdate(
        {
          sessionUpdate: 'tool_call_update',
          name: 'exit_plan_mode',
          status: 'completed',
          rawInput: { plan: 'Step 1' },
        },
        sid,
        { baseBrainDir: tmp },
      ),
    ).toBeNull();

    // Scratch subdir -> ignored
    expect(
      extractArtifactWriteFromToolUpdate(
        {
          sessionUpdate: 'tool_call_update',
          name: 'write_file',
          status: 'completed',
          rawInput: {
            Path: nestedFile,
            ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
          },
        },
        sid,
        { baseBrainDir: tmp },
      ),
    ).toBeNull();

    // Completed top-level implementation_plan.md with RequestFeedback: true -> captured
    const hit = extractArtifactWriteFromToolUpdate(
      {
        sessionUpdate: 'tool_call_update',
        name: 'write_file',
        status: 'completed',
        rawInput: {
          Path: brainFile,
          ArtifactMetadata: {
            RequestFeedback: true,
            UserFacing: true,
            Summary: 'Auth refactor plan',
          },
        },
      },
      sid,
      { baseBrainDir: tmp },
    );
    expect(hit).toEqual({
      sessionId: sid,
      path: brainFile,
      summary: 'Auth refactor plan',
      requestFeedbackConfirmed: true,
    });
  });

  test('lists session artifacts prioritizing implementation_plan.md and writes atomically', async () => {
    const tmp = makeHarnessTempDir();
    const sid = 'sess-disk';
    const dir = join(tmp, sid);
    mkdirSync(join(dir, 'scratch'), { recursive: true });
    writeFileSync(join(dir, 'walkthrough.md'), '# Walkthrough\n\nDone.\n', 'utf8');
    writeFileSync(
      join(dir, 'walkthrough.md.metadata.json'),
      JSON.stringify({ summary: 'Summary w', requestFeedback: false, userFacing: true }),
      'utf8',
    );
    await writeArtifactContentAtomic(
      join(dir, 'implementation_plan.md'),
      '# My Plan\n\nStep 1.\n',
    );
    writeFileSync(
      join(dir, 'implementation_plan.md.metadata.json'),
      JSON.stringify({ summary: 'Plan summary', requestFeedback: true, userFacing: true }),
      'utf8',
    );
    writeFileSync(join(dir, 'scratch', 'ignored.md'), '# Ignored', 'utf8');

    const listed = await listSessionArtifacts(sid, { baseBrainDir: tmp });
    expect(listed.map(a => a.name)).toEqual(['implementation_plan.md', 'walkthrough.md']);
    expect(listed[0]!.requestFeedback).toBe(true);
    expect(listed[0]!.summary).toBe('Plan summary');

    const loaded = await readArtifactWithMetadata(listed[0]!.path);
    expect(loaded?.content).toContain('# My Plan');
    expect(loaded?.metadata.requestFeedback).toBe(true);
  });
});

describe('/artifact command & PlanReviewView TSX rendering', () => {
  test('/artifact and /review resolve locally while /plan stays passthrough', () => {
    const registry = new CommandRegistry();
    registry.setAcpCommands([
      { name: 'plan', description: 'Plan carefully before executing a task.' },
    ]);
    const d1 = dispatchSlashCommand('/artifact implementation_plan.md', registry);
    expect(d1.isCommand).toBe(true);
    if (d1.isCommand) {
      expect(d1.action).toEqual({
        type: 'open_artifact',
        query: 'implementation_plan.md',
      });
    }
    const d2 = dispatchSlashCommand('/review', registry);
    expect(d2.isCommand).toBe(true);
    if (d2.isCommand) {
      expect(d2.action).toEqual({ type: 'open_artifact' });
    }
    const d3 = dispatchSlashCommand('/plan inspect package.json', registry);
    expect(d3.isCommand).toBe(true);
    if (d3.isCommand) {
      expect(d3.action.type).toBe('passthrough_prompt');
    }
  });

  test('renders omp.overlay.planReview tree, hides TOC when commented, and switches Approve to Refine', () => {
    let planState = createPlanReviewState({
      artifactPath: '/tmp/brain/s1/implementation_plan.md',
      artifactName: 'implementation_plan.md',
      kind: 'plan_review',
      artifacts: [],
      content: SAMPLE_PLAN,
      selectedModelId: 'gemini-4-neon',
      returnModeId: 'accept-edits',
    });
    const choices = buildPlanReviewChoices(
      [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept Edits' },
        { value: 'plan', name: 'Plan' },
      ],
      'accept-edits',
    );
    const models = [
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    ];
    const noopCallbacks: PlanReviewCallbacks = {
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
    };

    const renderRoot = (supportsDoc: boolean, overrideState = planState): NodeJson => {
      const el = (
        <PlanReviewView
          planReview={overrideState}
          approvalChoices={choices}
          modelOptions={models}
          supportsDoc={supportsDoc}
          callbacks={noopCallbacks}
        />
      );
      return (el as Node).toJSON();
    };
    const renderTree = (supportsDoc: boolean, overrideState = planState) =>
      flattenNodeJson(renderRoot(supportsDoc, overrideState));

    expect(PLAN_REVIEW_TOC_PREFIX).toBe('layer.planReview.root.split.toc.');

    const nodes1 = renderTree(true);
    const overlay1 = nodes1.find(n => n.k === 'overlay');
    expect(overlay1?.p?.['role']).toBe('omp.overlay.planReview');
    expect(overlay1?.p?.['head']).toBe('Refactor Auth Flow');
    expect(nodes1.some(n => n.k === 'list' && n.p?.['role'] === 'omp.plan.toc')).toBe(true);
    expect(nodes1.some(n => n.k === 'doc' && n.p?.['role'] === 'omp.plan.doc')).toBe(true);
    expect(nodes1.some(n => n.k === 'buttons' && n.p?.['variant'] === 'split')).toBe(true);
    expect(nodes1.some(n => n.k === 'button' && n.p?.['text'] === 'Approve')).toBe(true);
    expect(nodes1.some(n => n.k === 'menu' && n.p?.['role'] === 'omp.plan.model')).toBe(true);
    const hintsRow = nodes1.find(n => n.k === 'row' && n.p?.['role'] === 'omp.overlay.hints');
    expect(hintsRow).toBeDefined();
    expect(hintsRow?.p?.['wrap']).toBe(true);
    const hintTexts = flattenNodeJson(hintsRow!).filter(n => n.k === 'text');
    expect(hintTexts.length).toBeGreaterThan(0);
    for (const ht of hintTexts) {
      const spans = ht.p?.['spans'] as Array<{ s?: string; t?: string }> | undefined;
      expect(spans?.every(sp => sp.s !== 'dim')).toBe(true);
      expect(spans?.some(sp => sp.s === 'muted')).toBe(true);
    }

    // Multi-artifact <tabs> sits directly under <overlay> above <col key="root">, TOC sits directly inside split row, and statusMessage sits outside hidden hints
    const multiArtifactState = {
      ...planState,
      artifacts: [
        {
          path: '/tmp/brain/s1/implementation_plan.md',
          name: 'implementation_plan.md',
          updatedAtMs: 1000,
          userFacing: true,
          requestFeedback: true,
        },
        {
          path: '/tmp/brain/s1/task.md',
          name: 'task.md',
          updatedAtMs: 900,
          userFacing: true,
          requestFeedback: false,
        },
      ],
      statusMessage: 'Saved to docs/plan.md',
    };
    const multiRootOverlay = renderRoot(true, multiArtifactState);
    expect(multiRootOverlay.c?.[0]?.k).toBe('tabs');
    expect(multiRootOverlay.c?.[0]?.p?.['variant']).toBe('segmented');
    const rootGridCol = multiRootOverlay.c?.[1];
    expect(rootGridCol?.k).toBe('col');
    const splitRow = rootGridCol?.c?.[0];
    expect(splitRow?.k).toBe('row');
    expect(splitRow?.p?.['align']).toBeUndefined();
    expect(splitRow?.c?.map(child => child.p?.['role'])).toEqual([
      'omp.plan.toc',
      'omp.plan.body',
    ]);
    const multiNodes = flattenNodeJson(multiRootOverlay);
    const multiHintsRow = multiNodes.find(n => n.k === 'row' && n.p?.['role'] === 'omp.overlay.hints');
    const multiHintsJson = JSON.stringify(multiHintsRow ?? {});
    expect(multiHintsJson).not.toContain('Saved to docs/plan.md');
    const visibleStatusNode = rootGridCol?.c?.find(
      child =>
        child.k === 'text' &&
        JSON.stringify(child.p?.['spans'] ?? []).includes('Saved to docs/plan.md'),
    );
    expect(visibleStatusNode).toBeDefined();

    // Adding a comment hides the TOC sidebar and turns Approve into Refine
    const docText = getPlanReviewDocText(planState);
    const quote = 'Add regression coverage.';
    planState = addPlanComment(planState, quote, docText.indexOf(quote), 'Keep fast');
    const nodes2 = renderTree(true);
    expect(nodes2.some(n => n.k === 'list' && n.p?.['role'] === 'omp.plan.toc')).toBe(false);
    expect(nodes2.some(n => n.k === 'button' && n.p?.['text'] === 'Refine')).toBe(true);

    // Fallback without doc capability uses <md>
    const nodes3 = renderTree(false);
    expect(nodes3.some(n => n.k === 'doc')).toBe(false);
    expect(nodes3.some(n => n.k === 'md' && n.p?.['role'] === 'omp.plan.doc')).toBe(true);
  });
});

describe('PlanReview controller ACP integration', () => {
  test('auto-opens after Orchestrator plan write at end_turn, approves back to pre-plan mode, and supports Refine + Escape draft retention', async () => {
    const tmp = makeHarnessTempDir();
    const brainRoot = join(tmp, 'brain');
    let currentMode = 'accept-edits';
    const modeHistory: string[] = [];

    const ctx = await createTestController({
      tmp,
      newSessionId: 'sess-pr',
      controllerOptions: { baseBrainDir: brainRoot },
      onRpc: (msg, acp) => {
        if (msg.method === 'session/set_config_option') {
          const p = (msg.params ?? {}) as { configId?: string; value?: string };
          if (p.configId === 'mode' && p.value) {
            currentMode = p.value;
            modeHistory.push(p.value);
          }
          acp.reply(msg.id, {
            configOptions: DEFAULT_TEST_CONFIG_OPTIONS.map(o =>
              o.id === 'mode' ? { ...o, currentValue: currentMode } : o,
            ),
          });
          return true;
        }
        return false;
      },
      onPrompt: (rec, msg, acp) => {
        if (rec.text.startsWith('Plan a change')) {
          const sid = rec.sessionId;
          const planPath = join(brainRoot, sid, 'implementation_plan.md');
          mkdirSync(join(brainRoot, sid), { recursive: true });

          // 1. Planner failed write attempt (must NOT trigger)
          acp.sendUpdate(sid, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-plan-fail',
            name: 'write_file',
            status: 'failed',
            rawInput: {
              Path: planPath,
              ArtifactMetadata: { RequestFeedback: true, UserFacing: true },
            },
          });
          // 2. Planner internal handoff via exit_plan_mode (must NOT trigger)
          acp.sendUpdate(sid, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-exit',
            name: 'exit_plan_mode',
            status: 'completed',
            rawInput: { plan: 'Write the plan' },
          });
          // 3. Executor completed write to implementation_plan.md
          writeFileSync(planPath, SAMPLE_PLAN, 'utf8');
          writeFileSync(
            `${planPath}.metadata.json`,
            JSON.stringify({
              summary: 'Refined plan',
              requestFeedback: true,
              userFacing: true,
            }),
            'utf8',
          );
          acp.sendUpdate(sid, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-plan-ok',
            name: 'write_file',
            status: 'completed',
            rawInput: {
              Path: planPath,
              Content: SAMPLE_PLAN,
              ArtifactMetadata: {
                Summary: 'Refined plan',
                RequestFeedback: true,
                UserFacing: true,
              },
            },
          });
          acp.reply(msg.id, { stopReason: 'end_turn' });
          return true;
        }
        acp.reply(msg.id, { stopReason: 'end_turn' });
        return true;
      },
    });

    await ctx.boot();

    // Switch accept-edits -> plan so controller records prePlanModeId = 'accept-edits'
    await ctx.controller.submitInput('/mode accept-edits');
    await ctx.controller.submitInput('/mode plan');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');

    // Send prompt that produces implementation_plan.md
    await ctx.controller.submitInput('Plan a change');
    await waitFor(() => ctx.controller.store.getState().planReview !== null);

    const opened = ctx.controller.store.getState().planReview!;
    expect(opened.kind).toBe('plan_review');
    expect(opened.returnModeId).toBe('accept-edits');
    expect(opened.artifactName).toBe('implementation_plan.md');

    // Add a <doc> comment, press Escape to close, then reopen via /artifact and confirm draft survives
    const nodes1 = [...ctx.replayWire().values()];
    const docNode = nodes1.find(n => n.k === 'doc');
    expect(docNode).toBeDefined();
    const docText = getPlanReviewDocText(opened);
    const quote = 'Add regression coverage.';
    ctx.testHost!.input.emitTspEvent({
      ev: 'comment',
      sf: 'oma',
      id: docNode!.id,
      quote,
      at: docText.indexOf(quote),
      note: 'Include negative case',
    });
    await waitFor(
      () => getPlanReviewDocComments(ctx.controller.store.getState().planReview!).length === 1,
    );

    await ctx.controller.handleKey({
      name: 'escape',
      ctrl: false,
      alt: false,
      meta: false,
      shift: false,
    });
    expect(ctx.controller.store.getState().planReview).toBeNull();

    // Reopen via /artifact -> comment is still preserved
    await ctx.controller.submitInput('/artifact');
    await waitFor(() => ctx.controller.store.getState().planReview !== null);
    expect(
      getPlanReviewDocComments(ctx.controller.store.getState().planReview!)[0]!.note,
    ).toBe('Include negative case');

    // Press Enter with feedback -> Refine keeps plan mode & sends structured feedback prompt
    await ctx.controller.handleKey({
      name: 'enter',
      ctrl: false,
      alt: false,
      meta: false,
      shift: false,
    });
    await waitFor(() => ctx.acp.sentPrompts.length === 2);
    expect(ctx.acp.sentPrompts[1]!.text).toContain('Refinement feedback on the plan:');
    expect(ctx.acp.sentPrompts[1]!.text).toContain('Include negative case');
    expect(ctx.controller.store.getState().controls.currentModeId).toBe('plan');
    expect(ctx.controller.store.getState().planReview).toBeNull();

    // Reopen via /artifact, edit <doc> in place, then press Enter (Approve) -> restores accept-edits & writes disk
    await ctx.controller.submitInput('/artifact');
    await waitFor(() => ctx.controller.store.getState().planReview !== null);
    const docNode2 = [...ctx.replayWire().values()].find(n => n.k === 'doc');
    expect(docNode2).toBeDefined();
    ctx.testHost!.input.emitTspEvent({
      ev: 'change',
      sf: 'oma',
      id: docNode2!.id,
      text: docText.replace('Add regression coverage.', 'Add full regression coverage.'),
    });
    await waitFor(() => ctx.controller.store.getState().planReview?.edited === true);

    await ctx.controller.handleKey({
      name: 'enter',
      ctrl: false,
      alt: false,
      meta: false,
      shift: false,
    });
    await waitFor(
      () =>
        ctx.acp.sentPrompts.length === 3 &&
        ctx.controller.store.getState().planReview === null &&
        !ctx.controller.store.getState().isStreaming,
    );
    expect(currentMode).toBe('accept-edits');
    expect(ctx.acp.sentPrompts[2]!.text).toContain('edited implementation_plan.md locally');
    const diskContent = readFileSync(
      join(brainRoot, 'sess-pr', 'implementation_plan.md'),
      'utf8',
    );
    expect(diskContent).toContain('Add full regression coverage.');

    await ctx.shutdown();
  });
});
