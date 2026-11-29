<script lang="ts">
  import { tick, untrack } from "svelte";
  import Card from "../components/Card.svelte";
  import CategoryRow from "../components/CategoryRow.svelte";
  import Icon from "../components/Icon.svelte";
  import LazyGrid from "../components/LazyGrid.svelte";
  import LazyRows from "../components/LazyRows.svelte";
  import Row from "../components/Row.svelte";
  import { arrange } from "../lib/categories";
  import type { Channel, Group, Series } from "../lib/model";
  import { APPEARED, count, isNew, looked, noSeen } from "../lib/news";
  import * as P from "../lib/playback";
  import { app } from "../lib/state.svelte";
  import { focus } from "../lib/tv";

  /**
   * Films or Series: a category rail beside the posters (Overview, My List, Recently added, pinned
   * categories, then the rest), with what's new since the user last looked. The same page as on
   * Fire TV (CatalogScreen there).
   */
  let { kind }: { kind: "films" | "series" } = $props();
  // App.svelte draws the page afresh for each route, so what it opened with stays put.
  const opened = untrack(() => ({ kind, pinned: [...(app.categories[kind]?.pinned ?? [])], seen: app.seen[kind] }));

  type Item = Channel | Series;
  const OVERVIEW = "overview", MY_LIST = "mylist", RECENT = "recent";
  const cat = (name: string) => `c:${name}`;
  const nameOf = (entry: string) => (entry.startsWith("c:") ? entry.slice(2) : null);
  const ROW = 24, RECENT_LIMIT = 120;

  const all = $derived((kind === "films" ? app.films : app.series) as Group<Item>[] | null);
  const prefs = $derived(app.categories[kind]);
  const seen = $derived(app.seen[kind] ?? noSeen());
  // The rail keeps the order it opened with: pinning moves a category next time, not under the remote.
  const openedPinned = opened.pinned;
  const shown = $derived(all ? arrange(all, { pinned: openedPinned, hidden: prefs?.hidden ?? [] }) : []);
  const pinnedShown = $derived(shown.filter((g) => openedPinned.includes(g.name)));
  const restShown = $derived(shown.filter((g) => !openedPinned.includes(g.name)));
  const byName = $derived(new Map(shown.map((g) => [g.name, g])));
  const isPinned = (name: string) => !!prefs?.pinned.includes(name);
  const sections = $derived([{ heading: "Pinned", list: pinnedShown }, { heading: "All categories", list: restShown }]);

  const favKind = opened.kind === "films" ? "film" : "series";
  const myList = $derived(app.favouriteItems()[kind === "films" ? "films" : "series"] as Item[]);
  const recent = $derived(app.recentlyAdded(shown, RECENT_LIMIT) as Item[]);
  // Series with an episode in progress, newest first (Overview's first row, as before).
  const watching = $derived(kind === "series"
    ? app.history.filter((h) => h.seriesId && !h.live).map((h) => app.seriesItem(h.seriesId!)).filter((s): s is Series => !!s)
    : []);

  type Badge = { count: number } | { new: number } | "appeared";
  const badges = $derived.by(() => {
    const out = new Map<string, Badge>();
    for (const g of shown) {
      const before = seen.seen[g.name];
      const n = count(g.items, before);
      out.set(cat(g.name), before === APPEARED ? "appeared" : n ? { new: n } : { count: g.items.length });
    }
    if (seen.recent > 0) {
      const ids = new Set<string>();
      for (const g of shown) for (const i of g.items) if ((i.added ?? 0) > seen.recent) ids.add(i.id);
      if (ids.size) out.set(RECENT, { new: ids.size });
    }
    return out;
  });

  const valid = (entry: string | undefined): entry is string => !!entry && ([OVERVIEW, MY_LIST, RECENT].includes(entry) || byName.has(nameOf(entry) ?? ""));
  // Opens where the user left off; the first time, on Overview (the rows as before).
  let selected = $state(untrack(() => (valid(opened.seen?.last) ? opened.seen!.last! : OVERVIEW)));
  let focused = $state<string | null>(null);
  let filter = $state("");
  let sort = $state<"provider" | "newest" | "az">("provider");
  // Set when See all on Overview opened a category, so Back returns there.
  let fromOverview = $state<string | null>(null);
  let pane = $state<HTMLDivElement>();
  let rail = $state<HTMLDivElement>();
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  // What the pane compares against: "seen" as it was when this entry opened, so NEW tags don't
  // vanish while the user is looking.
  let openedWith = $state.raw(opened.seen ?? noSeen());

  function select(entry: string) {
    if (entry === selected) return;
    openedWith = app.seen[kind] ?? noSeen();
    selected = entry;
    sort = "provider";
  }

  function lookedAt(entry: string) {
    if (entry === RECENT) return app.updateSeen(kind, (s) => ({ ...s, recent: looked(recent, s.recent) }));
    const name = nameOf(entry);
    const g = name ? byName.get(name) : undefined;
    if (g) app.updateSeen(kind, (s) => ({ ...s, seen: { ...s.seen, [g.name]: looked(g.items, s.seen[g.name]) } }));
  }

  // The posters follow the rail after a short pause, so holding ▼ doesn't draw every category on the way.
  $effect(() => {
    const entry = focused;
    if (!entry || entry === selected || filter) return;
    const t = setTimeout(() => { fromOverview = null; select(entry); }, 300);
    return () => clearTimeout(t);
  });
  // Looking means three seconds on screen (or opening a title from it); remembered as the last entry.
  $effect(() => {
    const entry = selected;
    untrack(() => app.updateSeen(kind, (s) => (s.last === entry ? s : { ...s, last: entry })));
    const t = setTimeout(() => lookedAt(entry), 3000);
    return () => clearTimeout(t);
  });

  /** Into the posters, on the first one (the newest new one when there are any). */
  async function enterPane(entry: string) {
    filter = "";
    if (entry !== selected) fromOverview = null;
    select(entry);
    await tick();
    const first = pane?.querySelector<HTMLElement>(".card");
    if (first) focus(first);
  }

  function railKey(entry: string, e: KeyboardEvent) {
    // tv.ts has already moved focus by now: make sure it lands on this entry's posters.
    if (e.key === "ArrowRight") void enterPane(entry);
  }

  function togglePin(name: string) {
    const was = isPinned(name);
    app.togglePinned(kind, name);
    notice = was ? `${name} unpinned` : `${name} pinned. It moves to the top next time you open ${kind === "films" ? "Films" : "Series"}.`;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = null), 3000);
  }

  function open(item: Item) {
    lookedAt(selected);
    if (kind === "films") app.go({ name: "filmDetail", film: item as Channel });
    else app.go({ name: "seriesDetail", series: item as Series });
  }
  const image = (item: Item) => ("cover" in item ? item.cover : (item as Channel).logo);

  /** Back from the posters returns to the rail (or to Overview, after See all), before it leaves the page. */
  function onkeydowncapture(e: KeyboardEvent) {
    if (e.key !== "Escape" || !pane?.contains(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    if (fromOverview && selected !== OVERVIEW) {
      const back = fromOverview;
      fromOverview = null;
      select(OVERVIEW);
      tick().then(() => {
        const card = [...(pane?.querySelectorAll<HTMLElement>(".row-wrap") ?? [])].find((r) => r.dataset.group === back)?.querySelector<HTMLElement>(".seeall");
        const el = card ?? pane?.querySelector<HTMLElement>(".card");
        if (el) focus(el);
      });
      return;
    }
    const el = rail?.querySelector<HTMLElement>(".cat[aria-current]");
    if (el) focus(el);
  }

  // What the pane shows.
  const category = $derived(nameOf(selected));
  const results = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return null;
    const out: Item[] = [], ids = new Set<string>();
    for (const g of shown) for (const i of g.items) if (!ids.has(i.id) && i.name.toLowerCase().includes(q)) { ids.add(i.id); out.push(i); }
    return out.slice(0, 200);
  });
  type Cell = { heading: string; accent: boolean } | { item: Item; isNew: boolean };
  const banded = (fresh: Item[], rest: Item[], restHeading: string): Cell[] => fresh.length
    ? [{ heading: `New since you looked · ${fresh.length}`, accent: true }, ...fresh.map((item) => ({ item, isNew: true })),
       ...(rest.length ? [{ heading: restHeading, accent: false }, ...rest.map((item) => ({ item, isNew: false }))] : [])]
    : rest.map((item) => ({ item, isNew: false }));
  const cells = $derived.by((): Cell[] => {
    if (results) return results.map((item) => ({ item, isNew: false }));
    if (selected === MY_LIST) return myList.map((item) => ({ item, isNew: false }));
    if (selected === RECENT) {
      const before = openedWith.recent;
      const fresh = before > 0 ? recent.filter((i) => (i.added ?? 0) > before) : [];
      return banded(fresh, recent.filter((i) => !fresh.includes(i)), "Earlier");
    }
    const g = category ? byName.get(category) : undefined;
    if (!g) return [];
    const before = openedWith.seen[g.name];
    const fresh = g.items.filter((i) => isNew(i.added, before)).sort((a, b) => (b.added ?? 0) - (a.added ?? 0));
    let rest = g.items.filter((i) => !fresh.includes(i));
    if (sort === "az") rest = [...rest].sort((a, b) => a.name.localeCompare(b.name));
    if (sort === "newest") rest = [...rest].sort((a, b) => (b.added ?? 0) - (a.added ?? 0));
    return banded(fresh, rest, `All of ${g.name}`);
  });
  const newCount = $derived(cells.filter((c) => "item" in c && c.isNew).length);
  const meta = (total: number) => {
    const what = kind === "series" ? "new or updated" : "new";
    return `${total.toLocaleString()} ${kind}${newCount ? ` · ${newCount} ${what} since you looked` : ""}`;
  };
  const rowTitle = (name: string) => {
    const b = badges.get(cat(name));
    return b && typeof b === "object" && "new" in b ? `${name} · ${b.new} new` : name;
  };
</script>

<div class="live browse" onkeydowncapture={onkeydowncapture}>
  <div class="col cats" data-focus-column data-categories data-focus-enter=".cat[aria-current]; .cat" bind:this={rail}>
    <h2>{kind === "films" ? "Films" : "Series"}</h2>
    {#if all}
      <div class="filter"><label class="search-box"><span><Icon name="search" /></span><input bind:value={filter} placeholder="Search {kind}" spellcheck="false" /></label></div>
      <CategoryRow name="Overview" selected={!results && selected === OVERVIEW} autofocus={selected === OVERVIEW}
        onclick={() => enterPane(OVERVIEW)} onfocus={() => (focused = OVERVIEW)} onkeydown={(e) => railKey(OVERVIEW, e)} />
      <CategoryRow name="My List" badge={{ count: myList.length }} selected={!results && selected === MY_LIST} autofocus={selected === MY_LIST}
        onclick={() => enterPane(MY_LIST)} onfocus={() => (focused = MY_LIST)} onkeydown={(e) => railKey(MY_LIST, e)} />
      <CategoryRow name="Recently added" badge={badges.get(RECENT)} selected={!results && selected === RECENT} autofocus={selected === RECENT}
        onclick={() => enterPane(RECENT)} onfocus={() => (focused = RECENT)} onkeydown={(e) => railKey(RECENT, e)} />
      {#each sections as { heading, list } (heading)}
        {#if list.length}<div class="cats-heading">{heading}</div>{/if}
        {#each list as g (g.name)}
          {@const entry = cat(g.name)}
          <CategoryRow name={g.name} badge={badges.get(entry) ?? { count: g.items.length }} pinned={isPinned(g.name)}
            selected={!results && selected === entry} autofocus={selected === entry}
            onclick={() => enterPane(entry)} onfocus={() => (focused = entry)} onkeydown={(e) => railKey(entry, e)} onpin={() => togglePin(g.name)} />
        {/each}
      {/each}
    {/if}
  </div>

  <div class="col pane" data-focus-column data-focus-enter=".grid .card; .card" bind:this={pane}>
    {#if !all}
      <div class="empty"><b>Loading {kind}…</b>The first load can take a minute with a big provider.</div>
    {:else if !all.length}
      <div class="empty"><b>Nothing here</b>Your provider doesn't list any {kind}.</div>
    {:else if !results && selected === OVERVIEW}
      {#key selected}
        {#if watching.length}
          <Row title="Continue watching">
            {#each watching as s (s.id)}
              {@const h = app.seriesHistory(s.id)}
              {@const p = h ? app.progressOf(P.current(h).url) : undefined}
              <Card title={s.name} image={s.cover} progress={p ? P.fraction(p) : undefined} fav={{ kind: "series", id: s.id }} onclick={() => open(s)} />
            {/each}
          </Row>
        {/if}
        <LazyRows items={shown}>
          {#snippet row(g: Group<Item>)}
            <div class="row-wrap" data-group={g.name} style="display:contents">
              <Row title={rowTitle(g.name)} onSeeAll={g.items.length > ROW ? () => void enterPane(cat(g.name)).then(() => (fromOverview = g.name)) : undefined}>
                {#each g.items.slice(0, ROW) as item (item.id)}
                  <Card title={item.name} image={image(item)} fav={{ kind: favKind, id: item.id }}
                    badge={isNew(item.added, openedWith.seen[g.name]) ? "NEW" : undefined} onclick={() => open(item)} />
                {/each}
              </Row>
            </div>
          {/snippet}
        </LazyRows>
      {/key}
    {:else}
      <div class="page-head">
        <h2>{results ? "Search" : selected === MY_LIST ? "My List" : selected === RECENT ? "Recently added" : category}</h2>
        <span class="sub">{results ? (results.length ? `${results.length} matches` : `No matches for “${filter.trim()}”`)
          : selected === MY_LIST ? (myList.length ? `${myList.length} ${kind}` : "Nothing yet: add titles with ♥ on their page")
          : meta(selected === RECENT ? recent.length : byName.get(category ?? "")?.items.length ?? 0)}</span>
        {#if !results && category}
          <div class="pane-chips">
            <button class="chip" class:sel={isPinned(category)} onclick={() => togglePin(category!)}>{isPinned(category) ? "Pinned ✓" : "Pin"}</button>
            <button class="chip" class:sel={sort === "provider"} onclick={() => (sort = "provider")}>Provider order</button>
            {#if byName.get(category)?.items.some((i) => i.added)}<button class="chip" class:sel={sort === "newest"} onclick={() => (sort = "newest")}>Newest</button>{/if}
            <button class="chip" class:sel={sort === "az"} onclick={() => (sort = "az")}>A–Z</button>
          </div>
        {/if}
      </div>
      {#key `${selected}|${results ? "q" : ""}|${sort}`}
        <LazyGrid items={cells}>
          {#snippet cell(c: Cell)}
            {#if "heading" in c}<div class="grid-heading" class:accent={c.accent}>{c.heading}</div>
            {:else}<Card title={c.item.name} image={image(c.item)} fav={{ kind: favKind, id: c.item.id }} badge={c.isNew ? "NEW" : undefined} onclick={() => open(c.item)} />{/if}
          {/snippet}
        </LazyGrid>
      {/key}
    {/if}
  </div>
  {#if notice}<div class="notice" role="status">{notice}</div>{/if}
</div>
