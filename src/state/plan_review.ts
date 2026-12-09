/**
 * Native Plan Review model, section/comment reducers, and session brain artifact
 * detection & persistence helpers (aligned with `omp` PlanReviewModel & `agy acp`).
 */

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import path from 'node:path';
import type { DocComment, DocJump } from '@stencil-hq/tern';
import type { ConfigOptionChoice } from '../acp/protocol';

const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MAX_UNDO = 100;
const SIDEBAR_MIN_HEADINGS = 2;

export interface PlanSection {
  readonly level: number;
  readonly title: string;
  readonly raw: string;
}

export interface PlanReviewAnnotation {
  readonly id: string;
  readonly quote: string;
  /** UTF-16 offset relative to owning section's `raw`. */
  readonly at: number;
  readonly note: string;
}

export interface ReviewSection extends PlanSection {
  readonly annotations: readonly PlanReviewAnnotation[];
}

export interface PlanArtifactMetadata {
  readonly summary?: string;
  readonly updatedAt?: string;
  readonly requestFeedback: boolean;
  readonly userFacing: boolean;
}

export interface PlanArtifactSummary {
  readonly name: string;
  readonly path: string;
  readonly updatedAtMs: number;
  readonly summary?: string;
  readonly requestFeedback: boolean;
  readonly userFacing: boolean;
}

export interface PlanReviewChoice {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly modeId?: string;
}

export interface PlanReviewUndoEntry {
  readonly source: string;
  readonly annotations: readonly (readonly PlanReviewAnnotation[])[];
  readonly deleted: readonly string[];
}

export interface PlanReviewDraftCacheEntry {
  readonly annotations: readonly {
    readonly sectionIndex: number;
    readonly sectionTitle: string;
    readonly quote: string;
    readonly at: number;
    readonly note: string;
  }[];
  readonly deleted: readonly string[];
}

export interface PlanReviewOverlayState {
  readonly artifactPath: string;
  readonly artifactName: string;
  readonly summary?: string;
  readonly kind: 'plan_review' | 'artifact_view';
  readonly artifacts: readonly PlanArtifactSummary[];
  readonly sections: readonly ReviewSection[];
  readonly titleIndex: number;
  readonly toc: readonly number[];
  readonly tocBaseLevel: number;
  readonly tocCursor: number;
  readonly jump: { readonly section: number; readonly n: number } | null;
  readonly deleted: readonly string[];
  readonly undoStack: readonly PlanReviewUndoEntry[];
  readonly nextCommentSeq: number;
  readonly docEditing: boolean;
  readonly edited: boolean;
  readonly initialContent: string;
  readonly selectedModelId: string | null;
  readonly returnModeId: string;
  readonly saving: { readonly pathDraft: string; readonly error?: string } | null;
  readonly committed: boolean;
  readonly committedLabel?: string;
  readonly statusMessage?: string;
}

export interface ArtifactWriteCandidate {
  readonly sessionId: string;
  readonly path: string;
  readonly summary?: string;
  readonly requestFeedbackConfirmed: boolean;
}

export function stripInlineMarkdown(text: string): string {
  let out = text;
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  out = out.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  out = out.replace(/<([^>\s]+)>/g, '$1');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/(\*\*|__)(.+?)\1/g, '$2');
  out = out.replace(/(\*|_)(.+?)\1/g, '$2');
  out = out.replace(/~~(.+?)~~/g, '$1');
  return out.replace(/\s+/g, ' ').trim();
}

export function parsePlanSections(text: string): PlanSection[] {
  const heads: { start: number; level: number; title: string }[] = [];
  let fence: string | undefined;
  let start = 0;
  for (const line of text.split('\n')) {
    const run = FENCE_RE.exec(line);
    if (fence) {
      if (
        run &&
        run[1]![0] === fence[0] &&
        run[1]!.length >= fence.length &&
        run[2]!.trim() === ''
      ) {
        fence = undefined;
      }
    } else if (run) {
      fence = run[1];
    } else {
      const heading = HEADING_RE.exec(line);
      if (heading) {
        heads.push({
          start,
          level: heading[1]!.length,
          title: stripInlineMarkdown(heading[2]!),
        });
      }
    }
    start += line.length + 1;
  }
  const first = heads[0]?.start ?? text.length;
  const sections: PlanSection[] =
    first > 0 ? [{ level: 0, title: '', raw: text.slice(0, first) }] : [];
  heads.forEach((h, i) => {
    sections.push({
      level: h.level,
      title: h.title,
      raw: text.slice(h.start, heads[i + 1]?.start ?? text.length),
    });
  });
  return sections;
}

export function joinPlanSections(sections: readonly PlanSection[]): string {
  const joined = sections.map(section => section.raw).join('');
  return joined === '' || joined.endsWith('\n') ? joined : `${joined}\n`;
}

export function sectionDeletionSpan(sections: readonly PlanSection[], index: number): number[] {
  const target = sections[index];
  if (!target || target.level === 0) return [];
  const span = [index];
  for (let next = index + 1; next < sections.length && sections[next]!.level > target.level; next++) {
    span.push(next);
  }
  return span;
}

function computeTocLayout(sections: readonly PlanSection[]): {
  readonly titleIndex: number;
  readonly toc: readonly number[];
  readonly tocBaseLevel: number;
} {
  const headings: number[] = [];
  sections.forEach((section, i) => {
    if (section.level >= 1) headings.push(i);
  });
  if (headings.length === 0) {
    return { titleIndex: -1, toc: [], tocBaseLevel: 1 };
  }
  const top = Math.min(...headings.map(i => sections[i]!.level));
  const topLevel = headings.filter(i => sections[i]!.level === top);
  const titleIndex = topLevel.length === 1 && headings[0] === topLevel[0] ? topLevel[0]! : -1;
  const toc = headings.filter(i => i !== titleIndex);
  const tocBaseLevel = toc.length > 0 ? Math.min(...toc.map(i => sections[i]!.level)) : 1;
  return { titleIndex, toc, tocBaseLevel };
}

function sectionStartsOf(sections: readonly PlanSection[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (const section of sections) {
    starts.push(offset);
    offset += section.raw.length;
  }
  return starts;
}

function sectionAtOffset(starts: readonly number[], offset: number): number {
  let owner = 0;
  for (let i = 0; i < starts.length; i++) {
    if (starts[i]! <= offset) owner = i;
    else break;
  }
  return owner;
}

function nearestOccurrence(text: string, needle: string, target: number): number {
  if (!needle) return -1;
  const first = text.indexOf(needle);
  if (first < 0) return -1;
  let best = first;
  let bestDist = Math.abs(first - target);
  let pos = first + 1;
  while (pos <= text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx < 0) break;
    const dist = Math.abs(idx - target);
    if (dist < bestDist) {
      best = idx;
      bestDist = dist;
    }
    pos = idx + 1;
  }
  return best;
}

function pushUndoEntry(
  stack: readonly PlanReviewUndoEntry[],
  state: PlanReviewOverlayState,
): readonly PlanReviewUndoEntry[] {
  const entry: PlanReviewUndoEntry = {
    source: getPlanReviewSource(state),
    annotations: state.sections.map(s => s.annotations.map(a => ({ ...a }))),
    deleted: [...state.deleted],
  };
  const next = stack.length >= MAX_UNDO ? stack.slice(stack.length - MAX_UNDO + 1) : [...stack];
  next.push(entry);
  return next;
}

export function createPlanReviewState(opts: {
  readonly artifactPath: string;
  readonly artifactName: string;
  readonly summary?: string;
  readonly kind: 'plan_review' | 'artifact_view';
  readonly artifacts: readonly PlanArtifactSummary[];
  readonly content: string;
  readonly selectedModelId: string | null;
  readonly returnModeId: string;
  readonly draft?: PlanReviewDraftCacheEntry;
}): PlanReviewOverlayState {
  const parsed = parsePlanSections(opts.content);
  const layout = computeTocLayout(parsed);
  const sections: ReviewSection[] = parsed.map(s => ({ ...s, annotations: [] }));
  const starts = sectionStartsOf(sections);
  const source = sections.map(s => s.raw).join('');
  let nextSeq = 0;
  const deleted = opts.draft ? [...opts.draft.deleted] : [];

  if (opts.draft && opts.draft.annotations.length > 0) {
    const grouped: PlanReviewAnnotation[][] = sections.map(() => []);
    for (const entry of opts.draft.annotations) {
      const note = entry.note.trim();
      if (!note || !entry.quote) continue;
      let targetIdx =
        entry.sectionIndex >= 0 &&
        entry.sectionIndex < sections.length &&
        sections[entry.sectionIndex]!.title === entry.sectionTitle
          ? entry.sectionIndex
          : sections.findIndex(s => s.title === entry.sectionTitle);
      if (targetIdx < 0) targetIdx = 0;
      const baseStart = starts[targetIdx] ?? 0;
      const stored = baseStart + Math.max(0, Math.trunc(entry.at));
      const found = source.startsWith(entry.quote, stored)
        ? stored
        : nearestOccurrence(source, entry.quote, stored);
      if (found < 0) continue;
      const owner = sectionAtOffset(starts, found);
      grouped[owner]!.push({
        id: `c${++nextSeq}`,
        quote: entry.quote,
        at: found - starts[owner]!,
        note,
      });
    }
    for (let i = 0; i < sections.length; i++) {
      if (grouped[i]!.length > 0) {
        sections[i] = { ...sections[i]!, annotations: grouped[i]! };
      }
    }
  }

  return {
    artifactPath: opts.artifactPath,
    artifactName: opts.artifactName,
    ...(opts.summary ? { summary: opts.summary } : {}),
    kind: opts.kind,
    artifacts: opts.artifacts,
    sections,
    titleIndex: layout.titleIndex,
    toc: layout.toc,
    tocBaseLevel: layout.tocBaseLevel,
    tocCursor: 0,
    jump: null,
    deleted,
    undoStack: [],
    nextCommentSeq: nextSeq,
    docEditing: false,
    edited: false,
    initialContent: opts.content,
    selectedModelId: opts.selectedModelId,
    returnModeId: opts.returnModeId,
    saving: null,
    committed: false,
  };
}

export function getPlanReviewTitle(state: PlanReviewOverlayState): string {
  const heading =
    state.titleIndex >= 0 ? state.sections[state.titleIndex]?.title : undefined;
  const raw = heading || state.artifactName || 'Plan review';
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned || 'Plan review';
}

export function getPlanReviewSource(state: PlanReviewOverlayState): string {
  return state.sections.map(s => s.raw).join('');
}

export function getPlanReviewContent(state: PlanReviewOverlayState): string {
  return joinPlanSections(state.sections);
}

export function getPlanReviewTitleLine(
  state: PlanReviewOverlayState,
): { readonly start: number; readonly line: string } | undefined {
  if (state.titleIndex < 0) return undefined;
  const section = state.sections[state.titleIndex];
  if (!section) return undefined;
  const newline = section.raw.indexOf('\n');
  return {
    start: sectionStartsOf(state.sections)[state.titleIndex]!,
    line: newline < 0 ? section.raw : section.raw.slice(0, newline + 1),
  };
}

export function getPlanReviewDocText(state: PlanReviewOverlayState): string {
  const title = getPlanReviewTitleLine(state);
  const source = getPlanReviewSource(state);
  return title
    ? source.slice(0, title.start) + source.slice(title.start + title.line.length)
    : source;
}

export function getPlanReviewDocComments(state: PlanReviewOverlayState): DocComment[] {
  const title = getPlanReviewTitleLine(state);
  const starts = sectionStartsOf(state.sections);
  const comments: DocComment[] = [];
  state.sections.forEach((section, index) => {
    for (const annotation of section.annotations) {
      let at = starts[index]! + annotation.at;
      if (title && at >= title.start) {
        at = at < title.start + title.line.length ? title.start : at - title.line.length;
      }
      comments.push({
        id: annotation.id,
        quote: annotation.quote,
        at,
        note: annotation.note,
      });
    }
  });
  return comments;
}

export function getPlanReviewDocJump(state: PlanReviewOverlayState): DocJump | undefined {
  const jump = state.jump;
  if (!jump) return undefined;
  let heading = 0;
  const limit = Math.min(jump.section, state.sections.length);
  for (let i = 0; i < limit; i++) {
    if (state.sections[i]!.level >= 1 && i !== state.titleIndex) {
      heading += 1;
    }
  }
  return { heading, n: jump.n };
}

export function countPlanReviewComments(state: PlanReviewOverlayState): number {
  let count = 0;
  for (const s of state.sections) count += s.annotations.length;
  return count;
}

export function isPlanReviewSidebarShown(state: PlanReviewOverlayState): boolean {
  return state.toc.length >= SIDEBAR_MIN_HEADINGS && countPlanReviewComments(state) === 0;
}

export function hasPlanReviewFeedback(state: PlanReviewOverlayState): boolean {
  return countPlanReviewComments(state) > 0 || state.deleted.length > 0;
}

export function buildPlanReviewChoices(
  availableModes: readonly ConfigOptionChoice[],
  returnModeId: string,
): PlanReviewChoice[] {
  const nonPlan = availableModes.filter(m => m.value !== 'plan');
  const effectiveModes: readonly ConfigOptionChoice[] =
    nonPlan.length > 0
      ? nonPlan
      : [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
        ];
  const sorted = [...effectiveModes].sort((a, b) => {
    if (a.value === returnModeId && b.value !== returnModeId) return -1;
    if (b.value === returnModeId && a.value !== returnModeId) return 1;
    return 0;
  });
  const choices: PlanReviewChoice[] = sorted.map(m => ({
    id: `approve:${m.value}`,
    label: `Approve (${m.name})`,
    ...(m.description ? { detail: m.description } : {}),
    modeId: m.value,
  }));
  choices.push({
    id: 'approve:keep',
    label: 'Approve (Keep Plan mode)',
    detail: 'Stay in Plan mode while replying',
  });
  return choices;
}

function quoteFirstLine(quote: string): string {
  const nl = quote.indexOf('\n');
  return nl < 0 ? quote : `${quote.slice(0, nl)}…`;
}

export function buildPlanReviewFeedback(state: PlanReviewOverlayState): string {
  const annotated = state.sections.filter(s => s.annotations.length > 0);
  if (annotated.length === 0 && state.deleted.length === 0) return '';
  let feedback = 'Refinement feedback on the plan:\n';
  if (state.deleted.length > 0) {
    feedback += '\nRemove these sections:\n';
    for (const title of state.deleted) {
      feedback += `- ${title}\n`;
    }
  }
  for (const section of annotated) {
    feedback += `\n## ${section.title || 'Plan preamble'}\n`;
    for (const annotation of section.annotations) {
      feedback += `> "${quoteFirstLine(annotation.quote)}"\n`;
      if (!annotation.note.includes('\n')) {
        feedback += `- ${annotation.note}\n`;
      } else {
        let fence = '```';
        while (annotation.note.includes(fence)) fence += '`';
        feedback += `${fence}md\n${annotation.note}\n${fence}\n`;
      }
    }
  }
  return feedback;
}

export function buildPlanApprovePrompt(state: PlanReviewOverlayState): string {
  if (state.edited) {
    return `I have edited ${state.artifactName} locally on disk and approved it. Proceed with executing the plan based on the updated ${state.artifactName} file.`;
  }
  return `Plan approved. Proceed with executing ${state.artifactName}.`;
}

export function buildPlanRefinePrompt(state: PlanReviewOverlayState): string {
  const parts: string[] = [];
  if (state.edited) {
    parts.push(`I have edited ${state.artifactName} locally on disk.`);
  }
  const feedback = buildPlanReviewFeedback(state).trim();
  if (feedback) {
    parts.push(feedback);
  }
  parts.push(
    `Please revise ${state.artifactName} to address the feedback and request review again before executing.`,
  );
  return parts.join('\n\n');
}

export function extractPlanReviewDraftCache(
  state: PlanReviewOverlayState,
): PlanReviewDraftCacheEntry | null {
  const annotations: {
    readonly sectionIndex: number;
    readonly sectionTitle: string;
    readonly quote: string;
    readonly at: number;
    readonly note: string;
  }[] = [];
  state.sections.forEach((section, sectionIndex) => {
    for (const a of section.annotations) {
      annotations.push({
        sectionIndex,
        sectionTitle: section.title,
        quote: a.quote,
        at: a.at,
        note: a.note,
      });
    }
  });
  if (annotations.length === 0 && state.deleted.length === 0) return null;
  return { annotations, deleted: [...state.deleted] };
}

export function applyPlanDocChange(
  state: PlanReviewOverlayState,
  docText: string,
): PlanReviewOverlayState {
  if (state.committed) return state;
  const previous = getPlanReviewSource(state);
  const title = getPlanReviewTitleLine(state);
  let next = docText;
  if (title) {
    const prefixBeforeTitle = previous.slice(0, title.start);
    const at = docText.startsWith(prefixBeforeTitle) ? title.start : 0;
    const rest = docText.slice(at);
    const titlePart = rest && !title.line.endsWith('\n') ? `${title.line}\n` : title.line;
    next = docText.slice(0, at) + titlePart + rest;
  }
  if (next === previous) return state;

  const oldStarts = sectionStartsOf(state.sections);
  const carried = state.sections.flatMap((section, index) =>
    section.annotations.map(annotation => ({ annotation, index })),
  );

  const limit = Math.min(previous.length, next.length);
  let prefix = 0;
  while (prefix < limit && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    previous.charCodeAt(previous.length - 1 - suffix) ===
      next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  const delta = next.length - previous.length;
  const editEnd = previous.length - suffix;
  const mapOffset = (offset: number): number =>
    offset <= prefix ? offset : offset >= editEnd ? offset + delta : prefix;

  const parsed = parsePlanSections(next);
  const layout = computeTocLayout(parsed);
  const nextSections: ReviewSection[] = parsed.map(s => ({ ...s, annotations: [] }));
  const nextStarts = sectionStartsOf(nextSections);
  const buckets: PlanReviewAnnotation[][] = nextSections.map(() => []);

  for (const { annotation, index } of carried) {
    const oldAt = oldStarts[index]! + annotation.at;
    const untouched = oldAt + annotation.quote.length <= prefix || oldAt >= editEnd;
    const found = untouched
      ? mapOffset(oldAt)
      : nearestOccurrence(next, annotation.quote, mapOffset(oldAt));
    const at = found >= 0 ? found : Math.min(mapOffset(oldAt), next.length);
    const owner = sectionAtOffset(nextStarts, at);
    buckets[owner]!.push({ ...annotation, at: at - nextStarts[owner]! });
  }
  for (let i = 0; i < nextSections.length; i++) {
    if (buckets[i]!.length > 0) {
      nextSections[i] = { ...nextSections[i]!, annotations: buckets[i]! };
    }
  }

  return {
    ...state,
    sections: nextSections,
    titleIndex: layout.titleIndex,
    toc: layout.toc,
    tocBaseLevel: layout.tocBaseLevel,
    tocCursor: Math.min(state.tocCursor, Math.max(0, layout.toc.length - 1)),
    undoStack: pushUndoEntry(state.undoStack, state),
    edited: joinPlanSections(nextSections) !== state.initialContent,
  };
}

export function addPlanComment(
  state: PlanReviewOverlayState,
  quote: string,
  docAt: number,
  note: string,
): PlanReviewOverlayState {
  if (state.committed) return state;
  const trimmed = note.trim();
  if (!trimmed || !quote) return state;
  const title = getPlanReviewTitleLine(state);
  const source = getPlanReviewSource(state);
  const clampedDocAt = Math.max(0, Math.trunc(docAt));
  const offset = Math.min(
    title && clampedDocAt >= title.start ? clampedDocAt + title.line.length : clampedDocAt,
    source.length,
  );
  const starts = sectionStartsOf(state.sections);
  const owner = sectionAtOffset(starts, offset);
  const section = state.sections[owner];
  if (!section) return state;

  const nextSeq = state.nextCommentSeq + 1;
  const nextAnnotation: PlanReviewAnnotation = {
    id: `c${nextSeq}`,
    quote,
    at: offset - starts[owner]!,
    note: trimmed,
  };
  const nextSections = state.sections.map((s, idx) =>
    idx === owner ? { ...s, annotations: [...s.annotations, nextAnnotation] } : s,
  );

  return {
    ...state,
    sections: nextSections,
    undoStack: pushUndoEntry(state.undoStack, state),
    nextCommentSeq: nextSeq,
  };
}

export function updatePlanComment(
  state: PlanReviewOverlayState,
  commentId: string,
  note: string,
): PlanReviewOverlayState {
  if (state.committed) return state;
  const trimmed = note.trim();
  for (let sIdx = 0; sIdx < state.sections.length; sIdx++) {
    const section = state.sections[sIdx]!;
    const aIdx = section.annotations.findIndex(a => a.id === commentId);
    if (aIdx < 0) continue;
    const existing = section.annotations[aIdx]!;
    if (trimmed === existing.note) return state;

    const nextAnnotations = trimmed
      ? section.annotations.map((a, i) => (i === aIdx ? { ...a, note: trimmed } : a))
      : section.annotations.filter((_, i) => i !== aIdx);
    const nextSections = state.sections.map((s, i) =>
      i === sIdx ? { ...s, annotations: nextAnnotations } : s,
    );
    return {
      ...state,
      sections: nextSections,
      undoStack: pushUndoEntry(state.undoStack, state),
    };
  }
  return state;
}

export function removePlanComment(
  state: PlanReviewOverlayState,
  commentId: string,
): PlanReviewOverlayState {
  return updatePlanComment(state, commentId, '');
}

export function selectPlanTocIndex(
  state: PlanReviewOverlayState,
  tocPos: number,
): PlanReviewOverlayState {
  if (state.toc.length === 0) return state;
  const clamped = Math.max(0, Math.min(tocPos, state.toc.length - 1));
  const section = state.toc[clamped];
  if (section === undefined) return state;
  return {
    ...state,
    tocCursor: clamped,
    jump: { section, n: (state.jump?.n ?? 0) + 1 },
  };
}

export function movePlanTocCursor(
  state: PlanReviewOverlayState,
  delta: number,
): PlanReviewOverlayState {
  return selectPlanTocIndex(state, state.tocCursor + delta);
}

export function deletePlanTocSection(state: PlanReviewOverlayState): PlanReviewOverlayState {
  if (state.committed) return state;
  const targetSectionIdx = state.toc[state.tocCursor];
  if (targetSectionIdx === undefined) return state;
  const span = sectionDeletionSpan(state.sections, targetSectionIdx);
  if (span.length === 0) return state;

  const spanSet = new Set(span);
  const newlyDeleted: string[] = [];
  for (const idx of span) {
    const s = state.sections[idx]!;
    if (s.level >= 1 && s.title) newlyDeleted.push(s.title);
  }
  const nextSections = state.sections.filter((_, idx) => !spanSet.has(idx));
  const layout = computeTocLayout(nextSections);
  const nextCursor = Math.min(state.tocCursor, Math.max(0, layout.toc.length - 1));
  const jumpSection = layout.toc[nextCursor];

  return {
    ...state,
    sections: nextSections,
    titleIndex: layout.titleIndex,
    toc: layout.toc,
    tocBaseLevel: layout.tocBaseLevel,
    tocCursor: nextCursor,
    jump:
      jumpSection !== undefined
        ? { section: jumpSection, n: (state.jump?.n ?? 0) + 1 }
        : state.jump,
    deleted: [...state.deleted, ...newlyDeleted],
    undoStack: pushUndoEntry(state.undoStack, state),
    edited: joinPlanSections(nextSections) !== state.initialContent,
  };
}

export function undoPlanReviewChange(state: PlanReviewOverlayState): PlanReviewOverlayState {
  if (state.committed || state.undoStack.length === 0) return state;
  const entry = state.undoStack[state.undoStack.length - 1]!;
  const parsed = parsePlanSections(entry.source);
  const layout = computeTocLayout(parsed);
  const nextSections: ReviewSection[] = parsed.map((s, i) => ({
    ...s,
    annotations: entry.annotations[i]?.map(a => ({ ...a })) ?? [],
  }));
  const nextCursor = Math.min(state.tocCursor, Math.max(0, layout.toc.length - 1));
  const jumpSection = layout.toc[nextCursor];

  return {
    ...state,
    sections: nextSections,
    titleIndex: layout.titleIndex,
    toc: layout.toc,
    tocBaseLevel: layout.tocBaseLevel,
    tocCursor: nextCursor,
    jump:
      jumpSection !== undefined
        ? { section: jumpSection, n: (state.jump?.n ?? 0) + 1 }
        : state.jump,
    deleted: [...entry.deleted],
    undoStack: state.undoStack.slice(0, -1),
    edited: joinPlanSections(nextSections) !== state.initialContent,
  };
}

// ---------------------------------------------------------------------------
// Session Brain Artifact Detection & Disk Persistence Helpers
// ---------------------------------------------------------------------------

export function resolveSessionBrainDir(
  sessionId: string,
  opts?: { readonly baseBrainDir?: string },
): string {
  const root = opts?.baseBrainDir
    ? path.resolve(opts.baseBrainDir)
    : path.join(osHomedir(), '.gemini', 'antigravity-cli', 'brain');
  return path.join(root, sessionId);
}

export function isSessionBrainMarkdownPath(
  filePath: string,
  sessionId: string,
  opts?: { readonly baseBrainDir?: string },
): boolean {
  if (!filePath || !sessionId) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedBrainDir = path.resolve(resolveSessionBrainDir(sessionId, opts));
  if (path.dirname(resolvedFile) !== resolvedBrainDir) return false;
  return path.extname(resolvedFile).toLowerCase() === '.md';
}

export function extractArtifactWriteFromToolUpdate(
  update: unknown,
  sessionId: string,
  opts?: { readonly baseBrainDir?: string },
): ArtifactWriteCandidate | null {
  if (!sessionId || !update || typeof update !== 'object' || Array.isArray(update)) {
    return null;
  }
  const u = update as Record<string, unknown>;
  if (u['status'] !== 'completed') return null;

  const toolName = typeof u['name'] === 'string' ? u['name'].trim().toLowerCase() : '';
  if (toolName !== 'write_file' && toolName !== 'edit_file') {
    return null;
  }

  const rawInput =
    u['rawInput'] && typeof u['rawInput'] === 'object' && !Array.isArray(u['rawInput'])
      ? (u['rawInput'] as Record<string, unknown>)
      : undefined;
  const args =
    u['args'] && typeof u['args'] === 'object' && !Array.isArray(u['args'])
      ? (u['args'] as Record<string, unknown>)
      : undefined;
  const locations = Array.isArray(u['locations']) ? u['locations'] : undefined;
  const locPath =
    locations?.[0] && typeof locations[0] === 'object' && locations[0] !== null
      ? (locations[0] as Record<string, unknown>)['path']
      : undefined;

  const candidatePath =
    typeof rawInput?.['Path'] === 'string'
      ? rawInput['Path']
      : typeof args?.['Path'] === 'string'
        ? args['Path']
        : typeof locPath === 'string'
          ? locPath
          : '';
  if (!isSessionBrainMarkdownPath(candidatePath, sessionId, opts)) {
    return null;
  }

  const resolvedPath = path.resolve(candidatePath);
  const metaRaw = rawInput?.['ArtifactMetadata'] ?? args?.['ArtifactMetadata'];
  const meta =
    metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw)
      ? (metaRaw as Record<string, unknown>)
      : undefined;

  const summary =
    typeof meta?.['Summary'] === 'string'
      ? meta['Summary'].trim()
      : typeof meta?.['summary'] === 'string'
        ? meta['summary'].trim()
        : undefined;

  const requestFeedback =
    meta?.['RequestFeedback'] === true || meta?.['requestFeedback'] === true;

  if (requestFeedback) {
    return {
      sessionId,
      path: resolvedPath,
      ...(summary ? { summary } : {}),
      requestFeedbackConfirmed: true,
    };
  }

  if (toolName === 'edit_file' && path.basename(resolvedPath).toLowerCase() === 'implementation_plan.md') {
    return {
      sessionId,
      path: resolvedPath,
      ...(summary ? { summary } : {}),
      requestFeedbackConfirmed: false,
    };
  }

  return null;
}

async function readMetadataFile(artifactPath: string): Promise<PlanArtifactMetadata> {
  try {
    const raw = await readFile(`${artifactPath}.metadata.json`, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { requestFeedback: false, userFacing: false };
    }
    const summary = typeof parsed['summary'] === 'string' ? parsed['summary'].trim() : undefined;
    const updatedAt =
      typeof parsed['updatedAt'] === 'string' ? parsed['updatedAt'].trim() : undefined;
    return {
      ...(summary ? { summary } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      requestFeedback: parsed['requestFeedback'] === true,
      userFacing: parsed['userFacing'] === true,
    };
  } catch {
    return { requestFeedback: false, userFacing: false };
  }
}

export async function readArtifactWithMetadata(
  artifactPath: string,
): Promise<{ readonly content: string; readonly metadata: PlanArtifactMetadata } | null> {
  try {
    const content = await readFile(artifactPath, 'utf8');
    const metadata = await readMetadataFile(artifactPath);
    return { content, metadata };
  } catch {
    return null;
  }
}

export async function listSessionArtifacts(
  sessionId: string,
  opts?: { readonly baseBrainDir?: string },
): Promise<PlanArtifactSummary[]> {
  if (!sessionId) return [];
  const brainDir = resolveSessionBrainDir(sessionId, opts);
  let names: string[];
  try {
    names = await readdir(brainDir);
  } catch {
    return [];
  }

  const summaries: PlanArtifactSummary[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.md')) continue;
    const fullPath = path.join(brainDir, name);
    try {
      const st = await stat(fullPath);
      if (!st.isFile()) continue;
      const meta = await readMetadataFile(fullPath);
      summaries.push({
        name,
        path: fullPath,
        updatedAtMs: st.mtimeMs,
        ...(meta.summary ? { summary: meta.summary } : {}),
        requestFeedback: meta.requestFeedback,
        userFacing: meta.userFacing,
      });
    } catch {
      // Skip unreadable entries
    }
  }

  summaries.sort((a, b) => {
    const aIsPlan = a.name.toLowerCase() === 'implementation_plan.md';
    const bIsPlan = b.name.toLowerCase() === 'implementation_plan.md';
    if (aIsPlan !== bIsPlan) return aIsPlan ? -1 : 1;
    return b.updatedAtMs - a.updatedAtMs;
  });
  return summaries;
}

export async function writeArtifactContentAtomic(
  artifactPath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(artifactPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.oma.artifact.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, artifactPath);
}
