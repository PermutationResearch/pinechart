// Draggable dividers between the charts of a layout. A layout has at most one
// vertical divider (left column | right column) and one horizontal divider
// (across both columns in the 2x2 layout, between the two right-hand charts in
// the three-chart layout). Each is a fraction of the charts area; the grid is
// set from them and the charts follow through their own resize observers.

export interface Split {
  /** Share of the width taken by the left column. */
  cols: number;
  /** Share of the height taken by the top row. */
  rows: number;
}

const MIN = 0.15;
const MAX = 0.85;
/** Arrow-key step on a focused divider. */
const STEP = 0.02;

export const DEFAULT_SPLIT: Record<number, Split> = {
  1: { cols: 1, rows: 1 },
  2: { cols: 0.5, rows: 1 },
  3: { cols: 0.6, rows: 0.5 },
  4: { cols: 0.5, rows: 0.5 },
};

export const clampShare = (x: number) => Math.min(MAX, Math.max(MIN, Number.isFinite(x) ? x : 0.5));

/** Grid templates for a layout at a split. */
export function gridTemplate(layout: number, s: Split): { columns: string; rows: string } {
  const fr = (a: number) => `${(a * 100).toFixed(2)}fr ${((1 - a) * 100).toFixed(2)}fr`;
  switch (layout) {
    case 2:
      return { columns: fr(s.cols), rows: "1fr" };
    case 3:
    case 4:
      return { columns: fr(s.cols), rows: fr(s.rows) };
    default:
      return { columns: "1fr", rows: "1fr" };
  }
}

export class SplitHandles {
  private v: HTMLElement;
  private h: HTMLElement;
  private layout = 1;
  private split: Split = DEFAULT_SPLIT[1];

  constructor(
    private host: HTMLElement,
    private onChange: (layout: number, split: Split) => void,
  ) {
    this.v = this.handle("vertical", "Resize the charts left and right");
    this.h = this.handle("horizontal", "Resize the charts above and below");
  }

  /** Show the dividers for a layout at a saved split. */
  set(layout: number, split: Split | undefined) {
    this.layout = layout;
    this.split = { ...(split ?? DEFAULT_SPLIT[layout] ?? DEFAULT_SPLIT[1]) };
    this.apply();
  }

  private handle(orientation: "vertical" | "horizontal", label: string): HTMLElement {
    const el = document.createElement("div");
    el.className = `split split-${orientation === "vertical" ? "v" : "h"}`;
    el.tabIndex = 0;
    el.setAttribute("role", "separator");
    el.setAttribute("aria-orientation", orientation);
    el.setAttribute("aria-label", label);
    el.title = `${label} (drag; double-click to reset)`;
    const key: keyof Split = orientation === "vertical" ? "cols" : "rows";

    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      el.classList.add("dragging");
      const rect = this.host.getBoundingClientRect();
      const move = (ev: PointerEvent) => {
        const share = key === "cols" ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
        this.split[key] = clampShare(share);
        this.apply();
      };
      const up = () => {
        el.classList.remove("dragging");
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
        this.onChange(this.layout, { ...this.split });
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    el.addEventListener("dblclick", () => {
      this.split[key] = (DEFAULT_SPLIT[this.layout] ?? DEFAULT_SPLIT[1])[key];
      this.apply();
      this.onChange(this.layout, { ...this.split });
    });
    el.addEventListener("keydown", (e) => {
      const back = key === "cols" ? "ArrowLeft" : "ArrowUp";
      const fwd = key === "cols" ? "ArrowRight" : "ArrowDown";
      if (e.key !== back && e.key !== fwd) return;
      e.preventDefault();
      this.split[key] = clampShare(this.split[key] + (e.key === fwd ? STEP : -STEP));
      this.apply();
      this.onChange(this.layout, { ...this.split });
    });
    this.host.append(el);
    return el;
  }

  private apply() {
    const { layout, split } = this;
    const t = gridTemplate(layout, split);
    this.host.style.gridTemplateColumns = t.columns;
    this.host.style.gridTemplateRows = t.rows;
    const hasV = layout >= 2;
    const hasH = layout >= 3;
    this.v.hidden = !hasV;
    this.h.hidden = !hasH;
    this.v.style.left = `${split.cols * 100}%`;
    this.v.setAttribute("aria-valuenow", String(Math.round(split.cols * 100)));
    this.h.style.top = `${split.rows * 100}%`;
    // Three charts: the horizontal divider only splits the right column, and starts
    // just past the vertical one so the junction grabs the vertical divider.
    this.h.style.left = layout === 3 ? `calc(${split.cols * 100}% + 5px)` : "0";
    this.h.setAttribute("aria-valuenow", String(Math.round(split.rows * 100)));
  }
}
