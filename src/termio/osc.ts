import { createHash } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import * as path from 'node:path';
import type { TermOutput } from '@stencil-hq/tern';

const ESC = '\x1b';
const ST = '\x1b\\';
const BEL = '\x07';

/** DECTCEM sequence to hide the native terminal cursor (`ESC [ ? 25 l`). */
export const HIDE_CURSOR = '\x1b[?25l';
/** DECTCEM sequence to restore the native terminal cursor (`ESC [ ? 25 h`). */
export const SHOW_CURSOR = '\x1b[?25h';

export type Osc94State = 0 | 1 | 2 | 3 | 4;

/**
 * Encodes an OSC 9;4 terminal progress bar sequence terminated by ST (`ESC \`).
 * - `0`: clear/hide progress bar
 * - `1`: normal progress
 * - `2`: error state
 * - `3`: indeterminate
 * - `4`: paused/attention needed (warning)
 */
export function encodeOsc94(state: Osc94State, progress = 0): string {
  if (state === 0) {
    return `${ESC}]9;4;0;0${ST}`;
  }
  const clamped = Number.isFinite(progress)
    ? Math.max(0, Math.min(100, Math.round(progress)))
    : 0;
  return `${ESC}]9;4;${state};${clamped}${ST}`;
}

/**
 * Resolves whether OSC 9;4 attention indicators should be enabled for the current terminal.
 * `AGY_CLI_OSC94=on|off` overrides auto-detection (matching `agy 1.5.28` / `1.6.1`).
 * Enabled inside `tmux` by default (including SSH sessions from a local `tmux` pane),
 * while remaining disabled inside GNU Screen (`STY`).
 */
export function resolveOsc94Enabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const override = env['AGY_CLI_OSC94']?.trim().toLowerCase();
  if (override === 'on' || override === 'true' || override === '1') {
    return true;
  }
  if (override === 'off' || override === 'false' || override === '0') {
    return false;
  }
  if (env['STY']) {
    return false;
  }
  if (env['TMUX']) {
    return true;
  }
  if (
    env['WT_SESSION'] ||
    env['GHOSTTY_RESOURCES_DIR'] ||
    env['WEZTERM_EXECUTABLE'] ||
    env['WEZTERM_PANE']
  ) {
    return true;
  }
  const termProgram = env['TERM_PROGRAM']?.trim().toLowerCase() ?? '';
  return (
    termProgram === 'ghostty' ||
    termProgram === 'wezterm' ||
    termProgram === 'iterm.app' ||
    termProgram === 'vscode' ||
    termProgram === 'mintty' ||
    termProgram === 'rio' ||
    termProgram === 'contour' ||
    termProgram === 'tabby'
  );
}

/**
 * Returns true when `AGY_CLI_OSC7501_MESSAGES=brief` requests omitting titles
 * from OSC 7501 status reports (matching `agy 1.6.1`).
 */
export function resolveOsc7501Brief(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env['AGY_CLI_OSC7501_MESSAGES']?.trim().toLowerCase() === 'brief';
}

export type OscBlockedKind = 'permission' | 'question' | 'auth' | (string & {});

export interface Osc7501Meta {
  readonly model?: string;
  readonly tokens?: number;
}

export type Osc7501Status =
  | { readonly state: 'idle'; readonly title?: string; readonly msg?: string; readonly model?: string; readonly tokens?: number }
  | { readonly state: 'working'; readonly title?: string; readonly msg?: string; readonly model?: string; readonly tokens?: number }
  | { readonly state: 'blocked'; readonly kind: OscBlockedKind; readonly title?: string; readonly msg?: string; readonly model?: string; readonly tokens?: number }
  | { readonly state: 'done'; readonly title?: string; readonly msg?: string; readonly model?: string; readonly tokens?: number }
  | { readonly state: 'error'; readonly title?: string; readonly msg?: string; readonly model?: string; readonly tokens?: number }
  | { readonly state: 'clear' };

const OSC7501_MAX_MODEL_CHARS = 96;
const OSC7577_MAX_BYTES = 4096;

/**
 * Sanitizes a model name for OSC 7501 `:model=<value>` (aligned with Tern `osc.rs`):
 * keeps `[A-Za-z0-9_.+-/]`, maps spaces and `:` to `-`, caps at 96 chars.
 */
export function sanitizeOsc7501Model(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  let out = '';
  for (const ch of model.trim()) {
    if (/[A-Za-z0-9_.+\-/]/.test(ch)) {
      out += ch;
    } else if (ch === ' ' || ch === ':') {
      out += '-';
    }
    if (out.length >= OSC7501_MAX_MODEL_CHARS) break;
  }
  return out.length > 0 ? out : undefined;
}

const OSC7501_MAX_TITLE_CHARS = 120;
const OSC7501_MAX_MSG_CHARS = 120;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strips control characters and OSC 7501 delimiter characters (`:` / `;`) from
 * field values so malformed tokens cannot corrupt the sequence.
 */
function sanitizeOscToken(value: string): string {
  return value.replace(/[\x00-\x1f\x7f:;]/g, '').trim();
}

/**
 * Sanitizes a conversation title for OSC 7501 `title=<value>`: removes ANSI
 * escape sequences, C0/DEL/C1 controls, and Unicode format/BiDi chars, replaces
 * `:` / `;` delimiters with spaces, collapses whitespace, and caps length.
 */
export function sanitizeOsc7501Title(title: string | null | undefined): string {
  if (!title) return '';
  const cleaned = title
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_TWO_BYTE_RE, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\p{Cf}/gu, '')
    .replace(/[:;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= OSC7501_MAX_TITLE_CHARS) {
    return cleaned;
  }
  return cleaned.slice(0, OSC7501_MAX_TITLE_CHARS).trimEnd();
}

/**
 * Extracts the first plain-text preview line of an agent reply for OSC 7501
 * `msg=<value>` (aligned with `agy 1.6.2`): skips fenced code blocks and strips
 * Markdown formatting, ANSI escape sequences, controls, and OSC delimiters.
 */
export function extractOsc7501PlainTextPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  const stripped = raw
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_TWO_BYTE_RE, '')
    .replace(/\p{Cf}/gu, '');

  const lines = stripped.split(/\r?\n/);
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const rawLine of lines) {
    if (fenceChar === null) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? '';
        if (marker[0] !== '`' || !info.includes('`')) {
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          continue;
        }
      }
    } else {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (
        closeMatch &&
        closeMatch[1]![0] === fenceChar &&
        closeMatch[1]!.length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    let line = rawLine.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
    if (!line) continue;
    // Skip horizontal rules and table separator rows
    if (/^([-*_])(?:\s*\1){2,}$/.test(line)) continue;
    if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes('-')) continue;

    // Strip leading block markers
    line = line.replace(/^(?:>\s*)+/, '');
    line = line.replace(/^#{1,6}\s+/, '');
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '');
    line = line.replace(/^\[[ xX]\]\s+/, '');

    // Strip inline Markdown syntax while keeping readable text
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    line = line.replace(/`([^`]+)`/g, '$1');
    line = line.replace(/(\*\*|__|~~)(.*?)\1/g, '$2');
    line = line.replace(/(\*|_)(.*?)\1/g, '$2');
    line = line.replace(/[`*_~]/g, '');

    line = line.replace(/[:;]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (line.length <= OSC7501_MAX_MSG_CHARS) {
      return line;
    }
    return line.slice(0, OSC7501_MAX_MSG_CHARS).trimEnd();
  }

  return '';
}

/**
 * Encodes an OSC 7501 agent status sequence terminated by ST (`ESC \`).
 *
 * Key-value pairs are strictly separated by colons (`:`), e.g.
 * `\x1b]7501;state=blocked:kind=permission:title=Fix Auth\x1b\\`.
 */
export function encodeOsc7501(status: Osc7501Status): string {
  if (status.state === 'clear') {
    return `${ESC}]7501;state=clear${ST}`;
  }
  const safeTitle = sanitizeOsc7501Title(status.title);
  const titleSuffix = safeTitle.length > 0 ? `:title=${safeTitle}` : '';
  const safeMsg = extractOsc7501PlainTextPreview(status.msg);
  const msgSuffix = safeMsg.length > 0 ? `:msg=${safeMsg}` : '';
  const safeModel = sanitizeOsc7501Model(status.model);
  const modelSuffix = safeModel ? `:model=${safeModel}` : '';
  const tokensNum =
    status.state !== 'idle' &&
    typeof status.tokens === 'number' &&
    Number.isFinite(status.tokens) &&
    status.tokens > 0
      ? Math.trunc(status.tokens)
      : undefined;
  const tokensSuffix = tokensNum !== undefined ? `:tokens=${tokensNum}` : '';
  switch (status.state) {
    case 'idle':
      return `${ESC}]7501;state=idle${titleSuffix}${msgSuffix}${modelSuffix}${ST}`;
    case 'working':
      return `${ESC}]7501;state=working${titleSuffix}${msgSuffix}${modelSuffix}${tokensSuffix}${ST}`;
    case 'blocked': {
      const kind = sanitizeOscToken(status.kind) || 'permission';
      return `${ESC}]7501;state=blocked:kind=${kind}${titleSuffix}${msgSuffix}${modelSuffix}${tokensSuffix}${ST}`;
    }
    case 'done':
      return `${ESC}]7501;state=done${titleSuffix}${msgSuffix}${modelSuffix}${tokensSuffix}${ST}`;
    case 'error':
      return `${ESC}]7501;state=error${titleSuffix}${msgSuffix}${modelSuffix}${tokensSuffix}${ST}`;
  }
}

export function encodeOsc7501Idle(title?: string, meta?: Osc7501Meta): string {
  return encodeOsc7501({
    state: 'idle',
    ...(title !== undefined ? { title } : {}),
    ...(meta?.model !== undefined ? { model: meta.model } : {}),
  });
}

export function encodeOsc7501Working(title?: string, meta?: Osc7501Meta): string {
  return encodeOsc7501({
    state: 'working',
    ...(title !== undefined ? { title } : {}),
    ...(meta?.model !== undefined ? { model: meta.model } : {}),
    ...(meta?.tokens !== undefined ? { tokens: meta.tokens } : {}),
  });
}

export function encodeOsc7501Blocked(
  kind: OscBlockedKind = 'permission',
  title?: string,
  meta?: Osc7501Meta,
): string {
  return encodeOsc7501({
    state: 'blocked',
    kind,
    ...(title !== undefined ? { title } : {}),
    ...(meta?.model !== undefined ? { model: meta.model } : {}),
    ...(meta?.tokens !== undefined ? { tokens: meta.tokens } : {}),
  });
}

export function encodeOsc7501Done(title?: string, msg?: string, meta?: Osc7501Meta): string {
  return encodeOsc7501({
    state: 'done',
    ...(title !== undefined ? { title } : {}),
    ...(msg !== undefined ? { msg } : {}),
    ...(meta?.model !== undefined ? { model: meta.model } : {}),
    ...(meta?.tokens !== undefined ? { tokens: meta.tokens } : {}),
  });
}

export function encodeOsc7501Error(title?: string, meta?: Osc7501Meta): string {
  return encodeOsc7501({
    state: 'error',
    ...(title !== undefined ? { title } : {}),
    ...(meta?.model !== undefined ? { model: meta.model } : {}),
    ...(meta?.tokens !== undefined ? { tokens: meta.tokens } : {}),
  });
}

export function encodeOsc7501Clear(): string {
  return encodeOsc7501({ state: 'clear' });
}

function hasControlChars(text: string): boolean {
  return /[\x00-\x1f\x7f]/.test(text);
}

function signOsc7577(body: string, token: string): string {
  const mac = createHash('sha256').update(`${body}:${token}`, 'utf8').digest('hex');
  return `${ESC}]7577;${body}:mac=${mac}${ST}`;
}

/**
 * Encodes a Tern-signed OSC 7577 resume record (`SHA-256(body + ":" + token)`).
 */
export function encodeOsc7577Resume(opts: {
  readonly pid?: number;
  readonly timeSec?: number;
  readonly exe?: string;
  readonly sessionId: string;
  readonly cwd?: string;
  readonly token: string;
}): string | null {
  const pid = opts.pid ?? process.pid;
  const timeSec = opts.timeSec ?? Math.floor(Date.now() / 1000);
  if (!pid || !timeSec || !opts.token || !opts.sessionId || hasControlChars(opts.sessionId)) {
    return null;
  }
  const exe =
    opts.exe && path.isAbsolute(opts.exe) && !hasControlChars(opts.exe)
      ? opts.exe
      : 'oma';
  const target = `agy:${opts.sessionId}`;
  const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
  let body = `pid=${pid}:time=${timeSec}:argv=${b64(exe)},${b64('--resume')},${b64(target)}`;
  if (opts.cwd && path.isAbsolute(opts.cwd) && !hasControlChars(opts.cwd)) {
    body += `:cwd=${b64(opts.cwd)}`;
  }
  const seq = signOsc7577(body, opts.token);
  return Buffer.byteLength(seq, 'utf8') <= OSC7577_MAX_BYTES ? seq : null;
}

/**
 * Encodes a Tern-signed OSC 7577 clear record on clean user-initiated quit.
 */
export function encodeOsc7577Clear(opts: {
  readonly pid?: number;
  readonly timeSec?: number;
  readonly token: string;
}): string | null {
  const pid = opts.pid ?? process.pid;
  const timeSec = opts.timeSec ?? Math.floor(Date.now() / 1000);
  if (!pid || !timeSec || !opts.token) {
    return null;
  }
  return signOsc7577(`pid=${pid}:time=${timeSec}:clear=1`, opts.token);
}

/**
 * Encodes Tern's `OSC 1337;SetUserVar=tern_acp_session=base64("agy:<id>")`.
 */
export function encodeOsc1337TernAcpSession(sessionId: string): string {
  return encodeOsc1337UserVar('tern_acp_session', sessionId ? `agy:${sessionId}` : '');
}

/**
 * Encodes an iTerm2 / Tern `OSC 1337 SetUserVar` sequence terminated by BEL (`\x07`).
 * Passing an empty `value` clears the variable (`name=`).
 */
export function encodeOsc1337UserVar(name: string, value: string): string {
  const safeName = name.replace(/[^A-Za-z0-9_.-]/g, '');
  const encoded = value.length === 0 ? '' : Buffer.from(value, 'utf8').toString('base64');
  return `${ESC}]1337;SetUserVar=${safeName}=${encoded}${BEL}`;
}

/**
 * Encodes both reopen anchor user variables (`omp_restore=1` and
 * `omp_session_file=<indexFile>`) as a single atomic payload.
 */
export function encodeReopenAnchor(indexFile: string): string {
  return (
    encodeOsc1337UserVar('omp_restore', '1') +
    encodeOsc1337UserVar('omp_session_file', indexFile)
  );
}

/**
 * Encodes the clearing sequences for `omp_restore` and `omp_session_file`
 * emitted before a clean user-initiated exit.
 */
export function encodeClearReopenAnchor(): string {
  return (
    encodeOsc1337UserVar('omp_restore', '') +
    encodeOsc1337UserVar('omp_session_file', '')
  );
}

/**
 * Encodes a local directory path as a RFC 8089 `file://` URI path component.
 */
function encodePathForOsc7(rawPath: string): string {
  let normalized = rawPath.replace(/\\/g, '/');
  // Strip duplicate leading slash before Windows drive letter if already present
  if (/^\/[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  const isWindowsDrive = /^[A-Za-z]:(?:\/|$)/.test(normalized);
  const segments = normalized.split('/');
  const encodedSegments = segments.map((seg, idx) => {
    if (idx === 0 && isWindowsDrive) {
      return seg; // Preserve drive letter & colon like `D:`
    }
    return encodeURIComponent(seg);
  });
  const joined = encodedSegments.join('/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

/**
 * Encodes an OSC 7 working directory notification (`ESC ] 7 ; file://host/path ST`).
 */
export function encodeOsc7(cwd: string, host?: string): string {
  const resolvedHost = encodeURIComponent(host ?? osHostname());
  const encodedPath = encodePathForOsc7(cwd);
  return `${ESC}]7;file://${resolvedHost}${encodedPath}${ST}`;
}

/**
 * Strips C0/DEL/C1 control characters from terminal title strings to prevent
 * OSC/CSI sequence injection.
 */
function sanitizeOscTitle(title: string): string {
  return title.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

/**
 * Encodes an OSC 2 window/pane title sequence (`ESC ] 2 ; <title> ST`).
 */
export function encodeOscTitle(title: string): string {
  const safe = sanitizeOscTitle(title);
  return `${ESC}]2;${safe}${ST}`;
}

/**
 * Atomically encodes an OSC 2 window/pane title immediately followed by
 * DECTCEM cursor hide (`ESC [ ? 25 l`), matching Tern's native `omp` startup sequence.
 */
export function encodeTitleAndHideCursor(title: string): string {
  return `${encodeOscTitle(title)}${HIDE_CURSOR}`;
}

const DEFAULT_CURSOR_REASSERT_MIN_INTERVAL_MS = 200;

export interface OscWriterOptions {
  /** Enable OSC 7501 status reporting. Default `true`. */
  readonly osc7501?: boolean;
  /** Omit `title` from OSC 7501 status reports (`AGY_CLI_OSC7501_MESSAGES=brief`). Default `false`. */
  readonly osc7501Brief?: boolean;
  /** Initial conversation title included in OSC 7501 reports without emitting on construction. */
  readonly conversationTitle?: string | null;
  /** Enable OSC 9;4 attention progress indicators. Default `false` (enable via `resolveOsc94Enabled()`). */
  readonly osc94?: boolean;
  /** Enable OSC 1337 reopen anchor reporting. Default `true`. */
  readonly reopenAnchor?: boolean;
  /** Enable OSC 7 working directory reporting. Default `true`. */
  readonly osc7?: boolean;
  /** Override hostname embedded in OSC 7 `file://` URIs. */
  readonly hostname?: string;
  /** Clock provider used to throttle `reassertCursorHidden()`. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * High-level emitter for OSC 7501, OSC 9;4, OSC 1337 SetUserVar, OSC 7, OSC 2, and
 * DECTCEM cursor-suppression sequences over a {@link TermOutput} (typically {@link SafeTermOutput}).
 */
export class OscWriter {
  readonly #output: TermOutput;
  readonly #osc7501: boolean;
  readonly #osc7501Brief: boolean;
  readonly #osc94: boolean;
  readonly #reopenAnchor: boolean;
  readonly #osc7: boolean;
  readonly #hostname: string | undefined;
  readonly #now: () => number;
  #osc94Active = false;
  #cursorHiddenDesired = false;
  #lastCursorHideAt = -Infinity;
  #conversationTitle: string | undefined;
  #statusMeta: Osc7501Meta = {};
  #lastOsc7501Status: Osc7501Status | undefined;

  constructor(output: TermOutput, options: OscWriterOptions = {}) {
    this.#output = output;
    this.#osc7501 = options.osc7501 ?? true;
    this.#osc7501Brief = options.osc7501Brief ?? false;
    this.#osc94 = options.osc94 ?? false;
    this.#reopenAnchor = options.reopenAnchor ?? true;
    this.#osc7 = options.osc7 ?? true;
    this.#hostname = options.hostname;
    this.#now = options.now ?? (() => Date.now());
    this.#conversationTitle = sanitizeOsc7501Title(options.conversationTitle) || undefined;
  }

  /** Whether native terminal cursor suppression (`\x1b[?25l`) is currently armed. */
  get cursorHidden(): boolean {
    return this.#cursorHiddenDesired;
  }

  /** Current sanitized conversation title attached to OSC 7501 reports. */
  get conversationTitle(): string | undefined {
    return this.#conversationTitle;
  }

  #withEffectiveTitle(status: Osc7501Status): Osc7501Status {
    if (status.state === 'clear') {
      return { state: 'clear' };
    }
    const effectiveModel = status.model ?? this.#statusMeta.model;
    const effectiveTokens = status.tokens ?? this.#statusMeta.tokens;
    const metaPart: Osc7501Meta = {
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(effectiveTokens !== undefined ? { tokens: effectiveTokens } : {}),
    };
    if (this.#osc7501Brief) {
      if (status.state === 'blocked') {
        return { state: 'blocked', kind: status.kind, ...metaPart };
      }
      return { state: status.state, ...metaPart };
    }
    const effectiveTitle = status.title ?? this.#conversationTitle;
    const msgPart = status.msg !== undefined ? { msg: status.msg } : {};
    const titlePart = effectiveTitle !== undefined ? { title: effectiveTitle } : {};
    if (status.state === 'blocked') {
      return { state: 'blocked', kind: status.kind, ...titlePart, ...msgPart, ...metaPart };
    }
    return { state: status.state, ...titlePart, ...msgPart, ...metaPart };
  }

  setStatusMeta(meta: Osc7501Meta): void {
    this.#statusMeta = {
      ...(meta.model !== undefined ? { model: meta.model } : this.#statusMeta.model !== undefined ? { model: this.#statusMeta.model } : {}),
      ...(meta.tokens !== undefined ? { tokens: meta.tokens } : this.#statusMeta.tokens !== undefined ? { tokens: this.#statusMeta.tokens } : {}),
    };
  }

  setTernAcpSession(sessionId: string): boolean {
    if (!this.#reopenAnchor || !sessionId) return false;
    return this.#emit(encodeOsc1337TernAcpSession(sessionId));
  }

  setOsc7577Resume(sessionId: string, cwd: string | undefined, token: string | undefined): boolean {
    if (!token || !sessionId) return false;
    const seq = encodeOsc7577Resume({ sessionId, cwd, token, exe: process.execPath });
    return seq ? this.#emit(seq) : false;
  }

  clearOsc7577Resume(token: string | undefined): boolean {
    if (!token) return false;
    const seq = encodeOsc7577Clear({ token });
    return seq ? this.#emit(seq) : false;
  }

  setConversationTitle(title: string | null | undefined): boolean {
    const next = sanitizeOsc7501Title(title) || undefined;
    if (next === this.#conversationTitle) {
      return false;
    }
    this.#conversationTitle = next;
    if (
      this.#osc7501 &&
      !this.#osc7501Brief &&
      this.#lastOsc7501Status &&
      this.#lastOsc7501Status.state !== 'clear'
    ) {
      return this.#emit(encodeOsc7501(this.#withEffectiveTitle(this.#lastOsc7501Status)));
    }
    return false;
  }

  #emit(sequence: string): boolean {
    const result = this.#output.write(sequence);
    return result !== false;
  }

  #emitOsc94ForStatus(status: Osc7501Status): boolean {
    if (!this.#osc94) return false;
    if (status.state === 'blocked') {
      this.#osc94Active = true;
      return this.#emit(encodeOsc94(4, 100));
    }
    if (status.state === 'error') {
      this.#osc94Active = true;
      return this.#emit(encodeOsc94(2, 100));
    }
    if (this.#osc94Active) {
      this.#osc94Active = false;
      return this.#emit(encodeOsc94(0, 0));
    }
    return false;
  }

  clearProgress(): boolean {
    if (!this.#osc94) return false;
    this.#osc94Active = false;
    return this.#emit(encodeOsc94(0, 0));
  }

  setStatus(status: Osc7501Status): boolean {
    this.#lastOsc7501Status = status.state === 'clear' ? undefined : status;
    const emitted7501 = this.#osc7501
      ? this.#emit(encodeOsc7501(this.#withEffectiveTitle(status)))
      : false;
    const emitted94 = this.#emitOsc94ForStatus(status);
    return emitted7501 || emitted94;
  }

  setStatusIdle(): boolean {
    return this.setStatus({ state: 'idle' });
  }

  setStatusWorking(): boolean {
    return this.setStatus({ state: 'working' });
  }

  setStatusBlocked(kind: OscBlockedKind = 'permission'): boolean {
    return this.setStatus({ state: 'blocked', kind });
  }

  setStatusDone(msg?: string): boolean {
    return this.setStatus(msg !== undefined ? { state: 'done', msg } : { state: 'done' });
  }

  setStatusError(): boolean {
    return this.setStatus({ state: 'error' });
  }

  setStatusClear(): boolean {
    return this.setStatus({ state: 'clear' });
  }

  setReopenAnchor(indexFile: string): boolean {
    if (!this.#reopenAnchor || indexFile.length === 0) return false;
    return this.#emit(encodeReopenAnchor(indexFile));
  }

  clearReopenAnchor(): boolean {
    if (!this.#reopenAnchor) return false;
    return this.#emit(encodeClearReopenAnchor());
  }

  setWorkingDirectory(cwd: string): boolean {
    if (!this.#osc7 || cwd.length === 0) return false;
    return this.#emit(encodeOsc7(cwd, this.#hostname));
  }

  /**
   * Hides the native terminal cursor (DECTCEM) and arms the cursor-hidden guard.
   * Always enabled regardless of `osc7501` / `reopenAnchor` / `osc7` feature toggles.
   */
  hideCursor(): boolean {
    this.#cursorHiddenDesired = true;
    this.#lastCursorHideAt = this.#now();
    return this.#emit(HIDE_CURSOR);
  }

  /**
   * Re-asserts DECTCEM cursor suppression (`\x1b[?25l`) only while {@link cursorHidden}
   * is armed (e.g. immediately after `surface.open()`, first render/focus, Windows ConPTY
   * `resize`/`theme`/`features` events, or `settleTurn`). Throttled by `minIntervalMs`
   * unless `force: true` is passed.
   */
  reassertCursorHidden(
    options: { readonly force?: boolean; readonly minIntervalMs?: number } = {},
  ): boolean {
    if (!this.#cursorHiddenDesired) return false;
    const now = this.#now();
    const minInterval = options.minIntervalMs ?? DEFAULT_CURSOR_REASSERT_MIN_INTERVAL_MS;
    if (!options.force && now - this.#lastCursorHideAt < minInterval) {
      return false;
    }
    this.#lastCursorHideAt = now;
    return this.#emit(HIDE_CURSOR);
  }

  /**
   * Restores the native terminal cursor (DECTCEM) and disarms the cursor-hidden guard.
   * Always enabled regardless of `osc7501` / `reopenAnchor` / `osc7` feature toggles.
   */
  showCursor(): boolean {
    this.#cursorHiddenDesired = false;
    return this.#emit(SHOW_CURSOR);
  }

  /**
   * Sets the terminal/pane title via OSC 2. Always enabled regardless of
   * `osc7501` / `reopenAnchor` / `osc7` feature toggles.
   */
  setTitle(title: string): boolean {
    return this.#emit(encodeOscTitle(title));
  }

  /**
   * Atomically sets the terminal/pane title via OSC 2 and re-hides the native
   * terminal cursor (`\x1b[?25l`), arming the cursor-hidden guard.
   */
  setTitleAndHideCursor(title: string): boolean {
    this.#cursorHiddenDesired = true;
    this.#lastCursorHideAt = this.#now();
    return this.#emit(encodeTitleAndHideCursor(title));
  }
}

export function createOscWriter(output: TermOutput, options?: OscWriterOptions): OscWriter {
  return new OscWriter(output, options);
}
