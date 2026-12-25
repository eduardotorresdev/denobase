// Shared UI kit for pages. Everything returns plain DOM elements built with shablon's `t`.
import { dots } from "./dots.js";
import { formatDateTime } from "./time.js";

let toastSeq = 0;

/** Shows a toast for `ms` (0 = until clicked). type: "info" | "success" | "error". */
export function toast(message, type = "info", ms = 4000) {
  const id = ++toastSeq;
  app.store.toasts.push({ id, type, message: String(message) });
  if (ms) setTimeout(() => dismissToast(id), ms);
  return id;
}

export function dismissToast(id) {
  const i = app.store.toasts.findIndex((x) => x.id === id);
  if (i >= 0) app.store.toasts.splice(i, 1);
}

/** Error message from an SDK ClientResponseError (or anything thrown). */
export function errMessage(err) {
  return err?.response?.message || err?.message || String(err);
}

/** Toast for a thrown SDK error (ignores autocancelled requests). */
export function toastError(err) {
  if (err?.isAbort) return;
  toast(errMessage(err), "error", 6000);
}

/**
 * Opens a modal and returns { el, close }. `content` is an element or (close) => element.
 * opts: { title, size: "sm"|"md"|"lg"|"full", onclose, footer: element | (close) => element }.
 */
const openModals = new Set();

/** Closes every open modal (route change: a modal never outlives its page). */
export function closeAllModals() {
  for (const close of [...openModals]) close();
}

export function modal(content, opts = {}) {
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openModals.delete(close);
    document.removeEventListener("keydown", onKey);
    el.remove();
    opts.onclose?.();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  const body = typeof content === "function" ? content(close) : content;
  const footer = typeof opts.footer === "function" ? opts.footer(close) : opts.footer;
  const el = t.div(
    {
      className: "modal-backdrop",
      // Statement body on purpose: an on* handler returning false cancels the mousedown
      // for everything inside the dialog (native selects never open).
      onmousedown: (e) => {
        if (e.target === el) close();
      },
    },
    t.div(
      { className: `modal modal-${opts.size || "md"}`, role: "dialog" },
      t.header(
        { className: "modal-header" },
        t.h3({ className: "modal-title", textContent: opts.title || "" }),
        t.button({ className: "btn btn-ghost btn-icon", title: "Close", textContent: "×", onclick: close }),
      ),
      t.div({ className: "modal-body" }, body),
      footer ? t.footer({ className: "modal-footer" }, footer) : null,
    ),
  );
  document.addEventListener("keydown", onKey);
  document.body.appendChild(el);
  openModals.add(close);
  return { el, close };
}

/** Confirm dialog; resolves true on confirm. opts: { title, yes, danger }. */
export function confirm(message, opts = {}) {
  return new Promise((resolve) => {
    let answer = false;
    modal(t.p({ textContent: message }), {
      title: opts.title || "Are you sure?",
      size: "sm",
      onclose: () => resolve(answer),
      footer: (close) => [
        t.button({ className: "btn btn-ghost", textContent: "Cancel", onclick: close }),
        t.button({
          className: `btn ${opts.danger ? "btn-danger" : "btn-primary"}`,
          textContent: opts.yes || "Confirm",
          onmount: (b) => b.focus(),
          onclick: () => {
            answer = true;
            close();
          },
        }),
      ],
    });
  });
}

/** Asks before deleting; on yes runs `del` and tells it is `done`. Resolves true when it was deleted. */
export async function confirmDelete(question, del, done) {
  if (!(await confirm(question, { danger: true, yes: "Delete" }))) return false;
  try {
    await del();
    toast(done, "success");
    return true;
  } catch (err) {
    toastError(err);
    return false;
  }
}

/** Last row of a dialog: the way out and the main button, that waits while `state.busy`. */
export function dialogActions(close, state, label, busyLabel, { cancel = "Cancel", ...props } = {}) {
  return t.div(
    { className: "row" },
    t.span({ className: "spacer" }),
    t.button({ type: "button", className: "btn btn-ghost", textContent: cancel, onclick: close }),
    t.button({
      type: "submit",
      className: "btn btn-primary",
      disabled: () => state.busy,
      textContent: () => state.busy ? busyLabel : label,
      ...props,
    }),
  );
}

/** "2024-01-02 03:04:05.678Z" (PB date) -> "2024-01-02 00:04:05" in the app timezone (see time.js). Empty -> "". */
export { formatDateTime as formatDate };

/** UTC "YYYY-MM-DD HH:MM:SS" of a Date, as PB filters expect. */
export function pbDate(d) {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/** <time> with the app-timezone date and the raw UTC value as tooltip. */
export function formattedDate(value) {
  return t.time({ className: "date", title: value || "", textContent: formatDateTime(value) || "N/A" });
}

/** Bytes -> "1.2 MB". */
export function formatBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

/** Pretty JSON in a <pre class="code">. */
export function jsonView(value) {
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return t.pre({ className: "code", textContent: text ?? "null" });
}

/** Button that copies `value` (string or () => string) to the clipboard. */
export function copyButton(value, label = "Copy") {
  return t.button({
    className: "btn btn-ghost btn-xs",
    title: "Copy to clipboard",
    textContent: label,
    onclick: async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(typeof value === "function" ? value() : String(value));
        toast("Copied", "success", 1500);
      } catch {
        toast("Copy failed", "error");
      }
    },
  });
}

/** Spinner block. */
export function loading(text = "Loading...") {
  return t.div({ className: "state state-loading" }, t.span({ className: "spinner" }), t.span({ textContent: text }));
}

/** Empty state with optional action element. */
export function empty(text = "Nothing here yet.", action = null) {
  return t.div(
    { className: "state state-empty" },
    dots({ cols: 12, rows: 3, seed: 5, size: 7, gap: 3 }),
    t.span({ textContent: text }),
    action,
  );
}

/** Table in its scroll box. A head cell is its text, or the props of its <th>. */
export function table(head, rows, className = "table") {
  return t.div(
    { className: "table-wrap" },
    t.table(
      { className },
      t.thead({}, t.tr({}, head.map((h) => t.th(typeof h === "string" ? { textContent: h } : h)))),
      t.tbody({}, rows),
    ),
  );
}

/** Runs a page's load, keeping `loading` and `error` in its store (an autocancelled request is not an error). */
export async function loadInto(state, fn) {
  state.loading = true;
  state.error = null;
  try {
    await fn();
  } catch (err) {
    if (!err?.isAbort) state.error = err;
  } finally {
    state.loading = false;
  }
}

/** Error state for a failed load, with a retry button. */
export function errorState(err, retry) {
  return t.div(
    { className: "state state-error" },
    t.span({ textContent: errMessage(err) }),
    retry ? t.button({ className: "btn btn-sm", textContent: "Retry", onclick: retry }) : null,
  );
}

/** What a page shows while and after loadInto: the spinner, the error with its retry, or `view()`. */
export function loaded(state, load, view) {
  if (state.loading) return loading();
  return state.error ? errorState(state.error, load) : view();
}

/** Colored pill. kind: "neutral" | "info" | "success" | "warning" | "danger" | "accent". */
export function badge(text, kind = "neutral") {
  return t.span({ className: `badge badge-${kind}`, textContent: text });
}

/** Filter form of a list: `state.draft` is what is typed, `state.filter` what is applied, by `apply()`. */
export function searchBar(state, placeholder, apply) {
  return t.form(
    {
      className: "searchbar",
      onsubmit: (e) => {
        e.preventDefault();
        apply();
      },
    },
    t.input({
      className: "input",
      placeholder,
      value: () => state.draft,
      oninput: (e) => state.draft = e.target.value,
    }),
    t.button({ className: "btn btn-sm", type: "submit", textContent: "Search" }),
    t.button({
      className: "btn btn-sm btn-ghost",
      type: "button",
      textContent: "Clear",
      hidden: () => !state.filter,
      onclick: () => {
        state.draft = "";
        apply();
      },
    }),
  );
}

/** Filter chip; `active` is a function. */
export function chip(label, active, onclick, black = false) {
  return t.button({
    type: "button",
    className: () => `chip ${active() ? "active" : ""} ${black ? "chip-black" : ""}`,
    textContent: label,
    onclick,
  });
}

/** Chip that turns `state[key]` on and off and reloads the list. */
export function toggleChip(label, state, key, reload, black) {
  return chip(label, () => state[key], () => {
    state[key] = !state[key];
    reload();
  }, black);
}

/**
 * Pager for list results. state is a store with { page, perPage, totalItems, totalPages };
 * onchange(page) is called on navigation. totalItems -1 (skipTotal) shows only prev/next.
 */
export function pager(state, onchange) {
  return t.div(
    { className: "pager" },
    t.span({
      className: "pager-info",
      textContent: () => state.totalItems >= 0 ? `${state.totalItems} item${state.totalItems === 1 ? "" : "s"}` : "",
    }),
    t.button({
      className: "btn btn-sm btn-ghost",
      textContent: "‹ Prev",
      disabled: () => state.page <= 1,
      onclick: () => onchange(state.page - 1),
    }),
    t.span({
      className: "pager-page",
      textContent: () => state.totalPages > 0 ? `${state.page} / ${state.totalPages}` : String(state.page),
    }),
    t.button({
      className: "btn btn-sm btn-ghost",
      textContent: "Next ›",
      disabled: () => state.totalPages >= 0 && state.page >= state.totalPages,
      onclick: () => onchange(state.page + 1),
    }),
  );
}

/** Page wrapper: actions bar and body. The title is shown only in the topbar (app.store.title). */
export function page(title, actions, ...children) {
  app.store.title = title;
  return t.section(
    { className: "page" },
    t.header(
      { className: "page-header" },
      t.div({ className: "page-actions" }, actions),
    ),
    t.div({ className: "page-body" }, ...children),
  );
}

export const reducedMotion = () => globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A choice kept in this browser; null when there is none or the storage is blocked. */
export function stored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch { /* storage blocked: the choice lasts until the page closes */ }
}

/** Runs `fn` when `el` unmounts, chained before shablon's own hook (which releases the element watchers). */
export function onUnmount(el, fn) {
  const prev = el.onunmount;
  el.onunmount = (...args) => {
    fn();
    prev?.(...args);
  };
  return el;
}

/** Runs `fn` every `ms` while the tab is visible and `el` is mounted. */
export function poll(el, fn, ms) {
  const timer = setInterval(() => !document.hidden && fn(), ms);
  return onUnmount(el, () => clearInterval(timer));
}

/** On/off switch; `on` is a function. */
export function switchButton(on, onclick, props) {
  return t.button(
    { type: "button", role: "switch", className: "switch", ariaChecked: () => String(on()), onclick, ...props },
    t.span({ className: "switch-knob" }),
  );
}

/** Whole number with − and + buttons; `value` and `off` are functions. `onempty` runs when the field is cleared. */
export function stepper({ value, set, step, min, off, onempty, ...input }) {
  const put = (v) => set(Math.max(min, Math.trunc(v)));
  const button = (ariaLabel, textContent, disabled, by) =>
    t.button({
      type: "button",
      className: "stepper-btn",
      ariaLabel,
      textContent,
      disabled,
      onclick: () => put(value() + by),
    });
  return t.div(
    { className: "stepper" },
    button(`Decrease by ${step}`, "\u2212", () => off() || value() <= min, -step),
    t.input({
      className: "input stepper-input",
      type: "number",
      inputMode: "numeric",
      min,
      step: 1,
      disabled: off,
      value: () => String(value()),
      oninput: (e) => {
        const v = e.target.value;
        if (v === "") onempty?.();
        else if (Number.isFinite(Number(v))) put(Number(v));
      },
      ...input,
    }),
    button(`Increase by ${step}`, "+", off, step),
  );
}

/** Labeled form field wrapper; error is a string or () => string. */
export function field(label, input, error = "") {
  return t.label(
    { className: "field" },
    t.span({ className: "field-label", textContent: label }),
    input,
    t.span({ className: "field-error", textContent: error }),
  );
}
