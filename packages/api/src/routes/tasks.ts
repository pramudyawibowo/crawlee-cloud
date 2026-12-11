/**
 * Actor Task routes - Apify-compatible saved input & config presets (/v2/actor-tasks).
 *
 * A Task binds a target Actor to a saved JSON input + default run options
 * (memory, timeout, build tag) so operators and schedules can re-run common
 * configurations with a single click or API call.
 */

import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import { query } from '../db/index.js';
import { redis } from '../storage/redis.js';
import { getCachedExecutionConfig } from '../storage/settings.js';
import { authenticate } from '../auth/middleware.js';
import { appendSearchCondition } from '../db/search.js';
import { CreateTaskSchema, UpdateTaskSchema, RunTaskSchema } from '../schemas/tasks.js';
import {
  getRequestWorkspace,
  requireWorkspaceRole,
  buildWorkspaceWhere,
  buildResourceAccessWhere,
} from '../auth/workspace.js';
import { recordAuditLog } from '../lib/audit.js';

interface TaskRow {
  id: string;
  user_id: string | null;
  org_id: string | null;
  actor_id: string;
  name: string;
  title: string | null;
  description: string | null;
  input: unknown;
  options: {
    build?: string;
    timeoutSecs?: number;
    memoryMbytes?: number;
  } | null;
  created_at: Date;
  modified_at: Date;
  actor_name?: string | null;
  actor_title?: string | null;
}

interface ActorRow {
  id: string;
  name: string;
  title: string | null;
  org_id: string | null;
  priority: boolean;
  default_run_options: {
    timeoutSecs?: number;
    memoryMbytes?: number;
    build?: string;
  } | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Merge task saved input with optional per-run input override.
 * Plain objects shallow-merge (override wins per key); otherwise override replaces.
 */
export function mergeTaskInput(savedInput: unknown, overrideInput: unknown): unknown {
  if (overrideInput === undefined) return savedInput ?? {};
  if (isPlainObject(savedInput) && isPlainObject(overrideInput)) {
    return { ...savedInput, ...overrideInput };
  }
  return overrideInput;
}

export const tasksRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);

  /**
   * GET /v2/actor-tasks - List saved actor tasks (workspace-scoped, searchable, filterable by actorId)
   */
  fastify.get<{
    Querystring: { offset?: string; limit?: string; q?: string; actorId?: string };
  }>('/actor-tasks', async (request) => {
    const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    const ws = await getRequestWorkspace(request);
    const params: unknown[] = [];
    const wsWhere = buildWorkspaceWhere(ws, request.user!.id, params, 't');
    const where: string[] = [wsWhere];

    if (request.query.actorId) {
      params.push(request.query.actorId);
      where.push(`t.actor_id = $${params.length}`);
    }

    let whereSql = where.join(' AND ');
    if (request.query.q) {
      whereSql = appendSearchCondition(whereSql, params, request.query.q, [
        't.id',
        't.name',
        't.title',
      ]);
    }

    const [countResult, pageResult] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM actor_tasks t WHERE ${whereSql}`,
        params
      ),
      query<TaskRow>(
        `SELECT t.*, a.name AS actor_name, a.title AS actor_title
         FROM actor_tasks t
         LEFT JOIN actors a ON a.id = t.actor_id
         WHERE ${whereSql}
         ORDER BY t.modified_at DESC, t.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
    ]);

    const total = parseInt(countResult.rows[0]?.total ?? '0', 10);

    return {
      data: {
        total,
        count: pageResult.rows.length,
        offset,
        limit,
        items: pageResult.rows.map(formatTask),
      },
    };
  });

  /**
   * POST /v2/actor-tasks - Create a new saved actor task
   */
  fastify.post('/actor-tasks', async (request, reply) => {
    const data = CreateTaskSchema.parse(request.body || {});
    const ws = await getRequestWorkspace(request);
    await requireWorkspaceRole(request, ws.orgId, 'member');

    const isAdmin = request.user?.role === 'admin';
    const checkParams: unknown[] = [data.actId];
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, checkParams);

    const actor = await query<ActorRow>(
      `SELECT id, name, title, org_id, priority, default_run_options
       FROM actors
       WHERE (id = $1 OR name = $1) AND ${accessWhere}`,
      checkParams
    );

    if (!actor.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Actor not found' } };
    }

    const targetActor = actor.rows[0];
    const targetOrgId = ws.orgId ?? targetActor.org_id ?? null;
    const id = nanoid();

    try {
      const result = await query<TaskRow>(
        `INSERT INTO actor_tasks (id, user_id, org_id, actor_id, name, title, description, input, options)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          id,
          request.user!.id,
          targetOrgId,
          targetActor.id,
          data.name,
          data.title ?? null,
          data.description ?? null,
          data.input !== undefined ? JSON.stringify(data.input) : JSON.stringify({}),
          data.options ? JSON.stringify(data.options) : null,
        ]
      );

      const created = {
        ...result.rows[0]!,
        actor_name: targetActor.name,
        actor_title: targetActor.title,
      };

      void recordAuditLog(request, {
        action: 'task.create',
        resourceType: 'task',
        resourceId: created.id,
        orgId: targetOrgId,
        metadata: { name: created.name, actorId: targetActor.id },
      });

      reply.status(201);
      return { data: formatTask(created) };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        reply.status(409);
        return {
          error: {
            type: 'record-already-exists',
            message: `Task with name "${data.name}" already exists in this workspace`,
          },
        };
      }
      throw err;
    }
  });

  /**
   * GET /v2/actor-tasks/:taskId - Get a single task by ID or name
   */
  fastify.get<{ Params: { taskId: string } }>('/actor-tasks/:taskId', async (request, reply) => {
    const { taskId } = request.params;
    const isAdmin = request.user?.role === 'admin';
    const params: unknown[] = [taskId];
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 't');

    const result = await query<TaskRow>(
      `SELECT t.*, a.name AS actor_name, a.title AS actor_title
       FROM actor_tasks t
       LEFT JOIN actors a ON a.id = t.actor_id
       WHERE (t.id = $1 OR t.name = $1) AND ${accessWhere}
       LIMIT 1`,
      params
    );

    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Task not found' } };
    }

    return { data: formatTask(result.rows[0]) };
  });

  /**
   * PUT /v2/actor-tasks/:taskId - Update task metadata, saved input, or options
   */
  fastify.put<{ Params: { taskId: string } }>('/actor-tasks/:taskId', async (request, reply) => {
    const { taskId } = request.params;
    const data = UpdateTaskSchema.parse(request.body || {});
    const ws = await getRequestWorkspace(request);
    await requireWorkspaceRole(request, ws.orgId, 'member');

    const setClauses: string[] = ['modified_at = NOW()'];
    const values: unknown[] = [];

    if (data.name !== undefined) {
      values.push(data.name);
      setClauses.push(`name = $${values.length}`);
    }
    if (data.title !== undefined) {
      values.push(data.title);
      setClauses.push(`title = $${values.length}`);
    }
    if (data.description !== undefined) {
      values.push(data.description);
      setClauses.push(`description = $${values.length}`);
    }
    if (data.input !== undefined) {
      values.push(JSON.stringify(data.input));
      setClauses.push(`input = $${values.length}`);
    }
    if (data.options !== undefined) {
      values.push(JSON.stringify(data.options));
      setClauses.push(`options = $${values.length}`);
    }

    values.push(taskId);
    const idParam = `$${values.length}`;
    const isAdmin = request.user?.role === 'admin';
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, values);

    try {
      const result = await query<TaskRow>(
        `WITH updated AS (
           UPDATE actor_tasks
           SET ${setClauses.join(', ')}
           WHERE (id = ${idParam} OR name = ${idParam}) AND ${accessWhere}
           RETURNING *
         )
         SELECT t.*, a.name AS actor_name, a.title AS actor_title
         FROM updated t
         LEFT JOIN actors a ON a.id = t.actor_id`,
        values
      );

      if (!result.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Task not found' } };
      }

      void recordAuditLog(request, {
        action: 'task.update',
        resourceType: 'task',
        resourceId: result.rows[0].id,
        orgId: result.rows[0].org_id,
        metadata: { name: result.rows[0].name },
      });

      return { data: formatTask(result.rows[0]) };
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        reply.status(409);
        return {
          error: {
            type: 'record-already-exists',
            message: `Task with name "${data.name ?? ''}" already exists in this workspace`,
          },
        };
      }
      throw err;
    }
  });

  /**
   * DELETE /v2/actor-tasks/:taskId - Delete a saved actor task
   */
  fastify.delete<{ Params: { taskId: string } }>('/actor-tasks/:taskId', async (request, reply) => {
    const { taskId } = request.params;
    const ws = await getRequestWorkspace(request);
    await requireWorkspaceRole(request, ws.orgId, 'member');

    const isAdmin = request.user?.role === 'admin';
    const params: unknown[] = [taskId];
    const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params);

    const result = await query<{ id: string; name: string; org_id: string | null }>(
      `DELETE FROM actor_tasks WHERE (id = $1 OR name = $1) AND ${accessWhere} RETURNING id, name, org_id`,
      params
    );

    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Task not found' } };
    }

    void recordAuditLog(request, {
      action: 'task.delete',
      resourceType: 'task',
      resourceId: result.rows[0].id,
      orgId: result.rows[0].org_id,
      metadata: { name: result.rows[0].name },
    });

    reply.status(204);
  });

  /**
   * POST /v2/actor-tasks/:taskId/runs - Execute a saved task (merges saved input/options with runtime overrides)
   */
  fastify.post<{ Params: { taskId: string } }>(
    '/actor-tasks/:taskId/runs',
    async (request, reply) => {
      const { taskId } = request.params;
      const body = RunTaskSchema.parse(request.body || {});
      const ws = await getRequestWorkspace(request);
      await requireWorkspaceRole(request, ws.orgId, 'member');

      const isAdmin = request.user?.role === 'admin';
      const params: unknown[] = [taskId];
      const accessWhere = buildResourceAccessWhere(request.user!.id, isAdmin, params, 't');

      const taskResult = await query<TaskRow>(
        `SELECT t.*, a.name AS actor_name, a.title AS actor_title
         FROM actor_tasks t
         LEFT JOIN actors a ON a.id = t.actor_id
         WHERE (t.id = $1 OR t.name = $1) AND ${accessWhere}
         LIMIT 1`,
        params
      );

      const task = taskResult.rows[0];
      if (!task) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Task not found' } };
      }

      const actorRes = await query<ActorRow>(
        `SELECT id, name, title, org_id, priority, default_run_options FROM actors WHERE id = $1`,
        [task.actor_id]
      );
      const actor = actorRes.rows[0];
      if (!actor) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Target actor not found' } };
      }

      const effectiveOrgId = task.org_id ?? actor.org_id ?? null;
      const effectiveInput = mergeTaskInput(task.input, body.input);
      const execDefaults = await getCachedExecutionConfig();
      const timeout =
        body.timeout ??
        task.options?.timeoutSecs ??
        actor.default_run_options?.timeoutSecs ??
        execDefaults.defaultTimeoutSecs;
      const memory =
        body.memory ??
        task.options?.memoryMbytes ??
        actor.default_run_options?.memoryMbytes ??
        execDefaults.defaultMemoryMb;
      const priority = actor.priority || Boolean(body.priority);

      const datasetId = nanoid();
      const kvStoreId = nanoid();
      const requestQueueId = nanoid();
      const runId = nanoid();

      await query('INSERT INTO datasets (id, user_id, org_id) VALUES ($1, $2, $3)', [
        datasetId,
        request.user!.id,
        effectiveOrgId,
      ]);
      await query('INSERT INTO key_value_stores (id, user_id, org_id) VALUES ($1, $2, $3)', [
        kvStoreId,
        request.user!.id,
        effectiveOrgId,
      ]);
      await query('INSERT INTO request_queues (id, user_id, org_id) VALUES ($1, $2, $3)', [
        requestQueueId,
        request.user!.id,
        effectiveOrgId,
      ]);

      const { putKVRecord } = await import('../storage/s3.js');
      await putKVRecord(kvStoreId, 'INPUT', JSON.stringify(effectiveInput), 'application/json');

      const buildLookup = await query<{ build_id: string; version_number: string | null }>(
        `SELECT b.id AS build_id, v.version_number
         FROM actor_builds b
         LEFT JOIN actor_versions v ON v.id = b.version_id
         WHERE b.actor_id = $1 AND b.status = 'SUCCEEDED'
         ORDER BY b.created_at DESC
         LIMIT 1`,
        [actor.id]
      );
      const buildId = buildLookup.rows[0]?.build_id ?? null;
      const buildNumber = buildLookup.rows[0]?.version_number ?? null;

      const runResult = await query<{
        id: string;
        actor_id: string;
        status: string;
        started_at: Date | null;
        default_dataset_id: string;
        default_key_value_store_id: string;
        default_request_queue_id: string;
        timeout_secs: number;
        memory_mbytes: number;
        created_at: Date;
      }>(
        `INSERT INTO runs (id, actor_id, user_id, org_id, status, default_dataset_id, default_key_value_store_id, default_request_queue_id, timeout_secs, memory_mbytes, build_id, build_number, priority)
         VALUES ($1, $2, $3, $4, 'READY', $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          runId,
          actor.id,
          request.user!.id,
          effectiveOrgId,
          datasetId,
          kvStoreId,
          requestQueueId,
          timeout,
          memory,
          buildId,
          buildNumber,
          priority,
        ]
      );

      if (body.envVars && Object.keys(body.envVars).length > 0) {
        await redis.set(`run:${runId}:envVars`, JSON.stringify(body.envVars), 'EX', 86400);
      }

      try {
        await redis.publish('run:new', runId);
      } catch (err) {
        fastify.log.warn(`Failed to publish run:new for ${runId}: ${(err as Error).message}`);
      }

      void recordAuditLog(request, {
        action: 'task.run',
        resourceType: 'task',
        resourceId: task.id,
        orgId: effectiveOrgId,
        metadata: { taskName: task.name, actorId: actor.id, runId },
      });

      const run = runResult.rows[0]!;
      reply.status(201);
      return {
        data: {
          id: run.id,
          actId: run.actor_id,
          actorTaskId: task.id,
          status: run.status,
          startedAt: run.started_at,
          defaultDatasetId: run.default_dataset_id,
          defaultDatasetItemCount: 0,
          defaultKeyValueStoreId: run.default_key_value_store_id,
          defaultRequestQueueId: run.default_request_queue_id,
          options: {
            timeoutSecs: run.timeout_secs,
            memoryMbytes: run.memory_mbytes,
          },
          stats: {
            datasetItemCount: 0,
          },
          createdAt: run.created_at,
        },
      };
    }
  );
};

function formatTask(row: TaskRow) {
  return {
    id: row.id,
    userId: row.user_id,
    orgId: row.org_id,
    actId: row.actor_id,
    actorName: row.actor_name ?? null,
    actorTitle: row.actor_title ?? null,
    name: row.name,
    title: row.title ?? null,
    description: row.description ?? null,
    input: row.input ?? {},
    options: row.options ?? {},
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
  };
}
