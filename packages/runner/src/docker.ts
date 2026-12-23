/**
 * Docker container executor.
 *
 * This module handles:
 * - Pulling Actor images (with singleflight dedup, TTL freshness cache & digest skip)
 * - Creating containers with proper environment variables
 * - Starting and monitoring containers
 * - Collecting logs and exit codes
 */

import os from 'node:os';
import Docker from 'dockerode';
import { Redis } from 'ioredis';
import { config, type ImagePullPolicy } from './config.js';
import { getDiskUsageRatio } from './heartbeat.js';
import { waitWithTimeout } from './wait.js';
import { logClientErrors } from './client-errors.js';
import { resolveRegistryAuth, isUnderPrefix } from './registry-auth.js';
import { ensureImage, planImageFetch, ImageMismatchError } from './image-guard.js';
import { parseImageRef, parseImagePrefixList, isPublicImage } from './image-policy.js';

let warnedAboutDarwinTranslate = false;

/**
 * Rewrite `localhost` / `127.0.0.1` hosts to `host.docker.internal` when the
 * runner is on macOS. Reason: when the runner runs on the host (typical local
 * dev) and spawns an actor container, `localhost` inside the actor resolves
 * to the actor container itself, not the API on the host. Docker Desktop on
 * macOS provides `host.docker.internal` for this exact case.
 *
 * Linux runners are *not* translated — `host.docker.internal` doesn't resolve
 * by default there, and production Linux deploys typically use a reachable
 * service hostname (compose service name, k8s service, etc.) rather than
 * localhost. Touching the URL on Linux would break those setups.
 *
 * Exported for unit testing — `platform` is parameterised so tests don't have
 * to monkey-patch `os.platform()`.
 */
export function translateLocalhostForContainer(
  url: string,
  platform: string = os.platform()
): string {
  if (platform !== 'darwin') return url;
  try {
    const u = new URL(url);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      u.hostname = 'host.docker.internal';
      if (!warnedAboutDarwinTranslate) {
        // process.stderr.write flushes synchronously when stderr is a file
        // (the long-running runner case under `npm run start > log 2>&1`),
        // unlike console.warn which line-buffers and only drains at exit.
        // Operators triaging a stuck dev setup need to see this warning live.
        process.stderr.write(
          `[Runner] Rewriting actor APIFY_API_BASE_URL host -> host.docker.internal ` +
            `(macOS dev convenience). Set API_BASE_URL explicitly to silence this.\n`
        );
        warnedAboutDarwinTranslate = true;
      }
      return u.toString().replace(/\/$/, '');
    }
  } catch {
    // If apiBaseUrl isn't a valid URL, leave it alone — caller will error.
  }
  return url;
}

export interface RunOptions {
  runId: string;
  actorId: string;
  /** Image reference, already ownership-checked for the run owner. */
  image: string;
  /** Registry digest recorded by `crc push`: run `repository@imageDigest`. */
  imageDigest?: string;
  /** Local image ID recorded by `crc push` (unpushed builds). */
  imageId?: string;

  // Environment variables to inject (Apify-compatible)
  env: Record<string, string>;

  // Resource limits
  memoryMb?: number;
  timeoutSecs?: number;

  /**
   * Polled after the image pull, before the container is created. Covers
   * the abort-during-pull window: run:abort → stopRun finds no container
   * (it doesn't exist yet) → without this check the container would start
   * anyway and run to natural exit or timeout, pinning the runner busy.
   */
  isAborted?: () => boolean;
}

export interface RunResult {
  exitCode: number;
  startedAt: Date;
  finishedAt: Date;
  /**
   * True when Docker reports `State.OOMKilled` for the finished container.
   * The exit code alone can't distinguish OOM: the kernel's OOM killer
   * produces 137, but so does `docker stop`; and when it SIGKILLs a child
   * process instead of PID 1, the container exits 1 like any crash.
   */
  oomKilled: boolean;
  /**
   * Peak observed working-set memory in MB, sampled from the Docker stats
   * API while the container ran. Null = unmeasured (run shorter than one
   * tick, aborted before start, or stats failures).
   * Persisted to runs.peak_memory_mb — the basis for per-actor memory
   * right-sizing.
   */
  peakMemoryMb: number | null;
  /**
   * Total bytes received (downloaded) by the container across non-loopback
   * interfaces, sampled from the Docker stats API. Null when unmeasured.
   */
  networkRxBytes: number | null;
  /**
   * Total bytes transmitted (uploaded) by the container across non-loopback
   * interfaces, sampled from the Docker stats API. Null when unmeasured.
   */
  networkTxBytes: number | null;
}

const docker = new Docker({
  socketPath: config.dockerSocketPath,
});

// Redis for log streaming
const redis = logClientErrors(new Redis(config.redisUrl), 'redis-logs');

// ---- Image pull coordination & LRU tracking ----

/** Active pull promises keyed by image ref (singleflight deduplication). */
const inFlightPulls = new Map<string, Promise<void>>();
/** Abort predicates of all callers currently awaiting each in-flight pull. */
const inFlightWaiters = new Map<string, Set<() => boolean>>();
/** Epoch ms when an image ref was last verified/pulled from a remote registry. */
const imageLastPulledAt = new Map<string, number>();
/** Epoch ms when an image ref was last used by a run (feeds LRU disk eviction). */
const imageLastUsedAt = new Map<string, number>();

/**
 * Invalidate cached pull freshness for a specific image (or all images when
 * omitted). Called when the API notifies runners via Redis `actor:image-updated`
 * after an actor push/update, or when cleanup evicts an image tag.
 */
export function invalidateImagePullCache(image?: string): void {
  if (image) {
    imageLastPulledAt.delete(image);
  } else {
    imageLastPulledAt.clear();
  }
}

/** Reset in-memory pull/LRU maps (unit test helper). */
export function resetImagePullState(): void {
  inFlightPulls.clear();
  inFlightWaiters.clear();
  imageLastPulledAt.clear();
  imageLastUsedAt.clear();
}

/**
 * True when an image ref is pinned to an immutable content digest
 * (e.g. `ghcr.io/org/actor:latest@sha256:...` or `ghcr.io/org/actor@sha256:...`).
 * Content-addressed refs cannot change upstream — once present locally,
 * re-pulling is always redundant.
 */
export function isImmutableImageRef(image: string): boolean {
  return /@sha(?:256|512):[0-9a-fA-F]{64,128}$/.test(image);
}

/**
 * True when `image` lives under the configured `IMAGE_REGISTRY` prefix.
 * Uses boundary-aware prefix matching rather than loose `.includes()`.
 */
export function isConfiguredRegistryImage(image: string, registry: string): boolean {
  return isUnderPrefix(image, registry.trim());
}

/**
 * Classify whether a docker pull error is transient and worth retrying.
 * Permanent errors (404/manifest unknown, auth failure, invalid ref, full disk)
 * will never succeed 5s later — failing fast avoids wasting 20s and holding
 * a concurrency slot.
 */
export function isRetryablePullError(err: Error): boolean {
  const msg = err.message.toLowerCase();
  const permanentPatterns = [
    'manifest unknown',
    'not found',
    'http code 404',
    'http code 401',
    'http code 403',
    'http code 400',
    'unauthorized',
    'authentication required',
    'denied',
    'pull access denied',
    'repository does not exist',
    'invalid reference format',
    'no space left on device',
  ];
  return !permanentPatterns.some((p) => msg.includes(p));
}

/**
 * Minimal Redis surface the log writer needs — lets tests inject a mock
 * without a live server. Pipeline-shaped (PR #57 review): the writer
 * issues one round-trip per BATCH instead of four per line, which is
 * what caps flush throughput (and thus the boundedFlush backlog) under
 * chatty actors. Matches ioredis' ChainableCommander structurally.
 */
export interface LogRedisPipeline {
  rpush(key: string, value: string): unknown;
  ltrim(key: string, start: number, stop: number): unknown;
  expire(key: string, seconds: number): unknown;
  publish(channel: string, message: string): unknown;
  set(key: string, value: string): unknown;
  exec(): Promise<Array<[error: Error | null, result: unknown]> | null>;
}
export interface LogRedis {
  pipeline(): LogRedisPipeline;
}

export interface RunMetricSnapshot {
  runId: string;
  timestamp: string;
  usedMb: number;
  limitMb: number;
  percent: number;
  peakMemoryMb: number;
  networkRxBytes?: number;
  networkTxBytes?: number;
  networkTotalBytes?: number;
}

/**
 * Best-effort pipelined writer for realtime run metrics (RAM usage, peak).
 * Stores latest snapshot in metrics:<runId>, pushes to metrics:history:<runId> (capped at 120 points),
 * and publishes to metrics:<runId> for live subscribers.
 * Exported for unit tests.
 */
export async function writeRunMetrics(
  client: LogRedis,
  runId: string,
  metric: RunMetricSnapshot
): Promise<void> {
  const metricJson = JSON.stringify(metric);
  const key = `metrics:${runId}`;
  const historyKey = `metrics:history:${runId}`;
  try {
    const pipe = client.pipeline();
    pipe.set(key, metricJson);
    pipe.expire(key, 86400);
    pipe.rpush(historyKey, metricJson);
    pipe.ltrim(historyKey, -120, -1);
    pipe.expire(historyKey, 86400);
    pipe.publish(key, metricJson);
    const results = await pipe.exec();
    if (results === null) return;
    const firstErr = results.find(([err]) => err !== null)?.[0];
    if (firstErr) throw firstErr;
  } catch (err) {
    console.warn(`[${runId}] Failed to record run metrics: ${(err as Error).message}`);
  }
}

/**
 * Serialized, error-tolerant writer for a run's streamed log lines.
 *
 * Replaces the previous fire-and-forget async closures (one per Docker
 * 'data' event), which had two prod-observed failure modes: overlapping
 * closures interleaved their rpushes so lines landed out of order, and a
 * rejected Redis command (ioredis flushes pending commands with
 * MaxRetriesPerRequestError after 20 reconnect attempts) became an
 * unhandled rejection — fatal on Node 20 — killing the runner and
 * orphaning every container it supervised. Dropping the batch with a
 * warning is the correct degraded mode: a log line is never worth the
 * process.
 *
 * Exported for unit tests.
 */
export function createLogLineWriter(
  client: LogRedis,
  runId: string
): { enqueue: (entries: string[]) => void; drain: () => Promise<void> } {
  const key = `logs:${runId}`;
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (entries: string[]): void => {
    if (entries.length === 0) return;
    chain = chain
      .then(async () => {
        // One pipelined round-trip per batch (PR #57 review) instead of
        // four awaited commands per LINE: per-entry rpush+publish keep
        // list order and subscriber order intact, while ltrim/expire are
        // cap/TTL maintenance that only need to run once per batch (the
        // list transiently exceeds the cap by at most the batch size,
        // trimmed in the same round-trip; the first batch still sets the
        // TTL, preserving the no-immortal-key invariant).
        const pipe = client.pipeline();
        for (const entry of entries) {
          pipe.rpush(key, entry);
          pipe.publish(key, entry);
        }
        pipe.ltrim(key, -1000, -1);
        pipe.expire(key, 86400);
        const results = await pipe.exec();
        // ioredis exec() only rejects on connection-level failures;
        // per-command errors come back in the result tuples and a null
        // result means the pipeline was discarded. Surface both so the
        // batch takes the drop-warning path instead of vanishing quietly.
        if (results === null) throw new Error('pipeline discarded (connection lost)');
        const firstErr = results.find(([err]) => err !== null)?.[0];
        if (firstErr) throw firstErr;
      })
      .catch((err: unknown) => {
        console.warn(
          `[${runId}] Dropped ${String(entries.length)} log line(s) — Redis write failed: ${(err as Error).message}`
        );
      });
  };

  // Resolves once everything enqueued SO FAR has been written or dropped.
  const drain = (): Promise<void> => chain;

  return { enqueue, drain };
}

/**
 * Best-effort single write for lifecycle markers (start / pull / abort /
 * timeout / finish / failure-cause). Logging must never decide a run's
 * fate: these sit on the executeRun/processRun spine, where an unguarded
 * Redis rejection would flip a healthy run FAILED with a Redis error as
 * its status message. Sets the same 24h TTL as the streamed lines so a
 * terminal marker also refreshes the autopsy window; deliberately no
 * ltrim — the finish marker must survive the 1000-line cap.
 */
export async function writeLifecycleLog(
  runId: string,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string
): Promise<void> {
  const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, message });
  try {
    await redis.rpush(`logs:${runId}`, entry);
    await redis.expire(`logs:${runId}`, 86400);
  } catch (err) {
    console.warn(`[${runId}] Lifecycle log write failed: ${(err as Error).message}`);
  }
}

/**
 * Stream container logs to Redis in real-time.
 *
 * Returns a bounded flush handle: it resolves once the attach stream has
 * ended AND all enqueued writes have landed, or after `timeoutMs` —
 * whichever comes first. executeRun awaits it before writing the finish
 * marker so "Container finished ..." actually lands after the container's
 * final output; the bound guarantees a wedged attach stream can never
 * stall run terminalization.
 */
async function streamLogs(
  container: Docker.Container,
  runId: string
): Promise<(timeoutMs: number) => Promise<void>> {
  const logStream = await container.attach({
    stream: true,
    stdout: true,
    stderr: true,
  });

  const writer = createLogLineWriter(redis, runId);
  let buffer = '';
  let markEnded: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    markEnded = resolve;
  });

  const toEntry = (cleanLine: string): string =>
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: cleanLine.toLowerCase().includes('error')
        ? 'ERROR'
        : cleanLine.toLowerCase().includes('warn')
          ? 'WARN'
          : 'INFO',
      message: cleanLine,
    });

  logStream.on('data', (chunk: Buffer) => {
    // Parsing stays synchronous so `buffer` is never mutated concurrently;
    // only the Redis writes go through the serialized chain.
    // Docker multiplexes stdout/stderr, first 8 bytes are header
    // For simplicity, we'll just process the raw output
    const text = chunk.toString('utf-8');
    buffer += text;

    // Process complete lines
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? ''; // Keep incomplete line in buffer

    const entries: string[] = [];
    for (const line of lines) {
      if (line.trim()) {
        // Clean Docker multiplex header if present (first 8 bytes per frame)
        // eslint-disable-next-line no-control-regex
        const cleanLine = line.replace(/^[\x00-\x08]/g, '').trim();
        if (cleanLine) entries.push(toEntry(cleanLine));
      }
    }
    writer.enqueue(entries);
  });

  // Flush remaining buffer on end
  logStream.on('end', () => {
    if (buffer.trim()) {
      writer.enqueue([toEntry(buffer.trim())]);
      buffer = '';
    }
    markEnded();
  });
  // The attach socket can error (daemon restart, connection reset); treat
  // it as end-of-stream, flushing the buffered partial line first — a
  // crashing actor's final diagnostic is often written without a trailing
  // newline, and after 'error' no 'end' fires to flush it. Idempotent with
  // 'end' via the trim guard + buffer reset.
  logStream.on('error', (err: Error) => {
    console.warn(`[${runId}] Log stream error: ${err.message}`);
    if (buffer.trim()) {
      writer.enqueue([toEntry(buffer.trim())]);
      buffer = '';
    }
    markEnded();
  });

  return (timeoutMs: number) => boundedFlush(ended, () => writer.drain(), timeoutMs);
}

/**
 * Resolve on (ended AND drained) or after timeoutMs — whichever comes
 * first. The bound must cover BOTH waits: a wedged attach stream ('end'
 * never fires) and a Redis-outage backlog (drain never settles — ioredis
 * has no command timeout, and a black-holed connection can hold the write
 * chain open indefinitely) must be equally unable to stall run
 * terminalization. Abandoning the drain at the deadline is safe: every
 * chain link ends in .catch, so late writes land or drop quietly in the
 * background. Exported for unit tests.
 */
export function boundedFlush(
  ended: Promise<void>,
  drain: () => Promise<void>,
  timeoutMs: number
): Promise<void> {
  const timeout = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    t.unref();
  });
  return Promise.race([ended.then(drain), timeout]);
}

/** How often executeRun samples container memory for real-time tracking (1 second). */
export const STATS_SAMPLE_INTERVAL_MS = 1000;

/**
 * Working-set memory in MB from a Docker stats snapshot, or null when the
 * frame is malformed. Mirrors what `docker stats` displays: usage minus
 * reclaimable page cache — `inactive_file` on cgroup v2 hosts,
 * `total_inactive_file` on v1 — because raw `usage` includes file cache
 * the kernel would reclaim under pressure and wildly overstates a
 * scraper's real footprint. Exported for unit tests.
 */
export function memoryUsageMbFromStats(stats: unknown): number | null {
  const mem = (stats as { memory_stats?: { usage?: unknown; stats?: Record<string, unknown> } })
    ?.memory_stats;
  if (!mem || typeof mem.usage !== 'number' || !Number.isFinite(mem.usage)) return null;
  // v1-first (total_inactive_file), matching Docker's own
  // calculateMemUsageUnixNoCache: on cgroup v1 BOTH keys exist and the
  // leaf-only inactive_file misses child cgroups' cache; v2 hosts only
  // have inactive_file, so the fallthrough is safe.
  const inactiveRaw = mem.stats?.['total_inactive_file'] ?? mem.stats?.['inactive_file'];
  const inactive =
    typeof inactiveRaw === 'number' && Number.isFinite(inactiveRaw) ? inactiveRaw : 0;
  return Math.max(0, Math.round((mem.usage - inactive) / (1024 * 1024)));
}

export interface NetworkUsageBytes {
  rxBytes: number;
  txBytes: number;
  totalBytes: number;
}

/**
 * Cumulative container network I/O (bytes received & transmitted) from a
 * Docker stats snapshot, or null when network counters are absent/malformed.
 * Sums across all non-loopback interfaces in `stats.networks`, with fallback
 * to Docker's legacy singular `stats.network` object.
 * Exported for unit tests.
 */
export function networkUsageBytesFromStats(stats: unknown): NetworkUsageBytes | null {
  if (!stats || typeof stats !== 'object') return null;
  const raw = stats as {
    networks?: Record<string, { rx_bytes?: unknown; tx_bytes?: unknown }>;
    network?: { rx_bytes?: unknown; tx_bytes?: unknown };
  };

  let rxBytes = 0;
  let txBytes = 0;
  let found = false;

  if (raw.networks && typeof raw.networks === 'object' && !Array.isArray(raw.networks)) {
    for (const [iface, counters] of Object.entries(raw.networks)) {
      if (iface === 'lo' || !counters || typeof counters !== 'object') continue;
      const rx = counters.rx_bytes;
      const tx = counters.tx_bytes;
      if (typeof rx === 'number' && Number.isFinite(rx) && rx >= 0) {
        rxBytes += rx;
        found = true;
      }
      if (typeof tx === 'number' && Number.isFinite(tx) && tx >= 0) {
        txBytes += tx;
        found = true;
      }
    }
  }

  if (!found && raw.network && typeof raw.network === 'object' && !Array.isArray(raw.network)) {
    const rx = raw.network.rx_bytes;
    const tx = raw.network.tx_bytes;
    if (typeof rx === 'number' && Number.isFinite(rx) && rx >= 0) {
      rxBytes += rx;
      found = true;
    }
    if (typeof tx === 'number' && Number.isFinite(tx) && tx >= 0) {
      txBytes += tx;
      found = true;
    }
  }

  if (!found) return null;
  const roundedRx = Math.round(rxBytes);
  const roundedTx = Math.round(txBytes);
  return {
    rxBytes: roundedRx,
    txBytes: roundedTx,
    totalBytes: roundedRx + roundedTx,
  };
}

/**
 * Cap a run's container memory limit at what the host can actually honor.
 *
 * A cgroup limit >= physical RAM is unenforceable: the kernel OOM killer
 * fires at HOST exhaustion instead of the container's limit, and picks its
 * own victim — sometimes the actor container (clean FAILED), sometimes
 * dockerd or the runner itself (wedged droplet, dead heartbeat, zombie
 * runs — both observed in prod 2026-07-16, retailmenot at 4096MB on
 * 3912MB hosts). Clamping converts "host OOM roulette" into a normal
 * container OOM at a limit the kernel can enforce. The 256MB floor keeps
 * a misconfigured reserve (>= total RAM) from producing an unusable cap.
 *
 * Exported for unit tests and for queue.ts (the claim gate and
 * APIFY_MEMORY_MBYTES must use the same effective value).
 */
export function clampMemoryToHost(
  requestedMb: number,
  hostTotalMb: number,
  reserveMb: number
): number {
  const usable = Math.max(256, hostTotalMb - reserveMb);
  return Math.min(requestedMb, usable);
}

/**
 * Execute an Actor in a Docker container.
 */
export async function executeRun(options: RunOptions): Promise<RunResult> {
  const { runId, actorId, env, timeoutSecs = config.defaultTimeoutSecs } = options;

  // Which reference actually runs (digest-pinned when crc push recorded a
  // digest) and how the local cache may be used — see image-guard.ts.
  const parsedImage = parseImageRef(options.image);
  const fetchPlan = planImageFetch({
    ref: options.image,
    imageDigest: options.imageDigest,
    imageId: options.imageId,
    imageRegistry: config.imageRegistry,
    registryAuthPrefixes: parseImagePrefixList(config.registryAuthPrefixes),
    isPublic:
      !!parsedImage &&
      isPublicImage(parsedImage, parseImagePrefixList(config.allowedImagePrefixes)),
  });
  const image = fetchPlan.runRef;

  // Defensive re-clamp: queue.ts already clamps before building the actor
  // env, but this is the single point where the limit reaches Docker, so
  // enforce the invariant here too (idempotent when already clamped).
  const requestedMb = options.memoryMb ?? config.defaultMemoryMb;
  const memoryMb = clampMemoryToHost(requestedMb, config.hostTotalMemoryMb, config.memoryReserveMb);

  console.log(`[${runId}] Starting container for Actor ${actorId}`);
  console.log(`[${runId}] Image: ${image}`);

  // Log start message to Redis
  await writeLifecycleLog(runId, 'INFO', `Starting Actor ${actorId} with image ${image}`);
  if (memoryMb < requestedMb) {
    await writeLifecycleLog(
      runId,
      'WARN',
      `Requested memory ${String(requestedMb)}MB exceeds host capacity; limit clamped to ${String(memoryMb)}MB`
    );
  }

  const startedAt = new Date();

  // Build environment variables array
  const envArray = Object.entries(env).map(([key, value]) => `${key}=${value}`);

  // Record image usage for LRU disk eviction even when ensureImage hits local cache.
  recordImageUsage(image);

  // Pull image if not exists (or stale)
  try {
    await ensureImage(
      {
        inspect: (ref) => docker.getImage(ref).inspect(),
        pull: (ref, useRegistryAuth) =>
          pullImage(ref, runId, useRegistryAuth, options.isAborted, {
            allowLocalCachePolicy: fetchPlan.mode === 'always-pull',
          }),
        log: (level, message) => writeLifecycleLog(runId, level, message),
        tagPinned: tagPinnedImage,
      },
      fetchPlan
    );
  } catch (err) {
    // Not an infrastructure failure: no "Image pull failed" prefix, so the
    // infra retry floor doesn't re-run it on another host.
    if (err instanceof ImageMismatchError) {
      await writeLifecycleLog(runId, 'ERROR', err.message);
      throw err;
    }
    console.error(`[${runId}] Failed to pull image:`, err);
    await writeLifecycleLog(runId, 'ERROR', `Failed to pull image: ${String(err)}`);
    // Re-prefix by failure SITE, not message shape: followPull only tags
    // in-band daemon frames, so transport-level failures (registry
    // outage, DNS, socket reset) reject with raw messages that
    // isInfraFailure (queue.ts) would misclassify as actor failures —
    // terminal for max_retries=0 actors, which is exactly the population
    // the infra retry floor exists for.
    // Always throw an Error: processRun's catch reads `.message`, and a
    // rethrown non-Error rejection (e.g. a raw string) would make that
    // undefined — sanitizeStatusMessage then throws INSIDE the failure
    // handler and the run never reaches a terminal state.
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && message.startsWith('Image pull failed')) throw err;
    throw new Error(
      message.startsWith('Image pull failed') ? message : `Image pull failed: ${message}`
    );
  }

  // Abort may have landed during the pull, when there was no container
  // for stopRun to stop. Bail before creating one — the run's status is
  // already terminal (ABORTED) in the DB; processRun's guarded UPDATE
  // no-ops and fires the ACTOR.RUN.ABORTED webhook from the re-read.
  if (options.isAborted?.()) {
    console.log(`[${runId}] Run aborted during image pull — not starting container`);
    await writeLifecycleLog(runId, 'WARN', 'Run aborted before container start');
    return {
      exitCode: 137,
      startedAt,
      finishedAt: new Date(),
      oomKilled: false,
      peakMemoryMb: null,
      networkRxBytes: null,
      networkTxBytes: null,
    };
  }

  // Create container
  const container = await docker.createContainer({
    Image: image,
    Env: envArray,
    HostConfig: {
      Memory: memoryMb * 1024 * 1024,
      MemorySwap: memoryMb * 1024 * 1024 * 2,
      NetworkMode: config.dockerNetwork,
      AutoRemove: false, // We'll remove after collecting logs
    },
    Labels: {
      'crawlee-cloud.run-id': runId,
      'crawlee-cloud.actor-id': actorId,
      'crawlee-cloud.memory-mb': String(memoryMb),
      'crawlee-cloud.runner-id': config.runnerId,
    },
  });

  console.log(`[${runId}] Container created: ${container.id}`);

  // Recheck after creation: an abort landing between the pre-create check
  // and start() would otherwise slip through — at that moment the abort
  // handler's stopRun can only act on the container if it exists, and the
  // container must never start. Remove the created-but-unstarted container
  // and bail. (stopRun also lists with all:true for the same reason — the
  // two sides close the window from both ends.)
  if (options.isAborted?.()) {
    console.log(`[${runId}] Run aborted after container create — removing without start`);
    await container.remove({ force: true }).catch(() => {});
    await writeLifecycleLog(runId, 'WARN', 'Run aborted before container start');
    return {
      exitCode: 137,
      startedAt,
      finishedAt: new Date(),
      oomKilled: false,
      peakMemoryMb: null,
      networkRxBytes: null,
      networkTxBytes: null,
    };
  }

  // Start streaming logs BEFORE starting container
  const flushLogs = await streamLogs(container, runId);

  // Start container
  await container.start();
  console.log(`[${runId}] Container started`);

  return monitorContainer({
    container,
    runId,
    memoryMb,
    startedAt,
    timeoutMs: timeoutSecs * 1000,
    flushLogs,
  });
}

async function monitorContainer(params: {
  container: Docker.Container;
  runId: string;
  memoryMb: number;
  startedAt: Date;
  timeoutMs: number;
  flushLogs: (timeoutMs: number) => Promise<void>;
}): Promise<RunResult> {
  const { container, runId, memoryMb, startedAt, timeoutMs, flushLogs } = params;

  // Peak working-set sampling for per-actor right-sizing. Guard against
  // overlapping `container.stats({ stream: false })` calls: Docker's
  // one-shot stats API takes ~1s per call (computing CPU deltas), so an
  // unguarded 1s interval piles up concurrent daemon requests under load.
  let peakMemoryMb: number | null = null;
  let networkRxBytes: number | null = null;
  let networkTxBytes: number | null = null;
  let statsInFlight = false;
  let statsStopped = false;
  const statsTimer = setInterval(() => {
    if (statsInFlight || statsStopped) return;
    statsInFlight = true;
    void (async () => {
      try {
        const stats: unknown = await container.stats({ stream: false });
        if (statsStopped) return;
        const usedMb = memoryUsageMbFromStats(stats);
        const net = networkUsageBytesFromStats(stats);
        if (net !== null) {
          // Docker network counters are cumulative for the container's lifetime;
          // monotonic max guards against zeroed frames right as the container exits.
          networkRxBytes = Math.max(networkRxBytes ?? 0, net.rxBytes);
          networkTxBytes = Math.max(networkTxBytes ?? 0, net.txBytes);
        }
        if (usedMb !== null) {
          if (usedMb > (peakMemoryMb ?? -1)) peakMemoryMb = usedMb;
          const limitMb = memoryMb ?? 1024;
          const percent =
            limitMb > 0 ? Math.min(100, Math.round((usedMb / limitMb) * 1000) / 10) : 0;
          const netFields =
            networkRxBytes !== null || networkTxBytes !== null
              ? {
                  networkRxBytes: networkRxBytes ?? 0,
                  networkTxBytes: networkTxBytes ?? 0,
                  networkTotalBytes: (networkRxBytes ?? 0) + (networkTxBytes ?? 0),
                }
              : {};
          await writeRunMetrics(redis, runId, {
            runId,
            timestamp: new Date().toISOString(),
            usedMb,
            limitMb,
            percent,
            peakMemoryMb: peakMemoryMb ?? usedMb,
            ...netFields,
          });
        }
      } catch {
        // Container exited between ticks, or a stats-API hiccup — fine.
      } finally {
        statsInFlight = false;
      }
    })();
  }, STATS_SAMPLE_INTERVAL_MS);
  statsTimer.unref();

  // Wait for completion with timeout
  let exitCode = 0;

  let timedOut = timeoutMs <= 0;
  if (!timedOut) {
    const waited = await waitWithTimeout(
      container.wait() as Promise<{ StatusCode: number }>,
      timeoutMs
    ).finally(() => {
      statsStopped = true;
      clearInterval(statsTimer);
    });
    if (waited.timedOut) {
      timedOut = true;
    } else {
      exitCode = waited.value.StatusCode;
    }
  } else {
    statsStopped = true;
    clearInterval(statsTimer);
  }

  if (timedOut) {
    console.log(`[${runId}] Container timed out, stopping...`);
    await writeLifecycleLog(runId, 'WARN', 'Container execution timed out');
    try {
      await container.stop({ t: 10 });
    } catch (err) {
      // Container may have exited or been removed in the race window
      // (e.g. periodic cleanup). A throw here used to escape and flip
      // the run FAILED — the run DID time out, keep 143.
      console.warn(`[${runId}] Stop after timeout failed: ${(err as Error).message}`);
    }
    exitCode = 143; // SIGTERM
  }

  const finishedAt = new Date();

  // Read OOM state BEFORE remove() — inspect on a removed container 404s.
  // Best-effort: a failed inspect must not break run terminalization.
  let oomKilled = false;
  try {
    const inspected = await waitWithTimeout(container.inspect(), 10_000);
    if (inspected.timedOut) {
      console.warn(`[${runId}] Inspect after exit timed out after 10s (continuing)`);
    } else {
      oomKilled = inspected.value.State?.OOMKilled === true;
    }
  } catch (err) {
    console.warn(`[${runId}] Inspect after exit failed: ${(err as Error).message}`);
  }

  // Let the attach stream deliver the container's final lines before the
  // finish marker, so "Container finished ..." lands last. Bounded: the
  // container has already exited, so 'end' normally arrives within ms; a
  // wedged stream must not delay terminalization.
  await flushLogs(2000);

  // Log finish message
  await writeLifecycleLog(
    runId,
    exitCode === 0 ? 'INFO' : 'ERROR',
    `Container finished with exit code ${String(exitCode)}${oomKilled ? ' (OOM-killed)' : ''}`
  );

  await removeContainerBestEffort(container, runId);

  console.log(`[${runId}] Finished with exit code ${String(exitCode)}`);

  return {
    exitCode,
    startedAt,
    peakMemoryMb,
    networkRxBytes,
    networkTxBytes,
    finishedAt,
    oomKilled,
  };
}

async function removeContainerBestEffort(
  container: Docker.Container,
  runId: string
): Promise<void> {
  // Remove container. Best-effort: between wait() and here the container
  // sits in 'exited' state, where the 30-minute cleanup sweep can remove
  // it first. A 404/409 from that race must not escape — it would land in
  // processRun's catch, flip this finished (possibly exit-0) run to
  // FAILED, and even re-execute it via maybeRetryRun.
  try {
    const removed = await waitWithTimeout(container.remove({ force: true }), 15_000);
    if (removed.timedOut) {
      console.warn(
        `[${runId}] Container remove timed out after 15s (continuing terminalization; periodic cleanup will retry)`
      );
    } else {
      console.log(`[${runId}] Container removed`);
    }
  } catch (err) {
    console.warn(
      `[${runId}] Container remove failed (already removed?): ${(err as Error).message}`
    );
  }
}

/**
 * Re-attach to a surviving actor container (or inspect & clean up an already
 * exited one) after a runner restart so runs neither stay stuck in RUNNING
 * nor lose their real exit code / OOM state.
 */
export async function recoverOrAdoptContainer(params: {
  containerId: string;
  runId: string;
  memoryMb: number;
  startedAt: Date;
  timeoutSecs: number;
  isAborted?: () => boolean;
}): Promise<RunResult> {
  const { containerId, runId, memoryMb, startedAt, timeoutSecs, isAborted } = params;
  const container = docker.getContainer(containerId);
  const inspected = await container.inspect();
  const state = inspected.State;

  if (!state?.Running && state?.Status !== 'created' && state?.Status !== 'restarting') {
    const exitCode = typeof state?.ExitCode === 'number' ? state.ExitCode : 1;
    const oomKilled = state?.OOMKilled === true;
    const finishedRaw = state?.FinishedAt;
    const finishedAt =
      finishedRaw && !finishedRaw.startsWith('0001-') ? new Date(finishedRaw) : new Date();

    await writeLifecycleLog(
      runId,
      exitCode === 0 ? 'INFO' : 'ERROR',
      `Container finished with exit code ${String(exitCode)}${oomKilled ? ' (OOM-killed)' : ''} (recovered after runner restart)`
    );
    await removeContainerBestEffort(container, runId);

    return {
      exitCode,
      startedAt,
      finishedAt,
      oomKilled,
      peakMemoryMb: null,
      networkRxBytes: null,
      networkTxBytes: null,
    };
  }

  if (isAborted?.()) {
    await stopRun(runId);
    await removeContainerBestEffort(container, runId);
    return {
      exitCode: 137,
      startedAt,
      finishedAt: new Date(),
      oomKilled: false,
      peakMemoryMb: null,
      networkRxBytes: null,
      networkTxBytes: null,
    };
  }

  const flushLogs = await streamLogs(container, runId);
  if (state?.Status === 'created') {
    await container.start();
    console.log(`[${runId}] Started recovered created container ${containerId}`);
  } else {
    console.log(`[${runId}] Re-attached to running container ${containerId}`);
    await writeLifecycleLog(runId, 'INFO', 'Runner restarted; re-attached to running container');
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt.getTime());
  const remainingMs = Math.max(0, timeoutSecs * 1000 - elapsedMs);

  return monitorContainer({
    container,
    runId,
    memoryMb,
    startedAt,
    timeoutMs: remainingMs,
    flushLogs,
  });
}

/** Registry auth for docker pull, resolved per image (see registry-auth.ts). */
async function getRegistryAuth(image: string) {
  const authconfig = await resolveRegistryAuth(image, { env: config });
  return authconfig ? { authconfig } : undefined;
}

/** A single JSON frame from docker's pull progress stream. */
export interface PullProgressEvent {
  status?: string;
  error?: string;
  errorDetail?: { message?: string };
}

/** The slice of docker-modem that followPull consumes — injectable for tests. */
export interface PullModem {
  followProgress: (
    stream: NodeJS.ReadableStream,
    onFinished: (err: Error | null) => void,
    onProgress?: (event: PullProgressEvent) => void
  ) => void;
}

/**
 * Follow a docker pull stream to completion, surfacing IN-BODY errors.
 *
 * docker-modem's followProgress treats a clean stream end as success: it
 * never inspects individual frames, but the daemon reports pull failures
 * (disk full, auth, registry rate-limit) as `{"error": ...}` frames on an
 * HTTP 200 stream — the transport 'error' event never fires for those.
 * Verified against docker-modem 5.0.6 (lib/modem.js processLine /
 * onStreamEnd). Without this check a failed pull logs "pulled
 * successfully" and the run dies two calls later at createContainer with
 * a misleading "(HTTP code 404) No such image".
 *
 * Exported for unit tests (fake modem).
 */
export function followPull(modem: PullModem, stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let inBandError: Error | null = null;
    modem.followProgress(
      stream,
      (err: Error | null) => {
        if (err) {
          reject(err);
        } else if (inBandError) {
          reject(inBandError);
        } else {
          resolve();
        }
      },
      (event: PullProgressEvent) => {
        if (!inBandError && (event.error || event.errorDetail?.message)) {
          inBandError = new Error(
            `Image pull failed: ${event.errorDetail?.message ?? event.error ?? 'unknown daemon error'}`
          );
        }
      }
    );
  });
}

/**
 * Run `attempt` up to `delaysMs.length + 1` times, sleeping between tries.
 * Returns on the first success; throws the LAST error once retries are
 * exhausted, `isAborted()` returns true, or `shouldRetry(err)` returns false.
 * `onRetry` fires before each sleep with the attempt number and the error
 * that caused it. Exported for unit tests (docker-pull.test.ts).
 */
export async function pullWithRetries(
  attempt: () => Promise<void>,
  opts: {
    delaysMs: number[];
    /** Abort check between attempts — a retry window must not extend an
     * aborted run's hold on its concurrency slot and memory headroom. */
    isAborted?: () => boolean;
    /** Optional predicate to skip retries on permanent errors (404, 401, ENOSPC). */
    shouldRetry?: (err: Error) => boolean;
    onRetry?: (attemptNo: number, err: Error) => void | Promise<void>;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; ; i++) {
    try {
      await attempt();
      return;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (
        i >= opts.delaysMs.length ||
        opts.isAborted?.() ||
        (opts.shouldRetry && !opts.shouldRetry(error))
      ) {
        throw err;
      }
      await opts.onRetry?.(i + 1, error);
      await sleep(opts.delaysMs[i] ?? 0);
    }
  }
}

/**
 * Compute the local tag `repo:sha256-<hex>` created by `tagPinnedImage` for a
 * digest-pinned ref, or null if `ref` is not digest-pinned.
 */
function pinnedTagForRef(ref: string): string | null {
  const [repo, digest] = ref.split('@');
  if (!repo || !digest) return null;
  return `${repo}:${digest.replace(':', '-')}`;
}

/** Record LRU usage for an image ref (and its pinned tag if digest-pinned). */
function recordImageUsage(ref: string, ts: number = Date.now()): void {
  imageLastUsedAt.set(ref, ts);
  const pinnedTag = pinnedTagForRef(ref);
  if (pinnedTag) imageLastUsedAt.set(pinnedTag, ts);
}

/**
 * Tag a digest-pinned image `repo:sha256-<hex>`. An image pulled only by
 * digest has no tag, so the periodic dangling-image prune would delete it
 * between runs (forcing a re-pull every time) and disk-pressure eviction,
 * which walks tags, would never see it. The tag names the digest it points
 * at; cache lookups still go through `repo@digest`, never this tag.
 */
async function tagPinnedImage(digestRef: string): Promise<void> {
  const [repo, digest] = digestRef.split('@');
  if (!repo || !digest) return;
  const tag = digest.replace(':', '-');
  await docker.getImage(digestRef).tag({ repo, tag });
  imageLastUsedAt.set(`${repo}:${tag}`, Date.now());
}

/**
 * Await a shared in-flight pull, waking early if this caller is aborted so
 * the aborted run releases its concurrency slot without cancelling the pull
 * for other active runs sharing the same image.
 */
async function waitForPullOrAbort(
  pullPromise: Promise<void>,
  isAborted?: () => boolean
): Promise<void> {
  if (!isAborted) return pullPromise;
  if (isAborted()) return;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await Promise.race([
      pullPromise,
      new Promise<void>((resolve) => {
        timer = setInterval(() => {
          if (isAborted()) resolve();
        }, 250);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearInterval(timer);
  }
}

export interface PullImageDeps {
  dockerClient?: Pick<Docker, 'getImage' | 'pull' | 'modem'>;
  now?: () => number;
  policy?: ImagePullPolicy;
  cacheTtlSecs?: number;
  imageRegistry?: string;
  /** Whether registry credentials may be sent (false for public/unconfigured registries). */
  useRegistryAuth?: boolean;
  /** Skip local-cache short-circuit when caller (ensureImage) already verified cache strictly. */
  skipLocalCacheCheck?: boolean;
  log?: (runId: string, level: 'INFO' | 'WARN' | 'ERROR', message: string) => Promise<void>;
  pullOnceFn?: (image: string) => Promise<void>;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Pull a Docker image for `ensureImage` (image-guard.ts).
 *
 * Credentials are resolved only when `useRegistryAuth` is true (never for
 * public images or unconfigured registries). Uses singleflight deduplication,
 * abort-aware waiting, and fast-fail retry logic. When `allowLocalCachePolicy`
 * is true (unpinned mutable tags under `IMAGE_REGISTRY`), honours
 * `IMAGE_PULL_POLICY` (`smart` TTL / `if-not-present` / `always`).
 */
async function pullImage(
  image: string,
  runId: string,
  useRegistryAuth: boolean,
  isAborted?: () => boolean,
  opts: { allowLocalCachePolicy?: boolean } = {}
): Promise<void> {
  await pullImageIfNeeded(image, runId, isAborted, {
    useRegistryAuth,
    skipLocalCacheCheck: !opts.allowLocalCachePolicy,
  });
}

/**
 * Pull Docker image if not already present / fresh.
 *
 * Optimizations over unconditional per-run pulls:
 * 1. **Local / immutable skip**: local images and `@sha256:` digest refs skip
 *    remote pulls whenever present locally (~2ms inspect).
 * 2. **Smart TTL freshness cache (`IMAGE_PULL_POLICY=smart`, default 300s)**:
 *    mutable registry tags (e.g. `:latest`) skip redundant registry round-trips
 *    while fresh locally, and are immediately invalidated via Redis
 *    `actor:image-updated` whenever an actor is pushed/updated.
 *    Set `IMAGE_PULL_POLICY=if-not-present` to always use cached local images,
 *    or `IMAGE_PULL_POLICY=always` to check the registry on every run.
 * 3. **Singleflight deduplication**: concurrent runs for the same image share
 *    a single `docker.pull()` instead of slamming dockerd & the registry with
 *    N parallel multi-GB downloads.
 * 4. **Fast-fail permanent errors**: 404/401/403/ENOSPC abort immediately
 *    instead of burning 20s in retry backoff.
 */
export async function pullImageIfNeeded(
  image: string,
  runId: string,
  isAborted?: () => boolean,
  deps: PullImageDeps = {}
): Promise<void> {
  const client = deps.dockerClient ?? docker;
  const now = deps.now ?? Date.now;
  const policy = deps.policy ?? config.imagePullPolicy;
  const cacheTtlSecs = deps.cacheTtlSecs ?? config.imagePullCacheTtlSecs;
  const registry = deps.imageRegistry ?? config.imageRegistry;
  const useRegistryAuth = deps.useRegistryAuth ?? true;
  const log = deps.log ?? writeLifecycleLog;
  const retryDelaysMs = deps.retryDelaysMs ?? [5_000, 15_000];

  // Track usage for LRU disk eviction even when pull is skipped.
  recordImageUsage(image, now());

  if (!deps.skipLocalCacheCheck) {
    const isRegistryImage = isConfiguredRegistryImage(image, registry);
    const immutable = isImmutableImageRef(image);
    const lastPulled = imageLastPulledAt.get(image);
    const isFresh =
      cacheTtlSecs > 0 && lastPulled !== undefined && now() - lastPulled < cacheTtlSecs * 1000;

    const canUseLocalCache =
      !isRegistryImage ||
      immutable ||
      policy === 'if-not-present' ||
      (policy === 'smart' && isFresh);

    if (canUseLocalCache) {
      try {
        await client.getImage(image).inspect();
        const reason = !isRegistryImage
          ? 'already exists locally'
          : immutable
            ? 'immutable digest already exists locally'
            : policy === 'if-not-present'
              ? 'present locally (policy: if-not-present)'
              : 'cached locally (fresh within pull TTL)';
        console.log(`[${runId}] Image ${image} ${reason} — skipping pull`);
        await log(runId, 'INFO', `Image ${image} ${reason}`);
        return;
      } catch {
        // Image not found locally (e.g. evicted externally) — fall through to pull
        imageLastPulledAt.delete(image);
      }
    }
  }

  const waiterAbortCheck = isAborted ?? (() => false);
  // Key singleflight by image + auth posture so an anonymous pull can never
  // piggyback on an authenticated pull (or vice versa).
  const flightKey = `${image} ${useRegistryAuth ? 'auth' : 'anon'}`;

  // Coalesce concurrent pulls for the exact same image ref (singleflight).
  // IMPORTANT: keep the check-and-insert into inFlightPulls completely
  // synchronous (no await before inFlightPulls.set) so concurrent runs
  // arriving in the same tick coalesce instead of launching duplicate pulls.
  const existingPull = inFlightPulls.get(flightKey);
  if (existingPull) {
    const waiters = inFlightWaiters.get(flightKey);
    waiters?.add(waiterAbortCheck);
    console.log(`[${runId}] Joining in-flight pull for ${image}...`);
    void log(runId, 'INFO', `Waiting for in-flight image pull ${image}...`);
    try {
      await waitForPullOrAbort(existingPull, isAborted);
    } finally {
      waiters?.delete(waiterAbortCheck);
    }
    recordImageUsage(image, now());
    return;
  }

  const pullOnce: (img: string) => Promise<void> =
    deps.pullOnceFn ??
    (async (img: string) => {
      // Never for public images (planImageFetch); resolved per registry at pull
      // time from env or Docker credential helpers, so short-lived tokens (ECR,
      // GCP) are fresh (and stays inside pullPromise so inFlightPulls
      // registration remains synchronous).
      const auth = useRegistryAuth ? await getRegistryAuth(img) : undefined;
      await new Promise<void>((resolve, reject) => {
        const pullOpts = auth || {};
        void client.pull(
          img,
          pullOpts,
          (err: Error | null, stream: NodeJS.ReadableStream | undefined) => {
            if (err) {
              reject(err);
              return;
            }
            if (!stream) {
              reject(new Error('No stream returned from docker pull'));
              return;
            }

            followPull(client.modem as PullModem, stream).then(resolve, reject);
          }
        );
      });
    });

  const waiters = new Set<() => boolean>([waiterAbortCheck]);
  inFlightWaiters.set(flightKey, waiters);
  const allWaitersAborted = (): boolean =>
    waiters.size === 0 || [...waiters].every((check) => check());

  // Transient pull failures are common during fleet scale-up cold pulls.
  // Two retries with backoff ride out registry/stream blips; permanent errors
  // (404, 401, ENOSPC) fail fast via isRetryablePullError.
  const pullPromise = (async () => {
    console.log(`[${runId}] Pulling image ${image}...`);
    await log(runId, 'INFO', `Pulling image ${image}...`);
    await pullWithRetries(() => pullOnce(image), {
      delaysMs: retryDelaysMs,
      isAborted: allWaitersAborted,
      shouldRetry: isRetryablePullError,
      sleep: deps.sleep,
      onRetry: async (attemptNo, err) => {
        console.warn(`[${runId}] Pull attempt ${String(attemptNo)} failed: ${err.message}`);
        await log(
          runId,
          'WARN',
          `Image pull attempt ${String(attemptNo)} failed (${err.message}); retrying...`
        );
      },
    });
    const ts = now();
    imageLastPulledAt.set(image, ts);
    recordImageUsage(image, ts);
    console.log(`[${runId}] Image ${image} pulled successfully`);
    await log(runId, 'INFO', `Image ${image} pulled successfully`);
  })();

  inFlightPulls.set(flightKey, pullPromise);
  // Clean up tracking maps once the pull settles, and swallow unhandled
  // rejections if every waiter exited early via abort.
  void pullPromise
    .finally(() => {
      if (inFlightPulls.get(flightKey) === pullPromise) {
        inFlightPulls.delete(flightKey);
      }
      if (inFlightWaiters.get(flightKey) === waiters) {
        inFlightWaiters.delete(flightKey);
      }
    })
    .catch(() => undefined);

  try {
    await waitForPullOrAbort(pullPromise, isAborted);
  } finally {
    waiters.delete(waiterAbortCheck);
  }
}

/**
 * Best-effort background pre-warming of configured images (`PREWARM_IMAGES`)
 * on runner boot. Pulls sequentially to avoid saturating disk I/O at startup,
 * and shares the singleflight map with live runs so a run arriving mid-prewarm
 * seamlessly joins the download already in progress.
 */
export async function prewarmConfiguredImages(): Promise<void> {
  if (config.prewarmImages.length === 0) return;
  console.log(
    `[Prewarm] Pre-pulling ${String(config.prewarmImages.length)} configured image(s)...`
  );
  const authPrefixes = parseImagePrefixList(config.registryAuthPrefixes);
  const allowedPrefixes = parseImagePrefixList(config.allowedImagePrefixes);
  for (const image of config.prewarmImages) {
    try {
      const parsed = parseImageRef(image);
      const plan = planImageFetch({
        ref: image,
        imageRegistry: config.imageRegistry,
        registryAuthPrefixes: authPrefixes,
        isPublic: !!parsed && isPublicImage(parsed, allowedPrefixes),
      });
      await pullImageIfNeeded(image, 'prewarm', undefined, {
        useRegistryAuth: plan.useRegistryAuth,
        log: async () => undefined,
      });
    } catch (err) {
      console.warn(`[Prewarm] Failed to pre-pull ${image}: ${(err as Error).message}`);
    }
  }
}

/**
 * APIFY_* variables that actor env (actor.json / default run options) and
 * runtime env (`crc call -e`, run-start `envVars`) may set. They only tune
 * the SDK's own behaviour; every other APIFY_* variable is identity,
 * credentials, URLs or limits and stays the platform's.
 * - APIFY_HEADLESS: documented as a user knob (docs/runner.md).
 * - APIFY_PROXY_*: per-actor proxy credentials predate the three-tier
 *   proxy resolution and are still set this way.
 * - The rest are the SDK's standard settings (@apify/consts APIFY_ENV_VARS)
 *   that Apify lets actor authors set: browser path, logging, state
 *   persistence, Xvfb, purge, input-secret decryption, warnings.
 */
export const USER_OVERRIDABLE_PLATFORM_ENV: ReadonlySet<string> = new Set([
  'APIFY_HEADLESS',
  'APIFY_LOG_LEVEL',
  'APIFY_LOG_FORMAT',
  'APIFY_PROXY_PASSWORD',
  'APIFY_PROXY_HOSTNAME',
  'APIFY_PROXY_PORT',
  'APIFY_CHROME_EXECUTABLE_PATH',
  'APIFY_XVFB',
  'APIFY_PERSIST_STATE_INTERVAL_MILLIS',
  'APIFY_SYSTEM_INFO_INTERVAL_MILLIS',
  'APIFY_PURGE_ON_START',
  'APIFY_LOCAL_STORAGE_DIR',
  'APIFY_DISABLE_OUTDATED_WARNING',
  'APIFY_SDK_LATEST_VERSION',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_FILE',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_PASSPHRASE',
  'APIFY_METAMORPH_AFTER_SLEEP_MILLIS',
]);

/**
 * Aliases of values the platform controls that it doesn't set itself.
 * Newer SDKs read ACTOR_* before the APIFY_* names (@apify/consts
 * ACTOR_ENV_VARS), so these would silently replace the run ID, storages,
 * limits or URLs. ACTOR_* isn't denied by prefix: it's a common prefix for
 * actors' own settings. Other CRAWLEE_* variables are crawler tuning.
 */
const RESERVED_ALIAS_ENV: ReadonlySet<string> = new Set([
  'CRAWLEE_STORAGE_DIR',
  'CRAWLEE_DEFAULT_DATASET_ID',
  'CRAWLEE_DEFAULT_KEY_VALUE_STORE_ID',
  'CRAWLEE_DEFAULT_REQUEST_QUEUE_ID',
  'CRAWLEE_MEMORY_MBYTES',
  'ACTOR_ID',
  'ACTOR_RUN_ID',
  'ACTOR_TASK_ID',
  'ACTOR_BUILD_ID',
  'ACTOR_BUILD_NUMBER',
  'ACTOR_BUILD_TAGS',
  'ACTOR_FULL_NAME',
  'ACTOR_DEFAULT_DATASET_ID',
  'ACTOR_DEFAULT_KEY_VALUE_STORE_ID',
  'ACTOR_DEFAULT_REQUEST_QUEUE_ID',
  'ACTOR_STORAGES_JSON',
  'ACTOR_INPUT_KEY',
  'ACTOR_MEMORY_MBYTES',
  'ACTOR_TIMEOUT_AT',
  'ACTOR_STARTED_AT',
  'ACTOR_EVENTS_WEBSOCKET_URL',
  'ACTOR_WEB_SERVER_PORT',
  'ACTOR_WEB_SERVER_URL',
  'ACTOR_STANDBY_PORT',
  'ACTOR_STANDBY_URL',
  'ACTOR_MAX_PAID_DATASET_ITEMS',
  'ACTOR_MAX_TOTAL_CHARGE_USD',
  'ACTOR_PERMISSION_LEVEL',
  'ACTOR_MCP_CONNECTOR_BASE_URL',
]);

/**
 * The ACTOR_* twin of a platform APIFY_* variable: APIFY_ACTOR_RUN_ID →
 * ACTOR_RUN_ID, APIFY_DEFAULT_DATASET_ID → ACTOR_DEFAULT_DATASET_ID.
 */
function actorTwin(key: string): string | null {
  if (key.startsWith('APIFY_ACTOR_')) return key.slice('APIFY_'.length);
  if (key.startsWith('APIFY_')) return `ACTOR_${key.slice('APIFY_'.length)}`;
  return null;
}

/**
 * Whether a variable is reserved for the platform: every APIFY_* variable
 * except USER_OVERRIDABLE_PLATFORM_ENV (deny-by-prefix, so new platform
 * variables are protected by default), the aliases above, and — given the
 * platform env of a run — every variable the platform sets plus its
 * ACTOR_* twin.
 */
export function isReservedPlatformEnvKey(
  key: string,
  platformEnv: Record<string, string> = {}
): boolean {
  if (USER_OVERRIDABLE_PLATFORM_ENV.has(key)) return false;
  if (key.startsWith('APIFY_') || RESERVED_ALIAS_ENV.has(key)) return true;
  for (const platformKey of Object.keys(platformEnv)) {
    if (USER_OVERRIDABLE_PLATFORM_ENV.has(platformKey)) continue;
    if (platformKey === key || actorTwin(platformKey) === key) return true;
  }
  return false;
}

/**
 * Merge a run's environment: platform < actor env < runtime env, with
 * reserved platform variables dropped from the user-supplied layers so
 * they can't replace the run token, run/storage IDs, API URL or limits.
 * Returns the dropped keys so the caller can tell the user why.
 */
export function mergeActorEnv(
  platformEnv: Record<string, string>,
  actorEnv: Record<string, string>,
  runtimeEnv: Record<string, string>
): { env: Record<string, string>; blocked: string[] } {
  const blocked = new Set<string>();
  const userEnv: Record<string, string> = {};
  for (const layer of [actorEnv, runtimeEnv]) {
    for (const [key, value] of Object.entries(layer)) {
      if (isReservedPlatformEnvKey(key, platformEnv)) {
        blocked.add(key);
      } else {
        userEnv[key] = value;
      }
    }
  }
  return { env: { ...platformEnv, ...userEnv }, blocked: [...blocked] };
}

/**
 * Build Apify-compatible environment variables for a run.
 */
export function buildActorEnv(options: {
  runId: string;
  actorId: string;
  userId?: string;
  apiBaseUrl: string;
  token: string;
  defaultDatasetId: string;
  defaultKeyValueStoreId: string;
  defaultRequestQueueId: string;
  memoryMbytes?: number;
  timeoutSecs?: number;
  proxyPassword?: string | null;
  proxyHostname?: string | null;
  proxyPort?: number | null;
}): Record<string, string> {
  const {
    runId,
    actorId,
    userId,
    apiBaseUrl,
    token,
    defaultDatasetId,
    defaultKeyValueStoreId,
    defaultRequestQueueId,
    memoryMbytes = config.defaultMemoryMb,
    timeoutSecs = config.defaultTimeoutSecs,
  } = options;

  const timeoutAt = new Date(Date.now() + timeoutSecs * 1000).toISOString();
  const containerApiBaseUrl = translateLocalhostForContainer(apiBaseUrl);

  const env: Record<string, string> = {
    // Identity
    APIFY_ACTOR_ID: actorId,
    APIFY_ACTOR_RUN_ID: runId,
    APIFY_USER_ID: userId ?? 'anonymous',

    // API connection (rewritten on macOS so the actor container can reach back
    // to the host-running API; see translateLocalhostForContainer).
    APIFY_API_BASE_URL: containerApiBaseUrl,
    APIFY_TOKEN: token,
    APIFY_API_PUBLIC_BASE_URL: containerApiBaseUrl,

    // Storage IDs
    APIFY_DEFAULT_DATASET_ID: defaultDatasetId,
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    APIFY_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,

    // Runtime flags
    APIFY_IS_AT_HOME: '1',
    APIFY_HEADLESS: '1',
    APIFY_MEMORY_MBYTES: String(memoryMbytes),
    APIFY_TIMEOUT_AT: timeoutAt,

    // Input key
    APIFY_INPUT_KEY: 'INPUT',

    // Container info
    APIFY_CONTAINER_PORT: '4321',
    APIFY_CONTAINER_URL: `http://run-${runId}:4321`,

    // Also set CRAWLEE_ variants for newer crawlers
    CRAWLEE_STORAGE_DIR: '/tmp/storage',

    // The ACTOR_* names newer SDKs and apify-client read (@apify/consts
    // ACTOR_ENV_VARS). apify-client's setStatusMessage() — and so
    // Actor.setStatusMessage() — reads only ACTOR_RUN_ID and was a no-op
    // without it.
    ACTOR_ID: actorId,
    ACTOR_RUN_ID: runId,
    ACTOR_DEFAULT_DATASET_ID: defaultDatasetId,
    ACTOR_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    ACTOR_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,
    ACTOR_INPUT_KEY: 'INPUT',
    ACTOR_MEMORY_MBYTES: String(memoryMbytes),
    ACTOR_TIMEOUT_AT: timeoutAt,
    ACTOR_WEB_SERVER_PORT: '4321',
    ACTOR_WEB_SERVER_URL: `http://run-${runId}:4321`,
  };

  // Apify proxy env injection — only when non-null. An empty env var
  // routes the SDK through the present-path with a bad value (confusing
  // 401s); absent var activates the well-tested API fallback to
  // /v2/users/me. See proxy-resolver.ts for resolution semantics.
  if (options.proxyPassword) env.APIFY_PROXY_PASSWORD = options.proxyPassword;
  if (options.proxyHostname) env.APIFY_PROXY_HOSTNAME = options.proxyHostname;
  if (options.proxyPort) env.APIFY_PROXY_PORT = String(options.proxyPort);

  return env;
}

/**
 * Clean up Docker resources to free disk space.
 * Removes: stopped containers, dangling images, build cache — and, under
 * disk pressure, evicts least-recently-used unused registry image tags
 * until disk usage drops below the target watermark.
 */
export async function cleanupDocker(
  // Injectable seams for unit tests; production uses the module docker
  // client and the real disk probe.
  deps: {
    dockerClient?: Docker;
    getDiskUsageRatio?: () => number;
  } = {}
): Promise<void> {
  const client = deps.dockerClient ?? docker;
  const diskRatio = deps.getDiskUsageRatio ?? getDiskUsageRatio;
  try {
    // Remove stopped containers — ONLY ours. The label filter matches
    // listRunningContainers/stopRun; without it this swept every exited
    // container on the host (innocent bystanders on shared Docker hosts)
    // and widened the remove()-race window in executeRun.
    const containers = await client.listContainers({
      all: true,
      filters: { status: ['exited', 'dead'], label: ['crawlee-cloud.run-id'] },
    });
    for (const c of containers) {
      try {
        await client.getContainer(c.Id).remove();
      } catch {
        // ignore
      }
    }
    if (containers.length > 0) {
      console.log(`[Cleanup] Removed ${String(containers.length)} stopped container(s)`);
    }

    // Prune dangling images
    const pruneResult = await client.pruneImages({ filters: { dangling: { true: true } } });
    const reclaimedMb = Math.round((pruneResult.SpaceReclaimed || 0) / 1024 / 1024);
    if (reclaimedMb > 0) {
      console.log(`[Cleanup] Pruned dangling images: ${String(reclaimedMb)}MB freed`);
    }

    // Prune build cache
    await client.pruneBuilder();

    // Disk-pressure eviction of unused TAGGED registry images (LRU-ordered).
    // Evicts oldest / least-recently-used registry tags first and stops once
    // disk usage drops below the target watermark (diskEvictPct - 10%),
    // preserving hot actor images on disk so they don't incur 1-2 minute
    // multi-GB cold re-pulls on the very next run.
    const ratio = diskRatio();
    if (ratio * 100 >= config.diskEvictPct) {
      if (!config.imageRegistry) {
        console.warn(
          `[Cleanup] Disk ${String(Math.round(ratio * 100))}% full (>= ${String(config.diskEvictPct)}% eviction threshold) but no IMAGE_REGISTRY configured — skipping image eviction (locally built images cannot be re-pulled). Free disk space manually.`
        );
      } else {
        const prefix = `${config.imageRegistry.replace(/\/+$/, '')}/`;
        const targetPct = Math.max(0, config.diskEvictPct - 10);
        const images = await client.listImages();

        // Collect candidate registry tags and sort least-recently-used first.
        const candidates: Array<{ tag: string; size: number; lastUsedMs: number }> = [];
        for (const image of images) {
          // Digest-pinned pulls are tagged `repo:sha256-<hex>` after the
          // pull (see tagPinnedImage), so they are covered here too.
          const createdMs = (image.Created || 0) * 1000;
          for (const tag of image.RepoTags ?? []) {
            if (!tag.startsWith(prefix)) continue;
            candidates.push({
              tag,
              size: image.Size || 0,
              lastUsedMs: imageLastUsedAt.get(tag) ?? createdMs,
            });
          }
        }
        candidates.sort((a, b) => a.lastUsedMs - b.lastUsedMs);

        let evictedTags = 0;
        let evictedMb = 0;
        for (const candidate of candidates) {
          try {
            await client.getImage(candidate.tag).remove();
            imageLastPulledAt.delete(candidate.tag);
            imageLastUsedAt.delete(candidate.tag);
            evictedTags++;
            evictedMb += Math.round(candidate.size / 1024 / 1024);
            if (diskRatio() * 100 < targetPct) {
              break;
            }
          } catch {
            // In use, shared, or already gone — the daemon is the
            // authority; skip.
          }
        }
        console.log(
          `[Cleanup] Disk ${String(Math.round(ratio * 100))}% full (>= ${String(config.diskEvictPct)}% eviction threshold) — evicted ${String(evictedTags)} unused registry image tag(s): ~${String(evictedMb)}MB freed`
        );
      }
    }
  } catch (err) {
    console.error('[Cleanup] Error:', (err as Error).message);
  }
}

let cleanupInterval: ReturnType<typeof setInterval> | null = null;

/** Start periodic Docker cleanup (every 30 minutes) */
export function startPeriodicCleanup(): void {
  const intervalMs = 30 * 60 * 1000;
  console.log('[Cleanup] Starting periodic Docker cleanup (every 30m)');
  cleanupInterval = setInterval(() => {
    void cleanupDocker();
  }, intervalMs);
}

/** Stop periodic cleanup */
export function stopPeriodicCleanup(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
}

/**
 * Check Docker daemon connectivity.
 */
export async function checkDocker(): Promise<boolean> {
  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * List all running Actor containers.
 */
export async function listRunningContainers(): Promise<Docker.ContainerInfo[]> {
  const containers = await docker.listContainers({
    filters: {
      label: ['crawlee-cloud.run-id'],
    },
  });
  return containers;
}

let cachedDockerHostId: string | null | undefined;
const containerMemoryCache = new Map<string, number>();

/**
 * Unique ID of the Docker daemon this runner talks to.
 * Two runner containers mounted to the same /var/run/docker.sock receive the
 * identical ID; runners on separate VMs/droplets receive distinct IDs.
 */
export async function getDockerHostId(): Promise<string | null> {
  if (cachedDockerHostId !== undefined) return cachedDockerHostId;
  try {
    const info = (await docker.info()) as { ID?: unknown };
    const id = typeof info?.ID === 'string' ? info.ID.trim() : '';
    cachedDockerHostId = id || null;
  } catch {
    cachedDockerHostId = null;
  }
  return cachedDockerHostId;
}

export interface ActorContainerSnapshot {
  containerId: string;
  runId: string;
  state: string;
  memoryMb: number;
  runnerId?: string;
}

async function resolveContainerMemoryMb(
  containerInfo: Docker.ContainerInfo,
  fallbackMemoryMb: number
): Promise<number> {
  const labelMemRaw = containerInfo.Labels?.['crawlee-cloud.memory-mb'];
  const labelMem = labelMemRaw ? Number(labelMemRaw) : NaN;
  if (Number.isFinite(labelMem) && labelMem > 0) {
    return Math.round(labelMem);
  }
  const cached = containerMemoryCache.get(containerInfo.Id);
  if (cached !== undefined) return cached;

  let memMb = fallbackMemoryMb;
  try {
    const inspected = await docker.getContainer(containerInfo.Id).inspect();
    const hostMemBytes = inspected.HostConfig?.Memory;
    if (typeof hostMemBytes === 'number' && hostMemBytes > 0) {
      memMb = Math.max(1, Math.round(hostMemBytes / (1024 * 1024)));
    }
  } catch {
    // Container may have exited mid-inspect; use fallback
  }
  containerMemoryCache.set(containerInfo.Id, memMb);
  return memMb;
}

/**
 * Snapshot of all actor containers (running, created, restarting, exited, dead)
 * on this Docker host, used during startup/periodic recovery so exited containers
 * retain their real exit codes and running containers can be adopted.
 */
export async function listAllActorContainers(
  fallbackMemoryMb: number = config.defaultMemoryMb
): Promise<ActorContainerSnapshot[]> {
  const containers = await docker.listContainers({
    all: true,
    filters: {
      label: ['crawlee-cloud.run-id'],
    },
  });

  const liveIds = new Set<string>();
  const snapshots: ActorContainerSnapshot[] = [];

  for (const containerInfo of containers) {
    liveIds.add(containerInfo.Id);
    const runId = containerInfo.Labels?.['crawlee-cloud.run-id'];
    if (!runId) continue;
    const memoryMb = await resolveContainerMemoryMb(containerInfo, fallbackMemoryMb);
    snapshots.push({
      containerId: containerInfo.Id,
      runId,
      state: containerInfo.State ?? 'unknown',
      memoryMb,
      ...(containerInfo.Labels?.['crawlee-cloud.runner-id']
        ? { runnerId: containerInfo.Labels['crawlee-cloud.runner-id'] }
        : {}),
    });
  }

  for (const cachedId of containerMemoryCache.keys()) {
    if (!liveIds.has(cachedId)) containerMemoryCache.delete(cachedId);
  }

  return snapshots;
}

/**
 * Snapshot of all live actor containers (running, created, restarting) on this
 * Docker host, keyed by runId with their effective memory limit in MB.
 *
 * Uses the `crawlee-cloud.memory-mb` label stamped at container creation so
 * the common path is ONE listContainers() call with zero per-container inspect
 * calls. For older containers without that label, falls back to a cached
 * inspect() of HostConfig.Memory (and finally `fallbackMemoryMb`).
 */
export async function getHostActorContainerOccupancy(
  fallbackMemoryMb: number = config.defaultMemoryMb
): Promise<Map<string, number>> {
  const containers = await docker.listContainers({
    all: true,
    filters: {
      label: ['crawlee-cloud.run-id'],
      status: ['running', 'created', 'restarting'],
    },
  });

  const liveIds = new Set<string>();
  const occupancy = new Map<string, number>();

  for (const containerInfo of containers) {
    liveIds.add(containerInfo.Id);
    const runId = containerInfo.Labels?.['crawlee-cloud.run-id'];
    if (!runId) continue;

    const memMb = await resolveContainerMemoryMb(containerInfo, fallbackMemoryMb);
    const prev = occupancy.get(runId);
    occupancy.set(runId, prev === undefined ? memMb : Math.max(prev, memMb));
  }

  for (const cachedId of containerMemoryCache.keys()) {
    if (!liveIds.has(cachedId)) containerMemoryCache.delete(cachedId);
  }

  return occupancy;
}

/**
 * Stop a specific run's container.
 *
 * Lists with `all: true`: without it, a container that exists but is not
 * yet running (created, start() pending — the abort-vs-start race) is
 * invisible and the abort is silently lost. Running containers get a
 * graceful stop (SIGTERM, 10s); non-running ones are force-removed —
 * stop() on a created container errors, and there is no process to let
 * exit gracefully anyway.
 */
export async function stopRun(runId: string): Promise<void> {
  const containers = await docker.listContainers({
    all: true,
    filters: {
      label: [`crawlee-cloud.run-id=${runId}`],
    },
  });

  for (const containerInfo of containers) {
    const container = docker.getContainer(containerInfo.Id);
    if (containerInfo.State === 'running') {
      await container.stop({ t: 10 });
      console.log(`Stopped container ${containerInfo.Id} for run ${runId}`);
    } else {
      await container.remove({ force: true });
      console.log(
        `Removed non-running container ${containerInfo.Id} (${containerInfo.State}) for run ${runId}`
      );
    }
  }
}
