import type { Context, MiddlewareHandler } from "hono";
import { Buffer } from "node:buffer";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";

/** Below this gzip saves nothing worth its work: the answer fits a packet or two anyway. */
const MIN_BYTES = 1024;
/** Past this the work leaves the event loop, for zlib's own threads. */
const ASYNC_BYTES = 256 * 1024;
/** The fastest level: JSON repeats its field names, so it already shrinks some six times. */
const LEVEL = { level: 1 };
const gzipAsync = promisify(gzip);

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * Routes whose answers are not touched: files (sent as stored, with ranges and a length), and those that hand out a
 * credential. Compressed next to something the caller chose, a secret leaks through the size of the answer (BREACH).
 */
const PLAIN = [
  /^\/api\/(files|backups)\//,
  /^\/api\/collections\/[^/]+\/(auth-|impersonate\/|request-)/,
  /^\/oauth\//,
];
/** A JWT anywhere else (a consumer's own sign-in route, an MCP tool): its second part always starts like this. */
const JWT_MARK = ".eyJ";
const carriesJwt = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).includes(JWT_MARK);

/** Whether Accept-Encoding takes gzip, by its q-values: listed (or `*`), not refused, not less wanted than identity. */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  const q = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    const weight = params.find((p) => /^q\s*=/.test(p));
    const n = weight === undefined ? 1 : Number(weight.slice(weight.indexOf("=") + 1));
    // A weight that is no number says nothing certain: plain is always understood.
    if (name) q.set(name, Number.isNaN(n) ? 0 : n);
  }
  const wanted = q.get("gzip") ?? q.get("x-gzip") ?? q.get("*") ?? 0;
  return wanted > 0 && wanted >= (q.get("identity") ?? 0);
}

function compressible(c: Context, res: Response): boolean {
  const h = res.headers;
  return !!res.body && JSON_TYPE.test(h.get("Content-Type") ?? "") && !h.has("Content-Encoding") &&
    res.status !== 206 && !h.has("Content-Range") && !h.has("Accept-Ranges") &&
    !/\bno-transform\b/i.test(h.get("Cache-Control") ?? "") && !PLAIN.some((re) => re.test(c.req.path));
}

type Read = ReadableStreamReadResult<Uint8Array>;

/**
 * The bytes of a body that is all in memory (one chunk, then the end, both there at once), or the same body as a
 * stream when it is still being produced: that one goes out as it comes, never held back to be compressed.
 */
async function inMemory(body: ReadableStream<Uint8Array>): Promise<Uint8Array | ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const reads: Promise<Read>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<null>((r) => timer = setTimeout(() => r(null), 0));
  // null: not there yet, or failed; either way the stream below hands it on.
  const next = () => {
    const read = reader.read();
    reads.push(read);
    return Promise.race([read.catch(() => null), later]);
  };
  const first = await next();
  const end = first && !first.done ? await next() : first;
  clearTimeout(timer);
  if (end?.done) return first?.value ?? new Uint8Array();
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const r = await (reads.shift() ?? reader.read());
      if (r.done) ctrl.close();
      else ctrl.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why),
  }, { highWaterMark: 0 });
}

/** Gzips the API's JSON answers for clients that take it; every other answer goes out as it was. */
export function compress(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (!compressible(c, c.res)) return;
    // Plain or not, the answer depends on it: a cache in the way must not give the gzip to who cannot read it.
    if (!/(^|,)\s*(\*|accept-encoding)\s*(,|$)/i.test(c.res.headers.get("Vary") ?? "")) {
      c.header("Vary", "Accept-Encoding", { append: true });
    }
    if (c.req.method === "HEAD" || !acceptsGzip(c.req.header("Accept-Encoding"))) return;
    const res = c.res;
    const headers = new Headers(res.headers);
    let body = await inMemory(res.body!);
    if (body instanceof Uint8Array && body.length >= MIN_BYTES && !carriesJwt(body)) {
      body = body.length > ASYNC_BYTES ? await gzipAsync(body, LEVEL) : gzipSync(body, LEVEL);
      headers.set("Content-Encoding", "gzip");
      headers.delete("Content-Length");
      // The bytes are no longer the ones a strong tag names.
      const etag = headers.get("ETag");
      if (etag && !etag.startsWith("W/")) headers.set("ETag", `W/${etag}`);
    }
    // Cleared first: Hono copies the headers of the answer being replaced (its Content-Length) over the new one's.
    c.res = undefined;
    c.res = new Response(body as BodyInit, { status: res.status, statusText: res.statusText, headers });
  };
}
