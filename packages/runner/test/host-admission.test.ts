/**
 * Regression tests for:
 *   1. Live execution settings overlay (system.execution from Settings UI)
 *   2. Host-wide concurrency & memory admission across sibling runners and
 *      post-restart orphaned Docker containers on the same physical host
 *   3. Orphaned RUNNING run reconciliation on runner startup / periodic sweep
 *   4. Post-exit DB terminalization retries (queryWithRetry)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type pg from 'pg';
import { config } from '../src/config.js';
import {
  computeHostOccupancy,
  processNextRun,
  queryWithRetry,
  reconcileOrphanedRuns,
  recoverHostActorContainers,
  getActiveRunCount,
  type RunJob,
} from '../src/queue.js';
import {
  applyExecutionSettings,
  getEffectiveDefaultMemoryMb,
  getEffectiveDefaultTimeoutSecs,
  getEffectiveMaxConcurrentRuns,
  refreshExecutionSettings,
  resetRuntimeExecutionSettings,
} from '../src/runtime-settings.js';

function claimRow(id: string, memoryMbytes = 900): RunJob {
  return {
    id,
    actor_id: 'actor-1',
    user_id: 'user-1',
    status: 'RUNNING',
    default_dataset_id: 'ds',
    default_key_value_store_id: 'kv',
    default_request_queue_id: 'rq',
    timeout_secs: 3600,
    memory_mbytes: memoryMbytes,
    retry_count: 0,
    origin_run_id: null,
    run_after: null,
    priority: false,
  };
}

function mockPool(rows: unknown[] = []) {
  const query = vi.fn().mockResolvedValue({ rows });
  return {
    db: { query } as unknown as pg.Pool,
    query,
  };
}

const plentyOfMemory = () => config.memoryReserveMb + 20_000;
const emptyDisk = () => 0;

async function drain() {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  resetRuntimeExecutionSettings();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await drain();
  resetRuntimeExecutionSettings();
  expect(getActiveRunCount()).toBe(0);
  vi.restoreAllMocks();
});

describe('runtime execution settings overlay', () => {
  it('applies live overrides from system.execution and falls back on invalid values', () => {
    expect(getEffectiveMaxConcurrentRuns()).toBe(config.maxConcurrentRuns);
    expect(getEffectiveDefaultMemoryMb()).toBe(config.defaultMemoryMb);
    expect(getEffectiveDefaultTimeoutSecs()).toBe(config.defaultTimeoutSecs);

    applyExecutionSettings({
      maxConcurrentRuns: 50,
      defaultMemoryMb: 900,
      defaultTimeoutSecs: 1800,
    });

    expect(getEffectiveMaxConcurrentRuns()).toBe(50);
    expect(getEffectiveDefaultMemoryMb()).toBe(900);
    expect(getEffectiveDefaultTimeoutSecs()).toBe(1800);

    // Non-positive or non-numeric values fall back safely to env defaults
    applyExecutionSettings({
      maxConcurrentRuns: 0,
      defaultMemoryMb: -100,
      defaultTimeoutSecs: 'abc',
    });

    expect(getEffectiveMaxConcurrentRuns()).toBe(config.maxConcurrentRuns);
    expect(getEffectiveDefaultMemoryMb()).toBe(config.defaultMemoryMb);
    expect(getEffectiveDefaultTimeoutSecs()).toBe(config.defaultTimeoutSecs);
  });

  it('refreshes from system_settings and tolerates missing table (42P01)', async () => {
    const { db } = mockPool([
      { value: { maxConcurrentRuns: 25, defaultMemoryMb: 512, defaultTimeoutSecs: 900 } },
    ]);
    await refreshExecutionSettings(db);
    expect(getEffectiveMaxConcurrentRuns()).toBe(25);
    expect(getEffectiveDefaultMemoryMb()).toBe(512);
    expect(getEffectiveDefaultTimeoutSecs()).toBe(900);

    const missingTableDb = {
      query: vi.fn().mockRejectedValue(Object.assign(new Error('no table'), { code: '42P01' })),
    };
    await expect(refreshExecutionSettings(missingTableDb)).resolves.toBeUndefined();
    // Preserves last known good values on error
    expect(getEffectiveMaxConcurrentRuns()).toBe(25);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe('computeHostOccupancy', () => {
  it('deduplicates run IDs across local, sibling, and Docker sources and sums unique limits', () => {
    const local = new Map([
      ['run-1', 900],
      ['run-2', 900],
    ]);
    const sibling = new Map([
      ['run-2', 900], // duplicate — must not double-count
      ['run-3', 900],
    ]);
    const docker = new Map([
      ['run-1', 900], // duplicate
      ['run-3', 900], // duplicate
      ['run-orphan', 900], // pre-restart orphaned container
    ]);

    const occupancy = computeHostOccupancy(local, sibling, docker, 32_000);
    expect(occupancy.activeRunCount).toBe(4);
    expect(occupancy.activeMemoryMb).toBe(3600);
  });

  it('clamps oversized entries to host usable memory', () => {
    const occupancy = computeHostOccupancy(new Map([['run-big', 65_536]]), null, null, 32_000);
    expect(occupancy.activeRunCount).toBe(1);
    expect(occupancy.activeMemoryMb).toBe(32_000);
  });
});

describe('host-wide concurrency & memory admission in processNextRun', () => {
  it('enforces live Settings maxConcurrentRuns immediately without restart', async () => {
    applyExecutionSettings({ maxConcurrentRuns: 1 });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = vi.fn(() => gate);
    const { db: db1 } = mockPool([claimRow('run-1', 512)]);

    await processNextRun({
      db: db1,
      getDiskUsageRatio: emptyDisk,
      getAvailableMemory: plentyOfMemory,
      runProcessor: processor,
    });
    expect(getActiveRunCount()).toBe(1);

    // Second claim must be blocked immediately because live maxConcurrentRuns=1
    const { db: db2, query: query2 } = mockPool([claimRow('run-2', 512)]);
    await processNextRun({
      db: db2,
      getDiskUsageRatio: emptyDisk,
      getAvailableMemory: plentyOfMemory,
      runProcessor: processor,
    });
    expect(query2).not.toHaveBeenCalled();

    release();
    await drain();
  });

  it('blocks claims when sibling runners + Docker containers already reach host maxConcurrentRuns', async () => {
    applyExecutionSettings({ maxConcurrentRuns: 50 });

    // Simulate 50 runs already running across sibling runner + Docker on this host,
    // even while this runner process itself has activeRuns === 0.
    const dockerMap = new Map<string, number>();
    for (let i = 1; i <= 50; i++) {
      dockerMap.set(`run-${String(i)}`, 256);
    }

    const { db, query } = mockPool([claimRow('run-51', 256)]);
    const processor = vi.fn();

    await processNextRun({
      db,
      getDiskUsageRatio: emptyDisk,
      getAvailableMemory: plentyOfMemory,
      getHostContainerMemory: async () => dockerMap,
      runProcessor: processor,
    });

    expect(query).not.toHaveBeenCalled();
    expect(processor).not.toHaveBeenCalled();
  });

  it('passes host-wide remaining memory headroom to claimNextRun across sibling runners (32GB / 900MB scenario)', async () => {
    const origHostMem = config.hostTotalMemoryMb;
    const origReserve = config.memoryReserveMb;
    config.hostTotalMemoryMb = 32_768;
    config.memoryReserveMb = 768; // usableMb = 32_000
    applyExecutionSettings({ maxConcurrentRuns: 50 });

    try {
      // 35 x 900MB = 31_500MB already occupied on this 32GB host by another runner
      const siblingClaims = new Map<string, number>();
      for (let i = 1; i <= 35; i++) {
        siblingClaims.set(`sib-run-${String(i)}`, 900);
      }

      const { db, query } = mockPool([]);
      await processNextRun({
        db,
        getDiskUsageRatio: emptyDisk,
        getAvailableMemory: plentyOfMemory,
        getSiblingHostClaims: async () => siblingClaims,
        runProcessor: vi.fn(),
      });

      // Must pass headroomMb = 500 (NOT null!), so a 900MB run cannot be claimed
      expect(query).toHaveBeenCalledTimes(1);
      const params = query.mock.calls[0][1] as unknown[];
      expect(params[3]).toBe(500);
    } finally {
      config.hostTotalMemoryMb = origHostMem;
      config.memoryReserveMb = origReserve;
    }
  });

  it('skips the claim tick when a sibling runner holds the host claim lock', async () => {
    const { db, query } = mockPool([claimRow('run-1', 512)]);
    const processor = vi.fn();

    await processNextRun({
      db,
      getDiskUsageRatio: emptyDisk,
      getAvailableMemory: plentyOfMemory,
      acquireHostClaimLock: async () => null,
      runProcessor: processor,
    });

    expect(query).not.toHaveBeenCalled();
    expect(processor).not.toHaveBeenCalled();
  });
});

describe('reconcileOrphanedRuns', () => {
  it('marks only dead runs for this runner_id as FAILED and preserves active or still-running Docker containers', async () => {
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          { id: 'run-in-process' },
          { id: 'run-still-in-docker' },
          { id: 'run-dead-orphan-1' },
          { id: 'run-dead-orphan-2' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ id: 'run-dead-orphan-1' }, { id: 'run-dead-orphan-2' }],
      });

    const failed = await reconcileOrphanedRuns(
      { query: queryMock },
      new Set(['run-in-process']),
      new Set(['run-still-in-docker']),
      'runner-host-1'
    );

    expect(failed).toEqual(['run-dead-orphan-1', 'run-dead-orphan-2']);
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(queryMock.mock.calls[0][1]).toEqual(['runner-host-1']);
    expect(queryMock.mock.calls[1][1]).toEqual([['run-dead-orphan-1', 'run-dead-orphan-2']]);
  });

  it('does not issue UPDATE when all RUNNING rows are accounted for', async () => {
    const queryMock = vi.fn().mockResolvedValueOnce({
      rows: [{ id: 'run-ok' }],
    });

    const failed = await reconcileOrphanedRuns(
      { query: queryMock },
      new Set(['run-ok']),
      new Set(),
      'runner-host-1'
    );

    expect(failed).toEqual([]);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('reconciles dead prior runner containers on the same Docker host even when runner_id changed', async () => {
    const now = Date.now();
    const queryMock = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'run-old-container',
            runner_id: 'old-container-id',
            runner_provider: 'local-docker',
            started_at: new Date(now - 5_000),
          },
          {
            id: 'run-live-sibling',
            runner_id: 'live-sibling-id',
            runner_provider: 'local-docker',
            started_at: new Date(now - 120_000),
          },
          {
            id: 'run-other-vm',
            runner_id: 'remote-droplet-id',
            runner_provider: 'digitalocean',
            started_at: new Date(now - 120_000),
          },
          {
            id: 'run-legacy-local',
            runner_id: 'legacy-local-id',
            runner_provider: 'local-docker',
            started_at: new Date(now - 100_000),
          },
          {
            id: 'run-legacy-fresh',
            runner_id: 'fresh-local-id',
            runner_provider: 'local-docker',
            started_at: new Date(now - 10_000),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 'run-old-container', actor_id: 'a1' },
          { id: 'run-legacy-local', actor_id: 'a1' },
        ],
      });

    const onReconciledRun = vi.fn().mockResolvedValue(undefined);
    const failed = await reconcileOrphanedRuns(
      { query: queryMock },
      new Set(),
      new Set(),
      'new-container-id',
      {
        dockerHostId: 'host-1',
        liveHeartbeatRunnerIds: new Set(['live-sibling-id']),
        runnerHostMap: new Map([
          ['old-container-id', 'host-1'],
          ['live-sibling-id', 'host-1'],
          ['remote-droplet-id', 'host-2'],
        ]),
        now,
        onReconciledRun,
      }
    );

    expect(failed).toEqual(['run-old-container', 'run-legacy-local']);
    expect(queryMock.mock.calls[1][1]).toEqual([['run-old-container', 'run-legacy-local']]);
    expect(onReconciledRun).toHaveBeenCalledTimes(2);
  });
});

describe('recoverHostActorContainers', () => {
  it('adopts running containers, recovers exited containers, stops aborted ones, and skips live siblings', async () => {
    const queryMock = vi.fn(async (_sql: string, params?: unknown[]) => {
      const id = params?.[0];
      if (id === 'run-running')
        return { rows: [{ ...claimRow('run-running'), status: 'RUNNING' }] };
      if (id === 'run-exited') return { rows: [{ ...claimRow('run-exited'), status: 'RUNNING' }] };
      if (id === 'run-aborted')
        return { rows: [{ ...claimRow('run-aborted'), status: 'ABORTED' }] };
      return { rows: [] };
    });

    const adoptContainer = vi.fn().mockResolvedValue(undefined);
    const recoverExitedContainer = vi.fn().mockResolvedValue(undefined);
    const stopOrphanContainer = vi.fn().mockResolvedValue(undefined);

    const res = await recoverHostActorContainers({
      db: { query: queryMock },
      getSiblingState: async () => ({
        liveHeartbeatRunnerIds: new Set(['live-sibling']),
        liveSiblingRunIds: new Set(['run-sibling-owned']),
      }),
      listContainers: async () => [
        {
          containerId: 'c1',
          runId: 'run-running',
          state: 'running',
          memoryMb: 900,
          runnerId: 'old-runner',
        },
        {
          containerId: 'c2',
          runId: 'run-exited',
          state: 'exited',
          memoryMb: 900,
          runnerId: 'old-runner',
        },
        {
          containerId: 'c3',
          runId: 'run-aborted',
          state: 'running',
          memoryMb: 900,
          runnerId: 'old-runner',
        },
        {
          containerId: 'c4',
          runId: 'run-sibling-owned',
          state: 'running',
          memoryMb: 900,
          runnerId: 'live-sibling',
        },
      ],
      adoptContainer,
      recoverExitedContainer,
      stopOrphanContainer,
    });

    expect(res).toEqual({
      adopted: ['run-running'],
      recovered: ['run-exited'],
      stopped: ['run-aborted'],
    });
    expect(adoptContainer).toHaveBeenCalledTimes(1);
    expect(recoverExitedContainer).toHaveBeenCalledTimes(1);
    expect(stopOrphanContainer).toHaveBeenCalledWith('run-aborted');
  });
});

describe('queryWithRetry', () => {
  it('retries transient DB failures and returns the result once an attempt succeeds', async () => {
    const op = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('connection terminated unexpectedly'))
      .mockRejectedValueOnce(new Error('timeout expired'))
      .mockResolvedValueOnce('updated');

    const result = await queryWithRetry(op, 'terminalize run-1', {
      maxAttempts: 3,
      baseDelayMs: 1,
    });

    expect(result).toBe('updated');
    expect(op).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it('rethrows the last error once maxAttempts are exhausted', async () => {
    const op = vi
      .fn<() => Promise<never>>()
      .mockRejectedValueOnce(new Error('first blip'))
      .mockRejectedValueOnce(new Error('still unreachable'));

    await expect(
      queryWithRetry(op, 'terminalize run-2', { maxAttempts: 2, baseDelayMs: 1 })
    ).rejects.toThrow('still unreachable');
    expect(op).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
