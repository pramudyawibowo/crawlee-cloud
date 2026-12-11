/**
 * Runtime execution settings overlay for the runner.
 *
 * Reads the `system.execution` JSON record written by the dashboard Settings
 * page (`PUT /v2/system/settings/execution`) so changes to Max Concurrent Runs,
 * Default Memory Limit, and Default Timeout take effect without restarting
 * runner containers. Falls back transparently to static env vars in config.ts
 * when the database row is unset or unavailable.
 */

import type pg from 'pg';
import { config } from './config.js';

export interface RuntimeExecutionSettings {
  maxConcurrentRuns?: number;
  defaultMemoryMb?: number;
  defaultTimeoutSecs?: number;
}

let overrideMaxConcurrentRuns: number | null = null;
let overrideDefaultMemoryMb: number | null = null;
let overrideDefaultTimeoutSecs: number | null = null;

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.trunc(value);
  return rounded >= 1 ? rounded : null;
}

export function getEffectiveMaxConcurrentRuns(): number {
  return overrideMaxConcurrentRuns ?? config.maxConcurrentRuns;
}

export function getEffectiveDefaultMemoryMb(): number {
  return overrideDefaultMemoryMb ?? config.defaultMemoryMb;
}

export function getEffectiveDefaultTimeoutSecs(): number {
  return overrideDefaultTimeoutSecs ?? config.defaultTimeoutSecs;
}

/**
 * Apply an execution settings payload (from PostgreSQL or Redis pub/sub).
 * Invalid or missing fields preserve the env-var fallback rather than
 * corrupting runner admission control.
 */
export function applyExecutionSettings(raw: unknown): void {
  if (!raw || typeof raw !== 'object') {
    overrideMaxConcurrentRuns = null;
    overrideDefaultMemoryMb = null;
    overrideDefaultTimeoutSecs = null;
    return;
  }

  const obj = raw as Record<string, unknown>;
  const prevMax = getEffectiveMaxConcurrentRuns();
  const prevMem = getEffectiveDefaultMemoryMb();
  const prevTimeout = getEffectiveDefaultTimeoutSecs();

  overrideMaxConcurrentRuns = parsePositiveInt(obj.maxConcurrentRuns);
  overrideDefaultMemoryMb = parsePositiveInt(obj.defaultMemoryMb);
  overrideDefaultTimeoutSecs = parsePositiveInt(obj.defaultTimeoutSecs);

  const nextMax = getEffectiveMaxConcurrentRuns();
  const nextMem = getEffectiveDefaultMemoryMb();
  const nextTimeout = getEffectiveDefaultTimeoutSecs();

  if (nextMax !== prevMax || nextMem !== prevMem || nextTimeout !== prevTimeout) {
    console.log(
      `[Runner] Updated execution settings: maxConcurrentRuns=${String(nextMax)}, ` +
        `defaultMemoryMb=${String(nextMem)}MB, defaultTimeoutSecs=${String(nextTimeout)}s`
    );
  }
}

/**
 * Refresh `system.execution` from PostgreSQL. Non-fatal on missing table or
 * transient DB errors so the runner keeps running with its last known settings.
 */
export async function refreshExecutionSettings(
  dbPool: Pick<pg.Pool, 'query'> | null | undefined
): Promise<void> {
  if (!dbPool || typeof dbPool.query !== 'function') return;

  try {
    const result = await dbPool.query<{ value: unknown }>(
      `SELECT value FROM system_settings WHERE key = 'system.execution'`
    );
    const row = result?.rows?.[0];
    if (row && row.value !== undefined && row.value !== null) {
      applyExecutionSettings(row.value);
    } else {
      applyExecutionSettings(null);
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    // 42P01 = undefined_table (older schema before system_settings migration)
    if (code !== '42P01') {
      console.warn(
        `[Runner] Failed to refresh execution settings (keeping current values): ${(err as Error).message}`
      );
    }
  }
}

/** Reset overrides back to env defaults (intended for unit tests). */
export function resetRuntimeExecutionSettings(): void {
  overrideMaxConcurrentRuns = null;
  overrideDefaultMemoryMb = null;
  overrideDefaultTimeoutSecs = null;
}
