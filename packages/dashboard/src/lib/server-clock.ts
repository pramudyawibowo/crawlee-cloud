/**
 * Server-aligned clock and relative time formatters for the dashboard.
 *
 * Database timestamps (`started_at`, `created_at`, `finished_at`, etc.) are
 * stamped by the server/Postgres clock. Comparing them against raw browser
 * `Date.now()` breaks whenever the client's clock differs from the server
 * (e.g. a 1-hour VM/OS clock skew makes a 2-minute-old run display "1h ago"
 * and shifts relative time filters like "Last 1 hour").
 *
 * `fetchApi` calls `syncServerClockFromHeaders` on every HTTP response using
 * `X-Server-Time` (millisecond precision, proxy-safe) with fallback to `Date`.
 */

const CLOCK_SKEW_DEADBAND_MS = 2_000;

let serverClockOffsetMs = 0;

export function syncServerClockFromHeaders(
  headers?: { get(name: string): string | null } | null,
  clientNowMs = Date.now()
): void {
  if (!headers || typeof headers.get !== 'function') return;
  const raw = headers.get('x-server-time') ?? headers.get('date');
  if (!raw) return;
  const serverMs = Date.parse(raw);
  if (!Number.isFinite(serverMs)) return;
  const rawOffset = serverMs - clientNowMs;
  serverClockOffsetMs = Math.abs(rawOffset) <= CLOCK_SKEW_DEADBAND_MS ? 0 : rawOffset;
}

export function getServerClockOffsetMs(): number {
  return serverClockOffsetMs;
}

export function getServerNowMs(clientNowMs = Date.now()): number {
  return clientNowMs + serverClockOffsetMs;
}

export function resetServerClock(): void {
  serverClockOffsetMs = 0;
}

/**
 * Formats an ISO timestamp as a compact relative age (`5s ago`, `3m ago`, `2h ago`, `4d ago`),
 * aligned to the server clock and clamped to >= 0s.
 */
export function formatRelativeTime(
  iso: string | null | undefined,
  nowMs = getServerNowMs()
): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * Formats an upcoming ISO timestamp as a compact countdown (`in 5m`, `in 2h`, `overdue`),
 * aligned to the server clock.
 */
export function formatTimeUntil(iso: string | null | undefined, nowMs = getServerNowMs()): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const s = Math.floor((ts - nowMs) / 1000);
  if (s < 0) return 'overdue';
  if (s < 60) return `in ${s}s`;
  if (s < 3600) return `in ${Math.floor(s / 60)}m`;
  if (s < 86400) return `in ${Math.floor(s / 3600)}h`;
  return `in ${Math.floor(s / 86400)}d`;
}

/**
 * Formats a run's duration (`12s`, `3m 45s`, `1h 12m`).
 *
 * When `finishedAt` is absent, ticks live against `nowMs` only if `isRunning`
 * is true (default true for backward compatibility with callers that only pass
 * running rows); terminal/queued rows without `finishedAt` render `—`.
 */
export function formatRunDuration(
  startedAt?: string | null,
  finishedAt?: string | null,
  options?: { isRunning?: boolean; nowMs?: number }
): string {
  if (!startedAt) return '—';
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '—';

  let end: number;
  if (finishedAt) {
    end = Date.parse(finishedAt);
    if (!Number.isFinite(end)) return '—';
  } else if (options?.isRunning !== false) {
    end = options?.nowMs ?? getServerNowMs();
  } else {
    return '—';
  }

  const s = Math.max(0, Math.floor((end - start) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
