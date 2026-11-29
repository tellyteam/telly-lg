<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import CategoryRow from "../components/CategoryRow.svelte";
  import { arrange } from "../lib/categories";
  import { onDestroy, tick } from "svelte";
  import Art from "../components/Art.svelte";
  import { isTV } from "../lib/backend";
  import { playChannel } from "../lib/actions";
  import * as G from "../lib/guide";
  import type { Channel } from "../lib/model";
  import * as repo from "../lib/repo";
  import { app } from "../lib/state.svelte";
  import { attach, type Attached } from "../lib/video";

  const FAVOURITES = "★ Favourites";
  const ALL = "All channels";

  // The list keeps the order it opened with: pinning moves a category next time, not under the remote.
  const openedPinned = [...(app.categories.live?.pinned ?? [])];
  const groups = $derived(app.live ? arrange(app.live, { pinned: openedPinned, hidden: app.categories.live?.hidden ?? [] }) : []);
  const sections = $derived([
    { heading: "Pinned", list: groups.filter((g) => openedPinned.includes(g.name)) },
    { heading: "All categories", list: groups.filter((g) => !openedPinned.includes(g.name)) },
  ]);
  let notice = $state<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function togglePin(name: string) {
    const was = !!app.categories.live?.pinned.includes(name);
    app.togglePinned("live", name);
    notice = was ? `${name} unpinned` : `${name} pinned. It moves to the top next time you open Live TV.`;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = null), 3000);
  }

  // Start on the last channel watched. Favourites opens first when there are some (PLAYBACK.md,
  // Live TV's Favourites); otherwise the last channel's group, or the first category.
  const last = app.history.find((h) => h.live);
  const lastChannel = last ? last.items[last.index] : undefined;

  let category = $state(app.favouriteItems().live.length ? FAVOURITES
    : lastChannel && app.shownLive?.some((g) => g.name === lastChannel.group) ? lastChannel.group : app.shownLive?.[0]?.name ?? ALL);
  let filter = $state("");
  let selected = $state.raw<Channel | undefined>(lastChannel);
  let guide = $state<G.Programme[]>([]);
  let names = $state<Record<string, string>>({});
  let now = $state(Date.now());
  let list: HTMLDivElement;
  let width = $state(window.innerWidth);
  // Narrow windows have no preview column, so a click goes straight to full screen.
  const narrow = $derived(width < 1000);
  let filterInput: HTMLInputElement;

  const favourites = $derived(app.favouriteItems().live);
  const channels = $derived.by(() => {
    const base = category === FAVOURITES ? favourites
      : category === ALL ? (app.shownLive ?? []).flatMap((g) => g.items)
      : groups.find((g) => g.name === category)?.items ?? [];
    const q = filter.trim().toLowerCase();
    return q ? base.filter((c) => c.name.toLowerCase().includes(q)) : base;
  });
  const total = $derived((app.shownLive ?? []).reduce((n, g) => n + g.items.length, 0));
  const nn = $derived(G.nowNext(guide, now));

  // Show a few hundred rows at a time; "All channels" can run to thousands.
  let shown = $state(200);
  // A new category or filter starts at the top of its list.
  $effect(() => { void channels; shown = 200; if (list) list.scrollTop = 0; });

  // ---- Programme guide: fetched as rows come into view ----

  function visible(node: HTMLElement, c: Channel) {
    const io = new IntersectionObserver((entries) => {
      if (!entries[0].isIntersecting || names[c.id] !== undefined || !app.provider) return;
      io.disconnect();
      repo.programmes(app.provider, c).then((list) => {
        const n = G.nowNext(list, Date.now());
        names[c.id] = n.now?.title ?? "";
      });
    }, { root: list, rootMargin: "200px" });
    io.observe(node);
    return { destroy: () => io.disconnect() };
  }

  $effect(() => {
    const c = selected;
    guide = [];
    if (!c || !app.provider) return;
    let cancelled = false;
    repo.programmes(app.provider, c).then((l) => { if (!cancelled) guide = l; });
    return () => { cancelled = true; };
  });

  const clockTimer = setInterval(() => (now = Date.now()), 30_000);

  // ---- The mini player ----

  let mini = $state<HTMLVideoElement>();
  let engine: Attached | undefined;
  let miniError = $state<string | null>(null);
  let miniLoading = $state(false);
  let miniOn = $state(false);

  async function preview(c: Channel) {
    selected = c;
    miniOn = true;
    miniError = null;
    miniLoading = true;
    engine?.destroy();
    engine = undefined;
    await tick();
    if (!mini) return;
    const target = c;
    const a = await attach(mini, c.url, { live: true, onError: (m) => { if (selected === target) { miniError = m; miniLoading = false; } } });
    if (selected !== target) return a.destroy();
    engine = a;
    try { mini.volume = Number(localStorage.getItem("telly.volume") ?? "1"); } catch { /* default volume */ }
    mini.play().catch(() => {});
  }

  function stopPreview() {
    engine?.destroy();
    engine = undefined;
    miniOn = false;
  }

  /** Full screen: stop the preview first, since most providers allow one stream at a time. */
  function watch(c: Channel) {
    stopPreview();
    playChannel(c, channels.length ? channels : [c]);
  }

  // When the full player closes, the preview stays stopped until a channel is clicked again.
  // Hidden (Home, or another app over telly): the preview stops, and stays stopped until a channel is
  // chosen again, as when the full player closes.
  const onVisibility = () => { if (document.hidden) stopPreview(); };
  document.addEventListener("visibilitychange", onVisibility);

  onDestroy(() => {
    stopPreview();
    clearInterval(clockTimer);
    document.removeEventListener("visibilitychange", onVisibility);
  });

  /** A category, starting from its first channel on a TV (where the remote enters the list at the selected one). */
  function pick(name: string) {
    if (isTV && name !== category) { selected = undefined; stopPreview(); }
    category = name;
  }

  function onkeydown(e: KeyboardEvent) {
    if (app.player) return;
    const mod = e.metaKey;
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      filterInput.focus();
      return;
    }
    // On a TV, only keys meant for the channel list: not OK on a category or a button beside the
    // preview, and not arrows the remote has already used to move focus (tv.ts).
    const target = e.target as HTMLElement;
    if (isTV && target !== document.body && !target.closest?.(".chlist")) return;
    if (e.defaultPrevented) return;
    if (e.target instanceof HTMLInputElement && e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
    const i = selected ? channels.findIndex((c) => c.id === selected!.id) : -1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = channels[Math.min(channels.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))];
      if (next) {
        selected = next;
        stopPreview();
        tick().then(() => list.querySelector(".ch.sel")?.scrollIntoView({ block: "nearest" }));
      }
    } else if (e.key === "Enter" && selected) {
      e.preventDefault();
      watch(selected);
    } else if (e.key === " " && selected && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      if (miniOn) stopPreview(); else void preview(selected);
    }
  }

  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const minsLeft = (p: G.Programme) => Math.max(0, Math.round((p.end - now) / 60_000));
  const number = (c: Channel) => channels.findIndex((x) => x.id === c.id) + 1;
</script>

<svelte:window {onkeydown} bind:innerWidth={width} />

<div class="live">
  {#if notice}<div class="notice live-notice" role="status">{notice}</div>{/if}
  <!-- The same category rows as Films and Series: on a TV the channels follow focus, and ◀ from them returns to the category shown. -->
  <div class="col cats" data-focus-column data-categories data-focus-enter=".cat[aria-current]; .cat">
    <h2>Live TV</h2>
    <CategoryRow name={FAVOURITES} badge={{ count: favourites.length }} selected={category === FAVOURITES}
      onclick={() => pick(FAVOURITES)} onfocus={() => isTV && pick(FAVOURITES)} />
    <CategoryRow name={ALL} badge={{ count: total }} selected={category === ALL} onclick={() => pick(ALL)} onfocus={() => isTV && pick(ALL)} />
    {#each sections as { heading, list } (heading)}
      {#if list.length}<div class="cats-heading">{heading}</div>{/if}
      {#each list as g (g.name)}
        <CategoryRow name={g.name} badge={{ count: g.items.length }} pinned={!!app.categories.live?.pinned.includes(g.name)} selected={category === g.name}
          onclick={() => pick(g.name)} onfocus={() => isTV && pick(g.name)} onpin={() => togglePin(g.name)} />
      {/each}
    {/each}
  </div>

  <div class="col chlist" data-focus-column bind:this={list} data-focus-enter=".ch.sel; .ch">
    <div class="filter"><label class="search-box"><span><Icon name="search" /></span><input bind:this={filterInput} bind:value={filter} placeholder="Filter {category === ALL ? 'all channels' : category}" spellcheck="false" />
      <kbd>⌘F</kbd></label></div>
    {#each channels.slice(0, shown) as c, i (c.id)}
      {@const fav = app.isFavourite("live", c.id)}
      <!-- Live TV opens on the channel list (the selected channel, else the first), not on Watch. -->
      <div class="ch" class:sel={selected?.id === c.id} role="button" tabindex="0" use:visible={c}
        data-autofocus={(selected ? selected.id === c.id : i === 0) || undefined}
        onfocus={() => { if (isTV && selected?.id !== c.id) { selected = c; stopPreview(); } }}
        onclick={() => (narrow || isTV ? watch(c) : preview(c))} ondblclick={() => watch(c)} onkeydown={(e) => e.key === "Enter" && !e.defaultPrevented && watch(c)}>
        <span class="num">{i + 1}</span>
        <span class="logo"><Art src={c.logo} title={c.name} fit="contain" /></span>
        <span class="nm">{c.name}<small>{names[c.id] ?? " "}</small></span>
        <!-- On a TV the ★ only shows; Favourite beside the preview changes it. -->
        <button class="star" class:on={fav} tabindex={isTV ? -1 : undefined} title={fav ? "Remove from favourites" : "Add to favourites"}
          onclick={(e) => { e.stopPropagation(); app.toggleFavourite("live", c.id); }}>★</button>
      </div>
    {:else}
      <div class="empty" style="padding:20px 10px">{category === FAVOURITES ? (isTV ? "Choose ☆ Favourite beside a channel's preview to add it here." : "Click ★ next to a channel to add it here.") : filter ? "No channels match." : "No channels in this category."}</div>
    {/each}
    {#if shown < channels.length}<button class="btn small" style="margin:10px" onclick={() => (shown += 400)}>Show more ({(channels.length - shown).toLocaleString()} left)</button>{/if}
  </div>

  <div class="col preview" data-focus-column>
    {#if selected}
      <div class="mini" role="button" tabindex="-1" onclick={() => (miniOn ? watch(selected!) : preview(selected!))} ondblclick={() => watch(selected!)} onkeydown={() => {}}>
        {#if miniOn}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video bind:this={mini} playsinline onplaying={() => (miniLoading = false)}></video>
          <span class="live-dot">LIVE</span>
          {#if miniLoading && !miniError}<div class="msg"><div class="spinner"></div></div>{/if}
          {#if miniError}<div class="msg">{miniError}</div>{/if}
          <span class="expand"><Icon name="expand" /> Full screen · double-click or Enter</span>
        {:else}
          <div class="msg"><span><b style="font-size:28px">▶</b><br />{isTV ? "OK to watch · ▶ to preview" : "Click to preview · Enter for full screen"}</span></div>
        {/if}
      </div>
      <h4>{number(selected) || ""}{number(selected) ? " · " : ""}{selected.name}</h4>
      <div class="btns">
        <button class="btn primary small" onclick={() => watch(selected!)}>▶ Watch</button>
        <button class="btn small" class:on={app.isFavourite("live", selected.id)} onclick={() => app.toggleFavourite("live", selected!.id)}>{app.isFavourite("live", selected.id) ? "★ Favourite" : "☆ Favourite"}</button>
      </div>
      <div class="guide">
        {#each guide.filter((p) => p.end > now).slice(0, 6) as p (p.start)}
          {@const isNow = p === nn.now}
          <div class="slot" class:now={isNow}>
            <time>{time(p.start)}</time>
            <div><b>{p.title}</b>
              {#if isNow}<div class="progress" style="margin:6px 0 2px"><i style:width="{G.progress(p, now) * 100}%"></i></div>
                <p>{minsLeft(p)} min left{p.description ? ` · ${p.description}` : ""}</p>
              {:else if p.description}<p>{p.description}</p>{/if}</div>
          </div>
        {:else}
          <div class="hint">{app.provider?.kind === "m3u" ? "Programme guides for M3U playlists aren't supported yet." : "No programme guide for this channel."}</div>
        {/each}
      </div>
    {:else}
      <div class="empty" style="padding:30px 0">{isTV ? "Press OK on a channel to watch it. ▲ ▼ move through the list; CH + / − change channel while watching." : "Click a channel to preview it. Double-click, or press Enter, to watch full screen. ↑ ↓ move through the list."}</div>
    {/if}
  </div>
</div>
