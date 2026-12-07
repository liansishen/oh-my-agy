import { open, readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);
const GIF87A_MAGIC = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
const GIF89A_MAGIC = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const RIFF_MAGIC = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
const WEBP_MAGIC = new Uint8Array([0x57, 0x45, 0x42, 0x50]);
const DEFAULT_TIMEOUT_MS = 3000;

/**
 * Maximum single-image payload size accepted from the clipboard (16 MiB),
 * aligned with Tern's `MAX_BLOB` wire limit.
 */
export const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;

export type ClipboardImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

const SUPPORTED_IMAGE_MIMES: readonly ClipboardImageMimeType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

export type ClipboardImage =
  | {
      readonly kind?: 'image';
      readonly data: Uint8Array;
      readonly mimeType: ClipboardImageMimeType;
    }
  | {
      readonly kind: 'oversize';
      readonly mimeType: ClipboardImageMimeType;
      readonly byteLength: number;
    };

export interface ClipboardExecResult {
  readonly ok: boolean;
  readonly stdout: Uint8Array;
}

export type ClipboardExecFn = (
  cmd: readonly string[],
  options: { stdinText?: string; timeoutMs: number },
) => Promise<ClipboardExecResult>;

export interface ClipboardOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly exec?: ClipboardExecFn;
}

function hasPrefix(bytes: Uint8Array, prefix: Uint8Array, offset = 0): boolean {
  if (bytes.byteLength < offset + prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Checks whether a byte buffer starts with the standard 8-byte PNG signature.
 */
export function isPngBytes(bytes: Uint8Array): boolean {
  return hasPrefix(bytes, PNG_MAGIC);
}

/**
 * Detects a supported image MIME type from magic header bytes.
 * Supports PNG, JPEG, GIF (87a/89a), and WebP (RIFF....WEBP).
 */
export function detectImageMime(bytes: Uint8Array): ClipboardImageMimeType | null {
  if (hasPrefix(bytes, PNG_MAGIC)) return 'image/png';
  if (hasPrefix(bytes, JPEG_MAGIC)) return 'image/jpeg';
  if (hasPrefix(bytes, GIF87A_MAGIC) || hasPrefix(bytes, GIF89A_MAGIC)) return 'image/gif';
  if (hasPrefix(bytes, RIFF_MAGIC, 0) && hasPrefix(bytes, WEBP_MAGIC, 8)) return 'image/webp';
  return null;
}

export function imageExtensionForMime(
  mimeType: ClipboardImageMimeType,
): 'png' | 'jpg' | 'gif' | 'webp' {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
  }
}

function finalizeClipboardImage(bytes: Uint8Array): ClipboardImage | null {
  const mimeType = detectImageMime(bytes);
  if (!mimeType) return null;
  if (bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    return { kind: 'oversize', mimeType, byteLength: bytes.byteLength };
  }
  return { data: bytes, mimeType };
}

function isSupportedImageMime(value: unknown): value is ClipboardImageMimeType {
  return (
    value === 'image/png' ||
    value === 'image/jpeg' ||
    value === 'image/gif' ||
    value === 'image/webp'
  );
}

/**
 * Detects whether the current process is running inside an SSH session.
 */
export function isRemoteSshSession(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return Boolean(env['SSH_CONNECTION'] || env['SSH_CLIENT'] || env['SSH_TTY']);
}

/**
 * Detects environments where no local desktop clipboard is reachable
 * (e.g. a pure SSH session on a headless Linux server without X11/Wayland forwarding).
 */
export function isRemoteSshWithoutDisplay(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || platform === 'darwin') {
    return false;
  }
  const hasDisplay = Boolean(env['WAYLAND_DISPLAY'] || env['DISPLAY']);
  return !hasDisplay && isRemoteSshSession(env);
}

/**
 * Reports whether local OS clipboard tools can reasonably be queried in this environment.
 */
export function isClipboardAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32' || platform === 'darwin') {
    return true;
  }
  return Boolean(env['WAYLAND_DISPLAY'] || env['DISPLAY']);
}

async function runCommand(
  cmd: readonly string[],
  options: { stdinText?: string; timeoutMs: number },
): Promise<ClipboardExecResult> {
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    proc = Bun.spawn([...cmd], {
      stdin: options.stdinText !== undefined ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
  } catch {
    return { ok: false, stdout: new Uint8Array(0) };
  }

  try {
    if (options.stdinText !== undefined && proc.stdin && typeof proc.stdin !== 'number') {
      proc.stdin.write(options.stdinText);
      await proc.stdin.end();
    }

    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc?.kill();
        } catch {
          // ignore kill failures
        }
        resolve('timeout');
      }, options.timeoutMs);
    });

    const stdoutPromise =
      proc.stdout && typeof proc.stdout !== 'number'
        ? new Response(proc.stdout).bytes()
        : Promise.resolve(new Uint8Array(0));

    const outcome = await Promise.race([
      Promise.all([proc.exited, stdoutPromise]).then(([code, stdout]) => ({
        kind: 'done' as const,
        code,
        stdout,
      })),
      timeoutPromise.then(() => ({ kind: 'timeout' as const })),
    ]);

    if (timedOut || outcome.kind === 'timeout') {
      return { ok: false, stdout: new Uint8Array(0) };
    }

    return { ok: outcome.code === 0, stdout: outcome.stdout };
  } catch {
    return { ok: false, stdout: new Uint8Array(0) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readLocalImageFile(filePath: string): Promise<ClipboardImage | null> {
  if (!filePath) return null;
  let st;
  try {
    st = await stat(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0) return null;

  let headerBytes: Uint8Array;
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(filePath, 'r');
    const buf = new Uint8Array(16);
    const { bytesRead } = await fh.read(buf, 0, buf.byteLength, 0);
    headerBytes = buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }

  const headerMime = detectImageMime(headerBytes);
  if (!headerMime) return null;

  if (st.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    return {
      kind: 'oversize',
      mimeType: headerMime,
      byteLength: st.size,
    };
  }

  try {
    const raw = await readFile(filePath);
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return finalizeClipboardImage(bytes);
  } catch {
    return null;
  }
}

const WINDOWS_IMAGE_PS_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'if ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
  '  $img = [System.Windows.Forms.Clipboard]::GetImage()',
  '  if ($null -ne $img) {',
  '    $ms = New-Object System.IO.MemoryStream',
  '    try {',
  '      $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
  '      [Console]::Out.Write("IMAGE:" + [Convert]::ToBase64String($ms.ToArray()))',
  '    } finally {',
  '      $ms.Dispose()',
  '      $img.Dispose()',
  '    }',
  '    exit 0',
  '  }',
  '}',
  'if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
  '  $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
  '  if ($null -ne $files -and $files.Count -eq 1) {',
  '    [Console]::Out.Write("FILE:" + $files[0])',
  '  }',
  '}',
].join('; ');

async function readImageWindows(
  timeoutMs: number,
  exec: ClipboardExecFn,
): Promise<ClipboardImage | null> {
  const res = await exec(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', WINDOWS_IMAGE_PS_SCRIPT],
    { timeoutMs },
  );
  if (!res.ok || res.stdout.byteLength === 0) return null;

  const output = new TextDecoder().decode(res.stdout).trim();
  if (output.length === 0) return null;

  if (output.startsWith('FILE:')) {
    const filePath = output.slice('FILE:'.length).trim();
    return readLocalImageFile(filePath);
  }

  const base64 = output.startsWith('IMAGE:') ? output.slice('IMAGE:'.length).trim() : output;
  if (base64.length === 0) return null;

  try {
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    return finalizeClipboardImage(bytes);
  } catch {
    return null;
  }
}

const DARWIN_PASTEBOARD_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");
function hasObj(v) {
  return Boolean(v) && !(typeof v.isNil === "function" && v.isNil());
}
function run(argv) {
  try {
    const outPath = argv[0];
    const maxBytes = ${MAX_CLIPBOARD_IMAGE_BYTES};
    const pb = $.NSPasteboard.generalPasteboard;
    const items = pb.pasteboardItems;
    const itemCount = hasObj(items) ? Number(items.count) : 0;

    const fileUrls = [];
    for (let i = 0; i < itemCount; i++) {
      const item = items.objectAtIndex(i);
      const u = item.stringForType($("public.file-url"));
      if (hasObj(u)) {
        const s = ObjC.unwrap(u);
        if (typeof s === "string" && s.length > 0) fileUrls.push(s);
      }
    }
    if (fileUrls.length > 0) {
      if (fileUrls.length !== 1) return JSON.stringify({ kind: "none" });
      const url = $.NSURL.URLWithString($(fileUrls[0]));
      if (!hasObj(url) || !url.isFileURL) return JSON.stringify({ kind: "none" });
      const resolved = hasObj(url.filePathURL) ? url.filePathURL : url;
      const pathObj = resolved.path;
      const path = hasObj(pathObj) ? ObjC.unwrap(pathObj) : null;
      return typeof path === "string" && path.length > 0
        ? JSON.stringify({ kind: "file", path })
        : JSON.stringify({ kind: "none" });
    }

    const directTypes = [
      ["public.png", "image/png"],
      ["public.jpeg", "image/jpeg"],
      ["com.compuserve.gif", "image/gif"],
      ["org.webmproject.webp", "image/webp"],
    ];
    for (let i = 0; i < directTypes.length; i++) {
      const uti = directTypes[i][0];
      const mimeType = directTypes[i][1];
      const data = pb.dataForType($(uti));
      if (hasObj(data)) {
        const len = Number(data.length);
        if (len > 0) {
          if (len > maxBytes) {
            return JSON.stringify({ kind: "oversize", mimeType, byteLength: len });
          }
          if (data.writeToFileAtomically($(outPath), true)) {
            return JSON.stringify({ kind: "temp", mimeType });
          }
        }
      }
    }

    const tiff = pb.dataForType($("public.tiff"));
    if (hasObj(tiff) && Number(tiff.length) > 0) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (hasObj(rep)) {
        const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
        if (hasObj(png)) {
          const len = Number(png.length);
          if (len > 0) {
            if (len > maxBytes) {
              return JSON.stringify({ kind: "oversize", mimeType: "image/png", byteLength: len });
            }
            if (png.writeToFileAtomically($(outPath), true)) {
              return JSON.stringify({ kind: "temp", mimeType: "image/png" });
            }
          }
        }
      }
    }

    return JSON.stringify({ kind: "none" });
  } catch (_err) {
    return JSON.stringify({ kind: "none" });
  }
}
`.trim();

async function readImageDarwin(
  timeoutMs: number,
  exec: ClipboardExecFn,
): Promise<ClipboardImage | null> {
  const tempFile = join(tmpdir(), `oma-clip-${process.pid}-${randomBytes(6).toString('hex')}.bin`);

  try {
    const res = await exec(
      ['osascript', '-l', 'JavaScript', '-e', DARWIN_PASTEBOARD_JXA, '--', tempFile],
      { timeoutMs },
    );
    if (!res.ok || res.stdout.byteLength === 0) return null;

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(new TextDecoder().decode(res.stdout).trim());
    } catch {
      return null;
    }
    if (typeof rawParsed !== 'object' || rawParsed === null) return null;
    const parsed = rawParsed as Record<string, unknown>;

    if (parsed['kind'] === 'file' && typeof parsed['path'] === 'string') {
      return await readLocalImageFile(parsed['path']);
    }

    if (
      parsed['kind'] === 'oversize' &&
      isSupportedImageMime(parsed['mimeType']) &&
      typeof parsed['byteLength'] === 'number' &&
      parsed['byteLength'] > MAX_CLIPBOARD_IMAGE_BYTES
    ) {
      return {
        kind: 'oversize',
        mimeType: parsed['mimeType'],
        byteLength: parsed['byteLength'],
      };
    }

    if (parsed['kind'] === 'temp') {
      const raw = await readFile(tempFile);
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      return finalizeClipboardImage(bytes);
    }

    return null;
  } catch {
    return null;
  } finally {
    await unlink(tempFile).catch(() => {});
  }
}

function selectPreferredImageMime(availableTypesOutput: Uint8Array): ClipboardImageMimeType | null {
  const listed = new Set(
    new TextDecoder()
      .decode(availableTypesOutput)
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line.length > 0),
  );
  for (const mime of SUPPORTED_IMAGE_MIMES) {
    if (listed.has(mime)) return mime;
  }
  return null;
}

async function readImageLinuxBackend(
  listCmd: readonly string[],
  fetchCmd: (mime: ClipboardImageMimeType) => readonly string[],
  timeoutMs: number,
  exec: ClipboardExecFn,
): Promise<ClipboardImage | null> {
  const typesRes = await exec(listCmd, { timeoutMs });
  const targetMime = typesRes.ok ? selectPreferredImageMime(typesRes.stdout) : 'image/png';
  if (!targetMime) return null;

  const res = await exec(fetchCmd(targetMime), { timeoutMs });
  return res.ok ? finalizeClipboardImage(res.stdout) : null;
}

async function readImageLinux(
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
  exec: ClipboardExecFn,
): Promise<ClipboardImage | null> {
  if (env['WAYLAND_DISPLAY']) {
    const waylandImg = await readImageLinuxBackend(
      ['wl-paste', '--list-types'],
      (mime) => ['wl-paste', '--no-newline', '--type', mime],
      timeoutMs,
      exec,
    );
    if (waylandImg) return waylandImg;
  }

  if (env['DISPLAY']) {
    const x11Img = await readImageLinuxBackend(
      ['xclip', '-selection', 'clipboard', '-t', 'TARGETS', '-o'],
      (mime) => ['xclip', '-selection', 'clipboard', '-t', mime, '-o'],
      timeoutMs,
      exec,
    );
    if (x11Img) return x11Img;
  }

  return null;
}

/**
 * Reads an image (PNG / JPEG / GIF / WebP, plus macOS TIFF converted to PNG and
 * single copied image files from Finder/Explorer) from the local system clipboard.
 *
 * Gracefully degrades and returns `null` when no image is present, required
 * clipboard tools are unavailable, or running in a headless/pure SSH remote
 * session.
 */
export async function readClipboardImage(
  options: ClipboardOptions = {},
): Promise<ClipboardImage | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exec = options.exec ?? runCommand;

  if (!isClipboardAvailable(env, platform)) {
    return null;
  }

  switch (platform) {
    case 'win32':
      return readImageWindows(timeoutMs, exec);
    case 'darwin':
      return readImageDarwin(timeoutMs, exec);
    default:
      return readImageLinux(env, timeoutMs, exec);
  }
}

/**
 * Reads plain UTF-8 text from the local system clipboard.
 * Returns `null` when unavailable, empty, or in a headless/pure SSH remote session.
 */
export async function readClipboardText(
  options: ClipboardOptions = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exec = options.exec ?? runCommand;

  if (!isClipboardAvailable(env, platform)) {
    return null;
  }

  if (platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'if (-not [System.Windows.Forms.Clipboard]::ContainsText()) { exit 2 }',
      '[Console]::Out.Write([System.Windows.Forms.Clipboard]::GetText())',
    ].join('; ');
    const res = await exec(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { timeoutMs },
    );
    if (!res.ok) return null;
    return new TextDecoder().decode(res.stdout);
  }

  if (platform === 'darwin') {
    const res = await exec(['pbpaste'], { timeoutMs });
    if (!res.ok) return null;
    return new TextDecoder().decode(res.stdout);
  }

  if (env['WAYLAND_DISPLAY']) {
    const res = await exec(['wl-paste', '--no-newline'], { timeoutMs });
    if (res.ok) return new TextDecoder().decode(res.stdout);
  }

  if (env['DISPLAY']) {
    const xclip = await exec(['xclip', '-selection', 'clipboard', '-o'], { timeoutMs });
    if (xclip.ok) return new TextDecoder().decode(xclip.stdout);
    const xsel = await exec(['xsel', '--clipboard', '--output'], { timeoutMs });
    if (xsel.ok) return new TextDecoder().decode(xsel.stdout);
  }

  return null;
}

/**
 * Copies UTF-8 text into the local system clipboard.
 * Returns `true` on success, `false` on failure or headless/pure SSH remote sessions.
 */
export async function writeClipboardText(
  text: string,
  options: ClipboardOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exec = options.exec ?? runCommand;

  if (!isClipboardAvailable(env, platform)) {
    return false;
  }

  if (platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
      '$t = [Console]::In.ReadToEnd()',
      'if ($t.Length -eq 0) { [System.Windows.Forms.Clipboard]::Clear() } else { [System.Windows.Forms.Clipboard]::SetText($t) }',
    ].join('; ');
    const res = await exec(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { stdinText: text, timeoutMs },
    );
    return res.ok;
  }

  if (platform === 'darwin') {
    const res = await exec(['pbcopy'], { stdinText: text, timeoutMs });
    return res.ok;
  }

  if (env['WAYLAND_DISPLAY']) {
    const res = await exec(['wl-copy'], { stdinText: text, timeoutMs });
    if (res.ok) return true;
  }

  if (env['DISPLAY']) {
    const xclip = await exec(['xclip', '-selection', 'clipboard'], {
      stdinText: text,
      timeoutMs,
    });
    if (xclip.ok) return true;
    const xsel = await exec(['xsel', '--clipboard', '--input'], {
      stdinText: text,
      timeoutMs,
    });
    if (xsel.ok) return true;
  }

  return false;
}
