import { fileURLToPath } from 'node:url';

export const IMAGE_PATH_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
export const PASTE_COLLAPSE_MAX_LINES = 10;
export const PASTE_COLLAPSE_MAX_CHARS = 1000;

const SHELL_ESCAPED_PATH_CHAR_RE = /\\([\\\s'"()[\]{}&;<>|?*!$`])/g;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const FILE_URI_RE = /^file:\/\//i;
const ABSOLUTE_PATH_PREFIX_SOURCE = String.raw`(?:\/|~\/|file:\/\/|\\\\|[A-Za-z]:[\\/])`;
const ABSOLUTE_PATH_PREFIX_RE = new RegExp(`^${ABSOLUTE_PATH_PREFIX_SOURCE}`);
const INTERIOR_PATH_ANCHOR_RE = new RegExp(
  String.raw`(?<!\\)\s(?:${ABSOLUTE_PATH_PREFIX_SOURCE}|\.\.?[\\/])`,
);

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_PATH_EXT_RE.test(filePath.trim());
}

export function normalizePasteText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

function isSeparatorChar(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

export function normalizePastedPath(raw: string): string {
  const trimmed = raw.trim();
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  const unquoted =
    trimmed.length > 1 && (first === '"' || first === "'") && last === first
      ? trimmed.slice(1, -1)
      : trimmed;

  if (FILE_URI_RE.test(unquoted)) {
    const twoSlashWinMatch = /^file:\/\/([A-Za-z]:(?:[\\/].*)?)$/i.exec(unquoted);
    if (twoSlashWinMatch && twoSlashWinMatch[1]) {
      const normalizedUri = `file:///${twoSlashWinMatch[1].replace(/\\/g, '/')}`;
      try {
        return fileURLToPath(normalizedUri, { windows: true });
      } catch {
        // Fall through on malformed percent encoding
      }
    }
    try {
      return fileURLToPath(unquoted);
    } catch {
      // Handle POSIX file:///... URLs on Windows callers
      try {
        return fileURLToPath(unquoted, { windows: false });
      } catch {
        // Fall through to shell unescape on malformed URIs
      }
    }
  }

  const normalizedHome = unquoted.startsWith('\\~/') ? unquoted.slice(1) : unquoted;
  return normalizedHome.replace(SHELL_ESCAPED_PATH_CHAR_RE, '$1');
}

function isExplicitLocalPath(value: string): boolean {
  if (ABSOLUTE_PATH_PREFIX_RE.test(value) || /^\.\.?[\\/]/.test(value)) return true;
  if (URI_SCHEME_RE.test(value)) return false;
  return value.includes('\\');
}

function splitPastedPathSegments(payload: string): string[] | undefined {
  const segments: string[] = [];
  let segment = '';
  let quote: string | undefined;
  let escaped = false;

  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i]!;
    if (escaped) {
      segment += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      segment += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      segment += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      segment += ch;
      quote = ch;
      continue;
    }
    if (isSeparatorChar(ch)) {
      if (segment) {
        segments.push(segment);
        segment = '';
      }
      continue;
    }
    segment += ch;
  }

  if (escaped || quote) return undefined;
  if (segment) segments.push(segment);
  return segments.length > 0 ? segments : undefined;
}

/**
 * Extracts explicit whitespace/quoted path segments when every token is an anchored
 * local path or Windows path; returns `undefined` for ordinary prose or URLs.
 */
export function extractPastePathsFromText(text: string): string[] | undefined {
  const pasted = text.trim();
  if (!pasted) return undefined;

  const segments = splitPastedPathSegments(pasted);
  if (!segments) return undefined;

  const paths: string[] = [];
  for (const segment of segments) {
    const normalized = normalizePastedPath(segment);
    if (!normalized || !isExplicitLocalPath(normalized)) return undefined;
    paths.push(normalized);
  }
  return paths;
}

/**
 * Handles a single-line pasted absolute path containing unescaped spaces
 * (such as macOS screenshots), while rejecting multi-path strings and URLs.
 */
export function extractWholeTextPath(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || !ABSOLUTE_PATH_PREFIX_RE.test(trimmed)) {
    return undefined;
  }
  if (INTERIOR_PATH_ANCHOR_RE.test(trimmed)) return undefined;
  const whole = normalizePastedPath(trimmed);
  return whole && isExplicitLocalPath(whole) ? whole : undefined;
}

/**
 * Extracts pasted or dragged image file paths when all segments target supported
 * image extensions (`.png`, `.jpg`/`.jpeg`, `.gif`, `.webp`).
 */
export function extractImagePastePathsFromText(text: string): string[] | undefined {
  const paths = extractPastePathsFromText(text);
  if (paths !== undefined) {
    return paths.every(isImageFilePath) ? paths : undefined;
  }
  const whole = extractWholeTextPath(text);
  return whole && isImageFilePath(whole) ? [whole] : undefined;
}

/**
 * Extracts candidate local file paths from pasted or dragged text so callers
 * can verify regular-file existence before attaching.
 */
export function extractCandidateFilePathsFromText(text: string): string[] | undefined {
  const paths = extractPastePathsFromText(text);
  if (paths !== undefined) return paths;
  const whole = extractWholeTextPath(text);
  return whole ? [whole] : undefined;
}

/**
 * Returns true when pasted text spans enough lines or characters to collapse
 * into a compact paste chip in the composer.
 */
export function shouldCollapsePaste(raw: string): boolean {
  const normalized = normalizePasteText(raw);
  if (!normalized) return false;
  if (normalized.length > PASTE_COLLAPSE_MAX_CHARS) return true;
  return normalized.split('\n').length > PASTE_COLLAPSE_MAX_LINES;
}

export interface PasteChipPreview {
  readonly preview: string;
  readonly lineCount: number;
  readonly caption: string;
}

export function buildPasteChipPreview(text: string, maxLines = 3): PasteChipPreview {
  const normalized = normalizePasteText(text);
  const lines = normalized.split('\n');
  const lineCount = lines.length;
  const preview = lines
    .slice(0, Math.max(1, maxLines))
    .map((line) => (line.length > 80 ? `${line.slice(0, 79)}…` : line))
    .join('\n');
  const caption = lineCount > 1 ? `+${lineCount} lines` : `${normalized.length} chars`;
  return { preview, lineCount, caption };
}
