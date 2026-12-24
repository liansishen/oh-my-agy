/**
 * Authoritative read-only subagent observation backed by `conversation_summaries.db`
 * and symlink-safe launch verification (aligned with Tern `app/tern-acpchat/src/agy.rs`).
 */

import { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LAUNCH_MESSAGE_BYTES = 8 * 1024 * 1024;

export interface ChildConversationSummaryRow {
  readonly conversationId: string;
  readonly status: string;
  readonly notFullyIdle: boolean;
  readonly killed: boolean;
}

export interface SubagentTranscriptStepLike {
  readonly type?: string;
  readonly status?: string;
  readonly tool_calls?: readonly unknown[];
  readonly toolCalls?: readonly unknown[];
}

export type ChildProgressStatus = 'running' | 'completed' | 'cancelled' | 'failed';

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

/**
 * Walk directory segments from `baseDir` verifying every segment is a real directory
 * (never a symlink) before accessing files under `<appDataDir>/brain/<child>`.
 */
export function isSafeSubagentPath(baseDir: string, segments: readonly string[]): boolean {
  let current = baseDir;
  try {
    const rootStat = lstatSync(current);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
        return false;
      }
      current = path.join(current, seg);
      const st = lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Query direct child conversations of `parentSessionId` from `<appDataDir>/conversation_summaries.db`.
 * Returns `null` when the database file is absent or cannot be opened read-only.
 */
export function queryChildConversations(
  appDataDir: string,
  parentSessionId: string,
): ChildConversationSummaryRow[] | null {
  const dbPath = path.join(appDataDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;

  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA busy_timeout = 50');

    const tableCols = db
      .query('PRAGMA table_info(conversation_summaries)')
      .all() as Array<{ name?: string }>;
    const colNames = new Set(
      tableCols.map((c) => c.name?.toLowerCase()).filter((n): n is string => Boolean(n)),
    );
    if (!colNames.has('conversation_id') || !colNames.has('parent_conversation_id') || !colNames.has('status')) {
      return null;
    }

    const hasNotFullyIdle = colNames.has('not_fully_idle');
    const hasKilled = colNames.has('killed');
    const selectCols = [
      'conversation_id',
      'status',
      ...(hasNotFullyIdle ? ['not_fully_idle'] : []),
      ...(hasKilled ? ['killed'] : []),
    ].join(', ');

    const rows = db
      .query(
        `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id COLLATE BINARY = ?1`,
      )
      .all(parentSessionId) as Array<Record<string, unknown>>;

    const out: ChildConversationSummaryRow[] = [];
    for (const row of rows) {
      const conversationId = typeof row['conversation_id'] === 'string' ? row['conversation_id'] : '';
      if (!isUuid(conversationId) || conversationId === parentSessionId) continue;
      const status = typeof row['status'] === 'string' ? row['status'] : '';
      const notFullyIdle = hasNotFullyIdle ? Boolean(row['not_fully_idle']) : false;
      const killed = hasKilled ? Boolean(row['killed']) : false;
      out.push({ conversationId, status, notFullyIdle, killed });
    }
    return out;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Inspect `<appDataDir>/brain/<childSessionId>/.system_generated/messages/*.json` (skipping `read.json`
 * and refusing symlinks) to verify the exact `invoke_subagent` `toolCall.id` launched by `parentSessionId`.
 */
export function verifySubagentLaunch(
  appDataDir: string,
  parentSessionId: string,
  childSessionId: string,
): string | null {
  const segments = ['brain', childSessionId, '.system_generated', 'messages'] as const;
  if (!isSafeSubagentPath(appDataDir, segments)) return null;

  const messagesDir = path.join(appDataDir, ...segments);
  let entries: string[];
  try {
    entries = readdirSync(messagesDir);
  } catch {
    return null;
  }

  for (const name of entries) {
    if (name === 'read.json' || !name.endsWith('.json')) continue;
    const fullPath = path.join(messagesDir, name);
    try {
      const st = lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_LAUNCH_MESSAGE_BYTES) {
        continue;
      }
      const parsed: unknown = JSON.parse(readFileSync(fullPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const msg = parsed as Record<string, unknown>;
      if (msg['recipient'] !== childSessionId) continue;
      const sourceMeta = msg['sourceMetadata'];
      if (!sourceMeta || typeof sourceMeta !== 'object' || Array.isArray(sourceMeta)) continue;
      const tool = (sourceMeta as Record<string, unknown>)['tool'];
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
      const toolRec = tool as Record<string, unknown>;
      if (toolRec['conversationId'] !== parentSessionId) continue;
      const toolCall = toolRec['toolCall'];
      if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) continue;
      const callRec = toolCall as Record<string, unknown>;
      if (callRec['name'] === 'invoke_subagent' && typeof callRec['id'] === 'string' && callRec['id']) {
        return callRec['id'];
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Classify a child conversation's authoritative progress using the Tern `agy.rs` state machine:
 * - A child closed (`killed === true` or `IDLE`) after finishing its final reply and all tool results
 *   is `completed`.
 * - A child stopped before replying, mid-reply, with pending/failed/canceled tool results, or with an
 *   unanswered trailing `SYSTEM_MESSAGE` is `cancelled`.
 */
export function classifyChildProgress(
  steps: readonly SubagentTranscriptStepLike[],
  dbStatus: string,
  notFullyIdle: boolean,
  killed: boolean,
): ChildProgressStatus {
  if (dbStatus === 'CASCADE_RUN_STATUS_ERROR') return 'failed';
  if (dbStatus === 'CASCADE_RUN_STATUS_RUNNING') return 'running';
  if (dbStatus === 'CASCADE_RUN_STATUS_IDLE' && notFullyIdle) return 'running';
  if (dbStatus !== 'CASCADE_RUN_STATUS_IDLE' && !killed) return 'running';

  // Walk steps to check whether the child completed its final turn cleanly
  let sawReply = false;
  let pendingToolResults = 0;
  let turnOpen = false;
  let sawErrorOrCancel = false;

  for (const step of steps) {
    const type = (step.type ?? '').toUpperCase();
    const status = (step.status ?? '').toUpperCase();

    if (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') {
      turnOpen = true;
      sawReply = false;
      pendingToolResults = 0;
      sawErrorOrCancel = false;
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (status !== 'DONE') {
        sawErrorOrCancel = true;
        continue;
      }
      const calls = Array.isArray(step.tool_calls)
        ? step.tool_calls
        : Array.isArray(step.toolCalls)
          ? step.toolCalls
          : [];
      sawReply = true;
      turnOpen = false;
      sawErrorOrCancel = false;
      pendingToolResults = calls.length;
      continue;
    }

    if (type === 'GENERIC') {
      if (status === 'DONE') {
        if (pendingToolResults > 0) pendingToolResults -= 1;
      } else {
        sawErrorOrCancel = true;
      }
    }
  }

  if (sawReply && !turnOpen && pendingToolResults === 0 && !sawErrorOrCancel) {
    return 'completed';
  }
  return 'cancelled';
}
