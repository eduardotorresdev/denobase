/**
 * PB's excerpt modifier (tools/picker): the plain text of an html string, cut at max characters. PB walks the tree
 * golang.org/x/net/html builds; this keeps only the open elements, enough to know where a block begins and ends and
 * what sits inside an element left out.
 */

/** PB excludeTags: left out with everything in them. */
const EXCLUDED = new Set([
  ...["head", "style", "script", "iframe", "embed", "applet", "object", "svg", "img", "picture", "dialog"],
  ...["template", "button", "form", "textarea", "input", "select", "option"],
]);
/** PB inlineTags: any other element puts a space around its text. */
const INLINE = new Set([
  ...["a", "abbr", "acronym", "b", "bdo", "big", "br", "button", "cite", "code", "em", "i", "label", "q", "small"],
  ...["span", "strong", "strike", "sub", "sup", "time"],
]);
const VOID = new Set([
  ...["area", "base", "basefont", "bgsound", "br", "embed", "hr", "img", "input", "keygen", "link", "meta", "param"],
  ...["source", "track", "wbr"],
]);
/** Their content is text up to their own end tag. */
const RAW = new Set([
  ...["iframe", "noembed", "noframes", "noscript", "script", "style", "textarea", "title", "xmp"],
]);
/** What the parser leaves in <head> while no body content came. */
const HEAD = new Set([
  ...["base", "basefont", "bgsound", "link", "meta", "noframes", "noscript", "script", "style", "template", "title"],
]);
/** Dropped by the parser outside a table. */
const TABLE_PART = new Set(["caption", "col", "colgroup", "tbody", "td", "tfoot", "th", "thead", "tr"]);
/** An end tag does not reach past these. */
const SCOPE = ["applet", "caption", "marquee", "object", "table", "td", "template", "th"];
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
/** An open one of these ends when another starts, unless one of `within` is nearer. */
const SIBLINGS = new Map<string, { ends: string[]; within: string[] }>(Object.entries({
  button: { ends: ["button"], within: SCOPE },
  dd: { ends: ["dd", "dt"], within: ["dl", ...SCOPE] },
  dt: { ends: ["dd", "dt"], within: ["dl", ...SCOPE] },
  li: { ends: ["li"], within: ["ol", "ul", ...SCOPE] },
  option: { ends: ["option"], within: ["select", ...SCOPE] },
  select: { ends: ["select"], within: SCOPE },
  td: { ends: ["td", "th"], within: ["table"] },
  th: { ends: ["td", "th"], within: ["table"] },
  tr: { ends: ["tr"], within: ["table"] },
}));
/** Past this depth the rest is not read: each end tag looks through the open elements. */
const MAX_OPEN = 512;

interface Open {
  name: string;
  /** Its text is left out. */
  skip: boolean;
  /** Puts a space where it ends. */
  block: boolean;
}

const MARKUP = /<(?=[a-zA-Z/!?])/g;
const NAME = /[^\t\n\f\r />]*/y;
const isSpace = (ch: string | undefined) => ch !== undefined && "\t\n\f\r ".includes(ch);
const encoder = new TextEncoder();

export function excerpt(html: string, max: number, withEllipsis: boolean): string {
  // The space <html> and <body> start with; trimmed at the end, but part of the length PB watches.
  let out = " ", bytes = 1, runes = 0, spaced = true;
  let inHead = true;
  const open: Open[] = [];

  const skipping = () => open.length > 0 && open[open.length - 1].skip;
  // PB enters no element once it has enough, counting bytes; text beside the elements still goes in.
  const full = () => bytes > max + 2;
  const space = () => {
    if (spaced || skipping()) return;
    out += " ";
    bytes++;
    if (runes) runes++;
    spaced = true;
  };
  const text = (raw: string, entities = true) => {
    if (inHead && raw.trim()) inHead = false;
    if (skipping()) return;
    let txt = (entities ? decode(raw) : raw).replaceAll("\0", "").replace(/[\t\n\f\r ]+/g, " ");
    if (spaced) txt = txt.replace(/^ /, "");
    if (!txt) return;
    spaced = txt.endsWith(" ");
    out += txt;
    bytes += encoder.encode(txt).length;
    for (const _ of runes ? txt : trim(txt)) runes++;
  };
  /** Index of the innermost open element named in names, or -1 when there is none or one of within is nearer. */
  const nearest = (names: string[], within: string[]) => {
    for (let i = open.length - 1; i >= 0; i--) {
      if (names.includes(open[i].name)) return i;
      if (within.includes(open[i].name)) return -1;
    }
    return -1;
  };
  const closeFrom = (i: number) => {
    if (i < 0) return;
    if (open.splice(i).some((e) => e.block)) space();
  };

  const end = (name: string) => {
    if (name === "p" && nearest(["p"], SCOPE) < 0) return space(); // the parser makes an empty paragraph of it
    if (INLINE.has(name) && !EXCLUDED.has(name)) {
      // Closed under a block that is still open, it ends alone.
      const i = open.findLastIndex((e) => e.name === name);
      if (i >= 0) open.splice(i, 1);
      return;
    }
    const names = HEADINGS.includes(name) ? HEADINGS : [name];
    const table = name === "table" || TABLE_PART.has(name);
    closeFrom(nearest(names, table ? ["table", "template"] : name === "li" ? ["ol", "ul", ...SCOPE] : SCOPE));
  };

  /** Returns where to go on reading: past the content, for an element that holds only text. */
  const start = (name: string, at: number, selfClosing: boolean): number => {
    if (name === "html" || name === "head" || name === "frame" || name === "frameset") return at;
    if (name === "body") {
      inHead = false;
      return at;
    }
    const foreign = open.some((e) => e.name === "svg" || e.name === "math");
    if (TABLE_PART.has(name) && !open.some((e) => e.name === "table")) return at;
    if (name === "form" && open.some((e) => e.name === "form")) return at;
    const hidden = EXCLUDED.has(name) || (inHead && HEAD.has(name));
    if (!HEAD.has(name)) inHead = false;
    if (!INLINE.has(name) && !hidden) closeFrom(nearest(["p"], SCOPE));
    const sibling = SIBLINGS.get(name);
    if (sibling) closeFrom(nearest(sibling.ends, sibling.within));

    const block = !hidden && !INLINE.has(name) && !skipping();
    if (block) space();
    if (name === "plaintext" || (RAW.has(name) && !foreign)) {
      const stop = name === "plaintext" ? html.length : endOfRaw(html, name, at);
      if (!hidden && !full()) text(html.slice(at, stop), name === "title");
      if (block) space();
      return stop < html.length ? tagEnd(html, stop) : html.length;
    }
    if (VOID.has(name) || name === "col" || (selfClosing && (foreign || name === "svg" || name === "math"))) return at;
    open.push({ name, block, skip: skipping() || hidden || full() });
    return at;
  };

  for (let at = 0; at >= 0 && at < html.length && open.length < MAX_OPEN;) {
    MARKUP.lastIndex = at;
    const lt = MARKUP.exec(html)?.index ?? html.length;
    if (lt > at) {
      text(html.slice(at, lt));
      // Enough for the answer, whatever follows.
      if (runes > max && !spaced) break;
    }
    if (lt >= html.length) break;
    const closing = html[lt + 1] === "/";
    NAME.lastIndex = lt + (closing ? 2 : 1);
    if (!/[a-zA-Z]/.test(html[NAME.lastIndex] ?? "")) {
      at = commentEnd(html, lt);
      continue;
    }
    let name = NAME.exec(html)![0].toLowerCase();
    if (name === "image") name = "img";
    at = tagEnd(html, NAME.lastIndex);
    // A tag that never ends is no tag, and nothing follows it.
    if (at < 0) break;
    if (closing) end(name);
    else at = start(name, at, html[at - 2] === "/");
  }

  const plain = trim(out);
  const chars = [...plain];
  if (chars.length <= max) return plain;
  return trim(chars.slice(0, max).join("")) + (withEllipsis ? "..." : "");
}

/** Go's strings.TrimSpace; JS trims U+FEFF too and keeps U+0085. */
const GO_SPACE = "[\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
// The lookbehind makes a long run of spaces inside the text be tried once, not once per space.
const EDGES = new RegExp(`^${GO_SPACE}+|(?<!${GO_SPACE})${GO_SPACE}+$`, "g");
const trim = (s: string) => s.replace(EDGES, "");

/** Index past the ">" of the tag whose name ends at i (a ">" in a quoted value is not it), or -1. */
function tagEnd(s: string, i: number): number {
  for (; i < s.length; i++) {
    if (s[i] === ">") return i + 1;
    if (s[i] !== "=") continue;
    while (isSpace(s[i + 1])) i++;
    const quote = s[i + 1];
    if (quote === '"' || quote === "'") {
      i = s.indexOf(quote, i + 2);
      if (i < 0) return -1;
    } else while (i + 1 < s.length && s[i + 1] !== ">" && !isSpace(s[i + 1])) i++;
  }
  return -1;
}

/** Index past the comment, doctype or stray markup starting at i, or -1. */
function commentEnd(s: string, i: number): number {
  if (!s.startsWith("<!--", i)) return s.indexOf(">", i) + 1 || -1;
  if (s.startsWith(">", i + 4)) return i + 5;
  if (s.startsWith("->", i + 4)) return i + 6;
  const close = /--!?>/g;
  close.lastIndex = i + 4;
  return close.exec(s) ? close.lastIndex : -1;
}

/** Index of the end tag of a text-only element, or the end of s. */
function endOfRaw(s: string, name: string, from: number): number {
  const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
  close.lastIndex = from;
  return close.exec(s)?.index ?? s.length;
}

/** U+00A0 to U+00FF, in order: the names html also takes without a semicolon. */
const LATIN1 = ("nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 " +
  "sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml " +
  "Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml " +
  "times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil " +
  "egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash " +
  "ugrave uacute ucirc uuml yacute thorn yuml").split(" ");
/** The other names of HTML 4 (editors write these); the two thousand HTML 5 added stay as written. */
const OTHERS = "apos39 OElig338 oelig339 Scaron352 scaron353 Yuml376 fnof402 circ710 tilde732 Alpha913 Beta914 " +
  "Gamma915 Delta916 Epsilon917 Zeta918 Eta919 Theta920 Iota921 Kappa922 Lambda923 Mu924 Nu925 Xi926 Omicron927 " +
  "Pi928 Rho929 Sigma931 Tau932 Upsilon933 Phi934 Chi935 Psi936 Omega937 alpha945 beta946 gamma947 delta948 " +
  "epsilon949 zeta950 eta951 theta952 iota953 kappa954 lambda955 mu956 nu957 xi958 omicron959 pi960 rho961 " +
  "sigmaf962 sigma963 tau964 upsilon965 phi966 chi967 psi968 omega969 thetasym977 upsih978 piv982 ensp8194 " +
  "emsp8195 thinsp8201 zwnj8204 zwj8205 lrm8206 rlm8207 ndash8211 mdash8212 lsquo8216 rsquo8217 sbquo8218 " +
  "ldquo8220 rdquo8221 bdquo8222 dagger8224 Dagger8225 bull8226 hellip8230 permil8240 prime8242 Prime8243 " +
  "lsaquo8249 rsaquo8250 oline8254 frasl8260 euro8364 image8465 weierp8472 real8476 trade8482 alefsym8501 " +
  "larr8592 uarr8593 rarr8594 darr8595 harr8596 crarr8629 lArr8656 uArr8657 rArr8658 dArr8659 hArr8660 " +
  "forall8704 part8706 exist8707 empty8709 nabla8711 isin8712 notin8713 ni8715 prod8719 sum8721 minus8722 " +
  "lowast8727 radic8730 prop8733 infin8734 ang8736 and8743 or8744 cap8745 cup8746 int8747 there48756 sim8764 " +
  "cong8773 asymp8776 ne8800 equiv8801 le8804 ge8805 sub8834 sup8835 nsub8836 sube8838 supe8839 oplus8853 " +
  "otimes8855 perp8869 sdot8901 lceil8968 rceil8969 lfloor8970 rfloor8971 lang10216 rang10217 loz9674 " +
  "spades9824 clubs9827 hearts9829 diams9830";
const BARE = new Map<string, string>([
  ...LATIN1.map((n, i) => [n, String.fromCharCode(160 + i)] as const),
  ...Object.entries({ amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: '"', QUOT: '"' }),
  ...Object.entries({ COPY: "\u00a9", REG: "\u00ae" }),
]);
const NAMED = new Map<string, string>([
  ...BARE,
  ...OTHERS.split(" ").map((e) => {
    // there4 is the one name ending in a digit.
    const m = /^(there4|\D+)(\d+)$/.exec(e)!;
    return [m[1], String.fromCharCode(Number(m[2]))] as const;
  }),
]);
/** html reads the numeric references 128 to 159 as windows-1252. */
const CP1252 = "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
  "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#(?:[xX]([0-9a-fA-F]+)|(\d+));?|([a-zA-Z][a-zA-Z0-9]*)(;?))/g, (raw, hex, dec, name, semi) => {
    if (name === undefined) {
      const n = hex === undefined ? parseInt(dec, 10) : parseInt(hex, 16);
      if (n >= 128 && n <= 159) return CP1252[n - 128];
      return n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? "\ufffd" : String.fromCodePoint(n);
    }
    const whole = semi ? NAMED.get(name) : BARE.get(name);
    if (whole !== undefined) return whole;
    // The longest name that needs no semicolon, with what follows it kept: "&notit;" is "¬it;".
    for (let n = Math.min(name.length, 6); n > 1; n--) {
      const c = BARE.get(name.slice(0, n));
      if (c !== undefined) return c + name.slice(n) + semi;
    }
    return raw;
  });
}
