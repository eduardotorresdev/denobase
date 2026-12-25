import { badge, confirm, empty, formatDate, loaded, loadInto, page, table, toast, toastError } from "../ui.js";

const TABS = { clients: "Clients", grants: "Access" };

const KIND = { dcr: "DCR", cimd: "CIMD", static: "Static" };

/** OAuth (GET/DELETE /api/oauth/clients, /api/oauth/grants): who can reach the MCP, and revocation. */
export function render(route) {
  const initial = route?.query?.tab?.[0];
  const data = store({
    tab: Object.hasOwn(TABS, initial) ? initial : "clients",
    clients: [],
    grants: [],
    loading: true,
    error: null,
    busy: {},
    // Access tab: which grants show (active by default) and a text match on user, client or scope.
    status: "active",
    query: "",
  });

  const load = () =>
    loadInto(data, async () => {
      const [c, g] = await Promise.all(["clients", "grants"].map((k) => app.pb.send(`/api/oauth/${k}`, {})));
      data.clients = c.items;
      data.grants = g.items;
    });

  /** Asks, sends the DELETE and reloads; `id` is the row whose button waits meanwhile. */
  async function revoke({ id = "", path, question, title, yes, done }) {
    if (!(await confirm(question, { title, yes, danger: true }))) return;
    data.busy[id] = true;
    try {
      await app.pb.send(path, { method: "DELETE" });
      toast(done, "success");
      await load();
    } catch (err) {
      toastError(err);
    } finally {
      data.busy[id] = false;
    }
  }

  const removeClient = (c) =>
    revoke({
      id: c.id,
      path: `/api/oauth/clients/${encodeURIComponent(c.id)}`,
      question: `Remove "${c.name || c.id}"? Every access it holds is revoked at once.`,
      title: "Remove client",
      yes: "Remove",
      done: "Client removed.",
    });

  const revokeGrant = (g) =>
    revoke({
      id: g.id,
      path: `/api/oauth/grants/${encodeURIComponent(g.id)}`,
      question: `Revoke the access of ${g.email || g.recordId} to "${g.clientName || g.clientId}"?`,
      title: "Revoke access",
      yes: "Revoke",
      done: "Access revoked.",
    });

  /** How many live accesses the user of `g` has. */
  const activeOfUser = (g) =>
    data.grants.filter((x) => x.collection === g.collection && x.recordId === g.recordId && !x.revokedAt).length;

  function revokeUser(g) {
    const who = g.email || g.recordId;
    const n = activeOfUser(g);
    return revoke({
      path: `/api/oauth/grants?${new URLSearchParams({ collection: g.collection, recordId: g.recordId })}`,
      question: `Revoke all ${n} active access${n === 1 ? "" : "es"} of ${who}?`,
      title: "Revoke all of this user",
      yes: "Revoke all",
      done: `Every access of ${who} was revoked.`,
    });
  }

  function visibleGrants() {
    const q = data.query.trim().toLowerCase();
    return data.grants.filter((g) => {
      if (data.status !== "all" && data.status !== (g.revokedAt ? "revoked" : "active")) return false;
      return [g.email, g.recordId, g.collection, g.clientName, g.clientId, g.scope]
        .some((v) => String(v || "").toLowerCase().includes(q));
    });
  }

  load();

  const when = (v) => (v ? formatDate(v) : "—");

  function clients() {
    if (!data.clients.length) return empty("No client has registered yet.");
    return table(
      ["Name", "Type", "Redirects to", "Active", "Created", "Last used", {}],
      data.clients.map((c) =>
        t.tr(
          { rid: c.id },
          t.td(
            {},
            t.div({ textContent: c.name || "(no name)" }),
            t.code({ className: "muted", style: "font-size:12px", textContent: c.id }),
          ),
          t.td({}, badge(KIND[c.kind] || c.kind, c.kind === "static" ? "info" : "neutral")),
          t.td({ className: "mono", textContent: c.redirectHosts.join(", ") }),
          t.td({ textContent: String(c.activeGrants) }),
          t.td({ textContent: when(c.created) }),
          t.td({ textContent: when(c.lastUsed) }),
          c.kind === "static"
            ? t.td({
              className: "actions muted",
              style: "font-size:12px",
              title: "Static clients come from McpOptions.oauth.clients in the server's code; remove them there.",
              textContent: "Set in code",
            })
            : t.td(
              { className: "actions" },
              t.button({
                className: "btn btn-sm btn-danger",
                disabled: () => !!data.busy[c.id],
                textContent: "Remove",
                onclick: () => removeClient(c),
              }),
            ),
        )
      ),
    );
  }

  function grantFilters() {
    const chip = (value, label) =>
      t.button({
        className: () => `chip ${data.status === value ? "active" : ""}`,
        textContent: label,
        onclick: () => (data.status = value),
      });
    return t.div(
      { className: "chips", style: "margin-bottom:8px" },
      t.input({
        className: "input",
        style: "max-width:280px",
        placeholder: "Search user, client or scope",
        value: () => data.query,
        oninput: (e) => (data.query = e.target.value),
      }),
      chip("active", "Active"),
      chip("revoked", "Revoked"),
      chip("all", "All"),
    );
  }

  function grants() {
    if (!data.grants.length) return empty("No one has authorized a client yet.");
    // Only the table follows the filters, so typing in the search box keeps its focus.
    return t.div({}, grantFilters(), () => {
      const rows = visibleGrants();
      return rows.length
        ? table(
          ["User", "Client", "Scopes", "Resource", "Created", "Last used", {}],
          rows.map((g) =>
            t.tr(
              { rid: g.id },
              t.td(
                {},
                t.div({ textContent: g.email || g.recordId }),
                t.span({ className: "muted", style: "font-size:12px", textContent: g.collection }),
              ),
              t.td({ textContent: g.clientName || g.clientId }),
              t.td({ className: "mono", textContent: g.scope }),
              t.td({ className: "mono", style: "font-size:12px", textContent: g.resource }),
              t.td({ textContent: when(g.created) }),
              t.td(
                {},
                g.revokedAt ? badge("revoked", "danger") : t.span({ textContent: when(g.lastUsed) }),
              ),
              t.td(
                { className: "actions" },
                t.button({
                  className: "btn btn-sm btn-danger",
                  disabled: () => !!g.revokedAt || !!data.busy[g.id],
                  textContent: "Revoke",
                  onclick: () => revokeGrant(g),
                }),
                t.button({
                  className: "btn btn-sm btn-ghost",
                  hidden: g.revokedAt || activeOfUser(g) < 2,
                  title: "Revoke every active access of this user",
                  textContent: "All of user",
                  onclick: () => revokeUser(g),
                }),
              ),
            )
          ),
        )
        : empty("No access matches the filter.");
    });
  }

  return page(
    "OAuth",
    t.button({ className: "btn btn-sm btn-ghost", textContent: "Refresh", onclick: load }),
    t.p({
      className: "muted",
      textContent: "Applications that reach the MCP on behalf of a user. They sign in and approve on this server's " +
        "own page; revoking cuts the access at once.",
    }),
    t.div(
      { className: "tabs" },
      Object.entries(TABS).map(([id, label]) =>
        t.button({
          className: () => `tab ${data.tab === id ? "active" : ""}`,
          textContent: label,
          onclick: () => (data.tab = id),
        })
      ),
    ),
    () => loaded(data, load, () => data.tab === "clients" ? clients() : grants()),
  );
}
