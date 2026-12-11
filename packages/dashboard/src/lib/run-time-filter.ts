import { getServerNowMs } from '@/lib/server-clock';
import { getConfiguredTimeZone } from '@/lib/timezone';

export type TimeRangePreset = 'all' | '1h' | '6h' | '24h' | 'today' | '7d' | '30d' | 'custom';

export const TIME_RANGE_OPTIONS: ReadonlyArray<{ id: TimeRangePreset; label: string }> = [
  { id: 'all', label: 'All time' },
  { id: '1h', label: 'Last 1 hour' },
  { id: '6h', label: 'Last 6 hours' },
  { id: '24h', label: 'Last 24 hours' },
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: '30d', label: 'Last 30 days' },
  { id: 'custom', label: 'Custom range' },
];

const VALID_PRESETS = new Set<TimeRangePreset>(TIME_RANGE_OPTIONS.map((o) => o.id));

export function parseTimeRangePreset(raw: string | null, hasCustomBounds = false): TimeRangePreset {
  if (raw && VALID_PRESETS.has(raw as TimeRangePreset)) {
    return raw as TimeRangePreset;
  }
  return hasCustomBounds ? 'custom' : 'all';
}

export function isValidIsoDatetime(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const d = new Date(raw);
  return !Number.isNaN(d.getTime());
}

function getZonedDateParts(
  date: Date,
  timeZone?: string
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(date);

  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/**
 * Converts wall-clock components in `timeZone` (or local runtime timezone when omitted)
 * to a UTC ISO-8601 string.
 */
function zonedWallClockToIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone?: string
): string {
  if (!timeZone) {
    return new Date(year, month - 1, day, hour, minute, second, ms).toISOString();
  }

  const targetSecUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetSecUtc;

  // Two passes converge accurately across DST boundaries.
  for (let i = 0; i < 2; i++) {
    const z = getZonedDateParts(new Date(guess), timeZone);
    const zonedAsUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    const offsetMs = zonedAsUtc - guess;
    guess = targetSecUtc - offsetMs;
  }

  return new Date(guess + ms).toISOString();
}

/**
 * Converts an `<input type="datetime-local">` string (`YYYY-MM-DDTHH:mm`)
 * interpreted in the configured timezone into a UTC ISO-8601 datetime string.
 *
 * When `endOfMinute` is true, stamps `:59.999` so an exclusive `< until` API bound
 * includes the entire selected minute while still round-tripping to the same `HH:mm`.
 */
export function localInputToIso(
  value: string,
  options?: { endOfMinute?: boolean; timeZone?: string }
): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const hasExplicitSec = match[6] !== undefined;
  const second = hasExplicitSec ? Number(match[6]) : options?.endOfMinute ? 59 : 0;
  const ms = !hasExplicitSec && options?.endOfMinute ? 999 : 0;

  const tz = options?.timeZone !== undefined ? options.timeZone : getConfiguredTimeZone();
  return zonedWallClockToIso(year, month, day, hour, minute, second, ms, tz);
}

/**
 * Formats an ISO-8601 datetime string into `YYYY-MM-DDTHH:mm` in the configured timezone
 * for `<input type="datetime-local">`.
 */
export function isoToLocalInput(iso: string | null | undefined, timeZone?: string): string {
  if (!isValidIsoDatetime(iso)) return '';
  const tz = timeZone !== undefined ? timeZone : getConfiguredTimeZone();
  const z = getZonedDateParts(new Date(iso), tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(z.year).padStart(4, '0')}-${pad(z.month)}-${pad(z.day)}T${pad(z.hour)}:${pad(z.minute)}`;
}

export interface ResolvedTimeBounds {
  since?: string;
  until?: string;
}

/**
 * Resolves the active time filter into `{ since, until }` ISO datetime bounds
 * accepted by `GET /v2/actor-runs`.
 */
export function resolveTimeBounds(
  preset: TimeRangePreset,
  customSince?: string | null,
  customUntil?: string | null,
  options?: { nowMs?: number; timeZone?: string }
): ResolvedTimeBounds {
  const nowMs = options?.nowMs ?? getServerNowMs();
  const tz = options?.timeZone !== undefined ? options.timeZone : getConfiguredTimeZone();

  switch (preset) {
    case 'all':
      return {};
    case '1h':
      return { since: new Date(nowMs - 1 * 3600_000).toISOString() };
    case '6h':
      return { since: new Date(nowMs - 6 * 3600_000).toISOString() };
    case '24h':
      return { since: new Date(nowMs - 24 * 3600_000).toISOString() };
    case '7d':
      return { since: new Date(nowMs - 7 * 86_400_000).toISOString() };
    case '30d':
      return { since: new Date(nowMs - 30 * 86_400_000).toISOString() };
    case 'today': {
      const z = getZonedDateParts(new Date(nowMs), tz);
      return {
        since: zonedWallClockToIso(z.year, z.month, z.day, 0, 0, 0, 0, tz),
      };
    }
    case 'custom': {
      const since = isValidIsoDatetime(customSince)
        ? new Date(customSince).toISOString()
        : undefined;
      const until = isValidIsoDatetime(customUntil)
        ? new Date(customUntil).toISOString()
        : undefined;
      return {
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
      };
    }
  }
}
