import { describe, it, expect, beforeEach } from 'vitest';
import {
  formatRelativeTime,
  formatRunDuration,
  formatTimeUntil,
  getServerClockOffsetMs,
  getServerNowMs,
  resetServerClock,
  syncServerClockFromHeaders,
} from '@/lib/server-clock';

function makeHeaders(map: Record<string, string>) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get: (name: string) => lower.get(name.toLowerCase()) ?? null,
  };
}

describe('server-clock', () => {
  beforeEach(() => {
    resetServerClock();
  });

  it('compensates for a 1-hour browser-vs-server clock skew via X-Server-Time', () => {
    // Server time is 10:03:00Z, but browser clock is 1 hour ahead (11:03:00Z).
    const serverNow = Date.parse('2026-12-11T10:03:00.000Z');
    const browserNow = Date.parse('2026-12-11T11:03:00.000Z');
    const runStartedAt = '2026-12-11T10:00:00.000Z'; // actually 3 minutes ago

    syncServerClockFromHeaders(
      makeHeaders({ 'X-Server-Time': new Date(serverNow).toISOString() }),
      browserNow
    );

    expect(getServerClockOffsetMs()).toBe(-3_600_000);
    expect(getServerNowMs(browserNow)).toBe(serverNow);
    expect(formatRelativeTime(runStartedAt, getServerNowMs(browserNow))).toBe('3m ago');
  });

  it('falls back to standard HTTP Date header when X-Server-Time is absent', () => {
    const serverNow = Date.parse('2026-12-11T10:00:00.000Z');
    const browserNow = Date.parse('2026-12-11T11:00:00.000Z');

    syncServerClockFromHeaders(makeHeaders({ Date: 'Fri, 11 Dec 2026 10:00:00 GMT' }), browserNow);

    expect(getServerClockOffsetMs()).toBe(-3_600_000);
    expect(getServerNowMs(browserNow)).toBe(serverNow);
  });

  it('ignores small drift within the 2-second deadband to prevent jitter', () => {
    const serverNow = Date.parse('2026-12-11T10:00:00.000Z');
    const browserNow = serverNow + 1_200;

    syncServerClockFromHeaders(
      makeHeaders({ 'X-Server-Time': new Date(serverNow).toISOString() }),
      browserNow
    );

    expect(getServerClockOffsetMs()).toBe(0);
  });

  it('ignores missing or malformed headers safely', () => {
    syncServerClockFromHeaders(null);
    syncServerClockFromHeaders(undefined);
    syncServerClockFromHeaders(makeHeaders({ 'X-Server-Time': 'not-a-date' }));
    expect(getServerClockOffsetMs()).toBe(0);
  });

  it('formats relative times across units and clamps future timestamps to 0s ago', () => {
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    expect(formatRelativeTime('2026-12-11T12:00:30.000Z', now)).toBe('0s ago');
    expect(formatRelativeTime('2026-12-11T11:59:20.000Z', now)).toBe('40s ago');
    expect(formatRelativeTime('2026-12-11T11:57:00.000Z', now)).toBe('3m ago');
    expect(formatRelativeTime('2026-12-11T10:00:00.000Z', now)).toBe('2h ago');
    expect(formatRelativeTime('2026-12-08T12:00:00.000Z', now)).toBe('3d ago');
    expect(formatRelativeTime(null, now)).toBe('—');
    expect(formatRelativeTime('invalid', now)).toBe('—');
  });

  it('formats upcoming times and overdue schedules', () => {
    const now = Date.parse('2026-12-11T12:00:00.000Z');
    expect(formatTimeUntil('2026-12-11T11:59:00.000Z', now)).toBe('overdue');
    expect(formatTimeUntil('2026-12-11T12:00:45.000Z', now)).toBe('in 45s');
    expect(formatTimeUntil('2026-12-11T12:15:00.000Z', now)).toBe('in 15m');
    expect(formatTimeUntil('2026-12-11T15:00:00.000Z', now)).toBe('in 3h');
    expect(formatTimeUntil('2026-12-13T12:00:00.000Z', now)).toBe('in 2d');
  });

  it('formats run durations cleanly and stops ticking for non-running runs without finishedAt', () => {
    const now = Date.parse('2026-12-11T12:05:00.000Z');
    expect(formatRunDuration(null, null, { isRunning: false, nowMs: now })).toBe('—');
    expect(
      formatRunDuration('2026-12-11T12:00:00.000Z', '2026-12-11T12:01:25.000Z', {
        isRunning: false,
        nowMs: now,
      })
    ).toBe('1m 25s');
    expect(
      formatRunDuration('2026-12-11T12:00:00.000Z', null, { isRunning: true, nowMs: now })
    ).toBe('5m 0s');
    expect(
      formatRunDuration('2026-12-11T12:00:00.000Z', null, { isRunning: false, nowMs: now })
    ).toBe('—');
    // Negative duration clamped to 0s
    expect(
      formatRunDuration('2026-12-11T12:10:00.000Z', '2026-12-11T12:09:00.000Z', {
        isRunning: false,
        nowMs: now,
      })
    ).toBe('0s');
  });
});
