import type { TermInput } from '@stencil-hq/tern';
import { SUPPORTED_IMAGE_MIME_TYPES, type SupportedImageMimeType } from './clipboard';

export const ENABLE_ENHANCED_PASTE = '\x1b[?5522h';
export const DISABLE_ENHANCED_PASTE = '\x1b[?5522l';
export const MAX_OSC5522_PACKET_BYTES = 24 * 1024 * 1024;

const OSC5522_PREFIX = '\x1b]5522;';
const OSC_TERMINATOR_ST = '\x1b\\';
const OSC_TERMINATOR_BEL = '\x07';
const PASTE_EVENT_NAME_BASE64 = Buffer.from('Paste event', 'utf8').toString('base64');
const TEXT_MIME_TYPE = 'text/plain';
const MIME_LISTING_TARGET = '.';

const ESC = 0x1b;
const BEL = 0x07;
const OSC5522_START_BYTES = [0x1b, 0x5d, 0x35, 0x35, 0x32, 0x32, 0x3b];
const PASTE_START_BYTES = [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e];
const PASTE_END_BYTES = [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e];
const IDLE_FLUSH_MS = 15;

export interface Osc5522Packet {
  readonly metadata: ReadonlyMap<string, string>;
  readonly payload: string;
}

export interface EnhancedPasteImageLoad {
  progress(fraction: number): void;
  resolve(bytes: Uint8Array): void;
  reject(reason?: string): void;
}

export interface EnhancedPasteHandlers {
  write(data: string): void;
  onText(text: string): void | Promise<void>;
  onImageStart(mimeType: SupportedImageMimeType): EnhancedPasteImageLoad;
  onUnsupported?(loc?: string): void;
  onError?(status: string): void;
}

export interface Osc5522InputSplitter {
  readonly input: TermInput;
  setPacketHandler(handler: ((packet: string) => void) | null): void;
  dispose(): void;
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function indexOfSeq(bytes: Uint8Array, needle: readonly number[], from: number): number {
  const first = needle[0];
  if (first === undefined) return -1;
  for (let i = bytes.indexOf(first, from); i >= 0; i = bytes.indexOf(first, i + 1)) {
    if (i + needle.length > bytes.length) return -1;
    let match = true;
    for (let k = 1; k < needle.length; k++) {
      if (bytes[i + k] !== needle[k]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

function partialSuffixLen(bytes: Uint8Array, needle: readonly number[], from: number): number {
  const max = Math.min(needle.length - 1, bytes.length - from);
  for (let len = max; len > 0; len--) {
    let match = true;
    for (let k = 0; k < len; k++) {
      if (bytes[bytes.length - len + k] !== needle[k]) {
        match = false;
        break;
      }
    }
    if (match) return len;
  }
  return 0;
}

/**
 * Wraps a PTY `TermInput` stream and extracts out-of-band OSC 5522 enhanced paste
 * packets (`\x1b]5522;...BEL|ST`) before bytes reach Tern's parser.
 */
export function createOsc5522InputSplitter(source: TermInput): Osc5522InputSplitter {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const listeners = new Set<(chunk: Uint8Array | string) => void>();

  let packetHandler: ((packet: string) => void) | null = null;
  let held = new Uint8Array(0);
  let collecting: { chunks: Uint8Array[]; size: number; escPending: boolean; overflow: boolean } | null =
    null;
  let inBracketedPaste = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const emitPassthrough = (chunk: Uint8Array): void => {
    if (chunk.byteLength === 0) return;
    for (const listener of listeners) {
      listener(chunk);
    }
  };

  const resetFlushTimer = (): void => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (held.byteLength > 0 && !collecting && !inBracketedPaste) {
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        if (held.byteLength > 0 && !collecting) {
          const out = held;
          held = new Uint8Array(0);
          emitPassthrough(out);
        }
      }, IDLE_FLUSH_MS);
    }
  };

  const finishPacket = (): void => {
    const state = collecting;
    collecting = null;
    if (!state || state.overflow) return;
    const total = new Uint8Array(state.size);
    let offset = 0;
    for (const part of state.chunks) {
      total.set(part, offset);
      offset += part.byteLength;
    }
    const raw = decoder.decode(total);
    packetHandler?.(raw);
  };

  const appendPacketSlice = (slice: Uint8Array): void => {
    const state = collecting;
    if (!state || state.overflow || slice.byteLength === 0) return;
    if (state.size + slice.byteLength > MAX_OSC5522_PACKET_BYTES) {
      state.overflow = true;
      state.chunks = [];
      return;
    }
    state.chunks.push(slice.slice());
    state.size += slice.byteLength;
  };

  const processBytes = (rawChunk: Uint8Array | string): void => {
    if (disposed) return;
    const incoming = typeof rawChunk === 'string' ? encoder.encode(rawChunk) : rawChunk;
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }

    const bytes = held.byteLength > 0 ? concatUint8(held, incoming) : incoming;
    held = new Uint8Array(0);

    let passStart = 0;
    let i = 0;

    while (i < bytes.byteLength) {
      if (collecting) {
        if (collecting.escPending) {
          collecting.escPending = false;
          if (bytes[i] === 0x5c) {
            appendPacketSlice(bytes.subarray(i, i + 1));
            finishPacket();
            i += 1;
            passStart = i;
            continue;
          }
          // Not ST (`ESC \`): discard malformed collection and rescan from ESC position
          collecting = null;
          continue;
        }

        const startBody = i;
        let ended = false;
        for (let j = i; j < bytes.byteLength; j++) {
          const b = bytes[j]!;
          if (b === BEL) {
            appendPacketSlice(bytes.subarray(startBody, j + 1));
            finishPacket();
            i = j + 1;
            passStart = i;
            ended = true;
            break;
          }
          if (b === ESC) {
            const next = bytes[j + 1];
            if (next === undefined) {
              appendPacketSlice(bytes.subarray(startBody, j + 1));
              collecting.escPending = true;
              i = j + 1;
              passStart = i;
              ended = true;
              break;
            }
            if (next === 0x5c) {
              appendPacketSlice(bytes.subarray(startBody, j + 2));
              finishPacket();
              i = j + 2;
              passStart = i;
              ended = true;
              break;
            }
          }
        }
        if (!ended) {
          appendPacketSlice(bytes.subarray(startBody));
          i = bytes.byteLength;
          passStart = i;
        }
        continue;
      }

      if (inBracketedPaste) {
        const endAt = indexOfSeq(bytes, PASTE_END_BYTES, i);
        if (endAt >= 0) {
          i = endAt + PASTE_END_BYTES.length;
          inBracketedPaste = false;
          continue;
        }
        const tailHold = partialSuffixLen(bytes, PASTE_END_BYTES, i);
        if (tailHold > 0) {
          emitPassthrough(bytes.subarray(passStart, bytes.byteLength - tailHold));
          held = bytes.slice(bytes.byteLength - tailHold);
          resetFlushTimer();
          return;
        }
        i = bytes.byteLength;
        continue;
      }

      const escIdx = bytes.indexOf(ESC, i);
      if (escIdx < 0) {
        i = bytes.byteLength;
        continue;
      }

      const pasteIdx = indexOfSeq(bytes, PASTE_START_BYTES, escIdx);
      if (pasteIdx === escIdx) {
        i = escIdx + PASTE_START_BYTES.length;
        inBracketedPaste = true;
        continue;
      }

      const oscIdx = indexOfSeq(bytes, OSC5522_START_BYTES, escIdx);
      if (oscIdx === escIdx) {
        emitPassthrough(bytes.subarray(passStart, escIdx));
        collecting = {
          chunks: [Uint8Array.from(OSC5522_START_BYTES)],
          size: OSC5522_START_BYTES.length,
          escPending: false,
          overflow: false,
        };
        i = escIdx + OSC5522_START_BYTES.length;
        passStart = i;
        continue;
      }

      const remaining = bytes.byteLength - escIdx;
      const mayStartOsc =
        remaining < OSC5522_START_BYTES.length &&
        partialSuffixLen(bytes, OSC5522_START_BYTES, escIdx) === remaining;
      const mayStartPaste =
        remaining < PASTE_START_BYTES.length &&
        partialSuffixLen(bytes, PASTE_START_BYTES, escIdx) === remaining;
      if (mayStartOsc || mayStartPaste) {
        emitPassthrough(bytes.subarray(passStart, escIdx));
        held = bytes.slice(escIdx);
        resetFlushTimer();
        return;
      }

      i = escIdx + 1;
    }

    if (!collecting && passStart < bytes.byteLength) {
      emitPassthrough(bytes.subarray(passStart));
    }
    resetFlushTimer();
  };

  let attached = false;
  const syncSourceSubscription = (): void => {
    if (disposed) return;
    if (listeners.size > 0 && !attached) {
      attached = true;
      source.on('data', processBytes);
    } else if (listeners.size === 0 && attached) {
      attached = false;
      source.off('data', processBytes);
    }
  };

  const proxyInput: TermInput = {
    on(event: 'data', listener: (chunk: Uint8Array | string) => void) {
      if (event === 'data') {
        listeners.add(listener);
        syncSourceSubscription();
      }
      return proxyInput;
    },
    off(event: 'data', listener: (chunk: Uint8Array | string) => void) {
      if (event === 'data') {
        listeners.delete(listener);
        syncSourceSubscription();
      }
      return proxyInput;
    },
    get isTTY() {
      return source.isTTY;
    },
    get isRaw() {
      return source.isRaw;
    },
    setRawMode(mode: boolean) {
      return source.setRawMode?.(mode);
    },
    resume() {
      return source.resume?.();
    },
    pause() {
      return source.pause?.();
    },
  };

  return {
    input: proxyInput,
    setPacketHandler(handler) {
      packetHandler = handler;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (attached) {
        attached = false;
        source.off('data', processBytes);
      }
      listeners.clear();
      held = new Uint8Array(0);
      collecting = null;
    },
  };
}

export function isOsc5522Packet(raw: string): boolean {
  return (
    raw.startsWith(OSC5522_PREFIX) &&
    (raw.endsWith(OSC_TERMINATOR_ST) || raw.endsWith(OSC_TERMINATOR_BEL))
  );
}

function decodeBase64Utf8(value: string): string | undefined {
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return undefined;
  }
}

export function parseOsc5522Packet(raw: string): Osc5522Packet | undefined {
  if (!isOsc5522Packet(raw)) return undefined;
  const bodyEnd = raw.endsWith(OSC_TERMINATOR_BEL)
    ? raw.length - 1
    : raw.length - OSC_TERMINATOR_ST.length;
  const body = raw.slice(OSC5522_PREFIX.length, bodyEnd);
  const sep = body.indexOf(';');
  const metaRaw = sep === -1 ? body : body.slice(0, sep);
  const payload = sep === -1 ? '' : body.slice(sep + 1);

  const metadata = new Map<string, string>();
  for (const part of metaRaw.split(':')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      metadata.set(part.slice(0, eq), part.slice(eq + 1));
    }
  }
  return { metadata, payload };
}

type PasteListingState = {
  readonly phase: 'listing';
  readonly mimes: string[];
  kittyDotPayload?: true;
  readonly pw?: string;
  readonly loc?: string;
};

type PasteReadState = {
  readonly phase: 'reading';
  readonly kind: 'image' | 'text';
  readonly mimeType: string;
  readonly chunks: string[];
  base64Chars: number;
  readonly imageLoad?: EnhancedPasteImageLoad;
};

type PasteState = PasteListingState | PasteReadState;

function selectPreferredMime(
  mimes: readonly string[],
): { readonly kind: 'image'; readonly mimeType: SupportedImageMimeType } | { readonly kind: 'text'; readonly mimeType: typeof TEXT_MIME_TYPE } | null {
  for (const mimeType of SUPPORTED_IMAGE_MIME_TYPES) {
    if (mimes.includes(mimeType)) {
      return { kind: 'image', mimeType };
    }
  }
  if (mimes.includes(TEXT_MIME_TYPE)) {
    return { kind: 'text', mimeType: TEXT_MIME_TYPE };
  }
  return null;
}

/**
 * Implements DEC mode 5522 / OSC 5522 terminal clipboard streaming protocol,
 * enabling direct image & text paste from the local terminal across SSH.
 */
export class EnhancedPasteController {
  #state: PasteState | undefined;
  readonly #handlers: EnhancedPasteHandlers;

  constructor(handlers: EnhancedPasteHandlers) {
    this.#handlers = handlers;
  }

  enable(): void {
    this.#handlers.write(ENABLE_ENHANCED_PASTE);
  }

  disable(): void {
    this.#abandon('session closed');
    this.#handlers.write(DISABLE_ENHANCED_PASTE);
  }

  #abandon(reason?: string): void {
    if (this.#state?.phase === 'reading') {
      this.#state.imageLoad?.reject(reason);
    }
    this.#state = undefined;
  }

  handlePacket(raw: string): boolean {
    const packet = parseOsc5522Packet(raw);
    if (!packet) return false;
    if (packet.metadata.get('type') !== 'read') return true;

    const status = packet.metadata.get('status');
    if (status === 'OK') {
      this.#handleOk(packet);
      return true;
    }
    if (status === 'DATA') {
      this.#handleData(packet);
      return true;
    }
    if (status === 'DONE') {
      this.#handleDone();
      return true;
    }
    if (status) {
      this.#abandon(status);
      this.#handlers.onError?.(status);
    }
    return true;
  }

  #handleOk(packet: Osc5522Packet): void {
    if (this.#state?.phase === 'reading') return;
    const loc = packet.metadata.get('loc');
    this.#state = {
      phase: 'listing',
      mimes: [],
      pw: packet.metadata.get('pw'),
      loc: loc === 'primary' ? 'primary' : undefined,
    };
  }

  #handleData(packet: Osc5522Packet): void {
    const state = this.#state;
    if (!state) return;
    const encodedMime = packet.metadata.get('mime');
    if (!encodedMime) return;
    const mimeType = decodeBase64Utf8(encodedMime);
    if (!mimeType) return;

    if (state.phase === 'listing') {
      if (mimeType === MIME_LISTING_TARGET) {
        if (!packet.payload) return;
        const listing = decodeBase64Utf8(packet.payload);
        if (!listing) return;
        state.kittyDotPayload = true;
        for (const candidate of listing.split(/\s+/)) {
          if (candidate && candidate !== MIME_LISTING_TARGET) {
            state.mimes.push(candidate);
          }
        }
        return;
      }
      state.mimes.push(mimeType);
      return;
    }

    if (state.mimeType === mimeType && packet.payload) {
      state.chunks.push(packet.payload);
      state.base64Chars += packet.payload.length;
      if (state.imageLoad) {
        const approxBytes = Math.floor((state.base64Chars * 3) / 4);
        const fraction = Math.min(0.9, approxBytes / (approxBytes + 128_000));
        state.imageLoad.progress(fraction);
      }
    }
  }

  #handleDone(): void {
    const state = this.#state;
    if (!state) return;
    if (state.phase === 'listing') {
      this.#finishListing(state);
      return;
    }

    this.#state = undefined;
    const rawBuffer = Buffer.concat(state.chunks.map((c) => Buffer.from(c, 'base64')));
    if (rawBuffer.byteLength === 0) {
      state.imageLoad?.reject('empty');
      return;
    }

    if (state.kind === 'text') {
      void this.#handlers.onText(rawBuffer.toString('utf8'));
      return;
    }

    state.imageLoad?.resolve(new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength));
  }

  #finishListing(state: PasteListingState): void {
    const selected = selectPreferredMime(state.mimes);
    if (!selected) {
      this.#state = undefined;
      this.#handlers.onUnsupported?.(state.loc);
      return;
    }

    const imageLoad =
      selected.kind === 'image' ? this.#handlers.onImageStart(selected.mimeType) : undefined;
    this.#state = {
      phase: 'reading',
      kind: selected.kind,
      mimeType: selected.mimeType,
      chunks: [],
      base64Chars: 0,
      imageLoad,
    };

    const encodedMime = Buffer.from(selected.mimeType, 'utf8').toString('base64');
    const meta = ['type=read'];
    if (state.loc) meta.push(`loc=${state.loc}`);
    if (state.pw) {
      meta.push(`pw=${state.pw}`, `name=${PASTE_EVENT_NAME_BASE64}`);
    }
    if (state.kittyDotPayload) {
      this.#handlers.write(`${OSC5522_PREFIX}${meta.join(':')};${encodedMime}${OSC_TERMINATOR_BEL}`);
      return;
    }
    meta.push(`mime=${encodedMime}`);
    this.#handlers.write(`${OSC5522_PREFIX}${meta.join(':')}${OSC_TERMINATOR_BEL}`);
  }
}
