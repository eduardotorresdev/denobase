// Issues: unexpected errors (HTTP 500s, failed job runs) grouped by /api/_denobase/issues (_issues in the aux db).

import {
  badge,
  chip,
  empty,
  errorState,
  formatDate,
  loading,
  page,
  pager,
  poll,
  table,
  toast,
  toastError,
} from "../ui.js";
import { timeCell } from "../alerts.js";

const api = (path, opts) => app.pb.send(`/api/_denobase/issues${path}`, opts);
const STATES = { open: "Open", resolved: "Resolved" };
const HOUR = 3600_000;

/** The last 24 hours, one bar each; the last bar is the hour in progress. */
function hoursChart(hours, now) {
  const max = Math.max(...hours, 1);
  const start = Math.floor(now / HOUR) * HOUR;
  return t.div(
    { className: "bars", style: "height:24px;width:120px;gap:1px" },
    hours.map((n, i) =>
      t.div(
        { className: "bar", title: `${formatDate(new Date(start - (hours.length - 1 - i) * HOUR))} · ${n}` },
        t.i({ className: "err", style: `--h:${n ? Math.max(8, (n / max) * 100).toFixed(1) : 0}%` }),
      )
    ),
  );
}

export function render() {
  const s = store({
    state: "open",
    items: [],
    page: 1,
    perPage: 50,
    totalItems: 0,
    totalPages: 0,
    now: Date.now(),
    loading: true,
    error: null,
    busy: {},
  });

  async function load() {
    try {
      const q = new URLSearchParams({ state: s.state, page: s.page, perPage: s.perPage });
      const r = await api(`?${q}`, { requestKey: "issues" });
      Object.assign(s, { items: r.items, totalItems: r.totalItems, totalPages: r.totalPages, now: Date.now() });
      s.error = null;
    } catch (err) {
      if (err?.isAbort) return;
      s.error = err;
    }
    s.loading = false;
  }

  async function setState(issue, state) {
    s.busy[issue.id] = true;
    try {
      await api(`/${issue.id}`, { method: "PATCH", body: { state } });
      toast(state === "resolved" ? "Resolved. It reopens if it happens again." : "Reopened.", "success");
      await load();
    } catch (err) {
      toastError(err);
    } finally {
      s.busy[issue.id] = false;
    }
  }

  load();

  function row(i) {
    const next = i.state === "open" ? "resolved" : "open";
    return t.tr(
      null,
      t.td(
        { style: "max-width:380px" },
        t.div(
          { className: "row", style: "flex-wrap:nowrap;gap:6px" },
          badge(i.type, "danger"),
          t.span({ className: "ellipsis", title: i.message, textContent: i.message || "(no message)" }),
        ),
        t.div({
          className: "mono muted ellipsis",
          title: [i.where, i.place].filter(Boolean).join("\n"),
          textContent: [i.where, i.place].filter(Boolean).join(" · "),
        }),
      ),
      t.td({ className: "mono", textContent: String(i.count) }),
      t.td(null, hoursChart(i.hours, s.now)),
      t.td(null, timeCell(i.first, s.now)),
      t.td(null, timeCell(i.last, s.now)),
      t.td(
        null,
        i.lastTrace
          ? t.a({ className: "mono", href: `#/traces/${i.lastTrace}`, textContent: i.lastTrace.slice(0, 12) })
          : t.span({ className: "muted", textContent: "—" }),
      ),
      t.td(
        null,
        t.button({
          className: "btn btn-sm btn-ghost",
          textContent: next === "resolved" ? "Resolve" : "Reopen",
          disabled: () => !!s.busy[i.id],
          onclick: () => setState(i, next),
        }),
      ),
    );
  }

  const el = page(
    "Issues",
    t.button({ className: "btn btn-sm btn-ghost", textContent: "Refresh", onclick: load }),
    t.div(
      { className: "chips" },
      Object.entries(STATES).map(([k, label]) =>
        chip(label, () => s.state === k, () => {
          Object.assign(s, { state: k, page: 1, items: [], loading: true });
          load();
        })
      ),
    ),
    () => {
      if (s.loading) return loading();
      if (s.error) return errorState(s.error, load);
      if (!s.items.length) return empty(s.state === "open" ? "No open issues." : "No resolved issues.");
      return t.div(
        { className: "stack" },
        table(
          [
            "Issue",
            { textContent: "Count", title: "Times it happened since it was first seen" },
            "Last 24h",
            "First seen",
            "Last seen",
            { textContent: "Trace", title: "The trace of the last time" },
            {},
          ],
          s.items.map(row),
          "table table-dense",
        ),
        pager(s, (p) => {
          s.page = p;
          load();
        }),
      );
    },
  );
  return poll(el, load, 10_000);
}
