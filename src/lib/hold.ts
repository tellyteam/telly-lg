/**
 * Holding OK on [node] (600 ms) runs [onhold] instead of a click; a short press still clicks, on
 * release. LG remotes have no ☰ Menu key, so this is how a category is pinned from its row.
 */
export function holdOk(node: HTMLElement, onhold: (() => void) | undefined) {
  let fn = onhold;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let down = false, held = false;
  const keydown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !fn) return;
    // The click comes on release instead, once it's clear this isn't a hold.
    e.preventDefault();
    if (down) return; // the remote repeats while held
    down = true;
    held = false;
    timer = setTimeout(() => { held = true; fn?.(); }, 600);
  };
  const keyup = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !down) return;
    down = false;
    clearTimeout(timer);
    if (!held) node.click();
  };
  const blur = () => { down = false; clearTimeout(timer); };
  node.addEventListener("keydown", keydown);
  node.addEventListener("keyup", keyup);
  node.addEventListener("blur", blur);
  return {
    update(next: (() => void) | undefined) { fn = next; },
    destroy() {
      clearTimeout(timer);
      node.removeEventListener("keydown", keydown);
      node.removeEventListener("keyup", keyup);
      node.removeEventListener("blur", blur);
    },
  };
}
