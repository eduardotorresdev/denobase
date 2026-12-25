import { randomBytes } from "node:crypto";
import type { BlobInfo, BlobRange } from "../files/storage.ts";

/**
 * Go's http.ServeContent, which PB's filesystem.Serve hands every file to: Last-Modified, conditional
 * requests (If-Match/If-Unmodified-Since/If-None-Match/If-Modified-Since/If-Range), single and multipart
 * byte ranges, 206/304/412/416 with Go's bodies. PB sets no ETag, so neither do we.
 */

interface ByteRange {
  start: number;
  length: number;
}

const httpDate = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000).toUTCString();

/** Go compares at second precision and ignores a zero (unknown) mod time. */
function modSeconds(d: Date): number | null {
  const t = d.getTime();
  return t <= 0 || Number.isNaN(t) ? null : Math.floor(t / 1000);
}

function parseHttpDate(v: string | null): number | null {
  const t = Date.parse(v ?? "");
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

/**
 * Whether a list of ETags matches the file, null without the header. No ETag is ever set, so only "*" can match (Go's
 * etagStrongMatch/etagWeakMatch against "").
 */
const etagMatches = (v: string | null) => v ? v.split(",").some((t) => t.trim() === "*") : null;

/** Go's parseRange: null for "no ranges", "invalid"/"nooverlap" for the 416 cases. */
function parseRange(s: string | null, size: number): ByteRange[] | "invalid" | "nooverlap" | null {
  if (!s) return null;
  const b = "bytes=";
  if (!s.startsWith(b)) return "invalid";
  const out: ByteRange[] = [];
  let noOverlap = false;
  const num = (t: string) => (/^\d+$/.test(t) ? Number(t) : NaN);
  for (const raw of s.slice(b.length).split(",")) {
    const ra = raw.trim();
    if (!ra) continue;
    const m = ra.match(/^(\d*)\s*-\s*(.*)$/s);
    if (!m) return "invalid";
    const [, first, last] = m;
    if (first === "") {
      // "-n": the last n bytes.
      const length = Math.min(num(last), size);
      if (Number.isNaN(length)) return "invalid";
      out.push({ start: size - length, length });
      continue;
    }
    const start = Number(first);
    if (start >= size) {
      // Valid syntax, just past the end: skipped, and a 416 only if nothing else overlaps.
      noOverlap = true;
      continue;
    }
    const end = last === "" ? size - 1 : Math.min(num(last), size - 1);
    if (Number.isNaN(end) || start > end) return "invalid";
    out.push({ start, length: end - start + 1 });
  }
  if (noOverlap && out.length === 0) return "nooverlap";
  return out;
}

function goError(status: number, text: string, headers: Headers): Response {
  // Go's serveError drops the caching validators before http.Error writes the plain text body.
  for (const h of ["Cache-Control", "Content-Encoding", "ETag", "Last-Modified", "Content-Length"]) headers.delete(h);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(text + "\n", { status, headers });
}

export interface ServeContentOptions {
  request: Request;
  info: BlobInfo;
  /** Headers already chosen by the caller (Content-Type, Content-Disposition, ...). */
  headers: Headers;
  open: (range?: BlobRange) => Promise<ReadableStream<Uint8Array> | null>;
}

export async function serveContent(o: ServeContentOptions): Promise<Response> {
  const { request: req, info, headers } = o;
  const size = info.size;
  const mod = modSeconds(info.modified);
  const method = req.method.toUpperCase();
  const isGetHead = method === "GET" || method === "HEAD";
  if (mod !== null) headers.set("Last-Modified", httpDate(info.modified));

  // checkPreconditions, in Go's order.
  const ifMatch = etagMatches(req.headers.get("If-Match"));
  const unmodifiedSince = parseHttpDate(req.headers.get("If-Unmodified-Since"));
  const changed = mod !== null && unmodifiedSince !== null && mod > unmodifiedSince;
  if (ifMatch === false || (ifMatch === null && changed)) return new Response(null, { status: 412, headers });
  const ifNoneMatch = etagMatches(req.headers.get("If-None-Match"));
  const notModified = () => {
    for (const h of ["Content-Type", "Content-Length", "Content-Encoding"]) headers.delete(h);
    return new Response(null, { status: 304, headers });
  };
  if (ifNoneMatch) return isGetHead ? notModified() : new Response(null, { status: 412, headers });
  if (ifNoneMatch === null && isGetHead) {
    const since = parseHttpDate(req.headers.get("If-Modified-Since"));
    if (since !== null && mod !== null && mod <= since) return notModified();
  }
  const ifRange = req.headers.get("If-Range");
  // Only a date can match, since there is no ETag; anything else drops the range.
  const stale = ifRange && (/^("|W\/)/.test(ifRange) || mod === null || mod !== parseHttpDate(ifRange));

  const parsed = parseRange(isGetHead && !stale ? req.headers.get("Range") : null, size);
  if (parsed === "invalid" || parsed === "nooverlap") {
    headers.set("Content-Range", `bytes */${size}`);
    return goError(416, parsed === "invalid" ? "invalid range" : "invalid range: failed to overlap", headers);
  }
  let ranges = parsed ?? [];
  // A client asking for more than the file (overlaps) gets the whole file, as Go does.
  if (ranges.reduce((n, r) => n + r.length, 0) > size) ranges = [];

  headers.set("Accept-Ranges", "bytes");
  const ctype = headers.get("Content-Type") ?? "application/octet-stream";
  const head = method === "HEAD";
  const body = async (r?: ByteRange) => {
    if (head) return null;
    const s = await o.open(r && { start: r.start, end: r.start + r.length - 1 });
    if (!s) throw new Error("storage: blob vanished while serving");
    return s;
  };

  const contentRange = (r: ByteRange) => `bytes ${r.start}-${r.start + r.length - 1}/${size}`;

  if (ranges.length === 0) {
    headers.set("Content-Length", String(size));
    return new Response(await body(), { status: 200, headers });
  }
  if (ranges.length === 1) {
    const r = ranges[0];
    headers.set("Content-Range", contentRange(r));
    headers.set("Content-Length", String(r.length));
    return new Response(await body(r), { status: 206, headers });
  }

  // multipart/byteranges, byte for byte what Go's mime/multipart writer emits.
  const boundary = randomBytes(30).toString("hex");
  const enc = new TextEncoder();
  const parts = ranges.map((r, i) =>
    enc.encode(
      `${i ? "\r\n" : ""}--${boundary}\r\nContent-Range: ${contentRange(r)}\r\nContent-Type: ${ctype}\r\n\r\n`,
    )
  );
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const total = parts.reduce((n, p, i) => n + p.byteLength + ranges[i].length, 0) + tail.byteLength;
  headers.set("Content-Type", `multipart/byteranges; boundary=${boundary}`);
  headers.set("Content-Length", String(total));
  if (head) return new Response(null, { status: 206, headers });
  // Pull-driven, one range open at a time: the client's pace bounds what is read, and a disconnect stops it.
  let i = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let done = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (reader) {
        const r = await reader.read();
        if (!r.done) return ctl.enqueue(r.value);
        reader = null;
        i++;
      }
      if (i < ranges.length) {
        reader = (await body(ranges[i]))!.getReader();
        return ctl.enqueue(parts[i]);
      }
      if (!done) {
        done = true;
        ctl.enqueue(tail);
      }
      ctl.close();
    },
    async cancel(reason) {
      await reader?.cancel(reason).catch(() => {});
      reader = null;
    },
  }, { highWaterMark: 0 });
  return new Response(stream, { status: 206, headers });
}
