import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTranslator, type SupportedLocale } from '../i18n';

const MAX_AGENT_EMBED_HTML_BYTES = 1_048_576;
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
  readonly html: string;
  readonly mtimeMs: number;
}

export interface AgentEmbedTransformOptions {
  readonly cwd?: string;
  readonly locale?: SupportedLocale;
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

function defaultReadLocalHtml(resolvedPath: string): AgentEmbedFileSnapshot | null {
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size < 0 || st.size > MAX_AGENT_EMBED_HTML_BYTES) {
      return null;
    }
    const html = readFileSync(resolvedPath, 'utf8');
    return { html, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function isInteractiveHtmlWidget(html: string): boolean {
  if (/<\s*(?:script|canvas|iframe|form|input|select|textarea|button)\b/i.test(html)) {
    return true;
  }
  return /<[a-z][^>]*\son[a-z]+\s*=/i.test(html);
}

function convertInlineHtmlToMarkdown(rawHtml: string): string {
  let out = rawHtml;
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<br\s*\/?>/gi, ' ');
  out = out.replace(
    /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, dq: string | undefined, sq: string | undefined, uq: string | undefined, body: string) => {
      const href = decodeHtmlEntities((dq ?? sq ?? uq ?? '').trim());
      const text = convertInlineHtmlToMarkdown(body).trim();
      if (!href) return text;
      return `[${text || href}](${href})`;
    },
  );
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
    const clean = convertInlineHtmlToMarkdown(inner).trim();
    return clean ? `**${clean}**` : '';
  });
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
    const clean = convertInlineHtmlToMarkdown(inner).trim();
    return clean ? `*${clean}*` : '';
  });
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    if (!text) return '';
    return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
  });
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);
  return out.replace(/\s+/g, ' ').trim();
}

function formatTableMarkdown(tableHtml: string): string {
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows: string[][] = [];

  for (const rowMatch of rowMatches) {
    const cellMatches = [...rowMatch[1]!.matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)];
    if (cellMatches.length === 0) continue;
    const cells = cellMatches.map(cm =>
      convertInlineHtmlToMarkdown(cm[1]!).replace(/\|/g, '\\|'),
    );
    rows.push(cells);
  }

  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map(r => r.length));
  if (colCount === 0) return '';

  const padRow = (cells: readonly string[]): string => {
    const padded = Array.from({ length: colCount }, (_, i) => cells[i] ?? '');
    return `| ${padded.join(' | ')} |`;
  };

  const lines: string[] = [];
  lines.push(padRow(rows[0]!));
  lines.push(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`);
  for (let i = 1; i < rows.length; i++) {
    lines.push(padRow(rows[i]!));
  }
  return lines.join('\n');
}

export function convertStaticHtmlToMarkdown(html: string): string {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let out = bodyMatch ? bodyMatch[1]! : html;

  out = out.replace(/<!--[\s\S]*?-->/g, '');
  out = out.replace(/<(?:head|style|noscript|title)\b[^>]*>[\s\S]*?<\/(?:head|style|noscript|title)>/gi, '');

  const placeholders: string[] = [];
  const stashBlock = (blockMd: string): string => {
    const token = `\u0000EMBED_BLOCK_${placeholders.length}\u0000`;
    placeholders.push(blockMd);
    return `\n\n${token}\n\n`;
  };

  out = out.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch = /<code\b[^>]*class\s*=\s*(?:"[^"]*language-([a-zA-Z0-9_-]+)[^"]*"|'[^']*language-([a-zA-Z0-9_-]+)[^']*')/i.exec(inner);
    const lang = langMatch?.[1] ?? langMatch?.[2] ?? '';
    const rawCode = decodeHtmlEntities(
      inner.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''),
    ).replace(/^\n+|\n+$/g, '');
    if (!rawCode) return '';
    return stashBlock(`\`\`\`${lang}\n${rawCode}\n\`\`\``);
  });

  out = out.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, match => {
    const tableMd = formatTableMarkdown(match);
    return tableMd ? stashBlock(tableMd) : '';
  });

  out = out.replace(/<(ol|ul)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, tag: string, inner: string) => {
    const isOrdered = tag.toLowerCase() === 'ol';
    const items = [...inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)];
    if (items.length === 0) return '';
    const lines = items
      .map((item, idx) => {
        const text = convertInlineHtmlToMarkdown(item[1]!);
        if (!text) return '';
        return isOrdered ? `${idx + 1}. ${text}` : `- ${text}`;
      })
      .filter(Boolean);
    return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
  });

  out = out.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, levelStr: string, inner: string) => {
    const level = Number(levelStr);
    const text = convertInlineHtmlToMarkdown(inner);
    if (!text) return '';
    return `\n\n${'#'.repeat(level)} ${text}\n\n`;
  });

  out = out.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = convertInlineHtmlToMarkdown(inner);
    if (!text) return '';
    return `\n\n> ${text}\n\n`;
  });

  out = out.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  out = out.replace(/<br\s*\/?>/gi, '\n');

  out = out.replace(
    /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, dq: string | undefined, sq: string | undefined, uq: string | undefined, body: string) => {
      const href = decodeHtmlEntities((dq ?? sq ?? uq ?? '').trim());
      const text = convertInlineHtmlToMarkdown(body);
      if (!href) return text;
      return `[${text || href}](${href})`;
    },
  );
  out = out.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner: string) => {
    const text = convertInlineHtmlToMarkdown(inner);
    return text ? `**${text}**` : '';
  });
  out = out.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, (_m, inner: string) => {
    const text = convertInlineHtmlToMarkdown(inner);
    return text ? `*${text}*` : '';
  });
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim();
    if (!text) return '';
    return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
  });

  out = out.replace(/<(?:p|div|section|article|header|footer|aside|main)\b[^>]*>/gi, '\n\n');
  out = out.replace(/<\/(?:p|div|section|article|header|footer|aside|main|li|tr)>/gi, '\n\n');
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);

  out = out
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n');

  out = out.replace(/\u0000EMBED_BLOCK_(\d+)\u0000/g, (_m, idxStr: string) => {
    return placeholders[Number(idxStr)] ?? '';
  });

  return out.replace(/\n{3,}/g, '\n\n').trim();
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

  const customReader = options.readFileFn;
  if (!customReader) {
    let stMtime: number | null = null;
    try {
      const st = statSync(resolvedPath);
      if (st.isFile() && st.size >= 0 && st.size <= MAX_AGENT_EMBED_HTML_BYTES) {
        stMtime = st.mtimeMs;
      }
    } catch {
      stMtime = null;
    }
    if (stMtime === null) {
      return fallbackNotice;
    }
    const cacheKey = `${resolvedPath}\0${locale}`;
    const cached = defaultEmbedCache.get(cacheKey);
    if (cached && cached.mtimeMs === stMtime) {
      return cached.output;
    }
    const snapshot = defaultReadLocalHtml(resolvedPath);
    if (!snapshot) {
      return fallbackNotice;
    }
    const output = isInteractiveHtmlWidget(snapshot.html)
      ? fallbackNotice
      : convertStaticHtmlToMarkdown(snapshot.html) || fallbackNotice;
    setCachedEmbedOutput(cacheKey, { mtimeMs: snapshot.mtimeMs, output });
    return output;
  }

  const snapshot = customReader(resolvedPath);
  if (!snapshot) {
    return fallbackNotice;
  }
  if (isInteractiveHtmlWidget(snapshot.html)) {
    return fallbackNotice;
  }
  return convertStaticHtmlToMarkdown(snapshot.html) || fallbackNotice;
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
 * Transforms local HTML `<agent-embed>` tags outside fenced/inline code blocks into
 * inline Markdown (for static reports/tables) or an `"Interactive widget"` notice with
 * a clickable `file://` link (aligned with `agy 1.5.29`).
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
