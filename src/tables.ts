// Pine tables as HTML. Kept apart from the chart so the markup is testable.

import type { PineTable } from "./indicator";

const TEXT_SIZE: Record<string, string> = { tiny: "9px", small: "11px", normal: "12px", auto: "12px", large: "15px", huge: "20px" };

export function renderTable(t: PineTable): HTMLTableElement {
  const table = document.createElement("table");
  table.className = "pine-table";
  table.style.background = t.bgcolor || "transparent";
  if (t.frameWidth > 0) table.style.outline = `${t.frameWidth}px solid ${t.frameColor || "transparent"}`;
  const border = t.borderWidth > 0 ? `${t.borderWidth}px solid ${t.borderColor || "transparent"}` : "none";
  for (const row of t.cells) {
    if (!row.some(Boolean)) continue;
    const tr = table.insertRow();
    for (const c of row) {
      const td = tr.insertCell();
      td.style.border = border;
      if (!c) continue;
      td.textContent = c.text;
      td.style.color = c.textColor;
      td.style.textAlign = c.halign;
      td.style.fontSize = TEXT_SIZE[c.size] ?? TEXT_SIZE.normal;
      if (c.bgcolor) td.style.background = c.bgcolor;
    }
  }
  return table;
}
