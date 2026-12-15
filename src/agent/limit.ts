// Pure rate/usage-limit classification, reset-time parsing, and config types shared by backends, bot recovery, and Jobs.
// No Node, Electron, or React imports.

export type UsageLimitAction = 'ask' | 'fallback' | 'wait' | 'nothing';

export interface UsageLimitFallback {
  backend: 't3' | 'acp' | 'orca';
  /** T3 provider instance ID (e.g. `cursor`), when `backend === 't3'`. */
  provider?: string;
  /** ACP agent ID or Orca inner agent ID, when `backend` is `acp` or `orca`. */
  agent?: string;
  /** Model slug for the fallback provider or agent. */
  model?: string;
}

export interface UsageLimitConfig {
  action: UsageLimitAction;
  fallback?: UsageLimitFallback;
}

/** Recovery state saved on a Job in `state.json` (optional field, ignored by older releases). */
export interface JobLimitRecovery {
  /** The failed run ID that triggered recovery, preventing duplicate retries on the same failure. */
  runId: string;
  mode: 'fallback' | 'wait';
  /** Scheduled retry timestamp (ISO) while waiting for reset; cleared once the retry runs. */
  retryAt?: string;
  /** Human-readable fallback target (e.g. `cursor (claude-sonnet-4-6)`), shown in Jobs and notices. */
  target?: string;
  /** Original error sentence, kept so a failed retry can report both failures. */
  reason?: string;
  /** True once the recovered turn completed successfully. */
  done?: boolean;
}

export const DEFAULT_USAGE_LIMIT: UsageLimitConfig = { action: 'ask' };
export const DEFAULT_LIMIT_WAIT_MS = 15 * 60_000;
const MIN_LIMIT_WAIT_MS = 60_000;
const MAX_LIMIT_WAIT_MS = 24 * 60 * 60_000;

const RATE_LIMIT_RE = /usage[- ]?limit|rate[- ]?limit|too many requests|\b429\b|quota[_ ]?exceeded|resource[_ ]?exhausted|hit (?:its|your) (?:usage|rate) limit|out of (?:usage|credits|quota)|usage limit reached|hit your limit/i;

export const isRateLimitText = (text: string): boolean => RATE_LIMIT_RE.test(text);

const clampFutureMs = (ms: number, nowMs: number): string | undefined => {
  if (!Number.isFinite(ms)) return undefined;
  const delta = ms - nowMs;
  if (delta <= 0 || delta > MAX_LIMIT_WAIT_MS) return undefined;
  return new Date(Math.max(ms, nowMs + MIN_LIMIT_WAIT_MS)).toISOString();
};

const ISO_TS_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/;
const RELATIVE_HM_RE = /\b(?:in|after)\s+(\d{1,2})\s*(?:h|hr|hrs|hour|hours)\s*(?:and\s+)?(\d{1,2})\s*(?:m|min|mins|minute|minutes)\b/i;
const RELATIVE_UNIT_RE = /\b(?:in|after)\s+(\d{1,4})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i;
const CLOCK_TIME_RE = /\b(?:at|until|resets(?:\s+at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(utc|gmt)?\b/i;

/** Parses a reset timestamp from provider error text, or undefined when none is found or usable. */
export const parseResetAt = (text: string, nowMs: number): string | undefined => {
  const iso = ISO_TS_RE.exec(text);
  if (iso?.[1]) {
    const parsed = clampFutureMs(Date.parse(iso[1]), nowMs);
    if (parsed) return parsed;
  }

  const hm = RELATIVE_HM_RE.exec(text);
  if (hm?.[1] && hm[2]) {
    const ms = nowMs + (Number(hm[1]) * 60 + Number(hm[2])) * 60_000;
    const parsed = clampFutureMs(ms, nowMs);
    if (parsed) return parsed;
  }

  const rel = RELATIVE_UNIT_RE.exec(text);
  if (rel?.[1] && rel[2]) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit.startsWith('h') ? 3_600_000 : unit.startsWith('m') ? 60_000 : 1_000;
    const parsed = clampFutureMs(nowMs + amount * mult, nowMs);
    if (parsed) return parsed;
  }

  const clock = CLOCK_TIME_RE.exec(text);
  if (clock?.[1]) {
    let hour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const meridiem = clock[3]?.toLowerCase();
    const isUtc = Boolean(clock[4]);
    // Reject bare numbers without minutes or am/pm (e.g. "at 429").
    if (!clock[2] && !meridiem) return undefined;
    if (minute > 59 || hour > 23) return undefined;
    if (meridiem) {
      if (hour < 1 || hour > 12) return undefined;
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
    }
    const base = new Date(nowMs);
    const candidate = isUtc
      ? new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute, 0, 0))
      : new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0);
    let ms = candidate.getTime();
    if (ms <= nowMs) ms += 24 * 60 * 60_000;
    return clampFutureMs(ms, nowMs);
  }

  return undefined;
};

export interface ClassifiedFailure {
  isRateLimit: boolean;
  resetAt?: string;
}

export const classifyFailure = ({
  error,
  errorKind,
  resetAt,
  nowMs = Date.now(),
}: {
  error?: string;
  errorKind?: string;
  resetAt?: string;
  nowMs?: number;
}): ClassifiedFailure => {
  const isRateLimit = errorKind === 'rate_limit' || errorKind === 'usage_limit' || (typeof error === 'string' && isRateLimitText(error));
  if (!isRateLimit) return { isRateLimit: false };
  const explicit = resetAt ? clampFutureMs(Date.parse(resetAt), nowMs) : undefined;
  const parsed = explicit ?? (error ? parseResetAt(error, nowMs) : undefined);
  return parsed ? { isRateLimit: true, resetAt: parsed } : { isRateLimit: true };
};

export const nextRetryAt = (resetAt: string | undefined, nowMs: number): string =>
  (resetAt ? clampFutureMs(Date.parse(resetAt), nowMs) : undefined) ?? new Date(nowMs + DEFAULT_LIMIT_WAIT_MS).toISOString();

export const formatFallbackLabel = (fallback: UsageLimitFallback): string => {
  const model = fallback.model?.trim();
  if (fallback.backend === 't3') {
    const provider = fallback.provider?.trim();
    if (provider && model) return `${provider} (${model})`;
    return provider || model || 'T3 fallback';
  }
  if (fallback.backend === 'orca') {
    const agent = fallback.agent?.trim();
    if (agent && model) return `Orca (${agent} · ${model})`;
    if (agent) return `Orca (${agent})`;
    return model ? `Orca (${model})` : 'Orca';
  }
  const agent = fallback.agent?.trim() || 'ACP';
  return model ? `${agent} (${model})` : agent;
};

/** Local `HH:MM` (24-hour) for short chat notices and Jobs pills. */
export const formatRetryClock = (iso: string): string => {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'later';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

/** Relative wait description when no clock time was supplied (e.g. `15 min`). */
export const formatRetryWait = (retryAt: string, nowMs: number): string => {
  const mins = Math.max(1, Math.round((Date.parse(retryAt) - nowMs) / 60_000));
  if (!Number.isFinite(mins)) return '15 min';
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
};

export const USAGE_LIMIT_CARD_PREFIX = 'serra:usage-limit:';
export const isUsageLimitCardId = (requestId: string): boolean => requestId.startsWith(USAGE_LIMIT_CARD_PREFIX);
