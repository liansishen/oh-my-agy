/**
 * Managed Antigravity CLI (`agy`) release installer & status checker.
 * Aligned with OMP `packages/ai/src/providers/antigravity-cli/binary.ts`.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { getConfigDir } from '../config/config';

export const AGY_MANIFEST_BASE_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const SHA512_HEX_RE = /^[0-9a-f]{128}$/i;
const MANIFEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export type AgyBinaryFetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

export interface AgyReleaseManifest {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
}

export interface ManagedAgyInstallRecord {
  readonly version: string;
  readonly checkedAt: number;
}

export interface ManagedAgyStatus {
  readonly directory: string;
  readonly version?: string;
  readonly binaryPath?: string;
  readonly installed: boolean;
  readonly checkedAt?: number;
}

export function getDefaultManagedAgyDir(baseDir: string = getConfigDir()): string {
  return path.join(baseDir, 'agy', 'bin');
}

export function resolveAgyPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  hasMusl?: boolean,
): string {
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
  if (!cpu) {
    throw new Error(`Antigravity CLI has no release for ${platform}/${arch}`);
  }
  switch (platform) {
    case 'darwin':
      return `darwin_${cpu}`;
    case 'win32':
      return `windows_${cpu}`;
    case 'android':
      return `android_${cpu}`;
    case 'linux': {
      const loader = `/lib/libc.musl-${cpu === 'amd64' ? 'x86_64' : 'aarch64'}.so.1`;
      const isMusl = hasMusl ?? existsSync(loader);
      return `linux_${cpu}${isMusl ? '_musl' : ''}`;
    }
    default:
      throw new Error(`Antigravity CLI has no release for ${platform}/${arch}`);
  }
}

export function validateAgyReleaseManifest(value: unknown): AgyReleaseManifest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  const version = typeof rec['version'] === 'string' ? rec['version'].trim() : '';
  const urlRaw = typeof rec['url'] === 'string' ? rec['url'].trim() : '';
  const sha512 = typeof rec['sha512'] === 'string' ? rec['sha512'].trim().toLowerCase() : '';
  if (!version || version.includes('/') || version.includes('\\') || version === '.' || version === '..') {
    return null;
  }
  if (!SHA512_HEX_RE.test(sha512)) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlRaw);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'storage.googleapis.com') {
    return null;
  }
  return { version, url: parsedUrl.toString(), sha512 };
}

export function verifySha512Hex(payload: Uint8Array, expectedSha512: string): boolean {
  const normalized = expectedSha512.trim().toLowerCase();
  if (!SHA512_HEX_RE.test(normalized)) return false;
  const actual = createHash('sha512').update(payload).digest('hex');
  return actual === normalized;
}

function releaseBinaryPath(
  directory: string,
  version: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(directory, version, platform === 'win32' ? 'agy.exe' : 'agy');
}

function readInstallRecord(directory: string): ManagedAgyInstallRecord | null {
  const recordPath = path.join(directory, 'install.json');
  if (!existsSync(recordPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec['version'] === 'string' && typeof rec['checkedAt'] === 'number') {
      return { version: rec['version'], checkedAt: rec['checkedAt'] };
    }
    return null;
  } catch {
    return null;
  }
}

export function getManagedAgyStatus(
  directory: string = getDefaultManagedAgyDir(),
  platform: NodeJS.Platform = process.platform,
): ManagedAgyStatus {
  const record = readInstallRecord(directory);
  if (!record) {
    return { directory, installed: false };
  }
  const binaryPath = releaseBinaryPath(directory, record.version, platform);
  const installed = existsSync(binaryPath);
  return {
    directory,
    version: record.version,
    binaryPath,
    installed,
    checkedAt: record.checkedAt,
  };
}

export async function fetchAgyReleaseManifest(
  platformKey: string = resolveAgyPlatformKey(),
  fetchImpl: AgyBinaryFetchImpl = fetch,
): Promise<AgyReleaseManifest> {
  const res = await fetchImpl(`${AGY_MANIFEST_BASE_URL}/${platformKey}.json`, {
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Antigravity CLI manifest request failed: HTTP ${res.status}`);
  }
  const data: unknown = await res.json();
  const manifest = validateAgyReleaseManifest(data);
  if (!manifest) {
    throw new Error('Malformed or untrusted Antigravity CLI release manifest');
  }
  return manifest;
}

function pruneOldReleases(directory: string, keep: ReadonlySet<string>): void {
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (keep.has(entry.name)) continue;
      rmSync(path.join(directory, entry.name), { recursive: true, force: true });
    }
  } catch {
    // non-fatal prune error
  }
}

async function extractTarGzExecutable(payload: Uint8Array): Promise<Uint8Array> {
  const ArchiveCtor = (globalThis as unknown as {
    Bun?: { Archive?: new (data: Uint8Array) => { files(): Promise<Map<string, Blob>> } };
  }).Bun?.Archive;
  if (ArchiveCtor) {
    const archive = new ArchiveCtor(payload);
    const files = await archive.files();
    const entry = files.get('antigravity') ?? files.get('agy');
    if (!entry) {
      throw new Error('Antigravity CLI archive has no antigravity executable');
    }
    return new Uint8Array(await entry.arrayBuffer());
  }
  throw new Error('Archive extraction requires Bun runtime');
}

export async function installManagedAgyBinary(
  directory: string = getDefaultManagedAgyDir(),
  options: {
    readonly fetchImpl?: AgyBinaryFetchImpl;
    readonly platform?: NodeJS.Platform;
    readonly arch?: string;
    readonly hasMusl?: boolean;
    readonly now?: () => number;
  } = {},
): Promise<{ readonly version: string; readonly binaryPath: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const platform = options.platform ?? process.platform;
  const platformKey = resolveAgyPlatformKey(platform, options.arch ?? process.arch, options.hasMusl);
  const manifest = await fetchAgyReleaseManifest(platformKey, fetchImpl);
  const previous = readInstallRecord(directory);

  mkdirSync(directory, { recursive: true });
  const binaryPath = releaseBinaryPath(directory, manifest.version, platform);
  if (!existsSync(binaryPath)) {
    const res = await fetchImpl(manifest.url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Antigravity CLI download failed: HTTP ${res.status}`);
    }
    const payload = new Uint8Array(await res.arrayBuffer());
    if (!verifySha512Hex(payload, manifest.sha512)) {
      throw new Error(`SHA-512 verification failed for agy ${manifest.version}`);
    }

    const parsedUrl = new URL(manifest.url);
    const executable = parsedUrl.pathname.endsWith('.tar.gz')
      ? await extractTarGzExecutable(payload)
      : payload;

    mkdirSync(path.dirname(binaryPath), { recursive: true });
    const staging = `${binaryPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(staging, executable);
      if (platform !== 'win32') {
        chmodSync(staging, 0o755);
      }
      renameSync(staging, binaryPath);
    } finally {
      rmSync(staging, { force: true });
    }
  }

  const record: ManagedAgyInstallRecord = {
    version: manifest.version,
    checkedAt: (options.now ?? Date.now)(),
  };
  const stagedRecord = path.join(directory, `install.${process.pid}.${crypto.randomUUID()}.json`);
  try {
    writeFileSync(stagedRecord, JSON.stringify(record), 'utf8');
    renameSync(stagedRecord, path.join(directory, 'install.json'));
  } finally {
    rmSync(stagedRecord, { force: true });
  }

  const keep = new Set<string>([manifest.version]);
  if (previous?.version) keep.add(previous.version);
  pruneOldReleases(directory, keep);

  return { version: manifest.version, binaryPath };
}

export async function runAgyBinaryCommand(
  args: readonly string[],
  options: {
    readonly directory?: string;
    readonly fetchImpl?: AgyBinaryFetchImpl;
    readonly writeOut?: (text: string) => void;
    readonly writeErr?: (text: string) => void;
  } = {},
): Promise<number> {
  const writeOut = options.writeOut ?? (text => process.stdout.write(text));
  const writeErr = options.writeErr ?? (text => process.stderr.write(text));
  const directory = options.directory ?? getDefaultManagedAgyDir();
  const sub = args[0] ?? 'status';

  if (sub === 'status') {
    const status = getManagedAgyStatus(directory);
    if (status.installed && status.version && status.binaryPath) {
      writeOut(`Managed agy ${status.version} (${status.binaryPath})\n`);
    } else {
      writeOut(`No managed agy binary installed in ${status.directory}\n`);
    }
    return 0;
  }

  if (sub === 'install' || sub === 'update') {
    try {
      const installed = await installManagedAgyBinary(directory, {
        fetchImpl: options.fetchImpl,
      });
      writeOut(`Installed agy ${installed.version} at ${installed.binaryPath}\n`);
      return 0;
    } catch (err) {
      writeErr(`oma agy ${sub}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  writeErr(`Usage: oma agy <status|install|update>\n`);
  return 2;
}
