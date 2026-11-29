<script lang="ts">
  import { holdOk } from "../lib/hold";

  /**
   * One category in a page's category column (Live TV, Films, Series): a count, how many are new,
   * or a dot for a new category on the right; a pin mark when pinned. OK opens it; holding OK runs
   * [onpin]. The same row as on Fire TV (CategoryRailItem there).
   */
  let { name, title = name, badge, selected = false, pinned = false, autofocus = false, onclick, onfocus, onpin, onkeydown }: {
    name: string;
    title?: string;
    badge?: { count: number } | { new: number } | "appeared";
    selected?: boolean;
    pinned?: boolean;
    /** The stop the page starts on. */
    autofocus?: boolean;
    onclick: () => void;
    onfocus?: () => void;
    onpin?: () => void;
    onkeydown?: (e: KeyboardEvent) => void;
  } = $props();
</script>

<button class="cat" class:sel={selected} aria-current={selected || undefined} data-autofocus={autofocus || undefined} {title} {onclick} {onfocus} {onkeydown} use:holdOk={onpin}>
  <span>{#if pinned}<i class="pin" aria-label="Pinned"></i>{/if}{name}</span>
  {#if badge === "appeared"}<b class="dot" aria-label="New category"></b>
  {:else if badge && "new" in badge}<b class="new">{badge.new} new</b>
  {:else if badge}<span>{badge.count.toLocaleString()}</span>
  {:else}<span></span>{/if}
</button>
