/**
 * What's new in each film or series category since the user last looked. Each category keeps one
 * number: the newest provider time (`added` for films, `last_modified` for series, epoch seconds)
 * it held when last looked at. A title is new if the provider added it after that. Provider times
 * only, so a TV's clock can't upset it. The same rules as on Fire TV (CategoryNews there).
 */

/** A category that turned up after the first look: shown with a dot, not a count of everything in it. */
export const APPEARED = -1;

/** What's remembered per kind: per category, Recently added's own, and the rail entry last used. Per provider, on this TV only. */
export interface CategorySeen {
  seen: Record<string, number>;
  recent: number;
  last?: string;
}

export type SeenKind = "films" | "series";
export type Seen = Partial<Record<SeenKind, CategorySeen>>;

export const noSeen = (): CategorySeen => ({ seen: {}, recent: 0 });

type Timed = { added?: number };
const timeOf = (t: Timed) => t.added ?? 0;

/** The newest time among [items] (0 when none has one). */
export function newest(items: Timed[]): number {
  let n = 0;
  for (const t of items) if (timeOf(t) > n) n = timeOf(t);
  return n;
}

/** Whether something added at [added] is new against [seen] (undefined: never looked; APPEARED: new category). */
export const isNew = (added: number | undefined, seen: number | undefined) => seen !== undefined && seen >= 0 && (added ?? 0) > seen;

/** How many of [items] are new against [seen]. */
export function count(items: Timed[], seen: number | undefined): number {
  if (seen === undefined || seen < 0) return 0;
  let n = 0;
  for (const t of items) if (timeOf(t) > seen) n++;
  return n;
}

/**
 * [seen] with every category it doesn't know yet. The first time (nothing seen), each is marked
 * seen as it stands, so day one shows no counts; after that, a category the provider adds is
 * marked APPEARED. Recently added's own is set the first time too.
 */
export function baselined(s: CategorySeen, groups: { name: string; items: Timed[] }[]): CategorySeen {
  const first = Object.keys(s.seen).length === 0;
  const missing = groups.filter((g) => !(g.name in s.seen));
  const seen = missing.length ? { ...s.seen, ...Object.fromEntries(missing.map((g) => [g.name, first ? newest(g.items) : APPEARED])) } : s.seen;
  const recent = s.recent > 0 ? s.recent : Math.max(0, ...groups.map((g) => newest(g.items)));
  return seen === s.seen && recent === s.recent ? s : { ...s, seen, recent };
}

/** What "looked at" saves: the newest held, never less than before (a provider can drop its newest title). */
export const looked = (items: Timed[], before: number | undefined) => Math.max(newest(items), before ?? 0);
