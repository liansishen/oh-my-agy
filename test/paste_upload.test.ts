import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TermInput } from '@stencil-hq/tern';

import {
  buildPasteChipPreview,
  extractCandidateFilePathsFromText,
  extractImagePastePathsFromText,
  extractPastePathsFromText,
  normalizePastedPath,
  shouldCollapsePaste,
} from '../src/editor/paste.ts';
import {
  cleanupHarnessTempDirs,
  createTestController,
  makeHarnessTempDir,
  waitFor,
} from './helpers/controller_harness.ts';
import { AppStore } from '../src/state/store.ts';
import {
  detectImageMimeFromBytes,
  extensionForImageMime,
  isClipboardAvailable,
  isClipboardTerminalLocal,
  isWslEnvironment,
  probeImageDimensions,
} from '../src/termio/clipboard.ts';
import {
  createOsc5522InputSplitter,
  EnhancedPasteController,
  isOsc5522Packet,
  parseOsc5522Packet,
} from '../src/termio/enhanced_paste.ts';

function makeFakePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false); // IHDR length
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeFakeGif(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return bytes;
}

function makeFakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0xff, 0xd9, // EOI
  ]);
}

function makeFakeWebpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  bytes[24] = wMinus1 & 0xff;
  bytes[25] = (wMinus1 >> 8) & 0xff;
  bytes[26] = (wMinus1 >> 16) & 0xff;
  bytes[27] = hMinus1 & 0xff;
  bytes[28] = (hMinus1 >> 8) & 0xff;
  bytes[29] = (hMinus1 >> 16) & 0xff;
  return bytes;
}

describe('clipboard image formats, dimensions & WSL detection', () => {
  test('detects PNG, JPEG, GIF, WebP magic headers and probes dimensions', () => {
    const png = makeFakePng(1280, 720);
    expect(detectImageMimeFromBytes(png)).toBe('image/png');
    expect(extensionForImageMime('image/png')).toBe('png');
    expect(probeImageDimensions(png)).toEqual({ width: 1280, height: 720 });

    const jpg = makeFakeJpeg(800, 600);
    expect(detectImageMimeFromBytes(jpg)).toBe('image/jpeg');
    expect(extensionForImageMime('image/jpeg')).toBe('jpg');
    expect(probeImageDimensions(jpg)).toEqual({ width: 800, height: 600 });

    const gif = makeFakeGif(320, 240);
    expect(detectImageMimeFromBytes(gif)).toBe('image/gif');
    expect(extensionForImageMime('image/gif')).toBe('gif');
    expect(probeImageDimensions(gif)).toEqual({ width: 320, height: 240 });

    const webp = makeFakeWebpVp8x(1920, 1080);
    expect(detectImageMimeFromBytes(webp)).toBe('image/webp');
    expect(extensionForImageMime('image/webp')).toBe('webp');
    expect(probeImageDimensions(webp)).toEqual({ width: 1920, height: 1080 });

    expect(detectImageMimeFromBytes(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(probeImageDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  test('detects WSL and SSH terminal clipboard locality accurately', () => {
    expect(isWslEnvironment({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', '5.15.0')).toBe(true);
    expect(isWslEnvironment({}, 'linux', '6.6.87.2-microsoft-standard-WSL2')).toBe(true);
    expect(isWslEnvironment({ WSL_DISTRO_NAME: 'Ubuntu' }, 'win32', 'Microsoft')).toBe(false);

    expect(isClipboardAvailable({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux')).toBe(true);
    expect(
      isClipboardAvailable({ WSL_DISTRO_NAME: 'Ubuntu', SSH_TTY: '/dev/pts/1' }, 'linux'),
    ).toBe(false);
    expect(isClipboardTerminalLocal({ SSH_CLIENT: '1.2.3.4 22' })).toBe(false);
    expect(isClipboardTerminalLocal({})).toBe(true);
  });
});

describe('paste path extraction & large-paste collapsing', () => {
  test('extracts quoted, shell-escaped, file:// URL, Windows, and spaced single paths', () => {
    expect(extractImagePastePathsFromText("'/tmp/my screen.png'")).toEqual(['/tmp/my screen.png']);
    expect(extractImagePastePathsFromText('/tmp/my\\ shot\\ (1).jpeg')).toEqual([
      '/tmp/my shot (1).jpeg',
    ]);
    expect(extractImagePastePathsFromText('file:///Users/alice/Desktop/shot%201.webp')).toEqual([
      '/Users/alice/Desktop/shot 1.webp',
    ]);
    expect(extractImagePastePathsFromText('~/Pictures/a.png /tmp/b.gif')).toEqual([
      '~/Pictures/a.png',
      '/tmp/b.gif',
    ]);
    expect(
      extractImagePastePathsFromText('/Users/alice/Desktop/Screenshot 2026-12-07 at 11.30.00.png'),
    ).toEqual(['/Users/alice/Desktop/Screenshot 2026-12-07 at 11.30.00.png']);
    expect(extractImagePastePathsFromText('C:\\Users\\alice\\Desktop\\shot.png')).toEqual([
      'C:\\Users\\alice\\Desktop\\shot.png',
    ]);

    // Reject prose and multi-path ambiguous unescaped payloads
    expect(extractImagePastePathsFromText('see /tmp/a.png please')).toBeUndefined();
    expect(extractImagePastePathsFromText('/tmp/a.png /tmp/b shot.png')).toBeUndefined();
    expect(extractPastePathsFromText('https://example.com/a.png')).toBeUndefined();
    expect(extractCandidateFilePathsFromText('/Users/alice/src/app.ts')).toEqual([
      '/Users/alice/src/app.ts',
    ]);
    expect(normalizePastedPath('file://C:/Users/alice/My%20Docs/clip.pdf')).toBe(
      'C:\\Users\\alice\\My Docs\\clip.pdf',
    );
    expect(extractCandidateFilePathsFromText('file://C:/Users/alice/My%20Docs/clip.pdf')).toEqual([
      'C:\\Users\\alice\\My Docs\\clip.pdf',
    ]);
    expect(extractCandidateFilePathsFromText('just normal chat text')).toBeUndefined();
  });

  test('collapses pastes exceeding line or char thresholds and builds preview', () => {
    const short = 'line1\nline2';
    expect(shouldCollapsePaste(short)).toBe(false);

    const elevenLines = Array.from({ length: 11 }, (_, i) => `row-${i + 1}`).join('\r\n');
    expect(shouldCollapsePaste(elevenLines)).toBe(true);
    const preview = buildPasteChipPreview(elevenLines, 3);
    expect(preview.lineCount).toBe(11);
    expect(preview.caption).toBe('+11 lines');
    expect(preview.preview).toBe('row-1\nrow-2\nrow-3');

    const longSingleLine = 'a'.repeat(1001);
    expect(shouldCollapsePaste(longSingleLine)).toBe(true);
    expect(buildPasteChipPreview(longSingleLine, 3).caption).toBe('1001 chars');
  });
});

describe('OSC 5522 splitter, controller & AppStore attachment updates', () => {
  test('splits chunked OSC 5522 packets without disturbing bracketed paste or normal keys', async () => {
    const emitter = new EventEmitter();
    const fakeInput: TermInput = {
      on(ev, fn) {
        emitter.on(ev, fn);
        return this;
      },
      off(ev, fn) {
        emitter.off(ev, fn);
        return this;
      },
      isTTY: true,
    };

    const splitter = createOsc5522InputSplitter(fakeInput);
    const packets: string[] = [];
    const passedChunks: Uint8Array[] = [];
    splitter.setPacketHandler((pkt) => packets.push(pkt));
    splitter.input.on('data', (chunk) => {
      passedChunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });

    // Feed split OSC 5522 packet across chunks mixed with normal key 'a' and TSP event
    emitter.emit('data', Buffer.from('a\x1b]55'));
    emitter.emit('data', Buffer.from('22;type=read:status=OK\x07b'));
    emitter.emit('data', Buffer.from('\x1b_tsp;e:{"ev":"ack"}\x1b\\'));
    // Literal OSC 5522 text inside bracketed paste passes straight through
    emitter.emit('data', Buffer.from('\x1b[200~\x1b]5522;literal\x07\x1b[201~'));
    // Split lone ESC prefix flushes after short timeout
    emitter.emit('data', Buffer.from('\x1b]5'));
    await new Promise((r) => setTimeout(r, 40));

    expect(packets).toEqual(['\x1b]5522;type=read:status=OK\x07']);
    const passedText = Buffer.concat(passedChunks).toString('utf8');
    expect(passedText).toBe('ab\x1b_tsp;e:{"ev":"ack"}\x1b\\\x1b[200~\x1b]5522;literal\x07\x1b[201~\x1b]5');

    splitter.dispose();
  });

  test('EnhancedPasteController negotiates Kitty & per-packet MIME listings and streams image progress', async () => {
    const writes: string[] = [];
    const textPastes: string[] = [];
    const progressUpdates: number[] = [];
    let resolvedBytes: Uint8Array | null = null;
    let rejectedReason: string | undefined;

    const controller = new EnhancedPasteController({
      write: (data) => writes.push(data),
      onText: (text) => {
        textPastes.push(text);
      },
      onImageStart: () => ({
        progress: (f) => progressUpdates.push(f),
        resolve: (bytes) => {
          resolvedBytes = bytes;
        },
        reject: (reason) => {
          rejectedReason = reason;
        },
      }),
    });

    controller.enable();
    expect(writes.shift()).toBe('\x1b[?5522h');

    // Kitty mime="." listing offering text/plain + image/png
    const png = makeFakePng(64, 32);
    const pngB64 = Buffer.from(png).toString('base64');
    const dotMime = Buffer.from('.').toString('base64');
    const pngMime = Buffer.from('image/png').toString('base64');
    const dotPayload = Buffer.from('text/plain image/png').toString('base64');

    expect(isOsc5522Packet('\x1b]5522;type=read:status=OK\x07')).toBe(true);
    expect(parseOsc5522Packet('\x1b]5522;type=read:status=OK\x07')?.metadata.get('status')).toBe('OK');

    controller.handlePacket('\x1b]5522;type=read:status=OK:pw=secret\x07');
    controller.handlePacket(`\x1b]5522;type=read:status=DATA:mime=${dotMime};${dotPayload}\x07`);
    controller.handlePacket('\x1b]5522;type=read:status=DONE\x07');

    const readReq = writes.shift();
    expect(readReq).toContain('pw=secret');
    expect(readReq).toContain(`;${pngMime}\x07`);

    const mid = Math.floor(pngB64.length / 2);
    controller.handlePacket(
      `\x1b]5522;type=read:status=DATA:mime=${pngMime};${pngB64.slice(0, mid)}\x07`,
    );
    controller.handlePacket(
      `\x1b]5522;type=read:status=DATA:mime=${pngMime};${pngB64.slice(mid)}\x07`,
    );
    controller.handlePacket('\x1b]5522;type=read:status=DONE\x07');

    expect(progressUpdates.length).toBe(2);
    expect(resolvedBytes!).toEqual(png);
    expect(rejectedReason).toBeUndefined();

    // Per-packet text/plain flow
    const txtMime = Buffer.from('text/plain').toString('base64');
    const txtPayload = Buffer.from('hello from ssh clipboard').toString('base64');
    controller.handlePacket('\x1b]5522;type=read:status=OK\x1b\\');
    controller.handlePacket(`\x1b]5522;type=read:status=DATA:mime=${txtMime}\x1b\\`);
    controller.handlePacket('\x1b]5522;type=read:status=DONE\x1b\\');
    expect(writes.shift()).toBe(`\x1b]5522;type=read:mime=${txtMime}\x07`);

    controller.handlePacket(
      `\x1b]5522;type=read:status=DATA:mime=${txtMime};${txtPayload}\x1b\\`,
    );
    controller.handlePacket('\x1b]5522;type=read:status=DONE\x1b\\');
    expect(textPastes).toEqual(['hello from ssh clipboard']);

    controller.disable();
    expect(writes.shift()).toBe('\x1b[?5522l');
  });

  test('AppStore allows concurrent loading placeholders and deduplicates settled attachments', () => {
    const store = new AppStore();
    store.addAttachment({
      id: 'load-1',
      kind: 'image',
      name: 'clipboard-1.png',
      state: 'loading',
      progress: 0.2,
    });
    store.addAttachment({
      id: 'load-2',
      kind: 'image',
      name: 'clipboard-2.png',
      state: 'loading',
      progress: 0.5,
    });
    expect(store.hasLoadingAttachments()).toBe(true);
    expect(store.getState().pendingAttachments).toHaveLength(2);

    store.updateAttachment('load-1', {
      blobId: 'blob-abc',
      state: 'ready',
      progress: undefined,
    });
    expect(store.hasLoadingAttachments()).toBe(true);

    // Resolving load-2 to same blobId removes duplicate instead of leaving two chips
    store.updateAttachment('load-2', {
      blobId: 'blob-abc',
      state: 'ready',
      progress: undefined,
    });
    expect(store.hasLoadingAttachments()).toBe(false);
    expect(store.getState().pendingAttachments).toHaveLength(1);
  });
});

describe('multimodal audio, video & PDF prompt blocks (agy 1.5.27)', () => {
  afterEach(() => cleanupHarnessTempDirs());

  test('encodes audio, PDF, and video attachments on agy 1.5.27 and degrades cleanly on empty files or legacy backends', async () => {
    const tmp1527 = makeHarnessTempDir('oma-media-1527-');
    const wavBytes = Buffer.from('RIFFdemoWAVEfmt data', 'ascii');
    const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');
    const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    writeFileSync(join(tmp1527, 'voice.wav'), wavBytes);
    writeFileSync(join(tmp1527, 'doc.pdf'), pdfBytes);
    writeFileSync(join(tmp1527, 'clip.mp4'), mp4Bytes);
    writeFileSync(join(tmp1527, 'empty.wav'), Buffer.alloc(0));
    writeFileSync(join(tmp1527, 'empty.pdf'), Buffer.alloc(0));

    const ctx1527 = await createTestController({
      tmp: tmp1527,
      cwd: tmp1527,
      agentVersion: '1.5.27',
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
    });
    await ctx1527.boot();

    await ctx1527.controller.submitInput('@voice.wav @doc.pdf @clip.mp4 @empty.wav @empty.pdf inspect');
    await waitFor(() => ctx1527.acp.sentPrompts.length === 1);
    const blocks1527 = ctx1527.acp.sentPrompts[0]!.blocks as unknown as Array<Record<string, unknown>>;

    expect(blocks1527[0]).toEqual({
      type: 'audio',
      mimeType: 'audio/wav',
      data: wavBytes.toString('base64'),
    });
    expect(blocks1527[1]).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'application/pdf',
        blob: pdfBytes.toString('base64'),
      },
    });
    expect(blocks1527[2]).toMatchObject({
      type: 'resource',
      resource: {
        mimeType: 'video/mp4',
        blob: mp4Bytes.toString('base64'),
      },
    });
    expect(blocks1527[3]).toMatchObject({
      type: 'resource_link',
      name: 'empty.wav',
      mimeType: 'audio/wav',
      size: 0,
    });
    expect(blocks1527[4]).toMatchObject({
      type: 'resource_link',
      name: 'empty.pdf',
      mimeType: 'application/pdf',
      size: 0,
    });
    expect(blocks1527[5]).toEqual({
      type: 'text',
      text: '@voice.wav @doc.pdf @clip.mp4 @empty.wav @empty.pdf inspect',
    });
    await ctx1527.shutdown();

    // Legacy agy 1.5.26 (audio: false) falls back to resource_link with real MIME types
    const tmp1526 = makeHarnessTempDir('oma-media-1526-');
    writeFileSync(join(tmp1526, 'voice.wav'), wavBytes);
    writeFileSync(join(tmp1526, 'doc.pdf'), pdfBytes);
    writeFileSync(join(tmp1526, 'clip.mp4'), mp4Bytes);

    const ctx1526 = await createTestController({
      tmp: tmp1526,
      cwd: tmp1526,
      agentVersion: '1.5.26',
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    });
    await ctx1526.boot();

    await ctx1526.controller.submitInput('@voice.wav @doc.pdf @clip.mp4 check');
    await waitFor(() => ctx1526.acp.sentPrompts.length === 1);
    const blocks1526 = ctx1526.acp.sentPrompts[0]!.blocks as unknown as Array<Record<string, unknown>>;

    expect(blocks1526[0]).toMatchObject({
      type: 'resource_link',
      name: 'voice.wav',
      mimeType: 'audio/wav',
    });
    expect(blocks1526[1]).toMatchObject({
      type: 'resource_link',
      name: 'doc.pdf',
      mimeType: 'application/pdf',
    });
    expect(blocks1526[2]).toMatchObject({
      type: 'resource_link',
      name: 'clip.mp4',
      mimeType: 'video/mp4',
    });
    expect(blocks1526.some(b => b.type === 'audio' || b.type === 'resource')).toBe(false);
    await ctx1526.shutdown();
  });
});
