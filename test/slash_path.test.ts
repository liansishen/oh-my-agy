import { afterEach, describe, expect, test } from 'bun:test';
import { computeEditorDecor } from '../src/ui/ComposerView';
import {
  cleanupHarnessTempDirs,
  createTestController,
  waitFor,
} from './helpers/controller_harness';

afterEach(() => {
  cleanupHarnessTempDirs();
});

describe('Dragged file paths and leading `/` inputs', () => {
  test('computeEditorDecor highlights valid leading slash commands without highlighting file paths', () => {
    expect(computeEditorDecor('/model gemini')).toEqual([{ from: 0, to: 6, s: 'accent' }]);
    expect(computeEditorDecor('/skill:antigravity-guide help')).toEqual([
      { from: 0, to: 24, s: 'accent' },
    ]);
    expect(computeEditorDecor('/?')).toEqual([{ from: 0, to: 2, s: 'accent' }]);

    expect(computeEditorDecor('/Users/alice/Desktop/shot.png')).toBeUndefined();
    expect(computeEditorDecor('/README.md 请看这个文件')).toBeUndefined();
    expect(computeEditorDecor('/D:/Projects/oh-my-agy/src/app/controller.ts')).toBeUndefined();
    expect(computeEditorDecor('// comment line')).toBeUndefined();
  });

  test('AppController submits dragged file paths as normal ACP prompts and preserves draft on unknown commands', async () => {
    const existingRootPaths = new Set(['/tmp', '/Applications']);
    const ctx = await createTestController({
      newSessionId: n => `sess-slash-path-${n}`,
      controllerOptions: {
        pathExists: candidate => existingRootPaths.has(candidate),
      },
    });
    try {
      await ctx.boot();

      const draggedPathPrompt = '/Users/alice/Desktop/screenshot.png 帮我看下这个报错';
      ctx.controller.store.draft.setText(draggedPathPrompt);
      await ctx.controller.submitInput(draggedPathPrompt);

      expect(ctx.acp.sentPrompts).toHaveLength(1);
      expect(ctx.acp.sentPrompts[0]?.text).toBe(draggedPathPrompt);
      expect(ctx.controller.store.draft.text).toBe('');
      expect(
        ctx.controller.store.getState().toasts.some(t => t.text.includes('Unknown command')),
      ).toBe(false);

      await waitFor(() => !ctx.controller.store.getState().isBusy);
      ctx.controller.store.draft.setText('/tmp');
      await ctx.controller.submitInput('/tmp');
      await waitFor(() => ctx.acp.sentPrompts.length === 2);
      expect(ctx.acp.sentPrompts[1]?.text).toBe('/tmp');
      expect(ctx.controller.store.draft.text).toBe('');

      await waitFor(() => !ctx.controller.store.getState().isBusy);
      ctx.controller.store.draft.setText('/modl gemini');
      const cursorBeforeUnknown = ctx.controller.store.draft.cursor;
      const historyCountBeforeUnknown = ctx.controller.store.history.length;
      await ctx.controller.submitInput('/modl gemini');

      expect(ctx.acp.sentPrompts).toHaveLength(2);
      expect(ctx.controller.store.draft.text).toBe('/modl gemini');
      expect(ctx.controller.store.draft.cursor).toBe(cursorBeforeUnknown);
      expect(ctx.controller.store.history.length).toBe(historyCountBeforeUnknown);
      expect(
        ctx.controller.store.getState().toasts.some(t => t.text.includes('Unknown command /modl')),
      ).toBe(true);
    } finally {
      await ctx.shutdown();
    }
  });
});
