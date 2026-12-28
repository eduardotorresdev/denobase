// Slow queries: the statements that took over 50 ms (their `db.query` spans), grouped, with SQLite's plan in words.

import { badge, chip, copyButton, empty, formatDate, formattedDate, loaded, loadInto, page } from "../ui.js";
import { alarms } from "../alerts.js";

const PERIODS = [["Last hour", 3600_000], ["24h", 864e5], ["7d", 7 * 864e5]];
const LABELS = {
  full_scan: "full scan",
  sort: "sort",
  text_search: "text search",
  join_scan: "join",
  index_scan: "index scan",
};
const ms = (n) => (n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`);

const figure = (label, value, title = "") =>
  t.span({ title }, t.span({ className: "muted", textContent: `${label} ` }), t.span({ className: "mono" }, value));

/** The index to add: an entry for the collection's `indexes`, or the SQL when `indexes` cannot say it. */
function suggestion(x) {
  const code = x.text ?? x.sql;
  return t.div(
    { className: "stack", style: "gap:6px" },
    t.div(
      { className: "row" },
      t.span(
        {},
        x.text ? "Suggested index: add it to the " : "Suggested index ",
        x.text ? t.code({ className: "mono", textContent: "indexes" }) : "",
        x.text ? ` of ${x.collection} and create a migration.` : `on ${x.collection}, created by hand:`,
      ),
      t.div({ className: "spacer" }),
      copyButton(code),
    ),
    t.pre({ className: "code mono", textContent: code }),
    x.text ? null : t.span({
      className: "muted",
      textContent: "A collection's indexes take field names only and this one is on an expression. Created by hand, " +
        "it is lost when a migration rebuilds the table.",
    }),
  );
}

function card(q) {
  return t.div(
    { className: "card stack", style: "gap:10px" },
    t.div(
      { className: "row" },
      q.collection ? badge(q.collection, "accent") : badge("custom SQL"),
      figure("runs", String(q.count)),
      figure("average", ms(q.avgMs)),
      figure("max", ms(q.maxMs)),
      figure("total", ms(q.totalMs), "All its slow runs together"),
      t.div({ className: "spacer" }),
      t.span({ className: "muted", textContent: "last seen" }),
      formattedDate(q.lastSeen),
      t.a({ href: `#/traces/${q.traceId}`, title: "The trace of its slowest run", textContent: "Trace →" }),
    ),
    t.pre({ className: "code mono", style: "max-height:140px", textContent: q.sql }),
    q.reasons.map((r) =>
      t.div(
        { className: "row" },
        badge(LABELS[r.code] || r.code, "warning"),
        t.span({ textContent: r.text }),
      )
    ),
    q.note ? t.span({ className: "muted", textContent: q.note }) : null,
    q.suggestion ? suggestion(q.suggestion) : null,
    q.plan.length
      ? t.details(
        {},
        t.summary({ className: "muted", textContent: "SQLite's plan" }),
        t.pre({ className: "code mono", textContent: q.plan.join("\n") }),
      )
      : null,
  );
}

export function render() {
  const s = store({ items: [], recording: true, overMs: 50, period: 1, since: "", loading: true, error: null });

  const load = () =>
    loadInto(s, async () => {
      s.since = new Date(Date.now() - PERIODS[s.period][1]).toISOString().replace("T", " ");
      const r = await app.pb.send(`/api/traces/queries?${new URLSearchParams({ since: s.since })}`, {
        requestKey: "slow-queries",
      });
      Object.assign(s, r);
    });
  load();

  return page(
    "Slow queries",
    t.button({ className: "btn btn-sm btn-ghost", textContent: "Refresh", onclick: load }),
    t.div(
      { className: "chips" },
      PERIODS.map(([label], i) =>
        chip(label, () => s.period === i, () => {
          s.period = i;
          load();
        })
      ),
      t.span({
        className: "muted",
        style: "font-size:12px",
        textContent: () => `Statements over ${s.overMs} ms since ${formatDate(s.since)}, the most total time first`,
      }),
    ),
    () =>
      loaded(s, load, () =>
        t.div(
          { className: "stack" },
          s.recording ? null : alarms([{
            severity: "warning",
            title: "Slow queries are not being recorded",
            detail: "Traces must be on and keep the SQL text (Settings → Traces).",
            href: "#/settings",
          }]),
          s.items.length ? s.items.map(card) : empty("No slow queries in this period."),
        )),
  );
}
