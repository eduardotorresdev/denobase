/** Text for HTML, in content or in a quoted attribute; the entities are those of Go's html package, as in PB's mails. */
export const escapeHtml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;")
    .replaceAll("'", "&#39;");
