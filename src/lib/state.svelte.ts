import * as backend from "./backend";
import { syncIdentity, type Channel, type Group, type Provider, type Series, type SeriesData } from "./model";
import * as P from "./playback";
import * as repo from "./repo";
import { mayHavePlus, offersPlus, plusReminderDue } from "./plus";
import { reminderDue } from "./account";
import { arrange, noPrefs, toggleHidden, togglePinned, type Arrangement, type CategoryKind, type CategoryPrefs } from "./categories";
import { baselined, noSeen, type CategorySeen, type Seen, type SeenKind } from "./news";
import { rebaseStreamUrl, serverUrl, type Account } from "./xtream";
import { markFocus, restoreFocus, type FocusMark } from "./tv";
import { syncOnce, leave as leaveRelay, checkout as relayCheckout, onSale as relayOnSale, plus as relayPlus, PlusNeededError, SyncError, type PlusStatus } from "./sync/client";
import { deriveKeys, hex, newCode, newDeviceId, normaliseCode, providerTag, randomBytes } from "./sync/crypto";
import { apply as applySync, emptyLedger, seriesChanged, toParcel, type Ledger, type Local } from "./sync/local";
import type { HistoryEntry } from "./sync/parcel";

export type Route =
  | { name: "home" | "search" | "live" | "series" | "films" | "mylist" | "settings" }
  | { name: "setup"; editing?: string; adding?: boolean }
  | { name: "grid"; kind: "films" | "series"; group: string }
  | { name: "seriesDetail"; series: Series }
  | { name: "filmDetail"; film: Channel };

/** What the player is asked to play: a playlist (a live group or a season) and where to start. */
export interface PlayRequest {
  heading: string;
  live: boolean;
  items: Channel[];
  index: number;
  seriesId?: string;
  art?: string;
  /** Aspect is remembered per channel, film or series. */
  aspectKey: string;
  /** Start here (ms) instead of the saved position. */
  startAt?: number;
}

export interface Settings {
  autoNext: boolean;
  /**
   * The subtitle language last chosen ("en", or "und" for unlabelled tracks), turned on for every
   * film and episode until Off; null or missing for off. Subtitles start off whatever the file says.
   */
  subtitleLang?: string | null;
}

interface Meta {
  updatedAt?: number;
  /** Sync is hidden until unlocked (seven clicks on the version in Settings). */
  syncUnlocked?: boolean;
  /** The saved provider in use, by id. */
  activeProvider?: string;
  /** When telly Plus was first offered (ms), after the first proper watch: it's offered once. */
  plusOfferedAt?: number;
  /** Home's reminder of telly Plus was closed: it's for good. */
  plusReminderClosed?: boolean;
  /** The day (days since 1970) the subscription's ending was last mentioned: once a day at most. */
  accountRemindedDay?: number;
}

/** A provider saved on this TV. [changedAt] is when it was added or last changed (ms). */
export interface SavedProvider {
  id: string;
  provider: Provider;
  changedAt: number;
}

/** One provider's records, kept under its id. */
const RECORDS = ["favourites", "progress", "history", "sync-ledger"] as const;
const recordName = (name: (typeof RECORDS)[number], id: string) => `${name}-${id}`;

/** Kept in the Keychain: the link code is the household's only secret. */
export interface SyncConfig {
  code: string;
  device: string;
  relay: string;
}

/** telly's relay: sync always uses it (a link saved with another one is moved to it). */
// In development a local relay can stand in: VITE_TELLY_RELAY=http://localhost:8787 npm run dev.
export const RELAY: string = (import.meta.env.DEV && import.meta.env.VITE_TELLY_RELAY) || "https://sync.gettelly.app";

/** Never more often than this when the window regains focus. */
const SYNC_GAP_MS = 60_000;


/** Lets the screen update (and the remote respond) between pieces of heavy work. */
const nextFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export type FavKind = "live" | "film" | "series";
export const favKey = (kind: FavKind, id: string) => `${kind}:${id}`;

const normalise = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

class App {
  ready = $state(false);
  provider = $state<Provider | null>(null);
  providers = $state<SavedProvider[]>([]);
  activeId = $state<string | null>(null);
  // Catalogues can hold tens of thousands of items: raw state, replaced wholesale, never proxied.
  live = $state.raw<Group<Channel>[] | null>(null);
  films = $state.raw<Group<Channel>[] | null>(null);
  series = $state.raw<Group<Series>[] | null>(null);
  refreshing = $state(false);
  loadError = $state<string | null>(null);
  meta = $state<Meta>({});
  /** The subscription's end date and connections, shown in Settings (Xtream providers only). */
  account = $state<{ details?: Account; error?: string } | null>(null);
  /** How this provider's categories are arranged: some pinned to the top, some hidden. */
  categories = $state<Arrangement>({});
  /** What the user last looked at on Films and Series, for "new since you looked" (news.ts). This TV only. */
  seen = $state<Seen>({});
  /** A short message over whatever is showing, such as the subscription ending soon. */
  notice = $state<string | null>(null);
  private noticeTimer?: ReturnType<typeof setTimeout>;

  favourites = $state<string[]>([]);
  progress = $state<Record<string, P.Progress>>({});
  history = $state<P.LastWatched[]>([]);
  aspects = $state<Record<string, string>>({});
  settings = $state<Settings>({ autoNext: true });
  sync = $state<SyncConfig | null>(null);
  syncStatus = $state<{ busy: boolean; at?: number; error?: string }>({ busy: false });
  /** The household's telly Plus, once the relay has said. */
  plus = $state<PlusStatus | null>(null);
  /** telly Plus offered over Home: once after the first proper watch, or from Home's reminder. */
  plusOffer = $state(false);
  /**
   * A provider sent from a phone to the first run's QR code (with the link code sent with it, if
   * any), on its way to Setup, which takes it. Only ever in memory: nothing is saved until Connect.
   */
  received = $state<{ provider: Provider; code?: string } | null>(null);
  /** Reactive for the record of watched titles it holds, which posters show. */
  private ledger = $state<Ledger>(emptyLedger());

  route = $state<Route>({ name: "home" });
  /** The trail Back follows, each with where focus was on that screen. */
  private back: { route: Route; mark?: FocusMark }[] = [];
  player = $state<PlayRequest | null>(null);

  version = $state("");

  private liveById = new Map<string, Channel>();
  private filmById = new Map<string, Channel>();
  private seriesById = new Map<string, Series>();

  // ---- Start-up ----

  async start() {
    await backend.initBackend();
    const [asp, set, meta, version, savedSync] = await Promise.all([
      backend.storeRead<Record<string, string>>("aspects"),
      backend.storeRead<Settings>("settings"),
      backend.storeRead<Meta>("meta"),
      backend.appVersion(),
      backend.secretGet("sync").catch(() => null),
    ]);
    this.aspects = asp ?? {};
    this.settings = { ...this.settings, ...set };
    this.meta = meta ?? {};
    if ("shareLogins" in this.meta) {
      // Sharing logins between devices was removed: forget the setting and what it kept.
      delete (this.meta as Record<string, unknown>).shareLogins;
      backend.storeWrite("meta", this.meta, 0);
    }
    this.version = version;
    this.sync = parseSync(savedSync);
    // For Home's reminder of telly Plus, and Settings → Sync; or, paid on a phone while telly was
    // closed, to link the household now.
    void this.refreshPlus();
    void backend.storeDelete("login-ledger");
    // Back in front: other devices' changes, if it's been a while. A TV never sends `focus` (telly
    // is always the focused window), only `visibilitychange` when another app or Home goes away.
    const backInFront = () => {
      if (document.hidden || this.player) return;
      if (Date.now() - (this.syncStatus.at ?? 0) > SYNC_GAP_MS) void this.syncNow();
    };
    window.addEventListener("focus", backInFront);
    document.addEventListener("visibilitychange", backInFront);

    this.providers = await this.loadProviders();
    const active = this.providers.find((p) => p.id === this.meta.activeProvider) ?? this.providers[0];
    if (!active) {
      this.route = { name: "setup" };
      this.ready = true;
      return;
    }
    await this.activate(active);
    this.ready = true;
  }

  // ---- Saved providers ----

  /**
   * The saved providers. Before there could be several, the one provider and its records were kept
   * unscoped: they become the first saved provider's.
   */
  private async loadProviders(): Promise<SavedProvider[]> {
    const text = await backend.secretGet("providers").catch(() => null);
    if (text) return parseProviders(text);
    const old = parseProvider(await backend.secretGet("provider").catch(() => null));
    if (!old) return [];
    const saved: SavedProvider = { id: newProviderId(), provider: old, changedAt: Date.now() };
    for (const name of RECORDS) {
      const value = await backend.storeRead<unknown>(name);
      if (value !== null) backend.storeWrite(recordName(name, saved.id), value, 0);
      await backend.storeDelete(name);
    }
    await this.saveProviders([saved]);
    await backend.secretDelete("provider");
    this.meta.activeProvider = saved.id;
    backend.storeWrite("meta", this.meta, 0);
    return [saved];
  }

  private async saveProviders(list: SavedProvider[]) {
    this.providers = list;
    await backend.secretSet("providers", JSON.stringify(list));
  }

  private async readRecords(id: string): Promise<Local> {
    const [favourites, progress, history, ledger] = await Promise.all([
      backend.storeRead<string[]>(recordName("favourites", id)),
      backend.storeRead<Record<string, P.Progress>>(recordName("progress", id)),
      backend.storeRead<P.LastWatched[]>(recordName("history", id)),
      backend.storeRead<Ledger>(recordName("sync-ledger", id)),
    ]);
    return { favourites: favourites ?? [], progress: progress ?? {}, history: history ?? [], ledger: { ...emptyLedger(), ...ledger } };
  }

  private writeRecords(id: string, r: Local) {
    backend.storeWrite(recordName("favourites", id), r.favourites, 0);
    backend.storeWrite(recordName("progress", id), r.progress, 0);
    backend.storeWrite(recordName("history", id), r.history, 0);
    backend.storeWrite(recordName("sync-ledger", id), r.ledger, 0);
  }

  /** Makes [saved] the provider in use: its records, then its lists (saved ones straight away). */
  private async activate(saved: SavedProvider) {
    backend.flushWrites();
    const r = await this.readRecords(saved.id);
    this.favourites = r.favourites;
    this.progress = r.progress;
    this.history = r.history;
    this.ledger = r.ledger;
    this.categories = (await backend.storeRead<Arrangement>(`categories-${saved.id}`)) ?? {};
    this.seen = (await backend.storeRead<Seen>(`seen-${saved.id}`)) ?? {};
    this.activeId = saved.id;
    this.seedWatched();
    this.meta.activeProvider = saved.id;
    backend.storeWrite("meta", this.meta, 0);
    this.live = this.films = this.series = null;
    this.setCatalogues(null, null, null);
    await this.useProvider(saved.provider);
  }

  /** Switches to another saved provider. Not while something plays. */
  async switchProvider(id: string) {
    const saved = this.providers.find((p) => p.id === id);
    if (!saved || id === this.activeId || this.player) return;
    this.back = [];
    this.route = { name: "home" };
    await this.activate(saved);
  }

  /**
   * Shows the app straight away, the saved lists as each is ready, then refreshes them in the
   * background (as the Fire TV app does).
   */
  private async useProvider(given: Provider) {
    this.provider = given;
    // A saved provider here, or a new or changed one only once it has answered (saveProvider).
    this.followProvider(given);
    // What's kept is a reactive copy of [given] (unless it was one already), and later checks of
    // "still this provider?" compare with what's kept.
    const p = this.provider;
    this.account = null;
    backend.setAllowCleartext(p.allowCleartext);
    // Other devices' changes before the lists' episode check, so episodes watched there count.
    void this.loadSaved(p).then(() => this.syncNow()).then(() => this.refresh()).then(() => this.remindIfExpiring(p));
  }

  /**
   * Points Continue watching's saved stream addresses at [p]'s server and login. They keep the ones
   * they were saved with, so after a change of server they'd fail to play. Saved addresses already
   * broken that way are mended the next time the provider comes into use.
   */
  private followProvider(p: Provider) {
    if (p.kind !== "xtream") return;
    let server: URL;
    try {
      server = serverUrl(p.server);
    } catch {
      return;
    }
    let changed = false;
    const moved = this.history.map((entry) => {
      const items = entry.items.map((c) => {
        const url = rebaseStreamUrl(c.url, server, p.username, p.password);
        if (url === c.url) return c;
        changed = true;
        return { ...c, url };
      });
      return items.some((c, i) => c !== entry.items[i]) ? { ...entry, items } : entry;
    });
    if (!changed) return;
    this.history = moved;
    this.write("history", this.history, 0);
  }

  // ---- Subscription ----

  /** Fetches the subscription's details afresh (Settings shows them; cheap: one small request). */
  async loadAccount() {
    const p = this.provider;
    if (p?.kind !== "xtream") return;
    try {
      const details = await repo.account(p);
      if (this.provider === p) this.account = { details };
    } catch {
      if (this.provider === p && !this.account?.details) this.account = { error: "Couldn't reach your provider just now." };
    }
  }

  /** Once a day, in the last week of a subscription: "Your subscription ends in 3 days" (as on Fire TV). */
  private async remindIfExpiring(p: Provider) {
    if (p.kind !== "xtream" || this.provider !== p) return;
    const today = Math.floor(Date.now() / 86_400_000);
    if (this.meta.accountRemindedDay === today) return;
    const details = await repo.account(p).catch(() => undefined);
    if (!details || this.provider !== p) return;
    this.account = { details };
    const text = reminderDue(details, Date.now());
    if (!text) return;
    this.meta.accountRemindedDay = today;
    backend.storeWrite("meta", this.meta);
    this.showNotice(text);
  }

  showNotice(text: string, ms = 8000) {
    clearTimeout(this.noticeTimer);
    this.notice = text;
    this.noticeTimer = setTimeout(() => (this.notice = null), ms);
  }

  /** The saved lists, one at a time (films and series first, for Home), the screen updating between. */
  private async loadSaved(p: Provider) {
    const steps = [
      () => repo.filmGroups(p, "cache").then((films) => films && this.provider === p && this.setCatalogues(null, films, null)),
      () => repo.seriesGroups(p, "cache").then((series) => series && this.provider === p && this.setCatalogues(null, null, series)),
      () => repo.liveGroups(p, "cache").then((live) => live && this.provider === p && this.setCatalogues(live, null, null)),
    ];
    for (const step of steps) {
      await step().catch(() => undefined);
      await nextFrame();
    }
  }

  private setCatalogues(live: Group<Channel>[] | null, films: Group<Channel>[] | null, series: Group<Series>[] | null) {
    // Plain loops: building pairs for tens of thousands of items first took a noticeable moment on a TV.
    const byId = <T extends { id: string }>(groups: Group<T>[]) => {
      const map = new Map<string, T>();
      for (const g of groups) for (const item of g.items) map.set(item.id, item);
      return map;
    };
    if (live) {
      this.live = live;
      this.liveById = byId(live);
    }
    if (films) {
      this.films = films;
      this.filmById = byId(films);
    }
    if (series) {
      this.series = series;
      this.seriesById = byId(series);
    }
    this.searchIndex = undefined;
    // Day one marks every category seen as it stands, so counts start from the next refresh.
    for (const kind of ["films", "series"] as const) {
      const groups = kind === "films" ? this.films : this.series;
      if (groups?.length) this.updateSeen(kind, (s) => baselined(s, groups));
    }
  }

  async refresh() {
    const p = this.provider;
    if (!p || this.refreshing) return;
    this.refreshing = true;
    this.loadError = null;
    // One list at a time, as the Fire TV app does, so the TV stays responsive; each is shown as it
    // arrives, and one that hasn't changed since last time isn't parsed or shown again.
    const steps = [
      () => repo.liveGroups(p, "network", !!this.live).then((live) => live && this.setCatalogues(live, null, null)),
      () => repo.filmGroups(p, "network", !!this.films).then((films) => films && this.setCatalogues(null, films, null)),
      () => repo.seriesGroups(p, "network", !!this.series).then((series) => series && this.setCatalogues(null, null, series)),
    ];
    let failed: unknown;
    for (const step of steps) {
      try {
        await step();
      } catch (e) {
        failed ??= e;
      }
      if (this.provider !== p) { // the provider changed meanwhile
        this.refreshing = false;
        return;
      }
      await nextFrame();
    }
    if (failed) {
      // Only an error worth a screen when there's nothing saved to show instead.
      if (!this.live) this.loadError = (failed as Error).message || "Couldn't load your lists.";
      else console.warn("Refresh failed", failed);
    } else {
      this.meta.updatedAt = Date.now();
      backend.storeWrite("meta", this.meta);
    }
    this.refreshing = false;
    // Again, now the lists are here: a sync before them (a new provider, or one linked from a phone)
    // couldn't place the other devices' Continue watching, and left it out.
    void this.syncNow().then(() => this.checkForNewEpisodes());
  }

  // ---- Provider ----

  /**
   * Checks [p] with the provider, then saves it: in place of [editing], or as a new provider that
   * comes into use. Throws with a readable message.
   */
  async saveProvider(p: Provider, editing?: string) {
    if (this.providers.some((s) => s.id !== editing && syncIdentity(s.provider) === syncIdentity(p))) {
      throw new Error("You've already added this provider.");
    }
    backend.setAllowCleartext(p.allowCleartext);
    try {
      await repo.verify(p); // throws with a readable message
    } catch (e) {
      if (this.provider) backend.setAllowCleartext(this.provider.allowCleartext);
      throw e;
    }
    const list = [...this.providers];
    const i = editing ? list.findIndex((s) => s.id === editing) : -1;
    let saved: SavedProvider;
    if (i >= 0) {
      // A new server or login means new lists: the old ones go.
      if (syncIdentity(list[i].provider) !== syncIdentity(p)) {
        void repo.clearSavedCataloguesFor(list[i].provider);
      }
      saved = list[i] = { ...list[i], provider: p, changedAt: Date.now() };
    } else {
      saved = { id: newProviderId(), provider: p, changedAt: Date.now() };
      list.push(saved);
    }
    await this.saveProviders(list);
    this.back = [];
    this.route = { name: "home" };
    if (saved.id === this.activeId) {
      this.live = this.films = this.series = null;
      this.setCatalogues(null, null, null);
      await this.useProvider(p);
    } else {
      await this.activate(saved);
    }
  }

  /** Removes a provider from this TV, with its lists and everything watched with it. */
  async removeProvider(id: string) {
    const gone = this.providers.find((p) => p.id === id);
    if (!gone || this.player) return;
    await this.saveProviders(this.providers.filter((p) => p.id !== id));
    // Its history holds stream URLs, which carry the login.
    for (const name of RECORDS) await backend.storeDelete(recordName(name, id));
    await backend.storeDelete(`categories-${id}`);
    await backend.storeDelete(`seen-${id}`);
    void repo.clearSavedCataloguesFor(gone.provider);
    if (id !== this.activeId) return;
    this.back = [];
    const next = this.providers[0];
    if (next) {
      this.route = { name: "home" };
      await this.activate(next);
      return;
    }
    this.favourites = [];
    this.progress = {};
    this.history = [];
    this.ledger = emptyLedger();
    this.categories = {};
    this.seen = {};
    this.activeId = null;
    this.meta.activeProvider = undefined;
    backend.storeWrite("meta", this.meta, 0);
    this.provider = null;
    this.live = this.films = this.series = null;
    this.route = { name: "setup" };
  }

  async setAllowCleartext(allow: boolean) {
    const i = this.providers.findIndex((p) => p.id === this.activeId);
    if (!this.provider || i < 0) return;
    const p = { ...this.provider, allowCleartext: allow };
    const list = [...this.providers];
    list[i] = { ...list[i], provider: p, changedAt: Date.now() };
    await this.saveProviders(list);
    this.provider = p;
    backend.setAllowCleartext(allow);
  }

  async clearSavedData() {
    await repo.clearSavedCatalogues();
    this.meta.updatedAt = undefined;
    backend.storeWrite("meta", this.meta);
    await this.refresh();
  }

  // ---- Navigation ----

  go(route: Route) {
    if (JSON.stringify(route) === JSON.stringify(this.route)) return;
    // Top-level sections start a fresh trail, like tabs.
    const top = ["home", "search", "live", "series", "films", "mylist", "settings"].includes(route.name);
    this.back = top ? [] : [...this.back, { route: this.route, mark: markFocus() }];
    this.route = route;
  }

  /** Back a screen, with focus where it was there (on the See all card, say) rather than at the top. */
  goBack(): boolean {
    const prev = this.back.pop();
    if (!prev) return false;
    this.route = prev.route;
    if (prev.mark) restoreFocus(prev.mark);
    return true;
  }

  get canGoBack() {
    return this.back.length > 0;
  }

  // ---- Lookups ----

  liveChannel = (id: string) => this.liveById.get(id);
  film = (id: string) => this.filmById.get(id);
  seriesItem = (id: string) => this.seriesById.get(id);

  // ---- Categories ----

  /** Live TV, films and series as the user arranged them: pinned first, hidden ones left out. */
  get shownLive() { return this.live && arrange(this.live, this.categories.live); }
  get shownFilms() { return this.films && arrange(this.films, this.categories.films); }
  get shownSeries() { return this.series && arrange(this.series, this.categories.series); }

  /** All of a kind's categories, in the provider's order, for arranging them. */
  allCategories(kind: CategoryKind): Group<Channel | Series>[] {
    return (kind === "live" ? this.live : kind === "films" ? this.films : this.series) ?? [];
  }

  togglePinned(kind: CategoryKind, name: string) { this.arrangeCategories(kind, togglePinned(this.categories[kind] ?? noPrefs(), name)); }
  toggleHidden(kind: CategoryKind, name: string) { this.arrangeCategories(kind, toggleHidden(this.categories[kind] ?? noPrefs(), name)); }
  resetCategories(kind: CategoryKind) { this.arrangeCategories(kind, noPrefs()); }

  /** Changes what's remembered as looked at for films or series. */
  updateSeen(kind: SeenKind, change: (s: CategorySeen) => CategorySeen) {
    if (!this.activeId) return;
    const before = this.seen[kind] ?? noSeen();
    const after = change(before);
    if (after === before || JSON.stringify(after) === JSON.stringify(before)) return;
    this.seen = { ...this.seen, [kind]: after };
    backend.storeWrite(`seen-${this.activeId}`, $state.snapshot(this.seen), 500);
  }

  /** A change made here, stamped now for sync's newest-wins. */
  private arrangeCategories(kind: CategoryKind, prefs: CategoryPrefs) {
    if (!this.activeId) return;
    this.categories = { ...this.categories, [kind]: { ...prefs, at: Date.now() } };
    this.searchIndex = undefined;
    backend.storeWrite(`categories-${this.activeId}`, this.categories, 0);
  }

  private searchIndex?: { live: [string, Channel][]; films: [string, Channel][]; series: [string, Series][] };

  search(query: string, limit = 40) {
    const q = normalise(query.trim());
    if (!q) return { live: [], films: [], series: [] };
    // Hidden categories stay out of Search too, as on Fire TV.
    this.searchIndex ??= {
      live: (this.shownLive ?? []).flatMap((g) => g.items).map((c) => [normalise(c.name), c]),
      films: (this.shownFilms ?? []).flatMap((g) => g.items).map((c) => [normalise(c.name), c]),
      series: (this.shownSeries ?? []).flatMap((g) => g.items).map((s) => [normalise(s.name), s]),
    };
    const find = <T>(list: [string, T][]) => {
      // Names that start with the query first, then any that contain it.
      const starts: T[] = [], contains: T[] = [];
      for (const [name, item] of list) {
        if (name.startsWith(q) || name.includes(` ${q}`)) starts.push(item);
        else if (name.includes(q)) contains.push(item);
        if (starts.length >= limit) break;
      }
      return [...starts, ...contains].slice(0, limit);
    };
    return { live: find(this.searchIndex.live), films: find(this.searchIndex.films), series: find(this.searchIndex.series) };
  }

  /** Newest first, across every category. */
  /** The newest [n], in one pass: sorting every film on a TV took the best part of a second. */
  recentlyAdded<T extends { id: string; added?: number }>(groups: Group<T>[] | null, n = 24): T[] {
    const top: T[] = [], seen = new Set<string>();
    for (const g of groups ?? []) {
      for (const item of g.items) {
        const added = item.added ?? 0;
        if (!added || (top.length === n && added <= (top[n - 1].added ?? 0)) || seen.has(item.id)) continue;
        let i = top.length;
        while (i > 0 && (top[i - 1].added ?? 0) < added) i--;
        top.splice(i, 0, item);
        seen.add(item.id);
        if (top.length > n) seen.delete(top.pop()!.id);
      }
    }
    return top;
  }

  // ---- My List ----

  isFavourite(kind: FavKind, id: string) {
    return this.favourites.includes(favKey(kind, id));
  }

  toggleFavourite(kind: FavKind, id: string) {
    const key = favKey(kind, id);
    const on = !this.favourites.includes(key);
    this.favourites = on ? [key, ...this.favourites] : this.favourites.filter((k) => k !== key);
    this.write("favourites", this.favourites, 0);
    this.ledger.list[key] = [Date.now(), on];
    this.saveLedger();
    this.syncSoon();
  }

  /** My List's channels, films and series, the watched after the rest (PLAYBACK.md, Watched titles). */
  favouriteItems() {
    const live: Channel[] = [], films: Channel[] = [], series: Series[] = [];
    for (const key of P.myListOrder(this.favourites, (k) => this.ledger.watched[k]?.[1] === true)) {
      const [kind, ...rest] = key.split(":");
      const id = rest.join(":");
      if (kind === "live") { const c = this.liveById.get(id); if (c) live.push(c); }
      else if (kind === "film") { const c = this.filmById.get(id); if (c) films.push(c); }
      else if (kind === "series") { const s = this.seriesById.get(id); if (s) series.push(s); }
    }
    return { live, films, series };
  }

  // ---- Progress and history ----

  progressOf = (url: string): P.Progress | undefined => this.progress[P.progressKey(url)];

  saveProgress(url: string, pos: number, dur: number) {
    if (!(dur > 0) || !Number.isFinite(dur)) return;
    const key = P.progressKey(url);
    const p: P.Progress = [Math.round(Math.min(Math.max(pos, 0), dur)), Math.round(dur), Date.now()];
    this.progress[key] = p;
    this.write("progress", this.progress, 2000);
    const film = P.filmId(key);
    if (film && P.finished(p, true)) this.filmWatched(film);
  }

  // ---- Watched titles ----

  isWatched(kind: FavKind, id: string) {
    return this.ledger.watched[favKey(kind, id)]?.[1] === true;
  }

  /** Records a film as watched; the first time, one in My List leaves it (PLAYBACK.md, Watched titles). */
  private filmWatched(id: string) {
    const key = favKey("film", id);
    if (this.ledger.watched[key]?.[1]) return;
    this.setWatched(key, true);
    if (P.leavesMyList("film") && this.favourites.includes(key)) this.toggleFavourite("film", id);
  }

  private setWatched(key: string, on: boolean, episode = "") {
    this.ledger.watched[key] = [Date.now(), on, episode];
    this.saveLedger();
    this.syncSoon();
  }

  /**
   * Records films whose saved progress is watched but aren't in the record yet (on opening and after
   * a sync): at first, and any left in their credits under an earlier rule. Series follow from the
   * episode check.
   */
  private seedWatched() {
    let changed = false;
    for (const [k, p] of Object.entries(this.progress)) {
      const id = P.filmId(k);
      if (!id || !P.finished(p, true) || this.ledger.watched[favKey("film", id)]) continue;
      this.ledger.watched[favKey("film", id)] = [p[2] ?? 0, true, ""];
      changed = true;
    }
    if (changed) this.saveLedger();
  }

  /** The newest history entry for a series, to resume it from its page. */
  seriesHistory(seriesId: string) {
    return this.history.find((h) => h.seriesId === seriesId);
  }

  /** Continue watching follows once it has played long enough (the player calls [recordWatching]). */
  play(req: PlayRequest) {
    this.playerOpenedAt ??= Date.now();
    // On a TV, closing the player puts focus back where it was (the episode), not the page's first button.
    if (!this.player && backend.isTV) this.playerReturn = markFocus();
    this.player = req;
  }

  /** Where focus was when the player opened. */
  private playerReturn: FocusMark | undefined;

  /** When the player opened, for telly Plus's offer after the first proper watch. */
  private playerOpenedAt: number | null = null;

  /**
   * Called once something has played for 30 s (live TV at once), and again for each episode after,
   * so "pick up" always lands right, and a brief play doesn't move it (PLAYBACK.md).
   */
  recordWatching(req: PlayRequest, index: number) {
    this.history = P.remember(this.history, {
      heading: req.heading, live: req.live, index, items: req.items, seriesId: req.seriesId, art: req.art, at: Date.now(),
    });
    this.write("history", this.history, 500);
  }

  /** Plays a history entry: the next episode if the last one reached its credits. */
  resume(h: P.LastWatched) {
    const index = P.continueIndex(h, this.progressOf);
    const aspectKey = h.live ? `live:${P.current(h).id}` : P.isFilm(h) ? `film:${P.current(h).id}` : `series:${h.seriesId ?? h.heading}`;
    this.play({ heading: h.heading, live: h.live, items: h.items, index, seriesId: h.seriesId, art: h.art, aspectKey });
  }

  removeFromHistory(h: P.LastWatched) {
    this.history = this.history.filter((x) => P.slot(x) !== P.slot(h));
    this.write("history", this.history, 0);
    this.ledger.removed[P.slot(h)] = Date.now();
    this.saveLedger();
    this.syncSoon();
  }

  /** Forgets every position and Continue watching (My List stays). With sync on, on every linked device too. */
  clearProgress() {
    this.progress = {};
    this.history = [];
    // Only a linked device records when: that's what clears the other devices. Cleared before
    // linking, it's this device's alone, and linking later mustn't empty everyone's Continue watching.
    this.ledger = { ...this.ledger, removed: {}, watched: {}, cleared: this.sync ? Date.now() : this.ledger.cleared };
    this.write("progress", this.progress, 0);
    this.write("history", this.history, 0);
    this.saveLedger();
    void this.syncNow();
  }

  /** Leaving the player saves progress, shares it, and looks for new episodes of anything finished. */
  closePlayer() {
    this.player = null;
    const back = this.playerReturn;
    this.playerReturn = undefined;
    if (back) restoreFocus(back);
    backend.flushWrites();
    void this.syncNow().then(() => this.checkForNewEpisodes());
    const opened = this.playerOpenedAt;
    this.playerOpenedAt = null;
    if (opened !== null) void this.offerPlusAfterWatch(Date.now() - opened);
  }

  /**
   * Leaving the player after the first proper watch (5 minutes or more, in one go): telly Plus is
   * offered, once. After "Not now" it's only in Settings → Sync and Home's one reminder. Like Sync,
   * it waits for the hidden switch until telly Plus is on sale for everyone.
   */
  private async offerPlusAfterWatch(watchedMs: number) {
    if (!offersPlus(watchedMs, this.syncShown, this.plus?.until != null, !!this.meta.plusOfferedAt)) return;
    // A linked household's telly Plus may not be known yet: ask now, before offering it.
    if (this.sync) await this.refreshPlus();
    if (mayHavePlus(!!this.sync, this.plus)) return;
    const onSale = this.plus?.onSale ?? (await relayOnSale(backend.syncTransport, RELAY));
    if (!onSale || this.meta.plusOfferedAt) return;
    this.meta.plusOfferedAt = Date.now();
    backend.storeWrite("meta", this.meta, 0);
    this.plusOffer = true;
  }

  /** Home's one reminder of telly Plus, a few days after it was first offered. */
  get plusReminder() {
    return plusReminderDue(Date.now(), this.meta.plusOfferedAt, !!this.meta.plusReminderClosed, this.syncShown, mayHavePlus(!!this.sync, this.plus));
  }

  closePlusReminder() {
    this.meta.plusReminderClosed = true;
    backend.storeWrite("meta", this.meta, 0);
  }

  private checkingEpisodes = false;
  /** Asked for while a check ran: another pass straight after it, for these series (or all). */
  private checkNext: Set<string> | "all" | null = null;
  /** Episodes a series' page has just fetched, for its check to use instead of fetching again. */
  private fetchedByPage = new Map<string, SeriesData>();

  /** A series' page has fetched its episodes: Continue watching and its record follow straight away. */
  seriesPageFetched(series: Series, data: SeriesData) {
    this.fetchedByPage.set(series.id, data);
    void this.checkForNewEpisodes(new Set([series.id]));
  }

  /**
   * Brings back series watched to the end of what they had, once the provider adds more: at the next
   * episode not yet watched, marked "New episodes" when they arrived after it was watched. Each
   * series is only fetched again after the provider has changed it, daily, or to record it as
   * watched (PLAYBACK.md). [only]: just these series, the ones a sync changed. Asked for while a
   * check runs, it runs once more after it, rather than twice at once.
   */
  async checkForNewEpisodes(only?: Set<string>) {
    if (this.checkingEpisodes) {
      this.checkNext = !only || this.checkNext === "all" ? "all" : new Set([...(this.checkNext ?? []), ...only]);
      return;
    }
    this.checkingEpisodes = true;
    try {
      let series = only;
      for (;;) {
        await this.checkEpisodes(series);
        if (!this.checkNext) break;
        series = this.checkNext === "all" ? undefined : this.checkNext;
        this.checkNext = null;
      }
    } finally {
      this.checkingEpisodes = false;
    }
  }

  private async checkEpisodes(only?: Set<string>) {
    const p = this.provider, id = this.activeId;
    if (!p || !id || !this.series) return;
    // Episodes finished here or on a linked device count alike.
    const watched = (e: Channel) => { const pr = this.progressOf(e.url); return !!pr && P.finished(pr); };
    const checks = (await backend.storeRead<Record<string, P.EpisodeCheck>>(`episode-checks-${id}`)) ?? {};
    for (const entry of $state.snapshot(this.history) as P.LastWatched[]) {
      if (entry.live || P.isFilm(entry) || P.inContinue(entry, this.progressOf) || !entry.seriesId) continue;
      if (only && !only.has(entry.seriesId)) continue;
      const show = this.seriesItem(entry.seriesId);
      if (!show) continue;
      const key = favKey("series", show.id), mark = this.ledger.watched[key];
      const recorded = mark?.[1] === true && mark[2] === P.current(entry).id;
      // What the series' page fetched is used whether due or not: it costs nothing.
      const page = this.fetchedByPage.get(show.id);
      this.fetchedByPage.delete(show.id);
      if (!page && recorded && !P.episodesDue(show, checks[show.id], Date.now())) continue;
      const data = page ?? await repo.seriesData(p, show, "network").catch(() => undefined);
      if (!data || this.provider !== p) continue;
      checks[show.id] = { added: show.added ?? 0, at: Date.now() };
      const { next, upTo } = P.episodeAfterWatched(data.seasons, P.current(entry).id, watched);
      if (!next) {
        if (!(mark?.[1] === true && mark[2] === upTo)) this.setWatched(key, true, upTo);
        // Watched further on another device: Continue watching's entry follows, still out of the row.
        const season = upTo !== P.current(entry).id ? data.seasons.find((s) => s.episodes.some((e) => e.id === upTo)) : undefined;
        if (season) {
          const on: P.LastWatched = { ...entry, items: season.episodes, index: season.episodes.findIndex((e) => e.id === upTo), newEpisodes: undefined };
          this.history = this.history.map((h) => (P.slot(h) === P.slot(entry) ? on : h));
          this.write("history", this.history, 0);
        }
        continue;
      }
      if (mark?.[1]) this.setWatched(key, false);
      // Never moved to the front: Continue watching leads with what was last watched.
      const back: P.LastWatched = { ...entry, items: next.episodes, index: next.index, newEpisodes: P.episodesNew(next.episodes[next.index].added, show.added, entry.at) };
      this.history = this.history.map((h) => (P.slot(h) === P.slot(entry) ? back : h));
      this.write("history", this.history, 0);
    }
    // Watched series that Continue watching's short history has let go: brought back the same way.
    for (const [key, [at, on, episode]] of Object.entries($state.snapshot(this.ledger.watched))) {
      if (!on || !key.startsWith("series:")) continue;
      const sid = key.slice("series:".length);
      if (only && !only.has(sid)) continue;
      const show = this.seriesItem(sid);
      const page = this.fetchedByPage.get(sid);
      this.fetchedByPage.delete(sid);
      if (!show || this.history.some((h) => h.seriesId === sid) || (!page && !P.episodesDue(show, checks[show.id], Date.now()))) continue;
      const data = page ?? await repo.seriesData(p, show, "network").catch(() => undefined);
      if (!data || this.provider !== p) continue;
      checks[show.id] = { added: show.added ?? 0, at: Date.now() };
      const { next, upTo } = P.episodeAfterWatched(data.seasons, episode, watched);
      if (!next) {
        if (upTo !== episode) this.setWatched(key, true, upTo);
        continue;
      }
      this.setWatched(key, false);
      const back: P.LastWatched = {
        heading: show.name, live: false, items: next.episodes, index: next.index, seriesId: sid, art: show.cover, at, newEpisodes: P.episodesNew(next.episodes[next.index].added, show.added, at),
      };
      this.history = [...this.history, back].sort((a, b) => b.at - a.at);
      this.write("history", this.history, 0);
    }
    backend.storeWrite(`episode-checks-${id}`, checks, 0);
  }

  // ---- Sync ----

  /** Sync is hidden until unlocked (seven presses on the version in Settings), and always shows while linked. */
  get syncShown() {
    return this.meta.syncUnlocked === true || !!this.sync;
  }

  /** Shows or hides Settings → Sync; returns whether it's now shown. Hiding never unlinks. */
  toggleSyncUnlocked(): boolean {
    this.meta.syncUnlocked = !this.syncShown || !!this.sync;
    backend.storeWrite("meta", this.meta, 0);
    return this.syncShown;
  }

  /** Starts a new household with a fresh code, or joins one with [code]. */
  async startSync(code?: string) {
    const normal = code === undefined ? newCode() : normaliseCode(code);
    if (!normal) throw new SyncError("That code isn't right: it's 16 letters and numbers, like ABCD-EFGH-JKMN-PQRS.");
    const config: SyncConfig = { code: normal, device: this.sync?.device ?? newDeviceId(), relay: RELAY };
    await this.forgetUnlinkedClears();
    await backend.secretSet("sync", JSON.stringify(config));
    this.sync = config;
    this.plus = null;
    await this.syncNow();
    const error = this.syncStatus.error;
    if (error) {
      // Only a household with telly Plus is joined: linking is never a step before buying.
      await backend.secretDelete("sync");
      this.sync = null;
      this.syncStatus = { busy: false };
      throw new SyncError(error === new PlusNeededError().message ? "That household doesn't have telly Plus. Check the code, or get telly Plus here." : error);
    }
    await backend.secretDelete("sync-pending").catch(() => {});
    await this.refreshPlus();
  }

  /** Asks the relay about the household's telly Plus, or about the one being bought for. A failure leaves what's known. */
  async refreshPlus() {
    const config = this.sync;
    if (!config) return this.linkPaid();
    let plus: PlusStatus;
    try {
      plus = await relayPlus(backend.syncTransport, config.relay, deriveKeys(config.code), config.device);
    } catch {
      return;
    }
    if (this.sync !== config) return;
    const was = this.plus;
    this.plus = plus;
    // Just bought (on a phone, from this TV's QR code): sync straight away.
    if (plus.until != null && was?.until == null) void this.syncNow();
  }

  /**
   * A checkout link for telly Plus, for this household. Throws a readable error. A TV with no
   * household yet makes one for the purchase, out of sight: it's linked once it's paid for.
   */
  async plusCheckout(): Promise<string> {
    let config = this.sync ?? parseSync(await backend.secretGet("sync-pending").catch(() => null));
    if (!config) {
      config = { code: newCode(), device: newDeviceId(), relay: RELAY };
      await backend.secretSet("sync-pending", JSON.stringify(config));
    }
    return relayCheckout(backend.syncTransport, config.relay, deriveKeys(config.code));
  }

  /** The household being bought for has telly Plus now: link it, and sync straight away. */
  private async linkPaid() {
    const pending = parseSync(await backend.secretGet("sync-pending").catch(() => null));
    if (!pending) return;
    let plus: PlusStatus;
    try {
      plus = await relayPlus(backend.syncTransport, pending.relay, deriveKeys(pending.code), pending.device);
    } catch {
      return;
    }
    if (plus.until == null || this.sync) return;
    await this.forgetUnlinkedClears();
    await backend.secretSet("sync", JSON.stringify(pending));
    await backend.secretDelete("sync-pending").catch(() => {});
    this.sync = pending;
    this.plus = plus;
    void this.syncNow();
  }

  /** Takes this computer out of sync: its copy leaves the relay; the other devices keep theirs. */
  async stopSync() {
    const config = this.sync;
    if (!config) return;
    try {
      await leaveRelay(backend.syncTransport, config.relay, deriveKeys(config.code), config.device);
    } catch (e) {
      console.warn("Couldn't remove this device from the relay", e);
    }
    await backend.secretDelete("sync");
    this.sync = null;
    this.plus = null;
    this.syncStatus = { busy: false };
  }

  /**
   * About to link: a clear made before (or in another household) was this device's own, so it's
   * forgotten rather than shared, which would empty every linked device's Continue watching.
   */
  private async forgetUnlinkedClears() {
    for (const saved of this.providers) {
      if (saved.id === this.activeId) {
        if (!this.ledger.cleared) continue;
        this.ledger = { ...this.ledger, cleared: 0 };
        this.saveLedger();
        continue;
      }
      const r = await this.readRecords(saved.id);
      if (r.ledger.cleared) this.writeRecords(saved.id, { ...r, ledger: { ...r.ledger, cleared: 0 } });
    }
  }

  private syncTimer?: ReturnType<typeof setTimeout>;

  /** After small changes (My List, removals): soon, but once for a burst of them. */
  private syncSoon() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => void this.syncNow(), 3000);
  }

  /**
   * Fetches the other devices' changes, takes in what's newer and shares the result. Never during
   * playback. Each saved provider's records travel in their own section, matched to other devices'
   * by provider tag. The provider in use takes in everything; the others take in progress, My List
   * and removals now, and Continue watching when they're next in use (resolving it needs their
   * lists). Provider logins never travel: each device signs in to its providers itself.
   */
  async syncNow() {
    const config = this.sync;
    if (!config || this.syncStatus.busy || this.player) return;
    // Without a provider there's nothing to sync.
    if (!this.providers.length) return;
    this.syncStatus = { ...this.syncStatus, busy: true, error: undefined };
    try {
      const now = Date.now();
      const keys = deriveKeys(config.code);
      const active = this.activeId;
      const locals = new Map<string, { id: string; local: Local }>();
      for (const saved of this.providers) {
        const local: Local = saved.id === active
          ? ($state.snapshot({ progress: this.progress, history: this.history, favourites: this.favourites, ledger: this.ledger, categories: this.categories }) as Local)
          : { ...(await this.readRecords(saved.id)), categories: (await backend.storeRead<Arrangement>(`categories-${saved.id}`)) ?? {} };
        locals.set(providerTag(keys, syncIdentity(saved.provider)), { id: saved.id, local });
      }
      // A version 1 parcel doesn't say whose it is, so it's read as this TV's provider only when
      // there's just the one. With several, it's ignored: taken as the provider in use, an older
      // device's My List would turn up under every provider switched to.
      const current = locals.size === 1 ? [...locals.keys()][0] : null;
      const own = {
        at: now,
        sections: Object.fromEntries([...locals].map(([tag, { local }]) => [tag, toParcel(local, now)])),
      };
      const merged = await syncOnce(backend.syncTransport, config.relay, keys, config.device, own, current, now);
      if (this.sync !== config) return;
      for (const [tag, { id, local }] of locals) {
        const section = merged.sections[tag];
        if (!section) continue;
        const isActive = id === this.activeId;
        const next = await applySync(local, section, (e) => (isActive ? this.resolve(e) : Promise.resolve(null)));
        if (!this.providers.some((p) => p.id === id)) continue;
        const categoriesChanged = JSON.stringify(next.categories ?? {}) !== JSON.stringify(local.categories ?? {});
        if (!isActive) {
          // Not in use (or no longer: a switch meanwhile loads its records afresh).
          if (id !== active) {
            this.writeRecords(id, next);
            if (categoriesChanged) backend.storeWrite(`categories-${id}`, next.categories ?? {}, 0);
          }
          continue;
        }
        if (categoriesChanged) {
          this.categories = next.categories ?? {};
          this.searchIndex = undefined;
          backend.storeWrite(`categories-${id}`, this.categories, 0);
        }
        // Playback may have started meanwhile; its own saves win.
        if (this.player) continue;
        const changed = seriesChanged(local, next);
        this.progress = next.progress;
        this.history = next.history;
        this.favourites = next.favourites;
        this.ledger = next.ledger;
        this.writeRecords(id, next);
        this.seedWatched();
        // A series watched to the end on another device is recorded here without waiting for a refresh.
        if (changed.size) void this.checkForNewEpisodes(changed);
      }
      this.syncStatus = { busy: false, at: Date.now() };
    } catch (e) {
      this.syncStatus = { ...this.syncStatus, busy: false, error: e instanceof SyncError ? e.message : "Couldn't reach the sync relay." };
      console.warn("Sync failed", e);
    }
  }

  private saveLedger() {
    this.write("sync-ledger", this.ledger, 0);
  }

  /** Saves one of the active provider's records. */
  private write(name: (typeof RECORDS)[number], value: unknown, delayMs?: number) {
    if (this.activeId) backend.storeWrite(recordName(name, this.activeId), value, delayMs);
  }

  /** A shared history entry as one this computer can play, from its own lists and login. */
  private async resolve(e: HistoryEntry): Promise<P.LastWatched | null> {
    if (e.kind === "film") {
      const f = this.film(e.id);
      return f ? { heading: P.FILM, live: false, index: 0, items: [f], art: f.logo, at: e.at } : null;
    }
    if (e.kind === "live") {
      const c = this.liveChannel(e.id);
      if (!c) return null;
      const items = this.live?.find((g) => g.name === c.group)?.items ?? [c];
      return { heading: "Live TV", live: true, index: Math.max(0, items.findIndex((x) => x.id === c.id)), items, at: e.at };
    }
    const s = e.series ? this.seriesItem(e.series) : undefined;
    const p = this.provider;
    if (!s || !p) return null;
    const saved = await repo.seriesData(p, s, "cache").catch(() => undefined);
    // A copy saved before that episode arrived doesn't have it: the series is fetched again.
    const has = saved?.seasons.some((season) => season.episodes.some((ep) => ep.id === e.id));
    const data = has ? saved : ((await repo.seriesData(p, s, "network").catch(() => undefined)) ?? saved);
    for (const season of data?.seasons ?? []) {
      const index = season.episodes.findIndex((ep) => ep.id === e.id);
      if (index >= 0) return { heading: s.name, live: false, index, items: season.episodes, seriesId: s.id, art: s.cover, at: e.at };
    }
    return null;
  }

  // ---- Aspect ----

  aspectFor(key: string): P.Aspect {
    return P.decodeAspect(this.aspects[key]);
  }

  saveAspect(key: string, a: P.Aspect) {
    if (a.kind === "original") delete this.aspects[key];
    else this.aspects[key] = P.encodeAspect(a);
    backend.storeWrite("aspects", this.aspects);
  }

  saveSettings() {
    backend.storeWrite("settings", this.settings, 0);
  }

  /** Chosen in the player: the language subtitles start in from now on (null: off). */
  setSubtitleLang(lang: string | null) {
    if ((this.settings.subtitleLang ?? null) === lang) return;
    this.settings = { ...this.settings, subtitleLang: lang };
    this.saveSettings();
  }
}

function parseSync(text: string | null): SyncConfig | null {
  try {
    const c = text ? (JSON.parse(text) as SyncConfig) : null;
    return c && normaliseCode(c.code) && /^[0-9a-f]{16}$/.test(c.device) ? { ...c, relay: RELAY } : null;
  } catch {
    return null;
  }
}

function validProvider(p: Provider | null | undefined): Provider | null {
  if (p?.kind === "xtream" && p.server && p.username) return p;
  if (p?.kind === "m3u" && p.url) return p;
  return null;
}

function parseProvider(text: string | null): Provider | null {
  try {
    return text ? validProvider(JSON.parse(text) as Provider) : null;
  } catch {
    return null;
  }
}

function parseProviders(text: string): SavedProvider[] {
  try {
    const list = JSON.parse(text) as SavedProvider[];
    return Array.isArray(list)
      ? list.filter((s) => typeof s?.id === "string" && validProvider(s.provider)).map((s) => ({ ...s, changedAt: Number(s.changedAt) || 0 }))
      : [];
  } catch {
    return [];
  }
}

const newProviderId = () => hex(randomBytes(6));

export const app = new App();

/** "2 hours ago" style, for "Updated …". */
export function ago(ms: number | undefined, now = Date.now()): string {
  if (!ms) return "never";
  const m = Math.round((now - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}
