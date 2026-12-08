import type { SessionReport } from "@core/session.js";
import { $, esc } from "./lib/dom.js";

export function showSessionReport(report: SessionReport): void {
  const section = $("#session-report");
  section.hidden = false;
  $("#session-heading").textContent = report.agent + " reported session usage";
  $("#session-summary").replaceChildren(...[
    report.totals.join(" | "), ...report.prices,
    "Standard token prices at the displayed rates. Short writes are assumed unless a longer lifetime is reported. Cache holding carries the largest observed cached prefix forward within one model, capped at each step's input.",
  ].map(text => Object.assign(document.createElement("p"), { textContent: text })));

  const pageSize = 100;
  let offset = 0;
  const render = () => {
    const shown = report.rows.slice(offset, offset + pageSize);
    $("#session-rows").innerHTML = `<table><caption>Model steps ${offset + 1} to ${offset + shown.length} of ${report.rows.length}</caption>
      <thead><tr>${report.columns.map(label => `<th scope="col">${esc(label)}</th>`).join("")}</tr></thead>
      <tbody>${shown.map(row => `<tr>${row.map(cell => `<td>${esc(cell)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    ($("#session-previous") as HTMLButtonElement).disabled = offset === 0;
    ($("#session-next") as HTMLButtonElement).disabled = offset + pageSize >= report.rows.length;
  };
  $("#session-pages").hidden = report.rows.length <= pageSize;
  $("#session-previous").onclick = () => { offset = Math.max(0, offset - pageSize); render(); };
  $("#session-next").onclick = () => { offset += pageSize; render(); };
  render();
  $("#session-heading").focus();
}
