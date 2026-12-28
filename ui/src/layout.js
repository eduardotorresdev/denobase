import { resetBootstrap } from "./router.js";
import { dismissToast, reducedMotion, remember, stored } from "./ui.js";

/** 16px line icons, stroke 1.5, same grid for every nav item. */
const svg = (paths) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

/** Label (its route, but for the Dashboard at "#/") and icon. */
const NAV = [
  [
    "Dashboard",
    '<rect x="2" y="2" width="5" height="5"/><rect x="9" y="2" width="5" height="5"/><rect x="2" y="9" width="5" height="5"/><rect x="9" y="9" width="5" height="5"/>',
  ],
  ["Logs", '<path d="M3 3h10M3 6.5h7M3 10h10M3 13.5h5"/>'],
  ["Traces", '<path d="M2 4h6M5 8h7M8 12h6"/>'],
  ["Issues", '<path d="M8 2 14.5 13.5h-13z"/><path d="M8 6.5v3.2M8 11.7v.1"/>'],
  ["Queries", '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14M7 4.8V7l1.5 1"/>'],
  ["Queue", '<path d="M3 4h10M3 8h10M3 12h6"/>'],
  ["Services", '<rect x="3" y="3" width="10" height="4" rx="1"/><rect x="3" y="9" width="10" height="4" rx="1"/>'],
  ["Crons", '<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/>'],
  [
    "Backups",
    '<path d="M2.5 8a5.5 5.5 0 0 1 9.6-3.7L13.5 6"/><path d="M13.5 2.5V6H10"/><path d="M13.5 8a5.5 5.5 0 0 1-9.6 3.7L2.5 10"/><path d="M2.5 13.5V10H6"/>',
  ],
  ["Notifications", '<path d="M4 6.5a4 4 0 0 1 8 0V10l1.5 2h-11L4 10z"/><path d="M6.5 14h3"/>'],
  ["OAuth", '<circle cx="5.5" cy="8" r="3"/><path d="M8.5 8H14M12 8v2.5M14 8v2"/>'],
  [
    "Settings",
    '<circle cx="8" cy="8" r="2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
  ],
];

function isActive(href) {
  const p = app.store.path || "#/";
  return href === "#/" ? p === "#/" || p === "#" : p === href || p.startsWith(href + "/") || p.startsWith(href + "?");
}

function logout() {
  app.pb.authStore.clear();
  resetBootstrap();
  globalThis.location.hash = "#/login";
}

function collectionItem(c) {
  return t.a(
    {
      rid: c.id,
      className: () => `nav-item nav-sub ${isActive("#/records/" + c.name) ? "active" : ""}`,
      href: "#/records/" + c.name,
      title: `${c.name} (${c.type})`,
    },
    t.span({ className: `dot dot-${c.type}` }),
    t.span({ className: "nav-label", textContent: c.name }),
  );
}

const SYS_KEY = "denobase.sidebar.system";
const isSysRoute = () => (app.store.path || "").startsWith("#/records/_");

/** FLIP: animate every sidebar child from its old box (First) to its new one (Last). */
function flip(sidebar, mutate) {
  const els = [...sidebar.querySelectorAll(".nav-system-toggle ~ *, .nav-system-toggle ~ * .nav-item")];
  const first = new Map(els.map((el) => [el, el.getBoundingClientRect()]));
  mutate();
  if (reducedMotion()) return;
  const opts = { duration: 220, easing: "cubic-bezier(.2,.7,.2,1)" };
  for (const el of sidebar.querySelectorAll(".nav-system-list .nav-item")) {
    const f = first.get(el);
    const l = el.getBoundingClientRect();
    if (f && f.height) {
      el.animate([{ transform: `translateY(${f.top - l.top}px)` }, { transform: "none" }], opts);
    } else if (l.height) {
      // Revealed item: invert to the toggle's position, then play in.
      const top = sidebar.querySelector(".nav-system-toggle").getBoundingClientRect().top;
      el.animate([{ transform: `translateY(${top - l.top}px)`, opacity: 0 }, { transform: "none", opacity: 1 }], opts);
    }
  }
}

function systemSection() {
  let open = stored(SYS_KEY) === "1" || isSysRoute();
  const listId = "nav-system-list";
  const apply = (root) => {
    const btn = root.querySelector(".nav-system-toggle");
    btn.setAttribute("aria-expanded", String(open));
    btn.setAttribute("aria-controls", listId);
    btn.classList.toggle("open", open);
    root.querySelector(".nav-system-list").hidden = !open;
  };
  const toggle = (e) => {
    const sb = e.currentTarget.closest(".sidebar");
    const list = sb.querySelector(".nav-system-list");
    open = !open;
    remember(SYS_KEY, open ? "1" : "0");
    if (open) {
      flip(sb, () => apply(sb));
    } else {
      // Collapse: play items into the toggle, then hide (Last state).
      const btn = sb.querySelector(".nav-system-toggle");
      btn.setAttribute("aria-expanded", "false");
      btn.classList.remove("open");
      if (reducedMotion()) return apply(sb);
      const top = btn.getBoundingClientRect().top;
      const anims = [...list.querySelectorAll(".nav-item")].map((el) =>
        el.animate([{ transform: "none", opacity: 1 }, {
          transform: `translateY(${top - el.getBoundingClientRect().top}px)`,
          opacity: 0,
        }], { duration: 180, easing: "cubic-bezier(.4,0,.6,1)" })
      );
      Promise.all(anims.map((a) => a.finished)).then(() => !open && apply(sb), () => {});
    }
  };
  return t.div(
    {
      className: () => {
        // Auto-expand when navigating to a "_" collection.
        if (isSysRoute()) open = true;
        queueMicrotask(() => {
          const sb = document.querySelector(".sidebar");
          if (sb) apply(sb);
        });
        return "nav-system";
      },
    },
    t.button(
      {
        type: "button",
        className: () => `nav-section nav-system-toggle ${open ? "open" : ""}`,
        onclick: toggle,
      },
      t.span({ className: "nav-chevron", ariaHidden: "true", innerHTML: svg('<path d="M6 4l4 4-4 4"/>') }),
      t.span({ textContent: "System" }),
    ),
    t.nav(
      { id: listId, className: "nav nav-collections nav-system-list", hidden: !open, ariaLabel: "System collections" },
      () => app.store.collections.filter((c) => c.name.startsWith("_")).map(collectionItem),
    ),
  );
}

function sidebar() {
  return t.aside(
    { className: "sidebar" },
    t.a(
      { className: "brand", href: "#/" },
      t.img({ className: "brand-logo", src: "assets/logo.svg", alt: "" }),
      t.span({ className: "brand-name", textContent: () => app.store.settings?.meta?.appName || "Denobase" }),
    ),
    t.nav(
      { className: "nav" },
      NAV.map(([label, icon]) => {
        const href = label === "Dashboard" ? "#/" : `#/${label.toLowerCase()}`;
        return t.a(
          { className: () => `nav-item ${isActive(href) ? "active" : ""}`, href, title: label },
          t.span({ className: "nav-icon", innerHTML: svg(icon) }),
          t.span({ className: "nav-label", textContent: label }),
        );
      }),
    ),
    t.div({ className: "nav-section", textContent: "Collections" }),
    t.nav(
      { className: "nav nav-collections" },
      () => app.store.collections.filter((c) => !c.name.startsWith("_")).map(collectionItem),
    ),
    systemSection(),
  );
}

function header() {
  return t.header(
    { className: "topbar" },
    t.div({ className: "topbar-title", textContent: () => app.store.title }),
    t.div(
      { className: "topbar-actions" },
      t.span({ className: "topbar-user", textContent: () => app.store.authEmail }),
      t.button({ className: "btn btn-ghost btn-sm", textContent: "Logout", onclick: logout }),
    ),
  );
}

function toasts() {
  return t.div(
    { className: "toasts" },
    () =>
      app.store.toasts.map((x) =>
        t.div({
          rid: x.id,
          className: `toast toast-${x.type}`,
          textContent: x.message,
          onclick: () => dismissToast(x.id),
        })
      ),
  );
}

/** The whole app: shell (sidebar + header + page) when signed in, the bare page on guest routes. */
export function layout() {
  // Built fresh on each switch: shablon unwatches an element's reactive parts once it leaves the DOM.
  const shell = () =>
    t.div(
      { rid: "shell", className: "shell" },
      sidebar(),
      t.div({ className: "main" }, header(), t.main({ className: "content" }, () => app.store.page)),
    );
  const bare = () => t.div({ rid: "bare", className: "bare" }, () => app.store.page);
  return t.div({ className: "app" }, () => (app.store.showShell ? shell() : bare()), toasts());
}
