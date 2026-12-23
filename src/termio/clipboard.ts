import { unlink, readFile } from 'node:fs/promises';
import { release as osRelease, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_TIMEOUT_MS = 3000;

export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

export interface ClipboardImage {
  readonly data: Uint8Array;
  readonly mimeType: SupportedImageMimeType;
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface ClipboardOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
}

interface ExecResult {
  readonly ok: boolean;
  readonly stdout: Uint8Array;
}

/**
 * Checks whether a byte buffer starts with the standard 8-byte PNG signature.
 */
export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) return false;
  for (let i = 0; i < PNG_MAGIC.byteLength; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Detects a supported image MIME type by inspecting magic header bytes.
 */
export function detectImageMimeFromBytes(bytes: Uint8Array): SupportedImageMimeType | null {
  if (isPngBytes(bytes)) return 'image/png';
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Returns the canonical lowercase file extension for an image MIME type.
 */
export function extensionForImageMime(mimeType: string): string {
  switch (mimeType.trim().toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    default:
      return 'png';
  }
}

/**
 * Probes pixel dimensions from PNG, GIF, JPEG, or WebP headers.
 */
export function probeImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const mime = detectImageMimeFromBytes(bytes);
  if (!mime) return null;

  if (mime === 'image/png') {
    if (bytes.byteLength < 24) return null;
    if (
      bytes[12] !== 0x49 ||
      bytes[13] !== 0x48 ||
      bytes[14] !== 0x44 ||
      bytes[15] !== 0x52
    ) {
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mime === 'image/gif') {
    if (bytes.byteLength < 10) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (mime === 'image/jpeg') {
    let i = 2;
    while (i + 3 < bytes.byteLength) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      while (i < bytes.byteLength && bytes[i] === 0xff) i += 1;
      if (i >= bytes.byteLength) break;
      const marker = bytes[i]!;
      i += 1;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (i + 1 >= bytes.byteLength) break;
      const segLen = (bytes[i]! << 8) | bytes[i + 1]!;
      if (segLen < 2 || i + segLen > bytes.byteLength) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 6 < bytes.byteLength) {
          const height = (bytes[i + 3]! << 8) | bytes[i + 4]!;
          const width = (bytes[i + 5]! << 8) | bytes[i + 6]!;
          return width > 0 && height > 0 ? { width, height } : null;
        }
        break;
      }
      i += segLen;
    }
    return null;
  }

  // WebP: VP8X (extended), VP8  (lossy), or VP8L (lossless)
  if (bytes.byteLength >= 30 && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38) {
    const tag = bytes[15];
    if (tag === 0x58) {
      // 'X' (VP8X)
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (tag === 0x20 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      // ' ' (VP8)
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (tag === 0x4c && bytes[20] === 0x2f) {
      // 'L' (VP8L)
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const bits = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  return null;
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
 * Detects whether the current process is running inside Windows Subsystem for Linux (WSL).
 */
export function isWslEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  kernelRelease: string = osRelease(),
): boolean {
  if (platform !== 'linux') return false;
  return Boolean(env['WSL_DISTRO_NAME'] || env['WSL_INTEROP']) || /microsoft|wsl/i.test(kernelRelease);
}

/**
 * True when the system clipboard reachable by this process belongs to the user's local terminal.
 */
export function isClipboardTerminalLocal(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return !isRemoteSshSession(env);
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
  return Boolean(
    env['WAYLAND_DISPLAY'] ||
      env['DISPLAY'] ||
      (!isRemoteSshSession(env) && isWslEnvironment(env, platform)),
  );
}

async function runCommand(
  cmd: readonly string[],
  options: { stdinText?: string; timeoutMs: number },
): Promise<ExecResult> {
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  try {
    proc = Bun.spawn([...cmd], {
      stdin: options.stdinText !== undefined ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      windowsHide: true,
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

async function readImageWindows(timeoutMs: number): Promise<ClipboardImage | null> {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    'if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { exit 0 }',
    '$img = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($null -eq $img) { exit 0 }',
    '$ms = New-Object System.IO.MemoryStream',
    'try {',
    '  $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '  [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
    '} finally {',
    '  $ms.Dispose()',
    '  $img.Dispose()',
    '}',
  ].join('; ');

  const res = await runCommand(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    { timeoutMs },
  );
  if (!res.ok || res.stdout.byteLength === 0) return null;

  const base64 = new TextDecoder().decode(res.stdout).trim();
  if (base64.length === 0) return null;

  try {
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    const mimeType = detectImageMimeFromBytes(bytes);
    return mimeType ? { data: bytes, mimeType } : null;
  } catch {
    return null;
  }
}

async function readTextWindows(timeoutMs: number): Promise<string | null> {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'if (-not [System.Windows.Forms.Clipboard]::ContainsText()) { exit 2 }',
    '[Console]::Out.Write([System.Windows.Forms.Clipboard]::GetText())',
  ].join('; ');
  const res = await runCommand(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    { timeoutMs },
  );
  if (!res.ok) return null;
  return new TextDecoder().decode(res.stdout);
}

async function writeTextWindows(text: string, timeoutMs: number): Promise<boolean> {
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '$t = [Console]::In.ReadToEnd()',
    'if ($t.Length -eq 0) { [System.Windows.Forms.Clipboard]::Clear() } else { [System.Windows.Forms.Clipboard]::SetText($t) }',
  ].join('; ');
  const res = await runCommand(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    { stdinText: text, timeoutMs },
  );
  return res.ok;
}

async function readImageDarwin(timeoutMs: number): Promise<ClipboardImage | null> {
  // Prefer `pngpaste` when installed (fast, no temp file)
  const pngpaste = await runCommand(['pngpaste', '-'], { timeoutMs });
  if (pngpaste.ok) {
    const mimeType = detectImageMimeFromBytes(pngpaste.stdout);
    if (mimeType) return { data: pngpaste.stdout, mimeType };
  }

  // Fallback to AppleScript exporting PNG clipboard class to a temp file
  const tempFile = join(tmpdir(), `oma-clip-${process.pid}-${randomBytes(6).toString('hex')}.png`);
  const escaped = tempFile.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = [
    'try',
    '  set pngData to the clipboard as «class PNGf»',
    `  set outFile to open for access POSIX file "${escaped}" with write permission`,
    '  set eof outFile to 0',
    '  write pngData to outFile',
    '  close access outFile',
    'on error',
    '  try',
    `    close access POSIX file "${escaped}"`,
    '  end try',
    '  error number -128',
    'end try',
  ].join('\n');

  try {
    const res = await runCommand(['osascript', '-e', script], { timeoutMs });
    if (!res.ok) return null;
    const raw = await readFile(tempFile);
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const mimeType = detectImageMimeFromBytes(bytes);
    return mimeType ? { data: bytes, mimeType } : null;
  } catch {
    return null;
  } finally {
    await unlink(tempFile).catch(() => {});
  }
}

async function readImageLinux(
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
  platform: NodeJS.Platform,
): Promise<ClipboardImage | null> {
  if (!isRemoteSshSession(env) && isWslEnvironment(env, platform)) {
    const wslImg = await readImageWindows(timeoutMs);
    if (wslImg) return wslImg;
  }

  if (env['WAYLAND_DISPLAY']) {
    const listRes = await runCommand(['wl-paste', '--list-types'], { timeoutMs });
    if (listRes.ok && listRes.stdout.byteLength > 0) {
      const advertised = new Set(
        new TextDecoder()
          .decode(listRes.stdout)
          .split(/\r?\n/)
          .map((t) => t.trim())
          .filter(Boolean),
      );
      for (const candidateMime of SUPPORTED_IMAGE_MIME_TYPES) {
        if (!advertised.has(candidateMime)) continue;
        const imgRes = await runCommand(['wl-paste', '--no-newline', '--type', candidateMime], {
          timeoutMs,
        });
        if (imgRes.ok) {
          const detected = detectImageMimeFromBytes(imgRes.stdout);
          if (detected) return { data: imgRes.stdout, mimeType: detected };
        }
      }
    } else {
      const res = await runCommand(['wl-paste', '--no-newline', '--type', 'image/png'], {
        timeoutMs,
      });
      if (res.ok) {
        const detected = detectImageMimeFromBytes(res.stdout);
        if (detected) return { data: res.stdout, mimeType: detected };
      }
    }
  }

  if (env['DISPLAY']) {
    const targetsRes = await runCommand(['xclip', '-selection', 'clipboard', '-t', 'TARGETS', '-o'], {
      timeoutMs,
    });
    if (targetsRes.ok && targetsRes.stdout.byteLength > 0) {
      const advertised = new Set(
        new TextDecoder()
          .decode(targetsRes.stdout)
          .split(/\r?\n/)
          .map((t) => t.trim())
          .filter(Boolean),
      );
      for (const candidateMime of SUPPORTED_IMAGE_MIME_TYPES) {
        if (!advertised.has(candidateMime)) continue;
        const imgRes = await runCommand(['xclip', '-selection', 'clipboard', '-t', candidateMime, '-o'], {
          timeoutMs,
        });
        if (imgRes.ok) {
          const detected = detectImageMimeFromBytes(imgRes.stdout);
          if (detected) return { data: imgRes.stdout, mimeType: detected };
        }
      }
    } else {
      const res = await runCommand(
        ['xclip', '-selection', 'clipboard', '-t', 'image/png', '-o'],
        { timeoutMs },
      );
      if (res.ok) {
        const detected = detectImageMimeFromBytes(res.stdout);
        if (detected) return { data: res.stdout, mimeType: detected };
      }
    }
  }

  return null;
}

/**
 * Reads local POSIX file paths copied onto the macOS Finder pasteboard (`public.file-url`).
 * Returns `[]` off macOS, over SSH, or when no file URLs are present.
 */
export async function readClipboardFileUrls(
  options: ClipboardOptions = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (platform !== 'darwin' || !isClipboardTerminalLocal(env)) {
    return [];
  }

  const jxa = [
    'ObjC.import("AppKit");',
    'const pb = $.NSPasteboard.generalPasteboard;',
    'const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));',
    'const out = [];',
    'if (urls && urls.count > 0) {',
    '  for (let i = 0; i < urls.count; i++) {',
    '    const p = ObjC.unwrap(urls.objectAtIndex(i).path);',
    '    if (p) out.push(p);',
    '  }',
    '}',
    'out.join("\\n");',
  ].join(' ');

  const res = await runCommand(['osascript', '-l', 'JavaScript', '-e', jxa], { timeoutMs });
  if (!res.ok || res.stdout.byteLength === 0) return [];
  return new TextDecoder()
    .decode(res.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Reads a supported raster image (PNG, JPEG, WebP, or GIF) from the local system clipboard.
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

  if (!isClipboardAvailable(env, platform)) {
    return null;
  }

  switch (platform) {
    case 'win32':
      return readImageWindows(timeoutMs);
    case 'darwin':
      return readImageDarwin(timeoutMs);
    default:
      return readImageLinux(env, timeoutMs, platform);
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

  if (!isClipboardAvailable(env, platform)) {
    return null;
  }

  if (platform === 'win32') {
    return readTextWindows(timeoutMs);
  }

  if (platform === 'darwin') {
    const res = await runCommand(['pbpaste'], { timeoutMs });
    if (!res.ok) return null;
    return new TextDecoder().decode(res.stdout);
  }

  if (!isRemoteSshSession(env) && isWslEnvironment(env, platform)) {
    const wslText = await readTextWindows(timeoutMs);
    if (wslText !== null) return wslText;
  }

  if (env['WAYLAND_DISPLAY']) {
    const res = await runCommand(['wl-paste', '--no-newline'], { timeoutMs });
    if (res.ok) return new TextDecoder().decode(res.stdout);
  }

  if (env['DISPLAY']) {
    const xclip = await runCommand(['xclip', '-selection', 'clipboard', '-o'], { timeoutMs });
    if (xclip.ok) return new TextDecoder().decode(xclip.stdout);
    const xsel = await runCommand(['xsel', '--clipboard', '--output'], { timeoutMs });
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

  if (!isClipboardAvailable(env, platform)) {
    return false;
  }

  if (platform === 'win32') {
    return writeTextWindows(text, timeoutMs);
  }

  if (platform === 'darwin') {
    const res = await runCommand(['pbcopy'], { stdinText: text, timeoutMs });
    return res.ok;
  }

  if (!isRemoteSshSession(env) && isWslEnvironment(env, platform)) {
    if (await writeTextWindows(text, timeoutMs)) return true;
  }

  if (env['WAYLAND_DISPLAY']) {
    const res = await runCommand(['wl-copy'], { stdinText: text, timeoutMs });
    if (res.ok) return true;
  }

  if (env['DISPLAY']) {
    const xclip = await runCommand(['xclip', '-selection', 'clipboard'], {
      stdinText: text,
      timeoutMs,
    });
    if (xclip.ok) return true;
    const xsel = await runCommand(['xsel', '--clipboard', '--input'], {
      stdinText: text,
      timeoutMs,
    });
    if (xsel.ok) return true;
  }

  return false;
}
