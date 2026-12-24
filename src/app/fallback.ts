import pkg from '../../package.json';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { AcpClient, type AcpClientOptions } from '../acp/client';
import {
  applyModelSelection,
  clampThoughtLevelForChoices,
  extractSessionControlState,
  resolveModeSelection,
  resolveModelSelection,
  resolveThoughtLevel,
  splitModelThoughtSuffix,
  type SessionControlContext,
} from '../acp/model';
import { normalizeDisplayPath, sameDir } from '../acp/path';
import {
  AcpRpcError,
  JSON_RPC_ERROR,
  extractAutoReviewMetadata,
  extractContentText,
  extractNoticeText,
  formatAutoReviewBadgeText,
  formatAutoReviewPromptDetail,
  isRequestPermissionRequest,
  type AutoReviewMetadata,
  type RequestPermissionResult,
  type SessionUpdateParams,
} from '../acp/protocol';
import {
  normalizeLocalePreference,
  type LocalePreference,
  type SupportedLocale,
} from '../i18n';
import {
  loadSessionPreview,
  parseSessionAnchorJson,
  type PersistedSessionTodoState,
  type SessionTitleSource,
} from '../preview/store';
import { readTranscriptModelCandidates } from '../state/session_metrics';

export const OMA_VERSION: string = pkg.version;

export type ResumeKind = 'resume' | 'restore' | 'fork';

export interface CliOptions {
  continue: boolean;
  resume?: string;
  resumeKind?: ResumeKind;
  openResumePicker: boolean;
  sessions: boolean;
  model?: string;
  thought?: string;
  mode?: string;
  addDirs: string[];
  agent?: string;
  dangerouslySkipPermissions: boolean;
  sandbox: boolean;
  logFile?: string;
  agyBin?: string;
  locale?: LocalePreference;
  plain: boolean;
  noFallback: boolean;
  version: boolean;
  help: boolean;
  promptParts: string[];
  initialPrompt?: string;
}

export class CliParseError extends Error {
  override name = 'CliParseError';
}

export interface ResolvedResumeTarget {
  sessionId?: string;
  cwd?: string;
  title?: string;
  titleSource?: SessionTitleSource;
  model?: string;
  thoughtLevel?: string;
  mode?: string;
  todoState?: PersistedSessionTodoState;
  source: 'id' | 'anchor_file' | 'invalid_anchor';
  rawInput: string;
  anchorPath?: string;
  error?: string;
}

export interface FallbackTranslation {
  args: string[];
  warnings: string[];
  resolvedResume?: ResolvedResumeTarget;
}

export function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    continue: false,
    openResumePicker: false,
    sessions: false,
    addDirs: [],
    dangerouslySkipPermissions: false,
    sandbox: false,
    plain: false,
    noFallback: false,
    version: false,
    help: false,
    promptParts: [],
  };

  let positionalOnly = false;

  const parseGoBool = (raw: string): boolean | null => {
    switch (raw) {
      case '1':
      case 't':
      case 'T':
      case 'true':
      case 'TRUE':
      case 'True':
        return true;
      case '0':
      case 'f':
      case 'F':
      case 'false':
      case 'FALSE':
      case 'False':
        return false;
      default:
        return null;
    }
  };

  const takeValue = (flag: string, inlineValue: string | undefined, index: number): [string, number] => {
    if (inlineValue !== undefined) {
      return [inlineValue, index];
    }
    const next = argv[index + 1];
    if (next === undefined) {
      throw new CliParseError(`Option ${flag} requires a value`);
    }
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (positionalOnly) {
      options.promptParts.push(arg);
      continue;
    }

    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    if (!arg.startsWith('-') || arg === '-') {
      options.promptParts.push(arg);
      continue;
    }

    let flag = arg;
    let inlineValue: string | undefined;
    const eq = arg.indexOf('=');
    if (eq > 0 && (arg.startsWith('--') || arg.startsWith('-'))) {
      const candidate = arg.slice(0, eq);
      // Preserve strict error for `--plain=true` etc. while supporting Go-style `-flag=val`
      flag = candidate;
      inlineValue = arg.slice(eq + 1);
    }

    // Normalize Go-style single-dash long flags for agy compatibility
    const normalizedFlag =
      flag.startsWith('--') || flag.length === 2
        ? flag
        : (() => {
            const bare = flag.slice(1);
            switch (bare) {
              case 'continue':
              case 'resume':
              case 'conversation':
              case 'model':
              case 'effort':
              case 'thought':
              case 'mode':
              case 'prompt-interactive':
              case 'add-dir':
              case 'agent':
              case 'dangerously-skip-permissions':
              case 'sandbox':
              case 'log-file':
                return `--${bare}`;
              default:
                return flag;
            }
          })();

    switch (normalizedFlag) {
      case '-c':
      case '--continue': {
        if (inlineValue !== undefined) {
          const parsed = parseGoBool(inlineValue);
          if (parsed === null) {
            throw new CliParseError(`Option ${flag} does not accept a value`);
          }
          options.continue = parsed;
        } else {
          options.continue = true;
        }
        break;
      }
      case '-r':
      case '--resume':
      case '--conversation': {
        if (inlineValue !== undefined) {
          options.resume = inlineValue;
          options.resumeKind = 'resume';
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('-')) {
            options.resume = next;
            options.resumeKind = 'resume';
            i += 1;
          } else {
            options.openResumePicker = true;
          }
        }
        break;
      }
      case '--restore': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.resume = val;
        options.resumeKind = 'restore';
        i = nextIdx;
        break;
      }
      case '--fork': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.resume = val;
        options.resumeKind = 'fork';
        i = nextIdx;
        break;
      }
      case '--sessions':
        if (inlineValue !== undefined) {
          throw new CliParseError(`Option ${flag} does not accept a value`);
        }
        options.sessions = true;
        break;
      case '-i':
      case '--prompt-interactive': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.promptParts.push(val);
        i = nextIdx;
        break;
      }
      case '--model': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.model = val;
        i = nextIdx;
        break;
      }
      case '--effort':
      case '--thought': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.thought = val;
        i = nextIdx;
        break;
      }
      case '--mode': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.mode = val;
        i = nextIdx;
        break;
      }
      case '--add-dir': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.addDirs.push(val);
        i = nextIdx;
        break;
      }
      case '--agent': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.agent = val;
        i = nextIdx;
        break;
      }
      case '--dangerously-skip-permissions': {
        if (inlineValue !== undefined) {
          const parsed = parseGoBool(inlineValue);
          if (parsed === null) {
            throw new CliParseError(`Option ${flag} expects a boolean value`);
          }
          options.dangerouslySkipPermissions = parsed;
        } else {
          options.dangerouslySkipPermissions = true;
        }
        break;
      }
      case '--sandbox': {
        if (inlineValue !== undefined) {
          const parsed = parseGoBool(inlineValue);
          if (parsed === null) {
            throw new CliParseError(`Option ${flag} expects a boolean value`);
          }
          options.sandbox = parsed;
        } else {
          options.sandbox = true;
        }
        break;
      }
      case '--log-file': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.logFile = val;
        i = nextIdx;
        break;
      }
      case '--agy-bin': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.agyBin = val;
        i = nextIdx;
        break;
      }
      case '--locale': {
        const [val, nextIdx] = takeValue(flag, inlineValue, i);
        options.locale = normalizeLocalePreference(val);
        i = nextIdx;
        break;
      }
      case '--plain':
        if (inlineValue !== undefined) {
          throw new CliParseError(`Option ${flag} does not accept a value`);
        }
        options.plain = true;
        break;
      case '--no-fallback':
        if (inlineValue !== undefined) {
          throw new CliParseError(`Option ${flag} does not accept a value`);
        }
        options.noFallback = true;
        break;
      case '--version':
      case '-v':
        if (inlineValue !== undefined) {
          throw new CliParseError(`Option ${flag} does not accept a value`);
        }
        options.version = true;
        break;
      case '--help':
      case '-h':
        if (inlineValue !== undefined) {
          throw new CliParseError(`Option ${flag} does not accept a value`);
        }
        options.help = true;
        break;
      default:
        throw new CliParseError(`Unknown option: ${arg}`);
    }
  }

  if (options.promptParts.length > 0) {
    options.initialPrompt = options.promptParts.join(' ');
  }

  return options;
}

export function isValidLocalResumeSessionId(id: string): boolean {
  if (!id) return false;
  if (id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0') || id.includes('..')) {
    return false;
  }
  return true;
}

export function resolveResumeTarget(raw: string): ResolvedResumeTarget {
  const cleaned = stripOuterQuotes(raw);
  if (!cleaned) {
    return {
      source: 'invalid_anchor',
      rawInput: raw,
      error: 'Empty resume target',
    };
  }

  let isExistingFile = false;
  try {
    isExistingFile = existsSync(cleaned) && statSync(cleaned).isFile();
  } catch {
    isExistingFile = false;
  }

  if (isExistingFile) {
    try {
      const content = readFileSync(cleaned, 'utf8');
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
          source: 'invalid_anchor',
          rawInput: raw,
          anchorPath: cleaned,
          error: 'Anchor file does not contain a JSON object',
        };
      }
      const obj = parsed as Record<string, unknown>;
      const sessionId = typeof obj['sessionId'] === 'string' ? obj['sessionId'].trim() : '';
      if (!sessionId || !isValidLocalResumeSessionId(sessionId)) {
        return {
          source: 'invalid_anchor',
          rawInput: raw,
          anchorPath: cleaned,
          error: sessionId
            ? `Anchor JSON contains invalid sessionId: ${sessionId}`
            : 'Anchor JSON missing valid sessionId',
        };
      }
      const normalizedAnchor = parseSessionAnchorJson(parsed);
      return {
        sessionId,
        cwd: typeof obj['cwd'] === 'string' ? obj['cwd'] : undefined,
        title: typeof obj['title'] === 'string' ? obj['title'] : undefined,
        ...(normalizedAnchor?.titleSource ? { titleSource: normalizedAnchor.titleSource } : {}),
        model: typeof obj['model'] === 'string' ? obj['model'] : undefined,
        thoughtLevel: typeof obj['thoughtLevel'] === 'string' ? obj['thoughtLevel'] : undefined,
        mode: typeof obj['mode'] === 'string' ? obj['mode'] : undefined,
        ...(normalizedAnchor?.todoState ? { todoState: normalizedAnchor.todoState } : {}),
        source: 'anchor_file',
        rawInput: raw,
        anchorPath: cleaned,
      };
    } catch (err) {
      return {
        source: 'invalid_anchor',
        rawInput: raw,
        anchorPath: cleaned,
        error: `Failed to parse anchor JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (/\.jsonl?$/i.test(cleaned)) {
    return {
      source: 'invalid_anchor',
      rawInput: raw,
      anchorPath: cleaned,
      error: `Anchor file not found: ${cleaned}`,
    };
  }

  if (!isValidLocalResumeSessionId(cleaned)) {
    return {
      source: 'invalid_anchor',
      rawInput: raw,
      error: `Invalid resume session ID (must not contain path separators or '.'/'..'): ${cleaned}`,
    };
  }

  return {
    sessionId: cleaned,
    source: 'id',
    rawInput: raw,
  };
}

export function translateFallbackArgs(
  options: CliOptions,
  resolveAnchor: (raw: string) => ResolvedResumeTarget = resolveResumeTarget
): FallbackTranslation {
  const args: string[] = [];
  const warnings: string[] = [];
  let resolvedResume: ResolvedResumeTarget | undefined;

  if (options.resume !== undefined) {
    resolvedResume = resolveAnchor(options.resume);
    if (resolvedResume.sessionId) {
      args.push('--conversation', resolvedResume.sessionId);
    } else {
      warnings.push(
        resolvedResume.error ?? `Unable to resolve session target: ${options.resume}`
      );
    }
  } else if (options.continue) {
    args.push('--continue');
  }

  if (options.model !== undefined && options.model.trim() !== '') {
    args.push('--model', options.model.trim());
  }

  if (options.thought !== undefined && options.thought.trim() !== '') {
    args.push('--effort', options.thought.trim());
  }

  if (options.mode !== undefined) {
    const mode = options.mode.trim();
    if (mode !== '' && mode !== 'default') {
      args.push('--mode', mode);
    }
  }

  for (const dir of options.addDirs) {
    if (dir.trim() !== '') {
      args.push('--add-dir', dir);
    }
  }

  if (options.agent !== undefined && options.agent.trim() !== '') {
    args.push('--agent', options.agent.trim());
  }

  if (options.dangerouslySkipPermissions) {
    args.push('--dangerously-skip-permissions');
  }

  if (options.sandbox) {
    args.push('--sandbox');
  }

  if (options.logFile !== undefined && options.logFile.trim() !== '') {
    args.push('--log-file', options.logFile.trim());
  }

  if (options.initialPrompt !== undefined && options.initialPrompt.trim() !== '') {
    args.push('-i', options.initialPrompt);
  }

  return { args, warnings, resolvedResume };
}

export function formatVersionText(): string {
  const runtime = typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}`;
  return `oma ${OMA_VERSION} (${runtime}, ${process.platform}-${process.arch})`;
}

export function formatHelpText(locale: SupportedLocale = 'en'): string {
  if (locale === 'zh-CN') {
    return [
      '用法: oma [参数] [初始提示词...]',
      '      oma update [--check] [--force] [--version <tag>]',
      '',
      '子命令:',
      '  update                      检查并从 GitHub 安装最新版本的 oma',
      '',
      '参数:',
      '  -c, --continue              继续当前目录下的最近一次会话',
      '  -r, --resume [id|file]      通过会话 ID 或锚点文件恢复会话（无参数时打开 /resume 选择器）',
      '      --restore <id|file>     --resume 的别名（兼容 Tern 会话恢复插件）',
      '      --fork <id|file>        通过 ACP session/fork 分叉会话（旧版 agy 回退加载原会话）',
      '      --sessions              启动后立即打开 /resume 会话选择器',
      '  -i, --prompt-interactive <p> 启动后发送初始提示词并保持交互模式',
      '      --model <model>         初始模型（基础名或带思考深度后缀的完整 ID）',
      '      --thought <level>       初始思考深度（minimal|low|medium|high|xhigh|max；别名: --effort）',
      '      --mode <mode>           初始权限模式（default|accept-edits|auto|plan）',
      '      --add-dir <dir>         添加额外的工作区目录（可重复指定）',
      '      --agent <name>          透传给 agy acp 的自定义 Agent 名称',
      '      --dangerously-skip-permissions 透传给 agy acp 跳过权限确认',
      '      --sandbox               透传给 agy acp 启用终端沙箱（可用 -sandbox=false 关闭）',
      '      --log-file <path>       透传给 agy acp 的日志文件路径',
      '      --agy-bin <path>        指定 agy 可执行文件路径（默认从 PATH 查找）',
      '      --locale <tag>          设置界面语言（auto|en|zh-CN）',
      '      --plain                 强制使用纯文本交互 REPL 模式（不启用 TSP）',
      '      --no-fallback           不在 Tern 中时直接失败，不回退到原生 agy',
      '  -v, --version               输出 oma 版本与构建信息',
      '  -h, --help                  显示此帮助信息',
    ].join('\n');
  }
  return [
    'Usage: oma [flags] [initial prompt...]',
    '       oma update [--check] [--force] [--version <tag>]',
    '',
    'Commands:',
    '  update                      Check for and install the latest oma release from GitHub',
    '',
    'Flags:',
    '  -c, --continue              Continue the most recent session in current directory',
    '  -r, --resume [id|file]      Resume a session by ID or anchor JSON (omit value to open picker)',
    '      --restore <id|file>     Alias for --resume (Tern reopen plugin compatibility)',
    '      --fork <id|file>        Fork a session via ACP session/fork (falls back to loading original on older agy)',
    '      --sessions              Open /resume session picker immediately on startup',
    '  -i, --prompt-interactive <p> Send initial prompt and stay interactive',
    '      --model <model>         Initial model (base name or full ID with thought suffix)',
    '      --thought <level>       Initial thought level (minimal|low|medium|high|xhigh|max; alias: --effort)',
    '      --mode <mode>           Initial permission mode (default|accept-edits|auto|plan)',
    '      --add-dir <dir>         Add extra workspace directory (repeatable)',
    '      --agent <name>          Forward custom agent name to agy acp',
    '      --dangerously-skip-permissions Forward flag to agy acp',
    '      --sandbox               Forward terminal sandbox flag to agy acp (disable with -sandbox=false)',
    '      --log-file <path>       Forward log file path to agy acp',
    '      --agy-bin <path>        Override agy executable path (default: agy from PATH)',
    '      --locale <tag>          Override interface language (auto|en|zh-CN)',
    '      --plain                 Force plain text line-based REPL mode (no TSP)',
    '      --no-fallback           Fail instead of falling back to native agy outside Tern',
    '  -v, --version               Print oma version and build info',
    '  -h, --help                  Show this help message',
  ].join('\n');
}

export interface FallbackSpawnResult {
  exited: Promise<number>;
}

export type FallbackSpawnFn = (
  cmd: string[],
  opts: { stdin: 'inherit'; stdout: 'inherit'; stderr: 'inherit'; cwd?: string }
) => FallbackSpawnResult;

export interface RunFallbackOptions {
  cli: CliOptions;
  configAgyBin?: string;
  cwd?: string;
  spawn?: FallbackSpawnFn;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  resolveAnchor?: (raw: string) => ResolvedResumeTarget;
}

export async function runFallbackAgy(opts: RunFallbackOptions): Promise<number> {
  const agyBin = opts.cli.agyBin?.trim() || opts.configAgyBin?.trim() || 'agy';
  const translation = translateFallbackArgs(opts.cli, opts.resolveAnchor);
  const stderr = opts.stderr ?? process.stderr;

  for (const warning of translation.warnings) {
    stderr.write(`[oma] warning: ${warning}\n`);
  }

  const spawnFn: FallbackSpawnFn =
    opts.spawn ??
    ((cmd, spawnOpts) =>
      Bun.spawn(cmd, {
        stdin: spawnOpts.stdin,
        stdout: spawnOpts.stdout,
        stderr: spawnOpts.stderr,
        cwd: spawnOpts.cwd,
      }));

  const targetCwd =
    opts.cwd ??
    (translation.resolvedResume?.cwd && existsSync(translation.resolvedResume.cwd)
      ? translation.resolvedResume.cwd
      : undefined);

  try {
    const proc = spawnFn([agyBin, ...translation.args], {
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
      cwd: targetCwd,
    });
    return await proc.exited;
  } catch (err) {
    stderr.write(
      `[oma] failed to launch native agy (${agyBin}): ${err instanceof Error ? err.message : String(err)}\n`
    );
    return 1;
  }
}

export interface PlainSessionControlState {
  readonly modelId: string | null;
  readonly supportsThoughtLevel: boolean;
  readonly thoughtLevel: string | null;
  readonly modeId: string | null;
}

export interface PlainAcpAdapter {
  start(): Promise<void>;
  initialize(): Promise<{ agentInfo?: { name?: string; version?: string }; supportsFork?: boolean }>;
  newSession(cwd: string): Promise<{ sessionId: string }>;
  loadSession(sessionId: string, cwd: string): Promise<{ sessionId: string }>;
  forkSession?(sessionId: string, cwd: string): Promise<{ sessionId: string }>;
  listSessions(): Promise<Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }>>;
  prompt(sessionId: string, text: string): Promise<{ stopReason?: string }>;
  cancel(sessionId: string): Promise<void>;
  getControlState?(): PlainSessionControlState;
  resolveSelectableModel?(
    candidates: readonly string[]
  ): { readonly modelId: string; readonly thoughtLevel?: string } | null;
  setConfigOption?(sessionId: string, configId: string, value: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  shutdown(): Promise<void>;
  onUpdate(cb: (update: PlainAcpUpdate) => void): void;
  onPermission(
    cb: (req: PlainPermissionRequest) => Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>
  ): void;
}

export interface PlainAcpUpdate {
  kind: 'thought' | 'message' | 'tool' | 'notice';
  text?: string;
  toolTitle?: string;
  toolStatus?: string;
  autoReview?: AutoReviewMetadata;
}

export interface PlainPermissionRequest {
  toolCallId: string;
  title?: string;
  autoReview?: AutoReviewMetadata;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface RunPlainReplOptions {
  cli: CliOptions;
  cwd: string;
  adapter: PlainAcpAdapter;
  stdin?: NodeJS.ReadableStream;
  stdout?: Pick<NodeJS.WriteStream, 'write'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  sameDir?: (a: string, b: string) => boolean;
  sessionsDir?: string;
  baseBrainDir?: string;
}

export async function runPlainRepl(opts: RunPlainReplOptions): Promise<number> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const sameDirFn =
    opts.sameDir ??
    ((a: string, b: string) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase());

  const rl = createInterface({ input: stdin, output: undefined, terminal: false });
  const lineQueue: string[] = [];
  let lineWaiter: ((line: string | null) => void) | undefined;
  let stdinEnded = false;

  rl.on('line', line => {
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = undefined;
      resolve(line);
    } else {
      lineQueue.push(line);
    }
  });
  rl.on('close', () => {
    stdinEnded = true;
    if (lineWaiter) {
      const resolve = lineWaiter;
      lineWaiter = undefined;
      resolve(null);
    }
  });

  const readLine = (): Promise<string | null> => {
    const queued = lineQueue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (stdinEnded) return Promise.resolve(null);
    return new Promise(resolve => {
      lineWaiter = resolve;
    });
  };

  let sessionId = '';
  let inPrompt = false;
  let pendingPermCancel: (() => void) | undefined;
  let closed = false;

  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    rl.close();
    if (pendingPermCancel) {
      pendingPermCancel();
      pendingPermCancel = undefined;
    }
    if (sessionId) {
      await opts.adapter.closeSession(sessionId).catch(() => {});
    }
    await opts.adapter.shutdown().catch(() => {});
  };

  const onSigInt = (): void => {
    if (inPrompt && sessionId) {
      if (pendingPermCancel) {
        pendingPermCancel();
        pendingPermCancel = undefined;
      }
      void opts.adapter.cancel(sessionId).catch(() => {});
      stdout.write('\n[cancelled]\n');
    } else {
      void cleanup().finally(() => process.exit(0));
    }
  };
  process.on('SIGINT', onSigInt);

  try {
    await opts.adapter.start();
    const init = await opts.adapter.initialize();
    const agentLabel = init.agentInfo?.name
      ? `${init.agentInfo.name}${init.agentInfo.version ? ` ${init.agentInfo.version}` : ''}`
      : 'agy';

    let replayMuted = false;
    opts.adapter.onUpdate(u => {
      if (replayMuted) return;
      if (u.kind === 'message' && u.text) {
        stdout.write(u.text);
      } else if (u.kind === 'tool' && u.toolTitle) {
        const reviewTag = u.autoReview ? formatAutoReviewBadgeText(u.autoReview) : null;
        stdout.write(
          `\n[tool:${u.toolStatus ?? 'update'}] ${u.toolTitle}${reviewTag ? ` [${reviewTag}]` : ''}\n`
        );
      } else if (u.kind === 'notice' && u.text) {
        stdout.write(`\n[notice] ${u.text}\n`);
      }
    });

    opts.adapter.onPermission(async req => {
      const allowOnce = req.options.find(o => o.kind === 'allow_once') ?? req.options[0];
      const allowAlways = req.options.find(o => o.kind === 'allow_always');
      const rejectOnce =
        req.options.find(o => o.kind === 'reject_once') ??
        req.options.find(o => o.kind === 'reject_always');

      const reviewDetail = req.autoReview ? formatAutoReviewPromptDetail(req.autoReview) : null;
      stdout.write(
        `\n[permission] ${req.title ?? req.toolCallId}${reviewDetail ? ` (${reviewDetail})` : ''}\n`
      );
      stdout.write(
        allowAlways
          ? 'Allow? [y] allow / [a] always / [n] deny: '
          : 'Allow? [y] allow / [n] deny: '
      );
      const decision = await new Promise<string | null>(resolve => {
        pendingPermCancel = () => resolve(null);
        void readLine().then(ans => {
          pendingPermCancel = undefined;
          resolve(ans);
        });
      });
      if (decision === null) return { outcome: 'cancelled' };
      const key = decision.trim().toLowerCase();

      if (key === 'a' && allowAlways) {
        return { outcome: 'selected', optionId: allowAlways.optionId };
      }
      if (key === 'y' && allowOnce) {
        return { outcome: 'selected', optionId: allowOnce.optionId };
      }
      if (rejectOnce) {
        return { outcome: 'selected', optionId: rejectOnce.optionId };
      }
      return { outcome: 'cancelled' };
    });

    let resumedFromSession = false;
    let controlLookupSessionId = '';
    let resumeAnchorHint: { model?: string; thoughtLevel?: string; mode?: string } | undefined;

    if (opts.cli.resume) {
      const target = resolveResumeTarget(opts.cli.resume);
      if (target.sessionId) {
        let shouldLoadOriginal = opts.cli.resumeKind !== 'fork';
        if (opts.cli.resumeKind === 'fork') {
          if (init.supportsFork && opts.adapter.forkSession) {
            try {
              const forked = await opts.adapter.forkSession(target.sessionId, target.cwd ?? opts.cwd);
              sessionId = forked.sessionId;
              controlLookupSessionId = target.sessionId;
              resumedFromSession = true;
              stderr.write(`[oma] forked from session ${target.sessionId}\n`);
            } catch (err) {
              if (err instanceof AcpRpcError && err.isSessionNotFound()) {
                stderr.write(
                  `[oma] conversation "${target.sessionId}" not found (deleted or belongs to another Antigravity app).\n`
                );
                return 1;
              }
              if (err instanceof AcpRpcError && err.code === JSON_RPC_ERROR.METHOD_NOT_FOUND) {
                shouldLoadOriginal = true;
              } else {
                throw err;
              }
            }
          } else {
            shouldLoadOriginal = true;
          }
          if (shouldLoadOriginal) {
            stderr.write('[oma] notice: --fork is not supported by agy acp; loading original session.\n');
          }
        }

        if (shouldLoadOriginal) {
          replayMuted = true;
          let loaded: { sessionId: string };
          try {
            loaded = await opts.adapter.loadSession(target.sessionId, target.cwd ?? opts.cwd);
          } catch (err) {
            if (err instanceof AcpRpcError && err.isSessionNotFound()) {
              stderr.write(
                `[oma] conversation "${target.sessionId}" not found (deleted or belongs to another Antigravity app).\n`
              );
              return 1;
            }
            throw err;
          } finally {
            replayMuted = false;
          }
          sessionId = loaded.sessionId;
          controlLookupSessionId = sessionId;
          resumedFromSession = true;
        }
        resumeAnchorHint = {
          ...(target.model ? { model: target.model } : {}),
          ...(target.thoughtLevel ? { thoughtLevel: target.thoughtLevel } : {}),
          ...(target.mode ? { mode: target.mode } : {}),
        };
      } else {
        stderr.write(`[oma] warning: ${target.error ?? 'invalid anchor'}; creating new session.\n`);
        const created = await opts.adapter.newSession(opts.cwd);
        sessionId = created.sessionId;
      }
    } else if (opts.cli.continue) {
      const sessions = await opts.adapter.listSessions().catch(() => []);
      const matching = sessions
        .filter(s => s.cwd && sameDirFn(s.cwd, opts.cwd))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      const latest = matching[0];
      if (latest) {
        replayMuted = true;
        const loaded = await opts.adapter.loadSession(latest.sessionId, opts.cwd);
        replayMuted = false;
        sessionId = loaded.sessionId;
        controlLookupSessionId = sessionId;
        resumedFromSession = true;
      } else {
        const created = await opts.adapter.newSession(opts.cwd);
        sessionId = created.sessionId;
      }
    } else {
      const created = await opts.adapter.newSession(opts.cwd);
      sessionId = created.sessionId;
    }

    let selectedModel: string | undefined;
    let selectedThought: string | undefined;
    let selectedMode: string | undefined;

    const applyReplControls = async (
      sid: string,
      desired: { model?: string; thought?: string; mode?: string },
      warnOnError: boolean
    ): Promise<{ model?: string; thought?: string; mode?: string }> => {
      if (!opts.adapter.setConfigOption) return {};
      const applied: { model?: string; thought?: string; mode?: string } = {};
      const warn = (label: string, val: string, err: unknown): void => {
        if (warnOnError) {
          stderr.write(
            `[oma] warning: failed to carry over ${label} "${val}": ${
              err instanceof Error ? err.message : String(err)
            }\n`
          );
        }
      };
      let modelFailed = false;
      if (desired.model) {
        const cur = opts.adapter.getControlState?.();
        if (cur && cur.modelId === desired.model) {
          applied.model = desired.model;
        } else {
          await opts.adapter.setConfigOption(sid, 'model', desired.model).then(
            () => {
              applied.model = desired.model;
            },
            err => {
              modelFailed = true;
              warn('model', desired.model!, err);
            }
          );
        }
      }
      if (!modelFailed && desired.thought) {
        const cur = opts.adapter.getControlState?.();
        if (cur && cur.supportsThoughtLevel && cur.thoughtLevel === desired.thought) {
          applied.thought = desired.thought;
        } else if (!cur || cur.supportsThoughtLevel) {
          await opts.adapter.setConfigOption(sid, 'thought_level', desired.thought).then(
            () => {
              applied.thought = desired.thought;
            },
            err => warn('thought level', desired.thought!, err)
          );
        }
      }
      if (desired.mode) {
        const cur = opts.adapter.getControlState?.();
        if (cur && cur.modeId === desired.mode) {
          applied.mode = desired.mode;
        } else {
          await opts.adapter.setConfigOption(sid, 'mode', desired.mode).then(
            () => {
              applied.mode = desired.mode;
            },
            err => warn('mode', desired.mode!, err)
          );
        }
      }
      return applied;
    };

    if (opts.adapter.setConfigOption) {
      let initialModel = opts.cli.model?.trim() || undefined;
      let initialThought = opts.cli.thought?.trim() || undefined;
      let initialMode = opts.cli.mode?.trim() || undefined;

      if (resumedFromSession) {
        const lookupSessionId = controlLookupSessionId || sessionId;
        const stored = await loadSessionPreview(
          lookupSessionId,
          opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}
        ).catch(() => null);
        let savedModel = resumeAnchorHint?.model?.trim() || stored?.model?.trim() || undefined;
        let savedThought = resumeAnchorHint?.model?.trim()
          ? (resumeAnchorHint.thoughtLevel?.trim() || undefined)
          : (resumeAnchorHint?.thoughtLevel?.trim() || stored?.thoughtLevel?.trim() || undefined);
        const savedMode = resumeAnchorHint?.mode?.trim() || stored?.mode?.trim() || undefined;

        if (!savedModel) {
          const candidates = await readTranscriptModelCandidates(
            lookupSessionId,
            opts.baseBrainDir ? { baseBrainDir: opts.baseBrainDir } : {}
          );
          if (opts.adapter.resolveSelectableModel) {
            const resolved = opts.adapter.resolveSelectableModel(candidates);
            if (resolved) {
              savedModel = resolved.modelId;
              if (!savedThought && resolved.thoughtLevel) {
                savedThought = resolved.thoughtLevel;
              }
            }
          } else if (candidates[0]) {
            savedModel = candidates[0];
          }
        }

        initialModel = initialModel || savedModel;
        initialThought = initialThought || (opts.cli.model?.trim() ? undefined : savedThought);
        initialMode = initialMode || savedMode;
      }

      const applied = await applyReplControls(
        sessionId,
        { model: initialModel, thought: initialThought, mode: initialMode },
        false
      );
      selectedModel = applied.model;
      selectedThought = applied.thought;
      selectedMode = applied.mode;
    }

    stdout.write(`oma ${OMA_VERSION} (--plain) connected to ${agentLabel} [session ${sessionId}]\n`);
    stdout.write('Type a prompt, or /new, /help, /quit.\n');

    const reportSessionNotFound = (): void => {
      stderr.write(
        `[oma] session "${sessionId}" was not found on backend. Use /new to start a fresh session.\n`
      );
    };

    const runTurn = async (text: string): Promise<void> => {
      inPrompt = true;
      try {
        await opts.adapter.prompt(sessionId, text);
        stdout.write('\n');
      } catch (err) {
        if (err instanceof AcpRpcError && err.isSessionNotFound()) {
          reportSessionNotFound();
          return;
        }
        throw err;
      } finally {
        inPrompt = false;
      }
    };

    const applyInteractiveControl = async (
      configId: 'model' | 'thought_level' | 'mode',
      value: string,
      onApplied: () => void
    ): Promise<void> => {
      if (!opts.adapter.setConfigOption) return;
      try {
        await opts.adapter.setConfigOption(sessionId, configId, value);
        onApplied();
        stdout.write(`[${configId} updated]\n`);
      } catch (err) {
        if (err instanceof AcpRpcError && err.isSessionNotFound()) {
          reportSessionNotFound();
          return;
        }
        throw err;
      }
    };

    if (opts.cli.initialPrompt) {
      stdout.write(`> ${opts.cli.initialPrompt}\n`);
      await runTurn(opts.cli.initialPrompt);
    }

    for (;;) {
      stdout.write('> ');
      const line = await readLine();
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed === '/quit' || trimmed === '/exit') {
        break;
      }
      if (trimmed === '/help') {
        stdout.write('Commands: /new, /model <id>, /thought <level>, /mode <mode>, /quit\n');
        continue;
      }
      if (trimmed === '/new' || trimmed === '/clear') {
        const prevControls = opts.adapter.getControlState?.();
        const carryModel = prevControls ? (prevControls.modelId ?? undefined) : selectedModel;
        const carryThought = prevControls
          ? prevControls.supportsThoughtLevel
            ? (prevControls.thoughtLevel ?? undefined)
            : undefined
          : selectedThought;
        const carryMode = prevControls ? (prevControls.modeId ?? undefined) : selectedMode;

        await opts.adapter.closeSession(sessionId).catch(() => {});
        const created = await opts.adapter.newSession(opts.cwd);
        sessionId = created.sessionId;
        await applyReplControls(
          sessionId,
          { model: carryModel, thought: carryThought, mode: carryMode },
          true
        );

        stdout.write(`[new session ${sessionId}]\n`);
        continue;
      }
      if (trimmed.startsWith('/model ') && opts.adapter.setConfigOption) {
        const value = trimmed.slice(7).trim();
        if (value) {
          await applyInteractiveControl('model', value, () => {
            selectedModel = value;
            selectedThought = undefined;
          });
        }
        continue;
      }
      if (trimmed.startsWith('/thought ') && opts.adapter.setConfigOption) {
        const value = trimmed.slice(9).trim();
        if (value) {
          await applyInteractiveControl('thought_level', value, () => {
            selectedThought = value;
          });
        }
        continue;
      }
      if (trimmed.startsWith('/mode ') && opts.adapter.setConfigOption) {
        const value = trimmed.slice(6).trim();
        if (value) {
          await applyInteractiveControl('mode', value, () => {
            selectedMode = value;
          });
        }
        continue;
      }

      await runTurn(trimmed);
    }

    return 0;
  } catch (err) {
    stderr.write(`[oma] plain mode error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onSigInt);
    await cleanup();
  }
}

export function createAcpPlainAdapter(options: {
  agyBin?: string;
  addDirs?: readonly string[];
  cwd?: string;
  spawn?: AcpClientOptions['spawn'];
}): PlainAcpAdapter {
  let updateCb: ((update: PlainAcpUpdate) => void) | undefined;
  let permCb:
    | ((
        req: PlainPermissionRequest
      ) => Promise<{ outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }>)
    | undefined;
  let controlContext: SessionControlContext = {};

  const extraArgs: string[] = [];
  for (const dir of options.addDirs ?? []) {
    if (dir.trim()) {
      extraArgs.push('--add-dir', dir);
    }
  }

  const client = new AcpClient({
    agyBin: options.agyBin,
    extraArgs,
    cwd: options.cwd,
    spawn: options.spawn,
    onUpdate: (params: SessionUpdateParams) => {
      const u = params.update;
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          const text = extractContentText(u.content);
          if (text) updateCb?.({ kind: 'message', text });
          break;
        }
        case 'agent_thought_chunk': {
          const text = extractContentText(u.content);
          if (text) updateCb?.({ kind: 'thought', text });
          break;
        }
        case 'tool_call':
        case 'tool_call_update': {
          const title = normalizeDisplayPath(u.title ?? u.name ?? u.toolCallId);
          const autoReview =
            extractAutoReviewMetadata(u._meta) ??
            extractAutoReviewMetadata(params._meta) ??
            undefined;
          updateCb?.({
            kind: 'tool',
            toolTitle: title,
            toolStatus: u.status,
            ...(autoReview ? { autoReview } : {}),
          });
          break;
        }
        case 'config_option_update': {
          controlContext = { ...controlContext, configOptions: u.configOptions };
          break;
        }
        case 'current_mode_update': {
          if (controlContext.modes) {
            controlContext = {
              ...controlContext,
              modes: { ...controlContext.modes, currentModeId: u.currentModeId },
            };
          }
          break;
        }
        case 'compaction_update':
        case 'compaction_summary_chunk':
        case 'notice': {
          const text = extractNoticeText(u);
          if (text) updateCb?.({ kind: 'notice', text });
          break;
        }
        default:
          break;
      }
    },
    onServerRequest: async req => {
      if (isRequestPermissionRequest(req)) {
        if (!permCb) {
          const res: RequestPermissionResult = { outcome: { outcome: 'cancelled' } };
          return res;
        }
        const autoReview =
          extractAutoReviewMetadata(req.params._meta) ??
          extractAutoReviewMetadata(req.params.toolCall._meta) ??
          undefined;
        const outcome = await permCb({
          toolCallId: req.params.toolCall.toolCallId,
          title: req.params.toolCall.title
            ? normalizeDisplayPath(req.params.toolCall.title)
            : req.params.toolCall.name,
          options: req.params.options,
          ...(autoReview ? { autoReview } : {}),
        });
        const res: RequestPermissionResult = { outcome };
        return res;
      }
      return { action: 'cancel' };
    },
  });

  return {
    async start() {
      client.start();
    },
    async initialize() {
      const res = await client.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'oma', version: OMA_VERSION },
        clientCapabilities: {},
      });
      return { agentInfo: res.agentInfo, supportsFork: client.supportsFork };
    },
    async newSession(cwd) {
      const res = await client.newSession({ cwd, mcpServers: [] });
      controlContext = {
        configOptions: res.configOptions,
        models: res.models,
        modes: res.modes,
      };
      return { sessionId: res.sessionId };
    },
    async loadSession(sessionId, cwd) {
      const res = await client.loadSession({ sessionId, cwd, mcpServers: [] });
      controlContext = {
        configOptions: res.configOptions,
        models: res.models,
        modes: res.modes,
      };
      return { sessionId: res.sessionId };
    },
    async forkSession(sessionId, cwd) {
      const res = await client.forkSession({ sessionId, cwd, mcpServers: [] });
      controlContext = {
        configOptions: res.configOptions,
        models: res.models,
        modes: res.modes,
      };
      return { sessionId: res.sessionId };
    },
    async listSessions() {
      const list = await client.listAllSessions();
      return list.map(s => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title ?? undefined,
        updatedAt: s.updatedAt ?? undefined,
      }));
    },
    async prompt(sessionId, text) {
      const res = await client.prompt({
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      return { stopReason: res.stopReason };
    },
    async cancel(sessionId) {
      await client.cancel(sessionId);
    },
    getControlState() {
      const controls = extractSessionControlState(controlContext);
      return {
        modelId: controls.currentModelId,
        supportsThoughtLevel: controls.supportsThoughtLevel,
        thoughtLevel: controls.currentThoughtLevel,
        modeId: controls.currentModeId,
      };
    },
    resolveSelectableModel(candidates) {
      if (extractSessionControlState(controlContext).availableModels.length === 0) {
        return null;
      }
      for (const candidate of candidates) {
        const resolved = resolveModelSelection(candidate, controlContext);
        if (
          resolved &&
          resolved.matchKind !== 'fuzzy_config_model' &&
          resolved.matchKind !== 'legacy_fuzzy'
        ) {
          return {
            modelId: resolved.modelId,
            ...(resolved.thoughtLevel ? { thoughtLevel: resolved.thoughtLevel } : {}),
          };
        }
      }
      return null;
    },
    async setConfigOption(sessionId, configId, value) {
      if (configId === 'model') {
        const resolved = resolveModelSelection(value, controlContext);
        if (resolved) {
          const applied = await applyModelSelection(client, sessionId, resolved);
          if (applied.configOptions) {
            controlContext = { ...controlContext, configOptions: applied.configOptions };
          } else if (controlContext.models) {
            controlContext = {
              ...controlContext,
              models: { ...controlContext.models, currentModelId: applied.appliedModelId },
            };
          }
          return;
        }
      }
      if (configId === 'thought_level') {
        const resolved = resolveThoughtLevel(value, controlContext.configOptions);
        const targetValue = resolved.ok
          ? resolved.value
          : resolved.reason === 'invalid'
            ? clampThoughtLevelForChoices(
                value,
                extractSessionControlState(controlContext).availableThoughtLevels
              )
            : undefined;
        if (targetValue) {
          const res = await client.setConfigOption({
            sessionId,
            configId: 'thought_level',
            value: targetValue,
          });
          controlContext = { ...controlContext, configOptions: res.configOptions };
        }
        return;
      }
      if (configId === 'mode') {
        const resolved = resolveModeSelection(value, controlContext);
        if (resolved) {
          if (resolved.strategy === 'config_option') {
            const res = await client.setConfigOption({
              sessionId,
              configId: 'mode',
              value: resolved.modeId,
            });
            controlContext = { ...controlContext, configOptions: res.configOptions };
          } else {
            await client.setMode({ sessionId, modeId: resolved.modeId });
            if (controlContext.modes) {
              controlContext = {
                ...controlContext,
                modes: { ...controlContext.modes, currentModeId: resolved.modeId },
              };
            }
          }
        }
        return;
      }
      const res = await client.setConfigOption({ sessionId, configId, value });
      controlContext = { ...controlContext, configOptions: res.configOptions };
    },
    async closeSession(sessionId) {
      await client.closeSession(sessionId);
    },
    async shutdown() {
      await client.close();
    },
    onUpdate(cb) {
      updateCb = cb;
    },
    onPermission(cb) {
      permCb = cb;
    },
  };
}

export { sameDir as plainSameDir };

