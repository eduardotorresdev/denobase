import { scrub } from "../telemetry/span.ts";

/** What makes two errors the same issue: the type, the message without what varies, and where the app's code threw. */
export interface ErrorShape {
  type: string;
  /** The message as shown: cut and redacted like the ones on spans. */
  message: string;
  /** The message without ids, numbers and quoted parts: what is compared. */
  pattern: string;
  /** `function file` of the frame, without its line, so an edit above it does not make a new issue. */
  frame: string;
  /** `file:line` of the frame, as shown. */
  place: string;
}

const MAX_MESSAGE = 500;
/** Longer than what is shown: a quote the cut left open would leave its content, which varies, in the pattern. */
const MAX_COMPARED = 2_000;

/**
 * The varying parts of a message, each replaced by a constant. An id that slips through makes one issue (and one
 * alert) per error, so what looks like an id goes even when it could be a word: 15 characters of [a-z0-9] (a PB id
 * may hold no digit), and any longer run with a digit in it (hashes, ULIDs, nanoids, temp names).
 */
export function normalizeMessage(message: string): string {
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    // An apostrophe inside a word (can't) neither opens nor closes a quote.
    .replace(/"[^"]*(?:"|$)|`[^`]*(?:`|$)|“[^”]*(?:”|$)|(?<!\w)'[^]*?(?:'(?!\w)|$)/g, "?")
    .replace(/(\bhttps?:\/\/[^\s/?#]+)[^\s)\],;]*/gi, "$1/")
    .replace(/\b[a-z0-9]{15}\b/g, "<id>")
    .replace(/(?<![\w-])(?=[\w-]*\d)[\w-]{10,}/g, "<id>")
    .replace(/\d+/g, "<n>")
    // A list of values is one value, however many there are (one included).
    .replace(/(?:<id>|<n>|\?)(?:[\s,;:|]+(?:<id>|<n>|\?))*/g, "?")
    .replace(/\s+/g, " ")
    .trim();
}

/** This package's own files: a checkout, or its place on JSR. */
const PACKAGE = new URL("../../", import.meta.url).href;
const FRAME = /^\s*at (?:async )?(?:(.+?) \()?((?:file|https?|npm|jsr|node|ext):[^\s()]+?):(\d+):\d+\)?$/;

interface Frame {
  fn: string;
  file: string;
  line: string;
}

function framesOf(stack: string): Frame[] {
  const out: Frame[] = [];
  for (const line of stack.split("\n")) {
    const m = line.match(FRAME);
    if (m) out.push({ fn: m[1] ?? "", file: m[2], line: m[3] });
  }
  return out;
}

const isOwn = (f: Frame) =>
  f.file.startsWith("file:") && !f.file.startsWith(PACKAGE) && !f.file.includes("/node_modules/");

function relative(file: string): string {
  if (file.startsWith(PACKAGE)) return `denobase/${file.slice(PACKAGE.length)}`;
  let cwd = "";
  try {
    cwd = new URL(`file://${Deno.cwd()}/`).href;
  } catch { /* no read permission */ }
  return cwd && file.startsWith(cwd) ? file.slice(cwd.length) : file;
}

export function shapeOf(error: unknown): ErrorShape {
  const e = error instanceof Error ? error : undefined;
  const text = e ? e.message : String(error);
  const frames = framesOf(e?.stack ?? "");
  // Thrown by the framework or a library with none of the app's code below: its first frame still tells it apart.
  const at = frames.find(isOwn) ?? frames.find((f) => /^(file|https?):/.test(f.file)) ?? frames[0];
  const file = at ? relative(at.file) : "";
  return {
    type: e ? e.name || "Error" : typeof error,
    message: scrub(text, MAX_MESSAGE),
    pattern: normalizeMessage(scrub(text, MAX_COMPARED)),
    frame: at ? `${at.fn} ${file}`.trim() : "",
    place: at ? `${file}:${at.line}` : "",
  };
}
