import {
  badge,
  dialogActions,
  errMessage,
  errorState,
  field,
  loading,
  loadInto,
  modal,
  onUnmount,
  page,
  stepper,
  switchButton,
  table,
  toast,
  toastError,
} from "../ui.js";
import { collectionRow } from "./collections.js";
import { spring } from "../spring.js";
import { isTimeZone, offsetLabel } from "../time.js";
import { canResume, planQuestion, progressLine, progressPercent, statusBadge, whenLine } from "../migration.js";
import { storageEditor } from "../s3connect.js";

const MIGRATION = "/api/_denobase/files-migration";
const MIGRATION_TOPIC = "_denobase/files-migration";

const zones = () => ["UTC", ...Intl.supportedValuesOf("timeZone").filter((z) => z !== "UTC")];

const TABS = [
  { id: "application", label: "Application" },
  { id: "logs", label: "Logs" },
  { id: "traces", label: "Traces" },
  { id: "batch", label: "Batch" },
  { id: "oauth", label: "OAuth" },
  { id: "rateLimits", label: "Rate limits" },
  { id: "smtp", label: "Mail (SMTP)" },
  { id: "s3", label: "Files storage" },
  { id: "collections", label: "Collections" },
];

// Editable fields per tab: [section, key, label, type, hint].
const FIELDS = {
  application: [
    ["meta", "appName", "Application name", "text"],
    ["meta", "appURL", "Application URL", "text"],
    ["meta", "timezone", "Timezone", "timezone"],
  ],
  logs: [
    ["logs", "maxDays", "Enable logging", "switch"],
    ["logs", "maxDays", "Max days retention", "retention"],
    ["logs", "minLevel", "Min log level", "level"],
    ["logs", "logIP", "Enable IP logging", "bool"],
    ["logs", "logAuthId", "Enable auth id logging", "bool"],
  ],
  traces: [
    ["traces", "enabled", "Enable tracing", "bool"],
    ["traces", "maxDays", "Max days retention (0 disables tracing)", "number"],
    ["traces", "sampleRatio", "Sample ratio (0 to 1; failed and slow traces are always kept)", "number"],
    ["traces", "slowMs", "Slow trace threshold (ms)", "number"],
    ["traces", "minDurationMs", "Drop child spans faster than (ms)", "number"],
    ["traces", "maxSpansPerTrace", "Max spans per trace", "number"],
    ["traces", "recordDbText", "Record normalized SQL text (no literals)", "bool"],
    ["traces", "trustTraceparent", "Trust incoming traceparent (only behind a trusted proxy)", "bool"],
    ["traces", "propagateHosts", "Send traceparent to these hosts (comma separated)", "list"],
  ],
  oauth: [
    ["oauth", "enabled", "Enable OAuth for the MCP (superusers sign in on this server)", "bool"],
    ["oauth", "accessTokenTTL", "Access token lifetime (seconds)", "number"],
    ["oauth", "refreshTokenTTL", "Refresh token lifetime (seconds, renewed on every use)", "number"],
    ["oauth", "codeTTL", "Authorization code lifetime (seconds)", "number"],
    ["oauth", "sessionTTL", "Sign-in session on the authorization page (seconds)", "number"],
    ["oauth", "rememberConsent", "Remember consent (skip the screen for the same client and scopes)", "bool"],
    ["oauth", "dcrEnabled", "Allow dynamic client registration", "bool"],
    ["oauth", "cimdEnabled", "Allow client ID metadata documents (https client_id)", "bool"],
    ["oauth", "cimdAllowDomains", "Metadata document domains allowed (comma separated, empty = any)", "list"],
    ["oauth", "cimdDenyDomains", "Metadata document domains denied (comma separated)", "list"],
    ["oauth", "allowLoopback", "Allow loopback redirects (apps on the user's computer)", "bool"],
    ["oauth", "allowedRedirectHosts", "Redirect hosts allowed (comma separated, empty = any https host)", "list"],
  ],
  // The tab has its own editor: these keys only say what to save. GET never returns the secret: left empty, it stays.
  s3: ["enabled", "endpoint", "bucket", "region", "accessKey", "secret", "forcePathStyle"].map((key) => ["s3", key]),
  rateLimits: [
    ["rateLimits", "enabled", "Enable rate limits", "bool"],
    ["rateLimits", "excludedIPs", "Never limit these IPs or subnets (comma separated)", "list"],
    [
      "trustedProxy",
      "headers",
      "Header the proxy sets with the client's IP (comma separated, e.g. X-Forwarded-For)",
      "list",
    ],
    ["trustedProxy", "useLeftmostIP", "Take the leftmost IP of that header", "bool"],
    // Edited in the table below: here only to say what to save.
    ["rateLimits", "rules"],
  ],
  batch: [
    ["batch", "enabled", "Enable batch API", "bool"],
    ["batch", "maxRequests", "Max requests per batch", "number"],
    ["batch", "timeout", "Timeout (seconds)", "number"],
    ["batch", "maxBodySize", "Max body size (bytes, 0 = default)", "number"],
  ],
};

/** PB's audiences of a rate limit rule. */
const AUDIENCES = [["", "Everyone"], ["@guest", "Guests"], ["@auth", "Signed in"]];

const BARS = 20;
// Left to right reads as log volume: Error (fewest) .. Debug (most).
const LEVELS = [[8, "Error"], [4, "Warn"], [0, "Info"], [-4, "Debug"]];

/** Flattens nested ApiError data ({logs:{maxDays:{message}}}) into {"logs.maxDays": message}. */
function flatErrors(data, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(data || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && typeof v.message === "string") out[key] = v.message;
    else if (v && typeof v === "object") flatErrors(v, key, out);
  }
  return out;
}

/** Settings (GET/PATCH /api/settings); only the changed fields are sent. */
export function render(route) {
  const initialTab = route?.query?.tab?.[0];
  const data = store({
    tab: TABS.some((x) => x.id === initialTab) ? initialTab : "application",
    original: null,
    form: null,
    loading: true,
    error: null,
    saving: false,
    errors: {},
  });

  const load = () =>
    loadInto(data, async () => {
      const s = await app.pb.settings.getAll();
      data.original = s;
      data.form = structuredClone(s);
      data.errors = {};
    });

  function diff() {
    const out = {};
    for (const list of Object.values(FIELDS)) {
      for (const [sec, key] of list) {
        const a = data.original?.[sec]?.[key];
        const b = data.form?.[sec]?.[key];
        if (JSON.stringify(a) !== JSON.stringify(b)) (out[sec] ||= {})[key] = b;
      }
    }
    return out;
  }

  const dirty = () => Object.keys(diff()).length > 0;

  async function save(e) {
    e?.preventDefault();
    const body = diff();
    if (!Object.keys(body).length || data.saving) return;
    data.saving = true;
    data.errors = {};
    try {
      const s = await app.pb.settings.update(body);
      const storageChanged = !!body.s3 && storageKey(data.original?.s3) !== storageKey(s.s3);
      data.original = s;
      data.form = structuredClone(s);
      app.store.settings = s;
      toast("Settings saved.", "success");
      // The server recorded the storage files lived on until now as a proposal: offer to move them.
      if (storageChanged) proposeMigration();
    } catch (err) {
      data.errors = flatErrors(err?.response?.data);
      toast(errMessage(err), "error", 6000);
    } finally {
      data.saving = false;
    }
  }

  function levelSlider({ val, set }) {
    const idxOf = (v) => Math.max(0, LEVELS.findIndex(([l]) => l === v));
    const frac = (v) => idxOf(v) / (LEVELS.length - 1);
    const counts = store({ byLevel: null });
    let dragging = false;

    // Log counts per level (level >= L) over the last 7 days, fetched once per page load
    // so the rate stays stable; failures just hide it.
    const since = new Date(Date.now() - 7 * 864e5).toISOString().replace("T", " ");
    Promise.all(LEVELS.map(([l]) =>
      app.pb.logs.getList(1, 1, {
        filter: `level>=${l} && created>="${since}"`,
        fields: "id",
        requestKey: `lvl-count-${l}`,
      })
        .then((r) => [l, r.totalItems])
    )).then((rows) => counts.byLevel = Object.fromEntries(rows)).catch(() => {});

    /** Rounded for display: 1.5x, 3x, 8x, ~60x. */
    const nice = (r) =>
      r < 2
        ? `${Number(r.toFixed(1))}\u00d7`
        : r < 10
        ? `${Math.round(r)}\u00d7`
        : `~${Number(r.toPrecision(2))}\u00d7`;
    /** How many more logs this level writes than Error-only: [short text, tooltip]. */
    const volume = () => {
      const c = counts.byLevel;
      if (!c) return ["", ""];
      const n = c[val()] ?? 0, base = c[8], logs = n.toLocaleString();
      if (!n) return ["", "No logs at this level in the last 7 days."];
      if (!base || val() === 8) return [base ? "1\u00d7" : "", `${logs} logs at this level in the last 7 days`];
      const x = n / base;
      if (x < 1.05) return ["1\u00d7", `About the same as Error-only (${logs} logs, last 7 days)`];
      return [
        `${nice(x)} more logs`,
        `${x.toFixed(2)}\u00d7 more logs than Error-only (${logs} vs ${base.toLocaleString()}, last 7 days)`,
      ];
    };
    const hint = () => volume()[1];

    const root = t.div({ className: "level-slider" });
    const bars = Array.from({ length: BARS }, (_, i) => {
      const f = i / (BARS - 1);
      return t.i({ className: "level-bar", style: `--f:${f};height:${25 + f * 75}%` });
    });
    const glide = spring(frac(val()), { stiffness: 0.08, damping: 0.5 }, (p) => {
      root.style.setProperty("--pos", String(p));
      // A bar is "logged" (coloured) when its centre is at or left of the thumb.
      bars.forEach((b, i) => b.classList.toggle("off", (i + 0.5) / BARS > p));
    });

    /** Raw, unstepped 0..1 position of the pointer along the track (thumb is 18px). */
    const rawAt = (e) => {
      const r = root.getBoundingClientRect();
      return Math.min(1, Math.max(0, (e.clientX - r.left - 9) / (r.width - 18)));
    };
    const move = (e) => glide(rawAt(e));
    const up = () => {
      dragging = false;
      globalThis.removeEventListener("pointermove", move);
      globalThis.removeEventListener("pointerup", up);
      globalThis.removeEventListener("pointercancel", up);
      glide(frac(val()));
    };

    root.append(
      t.div({ className: "level-track" }, bars),
      t.div({ className: "level-thumb" }),
      t.input({
        type: "range",
        className: "level-input",
        min: 0,
        max: LEVELS.length - 1,
        step: 1,
        value: () => String(idxOf(val())),
        ariaValueText: () => {
          const v = val();
          if (!dragging) glide(frac(v)); // keyboard, click, reset and load glide via the spring
          return LEVELS[idxOf(v)][1];
        },
        oninput: (e) => set(LEVELS[Number(e.target.value)][0]),
        onpointerdown: (e) => {
          dragging = true;
          move(e);
          globalThis.addEventListener("pointermove", move);
          globalThis.addEventListener("pointerup", up);
          globalThis.addEventListener("pointercancel", up);
        },
      }),
      t.div(
        {
          className: "level-ticks",
          // The strip between track and labels: clicks off a label pick the nearest step by x.
          onclick: (e) => {
            if (e.target !== e.currentTarget) return;
            e.preventDefault();
            set(LEVELS[Math.round(rawAt(e) * (LEVELS.length - 1))][0]);
          },
        },
        LEVELS.map(([v, name]) =>
          t.button({
            type: "button",
            tabIndex: -1,
            className: () => val() === v ? "level-tick active" : "level-tick",
            textContent: name,
            onclick: (e) => {
              e.preventDefault(); // inside the field <label>: don't forward the click to the range
              set(v);
            },
          })
        ),
      ),
    );
    return t.div(
      { className: "level-row" },
      root,
      t.span({ className: "level-rate", textContent: () => volume()[0], title: hint, ariaLabel: hint }),
    );
  }

  // Logging switch: off saves maxDays=0, on restores the last non-zero days (default 7).
  let lastDays = 7;

  function loggingSwitch({ val, set }) {
    return switchButton(() => val() > 0, () => {
      if (val() > 0) {
        lastDays = val();
        set(0);
      } else set(lastDays);
    });
  }

  /** The control of one field: `f` reads and writes it in the form. */
  function input(f, type) {
    const { val, set, err, id } = f;
    if (type === "level") return levelSlider(f);
    if (type === "switch") return loggingSwitch(f);
    if (type === "timezone") return timezoneInput(f);
    if (type === "bool") {
      return t.input({ type: "checkbox", className: "checkbox", checked: val, onchange: (e) => set(e.target.checked) });
    }
    if (type === "retention") {
      return stepper({
        value: val,
        set,
        step: 5,
        min: 1,
        off: () => val() <= 0,
        onempty: () => set(1),
        className: () => err() ? "input stepper-input invalid" : "input stepper-input",
        id,
      });
    }
    const className = () => err() ? "input invalid" : "input";
    if (type === "list") {
      return t.input({
        className,
        type: "text",
        value: () => val().join(", "),
        oninput: (e) => set(e.target.value.split(",").map((x) => x.trim()).filter(Boolean)),
      });
    }
    if (type === "number") {
      const oninput = (e) => set(Number(e.target.value));
      return t.input({ className, type: "number", step: "any", value: val, oninput });
    }
    return t.input({ className, type: "text", value: val, oninput: (e) => set(e.target.value) });
  }

  /** Searchable timezone: free text over a datalist of every IANA zone with its current offset. */
  function timezoneInput({ val, set, err, id }) {
    const list = `${id}-zones`;
    const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return t.div(
      { className: "tz-field" },
      t.input({
        id,
        className: () => err() ? "input invalid" : "input",
        type: "text",
        autocomplete: "off",
        spellcheck: false,
        placeholder: "UTC",
        value: val,
        oninput: (e) => set(e.target.value.trim()),
        list,
      }),
      t.datalist(
        { id: list },
        ...zones().map((z) => t.option({ value: z, label: `${z} (${offsetLabel(z)})` })),
      ),
      t.span({
        className: "muted tz-now",
        textContent: () => {
          const z = val();
          return z && isTimeZone(z)
            ? `Now ${new Date().toLocaleTimeString("en-GB", { timeZone: z })} (${offsetLabel(z)})`
            : "";
        },
      }),
      t.button({
        type: "button",
        className: "btn btn-xs btn-ghost",
        textContent: `Use browser timezone (${browser})`,
        disabled: () => val() === browser,
        onclick: () => set(browser),
      }),
    );
  }

  function formTab(id) {
    return t.form(
      {
        className: () => id === "logs" && data.form.logs.maxDays === 0 ? "form card logging-off" : "form card",
        onsubmit: save,
      },
      FIELDS[id].filter(([, , label]) => label).map(([sec, key, label, type]) => {
        const f = {
          id: `settings-${sec}-${key}`,
          val: () => data.form[sec][key],
          set: (v) => data.form[sec][key] = v,
          // A list's error is on one of its items.
          err: () => Object.entries(data.errors).find(([k]) => `${k}.`.startsWith(`${sec}.${key}.`))?.[1] || "",
        };
        if (type === "bool" || type === "switch") {
          return t.label(
            { className: "field field-check" },
            input(f, type),
            t.span({ className: "field-label", textContent: label }),
          );
        }
        const el = field(label, input(f, type), f.err);
        // These hold buttons: the label points at the input, not at the first button.
        if (type === "retention" || type === "timezone") el.htmlFor = f.id;
        return el;
      }),
      t.input({ type: "submit", hidden: true }),
    );
  }

  function collectionsTab() {
    return t.div(
      { className: "list" },
      app.store.collections.map(collectionRow),
    );
  }

  /** One cell of a rule: its input, and the server's word on it. */
  function ruleCell(i, key, control) {
    const err = () => data.errors[`rateLimits.rules.${i}.${key}`] || "";
    return t.td(
      {},
      control(() => err() ? "input invalid" : "input"),
      t.div({ className: "field-error", textContent: err }),
    );
  }

  function ruleRow(i) {
    const rl = data.form.rateLimits;
    const rule = () => rl.rules[i] || {};
    const number = (key, label) =>
      ruleCell(i, key, (className) =>
        t.input({
          className,
          type: "number",
          min: 1,
          step: 1,
          ariaLabel: label,
          value: () => rule()[key],
          oninput: (e) => rl.rules[i][key] = Number(e.target.value),
        }));
    return t.tr(
      {},
      ruleCell(i, "label", (className) =>
        t.input({
          className,
          type: "text",
          ariaLabel: "Label",
          spellcheck: false,
          placeholder: "users:create, *:auth, /api/",
          value: () => rule().label,
          oninput: (e) => rl.rules[i].label = e.target.value.trim(),
        })),
      ruleCell(i, "audience", (className) =>
        t.select(
          {
            className,
            style: "min-width:8.5rem",
            ariaLabel: "Audience",
            onchange: (e) => rl.rules[i].audience = e.target.value,
          },
          AUDIENCES.map(([value, label]) =>
            t.option({ value, textContent: label, selected: () => (rule().audience || "") === value })
          ),
        )),
      number("maxRequests", "Max requests"),
      number("duration", "Duration in seconds"),
      t.td(
        {},
        t.button({
          type: "button",
          className: "btn btn-xs btn-ghost",
          textContent: "Remove",
          onclick: () => rl.rules = rl.rules.filter((_, n) => n !== i),
        }),
      ),
    );
  }

  function rateLimitsTab() {
    const rl = data.form.rateLimits;
    const add = () => rl.rules = [...(rl.rules || []), { label: "", audience: "", duration: 10, maxRequests: 100 }];
    return t.div(
      { className: "stack" },
      formTab("rateLimits"),
      () =>
        (rl.rules || []).length
          ? table(["Label", "Audience", "Max requests", "Duration (s)", ""], rl.rules.map((_, i) => ruleRow(i)))
          : t.p({ className: "muted", textContent: "No rules." }),
      t.div({ className: "field-error", textContent: () => data.errors["rateLimits.rules"] || "" }),
      t.div(
        { className: "row" },
        t.button({ type: "button", className: "btn btn-sm", textContent: "Add rule", onclick: add }),
      ),
      t.p({
        className: "muted",
        textContent: "A label is a collection's action (users:create, *:auth, posts:list) or a path; one ending in / " +
          "covers all below it. Requests are counted per route and IP, and superusers are never limited. Behind a " +
          "proxy, name the header with the client's IP first: without it everyone is a single IP.",
      }),
    );
  }

  /** Same identity the server compares (bucket, endpoint/region): a key rotation moves no file. */
  function storageKey(c) {
    return c?.enabled ? `${c.bucket}@${c.endpoint || c.region}` : "local";
  }

  const mig = store({ state: null });

  async function loadMigration() {
    try {
      mig.state = await app.pb.send(MIGRATION, { requestKey: "files-migration" });
    } catch (err) {
      if (!err?.isAbort) toastError(err);
    }
  }

  async function migrationCall(path, body = {}) {
    try {
      mig.state = await app.pb.send(`${MIGRATION}${path}`, { method: "POST", body });
      return true;
    } catch (err) {
      toastError(err);
      return false;
    }
  }

  /** After a storage change: "Migrate N files (X MB) from <old> to <new>?", with opt-in delete of the source. */
  async function proposeMigration() {
    const f = store({ plan: null, error: null, deleteSource: false, busy: false });
    modal((close) =>
      t.div(
        { className: "stack" },
        () => {
          if (f.error) return t.div({ className: "alert alert-danger", textContent: errMessage(f.error) });
          if (!f.plan) return loading("Counting files in the previous storage...");
          if (!f.plan.toCopy) {
            return t.p({ textContent: "Every file of the previous storage is already in the new one." });
          }
          return t.p({ className: "migration-question", textContent: planQuestion(f.plan) });
        },
        t.div({
          className: "alert alert-warning",
          textContent: "Files are read from the new storage only: until the migration copies a file, " +
            "requests for it return 404. Run it now, or expect missing files until you do.",
        }),
        t.label(
          { className: "field field-check" },
          t.input({
            type: "checkbox",
            className: "checkbox",
            checked: () => f.deleteSource,
            onchange: (e) => f.deleteSource = e.target.checked,
          }),
          t.span({
            className: "field-label",
            textContent: "Delete the files from the previous storage at the end (only if nothing failed)",
          }),
        ),
        dialogActions(close, f, "Migrate files", "Starting...", {
          type: "button",
          cancel: "Not now",
          disabled: () => f.busy || !f.plan,
          onclick: async () => {
            f.busy = true;
            if (await migrationCall("", { deleteSource: f.deleteSource })) {
              close();
              data.tab = "s3";
            }
            f.busy = false;
          },
        }),
      ), { title: "Migrate files to the new storage", size: "md" });
    loadMigration();
    try {
      f.plan = await app.pb.send(`${MIGRATION}/plan`, { requestKey: "files-migration-plan" });
      if (!f.plan) f.error = new Error("There is no previous storage to migrate files from.");
    } catch (err) {
      if (!err?.isAbort) f.error = err;
    }
  }

  function migrationPanel() {
    let unsub = null;
    let gone = false;
    loadMigration();
    app.pb.realtime.subscribe(MIGRATION_TOPIC, (s) => mig.state = s)
      .then((fn) => gone ? fn() : unsub = fn)
      .catch(() => {/* progress then shows on reload */});
    const el = t.div({ className: "card stack" }, () => {
      const s = mig.state;
      if (!s) return t.p({ className: "muted", textContent: "No files migration yet." });
      const [label, kind] = statusBadge(s);
      return t.div(
        { className: "stack" },
        t.div(
          { className: "row" },
          t.strong({ textContent: "Files migration" }),
          badge(label, kind),
          t.span({ className: "spacer" }),
          t.span({ className: "muted", textContent: whenLine(s) }),
        ),
        t.p({
          className: "muted",
          textContent: `From ${s.from} to ${s.to}${s.deleteSource ? " (deleting source)" : ""}`,
        }),
        s.status === "proposed"
          ? t.div(
            { className: "row" },
            t.span({ textContent: "Files of the previous storage were not moved; they return 404 until copied." }),
            t.button({ type: "button", className: "btn btn-sm", textContent: "Migrate...", onclick: proposeMigration }),
          )
          : t.div(
            { className: "stack" },
            t.progress({ className: "migration-progress", max: 100, value: progressPercent(s) }),
            t.span({ className: "muted", textContent: progressLine(s) }),
          ),
        s.status === "running" && !s.stalled
          ? t.div({
            className: "alert alert-warning",
            textContent: "Files not copied yet return 404 until the migration finishes.",
          })
          : null,
        s.error ? t.div({ className: "alert alert-danger", textContent: s.error }) : null,
        s.failures?.length
          ? t.details(
            {},
            t.summary({ textContent: `${s.failed} failed file${s.failed === 1 ? "" : "s"}` }),
            t.ul(
              { className: "mono migration-failures" },
              s.failures.map((x) => t.li({ textContent: `${x.key}: ${x.error}` })),
            ),
          )
          : null,
        t.div(
          { className: "row" },
          t.span({ className: "spacer" }),
          s.status === "running" && !s.stalled
            ? t.button({
              type: "button",
              className: "btn btn-sm btn-ghost",
              textContent: "Cancel",
              onclick: () => migrationCall("/cancel"),
            })
            : null,
          canResume(s)
            ? t.button({
              type: "button",
              className: "btn btn-sm btn-primary",
              textContent: "Resume",
              onclick: () => migrationCall("/resume"),
            })
            : null,
        ),
      );
    });
    return onUnmount(el, () => {
      gone = true;
      unsub?.();
    });
  }

  function s3Tab() {
    return t.div(
      { className: "stack" },
      t.div({ className: "card" }, () => {
        // Reset swaps data.form for a fresh clone: the editor follows the new object.
        const cfg = data.form.s3;
        return storageEditor({
          filesystem: "storage",
          cfg,
          saved: () => data.original.s3,
          error: (k) => data.errors[`s3.${k}`] || "",
          local: { title: "This server", path: "pb_data/storage" },
          sampleKey: "<collectionId>/<recordId>/photo_a1b2c3.png",
        });
      }),
      migrationPanel(),
    );
  }

  function smtpTab() {
    return t.fieldset(
      { className: "card", disabled: true },
      t.div({
        className: "alert alert-warning",
        textContent: "Sending mail through SMTP is not supported in Denobase yet.",
      }),
      field("Enabled", t.input({ type: "checkbox", className: "checkbox", disabled: true })),
      field("Host / endpoint", t.input({ className: "input", disabled: true })),
    );
  }

  load();

  return page(
    "Settings",
    [
      t.button({
        type: "button",
        className: "btn btn-ghost",
        textContent: "Reset",
        disabled: () => !dirty() || data.saving,
        onclick: () => {
          data.form = structuredClone(data.original);
          data.errors = {};
        },
      }),
      t.button({
        type: "button",
        className: "btn btn-primary",
        disabled: () => !dirty() || data.saving,
        textContent: () => data.saving ? "Saving..." : "Save changes",
        onclick: save,
      }),
    ],
    t.div(
      { className: "settings-layout" },
      t.nav(
        { className: "settings-nav" },
        TABS.map((tab) =>
          t.button({
            type: "button",
            className: () => data.tab === tab.id ? "settings-nav-item active" : "settings-nav-item",
            textContent: tab.label,
            onclick: () => data.tab = tab.id,
          })
        ),
      ),
      t.div({ className: "settings-main" }, () => {
        const id = data.tab;
        if (id === "collections") return t.div({ rid: id }, collectionsTab());
        if (data.loading) return loading();
        if (data.error) return errorState(data.error, load);
        if (id === "s3") return t.div({ rid: id }, s3Tab());
        if (id === "rateLimits") return t.div({ rid: id }, rateLimitsTab());
        if (FIELDS[id]) return t.div({ rid: id }, formTab(id));
        return t.div({ rid: id }, smtpTab());
      }),
    ),
  );
}
