// Symbol search for every symbol box (header, chart headers, watchlist): a
// ranked list under the box instead of the browser's datalist, which can only
// dump every symbol alphabetically. Typing filters and ranks (exact, then
// starts-with, then contains; ties go to your watchlist, then 24-hour volume);
// an empty box shows the watchlist and the busiest markets.

export interface SymbolEntry {
  symbol: string;
  /** Short name (BTC, xyz:NVDA) and quote or venue tag (USDT, HL). */
  name: string;
  tag: string;
  venue: string;
  /** 24-hour traded value in USD. */
  volumeUsd: number;
}

const LIMIT = 30;
let entries: SymbolEntry[] = [];
let favourites: () => string[] = () => [];

export function setSymbolEntries(e: SymbolEntry[]) {
  entries = e;
}

/** Every symbol the search knows (empty until the list has loaded). */
export const knownSymbols = () => new Set(entries.map((e) => e.symbol));

export function setFavourites(get: () => string[]) {
  favourites = get;
}

/** The part after a dex prefix: xyz:NVDA -> NVDA. */
const base = (name: string) => name.replace(/^[a-z0-9]+:/i, "").toUpperCase();

export function rankSymbols(all: SymbolEntry[], query: string, favs: string[], limit = LIMIT): SymbolEntry[] {
  const fav = new Map(favs.map((s, i) => [s, i]));
  const q = query.trim().toUpperCase().replace(/^HYPERLIQUID:/, "");
  const byFavThenVolume = (a: SymbolEntry, b: SymbolEntry) =>
    (fav.get(a.symbol) ?? Infinity) - (fav.get(b.symbol) ?? Infinity) || b.volumeUsd - a.volumeUsd;
  if (!q) {
    const favRows = all.filter((e) => fav.has(e.symbol)).sort(byFavThenVolume);
    const busiest = all.filter((e) => !fav.has(e.symbol)).sort((a, b) => b.volumeUsd - a.volumeUsd);
    return [...favRows, ...busiest].slice(0, limit);
  }
  const score = (e: SymbolEntry) => {
    const b = base(e.name);
    const sym = e.symbol.toUpperCase().replace(/^HYPERLIQUID:/, "");
    if (b === q || sym === q) return 0;
    if (b.startsWith(q)) return 1;
    if (sym.startsWith(q)) return 2;
    if (sym.includes(q)) return 3;
    return -1;
  };
  return all
    .map((e) => ({ e, s: score(e) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s || byFavThenVolume(a.e, b.e))
    .slice(0, limit)
    .map((x) => x.e);
}

export function fmtVolume(usd: number): string {
  if (!(usd > 0)) return "";
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(1)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(usd >= 1e8 ? 0 : 1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(0)}K`;
  return `$${usd.toFixed(0)}`;
}

let popup: HTMLUListElement | undefined;
let owner: HTMLInputElement | undefined;

function ensurePopup(): HTMLUListElement {
  if (popup) return popup;
  popup = document.createElement("ul");
  popup.className = "sym-popup";
  popup.setAttribute("role", "listbox");
  popup.hidden = true;
  // Keep focus in the input while clicking a result.
  popup.addEventListener("pointerdown", (e) => e.preventDefault());
  document.body.append(popup);
  return popup;
}

/** Ranked search under `input`; picking a result calls `onPick`. */
export function attachSymbolSearch(input: HTMLInputElement, onPick: (symbol: string) => void) {
  input.removeAttribute("list");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  let results: SymbolEntry[] = [];
  let highlight = -1;

  const close = () => {
    if (owner !== input) return;
    ensurePopup().hidden = true;
    input.setAttribute("aria-expanded", "false");
    owner = undefined;
  };
  const choose = (e: SymbolEntry) => {
    close();
    onPick(e.symbol);
  };
  const render = () => {
    const ul = ensurePopup();
    owner = input;
    // Until you type, the box still shows the current symbol: list favourites and the busiest instead.
    results = rankSymbols(entries, input.dataset.typed === "1" ? input.value : "", favourites());
    highlight = Math.min(highlight, results.length - 1);
    ul.replaceChildren(
      ...results.map((e, i) => {
        const li = document.createElement("li");
        li.className = "sym-item" + (i === highlight ? " on" : "");
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", String(i === highlight));
        li.innerHTML = `<b></b><small></small><span></span><em></em>`;
        li.querySelector("b")!.textContent = e.name;
        li.querySelector("small")!.textContent = e.tag;
        li.querySelector("span")!.textContent = e.venue;
        li.querySelector("em")!.textContent = fmtVolume(e.volumeUsd);
        li.onclick = () => choose(e);
        return li;
      }),
    );
    if (!results.length) {
      const li = document.createElement("li");
      li.className = "sym-empty";
      li.textContent = entries.length ? "No match. Enter still tries it as typed." : "Loading symbols…";
      ul.append(li);
    }
    const r = input.getBoundingClientRect();
    Object.assign(ul.style, { left: `${Math.round(r.left)}px`, top: `${Math.round(r.bottom + 4)}px`, minWidth: `${Math.max(260, Math.round(r.width))}px` });
    ul.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };

  input.addEventListener("focus", () => {
    input.dataset.typed = "0";
    highlight = -1;
    input.select();
    render();
  });
  input.addEventListener("input", () => {
    input.dataset.typed = "1";
    // The best match is highlighted, so Enter takes it.
    highlight = 0;
    render();
  });
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (e) => {
    if (ensurePopup().hidden || owner !== input) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = results.length;
      if (!n) return;
      highlight = e.key === "ArrowDown" ? (highlight + 1) % n : (highlight - 1 + n) % n;
      render();
      ensurePopup().children[highlight]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && highlight >= 0 && results[highlight]) {
      e.preventDefault();
      choose(results[highlight]);
    } else if (e.key === "Escape") {
      close();
    }
  });
}
