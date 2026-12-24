/**
 * Structured parser for Antigravity (`agy`) retry, final error, quota-exhausted,
 * and unknown-model notices (aligned with OMP `packages/ai/src/providers/antigravity-cli/acp.ts` & `host.ts`).
 */

export const RETRY_NOTICE_RE =
  /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt (\d+)\):[^\S\n]*([^\n]+)/;

export const FINAL_NOTICE_RE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;

export const QUOTA_EXHAUSTED_RE =
  /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/;

export const AGY_UNKNOWN_MODEL_RE = /Unknown model ID:\s*([^\s.,;)]+)/i;

const RESET_HINT_RE = /Resets?\s+in\s+([^\n.]+?)(?:\.|$)/i;

export type ClassifiedAgyNotice =
  | {
      readonly kind: 'retry';
      readonly attempt: number;
      readonly detail: string;
      readonly isQuotaExhausted: boolean;
      readonly resetHint?: string;
    }
  | {
      readonly kind: 'quota_exhausted';
      readonly detail: string;
      readonly resetHint?: string;
    }
  | {
      readonly kind: 'unknown_model';
      readonly modelId: string;
      readonly detail: string;
    }
  | {
      readonly kind: 'final_error';
      readonly detail: string;
    };

export function classifyAgyNotice(text: string): ClassifiedAgyNotice | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const unknownMatch = AGY_UNKNOWN_MODEL_RE.exec(trimmed);
  if (unknownMatch?.[1]) {
    return {
      kind: 'unknown_model',
      modelId: unknownMatch[1].trim(),
      detail: trimmed,
    };
  }

  const retryMatch = RETRY_NOTICE_RE.exec(text);
  if (retryMatch?.[1] && retryMatch[2]) {
    const attempt = Number.parseInt(retryMatch[1], 10);
    const detail = retryMatch[2].trim();
    const isQuotaExhausted = QUOTA_EXHAUSTED_RE.test(detail);
    const resetHint = RESET_HINT_RE.exec(detail)?.[1]?.trim();
    return {
      kind: 'retry',
      attempt: Number.isFinite(attempt) && attempt > 0 ? attempt : 1,
      detail,
      isQuotaExhausted,
      ...(resetHint ? { resetHint } : {}),
    };
  }

  const finalMatch = FINAL_NOTICE_RE.exec(trimmed);
  if (finalMatch?.[1]) {
    const detail = finalMatch[1].trim();
    if (QUOTA_EXHAUSTED_RE.test(detail)) {
      const resetHint = RESET_HINT_RE.exec(detail)?.[1]?.trim();
      return {
        kind: 'quota_exhausted',
        detail,
        ...(resetHint ? { resetHint } : {}),
      };
    }
    return {
      kind: 'final_error',
      detail,
    };
  }

  if (QUOTA_EXHAUSTED_RE.test(trimmed)) {
    const resetHint = RESET_HINT_RE.exec(trimmed)?.[1]?.trim();
    return {
      kind: 'quota_exhausted',
      detail: trimmed,
      ...(resetHint ? { resetHint } : {}),
    };
  }

  return null;
}
