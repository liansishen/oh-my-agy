import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { AcpQuotaStatus, AvailableCommand } from '../acp/protocol.ts';
import { isSemverAtLeast } from '../config/config.ts';
import { resolveAgySkillsDir } from '../config/agy_settings.ts';
import { getDataDir } from '../preview/store.ts';

// ---------------------------------------------------------------------------
// Subprocess execution abstraction (supports offline injection in tests)
// ---------------------------------------------------------------------------

export interface ExecCommandOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly processGroup?: boolean;
}

export interface ExecCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecCommandFn = (
  cmd: readonly string[],
  options?: ExecCommandOptions,
) => Promise<ExecCommandResult>;

export interface EcosystemCliOptions {
  readonly execCommand?: ExecCommandFn;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}

const DEFAULT_EXEC_TIMEOUT_MS = 10_000;

interface PipeTextReader {
  readonly promise: Promise<string>;
  readonly getPartial: () => string;
  readonly cancel: () => void;
  readonly exceededLimit: () => boolean;
}

function readPipeText(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes?: number,
): PipeTextReader {
  if (!stream || typeof stream === 'number') {
    return {
      promise: Promise.resolve(''),
      getPartial: () => '',
      cancel: () => {},
      exceededLimit: () => false,
    };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let text = '';
  let byteCount = 0;
  let exceeded = false;
  let cancelled = false;
  let settled = false;

  const promise = (async (): Promise<string> => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          byteCount += value.byteLength;
          if (maxBytes !== undefined && byteCount > maxBytes) {
            exceeded = true;
            cancelled = true;
            void reader.cancel().catch(() => {});
            break;
          }
          text += decoder.decode(value, { stream: true });
        }
      }
      if (!exceeded) {
        text += decoder.decode();
      }
      return text;
    } catch {
      text += decoder.decode();
      return text;
    } finally {
      settled = true;
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
    }
  })();

  return {
    promise,
    getPartial: () => text,
    cancel: () => {
      if (cancelled || settled) return;
      cancelled = true;
      void reader.cancel().catch(() => {});
    },
    exceededLimit: () => exceeded,
  };
}

function terminateSubprocessTree(
  proc: ReturnType<typeof Bun.spawn>,
  processGroup = false,
): void {
  if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    // Run `taskkill /T` before `proc.kill()` so parent-child linkage remains intact
    // while terminating outer launchers and any orphaned/suspended descendants.
    try {
      const killer = Bun.spawn(['taskkill', '/PID', String(proc.pid), '/T', '/F'], {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        windowsHide: true,
      });
      killer.unref();
      void killer.exited
        .catch(() => {})
        .finally(() => {
          try {
            proc.kill();
          } catch {
            // already exited
          }
        });
      return;
    } catch {
      // fall back to direct kill if taskkill fails to spawn
    }
  }

  if (processGroup && process.platform !== 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
      return;
    } catch {
      // fall through to direct kill if process group no longer exists
    }
  }

  try {
    proc.kill('SIGKILL');
  } catch {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }
}

export async function defaultExecCommand(
  cmd: readonly string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  if (cmd.length === 0) {
    return { exitCode: 1, stdout: '', stderr: 'Empty command' };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const useProcessGroup = Boolean(options.processGroup && process.platform !== 'win32');
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    ...options.env,
    AGY_CLI_DISABLE_AUTO_UPDATE:
      options.env?.AGY_CLI_DISABLE_AUTO_UPDATE ??
      process.env.AGY_CLI_DISABLE_AUTO_UPDATE ??
      '1',
  };
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...cmd], {
      cwd: options.cwd,
      env: spawnEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
      ...(useProcessGroup ? { detached: true } : {}),
    } as Parameters<typeof Bun.spawn>[1]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exitCode: 127, stdout: '', stderr: message };
  }

  const stdoutReader = readPipeText(proc.stdout, options.maxOutputBytes);
  const stderrReader = readPipeText(proc.stderr);
  const exitedPromise = proc.exited.catch(() => -1);

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const completionPromise = Promise.all([
      exitedPromise,
      stdoutReader.promise,
      stderrReader.promise,
    ]).then(([exitCode, stdout, stderr]) => ({
      timedOut: false as const,
      exitCode,
      stdout,
      stderr,
    }));

    const outcome =
      timeoutMs > 0
        ? await Promise.race([
            completionPromise,
            new Promise<{ readonly timedOut: true }>((resolve) => {
              timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
            }),
          ])
        : await completionPromise;

    if (outcome.timedOut) {
      stdoutReader.cancel();
      stderrReader.cancel();
      terminateSubprocessTree(proc, useProcessGroup);
      try {
        proc.unref();
      } catch {
        // ignore if already exited
      }
      const partialStdout = stdoutReader.getPartial();
      const partialStderr = stderrReader.getPartial();
      return {
        exitCode: 124,
        stdout: partialStdout,
        stderr: partialStderr
          ? `${partialStderr}\nCommand timed out after ${timeoutMs}ms`
          : `Command timed out after ${timeoutMs}ms`,
      };
    }

    if (stdoutReader.exceededLimit()) {
      terminateSubprocessTree(proc, useProcessGroup);
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Command output exceeded ${options.maxOutputBytes} bytes limit`,
      };
    }

    return {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function resolveBin(agyBin?: string): string {
  const trimmed = agyBin?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'agy';
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESC_TWO_BYTE_RE = /\x1b[@-Z\\-_]/g;
const CONTROL_EXCEPT_WHITESPACE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const UNICODE_FORMAT_CHAR_RE = /\p{Cf}/gu;
const UNSAFE_URL_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u;

/**
 * Strips ANSI escape sequences (CSI/OSC/2-byte ESC), C0/DEL/C1 control characters
 * (preserving `\t`, `\n`, `\r`), and Unicode format characters from CLI text output.
 */
export function sanitizeCliText(text: string): string {
  return text
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_TWO_BYTE_RE, '')
    .replace(CONTROL_EXCEPT_WHITESPACE_RE, '')
    .replace(UNICODE_FORMAT_CHAR_RE, '');
}

/**
 * Validates that a URL uses strict `https://` with a non-empty host, no embedded
 * credentials, and no control or Unicode format characters.
 */
export function isSafeHttpsUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_URL_CONTROL_RE.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function stripAnsi(text: string): string {
  return sanitizeCliText(text);
}

/**
 * Validates that an MCP server name does not contain path separators,
 * traversal segments, or control/Unicode format characters.
 */
export function isSafeMcpServerName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (UNSAFE_URL_CONTROL_RE.test(name)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\')) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return false;
  return true;
}

function validateMcpServerNameFailure(rawName: string): EcosystemActionResult | null {
  if (isSafeMcpServerName(rawName)) {
    return null;
  }
  const error = `Invalid MCP server name "${rawName.trim()}": path separators, traversal segments, and control characters are not allowed`;
  return {
    ok: false,
    exitCode: 1,
    stdout: '',
    stderr: error,
    error,
  };
}

// ---------------------------------------------------------------------------
// MCP Servers (`agy mcp list/enable/disable/add/remove`)
// ---------------------------------------------------------------------------

export interface McpServerItem {
  readonly name: string;
  readonly enabled: boolean;
  readonly disabledByAdmin?: boolean;
  readonly transport?: 'stdio' | 'http' | 'sse' | (string & {});
  readonly target?: string;
  readonly status?: string;
  readonly detail?: string;
}

export interface ListMcpServersResult {
  readonly ok: boolean;
  readonly servers: McpServerItem[];
  readonly rawOutput: string;
  readonly error?: string;
}

export interface EcosystemActionResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface AddMcpServerInput {
  readonly name: string;
  readonly commandOrUrl: string;
  readonly args?: readonly string[];
  readonly type?: 'stdio' | 'http';
  readonly env?: Readonly<Record<string, string>> | readonly string[];
  readonly headers?: Readonly<Record<string, string>> | readonly string[];
}

function inferTransportFromTarget(target?: string): 'stdio' | 'http' | undefined {
  if (!target) return undefined;
  if (/^https?:\/\//i.test(target.trim())) return 'http';
  return 'stdio';
}

function normalizeMcpObject(nameFallback: string, obj: Record<string, unknown>): McpServerItem | null {
  const rawName = typeof obj['name'] === 'string' && obj['name'].trim() ? obj['name'].trim() : nameFallback;
  if (!rawName || !isSafeMcpServerName(rawName)) return null;

  const rawStatusStr = typeof obj['status'] === 'string' ? obj['status'].trim() : '';
  const rawDetailStr =
    typeof obj['detail'] === 'string'
      ? obj['detail'].trim()
      : typeof obj['description'] === 'string'
        ? obj['description'].trim()
        : '';
  const disabledByAdmin =
    obj['disabledByAdmin'] === true ||
    obj['disabled_by_admin'] === true ||
    /\bdisabled\s+by\s+admin\b/i.test(rawStatusStr) ||
    /\bdisabled\s+by\s+admin\b/i.test(rawDetailStr);

  let enabled = !disabledByAdmin;
  if (!disabledByAdmin) {
    if (typeof obj['enabled'] === 'boolean') {
      enabled = obj['enabled'];
    } else if (typeof obj['disabled'] === 'boolean') {
      enabled = !obj['disabled'];
    } else if (rawStatusStr) {
      enabled = !/disabled|off|inactive/i.test(rawStatusStr);
    }
  }

  const url = typeof obj['url'] === 'string' ? obj['url'].trim() : undefined;
  const command = typeof obj['command'] === 'string' ? obj['command'].trim() : undefined;
  const args = Array.isArray(obj['args'])
    ? obj['args'].filter((a): a is string => typeof a === 'string')
    : [];
  const target =
    url ||
    (command ? [command, ...args].join(' ') : undefined) ||
    (typeof obj['target'] === 'string' ? obj['target'].trim() : undefined);

  const rawType = typeof obj['type'] === 'string' ? obj['type'].trim() : undefined;
  const transport = rawType || inferTransportFromTarget(target);
  const status = disabledByAdmin
    ? 'disabled by admin'
    : rawStatusStr || (enabled ? 'enabled' : 'disabled');
  const detail = rawDetailStr || target;

  return {
    name: rawName,
    enabled,
    ...(disabledByAdmin ? { disabledByAdmin: true } : {}),
    transport,
    target,
    status,
    detail,
  };
}

/**
 * Parses `agy mcp list` stdout across JSON, tabular, bulleted, and plain-text formats.
 */
export function parseMcpListOutput(stdout: string): McpServerItem[] {
  const clean = stripAnsi(stdout).trim();
  if (clean.length === 0 || /^no mcp servers configured\.?$/i.test(clean)) {
    return [];
  }

  // 1. JSON array or map
  if (clean.startsWith('[') || clean.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(clean);
      if (Array.isArray(parsed)) {
        const items: McpServerItem[] = [];
        for (const entry of parsed) {
          if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
            const item = normalizeMcpObject('', entry as Record<string, unknown>);
            if (item) items.push(item);
          }
        }
        return items;
      }
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (Array.isArray(rec['servers'])) {
          return parseMcpListOutput(JSON.stringify(rec['servers']));
        }
        const items: McpServerItem[] = [];
        for (const [k, v] of Object.entries(rec)) {
          if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
            const item = normalizeMcpObject(k, v as Record<string, unknown>);
            if (item) items.push(item);
          }
        }
        return items;
      }
    } catch {
      // Fall through to text line parser
    }
  }

  // 2. Text / table output
  const lines = clean.split(/\r?\n/);
  const servers: McpServerItem[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^[-─═]+$/.test(line)) continue;
    if (/^(name|server)\s+(type|transport|status|command|url)/i.test(line)) continue;
    if (/^configured mcp servers:?$/i.test(line)) continue;
    if (/^no mcp servers/i.test(line)) continue;

    // Strip leading status glyphs / bullets
    let rest = line;
    let enabledHint: boolean | undefined;
    const glyphMatch = /^([✓✔●◉✓]|[✗✘×○◯]|[-*•])\s+(.+)$/.exec(rest);
    if (glyphMatch) {
      const glyph = glyphMatch[1]!;
      rest = glyphMatch[2]!.trim();
      if (/[✗✘×○◯]/.test(glyph)) enabledHint = false;
      else if (/[✓✔●◉]/.test(glyph)) enabledHint = true;
    }

    let name = '';
    let detail = '';
    let status: string | undefined;
    let transport: string | undefined;
    let disabledByAdmin = false;

    // Pattern A: `name (disabled) - cmd` or `name [enabled]: cmd`
    const annotatedMatch =
      /^([A-Za-z0-9._@-]+)\s*(?:\(([^)]+)\)|\[([^\]]+)\])?\s*(?:[:—–-]\s*(.*))?$/.exec(
        rest,
      );
    // Pattern B: multi-space tabular columns `name   stdio   enabled   npx ...`
    const colParts = rest.split(/\s{2,}/).map((p) => p.trim()).filter(Boolean);

    if (colParts.length >= 2 && !rest.includes(': ')) {
      name = colParts[0]!;
      const tailCols = colParts.slice(1);
      const targetParts: string[] = [];
      for (const col of tailCols) {
        if (/^(?:disabled\s+by\s+admin|enabled|disabled|active|inactive|connected|disconnected|error)$/i.test(col)) {
          if (/^disabled\s+by\s+admin$/i.test(col)) {
            disabledByAdmin = true;
            status = 'disabled by admin';
            enabledHint = false;
          } else if (!disabledByAdmin) {
            status = col.toLowerCase();
            enabledHint = !/^(disabled|inactive)$/i.test(col);
          }
        } else if (/^(stdio|http|sse)$/i.test(col)) {
          transport = col.toLowerCase();
        } else {
          targetParts.push(col);
        }
      }
      detail = targetParts.join(' ');
    } else if (annotatedMatch) {
      name = annotatedMatch[1]!;
      const tag = (annotatedMatch[2] ?? annotatedMatch[3] ?? '').trim();
      detail = (annotatedMatch[4] ?? '').trim();
      if (tag) {
        if (/\bdisabled\s+by\s+admin\b/i.test(tag)) {
          disabledByAdmin = true;
          status = 'disabled by admin';
          enabledHint = false;
        }
        for (const token of tag.split(/[,/\s]+/).filter(Boolean)) {
          if (/^(enabled|disabled|active|inactive|connected|disconnected)$/i.test(token)) {
            if (!disabledByAdmin) {
              status = token.toLowerCase();
              enabledHint = !/^(disabled|inactive)$/i.test(token);
            }
          } else if (/^(stdio|http|sse)$/i.test(token)) {
            transport = token.toLowerCase();
          }
        }
      }
    } else {
      const firstSpace = rest.indexOf(' ');
      if (firstSpace === -1) {
        name = rest;
      } else {
        name = rest.slice(0, firstSpace);
        detail = rest.slice(firstSpace + 1).trim();
      }
    }

    if (!name || !isSafeMcpServerName(name) || seen.has(name)) continue;
    seen.add(name);

    if (/\bdisabled\s+by\s+admin\b/i.test(detail)) {
      disabledByAdmin = true;
      status = 'disabled by admin';
      enabledHint = false;
    }

    const disabledInDetail = /\bdisabled\b/i.test(detail);
    const enabled = disabledByAdmin ? false : (enabledHint ?? !disabledInDetail);
    const resolvedTransport = transport ?? inferTransportFromTarget(detail);

    servers.push({
      name,
      enabled,
      ...(disabledByAdmin ? { disabledByAdmin: true } : {}),
      transport: resolvedTransport,
      target: detail || undefined,
      status: disabledByAdmin ? 'disabled by admin' : (status ?? (enabled ? 'enabled' : 'disabled')),
      detail: detail || undefined,
    });
  }

  return servers;
}

export async function listMcpServers(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<ListMcpServersResult> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const res = await exec([bin, 'mcp', 'list'], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  if (res.exitCode !== 0) {
    return {
      ok: false,
      servers: [],
      rawOutput: res.stdout,
      error: res.stderr.trim() || res.stdout.trim() || `agy mcp list exited with code ${res.exitCode}`,
    };
  }

  return {
    ok: true,
    servers: parseMcpListOutput(res.stdout),
    rawOutput: res.stdout,
  };
}

export async function setMcpServerEnabled(
  agyBin: string | undefined,
  name: string,
  enabled: boolean,
  options: EcosystemCliOptions = {},
): Promise<EcosystemActionResult> {
  const trimmedName = name.trim();
  if (!trimmedName) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'MCP server name is required',
      error: 'MCP server name is required',
    };
  }
  const invalidName = validateMcpServerNameFailure(name);
  if (invalidName) {
    return invalidName;
  }
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const sub = enabled ? 'enable' : 'disable';
  const res = await exec([bin, 'mcp', sub, trimmedName], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    error:
      res.exitCode === 0
        ? undefined
        : res.stderr.trim() || res.stdout.trim() || `agy mcp ${sub} failed (${res.exitCode})`,
  };
}

export async function addMcpServer(
  agyBin: string | undefined,
  input: AddMcpServerInput,
  options: EcosystemCliOptions = {},
): Promise<EcosystemActionResult> {
  const name = input.name.trim();
  const commandOrUrl = input.commandOrUrl.trim();
  if (!name || !commandOrUrl) {
    const error = 'MCP server name and commandOrUrl are required';
    return { ok: false, exitCode: 1, stdout: '', stderr: error, error };
  }
  const invalidName = validateMcpServerNameFailure(input.name);
  if (invalidName) {
    return invalidName;
  }

  const bin = resolveBin(agyBin);
  // Flags MUST come before <name> per `agy mcp add --help`
  const cmd: string[] = [bin, 'mcp', 'add'];
  if (input.type) {
    cmd.push('--type', input.type);
  }
  if (input.env) {
    if (Array.isArray(input.env)) {
      for (const pair of input.env) {
        if (pair.trim()) cmd.push('--env', pair.trim());
      }
    } else {
      for (const [k, v] of Object.entries(input.env)) {
        if (k.trim()) cmd.push('--env', `${k.trim()}=${v}`);
      }
    }
  }
  if (input.headers) {
    if (Array.isArray(input.headers)) {
      for (const h of input.headers) {
        if (h.trim()) cmd.push('--header', h.trim());
      }
    } else {
      for (const [k, v] of Object.entries(input.headers)) {
        if (k.trim()) cmd.push('--header', `${k.trim()}: ${v}`);
      }
    }
  }

  cmd.push(name);
  const args = input.args ?? [];
  const needsDoubleDash =
    commandOrUrl.startsWith('-') || args.some((a) => a.startsWith('-'));
  if (needsDoubleDash) {
    cmd.push('--');
  }
  cmd.push(commandOrUrl, ...args);

  const exec = options.execCommand ?? defaultExecCommand;
  const res = await exec(cmd, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    error:
      res.exitCode === 0
        ? undefined
        : res.stderr.trim() || res.stdout.trim() || `agy mcp add failed (${res.exitCode})`,
  };
}

export async function removeMcpServer(
  agyBin: string | undefined,
  name: string,
  options: EcosystemCliOptions = {},
): Promise<EcosystemActionResult> {
  const trimmedName = name.trim();
  if (!trimmedName) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'MCP server name is required',
      error: 'MCP server name is required',
    };
  }
  const invalidName = validateMcpServerNameFailure(name);
  if (invalidName) {
    return invalidName;
  }
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const res = await exec([bin, 'mcp', 'remove', trimmedName], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    error:
      res.exitCode === 0
        ? undefined
        : res.stderr.trim() || res.stdout.trim() || `agy mcp remove failed (${res.exitCode})`,
  };
}

// ---------------------------------------------------------------------------
// Plugins (`agy plugin list --json` / `enable` / `disable`)
// ---------------------------------------------------------------------------

export interface PluginItem {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly enabled: boolean;
  readonly needsReview?: boolean;
  readonly source?: string;
  readonly path?: string;
}

export interface ListPluginsResult {
  readonly ok: boolean;
  readonly plugins: PluginItem[];
  readonly rawOutput: string;
  readonly error?: string;
}

function normalizePluginEntry(entry: unknown, fallbackName = ''): PluginItem | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return null;
  }
  const rec = entry as Record<string, unknown>;
  const name =
    (typeof rec['name'] === 'string' && rec['name'].trim()) ||
    (typeof rec['id'] === 'string' && rec['id'].trim()) ||
    fallbackName;
  if (!name) return null;

  const needsReview =
    rec['needsReview'] === true ||
    rec['needs_review'] === true ||
    (typeof rec['status'] === 'string' && /\bneeds[\s_-]*review\b/i.test(rec['status']));

  let enabled = !needsReview;
  if (typeof rec['enabled'] === 'boolean') {
    enabled = rec['enabled'];
  } else if (typeof rec['disabled'] === 'boolean') {
    enabled = !rec['disabled'];
  } else if (typeof rec['status'] === 'string') {
    enabled = !/disabled|off|inactive|needs[\s_-]*review/i.test(rec['status']);
  }

  const version = typeof rec['version'] === 'string' ? rec['version'].trim() || undefined : undefined;
  const description =
    typeof rec['description'] === 'string' ? rec['description'].trim() || undefined : undefined;
  const source =
    typeof rec['source'] === 'string'
      ? rec['source'].trim() || undefined
      : typeof rec['marketplace'] === 'string'
        ? rec['marketplace'].trim() || undefined
        : undefined;
  const path =
    typeof rec['path'] === 'string'
      ? rec['path'].trim() || undefined
      : typeof rec['dir'] === 'string'
        ? rec['dir'].trim() || undefined
        : undefined;

  return {
    name,
    version,
    description,
    enabled,
    ...(needsReview ? { needsReview: true } : {}),
    source,
    path,
  };
}

export function parsePluginsJsonOutput(stdout: string): PluginItem[] {
  const clean = stripAnsi(stdout).trim();
  if (clean.length === 0) return [];
  const parsed: unknown = JSON.parse(clean);
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) => normalizePluginEntry(item))
      .filter((item): item is PluginItem => item !== null);
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec['plugins'])) {
      return rec['plugins']
        .map((item) => normalizePluginEntry(item))
        .filter((item): item is PluginItem => item !== null);
    }
    const items: PluginItem[] = [];
    for (const [k, v] of Object.entries(rec)) {
      const normalized = normalizePluginEntry(v, k);
      if (normalized) items.push(normalized);
    }
    return items;
  }
  return [];
}

export async function listPlugins(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<ListPluginsResult> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const res = await exec([bin, 'plugin', 'list', '--json'], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  if (res.exitCode !== 0) {
    return {
      ok: false,
      plugins: [],
      rawOutput: res.stdout,
      error:
        res.stderr.trim() ||
        res.stdout.trim() ||
        `agy plugin list --json exited with code ${res.exitCode}`,
    };
  }

  try {
    return {
      ok: true,
      plugins: parsePluginsJsonOutput(res.stdout),
      rawOutput: res.stdout,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      plugins: [],
      rawOutput: res.stdout,
      error: `Failed to parse agy plugin list --json: ${message}`,
    };
  }
}

export function resolvePluginTargetId(
  plugin: Pick<PluginItem, 'name' | 'source'>,
  allPlugins: readonly Pick<PluginItem, 'name' | 'source'>[],
): string {
  const lowerName = plugin.name.toLowerCase();
  const duplicateCount = allPlugins.reduce(
    (cnt, item) => (item.name.toLowerCase() === lowerName ? cnt + 1 : cnt),
    0,
  );
  const source = plugin.source?.trim();
  if (duplicateCount > 1 && source && !plugin.name.includes('@')) {
    return `${plugin.name}@${source}`;
  }
  return plugin.name;
}

export async function setPluginEnabled(
  agyBin: string | undefined,
  name: string,
  enabled: boolean,
  options: EcosystemCliOptions = {},
): Promise<EcosystemActionResult> {
  const trimmedName = name.trim();
  if (!trimmedName) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: 'Plugin name is required',
      error: 'Plugin name is required',
    };
  }
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const sub = enabled ? 'enable' : 'disable';
  const res = await exec([bin, 'plugin', sub, trimmedName], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  return {
    ok: res.exitCode === 0,
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    error:
      res.exitCode === 0
        ? undefined
        : res.stderr.trim() || res.stdout.trim() || `agy plugin ${sub} failed (${res.exitCode})`,
  };
}

// ---------------------------------------------------------------------------
// Agents (`agy agent`)
// ---------------------------------------------------------------------------

export interface AgentItem {
  readonly name: string;
  readonly description?: string;
  readonly source?: string;
  readonly detail?: string;
}

export interface ListAgentsResult {
  readonly ok: boolean;
  readonly agents: AgentItem[];
  readonly rawOutput: string;
  readonly error?: string;
}

export function parseAgentsOutput(stdout: string): AgentItem[] {
  const clean = stripAnsi(stdout).trim();
  if (clean.length === 0 || /^no (custom )?agents/i.test(clean)) {
    return [];
  }

  if (clean.startsWith('[') || clean.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(clean);
      const list = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { agents?: unknown }).agents)
          ? ((parsed as { agents: unknown[] }).agents)
          : null;
      if (list) {
        const out: AgentItem[] = [];
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) {
            out.push({ name: item.trim() });
          } else if (typeof item === 'object' && item !== null) {
            const rec = item as Record<string, unknown>;
            const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
            if (!name) continue;
            out.push({
              name,
              description:
                typeof rec['description'] === 'string' ? rec['description'].trim() : undefined,
              source: typeof rec['source'] === 'string' ? rec['source'].trim() : undefined,
              detail: typeof rec['path'] === 'string' ? rec['path'].trim() : undefined,
            });
          }
        }
        return out;
      }
    } catch {
      // Fall through to text parser
    }
  }

  const agents: AgentItem[] = [];
  const seen = new Set<string>();
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^[-─═]+$/.test(line)) continue;
    if (/^(available agents|agents):?$/i.test(line)) continue;
    if (/^name\s+description/i.test(line)) continue;

    const withoutBullet = line.replace(/^[-*•]\s+/, '').trim();
    let name = '';
    let description: string | undefined;
    let source: string | undefined;

    const cols = withoutBullet.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      name = cols[0]!;
      description = cols.slice(1).join(' · ');
    } else {
      const sepMatch = /^([A-Za-z0-9._/@-]+)(?:\s+\(([^)]+)\))?\s*(?:[:—–-]\s*(.*))?$/.exec(
        withoutBullet,
      );
      if (sepMatch) {
        name = sepMatch[1]!;
        source = sepMatch[2]?.trim() || undefined;
        description = sepMatch[3]?.trim() || undefined;
      } else {
        name = withoutBullet;
      }
    }

    if (!name || !isSafeMcpServerName(name) || seen.has(name)) continue;
    seen.add(name);
    agents.push({ name, description, source });
  }

  return agents;
}

export async function listAgents(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<ListAgentsResult> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const res = await exec([bin, 'agent'], {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });

  if (res.exitCode !== 0) {
    return {
      ok: false,
      agents: [],
      rawOutput: res.stdout,
      error: res.stderr.trim() || res.stdout.trim() || `agy agent exited with code ${res.exitCode}`,
    };
  }

  return {
    ok: true,
    agents: parseAgentsOutput(res.stdout),
    rawOutput: res.stdout,
  };
}

// ---------------------------------------------------------------------------
// Usage Quota (`agy -p /usage`)
// ---------------------------------------------------------------------------

export interface UsageQuotaBucket {
  readonly id?: string;
  readonly name: string;
  readonly window?: 'weekly' | '5h' | (string & {});
  readonly description?: string;
  /** Remaining quota fraction clamped to `[0, 1]`, or `undefined` when unavailable. */
  readonly remainingFraction?: number;
  /** Remaining percentage rounded to 2 decimal places in `[0, 100]`, or `undefined` when unavailable. */
  readonly remainingPercent?: number;
  /** Remaining discrete usage count (e.g. from `remaining_amount` / `"<N> remaining"`), when count-based. */
  readonly remainingAmount?: number;
  /** Raw reset timestamp string (omitted for epoch-zero / unset sentinel values). */
  readonly resetTime?: string;
  /** Parsed reset epoch ms when valid and after 1970-01-01. */
  readonly resetAtMs?: number;
}

export interface UsageQuotaGroup {
  readonly name: string;
  readonly description?: string;
  readonly buckets: readonly UsageQuotaBucket[];
}

export interface UsageQuotaSnapshot {
  readonly description?: string;
  readonly groups: readonly UsageQuotaGroup[];
  readonly fetchedAt: number;
}

export interface FetchUsageQuotaResult {
  readonly ok: boolean;
  readonly quota: UsageQuotaSnapshot | null;
  readonly rawOutput: string;
  readonly error?: string;
}

const DEFAULT_USAGE_TIMEOUT_MS = 10_000;
const DEFAULT_USAGE_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 3_000;

/**
 * Exact `a.b.c >= 1.6.1` check aligned with Tern `agy/quota.rs::supports`.
 */
export function supportsAgyUsageJson(version?: string): boolean {
  if (!version) return false;
  const cleaned = version.trim().replace(/^v/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(cleaned);
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (major !== 1) return major > 1;
  if (minor !== 6) return minor > 6;
  return patch >= 1;
}

/**
 * Converts an ACP `quota/status` / `quota/status_update` snapshot into `UsageQuotaSnapshot`.
 */
export function convertAcpQuotaStatusToSnapshot(
  status: AcpQuotaStatus,
  nowMs = Date.now(),
): UsageQuotaSnapshot | null {
  const groups: UsageQuotaGroup[] = [];
  for (const pool of status.pools) {
    const buckets: UsageQuotaBucket[] = [];
    for (const meter of pool.meters) {
      let remainingFraction: number | undefined;
      let remainingPercent: number | undefined;
      if (typeof meter.usedPercent === 'number' && Number.isFinite(meter.usedPercent)) {
        remainingFraction = clampQuotaFraction(1 - meter.usedPercent / 100);
        remainingPercent = Math.round(remainingFraction * 10_000) / 100;
      }
      if (remainingFraction === undefined) continue;
      const winRaw = meter.window?.trim();
      const windowKind =
        winRaw === 'PT5H'
          ? '5h'
          : winRaw === 'P7D'
            ? '7d'
            : winRaw === 'weekly'
              ? '7d'
              : winRaw ?? inferQuotaWindow(meter.label ?? meter.meterId ?? '');
      const rawReset =
        typeof meter.resetsAt === 'number' && Number.isFinite(meter.resetsAt)
          ? new Date(meter.resetsAt * 1000).toISOString()
          : typeof meter.resetsAt === 'string'
            ? meter.resetsAt
            : undefined;
      const { resetTime, resetAtMs } = parseQuotaResetTime(rawReset);
      const bucketName = meter.label ?? meter.meterId ?? windowKind ?? 'Quota';
      buckets.push({
        ...(meter.meterId ? { id: meter.meterId } : {}),
        name: bucketName,
        ...(windowKind ? { window: windowKind } : {}),
        remainingFraction,
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(resetTime !== undefined ? { resetTime } : {}),
        ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name: pool.label ?? pool.poolId ?? 'Plan usage',
        buckets,
      });
    }
  }
  return groups.length > 0 ? { groups, fetchedAt: nowMs } : null;
}

/**
 * Extracts a semver-like `agy` version string from `agy --version` stdout.
 */
export function parseAgyVersionOutput(stdout: string): string | undefined {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return undefined;
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(clean);
  return match?.[1];
}

/**
 * Quickly probes `agy --version` during CLI startup so the welcome screen can
 * display the installed `agy` version immediately before ACP finishes booting.
 */
export async function probeAgyVersion(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<string | undefined> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS;
  try {
    const res = await exec([bin, '--version'], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs,
    });
    if (res.exitCode !== 0) return undefined;
    return parseAgyVersionOutput(res.stdout);
  } catch {
    return undefined;
  }
}

export interface ResolveAgyLoginArgsOptions {
  readonly noBrowser?: boolean;
}

/**
 * Resolves the CLI arguments to sign in with `agy`:
 * - `agy >= 1.5.28`: top-level `agy login [--no-browser]`
 * - older `agy` versions: `agy acp --login`
 */
export function resolveAgyLoginArgs(
  agentVersion?: string,
  options: ResolveAgyLoginArgsOptions = {},
): string[] {
  if (isSemverAtLeast(agentVersion, 1, 5, 28)) {
    return options.noBrowser ? ['login', '--no-browser'] : ['login'];
  }
  return ['acp', '--login'];
}

export interface AgyAuthStatusResult {
  readonly supported: boolean;
  readonly signedIn?: boolean;
  readonly exitCode: number;
  readonly error?: string;
}

/**
 * Checks authentication status via `agy login --status` (introduced in `agy 1.5.28`).
 * Exit code `0` indicates signed in; `1` indicates signed out; unsupported subcommand
 * returns `supported: false`.
 */
export async function checkAgyAuthStatus(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<AgyAuthStatusResult> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const timeoutMs = options.timeoutMs ?? 5_000;
  try {
    const res = await exec([bin, 'login', '--status'], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs,
    });
    if (res.exitCode === 0) {
      return { supported: true, signedIn: true, exitCode: 0 };
    }
    const combined = `${res.stderr}\n${res.stdout}`;
    if (UNSUPPORTED_USAGE_SUBCMD_RE.test(combined) || res.exitCode === 127) {
      return {
        supported: false,
        exitCode: res.exitCode,
        error: res.stderr.trim() || res.stdout.trim() || undefined,
      };
    }
    if (res.exitCode === 1) {
      return { supported: true, signedIn: false, exitCode: 1 };
    }
    return {
      supported: true,
      exitCode: res.exitCode,
      error: res.stderr.trim() || res.stdout.trim() || `agy login --status exited with code ${res.exitCode}`,
    };
  } catch (err) {
    return {
      supported: false,
      exitCode: 1,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isUnambiguousResetTimestamp(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
    return true;
  }
  if (/(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT))$/i.test(value)) {
    return true;
  }
  return /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
}

function parseQuotaResetTime(raw: string | undefined): {
  readonly resetTime?: string;
  readonly resetAtMs?: number;
} {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith('1970-01-01')) {
    return {};
  }
  if (!isUnambiguousResetTimestamp(trimmed)) {
    return { resetTime: trimmed };
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    if (parsedMs <= 86_400_000) {
      return {};
    }
    return { resetTime: trimmed, resetAtMs: parsedMs };
  }
  return { resetTime: trimmed };
}

function inferQuotaWindow(name: string): 'weekly' | '5h' | undefined {
  if (/weekly/i.test(name)) return 'weekly';
  if (/five\s*hour|5[\s-]*h/i.test(name)) return '5h';
  return undefined;
}

function parseQuotaPercentToken(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*%$/.exec(raw.trim());
  if (!match?.[1]) return null;
  const pct = Number(match[1]);
  return Number.isFinite(pct) ? pct : null;
}

function parseQuotaRemainingAmountToken(raw: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s+remaining$/i.exec(raw.trim());
  if (!match?.[1]) return null;
  const amt = Number(match[1]);
  return Number.isFinite(amt) && amt >= 0 ? amt : null;
}

export function formatQuotaRemainingAmount(
  amount: number,
  locale: 'en' | 'zh-CN' = 'en',
): string {
  const formatted = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  return locale === 'zh-CN' ? `剩余 ${formatted}` : `${formatted} remaining`;
}

function isQuotaUnavailableToken(raw: string): boolean {
  return /^(?:quota\s+info\s+unavailable|unavailable|n\/a|unknown|—|-)$/i.test(raw.trim());
}

function clampQuotaFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.min(1, Math.max(0, fraction));
}

function parseUsageQuotaTextLines(text: string, nowMs: number): UsageQuotaSnapshot | null {
  const clean = stripAnsi(text).trim();
  if (!clean) return null;

  const groupOrder: string[] = [];
  const bucketsByGroup = new Map<string, UsageQuotaBucket[]>();

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^quota:?$/i.test(line) || /^[-─═]+$/.test(line)) {
      continue;
    }

    let groupName = '';
    let bucketName = '';
    let pct: number | null = null;
    let remainingAmount: number | null = null;
    let isUnavailable = false;
    let resetRaw: string | undefined;

    if (line.includes('\t')) {
      const cols = line.split('\t').map((c) => c.trim());
      if (cols.length >= 3) {
        groupName = cols[0] ?? '';
        bucketName = cols[1] ?? '';
        const token = cols[2] ?? '';
        pct = parseQuotaPercentToken(token);
        if (pct === null) {
          remainingAmount = parseQuotaRemainingAmountToken(token);
        }
        if (pct === null && remainingAmount === null && isQuotaUnavailableToken(token)) {
          isUnavailable = true;
        }
        resetRaw = cols.slice(3).join(' ').trim() || undefined;
      }
    } else {
      const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
      if (cols.length >= 3) {
        groupName = cols[0] ?? '';
        bucketName = cols[1] ?? '';
        const token = cols[2] ?? '';
        pct = parseQuotaPercentToken(token);
        if (pct === null) {
          remainingAmount = parseQuotaRemainingAmountToken(token);
        }
        if (pct === null && remainingAmount === null && isQuotaUnavailableToken(token)) {
          isUnavailable = true;
        }
        resetRaw = cols.slice(3).join(' ').trim() || undefined;
      } else {
        const inlineMatch = /^(.+?)\s{2,}(.+?)\s+(\d+(?:\.\d+)?%)(?:\s+(.+))?$/.exec(line);
        if (inlineMatch) {
          groupName = inlineMatch[1]!.trim();
          bucketName = inlineMatch[2]!.trim();
          pct = parseQuotaPercentToken(inlineMatch[3]!);
          resetRaw = inlineMatch[4]?.trim() || undefined;
        } else {
          const amountMatch =
            /^(.+?)\s{2,}(.+?)\s+(\d+(?:\.\d+)?\s+remaining)(?:\s+(.+))?$/i.exec(line);
          if (amountMatch) {
            groupName = amountMatch[1]!.trim();
            bucketName = amountMatch[2]!.trim();
            remainingAmount = parseQuotaRemainingAmountToken(amountMatch[3]!);
            resetRaw = amountMatch[4]?.trim() || undefined;
          } else {
            const unavailableMatch =
              /^(.+?)\s{2,}(.+?)\s+(quota\s+info\s+unavailable)(?:\s+(.+))?$/i.exec(line);
            if (unavailableMatch) {
              groupName = unavailableMatch[1]!.trim();
              bucketName = unavailableMatch[2]!.trim();
              isUnavailable = true;
              resetRaw = unavailableMatch[4]?.trim() || undefined;
            }
          }
        }
      }
    }

    if (!groupName || !bucketName || (pct === null && remainingAmount === null && !isUnavailable)) {
      continue;
    }

    const remainingFraction = pct !== null ? clampQuotaFraction(pct / 100) : undefined;
    const remainingPercent =
      remainingFraction !== undefined ? Math.round(remainingFraction * 10_000) / 100 : undefined;
    const windowKind = inferQuotaWindow(bucketName);
    const { resetTime, resetAtMs } = parseQuotaResetTime(resetRaw);

    let list = bucketsByGroup.get(groupName);
    if (!list) {
      list = [];
      bucketsByGroup.set(groupName, list);
      groupOrder.push(groupName);
    }
    list.push({
      name: bucketName,
      ...(windowKind ? { window: windowKind } : {}),
      ...(remainingFraction !== undefined ? { remainingFraction } : {}),
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(remainingAmount !== null ? { remainingAmount } : {}),
      ...(resetTime !== undefined ? { resetTime } : {}),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    });
  }

  if (groupOrder.length === 0) return null;
  const groups: UsageQuotaGroup[] = groupOrder.map((name) => ({
    name,
    buckets: bucketsByGroup.get(name) ?? [],
  }));
  return { groups, fetchedAt: nowMs };
}

function parseUsageQuotaGroupObject(raw: unknown): UsageQuotaGroup | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!name) return null;

  const description =
    typeof rec['description'] === 'string' && rec['description'].trim()
      ? rec['description'].trim()
      : undefined;
  const rawBuckets = Array.isArray(rec['buckets']) ? rec['buckets'] : [];
  const buckets: UsageQuotaBucket[] = [];

  for (const item of rawBuckets) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const b = item as Record<string, unknown>;
    const bucketName = typeof b['name'] === 'string' ? b['name'].trim() : '';
    const fracRaw = b['remaining_fraction'] ?? b['remainingFraction'];
    const amtRaw = b['remaining_amount'] ?? b['remainingAmount'];
    if (!bucketName) continue;

    let remainingFraction: number | undefined;
    let remainingPercent: number | undefined;
    if (typeof fracRaw === 'number' && Number.isFinite(fracRaw)) {
      remainingFraction = clampQuotaFraction(fracRaw);
      remainingPercent = Math.round(remainingFraction * 10_000) / 100;
    } else if (fracRaw !== undefined && fracRaw !== null) {
      continue;
    }

    let remainingAmount: number | undefined;
    if (typeof amtRaw === 'number' && Number.isFinite(amtRaw) && amtRaw >= 0) {
      remainingAmount = amtRaw;
    } else if (amtRaw !== undefined && amtRaw !== null && remainingFraction === undefined) {
      continue;
    }

    const id = typeof b['id'] === 'string' && b['id'].trim() ? b['id'].trim() : undefined;
    const windowRaw = typeof b['window'] === 'string' && b['window'].trim() ? b['window'].trim() : undefined;
    const windowKind = windowRaw ?? inferQuotaWindow(bucketName);
    const bucketDesc =
      typeof b['description'] === 'string' && b['description'].trim()
        ? b['description'].trim()
        : undefined;
    const rawReset =
      typeof b['reset_time'] === 'string'
        ? b['reset_time']
        : typeof b['resetTime'] === 'string'
          ? b['resetTime']
          : undefined;
    const { resetTime, resetAtMs } = parseQuotaResetTime(rawReset);

    buckets.push({
      ...(id ? { id } : {}),
      name: bucketName,
      ...(windowKind ? { window: windowKind } : {}),
      ...(bucketDesc ? { description: bucketDesc } : {}),
      ...(remainingFraction !== undefined ? { remainingFraction } : {}),
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(remainingAmount !== undefined ? { remainingAmount } : {}),
      ...(resetTime !== undefined ? { resetTime } : {}),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    });
  }

  if (buckets.length === 0 && !description) return null;
  return {
    name,
    ...(description ? { description } : {}),
    buckets,
  };
}

function extractJsonCandidateObject(clean: string): Record<string, unknown> | null {
  let jsonCandidate = clean;
  if (!clean.startsWith('{')) {
    const jsonLine = clean
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('{') && l.endsWith('}'));
    if (jsonLine) {
      jsonCandidate = jsonLine;
    }
  }
  if (!jsonCandidate.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(jsonCandidate);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not a valid JSON object
  }
  return null;
}

function pickFirstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string') {
      const cleaned = sanitizeCliText(val).trim();
      if (cleaned) return cleaned;
    }
  }
  return undefined;
}

function formatBoundedFailureText(raw: string): string | undefined {
  const cleaned = sanitizeCliText(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(/^Eligibility check failed:\s*PERMISSION_DENIED\s*\(code\s*403\):\s*/i, '')
    .trim();
  if (!cleaned || cleaned === '{}' || cleaned === '[]') {
    return undefined;
  }
  return cleaned.length > 600 ? `${cleaned.slice(0, 599)}…` : cleaned;
}

function extractUsageFailureMessage(stdout: string, stderr: string, exitCode: number): string | undefined {
  const cleanStderr = exitCode !== 0 ? formatBoundedFailureText(stderr) : undefined;
  const cleanStdout = sanitizeCliText(stdout).trim();

  if (cleanStdout) {
    const rec = extractJsonCandidateObject(cleanStdout);
    if (rec) {
      const topErr = rec['error'];
      const topErrMsg =
        typeof topErr === 'object' && topErr !== null && !Array.isArray(topErr)
          ? (topErr as Record<string, unknown>)['message']
          : topErr;
      const command =
        typeof rec['command'] === 'object' && rec['command'] !== null && !Array.isArray(rec['command'])
          ? (rec['command'] as Record<string, unknown>)
          : undefined;
      const data =
        command && typeof command['data'] === 'object' && command['data'] !== null && !Array.isArray(command['data'])
          ? (command['data'] as Record<string, unknown>)
          : undefined;
      const extracted = pickFirstNonEmptyString([
        topErrMsg,
        rec['message'],
        command?.['error'],
        command?.['message'],
        data?.['eligibilityMessage'],
        data?.['eligibility_message'],
        data?.['error'],
        data?.['message'],
        rec['response'],
      ]);
      if (extracted) {
        return formatBoundedFailureText(extracted);
      }
      return cleanStderr;
    }

    const plain = formatBoundedFailureText(cleanStdout);
    if (plain && cleanStderr && !plain.includes(cleanStderr)) {
      return `${cleanStderr}\n${plain}`;
    }
    return cleanStderr ?? plain;
  }

  return cleanStderr;
}

/**
 * Parses stdout from `agy -p /usage --output-format json` or plain-text `agy -p /usage`.
 */
export function parseUsageQuotaOutput(
  stdout: string,
  nowMs = Date.now(),
): UsageQuotaSnapshot | null {
  const clean = stripAnsi(stdout).trim();
  if (!clean) return null;

  const rec = extractJsonCandidateObject(clean);
  if (rec) {
    if (typeof rec['status'] === 'string' && rec['status'] !== 'SUCCESS') {
      return null;
    }
    const command = rec['command'];
    if (
      typeof command === 'object' &&
      command !== null &&
      !Array.isArray(command) &&
      typeof (command as Record<string, unknown>)['name'] === 'string' &&
      (command as Record<string, unknown>)['name'] !== 'usage'
    ) {
      return null;
    }
    const data =
      typeof command === 'object' && command !== null && !Array.isArray(command)
        ? (command as Record<string, unknown>)['data']
        : undefined;
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const dataRec = data as Record<string, unknown>;
      const description =
        typeof dataRec['description'] === 'string' && dataRec['description'].trim()
          ? dataRec['description'].trim()
          : undefined;
      const rawGroups = Array.isArray(dataRec['groups']) ? dataRec['groups'] : [];
      const groups = rawGroups
        .map((g) => parseUsageQuotaGroupObject(g))
        .filter((g): g is UsageQuotaGroup => g !== null);
      if (groups.length > 0) {
        return {
          ...(description ? { description } : {}),
          groups,
          fetchedAt: nowMs,
        };
      }
      if (description) {
        return {
          description,
          groups: [{ name: 'Plan Quota', description, buckets: [] }],
          fetchedAt: nowMs,
        };
      }
    }
    if (typeof rec['response'] === 'string' && rec['response'].trim()) {
      return parseUsageQuotaTextLines(rec['response'], nowMs);
    }
    return null;
  }

  return parseUsageQuotaTextLines(clean, nowMs);
}

/**
 * Formats a quota bucket reset timestamp into a concise countdown matching `agy 1.5.17`
 * (e.g. `in 5d 11h 12m`, `in 2h 49m`, `in 15m`, or `Full`).
 */
export function formatQuotaResetCountdown(
  bucket: Pick<UsageQuotaBucket, 'remainingPercent' | 'resetTime' | 'resetAtMs'>,
  nowMs = Date.now(),
): string {
  const isFull = (bucket.remainingPercent ?? -1) >= 100;
  if (bucket.resetAtMs === undefined && !bucket.resetTime) {
    return isFull ? 'Full' : '—';
  }
  if (bucket.resetAtMs !== undefined) {
    const diffMs = bucket.resetAtMs - nowMs;
    if (diffMs <= 0) {
      return isFull ? 'Full' : 'Refreshing soon';
    }
    const totalMin = Math.ceil(diffMs / 60_000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days > 0) {
      return `in ${days}d ${hours}h ${mins}m`;
    }
    if (hours > 0) {
      return `in ${hours}h ${mins}m`;
    }
    return `in ${Math.max(1, mins)}m`;
  }
  return bucket.resetTime ?? '—';
}

/**
 * Formats a quota remaining fraction into a 2-decimal percentage string (e.g. `87.08%`).
 */
export function formatQuotaPercent(remainingFraction: number): string {
  return `${(clampQuotaFraction(remainingFraction) * 100).toFixed(2)}%`;
}

function padTwoDigits(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a quota reset epoch timestamp into compact local wall-clock time
 * (`Today HH:MM`, `MM-DD HH:MM`, or `YYYY-MM-DD HH:MM` across years).
 */
export function formatQuotaResetClock(resetAtMs: number, nowMs = Date.now()): string {
  const resetDate = new Date(resetAtMs);
  const nowDate = new Date(nowMs);
  const hhmm = `${padTwoDigits(resetDate.getHours())}:${padTwoDigits(resetDate.getMinutes())}`;
  const sameYear = resetDate.getFullYear() === nowDate.getFullYear();
  if (!sameYear) {
    return `${resetDate.getFullYear()}-${padTwoDigits(resetDate.getMonth() + 1)}-${padTwoDigits(resetDate.getDate())} ${hhmm}`;
  }
  const sameDay =
    resetDate.getMonth() === nowDate.getMonth() &&
    resetDate.getDate() === nowDate.getDate();
  if (sameDay) {
    return `Today ${hhmm}`;
  }
  return `${padTwoDigits(resetDate.getMonth() + 1)}-${padTwoDigits(resetDate.getDate())} ${hhmm}`;
}

export interface QuotaResetDisplay {
  readonly kind: 'scheduled' | 'refreshing' | 'full' | 'raw' | 'unknown';
  readonly countdown?: string;
  readonly localTime?: string;
  readonly text: string;
}

/**
 * Formats a quota bucket's reset state with both relative countdown and local wall-clock time.
 */
export function formatQuotaResetDisplay(
  bucket: Pick<UsageQuotaBucket, 'remainingPercent' | 'resetTime' | 'resetAtMs'>,
  nowMs = Date.now(),
): QuotaResetDisplay {
  const isFull = (bucket.remainingPercent ?? -1) >= 100;
  if (bucket.resetAtMs !== undefined) {
    const diffMs = bucket.resetAtMs - nowMs;
    if (diffMs <= 0) {
      return isFull
        ? { kind: 'full', text: 'Full' }
        : { kind: 'refreshing', text: 'Refreshing soon' };
    }
    const countdown = formatQuotaResetCountdown(bucket, nowMs);
    const localTime = formatQuotaResetClock(bucket.resetAtMs, nowMs);
    return {
      kind: 'scheduled',
      countdown,
      localTime,
      text: `Resets ${countdown} · ${localTime}`,
    };
  }
  if (bucket.resetTime) {
    return {
      kind: 'raw',
      localTime: bucket.resetTime,
      text: `Resets ${bucket.resetTime}`,
    };
  }
  if (isFull) {
    return { kind: 'full', text: 'Full' };
  }
  return { kind: 'unknown', text: '—' };
}

const UNSUPPORTED_USAGE_SUBCMD_RE =
  /unknown command|unknown flag|flag provided but not defined|unrecognized|not a valid/i;
const UNSUPPORTED_OUTPUT_FORMAT_RE =
  /output-format|unknown flag|flag provided but not defined/i;

/**
 * Fetches model quota windows by invoking `agy usage --json` (agy 1.5.22+)
 * with automatic fallback to `agy -p /usage --output-format json` and plain `agy -p /usage`.
 */
export async function fetchUsageQuota(
  agyBin?: string,
  options: EcosystemCliOptions = {},
): Promise<FetchUsageQuotaResult> {
  const exec = options.execCommand ?? defaultExecCommand;
  const bin = resolveBin(agyBin);
  const timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
  const hardenedEnv: Record<string, string | undefined> = {
    ...process.env,
    ...options.env,
    BROWSER: 'false',
    AGY_CLI_DISABLE_AUTO_UPDATE:
      options.env?.AGY_CLI_DISABLE_AUTO_UPDATE ??
      process.env.AGY_CLI_DISABLE_AUTO_UPDATE ??
      '1',
  };
  delete hardenedEnv['DISPLAY'];
  delete hardenedEnv['WAYLAND_DISPLAY'];
  const execOpts: ExecCommandOptions = {
    cwd: options.cwd,
    env: hardenedEnv,
    timeoutMs,
    maxOutputBytes: DEFAULT_USAGE_MAX_OUTPUT_BYTES,
    processGroup: true,
  };

  let res = await exec([bin, 'usage', '--json'], execOpts);
  if (
    res.exitCode !== 0 &&
    UNSUPPORTED_USAGE_SUBCMD_RE.test(`${res.stderr}\n${res.stdout}`)
  ) {
    res = await exec([bin, '-p', '/usage', '--output-format', 'json'], execOpts);
    if (
      res.exitCode !== 0 &&
      UNSUPPORTED_OUTPUT_FORMAT_RE.test(`${res.stderr}\n${res.stdout}`)
    ) {
      res = await exec([bin, '-p', '/usage'], execOpts);
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      quota: null,
      rawOutput: res.stdout,
      error:
        extractUsageFailureMessage(res.stdout, res.stderr, res.exitCode) ||
        `agy usage exited with code ${res.exitCode}`,
    };
  }

  const quota = parseUsageQuotaOutput(res.stdout);
  if (!quota) {
    return {
      ok: false,
      quota: null,
      rawOutput: res.stdout,
      error:
        extractUsageFailureMessage(res.stdout, res.stderr, 0) ||
        'No quota data returned by agy usage',
    };
  }

  return {
    ok: true,
    quota,
    rawOutput: res.stdout,
  };
}

// ---------------------------------------------------------------------------
// Local & ACP Skills (`scanLocalSkills`)
// ---------------------------------------------------------------------------

export type SkillSource = 'workspace' | 'global' | 'acp';

export interface SkillItem {
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
  readonly filePath?: string;
  readonly content?: string;
  readonly preview?: string;
  readonly inputHint?: string;
}

export interface ScanLocalSkillsOptions {
  readonly homedir?: string;
  readonly maxPreviewChars?: number;
  readonly workspaceSkillsDir?: string;
  readonly globalSkillsDir?: string;
  readonly agentsGlobalSkillsDir?: string;
}

interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseSkillMarkdown(rawText: string): ParsedSkillFrontmatter {
  const normalized = rawText.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { body: normalized.trim() };
  }

  const headerBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '').trim();
  let name: string | undefined;
  let description: string | undefined;

  for (const line of headerBlock.split('\n')) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = unquoteYamlValue(match[2]!);
    if (!val) continue;
    if (key === 'name' && !name) name = val;
    if (key === 'description' && !description) description = val;
  }

  return { name, description, body };
}

function extractFirstSummaryLine(body: string): string {
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('```')) continue;
    return line.length > 140 ? `${line.slice(0, 139)}…` : line;
  }
  return '';
}

interface ParsedSkillSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSkillSemver(raw: string): ParsedSkillSemver | null {
  const match =
    /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : [];
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    prerelease,
  };
}

function compareSkillSemver(a: ParsedSkillSemver, b: ParsedSkillSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = a.prerelease[i]!;
    const idB = b.prerelease[i]!;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * Resolves `SKILL.md` for either a direct skill folder (`<skill>/SKILL.md`) or a
 * versioned skill package (`<package>/stable/SKILL.md`, or highest SemVer subfolder).
 */
async function resolveSkillMarkdown(
  skillDir: string,
): Promise<{ readonly filePath: string; readonly content: string } | null> {
  const directFile = join(skillDir, 'SKILL.md');
  try {
    const content = await readFile(directFile, 'utf8');
    return { filePath: directFile, content };
  } catch {
    // Fall through to versioned `<package>/<version>/SKILL.md` discovery (agy 1.5.21+)
  }

  let subEntries;
  try {
    subEntries = await readdir(skillDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirs = subEntries.filter((sub) => sub.isDirectory() || sub.isSymbolicLink());
  const stableEntry = dirs.find((sub) => sub.name === 'stable');
  if (stableEntry) {
    const stableFile = join(skillDir, stableEntry.name, 'SKILL.md');
    try {
      const content = await readFile(stableFile, 'utf8');
      return { filePath: stableFile, content };
    } catch {
      // Fall back to highest SemVer subfolder if `stable/SKILL.md` is missing
    }
  }

  const versioned = dirs
    .map((sub) => ({ entry: sub, semver: parseSkillSemver(sub.name) }))
    .filter(
      (item): item is { entry: (typeof dirs)[number]; semver: ParsedSkillSemver } =>
        item.semver !== null,
    )
    .sort((a, b) => compareSkillSemver(b.semver, a.semver));

  for (const item of versioned) {
    const candidateFile = join(skillDir, item.entry.name, 'SKILL.md');
    try {
      const content = await readFile(candidateFile, 'utf8');
      return { filePath: candidateFile, content };
    } catch {
      continue;
    }
  }

  return null;
}

async function scanSkillsDirectory(
  rootDir: string,
  source: 'workspace' | 'global',
  maxPreviewChars: number,
): Promise<SkillItem[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: SkillItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const resolved = await resolveSkillMarkdown(join(rootDir, entry.name));
    if (!resolved) continue;

    const { filePath: skillFile, content } = resolved;
    const parsed = parseSkillMarkdown(content);
    const name = parsed.name || entry.name;
    const description = parsed.description || extractFirstSummaryLine(parsed.body) || `${source} skill`;
    const previewSource = parsed.body || content.trim();
    const preview =
      previewSource.length > maxPreviewChars
        ? `${previewSource.slice(0, maxPreviewChars - 1)}…`
        : previewSource;

    results.push({
      name,
      description,
      source,
      filePath: skillFile,
      content,
      preview,
    });
  }

  return results;
}

const SOURCE_PRIORITY: Record<SkillSource, number> = {
  workspace: 0,
  global: 1,
  acp: 2,
};

/**
 * Merges ACP `available_commands_update` commands with read-only local skills from
 * `<cwd>/.agents/skills/<name>/SKILL.md`, `~/.gemini/config/skills/<name>/SKILL.md`,
 * and `~/.agents/skills/<name>/SKILL.md`.
 */
export async function scanLocalSkills(
  cwd: string,
  acpCommands: readonly AvailableCommand[] = [],
  options: ScanLocalSkillsOptions = {},
): Promise<SkillItem[]> {
  const home = options.homedir ?? osHomedir();
  const maxPreviewChars = options.maxPreviewChars ?? 4000;
  const workspaceDir = options.workspaceSkillsDir ?? join(cwd, '.agents', 'skills');
  const globalDir =
    options.globalSkillsDir ?? resolveAgySkillsDir({ homeDir: options.homedir });
  const agentsGlobalDir =
    options.agentsGlobalSkillsDir ??
    (options.globalSkillsDir !== undefined && options.homedir === undefined
      ? undefined
      : join(home, '.agents', 'skills'));

  const [workspaceSkills, globalSkills, agentsGlobalSkills] = await Promise.all([
    scanSkillsDirectory(workspaceDir, 'workspace', maxPreviewChars),
    scanSkillsDirectory(globalDir, 'global', maxPreviewChars),
    agentsGlobalDir
      ? scanSkillsDirectory(agentsGlobalDir, 'global', maxPreviewChars)
      : Promise.resolve([]),
  ]);

  const byName = new Map<string, SkillItem>();

  // Priority: workspace > ~/.gemini/config/skills > ~/.agents/skills > acp
  for (const item of [...workspaceSkills, ...globalSkills, ...agentsGlobalSkills]) {
    const key = item.name.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, item);
    }
  }

  for (const cmd of acpCommands) {
    const rawName = cmd.name?.trim().replace(/^\//, '');
    if (!rawName) continue;
    const key = rawName.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      byName.set(key, {
        ...existing,
        description: existing.description || cmd.description?.trim() || '',
        inputHint: existing.inputHint ?? cmd.input?.hint,
      });
    } else {
      byName.set(key, {
        name: rawName,
        description: cmd.description?.trim() || '',
        source: 'acp',
        inputHint: cmd.input?.hint,
      });
    }
  }

  return Array.from(byName.values()).sort((a, b) => {
    const pa = SOURCE_PRIORITY[a.source];
    const pb = SOURCE_PRIORITY[b.source];
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
}

// ---------------------------------------------------------------------------
// Transcript Markdown Export (`exportTranscriptMarkdown`)
// ---------------------------------------------------------------------------

export interface ExportableAttachment {
  readonly kind: 'image' | 'file' | 'paste';
  readonly name: string;
  readonly path?: string;
}

export interface ExportableUserMessage {
  readonly text: string;
  readonly timestamp?: number;
  readonly timeLabel?: string;
  readonly attachments?: readonly ExportableAttachment[];
}

export interface ExportableThought {
  readonly id: string;
  readonly text: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly tookMs?: number;
}

export interface ExportableToolDiff {
  readonly path: string;
  readonly oldText?: string | null;
  readonly newText?: string;
  readonly patchText?: string;
}

export interface ExportableToolCall {
  readonly toolCallId: string;
  readonly displayName?: string;
  readonly rawName?: string;
  readonly title?: string;
  readonly target?: string;
  readonly status?: string;
  readonly exitCode?: number;
  readonly outputText?: string;
  readonly diffs?: readonly ExportableToolDiff[];
}

export interface ExportableAssistantSegment {
  readonly id: string;
  readonly text: string;
}

export interface ExportableNotice {
  readonly id: string;
  readonly kind?: string;
  readonly level?: string;
  readonly text?: string;
  readonly summaryText?: string;
}

export interface ExportableTimelineRef {
  readonly kind: 'thought' | 'tool' | 'assistant' | 'notice' | 'receipt' | 'sent' | 'irc' | 'ask-fold' | (string & {});
  readonly id: string;
}

export interface ExportableTurn {
  readonly index?: number;
  readonly user?: ExportableUserMessage;
  readonly timeline?: readonly ExportableTimelineRef[];
  readonly thoughts?: readonly ExportableThought[];
  readonly toolCalls?: readonly ExportableToolCall[];
  readonly assistantSegments?: readonly ExportableAssistantSegment[];
  readonly notices?: readonly ExportableNotice[];
  readonly assistantText?: string;
  readonly status?: string;
  readonly errorMessage?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface ExportTranscriptMeta {
  readonly sessionId?: string | null;
  readonly title?: string | null;
  readonly cwd?: string;
  readonly model?: string | null;
  readonly thoughtLevel?: string | null;
  readonly mode?: string | null;
  readonly exportedAt?: Date | string | number;
  readonly dataDir?: string;
}

export interface ExportTranscriptResult {
  readonly path: string;
  readonly markdown: string;
  readonly turnCount: number;
  readonly byteLength: number;
}

function formatExportTimestamp(input?: Date | string | number): string {
  const date =
    input instanceof Date
      ? input
      : typeof input === 'number' || typeof input === 'string'
        ? new Date(input)
        : new Date();
  if (Number.isNaN(date.getTime())) {
    return new Date().toISOString();
  }
  return date.toISOString();
}

function slugifyFilename(raw: string): string {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'session';
}

function chooseFence(content: string): string {
  let maxTicks = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  return '`'.repeat(maxTicks + 1);
}

function renderThoughtMd(thought: ExportableThought): string {
  const text = thought.text.trim();
  if (!text) return '';
  const ms =
    typeof thought.tookMs === 'number'
      ? thought.tookMs
      : thought.startedAt && thought.endedAt && thought.endedAt >= thought.startedAt
        ? thought.endedAt - thought.startedAt
        : undefined;
  const durationLabel =
    ms !== undefined ? ` (${ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`})` : '';
  return `<details>\n<summary>Thinking${durationLabel}</summary>\n\n${text}\n\n</details>`;
}

function renderToolCallMd(tool: ExportableToolCall): string {
  const label = tool.displayName || tool.rawName || 'tool';
  const titlePart = tool.title ? ` — ${tool.title}` : tool.target ? ` — ${tool.target}` : '';
  const statusMeta: string[] = [];
  if (tool.status) statusMeta.push(`status: ${tool.status}`);
  if (tool.exitCode !== undefined) statusMeta.push(`exit: ${tool.exitCode}`);

  const lines: string[] = [`#### Tool: \`${label}\`${titlePart}`];
  if (statusMeta.length > 0) {
    lines.push(`_${statusMeta.join(' · ')}_`);
  }

  const output = tool.outputText?.trim();
  if (output) {
    const fence = chooseFence(output);
    lines.push('', `${fence}text`, output, fence);
  }

  if (tool.diffs && tool.diffs.length > 0) {
    for (const diff of tool.diffs) {
      const body = diff.patchText?.trim() || diff.newText?.trim();
      if (!body) continue;
      const fence = chooseFence(body);
      lines.push('', `Diff: \`${diff.path}\``, `${fence}diff`, body, fence);
    }
  }

  return lines.join('\n');
}

function renderNoticeMd(notice: ExportableNotice): string {
  const text = (notice.text || notice.summaryText || '').trim();
  if (!text) return '';
  const prefix = notice.kind === 'compaction' ? 'Compaction' : notice.level?.toUpperCase() || 'NOTE';
  return `> **${prefix}**: ${text}`;
}

/**
 * Formats conversation turns and session metadata into a standalone Markdown document.
 */
export function formatTranscriptMarkdown(
  turns: readonly ExportableTurn[],
  meta: ExportTranscriptMeta = {},
): string {
  const title = meta.title?.trim() || 'Antigravity Session Transcript';
  const exportedIso = formatExportTimestamp(meta.exportedAt);

  const lines: string[] = [`# ${title}`, ''];
  const metaRows: string[] = [];
  if (meta.sessionId) metaRows.push(`- **Session ID**: \`${meta.sessionId}\``);
  if (meta.model) metaRows.push(`- **Model**: \`${meta.model}\``);
  if (meta.thoughtLevel) metaRows.push(`- **Thinking**: \`${meta.thoughtLevel}\``);
  if (meta.mode) metaRows.push(`- **Mode**: \`${meta.mode}\``);
  if (meta.cwd) metaRows.push(`- **Working Directory**: \`${meta.cwd}\``);
  metaRows.push(`- **Exported At**: ${exportedIso}`);
  metaRows.push(`- **Turns**: ${turns.length}`);
  lines.push(...metaRows, '');

  if (turns.length === 0) {
    lines.push('_No turns recorded in this session._', '');
    return lines.join('\n');
  }

  turns.forEach((turn, idx) => {
    const turnNumber = typeof turn.index === 'number' ? turn.index + 1 : idx + 1;
    lines.push('---', '', `## Turn ${turnNumber}`, '');

    if (turn.user) {
      const timeSuffix = turn.user.timeLabel ? ` (${turn.user.timeLabel})` : '';
      lines.push(`### User${timeSuffix}`, '');
      if (turn.user.text.trim()) {
        lines.push(turn.user.text.trim(), '');
      }
      if (turn.user.attachments && turn.user.attachments.length > 0) {
        lines.push('**Attachments:**');
        for (const att of turn.user.attachments) {
          const detail = att.path ? ` (\`${att.path}\`)` : '';
          lines.push(`- [${att.kind}] ${att.name}${detail}`);
        }
        lines.push('');
      }
    }

    const thoughtsById = new Map((turn.thoughts ?? []).map((t) => [t.id, t]));
    const toolsById = new Map((turn.toolCalls ?? []).map((t) => [t.toolCallId, t]));
    const segmentsById = new Map((turn.assistantSegments ?? []).map((s) => [s.id, s]));
    const noticesById = new Map((turn.notices ?? []).map((n) => [n.id, n]));

    const bodyBlocks: string[] = [];
    if (turn.timeline && turn.timeline.length > 0) {
      for (const ref of turn.timeline) {
        if (ref.kind === 'thought') {
          const t = thoughtsById.get(ref.id);
          if (t) {
            const md = renderThoughtMd(t);
            if (md) bodyBlocks.push(md);
          }
        } else if (ref.kind === 'tool') {
          const tool = toolsById.get(ref.id);
          if (tool) bodyBlocks.push(renderToolCallMd(tool));
        } else if (ref.kind === 'assistant') {
          const seg = segmentsById.get(ref.id);
          if (seg && seg.text.trim()) {
            bodyBlocks.push(seg.text.trim());
          }
        } else if (ref.kind === 'notice') {
          const notice = noticesById.get(ref.id);
          if (notice) {
            const md = renderNoticeMd(notice);
            if (md) bodyBlocks.push(md);
          }
        }
      }
    } else {
      for (const t of turn.thoughts ?? []) {
        const md = renderThoughtMd(t);
        if (md) bodyBlocks.push(md);
      }
      for (const tool of turn.toolCalls ?? []) {
        bodyBlocks.push(renderToolCallMd(tool));
      }
      if (turn.assistantText && turn.assistantText.trim()) {
        bodyBlocks.push(turn.assistantText.trim());
      } else {
        for (const seg of turn.assistantSegments ?? []) {
          if (seg.text.trim()) bodyBlocks.push(seg.text.trim());
        }
      }
      for (const notice of turn.notices ?? []) {
        const md = renderNoticeMd(notice);
        if (md) bodyBlocks.push(md);
      }
    }

    if (bodyBlocks.length > 0) {
      lines.push('### Assistant', '');
      for (const block of bodyBlocks) {
        lines.push(block, '');
      }
    }

    if (turn.errorMessage && turn.errorMessage.trim()) {
      lines.push(`> **Error**: ${turn.errorMessage.trim()}`, '');
    } else if (turn.status === 'cancelled') {
      lines.push('_Turn cancelled._', '');
    }
  });

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Exports a session transcript as a Markdown file to `targetPath` or
 * `<dataDir>/exports/<slug>.md` atomically.
 */
export async function exportTranscriptMarkdown(
  turns: readonly ExportableTurn[],
  meta: ExportTranscriptMeta = {},
  targetPath?: string,
): Promise<ExportTranscriptResult> {
  const markdown = formatTranscriptMarkdown(turns, meta);

  let resolvedPath: string;
  const trimmedTarget = targetPath?.trim();
  if (trimmedTarget) {
    resolvedPath =
      isAbsolute(trimmedTarget) || !meta.cwd
        ? resolve(trimmedTarget)
        : resolve(meta.cwd, trimmedTarget);
  } else {
    const baseDir = meta.dataDir ?? getDataDir();
    const exportsDir = join(baseDir, 'exports');
    const stamp = formatExportTimestamp(meta.exportedAt)
      .replace(/[:.]/g, '-')
      .replace(/T/, '_')
      .slice(0, 19);
    const slugSource = meta.title?.trim() || meta.sessionId?.trim() || 'session';
    const slug = `${slugifyFilename(slugSource)}-${stamp}`;
    resolvedPath = join(exportsDir, `${slug}.md`);
  }

  await mkdir(dirname(resolvedPath), { recursive: true });
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const tmpPath = `${resolvedPath}.${nonce}.tmp`;
  try {
    await writeFile(tmpPath, markdown, 'utf8');
    await rename(tmpPath, resolvedPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return {
    path: resolvedPath,
    markdown,
    turnCount: turns.length,
    byteLength: Buffer.byteLength(markdown, 'utf8'),
  };
}
