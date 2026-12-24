/**
 * Official Antigravity CLI (`agy`) release notes loader & cache.
 * Aligned with Tern `lib/acp/src/news.rs` and `app/tern-acpchat/src/app/news.rs`.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getConfigDir } from '../config/config';

export const AGY_CHANGELOG_URL =
  'https://raw.githubusercontent.com/google-antigravity/antigravity-cli/main/CHANGELOG.md';
export const RECENT_RELEASES = 5;
export const MAX_CHANGELOG_BYTES = 8 * 1024 * 1024;
export const NEWS_TIMEOUT_MS = 10_000;

const LEADING_KINDS = ['Added', 'Changed', 'Improved', 'Removed', 'Deprecated', 'Fixed'] as const;
const OTHER_GROUP = 'Other';

export type AgyNewsFetchImpl = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly pre?: string;
  readonly raw: string;
}

export interface AgyReleaseGroup {
  readonly name: string;
  readonly items: readonly string[];
}

export interface AgyReleaseNotes {
  readonly version: string;
  readonly releases: number;
  readonly groups: readonly AgyReleaseGroup[];
  readonly text: string;
}

export interface AgyNewsOptions {
  readonly currentVersion: string;
  readonly baseDir?: string;
  readonly fetchImpl?: AgyNewsFetchImpl;
  readonly maxReleases?: number;
  readonly changelogUrl?: string;
}

export function parseSemverTuple(raw: string): SemverTuple | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3]!, 10),
    ...(m[4] ? { pre: m[4] } : {}),
    raw: cleaned,
  };
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  if (a.pre && b.pre && a.pre !== b.pre) {
    return a.pre < b.pre ? -1 : 1;
  }
  return 0;
}

interface ParsedSection {
  readonly semver: SemverTuple;
  readonly body: string;
}

function splitChangelogSections(markdown: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let activeSemver: SemverTuple | null = null;
  let activeLines: string[] = [];

  const flush = (): void => {
    if (activeSemver) {
      sections.push({ semver: activeSemver, body: activeLines.join('\n').trim() });
    }
    activeSemver = null;
    activeLines = [];
  };

  for (const line of lines) {
    const headingMatch = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$|[-—(])/.exec(line);
    if (headingMatch) {
      const parsed = parseSemverTuple(headingMatch[1]!);
      if (parsed) {
        flush();
        activeSemver = parsed;
        continue;
      }
    }
    if (activeSemver) {
      activeLines.push(line);
    }
  }
  flush();
  return sections;
}

function extractGroupedItems(sections: readonly ParsedSection[]): {
  groups: AgyReleaseGroup[];
  rawText: string;
} {
  const groupOrder: string[] = [];
  const groupMap = new Map<string, string[]>();
  const addItem = (name: string, item: string): void => {
    let list = groupMap.get(name);
    if (!list) {
      list = [];
      groupMap.set(name, list);
      groupOrder.push(name);
    }
    list.push(item);
  };

  for (const section of sections) {
    const lines = section.body.split('\n');
    let heading: string | undefined;
    let currentItem: { group: string; lines: string[] } | null = null;

    const flushItem = (): void => {
      if (currentItem) {
        addItem(currentItem.group, currentItem.lines.join('\n'));
        currentItem = null;
      }
    };

    for (const line of lines) {
      const subHeading = /^###\s+(.+)$/.exec(line.trim());
      if (subHeading) {
        flushItem();
        heading = subHeading[1]!.trim();
        continue;
      }
      const bulletMatch = /^\s*[-*]\s+(.+)$/.exec(line);
      if (bulletMatch) {
        flushItem();
        const bulletText = bulletMatch[1]!.trim();
        let targetGroup = heading;
        if (!targetGroup) {
          const lead = LEADING_KINDS.find(k =>
            new RegExp(`^${k}\\b`, 'i').test(bulletText),
          );
          targetGroup = lead ?? OTHER_GROUP;
        }
        currentItem = { group: targetGroup, lines: [`- ${bulletText}`] };
        continue;
      }
      if (currentItem && /^\s{2,}\S/.test(line)) {
        currentItem.lines.push(line);
        continue;
      }
      if (line.trim().length === 0) {
        flushItem();
      }
    }
    flushItem();
  }

  const groups = groupOrder.map(name => ({
    name,
    items: groupMap.get(name) ?? [],
  }));
  const rawText = sections
    .map(s => `### v${s.semver.raw}\n\n${s.body}`)
    .join('\n\n')
    .trim();
  return { groups, rawText };
}

export function parseAgyChangelog(
  markdown: string,
  currentVersion: string,
  seenVersion?: string | null,
  maxReleases = RECENT_RELEASES,
): AgyReleaseNotes | null {
  const current = parseSemverTuple(currentVersion);
  if (!current) return null;
  const includePre = Boolean(current.pre);
  const seen = seenVersion ? parseSemverTuple(seenVersion) : null;

  const sections = splitChangelogSections(markdown)
    .filter(s => (includePre ? true : !s.semver.pre))
    .filter(s => compareSemver(s.semver, current) <= 0)
    .sort((a, b) => compareSemver(b.semver, a.semver));

  const selected = seen
    ? sections.filter(s => compareSemver(s.semver, seen) > 0)
    : sections.slice(0, Math.max(1, maxReleases));

  if (selected.length === 0) return null;

  const { groups, rawText } = extractGroupedItems(selected);
  return {
    version: selected[0]!.semver.raw,
    releases: selected.length,
    groups,
    text: groups.length > 0 ? '' : rawText,
  };
}

export function formatAgyReleaseNotesMarkdown(
  notes: AgyReleaseNotes,
  heading?: string,
): string {
  const title =
    heading ??
    (notes.releases > 1
      ? `Antigravity CLI v${notes.version} (${notes.releases} releases)`
      : `Antigravity CLI v${notes.version}`);
  const parts: string[] = [`## ${title}`];
  if (notes.groups.length > 0) {
    for (const group of notes.groups) {
      parts.push(`### ${group.name}`);
      parts.push(group.items.join('\n'));
    }
  } else if (notes.text.trim().length > 0) {
    parts.push(notes.text.trim());
  }
  return parts.join('\n\n');
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, 'utf8');
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

function getCachePath(baseDir: string): string {
  return path.join(baseDir, 'cache', 'news', 'agy-changelog.md');
}

function getSeenPath(baseDir: string): string {
  return path.join(baseDir, 'state', 'versions', 'agy');
}

function readSafeTextFile(filePath: string, maxBytes: number): string | null {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function readAgySeenVersion(baseDir: string = getConfigDir()): string | null {
  const text = readSafeTextFile(getSeenPath(baseDir), 256);
  if (!text) return null;
  return parseSemverTuple(text)?.raw ?? null;
}

export function recordAgySeenVersion(version: string, baseDir: string = getConfigDir()): void {
  const parsed = parseSemverTuple(version);
  if (!parsed) return;
  try {
    writeAtomic(getSeenPath(baseDir), parsed.raw);
  } catch {
    // non-fatal cache write error
  }
}

function cacheCoversVersion(markdown: string, currentVersion: string): boolean {
  const current = parseSemverTuple(currentVersion);
  if (!current) return false;
  const sections = splitChangelogSections(markdown);
  if (sections.length === 0) return false;
  const newest = sections.reduce((best, s) =>
    compareSemver(s.semver, best.semver) > 0 ? s : best,
  );
  return compareSemver(newest.semver, current) >= 0;
}

async function fetchChangelogText(
  url: string,
  fetchImpl: AgyNewsFetchImpl,
): Promise<string> {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'oma/0.6.0-dev' },
    signal: AbortSignal.timeout(NEWS_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Changelog fetch failed: HTTP ${res.status}`);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_CHANGELOG_BYTES) {
    throw new Error('Changelog payload exceeded 8 MiB limit');
  }
  return text;
}

export async function loadAgyReleaseNotes(
  options: AgyNewsOptions & { readonly seenVersion?: string | null },
): Promise<{ readonly ok: true; readonly notes: AgyReleaseNotes } | { readonly ok: false; readonly error: string }> {
  const baseDir = options.baseDir ?? getConfigDir();
  const cachePath = getCachePath(baseDir);
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.changelogUrl ?? AGY_CHANGELOG_URL;

  let markdown = existsSync(cachePath) ? readSafeTextFile(cachePath, MAX_CHANGELOG_BYTES) : null;
  if (!markdown || !cacheCoversVersion(markdown, options.currentVersion)) {
    try {
      markdown = await fetchChangelogText(url, fetchImpl);
      try {
        writeAtomic(cachePath, markdown);
      } catch {
        // non-fatal cache error
      }
    } catch (err) {
      if (!markdown) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  const notes = parseAgyChangelog(
    markdown,
    options.currentVersion,
    options.seenVersion,
    options.maxReleases ?? RECENT_RELEASES,
  );
  if (!notes) {
    return { ok: false, error: `No release notes found for agy v${options.currentVersion}` };
  }
  return { ok: true, notes };
}

/**
 * Check for unseen `agy` release notes after an upgrade.
 * On first run or downgrade, records `currentVersion` silently and returns `null`.
 */
export async function checkUnseenAgyNews(options: AgyNewsOptions): Promise<AgyReleaseNotes | null> {
  const baseDir = options.baseDir ?? getConfigDir();
  const current = parseSemverTuple(options.currentVersion);
  if (!current) return null;

  const seenRaw = readAgySeenVersion(baseDir);
  const seen = seenRaw ? parseSemverTuple(seenRaw) : null;
  if (!seen || compareSemver(current, seen) <= 0) {
    if (!seen || compareSemver(current, seen) !== 0) {
      recordAgySeenVersion(current.raw, baseDir);
    }
    return null;
  }

  const res = await loadAgyReleaseNotes({
    ...options,
    baseDir,
    seenVersion: seen.raw,
  });
  return res.ok ? res.notes : null;
}
