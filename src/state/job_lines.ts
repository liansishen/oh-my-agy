/**
 * Background job lines (`omp.hud.jobs`) state model and builders.
 *
 * Aligns 1:1 with `omp`'s `ui/dock/jobs.tsx` semantics:
 * - Tracks live detached non-agent background jobs (`agentId === undefined && isDetached`).
 * - Shows at most `JOB_LINES_SHOWN` (2) lines, prioritizing blocking (`holds`) jobs
 *   and newest start times, while preserving chronological display order.
 * - Extracts the latest clean terminal line from watched job log tails or `outputText`.
 */

import { normalizeCommandLookupKey } from './session_metrics';
import {
  cleanTerminalLine,
  normalizeLocalLogPath,
  stripAnsiSequences,
  type SubagentActivityWatcher,
} from './subagent_watcher';
import type { BackgroundJobItem, BackgroundJobsSnapshot } from './transcript';

export { cleanTerminalLine, stripAnsiSequences };

export const JOB_LINES_SHOWN = 2;

export interface JobLineItem {
  readonly id: string;
  readonly name: string;
  readonly tail: string;
  readonly start: number;
  readonly queued: boolean;
  readonly holds: boolean;
}

export interface JobLinesBuildInput {
  readonly jobs: BackgroundJobsSnapshot;
  readonly watcher?: SubagentActivityWatcher;
  readonly jobLogPaths?: ReadonlyMap<string, string>;
  readonly commandSummaries?: ReadonlyMap<string, string>;
}

const JOB_LOG_PATH_RE = /\bTask\s+logs\s+are\s+available\s+at:\s*([^\r\n]+)/i;
const LOG_LINE_PATH_RE = /^Log:\s*(file:\/\/[^\r\n]+|\/[^\r\n]+)/im;
const GENERIC_JOB_TITLE_RE = /^(?:run_command|bash|shell|exec)$/i;

export const AGY_META_LINE_RE =
  /^(?:Created\s+At|Completed\s+At|Task\s+logs\s+are\s+available\s+at|Task\s+Description|Command\s+output|Log\s+output)\s*:|^Log\s*:\s*(?:file:\/\/|\/)|^Tool\s+is\s+running\s+as\s+a\s+background\s+task\b/i;

export function isAgyMetadataLine(line: string): boolean {
  return AGY_META_LINE_RE.test(line.trim());
}

export function collapseSingleLine(text: string | undefined, maxLen = 72): string {
  if (!text) return '';
  const single = text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function extractJobLogPath(
  job: BackgroundJobItem,
  jobLogPaths?: ReadonlyMap<string, string>,
): string | undefined {
  const fromMap =
    (job.taskId ? jobLogPaths?.get(job.taskId) : undefined) ??
    jobLogPaths?.get(job.id) ??
    jobLogPaths?.get(job.toolCallId);
  if (fromMap) return normalizeLocalLogPath(fromMap);
  const match = JOB_LOG_PATH_RE.exec(job.outputText) ?? LOG_LINE_PATH_RE.exec(job.outputText);
  return normalizeLocalLogPath(match?.[1]);
}

export function resolveJobDisplayName(
  job: Pick<BackgroundJobItem, 'title' | 'command' | 'label' | 'type'>,
  commandSummaries?: ReadonlyMap<string, string>,
  maxLen = 72,
): string {
  const rawTitle =
    job.title && !GENERIC_JOB_TITLE_RE.test(job.title.trim()) ? job.title : undefined;
  const summaryFromCommand = job.command
    ? commandSummaries?.get(normalizeCommandLookupKey(job.command))
    : undefined;
  return collapseSingleLine(rawTitle ?? summaryFromCommand ?? job.label, maxLen) || job.type;
}

export function extractJobTailLine(
  outputText: string,
  logTail?: readonly string[],
  maxLen = 120,
): string {
  if (logTail && logTail.length > 0) {
    for (let i = logTail.length - 1; i >= 0; i--) {
      const cleaned = cleanTerminalLine(logTail[i]!);
      if (cleaned && !isAgyMetadataLine(cleaned)) {
        return collapseSingleLine(cleaned, maxLen);
      }
    }
  }
  if (outputText) {
    const lines = outputText.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const cleaned = cleanTerminalLine(lines[i]!);
      if (cleaned && !isAgyMetadataLine(cleaned)) {
        return collapseSingleLine(cleaned, maxLen);
      }
    }
  }
  return '';
}

export function buildJobLines(input: JobLinesBuildInput): JobLineItem[] {
  const lines: JobLineItem[] = [];
  for (const job of input.jobs.running) {
    if (job.agentId !== undefined || job.isDetached !== true) continue;
    const logPath = extractJobLogPath(job, input.jobLogPaths);
    const logTail = logPath ? input.watcher?.getJobLogTail(logPath) : undefined;
    lines.push({
      id: job.id,
      name: resolveJobDisplayName(job, input.commandSummaries),
      tail: extractJobTailLine(job.outputText, logTail),
      start: job.startedAt,
      queued: false,
      holds: job.isDaemon !== true,
    });
  }
  lines.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  return lines;
}

export function sameJobLines(a: readonly JobLineItem[], b: readonly JobLineItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.tail !== y.tail ||
      x.start !== y.start ||
      x.queued !== y.queued ||
      x.holds !== y.holds
    ) {
      return false;
    }
  }
  return true;
}

export function layoutJobLines(lines: readonly JobLineItem[]): {
  readonly shown: readonly JobLineItem[];
  readonly more: number;
} {
  if (lines.length <= JOB_LINES_SHOWN) {
    return { shown: lines, more: 0 };
  }
  const kept = new Set(
    lines
      .slice()
      .sort((a, b) => Number(b.holds) - Number(a.holds) || b.start - a.start)
      .slice(0, JOB_LINES_SHOWN),
  );
  return {
    shown: lines.filter(line => kept.has(line)),
    more: lines.length - kept.size,
  };
}
