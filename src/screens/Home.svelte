<script lang="ts">
  import { isNew } from "../lib/news";
  import { tick } from "svelte";
  import Art from "../components/Art.svelte";
  import Card from "../components/Card.svelte";
  import Row from "../components/Row.svelte";
  import TopBar from "../components/TopBar.svelte";
  import type { Channel, Series } from "../lib/model";
  import * as P from "../lib/playback";
  import { app } from "../lib/state.svelte";
  import { playChannel, playFilm } from "../lib/actions";
  import { focus } from "../lib/tv";

  // Something still to watch: a finished film or series never leads Home (PLAYBACK.md).
  const continuing = $derived(app.history.filter((h) => P.inContinue(h, app.progressOf)));
  const pick = $derived(continuing[0]);
  const pickIndex = $derived(pick ? P.continueIndex(pick, app.progressOf) : 0);
  const pickItem = $derived(pick?.items[pickIndex]);
  const pickProgress = $derived(pickItem ? app.progressOf(pickItem.url) : undefined);
  const pickSeries = $derived(pick?.seriesId ? app.seriesItem(pick.seriesId) : undefined);
  const nextUp = $derived(!!pick && pickIndex !== pick.index);

  const favs = $derived(app.favouriteItems());
  const newFilms = $derived(app.recentlyAdded(app.shownFilms));
  const newSeries = $derived(app.recentlyAdded(app.shownSeries));
  // NEW on titles added since Recently added on Films or Series was last looked at. Showing Home doesn't count as looking.
  const isNewSince = (kind: "films" | "series", added: number | undefined) => { const r = app.seen[kind]?.recent ?? 0; return r > 0 && isNew(added, r); };
  // Nothing to pick up yet: the billboard features the newest film, as on the Fire TV app.
  const featured = $derived(newFilms[0]);

  const openSeries = (s: Series) => app.go({ name: "seriesDetail", series: s });
  const openFilm = (f: Channel) => app.go({ name: "filmDetail", film: f });
  /** Not now: focus moves down to the row below (or back up) before the card goes, not off to the side menu. */
  function closeReminder(e: MouseEvent) {
    const card = (e.currentTarget as HTMLElement).closest("section");
    const below = card?.nextElementSibling?.querySelector<HTMLElement>("button, [tabindex='0']");
    const above = card?.previousElementSibling?.querySelector<HTMLElement>("button");
    (below ?? above)?.focus();
    app.closePlusReminder();
  }

  // ---- Taking titles off a row with the remote (TVs) ----
  // The ✕ on a card is for a mouse; a remote can't reach it. Each row that allows it ends in Remove…,
  // which puts the row in Remove mode: OK on a card takes it off, Done or Back finishes. Only arrows,
  // OK and Back, so it works the same on every TV's remote.
  type Removable = "continue" | "list" | "channels";
  let removing = $state<Removable | null>(null);
  const toggleRemoving = (row: Removable) => (removing = removing === row ? null : row);

  /** Takes the focused card off, and moves focus to the card that takes its place (or Done). */
  async function removeFocused(remove: () => void) {
    const card = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".card");
    const sibling = (el: Element | null | undefined) => el instanceof HTMLElement && el.classList.contains("card") ? el : undefined;
    const after = sibling(card?.nextElementSibling), before = sibling(card?.previousElementSibling);
    const next = after && !after.classList.contains("remove-tile") ? after : before ?? after;
    remove();
    await tick();
    if (next && document.contains(next)) focus(next);
  }

  // A row emptied: Remove mode ends with it.
  $effect(() => {
    if (removing === "continue" && !continuing.length) removing = null;
    if (removing === "list" && !favs.series.length && !favs.films.length) removing = null;
    if (removing === "channels" && !favs.live.length) removing = null;
  });

  /** Back finishes Remove mode before it does anything else. */
  function onkeydowncapture(e: KeyboardEvent) {
    if (removing && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      removing = null;
    }
  }

  function badge(h: P.LastWatched) {
    if (h.live) return "Live";
    if (P.isFilm(h)) return "Film";
    if (h.newEpisodes) return "New episodes";
    const c = P.current(h);
    const s = c.group.replace(/^Season /, "S");
    const e = c.name.match(/^E(\d+)/)?.[1];
    return e ? `${s}:E${e}` : s;
  }
</script>

<svelte:window {onkeydowncapture} />

<div class="screen">
  <TopBar />
  {#if pick && pickItem}
    <!-- The billboard, as on the Fire TV app: what to watch next, its place, and Resume. -->
    <section class="hero">
      <div class="art"><div class="fade"><Art src={pickSeries?.cover ?? pick.art ?? pickItem.logo} title={pick.heading} /></div></div>
      <div class="copy">
        <div class="eyebrow">{pick.live ? "Last watched" : pick.newEpisodes ? "New episodes" : nextUp ? "Up next" : "Continue watching"}</div>
        <div class="title-xl">{pick.live || P.isFilm(pick) ? pickItem.name : pick.heading}</div>
        <div class="meta"><span>{pick.live ? "Live TV" : P.isFilm(pick) ? "Film" : `${pickItem.group} · ${pickItem.name}`}</span></div>
        {#if pickProgress && !pick.live && !P.finished(pickProgress, P.isFilmUrl(pickItem.url))}
          <div class="hero-progress"><div class="progress"><i style:width="{P.fraction(pickProgress) * 100}%"></i></div></div>
        {/if}
        <div class="btns">
          <button class="btn primary" onclick={() => app.resume(pick)}>▶ {pick.live ? "Watch" : pickProgress && P.resumePosition(pickProgress, P.isFilmUrl(pickItem.url)) ? "Resume" : "Play"}</button>
          {#if pickSeries}<button class="btn" onclick={() => openSeries(pickSeries)}>Episodes</button>{/if}
        </div>
      </div>
    </section>
  {:else}
    <section class="hero">
      {#if featured}<div class="art"><div class="fade"><Art src={featured.logo} title={featured.name} /></div></div>{/if}
      <div class="copy">
        <div class="eyebrow">Welcome to telly</div>
        <div class="title-xl">{featured?.name ?? (app.provider?.kind === "m3u" ? "Live TV" : "Live TV, films and series")}</div>
        <div class="meta"><span>{featured ? "Recently added film" : "Pick something below to get started"}</span></div>
        <div style="height:16px"></div>
        {#if featured}<div class="btns"><button class="btn primary" onclick={() => playFilm(featured)}>▶ Play</button></div>{/if}
      </div>
    </section>
  {/if}

  {#if app.plusReminder}
    <!-- Home's one reminder of telly Plus, a few days after it was first offered. Closing it is for good. -->
    <section class="plus-reminder">
      <b>Pick up where you left off on your other devices</b>
      <p>With telly Plus: Sync across your devices.</p>
      <div class="btns">
        <button class="btn primary" onclick={() => (app.plusOffer = true)}>See telly Plus</button>
        <button class="btn" onclick={closeReminder}>Not now</button>
      </div>
    </section>
  {/if}

  {#if continuing.length}
    <Row title="Continue watching" variant="landscape" removing={removing === "continue"} onRemoving={() => toggleRemoving("continue")}>
      {#each continuing.slice(0, 20) as h (P.slot(h))}
        {@const item = h.items[P.continueIndex(h, app.progressOf)]}
        {@const p = app.progressOf(item.url)}
        <Card variant="landscape" title={h.live ? item.name : P.isFilm(h) ? item.name : h.heading} image={h.art ?? item.logo}
          badge={badge(h)} progress={!h.live && p ? P.fraction(p) : undefined} playable={removing !== "continue"} removing={removing === "continue"}
          onclick={() => (removing === "continue" ? removeFocused(() => app.removeFromHistory(h)) : app.resume(h))}
          onremove={() => app.removeFromHistory(h)} />
      {/each}
    </Row>
  {/if}
  {#if favs.series.length || favs.films.length}
    <Row title="My List" onSeeAll={() => app.go({ name: "mylist" })} removing={removing === "list"} onRemoving={() => toggleRemoving("list")}>
      {#each favs.series as s (s.id)}<Card title={s.name} image={s.cover} fav={{ kind: "series", id: s.id }} dimmed removing={removing === "list"}
        onclick={() => (removing === "list" ? removeFocused(() => app.toggleFavourite("series", s.id)) : openSeries(s))} />{/each}
      {#each favs.films as f (f.id)}<Card title={f.name} image={f.logo} fav={{ kind: "film", id: f.id }} dimmed removing={removing === "list"}
        onclick={() => (removing === "list" ? removeFocused(() => app.toggleFavourite("film", f.id)) : openFilm(f))} />{/each}
    </Row>
  {/if}
  {#if favs.live.length}
    <Row title="Favourite channels" variant="chan" removing={removing === "channels"} onRemoving={() => toggleRemoving("channels")}>
      {#each favs.live as c (c.id)}<Card variant="chan" title={c.name} image={c.logo} playable={removing !== "channels"} removing={removing === "channels"}
        onclick={() => (removing === "channels" ? removeFocused(() => app.toggleFavourite("live", c.id)) : playChannel(c, favs.live))} />{/each}
    </Row>
  {/if}
  {#if newFilms.length}
    <Row title="Recently added films" onSeeAll={() => app.go({ name: "films" })}>
      {#each newFilms as f (f.id)}<Card title={f.name} image={f.logo} fav={{ kind: "film", id: f.id }} badge={isNewSince("films", f.added) ? "NEW" : undefined} onclick={() => openFilm(f)} />{/each}
    </Row>
  {/if}
  {#if newSeries.length}
    <Row title="Recently updated series" onSeeAll={() => app.go({ name: "series" })}>
      {#each newSeries as s (s.id)}<Card title={s.name} image={s.cover} fav={{ kind: "series", id: s.id }} badge={isNewSince("series", s.added) ? "NEW" : undefined} onclick={() => openSeries(s)} />{/each}
    </Row>
  {/if}
  {#if !app.live && app.refreshing}
    <div class="empty"><b>Loading your lists…</b>The first load can take a minute with a big provider. After that telly opens instantly.</div>
  {/if}
</div>

<style>
  .plus-reminder { margin: 12px 40px 12px var(--pad); max-width: 720px; padding: 20px; border-radius: 16px; background: var(--surface);
    display: flex; flex-direction: column; gap: 8px; }
  .plus-reminder b { font-size: 18px; }
  .plus-reminder p { margin: 0; color: var(--muted); font-size: 15px; }
  .plus-reminder .btns { margin-top: 4px; }
</style>
