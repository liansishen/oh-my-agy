import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Key } from '@stencil-hq/tern';
import type { ClipboardService } from '../src/app/controller';
import { DraftEngine } from '../src/editor/draft';
import { AppStore } from '../src/state/store';
import {
  detectImageMime,
  imageExtensionForMime,
  isPngBytes,
  MAX_CLIPBOARD_IMAGE_BYTES,
  readClipboardImage,
  type ClipboardExecFn,
  type ClipboardImage,
} from '../src/termio/clipboard';
import {
  cleanupHarnessTempDirs,
  createTestController,
  makeHarnessTempDir,
  TestTernHost,
  waitFor,
} from './helpers/controller_harness';

afterEach(() => cleanupHarnessTempDirs());

const PNG_SAMPLE_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const PNG_SAMPLE_B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x53,
]);
const JPEG_SAMPLE = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF87A_SAMPLE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00]);
const GIF89A_SAMPLE = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_SAMPLE = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const WAVE_SAMPLE = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
]);

function makeKey(overrides: Partial<Key> & { name: string }): Key {
  return {
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
    ...overrides,
  };
}

function makeMockClipboard(overrides: Partial<ClipboardService> = {}): ClipboardService {
  return {
    readImage: async () => null,
    readText: async () => null,
    writeText: async () => true,
    isRemoteSshWithoutDisplay: () => false,
    ...overrides,
  };
}

describe('clipboard image format detection & cross-platform readers', () => {
  test('detectImageMime identifies PNG, JPEG, GIF87a/89a, WebP and rejects non-images', () => {
    expect(isPngBytes(PNG_SAMPLE_A)).toBe(true);
    expect(detectImageMime(PNG_SAMPLE_A)).toBe('image/png');
    expect(detectImageMime(JPEG_SAMPLE)).toBe('image/jpeg');
    expect(detectImageMime(GIF87A_SAMPLE)).toBe('image/gif');
    expect(detectImageMime(GIF89A_SAMPLE)).toBe('image/gif');
    expect(detectImageMime(WEBP_SAMPLE)).toBe('image/webp');

    expect(detectImageMime(WAVE_SAMPLE)).toBeNull();
    expect(detectImageMime(new Uint8Array([0x89, 0x50]))).toBeNull();
    expect(detectImageMime(new TextEncoder().encode('plain text'))).toBeNull();

    expect(imageExtensionForMime('image/png')).toBe('png');
    expect(imageExtensionForMime('image/jpeg')).toBe('jpg');
    expect(imageExtensionForMime('image/gif')).toBe('gif');
    expect(imageExtensionForMime('image/webp')).toBe('webp');
  });

  test('Darwin JXA reader handles direct pasteboard temp images, cleans temp file, and handles oversize/none', async () => {
    let observedTempPath = '';
    const execTempJpeg: ClipboardExecFn = async cmd => {
      expect(cmd[0]).toBe('osascript');
      expect(cmd[1]).toBe('-l');
      expect(cmd[2]).toBe('JavaScript');
      observedTempPath = cmd[cmd.length - 1] ?? '';
      await writeFile(observedTempPath, JPEG_SAMPLE);
      return {
        ok: true,
        stdout: new TextEncoder().encode(JSON.stringify({ kind: 'temp', mimeType: 'image/jpeg' })),
      };
    };

    const jpeg = await readClipboardImage({ platform: 'darwin', exec: execTempJpeg });
    expect(jpeg).toEqual({ data: JPEG_SAMPLE, mimeType: 'image/jpeg' });
    expect(observedTempPath.length).toBeGreaterThan(0);
    expect(existsSync(observedTempPath)).toBe(false);

    const oversizeBytes = MAX_CLIPBOARD_IMAGE_BYTES + 1024;
    const execOversize: ClipboardExecFn = async () => ({
      ok: true,
      stdout: new TextEncoder().encode(
        JSON.stringify({ kind: 'oversize', mimeType: 'image/png', byteLength: oversizeBytes })
      ),
    });
    const oversize = await readClipboardImage({ platform: 'darwin', exec: execOversize });
    expect(oversize).toEqual({
      kind: 'oversize',
      mimeType: 'image/png',
      byteLength: oversizeBytes,
    });

    const execNone: ClipboardExecFn = async () => ({
      ok: true,
      stdout: new TextEncoder().encode(JSON.stringify({ kind: 'none' })),
    });
    expect(await readClipboardImage({ platform: 'darwin', exec: execNone })).toBeNull();

    const execFail: ClipboardExecFn = async () => ({ ok: false, stdout: new Uint8Array(0) });
    expect(await readClipboardImage({ platform: 'darwin', exec: execFail })).toBeNull();
  });

  test('Darwin JXA reader handles Finder copied image file, rejects non-image file, and flags oversize image file without full read', async () => {
    const dir = makeHarnessTempDir('oma-clip-darwin-');
    const webpPath = join(dir, 'finder photo.webp');
    const txtPath = join(dir, 'README.md');
    const hugePngPath = join(dir, 'huge.png');

    await writeFile(webpPath, WEBP_SAMPLE);
    await writeFile(txtPath, '# Not an image\n');
    await writeFile(hugePngPath, PNG_SAMPLE_A);
    await truncate(hugePngPath, MAX_CLIPBOARD_IMAGE_BYTES + 4096);

    const fileExec =
      (path: string): ClipboardExecFn =>
      async () => ({
        ok: true,
        stdout: new TextEncoder().encode(JSON.stringify({ kind: 'file', path })),
      });

    const img = await readClipboardImage({ platform: 'darwin', exec: fileExec(webpPath) });
    expect(img).toEqual({ data: WEBP_SAMPLE, mimeType: 'image/webp' });

    expect(await readClipboardImage({ platform: 'darwin', exec: fileExec(txtPath) })).toBeNull();

    const huge = await readClipboardImage({ platform: 'darwin', exec: fileExec(hugePngPath) });
    expect(huge).toEqual({
      kind: 'oversize',
      mimeType: 'image/png',
      byteLength: MAX_CLIPBOARD_IMAGE_BYTES + 4096,
    });
  });

  test('Linux reader negotiates MIME types on Wayland and X11 and falls back cleanly', async () => {
    const calls: string[][] = [];
    const waylandExec: ClipboardExecFn = async cmd => {
      calls.push([...cmd]);
      if (cmd[0] === 'wl-paste' && cmd[1] === '--list-types') {
        return { ok: true, stdout: new TextEncoder().encode('text/plain\nimage/jpeg\n') };
      }
      if (cmd[0] === 'wl-paste' && cmd[3] === 'image/jpeg') {
        return { ok: true, stdout: JPEG_SAMPLE };
      }
      return { ok: false, stdout: new Uint8Array(0) };
    };

    const waylandImg = await readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      exec: waylandExec,
    });
    expect(waylandImg).toEqual({ data: JPEG_SAMPLE, mimeType: 'image/jpeg' });
    expect(calls).toEqual([
      ['wl-paste', '--list-types'],
      ['wl-paste', '--no-newline', '--type', 'image/jpeg'],
    ]);

    const x11Calls: string[][] = [];
    const x11Exec: ClipboardExecFn = async cmd => {
      x11Calls.push([...cmd]);
      if (cmd[0] === 'xclip' && cmd.includes('TARGETS')) {
        return { ok: true, stdout: new TextEncoder().encode('UTF8_STRING\nimage/webp\n') };
      }
      if (cmd[0] === 'xclip' && cmd.includes('image/webp')) {
        return { ok: true, stdout: WEBP_SAMPLE };
      }
      return { ok: false, stdout: new Uint8Array(0) };
    };
    const x11Img = await readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      exec: x11Exec,
    });
    expect(x11Img).toEqual({ data: WEBP_SAMPLE, mimeType: 'image/webp' });
    expect(x11Calls).toEqual([
      ['xclip', '-selection', 'clipboard', '-t', 'TARGETS', '-o'],
      ['xclip', '-selection', 'clipboard', '-t', 'image/webp', '-o'],
    ]);

    const fallbackCalls: string[][] = [];
    const fallbackExec: ClipboardExecFn = async cmd => {
      fallbackCalls.push([...cmd]);
      if (cmd[1] === '--list-types') return { ok: false, stdout: new Uint8Array(0) };
      if (cmd[3] === 'image/png') return { ok: true, stdout: PNG_SAMPLE_A };
      return { ok: false, stdout: new Uint8Array(0) };
    };
    const fallbackImg = await readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      exec: fallbackExec,
    });
    expect(fallbackImg).toEqual({ data: PNG_SAMPLE_A, mimeType: 'image/png' });
    expect(fallbackCalls).toEqual([
      ['wl-paste', '--list-types'],
      ['wl-paste', '--no-newline', '--type', 'image/png'],
    ]);

    const oversizeLinuxPayload = new Uint8Array(MAX_CLIPBOARD_IMAGE_BYTES + 1);
    oversizeLinuxPayload.set(PNG_SAMPLE_A, 0);
    const oversizeLinuxExec: ClipboardExecFn = async cmd => {
      if (cmd[1] === '--list-types') {
        return { ok: true, stdout: new TextEncoder().encode('image/png\n') };
      }
      return { ok: true, stdout: oversizeLinuxPayload };
    };
    expect(
      await readClipboardImage({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        exec: oversizeLinuxExec,
      })
    ).toEqual({
      kind: 'oversize',
      mimeType: 'image/png',
      byteLength: MAX_CLIPBOARD_IMAGE_BYTES + 1,
    });

    const textOnlyCalls: string[][] = [];
    const textOnlyExec: ClipboardExecFn = async cmd => {
      textOnlyCalls.push([...cmd]);
      return { ok: true, stdout: new TextEncoder().encode('text/plain;charset=utf-8\n') };
    };
    expect(
      await readClipboardImage({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        exec: textOnlyExec,
      })
    ).toBeNull();
    expect(textOnlyCalls).toEqual([['wl-paste', '--list-types']]);
  });

  test('Windows reader handles both clipboard bitmap IMAGE: and Explorer FILE: drop list', async () => {
    const dir = makeHarnessTempDir('oma-clip-win-');
    const jpgPath = join(dir, 'explorer.jpg');
    const txtPath = join(dir, 'notes.txt');
    await writeFile(jpgPath, JPEG_SAMPLE);
    await writeFile(txtPath, 'hello');

    const imgExec: ClipboardExecFn = async () => ({
      ok: true,
      stdout: new TextEncoder().encode(`IMAGE:${Buffer.from(PNG_SAMPLE_A).toString('base64')}`),
    });
    const bmp = await readClipboardImage({ platform: 'win32', exec: imgExec });
    expect(bmp).toEqual({ data: PNG_SAMPLE_A, mimeType: 'image/png' });

    const fileImgExec: ClipboardExecFn = async () => ({
      ok: true,
      stdout: new TextEncoder().encode(`FILE:${jpgPath}`),
    });
    const dropImg = await readClipboardImage({ platform: 'win32', exec: fileImgExec });
    expect(dropImg).toEqual({ data: JPEG_SAMPLE, mimeType: 'image/jpeg' });

    const fileTxtExec: ClipboardExecFn = async () => ({
      ok: true,
      stdout: new TextEncoder().encode(`FILE:${txtPath}`),
    });
    expect(await readClipboardImage({ platform: 'win32', exec: fileTxtExec })).toBeNull();
  });
});

describe('DraftEngine & AppStore clipboard paste primitives', () => {
  test('DraftEngine yields empty bracketed paste while preserving non-empty paste', () => {
    const engine = new DraftEngine({ initialText: 'hi ' });
    expect(engine.handleKey({ name: 'paste', text: '' })).toEqual({
      handled: false,
      changed: false,
    });
    expect(engine.text).toBe('hi ');

    expect(engine.handleKey({ name: 'paste', text: 'line1\r\nline2' })).toEqual({
      handled: true,
      changed: true,
    });
    expect(engine.text).toBe('hi line1\nline2');
  });

  test('AppStore.addAttachment returns boolean and deduplicates by blobId or base64Data', () => {
    const store = new AppStore({ cwd: '/tmp' });
    const b64 = Buffer.from(PNG_SAMPLE_A).toString('base64');

    expect(
      store.addAttachment({
        id: 'img-1',
        kind: 'image',
        name: 'clipboard-1.png',
        mime: 'image/png',
        ext: 'png',
        size: PNG_SAMPLE_A.byteLength,
        base64Data: b64,
      })
    ).toBe(true);

    expect(
      store.addAttachment({
        id: 'img-2',
        kind: 'image',
        name: 'clipboard-2.png',
        mime: 'image/png',
        ext: 'png',
        size: PNG_SAMPLE_A.byteLength,
        base64Data: b64,
      })
    ).toBe(false);

    expect(store.getState().pendingAttachments).toHaveLength(1);
  });
});

describe('AppController clipboard image paste E2E', () => {
  test('Ctrl+V, Cmd+V, and Alt+V all attach images and send ACP ImageContentBlock on submit', async () => {
    const queue: Array<ClipboardImage | null> = [
      { data: PNG_SAMPLE_A, mimeType: 'image/png' },
      { data: JPEG_SAMPLE, mimeType: 'image/jpeg' },
      { data: WEBP_SAMPLE, mimeType: 'image/webp' },
    ];
    const ctx = await createTestController({
      controllerOptions: {
        clipboard: makeMockClipboard({
          readImage: async () => queue.shift() ?? null,
        }),
      },
    });
    await ctx.boot();

    try {
      await ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      await ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      await ctx.controller.handleKey(makeKey({ name: 'v', alt: true }));

      const attachments = ctx.controller.store.getState().pendingAttachments;
      expect(attachments.map(a => ({ name: a.name, mime: a.mime, ext: a.ext }))).toEqual([
        { name: 'clipboard-1.png', mime: 'image/png', ext: 'png' },
        { name: 'clipboard-2.jpg', mime: 'image/jpeg', ext: 'jpg' },
        { name: 'clipboard-3.webp', mime: 'image/webp', ext: 'webp' },
      ]);
      expect(attachments.every(a => Boolean(a.blobId && a.base64Data))).toBe(true);

      await ctx.controller.submitInput('Compare these images');
      await waitFor(() => ctx.acp.sentPrompts.length === 1);

      const blocks = ctx.acp.sentPrompts[0]!.blocks as Array<Record<string, unknown>>;
      expect(blocks).toEqual([
        {
          type: 'image',
          mimeType: 'image/png',
          data: Buffer.from(PNG_SAMPLE_A).toString('base64'),
        },
        {
          type: 'image',
          mimeType: 'image/jpeg',
          data: Buffer.from(JPEG_SAMPLE).toString('base64'),
        },
        {
          type: 'image',
          mimeType: 'image/webp',
          data: Buffer.from(WEBP_SAMPLE).toString('base64'),
        },
        {
          type: 'text',
          text: 'Compare these images',
        },
      ]);
    } finally {
      await ctx.shutdown();
    }
  });

  test('empty bracketed paste reads clipboard image only and never falls back to text; non-empty paste inserts text directly', async () => {
    let imagePayload: ClipboardImage | null = { data: PNG_SAMPLE_A, mimeType: 'image/png' };
    let readImageCalls = 0;
    let readTextCalls = 0;

    const ctx = await createTestController({
      controllerOptions: {
        clipboard: makeMockClipboard({
          readImage: async () => {
            readImageCalls += 1;
            return imagePayload;
          },
          readText: async () => {
            readTextCalls += 1;
            return 'stale clipboard text';
          },
        }),
      },
    });
    await ctx.boot();

    try {
      await ctx.controller.handleKey(makeKey({ name: 'paste', text: '' }));
      expect(readImageCalls).toBe(1);
      expect(readTextCalls).toBe(0);
      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(1);
      expect(ctx.controller.store.draft.text).toBe('');

      imagePayload = null;
      await ctx.controller.handleKey(makeKey({ name: 'paste', text: '' }));
      expect(readImageCalls).toBe(2);
      expect(readTextCalls).toBe(0);
      expect(ctx.controller.store.draft.text).toBe('');

      await ctx.controller.handleKey(makeKey({ name: 'paste', text: 'hello paste' }));
      expect(readImageCalls).toBe(2);
      expect(ctx.controller.store.draft.text).toBe('hello paste');

      await ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      expect(readTextCalls).toBe(1);
      expect(ctx.controller.store.draft.text).toBe('hello pastestale clipboard text');
    } finally {
      await ctx.shutdown();
    }
  });

  test('startup (initializing) Cmd+V paste persists through session/new and delivers ImageContentBlock once ready', async () => {
    let releaseInit: (() => void) | null = null;
    const initGate = new Promise<void>(resolve => {
      releaseInit = resolve;
    });

    const ctx = await createTestController({
      onRpc: (msg, acp) => {
        if (msg.method === 'initialize') {
          void initGate.then(() => {
            acp.reply(msg.id, {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: true, audio: false, embeddedContext: true },
              },
            });
          });
          return true;
        }
        return false;
      },
      controllerOptions: {
        clipboard: makeMockClipboard({
          readImage: async () => ({ data: PNG_SAMPLE_A, mimeType: 'image/png' }),
        }),
      },
    });

    ctx.start();
    await waitFor(() => ctx.acp.received.some(m => m.method === 'initialize'));

    try {
      expect(ctx.controller.store.getState().isReady).toBe(false);

      await ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(1);
      expect(ctx.controller.store.getState().pendingAttachments[0]?.name).toBe('clipboard-1.png');

      releaseInit!();
      await ctx.controller.readyPromise;
      await waitFor(() => ctx.controller.store.getState().isReady);

      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(1);
      expect(ctx.controller.store.getState().pendingAttachments[0]?.name).toBe('clipboard-1.png');

      ctx.controller.store.draft.setText('Inspect startup screenshot');
      await ctx.controller.handleKey(makeKey({ name: 'enter' }));
      await waitFor(() => ctx.acp.sentPrompts.length === 1);

      const blocks = ctx.acp.sentPrompts[0]!.blocks as Array<Record<string, unknown>>;
      expect(blocks).toEqual([
        {
          type: 'image',
          mimeType: 'image/png',
          data: Buffer.from(PNG_SAMPLE_A).toString('base64'),
        },
        {
          type: 'text',
          text: 'Inspect startup screenshot',
        },
      ]);
    } finally {
      await ctx.shutdown();
    }
  });

  test('deduplicates identical images without bumping sequence, guards concurrent paste, rejects >16 MiB, and warns on headless SSH', async () => {
    let readCount = 0;
    let releaseSlowRead: ((img: ClipboardImage | null) => void) | null = null;
    let mode: 'slow-a' | 'dup-a' | 'b' | 'oversize' | 'ssh' = 'slow-a';

    const ctx = await createTestController({
      controllerOptions: {
        clipboard: makeMockClipboard({
          isRemoteSshWithoutDisplay: () => mode === 'ssh',
          readImage: async () => {
            readCount += 1;
            if (mode === 'slow-a') {
              return new Promise<ClipboardImage | null>(resolve => {
                releaseSlowRead = resolve;
              });
            }
            if (mode === 'dup-a') return { data: PNG_SAMPLE_A, mimeType: 'image/png' };
            if (mode === 'b') return { data: PNG_SAMPLE_B, mimeType: 'image/png' };
            if (mode === 'oversize') {
              return {
                kind: 'oversize',
                mimeType: 'image/png',
                byteLength: MAX_CLIPBOARD_IMAGE_BYTES + 2 * 1024 * 1024,
              };
            }
            return null;
          },
          readText: async () => 'should-not-paste-on-oversize',
        }),
      },
    });
    await ctx.boot();

    try {
      const firstPaste = ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      const secondConcurrentPaste = ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      await waitFor(() => releaseSlowRead !== null);
      releaseSlowRead!({ data: PNG_SAMPLE_A, mimeType: 'image/png' });
      await Promise.all([firstPaste, secondConcurrentPaste]);

      expect(readCount).toBe(1);
      expect(ctx.controller.store.getState().pendingAttachments.map(a => a.name)).toEqual([
        'clipboard-1.png',
      ]);

      mode = 'dup-a';
      await ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(1);
      expect(ctx.controller.store.getState().toasts.at(-1)?.text).toBe('Image already attached');

      mode = 'b';
      await ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      expect(ctx.controller.store.getState().pendingAttachments.map(a => a.name)).toEqual([
        'clipboard-1.png',
        'clipboard-2.png',
      ]);

      mode = 'oversize';
      await ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(2);
      expect(ctx.controller.store.draft.text).toBe('');
      expect(ctx.controller.store.getState().toasts.at(-1)?.text).toContain('Image too large');
      expect(ctx.controller.store.getState().toasts.at(-1)?.text).toContain('16 MiB');

      mode = 'ssh';
      const readsBeforeSsh = readCount;
      await ctx.controller.handleKey(makeKey({ name: 'v', ctrl: true }));
      expect(readCount).toBe(readsBeforeSsh);
      expect(ctx.controller.store.getState().toasts.at(-1)?.text).toContain(
        'Remote SSH session'
      );
    } finally {
      await ctx.shutdown();
    }
  });

  test('skips session.blob when terminal omits blobs capability while still deduplicating and sending ImageContentBlock', async () => {
    const noBlobHost = new TestTernHost(['settle', 'dock', 'scroll', 'font', 'aside']);
    const ctx = await createTestController({
      host: noBlobHost,
      controllerOptions: {
        clipboard: makeMockClipboard({
          readImage: async () => ({ data: JPEG_SAMPLE, mimeType: 'image/jpeg' }),
        }),
      },
    });
    await ctx.boot();

    try {
      expect(ctx.session.caps.features.includes('blobs')).toBe(false);

      await ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      const [att] = ctx.controller.store.getState().pendingAttachments;
      expect(att).toBeDefined();
      expect(att?.blobId).toBeUndefined();
      expect(att?.base64Data).toBe(Buffer.from(JPEG_SAMPLE).toString('base64'));
      expect(att?.name).toBe('clipboard-1.jpg');

      await ctx.controller.handleKey(makeKey({ name: 'v', meta: true }));
      expect(ctx.controller.store.getState().pendingAttachments).toHaveLength(1);
      expect(ctx.controller.store.getState().toasts.at(-1)?.text).toBe('Image already attached');

      await ctx.controller.submitInput('No-blob terminal image');
      await waitFor(() => ctx.acp.sentPrompts.length === 1);
      const blocks = ctx.acp.sentPrompts[0]!.blocks as Array<Record<string, unknown>>;
      expect(blocks[0]).toEqual({
        type: 'image',
        mimeType: 'image/jpeg',
        data: Buffer.from(JPEG_SAMPLE).toString('base64'),
      });
    } finally {
      await ctx.shutdown();
    }
  });

  test('/help overlay displays both ctrl+v and cmd+v for paste shortcut', async () => {
    const ctx = await createTestController();
    await ctx.boot();

    try {
      await ctx.controller.submitInput('/help');
      await waitFor(() => ctx.controller.store.getState().helpOpen);

      const tables = [...ctx.replayWire().values()].filter(n => n.k === 'table');
      const rows = tables.flatMap(
        t => (t.p['rows'] as Array<{ id?: string; cells?: Record<string, unknown> }>) ?? []
      );
      const pasteRow = rows.find(r => r.id === 'paste');
      expect(pasteRow).toBeDefined();
      expect(JSON.stringify(pasteRow?.cells?.['keys'])).toContain('ctrl+v');
      expect(JSON.stringify(pasteRow?.cells?.['keys'])).toContain('cmd+v');
      expect(pasteRow?.cells?.['action']).toBe('Paste image or text');
    } finally {
      await ctx.shutdown();
    }
  });
});
