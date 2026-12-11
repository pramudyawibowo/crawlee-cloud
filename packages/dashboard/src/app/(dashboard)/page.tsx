'use client';

import { formatRelativeTime, getServerNowMs } from '@/lib/server-clock';
import { formatDateTime, formatHourWindow } from '@/lib/timezone';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, BarChart3, Hammer, ListChecks, Plus, Webhook, Zap } from 'lucide-react';
import { AppLink } from '@/components/app-link';
import { StatusChip } from '@/components/ui/badge';
import { TableSkeleton } from '@/components/ui/skeleton';
import type { Actor, ActorAnalyticsItem, Run, RunsHistogramBucket } from '@/lib/api';
import {
  getActorAnalytics,
  getActors,
  getDashboardStats,
  getRuns,
  getRunsHistogram,
} from '@/lib/api';
import { FETCH_ALL_LIMIT } from '@/lib/constants';
import { prefixPath } from '@/lib/path-prefix';
import { cn, formatBytes } from '@/lib/utils';
import { useToast } from '@/components/ui/toast';

type Stats = Awaited<ReturnType<typeof getDashboardStats>>;

export default function ConsolePage() {
  const router = useRouter();
  const toast = useToast();
  const lastRefreshError = useRef<string | null>(null);
  const lastActorsError = useRef<string | null>(null);
  const lastHistogramError = useRef<string | null>(null);
  const [stats, setStats] = useState<Stats>({
    totalRuns: 0,
    activeActors: 0,
    totalDatasets: 0,
    successRate: 0,
    runningCount: 0,
    failedLast24h: 0,
    bandwidthLast24hBytes: 0,
    totalBandwidthBytes: 0,
  });
  const [runs, setRuns] = useState<Run[]>([]);
  // Actor lookup so we can show names instead of opaque IDs in the feed.
  const [actorsById, setActorsById] = useState<Record<string, Actor>>({});
  // Pre-seed 24 zero buckets so the chart renders its frame on first paint
  // (before the server fetch lands) instead of flashing as an empty box.
  // Snap the seed to the hour boundary — the server returns hour-truncated
  // ISO strings, and React keys off `hour`. Sub-hour skew here would force
  // a full bar remount the first time the server response lands.
  const [histogramBuckets, setHistogramBuckets] = useState<RunsHistogramBucket[]>(() => {
    const now = new Date();
    now.setMinutes(0, 0, 0);
    const base = now.getTime();
    return Array.from({ length: 24 }, (_, i) => ({
      hour: new Date(base - (23 - i) * 3600_000).toISOString(),
      total: 0,
      failed: 0,
    }));
  });
  const [hoveredBucketIdx, setHoveredBucketIdx] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [analyticsDays, setAnalyticsDays] = useState<1 | 7 | 30>(7);
  const [actorAnalytics, setActorAnalytics] = useState<ActorAnalyticsItem[]>([]);
  const [analyticsLoading, setAnalyticsLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        // Critical promises (stats, runs) bubble through to the catch below;
        // ancillary ones (actors, histogram) resolve to null on failure so a
        // single 5xx can't blank the whole dashboard during 10s polling.
        // Histogram returning null preserves the previous buckets, avoiding
        // chart flicker on transient errors.
        const [s, r, a, h] = await Promise.all([
          getDashboardStats(),
          getRuns(),
          getActors({ limit: FETCH_ALL_LIMIT }).catch((err: unknown) => {
            const message = err instanceof Error ? err.message : 'Actor query failed';
            if (lastActorsError.current !== message) {
              lastActorsError.current = message;
              toast.error('Could not load actors', { description: message });
            }
            return null;
          }),
          getRunsHistogram(24).catch((err: unknown) => {
            const message = err instanceof Error ? err.message : 'Histogram query failed';
            if (lastHistogramError.current !== message) {
              lastHistogramError.current = message;
              toast.error('Could not load run chart', { description: message });
            }
            return null;
          }),
        ]);
        if (!alive) return;
        setStats(s);
        setRuns(r);
        lastRefreshError.current = null;
        if (a) lastActorsError.current = null;
        if (h) {
          lastHistogramError.current = null;
          setHistogramBuckets(h.buckets);
        }
        if (a) {
          const map: Record<string, Actor> = {};
          a.items.forEach((x) => (map[x.id] = x));
          setActorsById(map);
        }
      } catch (err) {
        console.error('dashboard refresh failed', err);
        const message = err instanceof Error ? err.message : 'Could not load dashboard data';
        if (lastRefreshError.current !== message) {
          lastRefreshError.current = message;
          toast.error('Dashboard refresh failed', { description: message });
        }
      } finally {
        if (alive) setLoading(false);
      }
    }
    void load();
    const id = setInterval(() => void load(), 10_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [toast]);

  useEffect(() => {
    let alive = true;
    setAnalyticsLoading(true);
    async function loadAnalytics() {
      try {
        const res = await getActorAnalytics(analyticsDays, 10);
        if (alive) setActorAnalytics(res.items);
      } catch (err) {
        console.warn('actor analytics refresh failed', err);
      } finally {
        if (alive) setAnalyticsLoading(false);
      }
    }
    void loadAnalytics();
    const id = setInterval(() => void loadAnalytics(), 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [analyticsDays]);

  /*
    Hourly histogram comes pre-bucketed from the server, so the client only
    computes the max for bar scaling. This stays correct past 50 runs/24h —
    the client-side aggregation it replaced was capped at the 50-run page size.
  */
  const histogram = useMemo(() => {
    const max = Math.max(1, ...histogramBuckets.map((b) => b.total));
    return { buckets: histogramBuckets, max };
  }, [histogramBuckets]);

  const hoveredBucket =
    hoveredBucketIdx !== null ? (histogram.buckets[hoveredBucketIdx] ?? null) : null;

  const recent = runs.slice(0, 8);

  return (
    <div className="space-y-8">
      {/* Page header */}
      <div className="flex flex-wrap items-end justify-between gap-6 pb-4 border-b border-border">
        <div>
          <p className="eyebrow mb-2">CONSOLE · OVERVIEW</p>
          <h1 className="text-[28px] leading-none font-medium tracking-tight">
            Operator dashboard
          </h1>
          <p className="text-muted-foreground mt-2 text-[13px]">
            Live state of the Crawlee Cloud cluster — runs, builds, and integrations.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <AppLink
            href="/actors/new"
            className="inline-flex items-center gap-1.5 px-3 h-8 text-[12px] font-mono uppercase tracking-wider border border-border hover:border-signal/50 hover:text-signal transition-colors rounded-sm"
          >
            <Plus className="h-3.5 w-3.5" /> New actor
          </AppLink>
          <AppLink
            href="/runs/new"
            className="inline-flex items-center gap-1.5 px-3 h-8 text-[12px] font-mono uppercase tracking-wider bg-signal text-background hover:brightness-110 rounded-sm"
          >
            <Zap className="h-3.5 w-3.5" /> Start run
          </AppLink>
        </div>
      </div>

      {/* Stat strip — six tiles, monospaced numbers, corner brackets */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-px bg-border border border-border rounded-md overflow-hidden">
        <Stat label="Actors" value={stats.activeActors} loading={loading} />
        <Stat label="Runs · total" value={stats.totalRuns} loading={loading} />
        <Stat
          label="Running now"
          value={stats.runningCount}
          loading={loading}
          tone={stats.runningCount > 0 ? 'signal' : undefined}
          live={stats.runningCount > 0}
        />
        <Stat
          label="Success · all-time"
          value={stats.totalRuns ? `${stats.successRate}%` : '—'}
          loading={loading}
          tone={
            stats.totalRuns === 0
              ? undefined
              : stats.successRate >= 90
                ? 'ok'
                : stats.successRate >= 70
                  ? 'warn'
                  : 'fail'
          }
        />
        <Stat
          label="Failed · 24h"
          value={stats.failedLast24h}
          loading={loading}
          tone={stats.failedLast24h > 0 ? 'fail' : undefined}
        />
        <Stat label="Datasets" value={stats.totalDatasets} loading={loading} />
      </div>

      {/* Histogram + recent runs side-by-side */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <section className="panel p-5 lg:col-span-2">
          <header className="flex items-end justify-between mb-5">
            <div>
              <p className="eyebrow">RUNS · LAST 24H</p>
              <h2 className="text-base mt-1">Hourly throughput</h2>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-3 font-mono text-[10px] tracking-widest text-muted-foreground">
              <span
                className="px-2 py-0.5 rounded-xs border border-border bg-secondary/50 text-foreground tnum"
                title={`All-time measured bandwidth: ${formatBytes(stats.totalBandwidthBytes)}`}
              >
                BW 24H: {loading ? '…' : formatBytes(stats.bandwidthLast24hBytes)}
              </span>
              <span className="flex items-center gap-1.5">
                {/* Legend matches the bars below — bg-ok for the
                    non-failed portion, bg-fail for the overlaid
                    failed portion. Using --ok (green) instead of
                    --signal (brand orange) so the chart reads as
                    "good vs bad", not "brand-accent vs warning". */}
                <span className="inline-block w-2 h-2 rounded-sm bg-ok" /> OK
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-2 h-2 rounded-sm bg-fail" /> FAIL
              </span>
            </div>
          </header>

          <div className="relative" onMouseLeave={() => setHoveredBucketIdx(null)}>
            {hoveredBucket && hoveredBucketIdx !== null && (
              <div
                style={{
                  left: `${Math.min(
                    82,
                    Math.max(18, ((hoveredBucketIdx + 0.5) / histogram.buckets.length) * 100)
                  )}%`,
                }}
                className="pointer-events-none absolute -top-2 -translate-x-1/2 -translate-y-full z-20 min-w-[184px] rounded-sm border border-border bg-card/95 backdrop-blur px-3 py-2 shadow-lg font-mono text-[11px]"
              >
                <div className="flex items-center justify-between gap-3 text-[10px] tracking-wider pb-1 border-b border-border/70">
                  <span className="text-foreground">{formatBucketWindow(hoveredBucket.hour)}</span>
                  <span className="text-muted-foreground">
                    {formatBucketHour(hoveredBucket.hour)}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center justify-between gap-3 tnum">
                  <span className="text-muted-foreground">Total</span>
                  <span className="text-foreground font-medium">
                    {hoveredBucket.total.toLocaleString()}
                  </span>
                </div>
                {hoveredBucket.total > 0 ? (
                  <>
                    <div className="mt-0.5 flex items-center justify-between gap-3 tnum">
                      <span className="text-ok">OK</span>
                      <span className="text-ok">
                        {(hoveredBucket.total - hoveredBucket.failed).toLocaleString()}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between gap-3 tnum">
                      <span className="text-fail">Failed</span>
                      <span className="text-fail">{hoveredBucket.failed.toLocaleString()}</span>
                    </div>
                    <div className="mt-1 pt-1 border-t border-border/60 flex items-center justify-between gap-3 text-[10px]">
                      <span className="text-muted-foreground tnum">
                        {Math.round(
                          ((hoveredBucket.total - hoveredBucket.failed) / hoveredBucket.total) * 100
                        )}
                        % ok
                      </span>
                      <span className="text-signal">click → runs</span>
                    </div>
                  </>
                ) : (
                  <p className="mt-1 text-[10px] text-muted-foreground">No runs in this hour</p>
                )}
              </div>
            )}

            <div className="h-32 flex items-end gap-[3px]">
              {histogram.buckets.map((b, idx) => {
                const h =
                  b.total === 0 ? 2 : Math.max(2, Math.round((b.total / histogram.max) * 100));
                const failedH = b.total === 0 ? 0 : Math.round((b.failed / b.total) * 100);
                const isHovered = hoveredBucketIdx === idx;
                return (
                  <button
                    key={b.hour}
                    type="button"
                    aria-label={`${formatBucketWindow(b.hour)}: ${b.total} runs, ${b.failed} failed`}
                    onMouseEnter={() => setHoveredBucketIdx(idx)}
                    onFocus={() => setHoveredBucketIdx(idx)}
                    onBlur={() => setHoveredBucketIdx((cur) => (cur === idx ? null : cur))}
                    onClick={() => {
                      if (b.total === 0) return;
                      const dest =
                        b.failed > 0 && b.failed === b.total ? '/runs?status=failed' : '/runs';
                      router.push(prefixPath(dest));
                    }}
                    className={cn(
                      'flex-1 h-full flex flex-col-reverse min-w-0 group focus:outline-none',
                      b.total > 0 ? 'cursor-pointer' : 'cursor-default'
                    )}
                  >
                    <div
                      style={{ height: `${h}%` }}
                      className={cn(
                        'transition-colors relative w-full',
                        isHovered
                          ? 'bg-ok/65 ring-1 ring-signal/40'
                          : 'bg-ok/30 group-hover:bg-ok/60'
                      )}
                    >
                      {failedH > 0 && (
                        <div
                          style={{ height: `${failedH}%` }}
                          className="absolute inset-x-0 top-0 bg-fail/75"
                        />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex justify-between mt-2 font-mono text-[9px] tracking-wider text-muted-foreground">
            <span>−24H</span>
            <span>−18H</span>
            <span>−12H</span>
            <span>−6H</span>
            <span>NOW</span>
          </div>
        </section>

        {/* Quick actions panel */}
        <section className="panel p-5">
          <p className="eyebrow mb-4">QUICK · ACTIONS</p>
          <ul className="space-y-1.5">
            <QuickAction href="/actors/new" icon={Plus} label="New actor" hint="define & deploy" />
            <QuickAction
              href="/tasks"
              icon={ListChecks}
              label="Actor tasks"
              hint="saved input presets"
            />
            <QuickAction href="/builds" icon={Hammer} label="Recent builds" hint="image · digest" />
            <QuickAction
              href="/webhooks"
              icon={Webhook}
              label="Manage webhooks"
              hint="event delivery"
            />
            <QuickAction
              href="/datasets"
              icon={ArrowUpRight}
              label="Browse datasets"
              hint="output records"
            />
          </ul>
        </section>
      </div>

      {/* Per-Actor Analytics */}
      <section className="panel">
        <header className="flex flex-wrap items-end justify-between gap-4 px-5 py-4 border-b border-border">
          <div>
            <p className="eyebrow inline-flex items-center gap-1.5">
              <BarChart3 className="h-3 w-3 text-signal" /> ANALYTICS · PER-ACTOR
            </p>
            <h2 className="text-base mt-1">Actor performance &amp; resource breakdown</h2>
          </div>
          <div className="flex items-center gap-1 font-mono text-[10px]">
            {([1, 7, 30] as const).map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setAnalyticsDays(d)}
                className={cn(
                  'px-2 py-1 rounded-sm border tracking-wider transition-colors',
                  analyticsDays === d
                    ? 'border-signal/60 bg-signal/15 text-signal'
                    : 'border-border text-muted-foreground hover:text-foreground'
                )}
              >
                {d === 1 ? '24H' : `${d}D`}
              </button>
            ))}
          </div>
        </header>

        {analyticsLoading && actorAnalytics.length === 0 ? (
          <TableSkeleton rows={4} cols={8} />
        ) : actorAnalytics.length === 0 ? (
          <div className="grid-bg p-10 text-center">
            <p className="font-mono text-[11px] tracking-wider text-muted-foreground">
              [ NO RUNS IN LAST {analyticsDays === 1 ? '24H' : `${analyticsDays} DAYS`} ]
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-left font-mono text-[10px] tracking-widest text-muted-foreground uppercase border-b border-border">
                  <th className="px-5 py-2 font-normal">Actor</th>
                  <th className="px-4 py-2 font-normal text-right">Runs</th>
                  <th className="px-4 py-2 font-normal">Success rate</th>
                  <th className="px-4 py-2 font-normal text-right">Avg duration</th>
                  <th className="px-4 py-2 font-normal text-right">Peak RAM</th>
                  <th className="px-4 py-2 font-normal text-right">Bandwidth</th>
                  <th className="px-4 py-2 font-normal text-right">Items</th>
                  <th className="px-5 py-2 font-normal text-right">Est. Apify cost</th>
                </tr>
              </thead>
              <tbody>
                {actorAnalytics.map((item) => {
                  const rate = item.successRatePct;
                  const rateTone =
                    rate === null
                      ? 'text-muted-foreground'
                      : rate >= 90
                        ? 'text-ok'
                        : rate >= 70
                          ? 'text-warn'
                          : 'text-fail';
                  const barTone =
                    rate === null
                      ? 'bg-muted-foreground/30'
                      : rate >= 90
                        ? 'bg-ok'
                        : rate >= 70
                          ? 'bg-warn'
                          : 'bg-fail';
                  return (
                    <tr
                      key={item.actorId}
                      className="border-b border-border/60 last:border-0 hover:bg-secondary/40 transition-colors"
                    >
                      <td className="px-5 py-3">
                        {item.actorName ? (
                          <AppLink
                            href={`/actors/${item.actorName}`}
                            className="text-foreground hover:text-signal font-medium"
                          >
                            {item.actorTitle || item.actorName}
                          </AppLink>
                        ) : (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {item.actorId.slice(0, 12)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-[12px] tnum text-right whitespace-nowrap">
                        <span className="text-foreground">{item.totalRuns}</span>
                        {item.failedRuns > 0 && (
                          <span className="ml-1.5 text-[10px] text-fail">
                            ({item.failedRuns} fail)
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2 min-w-[110px]">
                          <div className="w-16 h-1.5 bg-secondary rounded-full overflow-hidden">
                            <div
                              className={cn('h-full rounded-full', barTone)}
                              style={{
                                width: `${rate !== null ? Math.max(2, Math.min(100, rate)) : 0}%`,
                              }}
                            />
                          </div>
                          <span className={cn('font-mono text-[11px] tnum', rateTone)}>
                            {rate !== null ? `${rate.toFixed(1)}%` : '—'}
                          </span>
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-muted-foreground tnum text-right whitespace-nowrap">
                        {formatDurationSecs(item.avgDurationSecs)}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-muted-foreground tnum text-right whitespace-nowrap">
                        {item.maxPeakMemoryMb !== null
                          ? `${item.avgPeakMemoryMb ?? item.maxPeakMemoryMb} / ${item.maxPeakMemoryMb} MB`
                          : '—'}
                      </td>
                      <td
                        className="px-4 py-3 font-mono text-[11px] text-foreground tnum text-right whitespace-nowrap"
                        title={
                          (item.totalBandwidthBytes ?? 0) > 0
                            ? `↓ ${formatBytes(item.totalRxBytes ?? 0)} · ↑ ${formatBytes(item.totalTxBytes ?? 0)}`
                            : undefined
                        }
                      >
                        {(item.totalBandwidthBytes ?? 0) > 0 ? (
                          formatBytes(item.totalBandwidthBytes)
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-foreground tnum text-right whitespace-nowrap">
                        {item.totalItems.toLocaleString()}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] text-muted-foreground tnum text-right whitespace-nowrap">
                        ${item.estimatedApifyCostUsd.toFixed(4)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Recent runs table */}
      <section className="panel">
        <header className="flex items-end justify-between px-5 py-4 border-b border-border">
          <div>
            <p className="eyebrow">FEED · RUNS</p>
            <h2 className="text-base mt-1">Recent activity</h2>
          </div>
          <AppLink
            href="/runs"
            className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground hover:text-foreground transition-colors"
          >
            view all →
          </AppLink>
        </header>

        {loading && recent.length === 0 ? (
          <TableSkeleton rows={5} cols={4} />
        ) : recent.length === 0 ? (
          <div className="grid-bg p-12 text-center">
            <p className="font-mono text-[11px] tracking-wider text-muted-foreground">
              [ NO RUNS YET ]
            </p>
            <p className="text-sm text-muted-foreground mt-2">
              Start a run from an actor page or via{' '}
              <code className="font-mono text-foreground">crc run</code>.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-left font-mono text-[10px] tracking-widest text-muted-foreground uppercase border-b border-border">
                  <th className="px-5 py-2 font-normal">Run ID</th>
                  <th className="px-5 py-2 font-normal">Actor</th>
                  <th className="px-5 py-2 font-normal">Status</th>
                  <th className="px-5 py-2 font-normal text-right">Started</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((run) => (
                  <tr
                    key={run.id}
                    className="border-b border-border/60 last:border-0 hover:bg-secondary/40 transition-colors"
                  >
                    <td className="px-5 py-3 font-mono whitespace-nowrap">
                      <AppLink
                        href={`/runs/${run.id}`}
                        className="text-foreground hover:text-signal transition-colors"
                      >
                        {run.id.slice(0, 12)}
                      </AppLink>
                    </td>
                    <td className="px-5 py-3 whitespace-nowrap">
                      {(() => {
                        const actor = actorsById[run.actId];
                        return actor ? (
                          <AppLink
                            href={`/actors/${actor.name}`}
                            className="text-foreground hover:text-signal text-[13px]"
                          >
                            {actor.title || actor.name}
                          </AppLink>
                        ) : run.actId ? (
                          <AppLink
                            href={`/actors/${run.actId}`}
                            className="text-muted-foreground hover:text-foreground font-mono text-[12px]"
                          >
                            {run.actId.slice(0, 12)}
                          </AppLink>
                        ) : (
                          <span className="text-muted-foreground/50 italic text-[12px]">
                            deleted actor
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-5 py-3 whitespace-nowrap">
                      <StatusChip status={run.status} />
                    </td>
                    <td
                      className="px-5 py-3 font-mono text-[11px] text-muted-foreground tnum text-right whitespace-nowrap"
                      title={
                        run.startedAt && run.status !== 'READY'
                          ? formatDateTime(run.startedAt)
                          : run.status === 'READY'
                            ? `queued · created ${formatDateTime(run.createdAt)}`
                            : `never started · created ${formatDateTime(run.createdAt)}`
                      }
                    >
                      {run.startedAt && run.status !== 'READY' ? (
                        formatRelativeTime(run.startedAt)
                      ) : run.status === 'READY' ? (
                        <span>queued</span>
                      ) : (
                        <span className="text-muted-foreground/40">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Stat({
  label,
  value,
  loading,
  tone,
  live,
}: {
  label: string;
  value: number | string;
  loading: boolean;
  // `ok` (semantic green) for healthy success-state values; `signal`
  // (brand orange) for "this is happening right now" indicators.
  // See globals.css: --ok is a separate token from --signal so success
  // colour doesn't collide with the brand accent on tiles like
  // SUCCESS · ALL-TIME at >=90%.
  tone?: 'ok' | 'signal' | 'warn' | 'fail';
  live?: boolean;
}) {
  const toneClass =
    tone === 'ok'
      ? 'text-ok'
      : tone === 'signal'
        ? 'text-signal'
        : tone === 'warn'
          ? 'text-warn'
          : tone === 'fail'
            ? 'text-fail'
            : 'text-foreground';
  return (
    <div className="bg-card px-5 py-4 relative">
      <div className="flex items-center justify-between mb-2">
        <span className="eyebrow">{label}</span>
        {live && <span className="live-dot" />}
      </div>
      <div className={cn('text-2xl font-mono tnum tracking-tight leading-none', toneClass)}>
        {loading ? <span className="text-muted-foreground/40">…</span> : value}
      </div>
    </div>
  );
}

function QuickAction({
  href,
  icon: Icon,
  label,
  hint,
}: {
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  hint: string;
}) {
  return (
    <li>
      <AppLink
        href={href}
        className="group flex items-center gap-3 px-3 py-2.5 border border-transparent hover:border-border hover:bg-secondary/40 rounded-sm transition-colors"
      >
        <Icon className="h-3.5 w-3.5 text-muted-foreground group-hover:text-signal" />
        <div className="flex-1 min-w-0">
          <p className="text-[13px] text-foreground leading-none">{label}</p>
          <p className="font-mono text-[10px] text-muted-foreground tracking-wider mt-1 leading-none">
            {hint}
          </p>
        </div>
        <span className="font-mono text-[10px] text-muted-foreground/60 group-hover:text-foreground">
          →
        </span>
      </AppLink>
    </li>
  );
}

function formatBucketHour(iso: string): string {
  const d = new Date(iso);
  // Floor (not round) — buckets are hour-aligned, so a label flip should
  // happen at the next hour boundary, not at the 30-min mark.
  const hours = Math.floor((getServerNowMs() - d.getTime()) / 3600_000);
  if (hours <= 0) return 'this hour';
  if (hours === 1) return '1h ago';
  return `${hours}h ago`;
}

function formatBucketWindow(iso: string): string {
  return formatHourWindow(iso);
}

function formatDurationSecs(secs: number | null): string {
  if (secs === null || !Number.isFinite(secs)) return '—';
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
