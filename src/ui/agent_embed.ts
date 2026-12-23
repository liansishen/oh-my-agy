import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTranslator, type SupportedLocale } from '../i18n';

const MAX_AGENT_EMBED_BYTES = 1_048_576;
const MAX_EMBED_CACHE_ENTRIES = 64;

const UNSAFE_EMBED_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/u;
const UNSAFE_EMBED_CONTROL_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]|\p{Cf}/gu;
const EXTERNAL_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WIN_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;

const AGENT_EMBED_TAG_RE = /<agent-embed\b([^>]*?)(?:\/>|>([\s\S]*?)<\/agent-embed>)/gi;
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '--',
};

export interface AgentEmbedFileSnapshot {
  readonly content: string;
  readonly mtimeMs: number;
}

export interface AgentEmbedTransformOptions {
  readonly cwd?: string;
  readonly locale?: SupportedLocale;
  /** Optional file reader injected by unit tests; receives the resolved companion `.md` path. */
  readonly readFileFn?: (resolvedPath: string) => AgentEmbedFileSnapshot | null;
}

interface CacheEntry {
  readonly mtimeMs: number;
  readonly output: string;
}

const defaultEmbedCache = new Map<string, CacheEntry>();

function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    const lower = entity.toLowerCase();
    return NAMED_HTML_ENTITIES[lower] ?? full;
  });
}

function defaultReadLocalText(resolvedPath: string): AgentEmbedFileSnapshot | null {
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size < 0 || st.size > MAX_AGENT_EMBED_BYTES) {
      return null;
    }
    const content = readFileSync(resolvedPath, 'utf8');
    return { content, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function resolveCompanionMarkdownPath(targetPath: string): string | null {
  const ext = path.extname(targetPath).toLowerCase();
  if (ext !== '.html' && ext !== '.htm') {
    return null;
  }
  return `${targetPath.slice(0, -ext.length)}.md`;
}

function parseTagAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_RE.exec(rawAttrs)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(rawVal.trim());
  }
  return attrs;
}

function resolveEmbedTarget(
  rawTarget: string,
  cwd: string,
): { readonly resolvedPath: string; readonly fileUrl: string } | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || UNSAFE_EMBED_CONTROL_RE.test(trimmed)) {
    return null;
  }

  if (/^file:\/\//i.test(trimmed)) {
    const normalized = trimmed.replace(/^file:\/\/([A-Za-z]:[\\/])/i, 'file:///$1');
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'file:' || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '' && host !== 'localhost') {
      return null;
    }
    let fsPath: string;
    try {
      fsPath = fileURLToPath(parsed);
    } catch {
      return null;
    }
    if (UNSAFE_EMBED_CONTROL_RE.test(fsPath)) {
      return null;
    }
    return { resolvedPath: fsPath, fileUrl: pathToFileURL(fsPath).href };
  }

  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return null;
  }

  if (EXTERNAL_URI_SCHEME_RE.test(trimmed) && !WIN_DRIVE_PATH_RE.test(trimmed)) {
    return null;
  }

  const resolvedPath = path.resolve(cwd, trimmed);
  return { resolvedPath, fileUrl: pathToFileURL(resolvedPath).href };
}

function setCachedEmbedOutput(key: string, entry: CacheEntry): void {
  if (defaultEmbedCache.size >= MAX_EMBED_CACHE_ENTRIES) {
    const oldestKey = defaultEmbedCache.keys().next().value;
    if (oldestKey !== undefined) {
      defaultEmbedCache.delete(oldestKey);
    }
  }
  defaultEmbedCache.set(key, entry);
}

function renderSingleEmbed(
  rawAttrs: string,
  innerText: string,
  options: AgentEmbedTransformOptions,
): string {
  const locale: SupportedLocale = options.locale ?? 'en';
  const tr = createTranslator(locale);
  const interactiveLabel = tr('transcript.embed.interactive');
  const attrs = parseTagAttributes(rawAttrs);
  const rawTarget = attrs['src'] || attrs['path'] || attrs['file'] || attrs['href'] || '';
  const titleAttr = attrs['title'] || attrs['label'] || '';

  if (!rawTarget) {
    const cleanInner = innerText.trim();
    return cleanInner || `> ${interactiveLabel}`;
  }

  const cwd = options.cwd || process.cwd();
  const resolved = resolveEmbedTarget(rawTarget, cwd);
  if (!resolved) {
    const safeTitle = titleAttr.replace(UNSAFE_EMBED_CONTROL_GLOBAL_RE, '').trim();
    return safeTitle ? `> ${interactiveLabel}: ${safeTitle}` : `> ${interactiveLabel}`;
  }

  const { resolvedPath, fileUrl } = resolved;
  const label = titleAttr || path.basename(resolvedPath) || rawTarget;
  const fallbackNotice = `> ${interactiveLabel}: [${label}](${fileUrl})`;

  const companionMdPath = resolveCompanionMarkdownPath(resolvedPath);
  if (!companionMdPath) {
    return fallbackNotice;
  }

  const customReader = options.readFileFn;
  if (!customReader) {
    let stMtime: number | null = null;
    try {
      const st = statSync(companionMdPath);
      if (st.isFile() && st.size >= 0 && st.size <= MAX_AGENT_EMBED_BYTES) {
        stMtime = st.mtimeMs;
      }
    } catch {
      stMtime = null;
    }
    if (stMtime === null) {
      return fallbackNotice;
    }
    const cacheKey = `${companionMdPath}\0${locale}`;
    const cached = defaultEmbedCache.get(cacheKey);
    if (cached && cached.mtimeMs === stMtime) {
      return cached.output;
    }
    const snapshot = defaultReadLocalText(companionMdPath);
    if (!snapshot) {
      return fallbackNotice;
    }
    const output = snapshot.content.trim() || fallbackNotice;
    setCachedEmbedOutput(cacheKey, { mtimeMs: snapshot.mtimeMs, output });
    return output;
  }

  const snapshot = customReader(companionMdPath);
  if (!snapshot) {
    return fallbackNotice;
  }
  return snapshot.content.trim() || fallbackNotice;
}

function replaceEmbedsOutsideCode(
  segment: string,
  options: AgentEmbedTransformOptions,
): string {
  AGENT_EMBED_TAG_RE.lastIndex = 0;
  return segment.replace(
    AGENT_EMBED_TAG_RE,
    (_full, rawAttrs: string, innerText: string | undefined) => {
      return `\n\n${renderSingleEmbed(rawAttrs, innerText ?? '', options)}\n\n`;
    },
  );
}

function transformInlineCodeAware(
  chunk: string,
  options: AgentEmbedTransformOptions,
): string {
  if (!/<agent-embed\b/i.test(chunk)) {
    return chunk;
  }

  let result = '';
  let plainStart = 0;
  let i = 0;

  while (i < chunk.length) {
    if (chunk[i] !== '`') {
      i += 1;
      continue;
    }

    let tickCount = 1;
    while (i + tickCount < chunk.length && chunk[i + tickCount] === '`') {
      tickCount += 1;
    }

    let j = i + tickCount;
    let closePos = -1;
    while (j < chunk.length) {
      if (chunk[j] === '\n' && chunk[j + 1] === '\n') {
        break;
      }
      if (chunk[j] === '`') {
        let closeTicks = 1;
        while (j + closeTicks < chunk.length && chunk[j + closeTicks] === '`') {
          closeTicks += 1;
        }
        if (closeTicks === tickCount) {
          closePos = j + closeTicks;
          break;
        }
        j += closeTicks;
        continue;
      }
      j += 1;
    }

    if (closePos !== -1) {
      if (i > plainStart) {
        result += replaceEmbedsOutsideCode(chunk.slice(plainStart, i), options);
      }
      result += chunk.slice(i, closePos);
      plainStart = closePos;
      i = closePos;
    } else {
      i += tickCount;
    }
  }

  if (plainStart < chunk.length) {
    result += replaceEmbedsOutsideCode(chunk.slice(plainStart), options);
  }
  return result;
}

/**
 * Transforms local HTML `<agent-embed>` tags outside fenced/inline code blocks
 * (aligned with `agy 1.6.2`): renders the sibling `.md` file saved next to the
 * HTML file when present, and otherwise displays a clickable `file://` link.
 */
export function transformAgentEmbedsInMarkdown(
  text: string,
  options: AgentEmbedTransformOptions = {},
): string {
  if (!/<agent-embed\b/i.test(text)) {
    return text;
  }

  const lines = text.split('\n');
  const outChunks: string[] = [];
  let plainLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const flushPlain = (): void => {
    if (plainLines.length === 0) return;
    outChunks.push(transformInlineCodeAware(plainLines.join('\n'), options));
    plainLines = [];
  };

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const info = openMatch[2] ?? '';
        const isValidBacktickFence = marker[0] !== '`' || !info.includes('`');
        if (isValidBacktickFence) {
          flushPlain();
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          outChunks.push(line);
          continue;
        }
      }
      plainLines.push(line);
    } else {
      outChunks.push(line);
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1]![0] === fenceChar &&
        closeMatch[1]!.length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  flushPlain();
  return outChunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
