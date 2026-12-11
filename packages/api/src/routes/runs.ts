/**
 * Run routes - Apify-compatible endpoints for Actor runs.
 */

import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { nanoid } from 'nanoid';
import { query, getClient } from '../db/index.js';
import { appendSearchCondition } from '../db/search.js';
import { redis } from '../storage/redis.js';
import { authenticate } from '../auth/middleware.js';
import {
  UpdateRunSchema,
  TERMINAL_RUN_STATUSES,
  ListRunsQuerySchema,
  RunsHistogramQuerySchema,
  AbortAllRunsBodySchema,
  RunsActorAnalyticsQuerySchema,
  type ListRunsQuery,
  type RunSortBy,
} from '@crawlee-cloud/contract';
import { config } from '../config.js';
import { computeYourCostUsd, hasRecordedPrice, type CostWindow } from '../lib/run-cost.js';
import {
  getRequestWorkspace,
  requireWorkspaceRole,
  buildWorkspaceWhere,
  buildResourceAccessWhere,
  type WorkspaceScope,
} from '../auth/workspace.js';
import { recordAuditLog } from '../lib/audit.js';
import {
  waitForTerminal,
  parseWaitForFinish,
  createWaitAbortFactory,
  isTerminalStatus,
  markLongPoll,
} from '../lib/wait-for-terminal.js';
import { sendDatasetItems, type DatasetItemsQuery } from '../lib/dataset-items.js';
import { selectRunBuildStamp } from '../lib/builds.js';

export interface RunRow {
  id: string;
  actor_id: string | null;
  user_id: string | null;
  status: string;
  status_message: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  default_dataset_id: string | null;
  default_key_value_store_id: string | null;
  default_request_queue_id: string | null;
  timeout_secs: number;
  memory_mbytes: number;
  container_url: string | null;
  build_id: string | null;
  build_number: string | null;
  exit_code: number | null;
  stats_json: Record<string, unknown> | null;
  peak_memory_mb: number | null;
  /** Postgres BIGINT arrives as string from node-postgres. */
  network_rx_bytes?: string | number | null;
  network_tx_bytes?: string | number | null;
  retry_count: number;
  origin_run_id: string | null;
  run_after: Date | null;
  priority: boolean;
  created_at: Date;
  modified_at: Date;
  /**
   * Joined from `datasets.item_count` via LEFT JOIN on `default_dataset_id`.
   * Null when the run has no default dataset; otherwise the live count
   * maintained atomically by the dataset push endpoint (see
   * routes/datasets.ts, the CTE that does `UPDATE datasets SET item_count
   * = item_count + N ... RETURNING item_count`).
   *
   * Lives on every endpoint that returns a formatRun so the dashboard
   * can render an Items column without an N+1 round-trip per row.
   */
  default_dataset_item_count: number | null;
}

/**
 * Shared SELECT for any query feeding `formatRun`. The LEFT JOIN is on
 * the datasets PK (cheap, no row multiplication — datasets are 1:1 with
 * `runs.default_dataset_id`). Centralized so all call sites stay in
 * lockstep: a divergence here would have some endpoints emit live
 * `defaultDatasetItemCount` and others emit `null` for the same run.
 */
const RUN_SELECT_WITH_DATASET_COUNT = `
  SELECT r.*, d.item_count AS default_dataset_item_count
  FROM runs r
  LEFT JOIN datasets d ON d.id = r.default_dataset_id
`;

/**
 * Loads one run (with its live dataset item count) scoped to `userId`, or
 * null. Each call checks out its own pooled connection, so it is safe as a
 * `waitForTerminal` loader.
 */
export async function loadRun(
  runId: string,
  userId: string,
  isAdmin = false
): Promise<RunRow | null> {
  const params: unknown[] = [runId];
  const accessWhere = buildResourceAccessWhere(userId, isAdmin, params, 'r');
  const result = await query<RunRow>(
    `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND ${accessWhere}`,
    params
  );
  return result.rows[0] ?? null;
}

export const runsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);
  const waitAbortSignal = createWaitAbortFactory(fastify);

  /**
   * GET /v2/actor-runs - List runs (user-scoped, filterable, paginated).
   *
   * Query params (all optional):
   *   status   = READY|RUNNING|SUCCEEDED|FAILED|TIMING-OUT|TIMED-OUT|ABORTING|ABORTED,
   *              or a comma-separated list of them (any-of)
   *   actorId  = filter to one actor
   *   q        = case-insensitive substring search (run id, actor id, actor name/title)
   *   since    = ISO datetime, runs created at >= this (extension)
   *   until    = ISO datetime, runs created at <  this (extension)
   *   startedAfter / startedBefore = ISO datetime, run start time (created
   *              time while READY), both bounds inclusive — Apify's filters
   *   limit    = page size, default 50, max 200
   *   offset   = page offset, default 0
   *   sortBy   = createdAt|startedAt|id|actor|status|duration|ram|bandwidth|items (default createdAt)
   *   desc     = sort descending (default true — newest to oldest). 'false'/'0' for asc.
   *
   * Returns Apify-shaped { data: { total, count, offset, limit, desc, items } }
   * where total is the *real* count of matching rows (not the page size).
   */
  fastify.get('/actor-runs', async (request) => {
    const q = ListRunsQuerySchema.parse(request.query);
    const ws = await getRequestWorkspace(request);
    return { data: await listRuns(request.user!.id, q, ws) };
  });

  /**
   * GET /v2/actor-runs/stats - Aggregate counts for the operator dashboard.
   *
   * Single indexed query returns all status counters and the 24h failure
   * count. Replaces the old client-side aggregation that filtered the first
   * page of /v2/actor-runs (capped at 50 rows) and silently under-counted
   * once a user crossed 50 runs total.
   *
   * Static path is registered before `/actor-runs/:runId` so Fastify's trie
   * matches "stats" literally rather than as a runId.
   */
  fastify.get('/actor-runs/stats', async (request) => {
    const ws = await getRequestWorkspace(request);
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params);

    // `failed` counts FAILED and TIMED-OUT together — TIMED-OUT is
    // operationally a failure (platform killed the run for missing its
    // deadline) and the dashboard's hourly histogram already groups them
    // the same way. ABORTED stays excluded: that's operator cancellation,
    // not a failure.
    const result = await query<{
      total: string;
      running: string;
      succeeded: string;
      failed: string;
      failed_last_24h: string;
      bandwidth_last_24h_bytes?: string;
      total_bandwidth_bytes?: string;
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE status = 'RUNNING')::text AS running,
         COUNT(*) FILTER (WHERE status = 'SUCCEEDED')::text AS succeeded,
         COUNT(*) FILTER (WHERE status IN ('FAILED', 'TIMED-OUT'))::text AS failed,
         COUNT(*) FILTER (
           WHERE status IN ('FAILED', 'TIMED-OUT')
             AND created_at >= date_trunc('hour', NOW()) - INTERVAL '23 hours'
         )::text AS failed_last_24h,
         COALESCE(
           SUM(COALESCE(network_rx_bytes, 0) + COALESCE(network_tx_bytes, 0)) FILTER (
             WHERE created_at >= date_trunc('hour', NOW()) - INTERVAL '23 hours'
           ),
           0
         )::text AS bandwidth_last_24h_bytes,
         COALESCE(
           SUM(COALESCE(network_rx_bytes, 0) + COALESCE(network_tx_bytes, 0)),
           0
         )::text AS total_bandwidth_bytes
       FROM runs
       WHERE ${wsWhere}`,
      params
    );
    const row = result.rows[0]!;
    return {
      data: {
        total: parseInt(row.total, 10),
        running: parseInt(row.running, 10),
        succeeded: parseInt(row.succeeded, 10),
        failed: parseInt(row.failed, 10),
        failedLast24h: parseInt(row.failed_last_24h, 10),
        bandwidthLast24hBytes: parseOptionalBytes(row.bandwidth_last_24h_bytes) ?? 0,
        totalBandwidthBytes: parseOptionalBytes(row.total_bandwidth_bytes) ?? 0,
      },
    };
  });

  /**
   * GET /v2/actor-runs/histogram - Hourly run counts for the dashboard.
   */
  fastify.get('/actor-runs/histogram', async (request) => {
    const q = RunsHistogramQuerySchema.parse(request.query);
    const hours = q.hours ?? 24;

    const ws = await getRequestWorkspace(request);
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params);
    params.push(hours);
    const hoursParam = `$${params.length}`;

    // make_interval keeps `hours` parameterised — no SQL string-building. The
    // spine is `hours` rows: [now-hour - (hours-1)h, ..., now-hour].
    const result = await query<{ bucket: Date; total: string; failed: string }>(
      `WITH spine AS (
         SELECT generate_series(
           date_trunc('hour', NOW()) - make_interval(hours => ${hoursParam} - 1),
           date_trunc('hour', NOW()),
           INTERVAL '1 hour'
         ) AS bucket
       ),
       agg AS (
         SELECT
           date_trunc('hour', created_at) AS bucket,
           COUNT(*)::text AS total,
           COUNT(*) FILTER (WHERE status IN ('FAILED', 'TIMED-OUT'))::text AS failed
         FROM runs
         WHERE ${wsWhere}
           AND created_at >= date_trunc('hour', NOW()) - make_interval(hours => ${hoursParam} - 1)
         GROUP BY bucket
       )
       SELECT
         spine.bucket,
         COALESCE(agg.total, '0') AS total,
         COALESCE(agg.failed, '0') AS failed
       FROM spine
       LEFT JOIN agg USING (bucket)
       ORDER BY spine.bucket ASC`,
      params
    );

    return {
      data: {
        hours,
        buckets: result.rows.map((r) => ({
          hour: r.bucket instanceof Date ? r.bucket.toISOString() : String(r.bucket),
          total: parseInt(r.total, 10),
          failed: parseInt(r.failed, 10),
        })),
      },
    };
  });

  /**
   * GET /v2/actor-runs/actor-analytics - Per-actor performance & cost breakdown.
   *
   * Returns success rate, average duration, peak RAM, scraped items, and estimated
   * Apify compute-unit cost grouped by actor over the trailing `days` window.
   */
  fastify.get('/actor-runs/actor-analytics', async (request) => {
    const q = RunsActorAnalyticsQuerySchema.parse(request.query);
    const days = q.days ?? 7;
    const limit = q.limit ?? 10;

    const ws = await getRequestWorkspace(request);
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params, 'r');
    params.push(days);
    const daysParam = `$${params.length}`;
    params.push(limit);
    const limitParam = `$${params.length}`;

    const result = await query<{
      actor_id: string | null;
      actor_name: string | null;
      actor_title: string | null;
      total_runs: string;
      succeeded_runs: string;
      failed_runs: string;
      aborted_runs: string;
      active_runs: string;
      avg_duration_secs: string | null;
      avg_peak_memory_mb: string | null;
      max_peak_memory_mb: string | null;
      total_items: string;
      total_compute_units: string;
      total_bandwidth_bytes?: string;
      total_rx_bytes?: string;
      total_tx_bytes?: string;
      last_run_at: Date | null;
    }>(
      `SELECT
         r.actor_id,
         a.name AS actor_name,
         a.title AS actor_title,
         COUNT(*)::text AS total_runs,
         COUNT(*) FILTER (WHERE r.status = 'SUCCEEDED')::text AS succeeded_runs,
         COUNT(*) FILTER (WHERE r.status IN ('FAILED', 'TIMED-OUT'))::text AS failed_runs,
         COUNT(*) FILTER (WHERE r.status = 'ABORTED')::text AS aborted_runs,
         COUNT(*) FILTER (WHERE r.status IN ('READY', 'RUNNING'))::text AS active_runs,
         AVG(
           CASE
             WHEN r.started_at IS NOT NULL AND r.finished_at IS NOT NULL
             THEN GREATEST(0, EXTRACT(EPOCH FROM (r.finished_at - r.started_at)))
             ELSE NULL
           END
         )::text AS avg_duration_secs,
         AVG(r.peak_memory_mb)::text AS avg_peak_memory_mb,
         MAX(r.peak_memory_mb)::text AS max_peak_memory_mb,
         COALESCE(SUM(COALESCE(d.item_count, 0)), 0)::text AS total_items,
         COALESCE(SUM(
           CASE
             WHEN r.started_at IS NOT NULL AND r.finished_at IS NOT NULL
             THEN (COALESCE(r.memory_mbytes, 1024)::numeric / 1024.0) *
                  (GREATEST(0, EXTRACT(EPOCH FROM (r.finished_at - r.started_at))) / 3600.0)
             ELSE 0
           END
         ), 0)::text AS total_compute_units,
         COALESCE(SUM(COALESCE(r.network_rx_bytes, 0) + COALESCE(r.network_tx_bytes, 0)), 0)::text AS total_bandwidth_bytes,
         COALESCE(SUM(COALESCE(r.network_rx_bytes, 0)), 0)::text AS total_rx_bytes,
         COALESCE(SUM(COALESCE(r.network_tx_bytes, 0)), 0)::text AS total_tx_bytes,
         MAX(r.created_at) AS last_run_at
       FROM runs r
       LEFT JOIN actors a ON a.id = r.actor_id
       LEFT JOIN datasets d ON d.id = r.default_dataset_id
       WHERE ${wsWhere}
         AND r.created_at >= NOW() - make_interval(days => ${daysParam})
       GROUP BY r.actor_id, a.name, a.title
       ORDER BY COUNT(*) DESC, MAX(r.created_at) DESC
       LIMIT ${limitParam}`,
      params
    );

    const items = result.rows.map((row) => {
      const totalRuns = parseInt(row.total_runs, 10);
      const succeededRuns = parseInt(row.succeeded_runs, 10);
      const failedRuns = parseInt(row.failed_runs, 10);
      const abortedRuns = parseInt(row.aborted_runs, 10);
      const activeRuns = parseInt(row.active_runs, 10);
      const finishedDecisive = succeededRuns + failedRuns;
      const successRatePct =
        finishedDecisive > 0 ? Math.round((succeededRuns / finishedDecisive) * 1000) / 10 : null;
      const avgDurationSecs =
        row.avg_duration_secs !== null
          ? Math.round(parseFloat(row.avg_duration_secs) * 10) / 10
          : null;
      const avgPeakMemoryMb =
        row.avg_peak_memory_mb !== null ? Math.round(parseFloat(row.avg_peak_memory_mb)) : null;
      const maxPeakMemoryMb =
        row.max_peak_memory_mb !== null ? parseInt(row.max_peak_memory_mb, 10) : null;
      const totalItems = parseInt(row.total_items, 10);
      const computeUnits = parseFloat(row.total_compute_units) || 0;
      const estimatedApifyCostUsd = Math.round(computeUnits * config.apifyCuPrice * 1e4) / 1e4;
      const totalRxBytes = parseOptionalBytes(row.total_rx_bytes) ?? 0;
      const totalTxBytes = parseOptionalBytes(row.total_tx_bytes) ?? 0;
      const totalBandwidthBytes =
        parseOptionalBytes(row.total_bandwidth_bytes) ?? totalRxBytes + totalTxBytes;

      return {
        actorId: row.actor_id,
        actorName: row.actor_name,
        actorTitle: row.actor_title,
        totalRuns,
        succeededRuns,
        failedRuns,
        abortedRuns,
        activeRuns,
        successRatePct,
        avgDurationSecs,
        avgPeakMemoryMb,
        maxPeakMemoryMb,
        totalItems,
        totalBandwidthBytes,
        totalRxBytes,
        totalTxBytes,
        estimatedApifyCostUsd,
        lastRunAt: row.last_run_at,
      };
    });

    return {
      data: {
        days,
        items,
      },
    };
  });

  /**
   * GET /v2/actor-runs/active-by-actor - RUNNING and READY counts per actor
   * in the active workspace. Only actors with at least one active run appear.
   */
  fastify.get('/actor-runs/active-by-actor', async (request) => {
    const ws = await getRequestWorkspace(request);
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params);

    const result = await query<{ actor_id: string | null; running: string; queued: string }>(
      `SELECT
         actor_id,
         COUNT(*) FILTER (WHERE status = 'RUNNING')::text AS running,
         COUNT(*) FILTER (WHERE status = 'READY')::text AS queued
       FROM runs
       WHERE ${wsWhere} AND status IN ('READY', 'RUNNING')
       GROUP BY actor_id
       ORDER BY COUNT(*) DESC`,
      params
    );

    return {
      data: {
        items: result.rows.map((row) => ({
          actorId: row.actor_id,
          running: parseInt(row.running, 10),
          queued: parseInt(row.queued, 10),
        })),
      },
    };
  });

  /**
   * POST /v2/actor-runs/abort-all - Abort all active (RUNNING and/or READY) runs
   * in the active workspace, optionally scoped to a single actor or status subset.
   *
   * Static path is registered before `/actor-runs/:runId` so Fastify's router
   * matches "abort-all" literally rather than as a runId.
   */
  fastify.post('/actor-runs/abort-all', async (request) => {
    const body = AbortAllRunsBodySchema.parse(request.body ?? {});
    const ws = await getRequestWorkspace(request);
    await requireWorkspaceRole(request, ws.orgId, 'member');

    const statuses = Array.from(new Set(body.statuses ?? ['READY', 'RUNNING']));
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params);
    const where: string[] = [wsWhere];

    params.push(statuses);
    where.push(`status = ANY($${params.length}::text[])`);

    if (body.actorId !== undefined) {
      params.push(body.actorId);
      where.push(`actor_id = $${params.length}`);
    }

    // Lock matching rows first via FOR UPDATE so a runner claiming READY runs
    // with FOR UPDATE SKIP LOCKED cannot race with the bulk abort, and so
    // RETURNING carries the exact pre-update status for accurate counts +
    // targeted Redis run:abort fan-out (only RUNNING runs need container stop).
    const result = await query<{ id: string; previous_status: string }>(
      `UPDATE runs r
       SET status = 'ABORTED', finished_at = NOW(), modified_at = NOW()
       FROM (
         SELECT id, status
         FROM runs
         WHERE ${where.join(' AND ')}
         FOR UPDATE
       ) t
       WHERE r.id = t.id
       RETURNING r.id, t.status AS previous_status`,
      params
    );

    const abortedRunIds: string[] = [];
    const runningRunIds: string[] = [];
    let abortedQueuedCount = 0;

    for (const row of result.rows) {
      abortedRunIds.push(row.id);
      if (row.previous_status === 'RUNNING') {
        runningRunIds.push(row.id);
      } else {
        abortedQueuedCount++;
      }
    }

    // Notify owning runners to stop containers / in-flight pulls for every
    // aborted RUNNING run. Bounded chunks keep Redis pipelining polite under
    // large bulk aborts; best-effort since DB status is already terminal.
    const PUBLISH_CHUNK_SIZE = 50;
    for (let i = 0; i < runningRunIds.length; i += PUBLISH_CHUNK_SIZE) {
      const chunk = runningRunIds.slice(i, i + PUBLISH_CHUNK_SIZE);
      const settled = await Promise.allSettled(
        chunk.map((runId) => redis.publish('run:abort', runId))
      );
      for (let j = 0; j < settled.length; j++) {
        const outcome = settled[j];
        if (outcome && outcome.status === 'rejected') {
          fastify.log.warn(
            `Failed to publish run:abort for ${chunk[j]}: ${(outcome.reason as Error)?.message ?? String(outcome.reason)}`
          );
        }
      }
    }

    if (abortedRunIds.length > 0) {
      void recordAuditLog(request, {
        action: 'run.abort_all',
        resourceType: 'run',
        resourceId: body.actorId ?? null,
        orgId: ws.orgId,
        metadata: {
          abortedCount: abortedRunIds.length,
          abortedRunningCount: runningRunIds.length,
          abortedQueuedCount,
          actorId: body.actorId ?? null,
          statuses,
        },
      });
    }

    return {
      data: {
        abortedCount: abortedRunIds.length,
        abortedRunningCount: runningRunIds.length,
        abortedQueuedCount,
        abortedRunIds,
      },
    };
  });

  /**
   * GET /v2/actor-runs/:runId - Get run (user or team scoped)
   *
   * `waitForFinish=N` (seconds, floored, clamped to 60) long-polls: the
   * request is held until the run is terminal or N seconds pass (at most
   * MAX_WAIT_MS, ~55s, to stay under 60s proxy timeouts), then returns the
   * current state (terminal or not). A failed re-poll returns the last state. Client disconnect and server shutdown
   * end the wait early. Not-found returns 404 without waiting.
   */
  fastify.get<{ Params: { runId: string } }>('/actor-runs/:runId', async (request, reply) => {
    const { runId } = request.params;
    const isAdmin = request.user?.role === 'admin';
    const waitSecs = parseWaitForFinish(request.query);

    const load = () => loadRun(runId, request.user!.id, isAdmin);

    let row: RunRow | null;
    if (waitSecs > 0) {
      const abort = waitAbortSignal(reply);
      try {
        row = await waitForTerminal({
          load,
          isTerminal: (r) => isTerminalStatus(r.status),
          waitSecs,
          signal: abort.signal,
          // Only requests that are actually held open leave the latency
          // histogram; already-terminal / not-found answers stay in it.
          onWait: () => markLongPoll(request),
          onLoadError: (err) =>
            request.log.warn({ err, runId }, 'waitForFinish re-poll failed; returning last state'),
        });
      } finally {
        abort.dispose();
      }
    } else {
      row = await load();
    }

    if (!row) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Run not found' } };
    }

    return { data: formatRun(row) };
  });

  /**
   * GET /v2/actor-runs/:runId/metrics - Realtime RAM & peak usage for an actor run.
   *
   * Returns live snapshot and recent history from Redis when available,
   * falling back to persisted runs.peak_memory_mb and runs.memory_mbytes in Postgres.
   */
  fastify.get<{ Params: { runId: string } }>(
    '/actor-runs/:runId/metrics',
    async (request, reply) => {
      const { runId } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [runId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 'r');

      const result = await query<RunRow>(
        `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND ${accessWhere}`,
        params
      );

      const run = result.rows[0];
      if (!run) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Run not found' } };
      }

      const memoryLimitMb = run.memory_mbytes ?? 1024;
      let peakMemoryMb = run.peak_memory_mb ?? null;
      let networkRxBytes = parseOptionalBytes(run.network_rx_bytes);
      let networkTxBytes = parseOptionalBytes(run.network_tx_bytes);
      let current: {
        runId: string;
        timestamp: string;
        usedMb: number;
        limitMb: number;
        percent: number;
        peakMemoryMb: number;
        networkRxBytes?: number;
        networkTxBytes?: number;
        networkTotalBytes?: number;
      } | null = null;
      let history: Array<{
        runId: string;
        timestamp: string;
        usedMb: number;
        limitMb: number;
        percent: number;
        peakMemoryMb: number;
        networkRxBytes?: number;
        networkTxBytes?: number;
        networkTotalBytes?: number;
      }> = [];

      try {
        const [rawCurrent, rawHistory] = await Promise.all([
          redis.get(`metrics:${runId}`),
          redis.lrange(`metrics:history:${runId}`, -120, -1),
        ]);

        if (rawCurrent) {
          current = JSON.parse(rawCurrent);
          if (current?.peakMemoryMb !== undefined) {
            peakMemoryMb = Math.max(peakMemoryMb ?? 0, current.peakMemoryMb);
          }
          const liveRx = parseOptionalBytes(current?.networkRxBytes);
          const liveTx = parseOptionalBytes(current?.networkTxBytes);
          if (liveRx !== null) {
            networkRxBytes = Math.max(networkRxBytes ?? 0, liveRx);
          }
          if (liveTx !== null) {
            networkTxBytes = Math.max(networkTxBytes ?? 0, liveTx);
          }
        }

        if (rawHistory && rawHistory.length > 0) {
          history = rawHistory
            .map((item) => {
              try {
                return JSON.parse(item);
              } catch {
                return null;
              }
            })
            .filter(Boolean);
        }
      } catch (err) {
        request.log.warn({ err }, 'Failed to read metrics from Redis');
      }

      const networkTotalBytes =
        networkRxBytes !== null || networkTxBytes !== null
          ? (networkRxBytes ?? 0) + (networkTxBytes ?? 0)
          : null;

      return {
        data: {
          runId: run.id,
          status: run.status,
          memoryLimitMb,
          peakMemoryMb,
          networkRxBytes,
          networkTxBytes,
          networkTotalBytes,
          current,
          history,
        },
      };
    }
  );

  /**
   * GET /v2/actor-runs/:runId/metrics/stream - WebSocket streaming for real-time RAM usage.
   */
  fastify.get<{ Params: { runId: string } }>(
    '/actor-runs/:runId/metrics/stream',
    { websocket: true },
    async (socket, request) => {
      const { runId } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [runId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 'r');

      const result = await query<RunRow>(
        `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND ${accessWhere}`,
        params
      );

      if (!result.rows[0]) {
        socket.send(JSON.stringify({ error: 'Run not found or access denied' }));
        socket.close();
        return;
      }

      try {
        const rawCurrent = await redis.get(`metrics:${runId}`);
        if (rawCurrent) {
          socket.send(rawCurrent);
        }
      } catch {
        // Ignore initial cache read error
      }

      const sub = redis.duplicate();
      await sub.subscribe(`metrics:${runId}`);

      const onMessage = (channel: string, message: string) => {
        if (channel === `metrics:${runId}`) {
          try {
            socket.send(message);
          } catch {
            // Socket closed or connection broken
          }
        }
      };

      sub.on('message', onMessage);

      socket.on('close', () => {
        sub.unsubscribe(`metrics:${runId}`).catch(() => {});
        sub.quit().catch(() => {});
      });

      socket.on('error', () => {
        sub.unsubscribe(`metrics:${runId}`).catch(() => {});
        sub.quit().catch(() => {});
      });
    }
  );

  /**
   * GET /v2/actor-runs/:runId/cost - Run cost analysis (user-scoped).
   *
   * Actual-overlap attribution: this run's share of the droplet-hours it
   * consumed, split among the runs that actually shared the droplet.
   * Computed on read — never persisted — so still-running siblings (their
   * provisional end is NOW()) and scaler-reaped zombies (finished_at gets
   * backdated) self-correct on the next read. Not part of the Apify v2
   * surface; the dashboard treats it as best-effort decoration.
   */
  fastify.get<{ Params: { runId: string } }>('/actor-runs/:runId/cost', async (request, reply) => {
    const { runId } = request.params;
    const isAdmin = request.user?.role === 'admin';
    const params: unknown[] = [runId];
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 'r');

    const result = await query<{
      id: string;
      status: string;
      started_at: Date | null;
      finished_at: Date | null;
      memory_mbytes: number;
      runner_id: string | null;
      runner_price_hourly: string | null; // pg NUMERIC → string
      runner_provider: string | null;
      default_dataset_item_count: number | null;
    }>(
      `SELECT r.id, r.status, r.started_at, r.finished_at,
                COALESCE(r.memory_mbytes, 1024) AS memory_mbytes,
                r.runner_id, r.runner_price_hourly, r.runner_provider,
                d.item_count AS default_dataset_item_count
         FROM runs r
         LEFT JOIN datasets d ON d.id = r.default_dataset_id
         WHERE r.id = $1 AND ${accessWhere}`,
      params
    );

    const run = result.rows[0];
    if (!run) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Run not found' } };
    }

    if (!isTerminalStatus(run.status) || !run.started_at || !run.finished_at) {
      reply.status(400);
      return {
        error: {
          type: 'run-not-finished',
          message: 'Cost analysis is only available for finished runs',
        },
      };
    }

    // Clamp: started_at is stamped by the Postgres clock at claim while
    // finished_at comes from the runner's clock at completion (queue.ts) —
    // skew can make a short run "finish before it starts", which would
    // otherwise yield a negative Apify estimate. computeOverlapCost
    // already self-guards (end <= start → 0).
    const durationHours = Math.max(
      0,
      (run.finished_at.getTime() - run.started_at.getTime()) / 3_600_000
    );
    const computeUnits = (run.memory_mbytes / 1024) * durationHours;
    const apifyCostUsd = computeUnits * config.apifyCuPrice;
    const itemCount = run.default_dataset_item_count ?? 0;
    const priceHourly =
      run.runner_price_hourly === null ? null : parseFloat(run.runner_price_hourly);

    let siblings: CostWindow[] = [];
    if (hasRecordedPrice({ runnerId: run.runner_id, priceHourly })) {
      // Siblings across ALL users — droplets are platform-wide. Only
      // window timestamps leave the query; no cross-user data exposure.
      const siblingRes = await query<CostWindow & Record<string, unknown>>(
        `SELECT started_at AS "startedAt", finished_at AS "finishedAt"
           FROM runs
           WHERE runner_id = $1 AND id != $2 AND started_at IS NOT NULL
             AND started_at < $3 AND COALESCE(finished_at, NOW()) > $4`,
        [run.runner_id, run.id, run.finished_at, run.started_at]
      );
      siblings = siblingRes.rows;
    }
    const overlappingRuns = siblings.length;
    const yourCostUsd = computeYourCostUsd(
      {
        runnerProvider: run.runner_provider,
        runnerId: run.runner_id,
        priceHourly,
        startedAt: run.started_at,
        finishedAt: run.finished_at,
      },
      siblings,
      new Date()
    );

    const round6 = (v: number | null): number | null =>
      v === null ? null : Math.round(v * 1e6) / 1e6;
    const per1k = (cost: number | null): number | null =>
      cost === null || itemCount === 0 ? null : (cost / itemCount) * 1000;
    const savingsPct =
      yourCostUsd !== null && apifyCostUsd > 0
        ? Math.round(((apifyCostUsd - yourCostUsd) / apifyCostUsd) * 1000) / 10
        : null;

    return {
      data: {
        yourCostUsd: round6(yourCostUsd),
        apifyCostUsd: round6(apifyCostUsd),
        savingsPct,
        itemCount,
        yourCostPer1kItems: round6(per1k(yourCostUsd)),
        apifyCostPer1kItems: round6(per1k(apifyCostUsd)),
        inputs: {
          runnerProvider: run.runner_provider,
          runnerPriceHourly: priceHourly,
          overlappingRuns,
          apifyCuPrice: config.apifyCuPrice,
          computeUnits: round6(computeUnits),
          durationHours: round6(durationHours),
        },
      },
    };
  });

  /**
   * GET /v2/actor-runs/costs?ids=a,b,c - Batch your-cost for the runs list.
   *
   * Returns only { yourCostUsd } per run — the runs table shows a single
   * compact figure; the full breakdown stays on GET /:runId/cost. Runs that
   * are unknown, another user's, or not yet terminal are silently omitted
   * from the map (best-effort decoration, never an error). Static segment
   * "costs" wins over the :runId param route in find-my-way, so this
   * coexists with GET /actor-runs/:runId like /stats and /histogram do.
   */
  fastify.get<{ Querystring: { ids?: string | string[] } }>(
    '/actor-runs/costs',
    async (request, reply) => {
      // Repeated params (?ids=a&ids=b) parse as an array — normalize instead
      // of letting .split() throw a 500 on a malformed-but-harmless request.
      const idsParam = request.query.ids;
      const idsStr = Array.isArray(idsParam) ? idsParam.join(',') : (idsParam ?? '');
      const ids = [
        ...new Set(
          idsStr
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ];
      if (ids.length === 0) return { data: { costs: {} } };
      if (ids.length > 50) {
        reply.status(400);
        return { error: { type: 'invalid-request', message: 'At most 50 run ids per request' } };
      }

      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [ids];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params);

      const runsRes = await query<{
        id: string;
        started_at: Date;
        finished_at: Date;
        runner_id: string | null;
        runner_price_hourly: string | null; // pg NUMERIC → string
        runner_provider: string | null;
      }>(
        `SELECT id, started_at, finished_at, runner_id, runner_price_hourly, runner_provider
         FROM runs
         WHERE id = ANY($1) AND ${accessWhere}
           AND status IN ('SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED')
           AND started_at IS NOT NULL AND finished_at IS NOT NULL`,
        params
      );

      // One set-based sibling query for every run with a recorded price in the
      // batch — same overlap-window predicate as the single-run endpoint,
      // keyed back to its target run. Runs without a recorded price skip it.
      const attributed = runsRes.rows.filter((r) =>
        hasRecordedPrice({
          runnerId: r.runner_id,
          priceHourly: r.runner_price_hourly === null ? null : parseFloat(r.runner_price_hourly),
        })
      );
      const siblingsByRun = new Map<string, CostWindow[]>();
      if (attributed.length > 0) {
        const sibRes = await query<{ targetId: string } & CostWindow & Record<string, unknown>>(
          `SELECT t.id AS "targetId",
                s.started_at AS "startedAt", s.finished_at AS "finishedAt"
           FROM runs t
           JOIN runs s
             ON s.runner_id = t.runner_id AND s.id != t.id
            AND s.started_at IS NOT NULL
            AND s.started_at < t.finished_at
            AND COALESCE(s.finished_at, NOW()) > t.started_at
          WHERE t.id = ANY($1)`,
          [attributed.map((r) => r.id)]
        );
        for (const row of sibRes.rows) {
          const list = siblingsByRun.get(row.targetId) ?? [];
          list.push({ startedAt: row.startedAt, finishedAt: row.finishedAt });
          siblingsByRun.set(row.targetId, list);
        }
      }

      const now = new Date();
      // runnerProvider lets a client tell a self-hosted run (unknown price)
      // from one whose attribution was never recorded — both have a null cost.
      const costs: Record<string, { yourCostUsd: number | null; runnerProvider: string | null }> =
        {};
      for (const run of runsRes.rows) {
        const priceHourly =
          run.runner_price_hourly === null ? null : parseFloat(run.runner_price_hourly);
        const yourCostUsd = computeYourCostUsd(
          {
            runnerProvider: run.runner_provider,
            runnerId: run.runner_id,
            priceHourly,
            startedAt: run.started_at,
            finishedAt: run.finished_at,
          },
          siblingsByRun.get(run.id) ?? [],
          now
        );
        costs[run.id] = {
          yourCostUsd: yourCostUsd === null ? null : Math.round(yourCostUsd * 1e6) / 1e6,
          runnerProvider: run.runner_provider,
        };
      }
      return { data: { costs } };
    }
  );

  /**
   * PUT /v2/actor-runs/:runId - Update run status
   */
  fastify.put<{
    Params: { runId: string };
    Body: {
      status?: string;
      statusMessage?: string;
    };
  }>('/actor-runs/:runId', async (request, reply) => {
    const { runId } = request.params;
    const { status, statusMessage } = UpdateRunSchema.parse(request.body);

    // A run token may end its own run (Actor.fail()) but not move it back
    // to READY/RUNNING: that would requeue the run for another container
    // and a fresh timeout. The route scope already limits it to its own run.
    if (request.user?.runId && status !== undefined && !TERMINAL_RUN_STATUSES.includes(status)) {
      reply.status(403);
      return {
        error: {
          type: 'insufficient-permissions',
          message: 'A run token can only set a terminal status',
        },
      };
    }

    const setClauses: string[] = ['modified_at = NOW()'];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (status !== undefined) {
      setClauses.push(`status = $${paramIndex++}`);
      values.push(status);

      if (status === 'RUNNING') {
        setClauses.push('started_at = COALESCE(started_at, NOW())');
      }

      // Set finished_at if terminal status
      if (TERMINAL_RUN_STATUSES.includes(status)) {
        setClauses.push('finished_at = NOW()');
      }
    }
    if (statusMessage !== undefined) {
      setClauses.push(`status_message = $${paramIndex++}`);
      values.push(statusMessage);
    }

    values.push(runId);
    const runIdParam = `$${values.length}`;
    const isAdmin = request.user?.role === 'admin';
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, values);

    // A run token stays valid briefly after an abort (run-tokens.ts) so
    // the actor can flush its writes; it must not turn ABORTED into its
    // own exit status. Status-message updates still apply.
    const onlyWhileRunning =
      request.user?.runId && status !== undefined ? ` AND status = 'RUNNING'` : '';
    // CTE pattern: UPDATE returns the touched row, then we LEFT JOIN it
    // against datasets to populate default_dataset_item_count for the
    // formatRun output. Without this, the mutating endpoints would return
    // a payload that lacks `defaultDatasetItemCount` while LIST and GET
    // include it — the divergence the centralized `formatRun` contract
    // is meant to prevent.
    const result = await query<RunRow>(
      `
      WITH updated AS (
        UPDATE runs SET ${setClauses.join(', ')}
        WHERE id = ${runIdParam} AND ${accessWhere}${onlyWhileRunning}
        RETURNING *
      )
      SELECT r.*, d.item_count AS default_dataset_item_count
      FROM updated r
      LEFT JOIN datasets d ON d.id = r.default_dataset_id
    `,
      values
    );

    if (!result.rows[0] && onlyWhileRunning) {
      // Already finished (aborted): keep its status, still take the status
      // message (Actor.fail('…') sends both), and report the run.
      if (statusMessage !== undefined) {
        await query(
          'UPDATE runs SET status_message = $1, modified_at = NOW() WHERE id = $2 AND user_id = $3',
          [statusMessage, runId, request.user!.id]
        );
      }
      const current = await query<RunRow>(
        `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND r.user_id = $2`,
        [runId, request.user!.id]
      );
      if (current.rows[0]) return { data: formatRun(current.rows[0]) };
    }
    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Run not found' } };
    }

    return { data: formatRun(result.rows[0]) };
  });

  /**
   * POST /v2/actor-runs/:runId/abort - Abort run (user-scoped)
   *
   * Apify parity:
   *   READY    → ABORTED here; the runner only claims READY rows, so it
   *              never starts. ACTOR.RUN.ABORTED webhooks are queued for
   *              the runner's retry processor to deliver.
   *   RUNNING  → ABORTED + `run:abort` so the owning runner kills the
   *              container (it fires the webhooks on container exit).
   *   terminal → 200 with the run unchanged (apify-client's abort() throws
   *              on 404, so a finished run must not be an error).
   *   unknown / other user's run → 404.
   */
  fastify.post<{ Params: { runId: string } }>(
    '/actor-runs/:runId/abort',
    async (request, reply) => {
      const { runId } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const userId = request.user!.id;

      // CTE pattern (see PUT handler above for rationale) — keeps the
      // formatRun output shape consistent across endpoints.
      const buildAbortQuery = (status: 'READY' | 'RUNNING') => {
        const params: unknown[] = [runId];
        const accessWhere = buildResourceAccessWhere(userId, isAdmin, params);
        const sql = `
      WITH updated AS (
        UPDATE runs
        SET status = 'ABORTED', finished_at = NOW(), modified_at = NOW()
        WHERE id = $1 AND status = '${status}' AND ${accessWhere}
        RETURNING *
      )
      SELECT r.*, d.item_count AS default_dataset_item_count
      FROM updated r
      LEFT JOIN datasets d ON d.id = r.default_dataset_id
    `;
        return { sql, params };
      };

      // READY: flip the status and queue the webhook deliveries in one
      // transaction, so a committed abort always has its deliveries.
      const client = await getClient();
      let abortedReady: RunRow | undefined;
      try {
        await client.query('BEGIN');
        const readyQ = buildAbortQuery('READY');
        const ready = await client.query<RunRow>(readyQ.sql, readyQ.params);
        abortedReady = ready.rows[0];
        if (abortedReady) await queueAbortedWebhooks(client, abortedReady);
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback errors if transaction was already aborted or connection closed
        }
        throw err;
      } finally {
        client.release();
      }
      if (abortedReady) {
        void recordAuditLog(request, {
          action: 'run.abort',
          resourceType: 'run',
          resourceId: runId,
          metadata: { actorId: abortedReady.actor_id, previousStatus: 'READY' },
        });
        return { data: formatRun(abortedReady) };
      }

      const runningQ = buildAbortQuery('RUNNING');
      const running = await query<RunRow>(runningQ.sql, runningQ.params);
      if (running.rows[0]) {
        try {
          await redis.publish('run:abort', runId);
        } catch (err) {
          fastify.log.warn(`Failed to publish run:abort for ${runId}: ${(err as Error).message}`);
        }
        void recordAuditLog(request, {
          action: 'run.abort',
          resourceType: 'run',
          resourceId: runId,
          metadata: { actorId: running.rows[0].actor_id, previousStatus: 'RUNNING' },
        });
        return { data: formatRun(running.rows[0]) };
      }

      // Neither update matched: either the run is already finished
      // (return it unchanged) or it doesn't exist / isn't accessible (404).
      const existing = await loadRun(runId, userId, isAdmin);
      if (!existing) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Run not found' } };
      }
      return { data: formatRun(existing) };
    }
  );

  /**
   * POST /v2/actor-runs/:runId/resurrect - Resurrect failed run (user-scoped)
   */
  fastify.post<{ Params: { runId: string } }>(
    '/actor-runs/:runId/resurrect',
    async (request, reply) => {
      const { runId } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [runId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params);

      // CTE pattern (see PUT handler above for rationale) — keeps the
      // formatRun output shape consistent across endpoints.
      //
      // Resurrect to READY, not RUNNING: runners claim exclusively
      // `WHERE status = 'READY'` (packages/runner/src/queue.ts). A run
      // resurrected to RUNNING was never picked up by any runner and —
      // because finished_at is NULL — never reaped by retention either:
      // it sat "running" on the dashboard forever.
      const result = await query<RunRow>(
        `
      WITH updated AS (
        UPDATE runs
        -- started_at is cleared too: it belongs to the PREVIOUS attempt.
        -- Leaving it made re-queued runs display a stale "started" while
        -- READY; the claim re-stamps it when a runner picks the run up.
        SET status = 'READY', started_at = NULL, finished_at = NULL,
            exit_code = NULL, status_message = NULL, modified_at = NOW()
        WHERE id = $1 AND status IN ('FAILED', 'ABORTED', 'TIMED-OUT') AND ${accessWhere}
        RETURNING *
      ),
      -- A previous attempt's token (left behind if its runner died before
      -- revoking it) must not come back to life when this attempt runs.
      revoked AS (
        DELETE FROM run_tokens WHERE run_id IN (SELECT id FROM updated)
      )
      SELECT r.*, d.item_count AS default_dataset_item_count
      FROM updated r
      LEFT JOIN datasets d ON d.id = r.default_dataset_id
    `,
        params
      );

      if (!result.rows[0]) {
        reply.status(404);
        return {
          error: { type: 'record-not-found', message: 'Run not found or not in terminal state' },
        };
      }

      // Wake the runners — same signal run creation uses (actors.ts).
      // Without it the resurrected run waits for a runner's next poll.
      try {
        await redis.publish('run:new', runId);
      } catch (err) {
        fastify.log.warn(`Failed to publish run:new for ${runId}: ${(err as Error).message}`);
      }

      return { data: formatRun(result.rows[0]) };
    }
  );

  /**
   * POST /v2/actor-runs/:runId/rerun - Rerun a terminal run as a NEW run
   * (user-scoped).
   *
   * Unlike resurrect (which re-queues the SAME row), rerun clones the
   * origin into a brand-new run: fresh id, fresh dataset/KV/queue, the
   * origin's INPUT bytes, timeout/memory, per-run webhooks, and — when
   * still alive in Redis — its envVars. The origin row is left untouched.
   *
   * Why a new id matters: webhook consumers key their processing on the
   * run id. A downstream ingestion API with a UNIQUE constraint on the
   * run id and create-only semantics consumes the id on the FAILED
   * delivery — every later delivery for that id is dropped. A
   * resurrected run therefore succeeds *silently*: its SUCCEEDED
   * webhook arrives under the consumed id and the data is never
   * ingested. A fresh id makes the rerun indistinguishable from a
   * normal run to every consumer.
   *
   * Fresh storages also mean the rerun starts clean: no partial dataset
   * from the failed attempt to append into, no stale
   * SDK_CRAWLER_STATISTICS_0 for stats ingestion to resurface, and a
   * fresh created_at so bulk reruns queue BEHIND current work instead of
   * FIFO-jumping it (resurrected rows keep their original created_at and
   * instantly trip the claim loop's starvation escalation).
   *
   * One active rerun per chain: a transaction-scoped advisory lock on the
   * chain root plus an active-run check make concurrent POSTs (double
   * click, two tabs, retried request, bulk rerun overlap) deterministic —
   * exactly one clone is created, the rest get 409 rerun-already-active.
   * The check also catches a runner auto-retry already queued for the
   * same chain, so a manual rerun can't duplicate a pending retry.
   */
  fastify.post<{ Params: { runId: string } }>(
    '/actor-runs/:runId/rerun',
    async (request, reply) => {
      const { runId } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [runId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params);

      // Same terminal-status guard set as resurrect: SUCCEEDED runs are
      // excluded on purpose — "run again after success" is a new-run
      // decision made from the actor page with editable input, not a
      // recovery action.
      const origin = await query<RunRow & { org_id?: string | null }>(
        `SELECT * FROM runs
          WHERE id = $1 AND status IN ('FAILED', 'ABORTED', 'TIMED-OUT') AND ${accessWhere}`,
        params
      );

      if (!origin.rows[0]) {
        reply.status(404);
        return {
          error: {
            type: 'record-not-found',
            message: 'Run not found or not in a rerunnable state',
          },
        };
      }
      const originRun = origin.rows[0];

      // Recover the origin's INPUT before creating anything. Retention
      // reaps unnamed storages independently of runs, so a long-dead
      // origin may have no INPUT left — rerunning with a silently-empty
      // input would "succeed" while scraping nothing. Fail loudly.
      const { getKVRecord, putKVRecord } = await import('../storage/s3.js');
      const inputRecord = originRun.default_key_value_store_id
        ? await getKVRecord(originRun.default_key_value_store_id, 'INPUT')
        : null;

      if (!inputRecord) {
        reply.status(409);
        return {
          error: {
            type: 'input-not-found',
            message:
              "The origin run's INPUT record no longer exists (storage reaped by retention); start a fresh run from the actor page instead",
          },
        };
      }

      // From here on, mirror the creation flow in actors.ts
      // POST /acts/:actorId/runs — fresh storages, INPUT, build stamp.
      const datasetId = nanoid();
      const kvStoreId = nanoid();
      const requestQueueId = nanoid();
      const newRunId = nanoid();
      const orgId = originRun.org_id ?? null;

      // origin_run_id collapses chains to the FIRST run (same convention
      // as the runner's retry path): rerun-of-a-rerun still points at the
      // original, so lineage is one hop, never a walk.
      const chainRootId = originRun.origin_run_id ?? originRun.id;

      // Single transaction for storages + run + webhook clones: the
      // runner's POLL loop claims any READY row independently of the
      // run:new notify, so a run row committed before its webhooks would
      // open a window where the rerun executes and finishes silently —
      // the exact failure mode this endpoint exists to eliminate. All-or-
      // nothing also means a mid-flight error leaves no orphaned READY
      // run or storage rows behind.
      const client = await getClient();
      try {
        await client.query('BEGIN');

        // Serialize concurrent reruns of the same chain. Transaction-
        // scoped (auto-released at COMMIT/ROLLBACK) and keyed per chain
        // via hashtextextended, so unrelated reruns never contend. See
        // the lock registry note in db/index.ts.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('rerun:' || $1, 0))`, [
          chainRootId,
        ]);

        // With the lock held, an active-clone check is race-free: a
        // concurrent rerun either committed before us (visible here) or
        // is queued behind the lock. The check covers the chain ROOT
        // itself (id = $1), not just clones — a resurrected root is
        // active without any origin_run_id pointing at it, and resurrect
        // can also flip the origin non-terminal between our pre-lock
        // status read and here. ABORTING counts as active — matches the
        // actor-delete route's definition — so rerunning right after an
        // abort waits for the abort to land.
        const cloneParams: unknown[] = [chainRootId];
        const cloneAccess = buildResourceAccessWhere(request.user!.id, isAdmin, cloneParams);
        const activeClone = await client.query(
          `SELECT 1 FROM runs
            WHERE (origin_run_id = $1 OR id = $1) AND ${cloneAccess}
              AND status IN ('READY', 'RUNNING', 'ABORTING')
            LIMIT 1`,
          cloneParams
        );
        if (activeClone.rows[0]) {
          await client.query('ROLLBACK');
          reply.status(409);
          return {
            error: {
              type: 'rerun-already-active',
              message:
                'A rerun (or auto-retry) of this run is already queued or running; wait for it to finish',
            },
          };
        }

        // KEEP-IN-SYNC: storage trio + INPUT + build stamp mirror the
        // creation flow in actors.ts POST /acts/:actorId/runs.
        await client.query('INSERT INTO datasets (id, user_id, org_id) VALUES ($1, $2, $3)', [
          datasetId,
          request.user!.id,
          orgId,
        ]);
        await client.query(
          'INSERT INTO key_value_stores (id, user_id, org_id) VALUES ($1, $2, $3)',
          [kvStoreId, request.user!.id, orgId]
        );
        await client.query('INSERT INTO request_queues (id, user_id, org_id) VALUES ($1, $2, $3)', [
          requestQueueId,
          request.user!.id,
          orgId,
        ]);

        // Byte-for-byte copy — no parse/re-serialize round-trip that could
        // reorder keys or lose non-JSON content types. Sits inside the
        // transaction window on purpose: if a later insert fails, ROLLBACK
        // removes every row and the S3 object is unreachable garbage at
        // worst (its kvStoreId was never committed).
        await putKVRecord(kvStoreId, 'INPUT', inputRecord.value, inputRecord.contentType);

        // Re-resolve the actor's latest SUCCEEDED build rather than copying
        // the origin's stamp: the runner always executes the current
        // `:latest` image anyway (it never reads build_id), so copying a
        // pre-rebuild stamp would make the run row lie about what ran.
        // Same buildNumber as the builds API reports for this build.
        const buildStamp = originRun.actor_id
          ? await selectRunBuildStamp(originRun.actor_id, client)
          : null;
        const buildId = buildStamp?.build_id ?? null;
        const buildNumber = buildStamp?.build_number ?? null;

        const result = await client.query<RunRow>(
          `
          WITH inserted AS (
            INSERT INTO runs (id, actor_id, user_id, org_id, status, default_dataset_id, default_key_value_store_id, default_request_queue_id, timeout_secs, memory_mbytes, build_id, build_number, origin_run_id, priority)
            VALUES ($1, $2, $3, $4, 'READY', $5, $6, $7, $8, $9, $10, $11, $12, $13)
            RETURNING *
          )
          SELECT r.*, d.item_count AS default_dataset_item_count
          FROM inserted r
          LEFT JOIN datasets d ON d.id = r.default_dataset_id
        `,
          [
            newRunId,
            originRun.actor_id,
            request.user!.id,
            orgId,
            datasetId,
            kvStoreId,
            requestQueueId,
            originRun.timeout_secs,
            originRun.memory_mbytes,
            buildId,
            buildNumber,
            chainRootId,
            originRun.priority,
          ]
        );

        // Copy the origin's per-run webhooks onto the new id — the whole
        // point of rerun-as-new-run. The runner's webhook match filters
        // `run_id = <current run>` and never consults origin_run_id, so
        // without this copy the rerun would finish silently.
        const webhookParams: unknown[] = [runId];
        const webhookAccess = buildResourceAccessWhere(request.user!.id, isAdmin, webhookParams);
        const originWebhooks = await client.query<{
          user_id: string | null;
          org_id: string | null;
          event_types: string[];
          request_url: string;
          payload_template: string | null;
          headers: Record<string, string> | null;
          is_enabled: boolean;
          description: string | null;
        }>(
          `SELECT user_id, org_id, event_types, request_url, payload_template, headers, is_enabled, description
             FROM webhooks WHERE run_id = $1 AND ${webhookAccess}`,
          webhookParams
        );
        for (const wh of originWebhooks.rows) {
          await client.query(
            `INSERT INTO webhooks (id, user_id, org_id, event_types, request_url, payload_template, run_id, headers, is_enabled, description)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              nanoid(),
              request.user!.id,
              orgId,
              wh.event_types,
              wh.request_url,
              wh.payload_template,
              newRunId,
              wh.headers ? JSON.stringify(wh.headers) : null,
              wh.is_enabled,
              wh.description,
            ]
          );
        }

        // Carry runtime env vars over while the origin's Redis key is
        // still alive (24h TTL, set at creation). Two distinct cases:
        // key ABSENT (TTL expired) → proceed without env vars, same
        // behavior the runner has for an expired key; Redis ERROR → let
        // it throw so the outer catch rolls the clone back. We can't
        // know whether env vars existed, and a container started without
        // them (proxy credentials!) fails late instead of loud — the
        // caller can just retry the POST once Redis is back. That also
        // matches run creation, where the envVars SET is likewise
        // unguarded (actors.ts POST /acts/:actorId/runs): a Redis outage
        // fails the request rather than producing a half-provisioned run.
        // Copied BEFORE COMMIT on purpose: the runner's poll loop can
        // claim the READY row the instant it's visible. On ROLLBACK the
        // stray key is 24h unreachable garbage — same argument as the
        // S3 INPUT above.
        const envVars = await redis.get(`run:${runId}:envVars`);
        if (envVars) {
          await redis.set(`run:${newRunId}:envVars`, envVars, 'EX', 86400);
        }

        await client.query('COMMIT');

        // Wake the runners — same signal run creation uses. The webhook
        // clones are already committed, so a runner claiming instantly
        // still delivers them.
        try {
          await redis.publish('run:new', newRunId);
        } catch (err) {
          fastify.log.warn(`Failed to publish run:new for ${newRunId}: ${(err as Error).message}`);
        }

        reply.status(201);
        return { data: formatRun(result.rows[0]!) };
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback errors if transaction was already aborted or connection closed
        }
        throw err;
      } finally {
        client.release();
      }
    }
  );

  /**
   * POST /v2/actor-runs/:runId/ingest-crawler-stats
   *
   * Read SDK_CRAWLER_STATISTICS_0 from the run's default KV store and stamp
   * it onto runs.stats_json so the runs API and webhook payload's
   * resource.stats carry real numbers (requestsFinished, requestsFailed,
   * errors, crawlerRuntimeMillis, ...) instead of zero placeholders.
   *
   * Called by the runner immediately after a run reaches a terminal state.
   * Also callable ad-hoc by operators on past runs whose stats file showed
   * up after the fact (e.g. uploaded manually). No-op (200 with stats=null
   * in body) when the stats record doesn't exist — that's the normal
   * outcome for actors that crashed before crawler.run().
   */
  fastify.post<{ Params: { runId: string } }>(
    '/actor-runs/:runId/ingest-crawler-stats',
    async (request, reply) => {
      const { runId } = request.params;

      const runResult = await query<{
        id: string;
        default_key_value_store_id: string;
        user_id: string;
      }>(`SELECT id, default_key_value_store_id, user_id FROM runs WHERE id = $1`, [runId]);
      if (!runResult.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Run not found' } };
      }

      const { getKVRecord } = await import('../storage/s3.js');
      const record = await getKVRecord(
        runResult.rows[0].default_key_value_store_id,
        'SDK_CRAWLER_STATISTICS_0'
      );

      if (!record) {
        // Normal for runs that crashed before the crawler ran. Don't 404 —
        // the caller (runner) doesn't need to distinguish "no stats" from
        // "run missing"; both are quiet outcomes.
        return { data: { stats: null, message: 'No SDK_CRAWLER_STATISTICS_0 in KV store' } };
      }

      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(record.value.toString('utf8')) as Record<string, unknown>;
      } catch (err) {
        reply.status(422);
        return {
          error: {
            type: 'invalid-stats',
            message: `Could not parse stats JSON: ${(err as Error).message}`,
          },
        };
      }

      // Normalize Crawlee's keys onto the Apify-compatible shape we already
      // expose on runs.stats_json. Extra fields are preserved verbatim under
      // `crawler` so receivers that want the full Crawlee picture have it.
      const stats = {
        inputBodyLen: typeof raw.inputBodyLen === 'number' ? raw.inputBodyLen : 0,
        restartCount: typeof raw.restartCount === 'number' ? raw.restartCount : 0,
        resurrectCount: typeof raw.resurrectCount === 'number' ? raw.resurrectCount : 0,
        runTimeSecs:
          typeof raw.crawlerRuntimeMillis === 'number'
            ? Math.round(raw.crawlerRuntimeMillis / 1000)
            : 0,
        computeUnits: 0,
        // Crawlee-specific extension — receivers branching on these get richer info.
        requestsFinished: typeof raw.requestsFinished === 'number' ? raw.requestsFinished : 0,
        requestsFailed: typeof raw.requestsFailed === 'number' ? raw.requestsFailed : 0,
        requestsTotal: typeof raw.requestsTotal === 'number' ? raw.requestsTotal : 0,
        requestsRetries: typeof raw.requestsRetries === 'number' ? raw.requestsRetries : 0,
        crawlerRuntimeMillis:
          typeof raw.crawlerRuntimeMillis === 'number' ? raw.crawlerRuntimeMillis : 0,
        crawlerStartedAt: typeof raw.crawlerStartedAt === 'string' ? raw.crawlerStartedAt : null,
        crawlerFinishedAt: typeof raw.crawlerFinishedAt === 'string' ? raw.crawlerFinishedAt : null,
      };

      await query('UPDATE runs SET stats_json = $1, modified_at = NOW() WHERE id = $2', [
        stats,
        runId,
      ]);

      return { data: { stats } };
    }
  );

  /**
   * GET /v2/actor-runs/:runId/dataset/items - Get run's dataset items
   * (Convenience endpoint — same query semantics as
   * GET /v2/datasets/:datasetId/items via the shared sendDatasetItems)
   */
  fastify.get<{
    Params: { runId: string };
    Querystring: DatasetItemsQuery;
  }>('/actor-runs/:runId/dataset/items', async (request, reply) => {
    const { runId } = request.params;

    const isAdmin = request.user?.role === 'admin';
    const params: unknown[] = [runId];
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 'r');

    const run = await query<RunRow>(
      `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND ${accessWhere}`,
      params
    );

    if (!run.rows[0] || !run.rows[0].default_dataset_id) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Run or dataset not found' } };
    }

    // item_count from the LEFT JOIN is the authoritative total — without
    // it listDatasetItems under-counts the last batch (wrong
    // X-Apify-Pagination-Total, empty pages past the last batch's start).
    return sendDatasetItems(
      reply,
      { id: run.rows[0].default_dataset_id, itemCount: run.rows[0].default_dataset_item_count },
      request.query
    );
  });

  /**
   * GET /v2/actor-runs/:runId/key-value-store/records/:key - Get run's KV record
   * (Convenience endpoint)
   */
  fastify.get<{ Params: { runId: string; key: string } }>(
    '/actor-runs/:runId/key-value-store/records/:key',
    async (request, reply) => {
      const { runId, key } = request.params;
      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [runId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 'r');

      const run = await query<RunRow>(
        `${RUN_SELECT_WITH_DATASET_COUNT} WHERE r.id = $1 AND ${accessWhere}`,
        params
      );

      if (!run.rows[0] || !run.rows[0].default_key_value_store_id) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Run or KV store not found' } };
      }

      const { getKVRecord } = await import('../storage/s3.js');
      const record = await getKVRecord(run.rows[0].default_key_value_store_id, key);

      if (!record) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Record not found' } };
      }

      reply.header('content-type', record.contentType);
      return reply.send(record.value);
    }
  );
};

/**
 * Shared WHERE/ORDER/COUNT builder behind GET /v2/actor-runs and
 * GET /v2/acts/:actorId/runs, so both list endpoints filter, paginate and
 * order identically. Scoped to `ws` (workspace/org) when provided, otherwise `userId`.
 */
function buildRunsOrderBy(sortBy: RunSortBy, desc: boolean): string {
  const dir = desc ? 'DESC' : 'ASC';
  switch (sortBy) {
    case 'createdAt':
      return `r.created_at ${dir}, r.id ${dir}`;
    case 'startedAt':
      return `COALESCE(r.started_at, r.created_at) ${dir}, r.created_at ${dir}, r.id ${dir}`;
    case 'id':
      return `r.id ${dir}`;
    case 'actor':
      return `LOWER(COALESCE(NULLIF(a.title, ''), a.name, r.actor_id)) ${dir} NULLS LAST, r.created_at DESC, r.id DESC`;
    case 'status':
      return `r.status ${dir}, r.created_at DESC, r.id DESC`;
    case 'duration':
      return `CASE WHEN r.started_at IS NULL THEN NULL WHEN r.finished_at IS NOT NULL THEN GREATEST(0, EXTRACT(EPOCH FROM (r.finished_at - r.started_at))) WHEN r.status = 'RUNNING' THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - r.started_at))) ELSE NULL END ${dir} NULLS LAST, r.created_at DESC, r.id DESC`;
    case 'ram':
      return `r.peak_memory_mb ${dir} NULLS LAST, r.memory_mbytes ${dir} NULLS LAST, r.created_at DESC, r.id DESC`;
    case 'bandwidth':
      return `CASE WHEN r.network_rx_bytes IS NULL AND r.network_tx_bytes IS NULL THEN NULL ELSE COALESCE(r.network_rx_bytes, 0) + COALESCE(r.network_tx_bytes, 0) END ${dir} NULLS LAST, r.created_at DESC, r.id DESC`;
    case 'items':
      return `d.item_count ${dir} NULLS LAST, r.created_at DESC, r.id DESC`;
  }
}

export async function listRuns(userId: string, q: ListRunsQuery, ws?: WorkspaceScope) {
  const limit = q.limit ?? 50;
  const offset = q.offset ?? 0;
  const desc = q.desc;

  const params: unknown[] = [];
  const where: string[] = [];
  if (ws) {
    where.push(buildWorkspaceWhere(ws, userId, params, 'r'));
  } else {
    params.push(userId);
    where.push(`r.user_id = $${params.length}`);
  }
  let p = params.length + 1;
  if (q.status !== undefined) {
    where.push(`r.status = ANY($${p++})`);
    params.push(q.status);
  }
  if (q.actorId !== undefined) {
    where.push(`r.actor_id = $${p++}`);
    params.push(q.actorId);
  }
  if (q.since !== undefined) {
    where.push(`r.created_at >= $${p++}`);
    params.push(q.since);
  }
  if (q.until !== undefined) {
    where.push(`r.created_at < $${p++}`);
    params.push(q.until);
  }
  if (q.startedAfter !== undefined) {
    where.push(`COALESCE(r.started_at, r.created_at) >= $${p++}`);
    params.push(q.startedAfter);
  }
  if (q.startedBefore !== undefined) {
    where.push(`COALESCE(r.started_at, r.created_at) <= $${p++}`);
    params.push(q.startedBefore);
  }
  const sortBy: RunSortBy = q.sortBy ?? 'createdAt';
  const hasSearch = Boolean(q.q && q.q.trim());
  const countActorJoin = hasSearch ? ' LEFT JOIN actors a ON a.id = r.actor_id' : '';
  const pageActorJoin =
    hasSearch || sortBy === 'actor' ? ' LEFT JOIN actors a ON a.id = r.actor_id' : '';
  let whereSql = where.join(' AND ');
  if (hasSearch) {
    whereSql = appendSearchCondition(whereSql, params, q.q!, [
      'r.id',
      'r.actor_id',
      'a.name',
      'a.title',
    ]);
    p = params.length + 1;
  }

  const orderBySql = buildRunsOrderBy(sortBy, desc);

  const [countResult, pageResult] = await Promise.all([
    query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM runs r${countActorJoin} WHERE ${whereSql}`,
      params
    ),
    query<RunRow>(
      `${RUN_SELECT_WITH_DATASET_COUNT}${pageActorJoin ? `\n      ${pageActorJoin.trim()}` : ''}
       WHERE ${whereSql}
       ORDER BY ${orderBySql}
       LIMIT $${p++} OFFSET $${p++}`,
      [...params, limit, offset]
    ),
  ]);

  const total = parseInt(countResult.rows[0]?.total ?? '0', 10);

  return {
    total,
    count: pageResult.rows.length,
    offset,
    limit,
    desc,
    items: pageResult.rows.map(formatRun),
  };
}

async function queueAbortedWebhooks(client: pg.PoolClient, run: RunRow): Promise<void> {
  const eventType = 'ACTOR.RUN.ABORTED';
  const webhooks = await client.query<{ id: string }>(
    `SELECT id FROM webhooks
     WHERE is_enabled = true AND $1 = ANY(event_types)
       AND (actor_id IS NULL OR actor_id = $2)
       AND (run_id IS NULL OR run_id = $3)
       AND user_id = $4`,
    [eventType, run.actor_id, run.id, run.user_id]
  );
  for (const webhook of webhooks.rows) {
    await client.query(
      `INSERT INTO webhook_deliveries (id, webhook_id, run_id, event_type, status, attempt_count, max_attempts, next_retry_at)
       VALUES ($1, $2, $3, $4, 'PENDING', 0, 5, NOW())`,
      [nanoid(), webhook.id, run.id, eventType]
    );
  }
}

function parseOptionalBytes(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.trunc(parsed);
}

export function formatRun(row: RunRow) {
  const networkRxBytes = parseOptionalBytes(row.network_rx_bytes);
  const networkTxBytes = parseOptionalBytes(row.network_tx_bytes);
  const networkTotalBytes =
    networkRxBytes !== null || networkTxBytes !== null
      ? (networkRxBytes ?? 0) + (networkTxBytes ?? 0)
      : null;

  return {
    id: row.id,
    actId: row.actor_id,
    userId: row.user_id,
    status: row.status,
    statusMessage: row.status_message,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    defaultDatasetId: row.default_dataset_id,
    /**
     * Live item count from the joined `datasets` row. Two normal cases:
     *   - `default_dataset_id` is NULL (no dataset, e.g. run failed
     *     before SDK init) → this field is also null, dashboard renders "—".
     *   - dataset exists → this field is the live count (0 for empty,
     *     positive for populated). Apify clients should read
     *     `stats.datasetItemCount` below for compat with their schema.
     *
     * A third, defensive case exists: `defaultDatasetId` is set but
     * `defaultDatasetItemCount` is null. The schema has
     * `ON DELETE SET NULL` on the FK (see migrate.ts), so a deleted
     * dataset nulls out the FK column too — this case shouldn't be
     * reachable in practice. The dashboard renders "?" if it ever does,
     * which is a defensive sentinel rather than a routine state.
     */
    defaultDatasetItemCount: row.default_dataset_item_count,
    defaultKeyValueStoreId: row.default_key_value_store_id,
    defaultRequestQueueId: row.default_request_queue_id,
    options: {
      timeoutSecs: row.timeout_secs,
      memoryMbytes: row.memory_mbytes,
    },
    containerUrl: row.container_url,
    buildId: row.build_id,
    buildNumber: row.build_number,
    exitCode: row.exit_code,
    // Apify v2 compat: `stats` carries `datasetItemCount` as a nested
    // field; the top-level `defaultDatasetItemCount` above is convenient
    // for our dashboard but not what apify-client reads. We spread the
    // ingested Crawlee stats first, then overlay the live joined count
    // so the value is always the authoritative `datasets.item_count` —
    // never the potentially-stale `SDK_CRAWLER_STATISTICS_0.requestsFinished`
    // count from the runner-ingested blob.
    stats: {
      ...(row.stats_json ?? {
        inputBodyLen: 0,
        restartCount: 0,
        resurrectCount: 0,
        runTimeSecs:
          row.finished_at && row.started_at
            ? Math.round(
                (new Date(row.finished_at).getTime() - new Date(row.started_at).getTime()) / 1000
              )
            : 0,
        computeUnits: 0,
      }),
      datasetItemCount: row.default_dataset_item_count ?? 0,
      peakMemoryMb: row.peak_memory_mb ?? null,
      networkRxBytes,
      networkTxBytes,
      networkTotalBytes,
    },
    peakMemoryMb: row.peak_memory_mb ?? null,
    networkRxBytes,
    networkTxBytes,
    networkTotalBytes,
    retryCount: row.retry_count,
    originRunId: row.origin_run_id,
    priority: row.priority,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
  };
}
