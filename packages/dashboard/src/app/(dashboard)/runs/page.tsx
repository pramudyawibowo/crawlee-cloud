'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Ban,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Database,
  Loader2,
  Play,
  RotateCcw,
  RotateCw,
  Search,
  X,
} from 'lucide-react';
import { AppLink } from '@/components/app-link';
import { StatusChip } from '@/components/ui/badge';
import { CopyButton } from '@/components/ui/copy-button';
import { TableSkeleton } from '@/components/ui/skeleton';
import type { ActiveRunsByActor, Actor, Run, RunSortBy } from '@/lib/api';
import {
  abortAllRuns,
  abortRun,
  getActiveRunsByActor,
  getActors,
  getRunCosts,
  listRuns,
  rerunRun,
  type RunCostSummary,
} from '@/lib/api';
import { isUnpricedRunner, money } from '@/lib/cost-share';
import { FETCH_ALL_LIMIT, PAGE_SIZE } from '@/lib/constants';
import { RERUNNABLE, bulkRerunTargets } from '@/lib/rerun-targets';
import {
  TIME_RANGE_OPTIONS,
  isValidIsoDatetime,
  isoToLocalInput,
  localInputToIso,
  parseTimeRangePreset,
  resolveTimeBounds,
  type TimeRangePreset,
} from '@/lib/run-time-filter';
import { formatRelativeTime, formatRunDuration, getServerNowMs } from '@/lib/server-clock';
import { formatDateTime, getTimeZoneLabel } from '@/lib/timezone';
import { useDebouncedSearch } from '@/lib/use-debounced-search';
import { cn, formatBytes } from '@/lib/utils';
import { useConfirm } from '@/components/ui/confirm';
import { useToast } from '@/components/ui/toast';

/*
  Server-paginated runs triage.

  At the platform's target scale (~280 runs/day × N users), the runs table
  grows fast enough that client-side fetch-everything-then-filter would lie
  to the operator about what they're seeing past the first page. So:

    - status, actor & time filter → server-side (indexed, returns real total)
    - pagination (prev/next)      → server-side (offset + limit)
    - search box                  → server-side (?q=, debounced, URL-synced)
                                    across run ID, actor ID, actor name/title
    - status counts               → one COUNT query per group, in parallel

  The page header always surfaces "showing X–Y of Z" so a half-loaded view
  can't be mistaken for "all the data".
*/

type StatusGroup = 'all' | 'queued' | 'running' | 'succeeded' | 'failed' | 'aborted';

const VALID_STATUS_GROUPS = new Set<StatusGroup>([
  'all',
  'queued',
  'running',
  'succeeded',
  'failed',
  'aborted',
]);

function parseStatusGroup(raw: string | null): StatusGroup {
  if (raw && VALID_STATUS_GROUPS.has(raw as StatusGroup)) {
    return raw as StatusGroup;
  }
  return 'all';
}

const STATUS_GROUPS: Record<Exclude<StatusGroup, 'all'>, Run['status'][]> = {
  queued: ['READY'],
  running: ['RUNNING'],
  succeeded: ['SUCCEEDED'],
  failed: ['FAILED', 'TIMED-OUT'],
  aborted: ['ABORTING', 'ABORTED'],
};

type SortDirection = 'asc' | 'desc';

const DEFAULT_SORT_BY: RunSortBy = 'createdAt';
const DEFAULT_SORT_DIR: SortDirection = 'desc';

const VALID_SORT_FIELDS = new Set<RunSortBy>([
  'createdAt',
  'startedAt',
  'id',
  'actor',
  'status',
  'duration',
  'ram',
  'bandwidth',
  'items',
]);

/** Text columns default to ascending (A→Z); numeric/time columns default to descending (newest/largest first). */
const TEXT_SORT_FIELDS = new Set<RunSortBy>(['id', 'actor', 'status']);

function parseSortBy(raw: string | null): RunSortBy {
  if (raw && VALID_SORT_FIELDS.has(raw as RunSortBy)) {
    return raw as RunSortBy;
  }
  return DEFAULT_SORT_BY;
}

function parseSortDir(raw: string | null): SortDirection {
  return raw === 'asc' ? 'asc' : DEFAULT_SORT_DIR;
}

/**
 * Auto-refresh cadence for the runs grid. 5s is the operator-feel sweet
 * spot — fast enough that READY→RUNNING→SUCCEEDED transitions show up
 * within a glance, slow enough that a 5-operator team doesn't bury the
 * runs endpoint. Matches the cadence used on the dashboard home and
 * runners pages (POLL_RUNNERS_MS etc.).
 */
const POLL_RUNS_MS = 5_000;

/** Statuses whose cost is computable — mirrors the /costs endpoint filter. */
const COST_TERMINAL = new Set<Run['status']>(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED']);
/** Statuses that can be aborted from the dashboard (both queued and running). */
const ABORTABLE = new Set<Run['status']>(['READY', 'RUNNING']);

// RERUNNABLE / bulkRerunTargets live in @/lib/rerun-targets: the chain
// collapsing they implement is what keeps the operator from being shown
// a 409 as a failed rerun, and a page component can't be unit-tested.

/**
 * Your-cost cell. A self-hosted runner has no price, so it is labelled
 * rather than shown as $0; "—" covers running, not-yet-loaded and
 * never-recorded alike — the detail page's cost card explains which.
 */
function CostCell({ cost }: { cost: RunCostSummary | null | undefined }) {
  if (cost?.yourCostUsd != null) return <>{money(cost.yourCostUsd)}</>;
  // Past the line above the cost is null, so no runner price was recorded.
  if (cost && isUnpricedRunner(cost.runnerProvider, null)) {
    return <span className="text-muted-foreground">self-hosted</span>;
  }
  return <span className="text-muted-foreground/40">—</span>;
}

function AbortMenuItem({
  label,
  running,
  queued,
  onSelect,
}: {
  label: string;
  running: number;
  queued: number;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onSelect}
      className="w-full px-3 py-2 flex items-center justify-between gap-3 text-left text-[12px] font-mono hover:bg-fail/10 hover:text-fail"
    >
      <span className="truncate">{label}</span>
      <span className="shrink-0 text-[11px] text-muted-foreground">
        {running} running · {queued} queued
      </span>
    </button>
  );
}

function SortableHeader({
  label,
  column,
  activeColumn,
  direction,
  align = 'left',
  onSort,
}: {
  label: string;
  column: RunSortBy;
  activeColumn: RunSortBy;
  direction: SortDirection;
  align?: 'left' | 'right';
  onSort: (column: RunSortBy) => void;
}) {
  const isActive =
    column === 'createdAt'
      ? activeColumn === 'createdAt' || activeColumn === 'startedAt'
      : activeColumn === column;
  const Icon = isActive ? (direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <th
      aria-sort={isActive ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={cn('px-5 py-2 font-normal whitespace-nowrap', align === 'right' && 'text-right')}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          'group inline-flex items-center gap-1 uppercase tracking-widest transition-colors hover:text-foreground',
          align === 'right' && 'justify-end',
          isActive && 'text-foreground'
        )}
      >
        <span>{label}</span>
        <Icon
          className={cn(
            'h-3 w-3 shrink-0 transition-opacity',
            isActive ? 'text-signal opacity-100' : 'opacity-35 group-hover:opacity-80'
          )}
        />
      </button>
    </th>
  );
}

function RunsPageContent() {
  const toast = useToast();
  const confirm = useConfirm();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // URL-synced filters so operators can share/bookmark filtered views
  // (e.g. `/runs?status=failed&actorId=abc123&range=24h`) and navigate back cleanly.
  const statusFilter = parseStatusGroup(searchParams.get('status'));
  const actorFilter = searchParams.get('actorId') ?? '';
  const searchQuery = (searchParams.get('q') ?? '').trim();
  const sortBy = parseSortBy(searchParams.get('sortBy'));
  const sortDir = parseSortDir(searchParams.get('sortDir'));
  const rawSince = searchParams.get('since');
  const rawUntil = searchParams.get('until');
  const customSince = isValidIsoDatetime(rawSince) ? rawSince : '';
  const customUntil = isValidIsoDatetime(rawUntil) ? rawUntil : '';
  const timeRange = parseTimeRangePreset(
    searchParams.get('range'),
    Boolean(customSince || customUntil)
  );
  const isCustomRangeInvalid =
    timeRange === 'custom' &&
    Boolean(customSince) &&
    Boolean(customUntil) &&
    +new Date(customSince) > +new Date(customUntil);

  const [items, setItems] = useState<Run[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [counts, setCounts] = useState<Record<StatusGroup, number>>({
    all: 0,
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    aborted: 0,
  });
  const [actors, setActors] = useState<Record<string, Actor>>({});
  const [loading, setLoading] = useState(true);
  const [costs, setCosts] = useState<Record<string, RunCostSummary | null>>({});
  // Rerun bookkeeping: in-flight ids (spinner + disabled) and ids already
  // rerun this session (the origin row STAYS terminal after a rerun —
  // without the mark, nothing on the row would show it was handled).
  const [rerunningIds, setRerunningIds] = useState<Set<string>>(new Set());
  const [rerunDoneIds, setRerunDoneIds] = useState<Set<string>>(new Set());
  // Bulk rerun progress; null = idle. Drives the header button's label.
  const [bulkRerun, setBulkRerun] = useState<{ done: number; total: number } | null>(null);
  const [abortingAll, setAbortingAll] = useState(false);
  const [activeByActor, setActiveByActor] = useState<ActiveRunsByActor[]>([]);
  const [abortMenuOpen, setAbortMenuOpen] = useState(false);
  const abortMenuRef = useRef<HTMLDivElement>(null);
  const [abortingIds, setAbortingIds] = useState<Set<string>>(new Set());
  // Server-aligned clock: ticks every 1s while any visible run is RUNNING and
  // every 15s when idle so relative timestamps never freeze or skew.
  const [nowMs, setNowMs] = useState(() => getServerNowMs());
  // Monotonic request counters discard stale responses from overlapping polls/filter edits.
  const pageReqIdRef = useRef(0);
  const countsReqIdRef = useRef(0);
  // Ids we've already asked the /costs endpoint about, so the 5s poll only
  // fetches newly-finished runs. A terminal run's cost is a one-shot fetch:
  // it can drift slightly while droplet siblings are still running, but the
  // table is triage — the detail page recomputes fresh on every view.
  const costAskedRef = useRef<Set<string>>(new Set());

  // Runs whose actor was deleted (actorId null) can only be reached via ALL.
  const abortableActors = useMemo(
    () => activeByActor.filter((a): a is ActiveRunsByActor & { actorId: string } => !!a.actorId),
    [activeByActor]
  );
  const activeTotals = useMemo(
    () =>
      activeByActor.reduce(
        (acc, a) => ({ running: acc.running + a.running, queued: acc.queued + a.queued }),
        { running: 0, queued: 0 }
      ),
    [activeByActor]
  );

  function actorLabel(actorId: string) {
    const actor = actors[actorId];
    return actor ? actor.title || actor.name : actorId.slice(0, 12);
  }

  const tzLabel = useMemo(() => getTimeZoneLabel(), []);
  const customFromInput = useMemo(() => isoToLocalInput(customSince), [customSince]);
  const customToInput = useMemo(() => isoToLocalInput(customUntil), [customUntil]);

  const updateFilters = useCallback(
    (patch: {
      status?: StatusGroup;
      actorId?: string;
      q?: string;
      range?: TimeRangePreset;
      since?: string;
      until?: string;
      sortBy?: RunSortBy;
      sortDir?: SortDirection;
    }) => {
      const nextStatus = patch.status ?? statusFilter;
      const nextActorId = patch.actorId ?? actorFilter;
      const nextQ = patch.q !== undefined ? patch.q.trim() : searchQuery;
      const nextRange = patch.range ?? timeRange;
      const nextSince =
        nextRange === 'custom' ? (patch.since !== undefined ? patch.since : customSince) : '';
      const nextUntil =
        nextRange === 'custom' ? (patch.until !== undefined ? patch.until : customUntil) : '';
      const nextSortBy = patch.sortBy ?? sortBy;
      const nextSortDir = patch.sortDir ?? sortDir;

      const params = new URLSearchParams(searchParams.toString());
      if (nextStatus === 'all') params.delete('status');
      else params.set('status', nextStatus);

      if (!nextActorId) params.delete('actorId');
      else params.set('actorId', nextActorId);

      if (!nextQ) params.delete('q');
      else params.set('q', nextQ);

      if (nextRange === 'all') {
        params.delete('range');
        params.delete('since');
        params.delete('until');
      } else {
        params.set('range', nextRange);
        if (nextRange === 'custom') {
          if (nextSince) params.set('since', nextSince);
          else params.delete('since');
          if (nextUntil) params.set('until', nextUntil);
          else params.delete('until');
        } else {
          params.delete('since');
          params.delete('until');
        }
      }

      if (nextSortBy === DEFAULT_SORT_BY && nextSortDir === DEFAULT_SORT_DIR) {
        params.delete('sortBy');
        params.delete('sortDir');
      } else {
        if (nextSortBy === DEFAULT_SORT_BY) params.delete('sortBy');
        else params.set('sortBy', nextSortBy);
        params.set('sortDir', nextSortDir);
      }

      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname);
    },
    [
      statusFilter,
      actorFilter,
      searchQuery,
      timeRange,
      customSince,
      customUntil,
      sortBy,
      sortDir,
      searchParams,
      pathname,
      router,
    ]
  );

  const handleSort = useCallback(
    (column: RunSortBy) => {
      const isActive =
        column === 'createdAt'
          ? sortBy === 'createdAt' || sortBy === 'startedAt'
          : sortBy === column;
      if (isActive) {
        updateFilters({
          sortBy: column,
          sortDir: sortDir === 'desc' ? 'asc' : 'desc',
        });
      } else {
        updateFilters({
          sortBy: column,
          sortDir: TEXT_SORT_FIELDS.has(column) ? 'asc' : 'desc',
        });
      }
    },
    [sortBy, sortDir, updateFilters]
  );

  const commitSearch = useCallback(
    (next: string) => {
      updateFilters({ q: next });
    },
    [updateFilters]
  );
  const [search, setSearch] = useDebouncedSearch(searchQuery, commitSearch);

  /**
   * Fetch the current page.
   *
   * `silent` suppresses the global `loading` flag — used by the 5s
   * auto-refresh interval. Initial mount and filter-change still pass
   * `silent=false` so the operator gets visible feedback on the calls
   * they actually initiated.
   */
  const loadPage = useCallback(
    async (
      group: StatusGroup,
      off: number,
      actorId: string,
      query: string,
      range: TimeRangePreset,
      sinceIso: string,
      untilIso: string,
      sort: RunSortBy,
      dir: SortDirection,
      silent = false
    ) => {
      const reqId = ++pageReqIdRef.current;
      if (range === 'custom' && sinceIso && untilIso && +new Date(sinceIso) > +new Date(untilIso)) {
        if (!silent) {
          setItems([]);
          setTotal(0);
          setOffset(0);
          setLoading(false);
        }
        return;
      }
      if (!silent) setLoading(true);
      const actorParam = actorId || undefined;
      const queryParam = query.trim() || undefined;
      const { since, until } = resolveTimeBounds(range, sinceIso, untilIso);
      try {
        // Multi-status groups (failed, aborted) pass comma-joined statuses in a
        // single request so SQL handles ordering and LIMIT/OFFSET accurately.
        const page = await listRuns({
          status: group === 'all' ? undefined : STATUS_GROUPS[group],
          limit: PAGE_SIZE,
          offset: off,
          actorId: actorParam,
          q: queryParam,
          since,
          until,
          sortBy: sort === DEFAULT_SORT_BY ? undefined : sort,
          desc: dir === 'desc',
        });
        if (reqId !== pageReqIdRef.current) return;
        setItems(page.items);
        setTotal(page.total);
        setOffset(page.offset);
        setNowMs(getServerNowMs());
      } catch (err) {
        if (reqId !== pageReqIdRef.current) return;
        if (!silent) {
          toast.error('Failed to load runs', {
            description: err instanceof Error ? err.message : 'Could not query run history',
          });
        }
      } finally {
        if (reqId === pageReqIdRef.current && !silent) setLoading(false);
      }
    },
    [toast]
  );

  /** One lightweight COUNT request per chip — limit=1 keeps the page payload tiny. */
  const loadCounts = useCallback(
    async (
      actorId: string,
      query: string,
      range: TimeRangePreset,
      sinceIso: string,
      untilIso: string
    ) => {
      const reqId = ++countsReqIdRef.current;
      if (range === 'custom' && sinceIso && untilIso && +new Date(sinceIso) > +new Date(untilIso)) {
        setCounts({ all: 0, queued: 0, running: 0, succeeded: 0, failed: 0, aborted: 0 });
        return;
      }
      const actorParam = actorId || undefined;
      const queryParam = query.trim() || undefined;
      const { since, until } = resolveTimeBounds(range, sinceIso, untilIso);
      const allP = listRuns({ limit: 1, actorId: actorParam, q: queryParam, since, until });
      const groupPs: Array<Promise<{ key: StatusGroup; total: number }>> = (
        Object.entries(STATUS_GROUPS) as Array<[Exclude<StatusGroup, 'all'>, Run['status'][]]>
      ).map(async ([key, statuses]) => {
        const res = await listRuns({
          status: statuses,
          limit: 1,
          actorId: actorParam,
          q: queryParam,
          since,
          until,
        });
        return { key, total: res.total };
      });
      const [all, ...groups] = await Promise.all([allP, ...groupPs]);
      if (reqId !== countsReqIdRef.current) return;
      const next: Record<StatusGroup, number> = {
        all: all.total,
        queued: 0,
        running: 0,
        succeeded: 0,
        failed: 0,
        aborted: 0,
      };
      for (const g of groups) next[g.key] = g.total;
      setCounts(next);
    },
    []
  );

  async function loadActiveByActor() {
    setActiveByActor(await getActiveRunsByActor());
  }

  async function loadActors() {
    const a = await getActors({ limit: FETCH_ALL_LIMIT });
    const map: Record<string, Actor> = {};
    a.items.forEach((x) => (map[x.id] = x));
    setActors(map);
  }

  /**
   * Full refresh: page + status-chip counts + actor metadata.
   */
  async function refresh(silent = false) {
    try {
      await Promise.all([
        loadPage(
          statusFilter,
          offset,
          actorFilter,
          searchQuery,
          timeRange,
          customSince,
          customUntil,
          sortBy,
          sortDir,
          silent
        ),
        loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil),
        loadActors(),
        loadActiveByActor(),
      ]);
    } catch (err) {
      toast.error('Failed to refresh runs', {
        description: err instanceof Error ? err.message : 'Could not query run data',
      });
    }
  }

  /**
   * Live tick used by the 5s auto-refresh interval. Refreshes the visible page,
   * status counts, and active-by-actor badge so transitions stay in sync.
   */
  async function pollTick() {
    await Promise.all([
      loadPage(
        statusFilter,
        offset,
        actorFilter,
        searchQuery,
        timeRange,
        customSince,
        customUntil,
        sortBy,
        sortDir,
        /* silent */ true
      ),
      loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil).catch(() => {}),
      loadActiveByActor().catch(() => {}),
    ]);
  }

  /**
   * Mark a rerun as handled, under BOTH the row's id and its chain key.
   */
  function markRerunDone(run: Run) {
    setRerunDoneIds((prev) => new Set(prev).add(run.id).add(run.originRunId ?? run.id));
  }

  async function handleRerunOne(run: Run) {
    const id = run.id;
    if (bulkRerun !== null || rerunningIds.has(id)) return;
    const ok = await confirm({
      title: 'Rerun this run?',
      description:
        'Starts a NEW run with the same input and settings. This row stays as the failure record.',
      confirmLabel: 'rerun',
    });
    if (!ok) return;
    setRerunningIds((prev) => new Set(prev).add(id));
    try {
      await rerunRun(id);
      markRerunDone(run);
      toast.success('Rerun started');
      await Promise.all([
        loadPage(
          statusFilter,
          offset,
          actorFilter,
          searchQuery,
          timeRange,
          customSince,
          customUntil,
          sortBy,
          sortDir,
          true
        ),
        loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil),
        loadActiveByActor().catch(() => {}),
      ]);
    } catch (err) {
      toast.error('Failed to rerun', { description: (err as Error).message });
    } finally {
      setRerunningIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  async function handleRerunAllFailed() {
    if (bulkRerun !== null || rerunningIds.size > 0) return;
    const targets = bulkRerunTargets(items, rerunDoneIds, rerunningIds);
    if (targets.length === 0) return;
    const ok = await confirm({
      tone: 'warn',
      title: `Rerun ${targets.length} failed run${targets.length === 1 ? '' : 's'}?`,
      description:
        'Each gets a NEW run with its original input and settings. Scoped to the runs visible on this page — other pages are untouched.',
      confirmLabel: `rerun ${targets.length}`,
    });
    if (!ok) return;
    setBulkRerun({ done: 0, total: targets.length });
    const failures: string[] = [];
    for (const run of targets) {
      try {
        await rerunRun(run.id);
        markRerunDone(run);
      } catch {
        failures.push(run.id);
      }
      setBulkRerun((p) => (p ? { ...p, done: p.done + 1 } : p));
    }
    setBulkRerun(null);
    if (failures.length === 0) {
      toast.success(`Started ${targets.length} rerun${targets.length === 1 ? '' : 's'}`);
    } else {
      toast.error(`${failures.length} of ${targets.length} reruns failed`, {
        description: `e.g. ${failures
          .slice(0, 3)
          .map((id) => id.slice(0, 12))
          .join(', ')} — input may be reaped or a rerun of that run is already active.`,
      });
    }
    await Promise.all([
      loadPage(
        statusFilter,
        offset,
        actorFilter,
        searchQuery,
        timeRange,
        customSince,
        customUntil,
        sortBy,
        sortDir,
        true
      ),
      loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil),
      loadActiveByActor().catch(() => {}),
    ]);
  }

  async function handleAbortOne(run: Run) {
    const id = run.id;
    if (abortingAll || abortingIds.has(id)) return;
    const isQueued = run.status === 'READY';
    const ok = await confirm({
      tone: 'warn',
      title: isQueued ? 'Cancel this queued run?' : 'Abort this run?',
      description: isQueued
        ? 'This queued run will be aborted before a runner picks it up.'
        : 'The container will be sent SIGTERM and given a short grace period before being killed. Data already written stays.',
      confirmLabel: 'abort run',
    });
    if (!ok) return;
    setAbortingIds((prev) => new Set(prev).add(id));
    try {
      await abortRun(id);
      toast.success('Run aborted');
      await Promise.all([
        loadPage(
          statusFilter,
          offset,
          actorFilter,
          searchQuery,
          timeRange,
          customSince,
          customUntil,
          sortBy,
          sortDir,
          true
        ),
        loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil),
        loadActiveByActor().catch(() => {}),
      ]);
    } catch (err) {
      toast.error('Failed to abort run', { description: (err as Error).message });
    } finally {
      setAbortingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  /** `target` null = ALL active runs in the workspace, otherwise one actor. */
  async function handleAbortAll(target: ActiveRunsByActor | null) {
    setAbortMenuOpen(false);
    const { running, queued } = target ?? activeTotals;
    const activeTotal = running + queued;
    if (abortingAll || activeTotal === 0) return;
    const parts = [
      running > 0 ? `${running.toLocaleString()} running` : null,
      queued > 0 ? `${queued.toLocaleString()} queued` : null,
    ].filter(Boolean);
    const scopeLabel = target?.actorId
      ? `for actor "${actorLabel(target.actorId)}"`
      : 'in the current workspace';
    const ok = await confirm({
      tone: 'danger',
      title: `Abort all ${activeTotal.toLocaleString()} active run${activeTotal === 1 ? '' : 's'}?`,
      description: `This will abort ${parts.join(' and ')} run${activeTotal === 1 ? '' : 's'} ${scopeLabel}. Running containers will receive SIGTERM; queued runs will be cancelled before starting. Data already written stays.`,
      confirmLabel: `abort all (${activeTotal.toLocaleString()})`,
    });
    if (!ok) return;
    setAbortingAll(true);
    try {
      const res = await abortAllRuns(target?.actorId ? { actorId: target.actorId } : undefined);
      if (res.abortedCount === 0) {
        toast.info('No active runs to abort');
      } else {
        toast.success(`Aborted ${res.abortedCount} run${res.abortedCount === 1 ? '' : 's'}`, {
          description: `${res.abortedRunningCount} running, ${res.abortedQueuedCount} queued`,
        });
      }
      await Promise.all([
        loadPage(
          statusFilter,
          offset,
          actorFilter,
          searchQuery,
          timeRange,
          customSince,
          customUntil,
          sortBy,
          sortDir,
          true
        ),
        loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil),
        loadActiveByActor(),
      ]);
    } catch (err) {
      toast.error('Failed to abort runs', { description: (err as Error).message });
    } finally {
      setAbortingAll(false);
    }
  }

  // Load actor catalog once on mount.
  useEffect(() => {
    let alive = true;
    void getActors({ limit: FETCH_ALL_LIMIT })
      .then((a) => {
        if (!alive) return;
        const map: Record<string, Actor> = {};
        a.items.forEach((x) => (map[x.id] = x));
        setActors(map);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        toast.error('Failed to load actors', {
          description: err instanceof Error ? err.message : 'Could not query actor metadata',
        });
      });
    return () => {
      alive = false;
    };
  }, [toast]);

  useEffect(() => {
    getActiveRunsByActor()
      .then(setActiveByActor)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!abortMenuOpen) return;
    function handleClickOutside(e: MouseEvent) {
      if (abortMenuRef.current && !abortMenuRef.current.contains(e.target as Node)) {
        setAbortMenuOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setAbortMenuOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [abortMenuOpen]);

  // Reload status chip counts whenever actor, search, or time filter changes.
  useEffect(() => {
    let alive = true;
    void Promise.resolve()
      .then(() => loadCounts(actorFilter, searchQuery, timeRange, customSince, customUntil))
      .catch((err: unknown) => {
        if (!alive) return;
        toast.error('Failed to load run counts', {
          description: err instanceof Error ? err.message : 'Could not query run counts',
        });
      });
    return () => {
      alive = false;
    };
  }, [actorFilter, searchQuery, timeRange, customSince, customUntil, loadCounts, toast]);

  // Status, actor, search, or time filter changed (or initial mount): jump to page 0 and refetch.
  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        return loadPage(
          statusFilter,
          0,
          actorFilter,
          searchQuery,
          timeRange,
          customSince,
          customUntil,
          sortBy,
          sortDir
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    statusFilter,
    actorFilter,
    searchQuery,
    timeRange,
    customSince,
    customUntil,
    sortBy,
    sortDir,
    loadPage,
  ]);

  // Live updates: re-fetch the current page every POLL_RUNS_MS via pollTick.
  const pollTickRef = useRef(pollTick);
  useEffect(() => {
    pollTickRef.current = pollTick;
  });
  useEffect(() => {
    const id = setInterval(() => {
      void pollTickRef.current();
    }, POLL_RUNS_MS);
    return () => clearInterval(id);
  }, []);

  // Server-aligned clock ticker: 1s while any visible run is RUNNING (smooth
  // duration ticks), 15s when idle so "Started" relative ages stay fresh.
  const hasRunning = useMemo(() => items.some((r) => r.status === 'RUNNING'), [items]);
  useEffect(() => {
    const intervalMs = hasRunning ? 1_000 : 15_000;
    const id = setInterval(() => setNowMs(getServerNowMs()), intervalMs);
    return () => clearInterval(id);
  }, [hasRunning]);

  // Cost decoration: after every page load / poll tick, batch-fetch costs
  // for visible terminal runs we haven't asked about yet.
  useEffect(() => {
    const wanted = items
      .filter((r) => COST_TERMINAL.has(r.status) && !costAskedRef.current.has(r.id))
      .map((r) => r.id);
    if (wanted.length === 0) return;
    wanted.forEach((id) => costAskedRef.current.add(id));
    getRunCosts(wanted)
      .then((map) => {
        setCosts((prev) => {
          const next = { ...prev };
          for (const id of wanted) next[id] = map[id] ?? null;
          return next;
        });
      })
      .catch(() => {
        wanted.forEach((id) => costAskedRef.current.delete(id));
      });
  }, [items]);

  const sortedActors = useMemo(
    () =>
      Object.values(actors).sort((a, b) => (a.title || a.name).localeCompare(b.title || b.name)),
    [actors]
  );

  const pageStart = total === 0 || items.length === 0 ? 0 : offset + 1;
  const pageEnd = items.length === 0 ? 0 : Math.min(offset + items.length, total);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  const rerunnableOnPage = bulkRerunTargets(items, rerunDoneIds, rerunningIds).length;
  const activeCount = activeTotals.running + activeTotals.queued;
  const hasActiveFilters =
    statusFilter !== 'all' || Boolean(actorFilter) || Boolean(searchQuery) || timeRange !== 'all';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-6 pb-4 border-b border-border">
        <div>
          <p className="eyebrow mb-2">RUN · HISTORY</p>
          <h1 className="text-[28px] leading-none font-medium tracking-tight">Runs</h1>
          <p className="text-muted-foreground mt-2 text-[13px]">
            Execution history across every actor.
            {total > 0 && (
              <>
                {' '}
                <span className="font-mono text-[12px]">
                  showing {pageStart}–{pageEnd} of {total.toLocaleString()}
                </span>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="h-8 px-3 inline-flex items-center gap-1.5 text-[12px] font-mono uppercase tracking-wider border border-border hover:border-signal/40 hover:text-signal rounded-sm disabled:opacity-50"
          >
            <RotateCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} /> refresh
          </button>
          {activeCount > 0 && (
            <div ref={abortMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setAbortMenuOpen((o) => !o)}
                disabled={abortingAll || loading}
                aria-haspopup="menu"
                aria-expanded={abortMenuOpen}
                className="h-8 px-3 inline-flex items-center gap-1.5 text-[12px] font-mono uppercase tracking-wider border border-fail/40 text-fail hover:bg-fail/10 rounded-sm disabled:opacity-50"
              >
                {abortingAll ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Ban className="h-3.5 w-3.5" />
                )}
                {abortingAll ? 'aborting...' : `abort (${activeCount.toLocaleString()})`}
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
              {abortMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-1 z-20 w-80 max-h-80 overflow-y-auto rounded-sm border border-border bg-card shadow-lg py-1"
                >
                  <AbortMenuItem
                    label="ALL"
                    running={activeTotals.running}
                    queued={activeTotals.queued}
                    onSelect={() => void handleAbortAll(null)}
                  />
                  {abortableActors.length > 0 && <div className="my-1 border-t border-border" />}
                  {abortableActors.map((a) => (
                    <AbortMenuItem
                      key={a.actorId}
                      label={actorLabel(a.actorId)}
                      running={a.running}
                      queued={a.queued}
                      onSelect={() => void handleAbortAll(a)}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
          {statusFilter === 'failed' && rerunnableOnPage > 0 && (
            <button
              type="button"
              onClick={() => void handleRerunAllFailed()}
              disabled={bulkRerun !== null || loading || rerunningIds.size > 0}
              className="h-8 px-3 inline-flex items-center gap-1.5 text-[12px] font-mono uppercase tracking-wider border border-warn/40 text-warn hover:bg-warn/10 rounded-sm disabled:opacity-50"
            >
              <RotateCcw className={cn('h-3.5 w-3.5', bulkRerun && 'animate-spin')} />
              {bulkRerun
                ? `rerunning ${bulkRerun.done}/${bulkRerun.total}`
                : `rerun failed (${rerunnableOnPage})`}
            </button>
          )}
          <AppLink
            href="/runs/new"
            className="h-8 px-3 inline-flex items-center gap-1.5 text-[12px] font-mono uppercase tracking-wider bg-signal text-background hover:brightness-110 rounded-sm"
          >
            <Play className="h-3.5 w-3.5" /> start run
          </AppLink>
        </div>
      </div>

      {/* Filter bar — search, actor, time & status chips all drive the server query. */}
      <div className="space-y-2.5">
        <div className="flex flex-col xl:flex-row xl:items-center gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 flex-1 min-w-0">
            <div className="relative max-w-md flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="search runs (id / actor)"
                className="w-full h-9 pl-9 pr-3 rounded-sm border border-border bg-input text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-signal/50"
              />
            </div>
            <select
              value={actorFilter}
              onChange={(e) => updateFilters({ actorId: e.target.value })}
              aria-label="Filter runs by actor"
              className="h-9 px-2.5 rounded-sm border border-border bg-input text-[12px] font-mono text-foreground focus:outline-none focus:border-signal/50 sm:w-48 shrink-0"
            >
              <option value="">All actors</option>
              {actorFilter && !actors[actorFilter] && (
                <option value={actorFilter}>{actorFilter.slice(0, 12)}</option>
              )}
              {sortedActors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title || a.name}
                </option>
              ))}
            </select>
            <div className="relative sm:w-44 shrink-0">
              <Calendar className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <select
                value={timeRange}
                onChange={(e) => updateFilters({ range: e.target.value as TimeRangePreset })}
                aria-label="Filter runs by time"
                className={cn(
                  'w-full h-9 pl-8 pr-2.5 rounded-sm border bg-input text-[12px] font-mono text-foreground focus:outline-none focus:border-signal/50',
                  timeRange !== 'all' ? 'border-signal/50' : 'border-border'
                )}
              >
                {TIME_RANGE_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex items-center gap-1 overflow-x-auto">
            {(
              [
                { id: 'all', label: 'All', tone: '' },
                { id: 'queued', label: 'Queued', tone: 'warn' },
                { id: 'running', label: 'Running', tone: 'info' },
                { id: 'succeeded', label: 'Succeeded', tone: 'signal' },
                { id: 'failed', label: 'Failed', tone: 'fail' },
                { id: 'aborted', label: 'Aborted', tone: 'warn' },
              ] as {
                id: StatusGroup;
                label: string;
                tone: '' | 'info' | 'signal' | 'fail' | 'warn';
              }[]
            ).map((f) => {
              const isOn = statusFilter === f.id;
              const count = counts[f.id];
              const toneActive =
                f.tone === 'info'
                  ? 'border-info/50 bg-info/10 text-info'
                  : f.tone === 'signal'
                    ? 'border-signal/50 bg-signal/10 text-signal'
                    : f.tone === 'fail'
                      ? 'border-fail/50 bg-fail/10 text-fail'
                      : f.tone === 'warn'
                        ? 'border-warn/50 bg-warn/10 text-warn'
                        : 'border-border bg-secondary text-foreground';
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => updateFilters({ status: f.id })}
                  className={cn(
                    'h-8 px-3 inline-flex items-center gap-2 text-[12px] font-mono uppercase tracking-wider rounded-sm border transition-colors shrink-0',
                    isOn
                      ? toneActive
                      : 'border-border text-muted-foreground hover:text-foreground hover:bg-secondary/60'
                  )}
                >
                  <span>{f.label}</span>
                  <span className="font-mono text-[10px] tnum opacity-70">
                    {count.toLocaleString()}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Custom datetime range controls */}
        {timeRange === 'custom' && (
          <div className="flex flex-wrap items-center gap-2.5 px-3 py-2 rounded-sm border border-border bg-secondary/30 font-mono text-[11px]">
            <span className="text-muted-foreground uppercase tracking-wider">From</span>
            <input
              type="datetime-local"
              value={customFromInput}
              onChange={(e) => {
                const iso = e.target.value ? (localInputToIso(e.target.value) ?? '') : '';
                updateFilters({ range: 'custom', since: iso });
              }}
              aria-label="Filter runs from date and time"
              className="h-8 px-2 rounded-sm border border-border bg-input text-[12px] text-foreground focus:outline-none focus:border-signal/50"
            />
            <span className="text-muted-foreground uppercase tracking-wider">To</span>
            <input
              type="datetime-local"
              value={customToInput}
              onChange={(e) => {
                const iso = e.target.value
                  ? (localInputToIso(e.target.value, { endOfMinute: true }) ?? '')
                  : '';
                updateFilters({ range: 'custom', until: iso });
              }}
              aria-label="Filter runs until date and time"
              className="h-8 px-2 rounded-sm border border-border bg-input text-[12px] text-foreground focus:outline-none focus:border-signal/50"
            />
            <span className="px-1.5 py-0.5 rounded-sm border border-border/80 text-[10px] text-muted-foreground">
              {tzLabel}
            </span>
            {isCustomRangeInvalid && (
              <span className="text-fail text-[11px]">
                &ldquo;From&rdquo; must be earlier than &ldquo;To&rdquo;
              </span>
            )}
            <button
              type="button"
              onClick={() => updateFilters({ range: 'all', since: '', until: '' })}
              className="ml-auto h-7 px-2 inline-flex items-center gap-1 text-[11px] uppercase tracking-wider text-muted-foreground hover:text-foreground border border-border rounded-sm hover:border-signal/40"
            >
              <X className="h-3 w-3" /> reset
            </button>
          </div>
        )}
      </div>

      <section className="panel">
        {loading ? (
          <TableSkeleton rows={8} cols={8} />
        ) : items.length === 0 ? (
          <div className="grid-bg p-16 text-center">
            <Activity className="h-6 w-6 text-muted-foreground/40 mx-auto mb-3" />
            <p className="font-mono text-[11px] tracking-widest text-muted-foreground">
              {hasActiveFilters ? '[ NO MATCHING RUNS ]' : '[ NO RUNS YET ]'}
            </p>
            <p className="text-[13px] text-muted-foreground mt-2">
              {hasActiveFilters ? (
                <>
                  No runs match the active filters.{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      updateFilters({
                        status: 'all',
                        actorId: '',
                        q: '',
                        range: 'all',
                        since: '',
                        until: '',
                      });
                    }}
                    className="text-signal hover:underline font-mono text-[12px]"
                  >
                    clear filters
                  </button>
                </>
              ) : (
                <>
                  Start your first run from an actor page or via{' '}
                  <code className="font-mono text-foreground">crc run</code>.
                </>
              )}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-left font-mono text-[10px] tracking-widest text-muted-foreground uppercase border-b border-border">
                  <SortableHeader
                    label="Run"
                    column="id"
                    activeColumn={sortBy}
                    direction={sortDir}
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="Actor"
                    column="actor"
                    activeColumn={sortBy}
                    direction={sortDir}
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="Status"
                    column="status"
                    activeColumn={sortBy}
                    direction={sortDir}
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="Duration"
                    column="duration"
                    activeColumn={sortBy}
                    direction={sortDir}
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="RAM"
                    column="ram"
                    activeColumn={sortBy}
                    direction={sortDir}
                    align="right"
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="Bandwidth"
                    column="bandwidth"
                    activeColumn={sortBy}
                    direction={sortDir}
                    align="right"
                    onSort={handleSort}
                  />
                  <SortableHeader
                    label="Items"
                    column="items"
                    activeColumn={sortBy}
                    direction={sortDir}
                    align="right"
                    onSort={handleSort}
                  />
                  <th
                    className="px-5 py-2 font-normal text-right"
                    title="Computed per page from runner intervals"
                  >
                    Cost
                  </th>
                  <SortableHeader
                    label="Started"
                    column="createdAt"
                    activeColumn={sortBy}
                    direction={sortDir}
                    align="right"
                    onSort={handleSort}
                  />
                  {/* Header-less actions column: cells render a rerun/abort
                      button only where applicable, always visible for touch. */}
                  <th className="px-2 py-2 font-normal w-10" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((run) => {
                  const actor = actors[run.actId];
                  const isRunning = run.status === 'RUNNING';
                  return (
                    <tr
                      key={run.id}
                      className="border-b border-border/60 last:border-0 hover:bg-secondary/40"
                    >
                      <td className="px-5 py-3 font-mono whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <AppLink
                            href={`/runs/${run.id}`}
                            className="text-foreground hover:text-signal"
                          >
                            {run.id.slice(0, 12)}
                          </AppLink>
                          <CopyButton value={run.id} label="Run ID" />
                        </span>
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap">
                        {actor ? (
                          <AppLink
                            href={`/actors/${actor.name}`}
                            className="text-muted-foreground hover:text-foreground font-mono text-[12px]"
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
                            deleted
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3 whitespace-nowrap">
                        <StatusChip status={run.status} />
                      </td>
                      <td
                        className={cn(
                          'px-5 py-3 font-mono text-[11px] tnum whitespace-nowrap',
                          isRunning ? 'text-info' : 'text-muted-foreground'
                        )}
                      >
                        {formatRunDuration(run.startedAt, run.finishedAt, { isRunning, nowMs })}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] tnum text-right whitespace-nowrap">
                        {run.peakMemoryMb ? (
                          <span className="text-foreground">
                            {run.peakMemoryMb}
                            <span className="text-muted-foreground/60 text-[10px]">
                              /{run.options?.memoryMbytes ?? 1024} MB
                            </span>
                          </span>
                        ) : run.options?.memoryMbytes ? (
                          <span className="text-muted-foreground/60">
                            {run.options.memoryMbytes} MB
                          </span>
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                      <td
                        className="px-5 py-3 font-mono text-[11px] tnum text-right whitespace-nowrap"
                        title={
                          run.networkTotalBytes != null
                            ? `↓ ${formatBytes(run.networkRxBytes ?? 0)} · ↑ ${formatBytes(run.networkTxBytes ?? 0)}`
                            : undefined
                        }
                      >
                        {run.networkTotalBytes != null ? (
                          <span className="text-foreground">
                            {formatBytes(run.networkTotalBytes)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] tnum text-right whitespace-nowrap">
                        {run.defaultDatasetId ? (
                          <AppLink
                            href={`/datasets/${run.defaultDatasetId}`}
                            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 justify-end"
                          >
                            <Database className="h-3 w-3" />
                            {run.defaultDatasetItemCount != null
                              ? run.defaultDatasetItemCount.toLocaleString()
                              : '?'}
                          </AppLink>
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] tnum text-right whitespace-nowrap">
                        <CostCell cost={costs[run.id]} />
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
                          formatRelativeTime(run.startedAt, nowMs)
                        ) : run.status === 'READY' ? (
                          <span>queued</span>
                        ) : (
                          <span className="text-muted-foreground/40">—</span>
                        )}
                      </td>
                      <td className="px-2 py-3 text-center whitespace-nowrap">
                        {ABORTABLE.has(run.status) && (
                          <button
                            type="button"
                            title={
                              run.status === 'READY' ? 'Cancel queued run' : 'Abort running run'
                            }
                            disabled={abortingIds.has(run.id) || abortingAll}
                            onClick={() => void handleAbortOne(run)}
                            className="p-1 text-muted-foreground hover:text-fail disabled:opacity-40 align-middle"
                          >
                            {abortingIds.has(run.id) ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Ban className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                        {RERUNNABLE.has(run.status) &&
                          (rerunDoneIds.has(run.id) ? (
                            <span title="Rerun already started this session">
                              <Check className="h-3.5 w-3.5 inline text-signal/60" />
                            </span>
                          ) : (
                            <button
                              type="button"
                              title="Rerun with same input"
                              disabled={rerunningIds.has(run.id) || bulkRerun !== null}
                              onClick={() => void handleRerunOne(run)}
                              className="p-1 text-muted-foreground hover:text-signal disabled:opacity-40 align-middle"
                            >
                              <RotateCcw
                                className={cn(
                                  'h-3.5 w-3.5',
                                  rerunningIds.has(run.id) && 'animate-spin'
                                )}
                              />
                            </button>
                          ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination footer — only renders when there's a real page boundary
            to cross. Buttons disable themselves at the edges. */}
        {(canPrev || canNext) && (
          <div className="flex items-center justify-between px-5 py-3 border-t border-border/60 text-[12px] font-mono text-muted-foreground">
            <span>
              {pageStart.toLocaleString()}–{pageEnd.toLocaleString()} of {total.toLocaleString()}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void loadPage(
                    statusFilter,
                    Math.max(0, offset - PAGE_SIZE),
                    actorFilter,
                    searchQuery,
                    timeRange,
                    customSince,
                    customUntil,
                    sortBy,
                    sortDir
                  )
                }
                disabled={!canPrev || loading}
                className="h-8 px-3 inline-flex items-center gap-1 border border-border rounded-sm hover:border-signal/40 hover:text-signal disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted-foreground"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> prev
              </button>
              <button
                type="button"
                onClick={() =>
                  void loadPage(
                    statusFilter,
                    offset + PAGE_SIZE,
                    actorFilter,
                    searchQuery,
                    timeRange,
                    customSince,
                    customUntil,
                    sortBy,
                    sortDir
                  )
                }
                disabled={!canNext || loading}
                className="h-8 px-3 inline-flex items-center gap-1 border border-border rounded-sm hover:border-signal/40 hover:text-signal disabled:opacity-40 disabled:hover:border-border disabled:hover:text-muted-foreground"
              >
                next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export default function RunsPage() {
  return (
    <Suspense
      fallback={
        <div className="panel">
          <TableSkeleton rows={8} cols={7} />
        </div>
      }
    >
      <RunsPageContent />
    </Suspense>
  );
}
