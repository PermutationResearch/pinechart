// The Trenches button: a menu of Market Desk's pages (the Robinhood Trenches
// app, a separate local server). A page opens in this tab, so the browser's
// Back button returns to the charts (Market Desk forbids being framed, so it
// can't open inside pinechart); Cmd/Ctrl-click still opens a new tab. Opening
// the menu checks whether Market Desk is running and, if not, says how to
// start it.

import { TRENCHES_URL } from "./config";

export const TRENCHES_PAGES: { path: string; name: string; what: string }[] = [
  { path: "/", name: "Robinhood Chain", what: "Live token tape: wallet activity on Robinhood Chain" },
  { path: "/hyperliquid", name: "Hyperliquid", what: "Daily forecast watch, market radar, fills, book moves" },
  { path: "/stocks", name: "Stocks on chain", what: "Tokenized stocks by trading activity and reference price" },
  { path: "/portfolio", name: "Portfolio Lab", what: "Model portfolios, concentration, scenario shocks" },
  { path: "/verify", name: "Verify token", what: "Check a Robinhood Chain token contract" },
  { path: "/account", name: "Wallet", what: "Sign in with a wallet on Robinhood Chain" },
];

export const START_COMMAND = "cd ~/hyper-stigmergic-morphogenesisII/web/market-desk && npm start";

/** Whether Market Desk answers at all (its health route; an opaque reply still means it's up). */
async function running(): Promise<boolean> {
  try {
    await fetch(`${TRENCHES_URL}/api/health`, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

export function setupTrenches(button: HTMLButtonElement, menu: HTMLElement) {
  const close = () => {
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  };
  // Fixed under the button: inside the header, which scrolls sideways on
  // narrow screens, an absolutely placed menu was clipped to the bar's height.
  const place = () => {
    const r = button.getBoundingClientRect();
    menu.style.top = `${Math.round(r.bottom + 6)}px`;
    menu.style.right = `${Math.max(8, Math.round(document.documentElement.clientWidth - r.right))}px`;
  };
  window.addEventListener("resize", () => !menu.hidden && place());
  const render = (up: boolean | null) => {
    const items = TRENCHES_PAGES.map((p) => {
      const a = document.createElement("a");
      a.className = "trenches-item";
      a.href = `${TRENCHES_URL}${p.path}`;
      a.setAttribute("role", "menuitem");
      a.innerHTML = `<b></b><span></span>`;
      a.querySelector("b")!.textContent = p.name;
      a.querySelector("span")!.textContent = p.what;
      if (up === false) a.setAttribute("aria-disabled", "true");
      a.onclick = (e) => {
        if (up === false) e.preventDefault();
        else close();
      };
      return a;
    });
    const status = document.createElement("p");
    status.className = "trenches-status";
    if (up === null) status.textContent = "Checking Market Desk…";
    else if (up) status.textContent = `Market Desk is running at ${TRENCHES_URL.replace(/^https?:\/\//, "")}.`;
    else {
      status.dataset.state = "down";
      status.append("Market Desk isn't running. Start it in a terminal:");
      const code = document.createElement("code");
      code.textContent = START_COMMAND;
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn ghost";
      copy.textContent = "Copy";
      copy.onclick = () => void navigator.clipboard?.writeText(START_COMMAND).then(() => (copy.textContent = "Copied"));
      status.append(code, copy);
    }
    menu.replaceChildren(status, ...items);
  };
  button.addEventListener("click", async () => {
    if (!menu.hidden) return close();
    place();
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    render(null);
    const up = await running();
    if (!menu.hidden) render(up);
    menu.querySelector<HTMLElement>("a:not([aria-disabled]), button")?.focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", (e) => {
    if (!menu.hidden && !menu.contains(e.target as Node) && !button.contains(e.target as Node)) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      close();
      button.focus();
    }
  });
}
