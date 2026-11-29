/**
 * What a device shares (telly-sync PROTOCOL.md): ids, positions and times only, and how parcels
 * from several devices combine. Newest wins, key by key; removals are just newer entries.
 */

export type HistoryKind = "live" | "film" | "series";

export interface HistoryEntry {
  kind: HistoryKind;
  /** The channel, film or episode id. */
  id: string;
  /** Series only. */
  series?: string;
  at: number;
  removed?: boolean;
}

export interface Parcel {
  v: 1;
  at: number;
  /** key → [position ms, duration ms, saved at]. */
  progress: Record<string, [number, number, number]>;
  history: HistoryEntry[];
  /** My List key → [changed at, on the list]. */
  list: Record<string, [number, boolean]>;
  /** When watch progress was last cleared (0 if never): older progress and history are dropped everywhere. */
  cleared: number;
  /** `film:<id>` or `series:<id>` → [changed at, watched, episode watched up to ("" for a film)] (PLAYBACK.md, Watched titles). */
  watched: Record<string, Watched>;
  /** `live`, `films` or `series` → how its categories are arranged (PROTOCOL.md, `categories`); only when there is one. */
  categories?: Record<string, SyncArrangement>;
}

export type Watched = [number, boolean, string];

/** How one kind's categories are arranged (pinned first, in order; hidden left out), changed at [at]. */
export interface SyncArrangement {
  pinned: string[];
  hidden: string[];
  at: number;
}
export const CATEGORY_KINDS = ["live", "films", "series"] as const;
export const MAX_CATEGORY_NAMES = 200;
export const MAX_CATEGORY_NAME = 200;

export const MAX_PROGRESS = 2000;
export const MAX_HISTORY = 40;
export const MAX_LIST = 2000;
export const MAX_WATCHED = 2000;
/** Removals are shared for this long, then forgotten. */
export const TOMBSTONE_MS = 90 * 86_400_000;

/** Plain keys only (`series/123.mkv`, `film:456`): anything URL-like might carry a login. */
const KEY = /^[a-z]{1,8}[/:][A-Za-z0-9._-]{1,40}$/;
const ID = /^[A-Za-z0-9._-]{1,40}$/;

export const isSyncableKey = (k: string) => KEY.test(k);
export const isSyncableId = (id: string | undefined): id is string => id !== undefined && ID.test(id);

/** Whether something saved at [at] survives a clear at [cleared] (0: never cleared). */
export const keptAfterClear = (at: number, cleared: number) => !cleared || at > cleared;

export const slotOf = (h: Pick<HistoryEntry, "kind" | "id" | "series">) =>
  h.kind === "live" ? "live" : h.kind === "film" ? `film:${h.id}` : `series:${h.series}`;


export const isTime = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** A version 1 parcel, reduced to well-formed entries; null if it isn't one. */
export function parse(json: string): Parcel | null {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!raw || raw.v !== 1) return null;
  return parseSection(raw, isTime(raw.at) ? raw.at : 0);
}

/** One provider's section another device sent (version 1 parcels were exactly one), reduced to well-formed entries. */
export function parseSection(raw: any, at: number): Parcel {
  const progress: Parcel["progress"] = {};
  for (const [k, v] of Object.entries(raw?.progress ?? {})) {
    if (isSyncableKey(k) && Array.isArray(v) && v.length === 3 && v.every(isTime) && v[1] > 0) progress[k] = [v[0], v[1], v[2]];
  }
  const history: HistoryEntry[] = [];
  for (const h of Array.isArray(raw?.history) ? raw.history : []) {
    if (!h || !["live", "film", "series"].includes(h.kind) || !isSyncableId(h.id) || !isTime(h.at)) continue;
    if (h.kind === "series" && !isSyncableId(h.series)) continue;
    history.push({ kind: h.kind, id: h.id, ...(h.kind === "series" ? { series: h.series } : {}), at: h.at, ...(h.removed === true ? { removed: true } : {}) });
  }
  const list: Parcel["list"] = {};
  for (const [k, v] of Object.entries(raw?.list ?? {})) {
    if (isSyncableKey(k) && Array.isArray(v) && v.length === 2 && isTime(v[0]) && typeof v[1] === "boolean") list[k] = [v[0], v[1]];
  }
  const watched: Parcel["watched"] = {};
  for (const [k, v] of Object.entries(raw?.watched ?? {})) {
    if (isSyncableKey(k) && Array.isArray(v) && v.length === 3 && isTime(v[0]) && typeof v[1] === "boolean" && typeof v[2] === "string"
      && (v[2] === "" || isSyncableId(v[2]))) watched[k] = [v[0], v[1], v[2]];
  }
  const categories: Record<string, SyncArrangement> = {};
  for (const [kind, v] of Object.entries(raw?.categories ?? {})) {
    const a = v as any;
    if (!(CATEGORY_KINDS as readonly string[]).includes(kind) || !a || typeof a !== "object" || !isTime(a.at)) continue;
    categories[kind] = { pinned: names(a.pinned), hidden: names(a.hidden), at: a.at };
  }
  return { v: 1, at, progress, history, list, cleared: isTime(raw?.cleared) ? raw.cleared : 0, watched, ...withCategories(categories) };
}

/** Category names as shared: non-empty strings of at most 200 characters, each once, at most 200. */
function names(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const ok = list.filter((n): n is string => typeof n === "string" && n.length > 0 && n.length <= MAX_CATEGORY_NAME);
  return [...new Set(ok)].slice(0, MAX_CATEGORY_NAMES);
}

/** Only a section with an arrangement carries `categories`, so one without reads as it always has. */
const withCategories = (c: Record<string, SyncArrangement> | undefined) => (c && Object.keys(c).length ? { categories: c } : {});

const newestFirst = <T>(entries: [string, T][], at: (t: T) => number, max: number) =>
  Object.fromEntries(entries.sort((a, b) => at(b[1]) - at(a[1])).slice(0, max));

/**
 * Keeps a parcel within its limits, drops removals older than [TOMBSTONE_MS], and drops progress
 * and history from before it was last cleared.
 */
export function trim(p: Parcel, now: number): Parcel {
  const fresh = (at: number, removal: boolean) => !removal || now - at < TOMBSTONE_MS;
  const history = p.history
    .filter((h) => fresh(h.at, !!h.removed) && keptAfterClear(h.at, p.cleared))
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_HISTORY);
  return {
    v: 1,
    at: p.at,
    progress: newestFirst(Object.entries(p.progress).filter(([, v]) => keptAfterClear(v[2], p.cleared)), (v) => v[2], MAX_PROGRESS),
    history,
    list: newestFirst(Object.entries(p.list).filter(([, v]) => fresh(v[0], !v[1])), (v) => v[0], MAX_LIST),
    cleared: p.cleared,
    watched: newestFirst(Object.entries(p.watched).filter(([, v]) => fresh(v[0], !v[1]) && keptAfterClear(v[0], p.cleared)), (v) => v[0], MAX_WATCHED),
    ...withCategories(Object.fromEntries(Object.entries(p.categories ?? {})
      .filter(([k]) => (CATEGORY_KINDS as readonly string[]).includes(k))
      .map(([k, a]) => [k, { pinned: names(a.pinned), hidden: names(a.hidden), at: a.at }]))),
  };
}

/**
 * [own] combined with other devices' parcels: per key and per history slot the newest wins, and
 * [own] wins a tie.
 */
export function merge(own: Parcel, others: Parcel[], now: number): Parcel {
  const progress = { ...own.progress };
  const list = { ...own.list };
  const watched = { ...own.watched };
  const history = new Map(own.history.map((h) => [slotOf(h), h]));
  // Each kind's arrangement travels whole: the newest wins, as one entry.
  const categories = { ...own.categories };
  let cleared = own.cleared;
  for (const p of others) {
    cleared = Math.max(cleared, p.cleared);
    for (const [k, v] of Object.entries(p.progress)) if (!progress[k] || v[2] > progress[k][2]) progress[k] = v;
    for (const [k, v] of Object.entries(p.list)) if (!list[k] || v[0] > list[k][0]) list[k] = v;
    for (const [k, v] of Object.entries(p.watched)) if (!watched[k] || v[0] > watched[k][0]) watched[k] = v;
    for (const h of p.history) {
      const mine = history.get(slotOf(h));
      if (!mine || h.at > mine.at) history.set(slotOf(h), h);
    }
    for (const [k, v] of Object.entries(p.categories ?? {})) if (!categories[k] || v.at > categories[k].at) categories[k] = v;
  }
  return trim({ v: 1, at: now, progress, history: [...history.values()], list, cleared, watched, ...withCategories(categories) }, now);
}

/** A section as it's written inside a version 2 parcel: without `v` and `at`. */
export function sectionObject(p: Parcel) {
  return { progress: p.progress, history: p.history, list: p.list, watched: p.watched, cleared: p.cleared, ...withCategories(p.categories) };
}
