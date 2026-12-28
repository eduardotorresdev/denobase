/** PB's S3 filesystem as a BlobStore: same keys as on disk, the client's type kept as the object's Content-Type. */
import type { S3Config } from "../../settings/model.ts";
import { concat } from "../bytes.ts";
import type { BlobBody, BlobInfo, BlobMeta, BlobObject, BlobRange, BlobStore } from "../storage.ts";
import { md5Base64, S3Client, S3Error, xmlAll, xmlEscape, xmlOne } from "./client.ts";
import { uriEncode } from "./sigv4.ts";

/** Above this (or when the size is unknown and the stream runs past it) an upload goes multipart, in parts this big. */
export const MULTIPART_THRESHOLD = 8 * 1024 * 1024;

/** DeleteObjects takes at most this many keys per call. */
const DELETE_BATCH = 1000;

/** The stream cut into parts of exactly size bytes; only the last one, marked so, may be shorter. */
async function* partsOf(
  body: ReadableStream<Uint8Array>,
  size: number,
): AsyncGenerator<[part: Uint8Array, last: boolean]> {
  let buf = new Uint8Array(size), n = 0;
  for await (let chunk of body) {
    while (chunk.byteLength) {
      // A full part leaves only when more bytes follow: a stream that ends exactly on it is one PUT.
      if (n === size) {
        yield [buf, false];
        buf = new Uint8Array(size);
        n = 0;
      }
      const take = chunk.subarray(0, size - n);
      buf.set(take, n);
      n += take.byteLength;
      chunk = chunk.subarray(take.byteLength);
    }
  }
  yield [buf.subarray(0, n), true];
}

const gzipped = (res: Response) => res.headers.get("content-encoding") === "gzip";

/** The object's size as declared, or null: the length of a compressed answer is not it. */
const declaredSize = (res: Response) => gzipped(res) ? null : res.headers.get("content-length");

function info(key: string, res: Response, size: number): BlobInfo {
  const lm = res.headers.get("last-modified");
  return { key, size, type: res.headers.get("content-type") ?? "", modified: lm ? new Date(lm) : new Date(0) };
}

/** S3 can answer 200 with an <Error> body when a completion or a copy fails late. */
function throwLateError(text: string): void {
  if (/<Error>/.test(text)) {
    throw new S3Error(500, xmlOne(text, "Code") ?? "InternalError", xmlOne(text, "Message") ?? text);
  }
}

export class S3Storage implements BlobStore {
  readonly client: S3Client;
  /** Exposed so tests can drive multipart with small bodies; S3 itself needs parts of at least 5MB. */
  partSize = MULTIPART_THRESHOLD;

  constructor(readonly cfg: S3Config, fetcher?: typeof fetch) {
    this.client = new S3Client(cfg, fetcher);
  }

  async put(key: string, body: BlobBody, meta: BlobMeta): Promise<void> {
    const headers = meta.type ? { "content-type": meta.type } : undefined;
    if (body instanceof Uint8Array && body.byteLength <= this.partSize) {
      (await this.client.send({ method: "PUT", key, headers, body })).body?.cancel();
      return;
    }
    const stream = body instanceof Uint8Array ? new Blob([body as Uint8Array<ArrayBuffer>]).stream() : body;
    const parts = partsOf(stream, this.partSize);
    try {
      const [first, whole] = (await parts.next()).value!;
      if (whole) (await this.client.send({ method: "PUT", key, headers, body: first })).body?.cancel();
      else await this.#multipart(key, headers, first, parts);
    } finally {
      await parts.return(undefined).catch(() => {});
    }
  }

  async #multipart(
    key: string,
    headers: Record<string, string> | undefined,
    first: Uint8Array,
    rest: AsyncIterator<[Uint8Array, boolean]>,
  ): Promise<void> {
    const init = await this.client.send({ method: "POST", key, query: [["uploads", ""]], headers });
    const uploadId = xmlOne(await init.text(), "UploadId");
    if (!uploadId) throw new S3Error(500, "InvalidResponse", "CreateMultipartUpload returned no UploadId");
    try {
      const etags: string[] = [];
      const upload = async (part: Uint8Array) => {
        const res = await this.client.send({
          method: "PUT",
          key,
          query: [["partNumber", String(etags.length + 1)], ["uploadId", uploadId]],
          body: part,
        });
        res.body?.cancel();
        etags.push(res.headers.get("etag") ?? "");
      };
      await upload(first);
      // Not for await: a failed part would cancel the source before the abort below, which a slow cancel then delays.
      for (let p = await rest.next(); !p.done; p = await rest.next()) await upload(p.value[0]);
      const xml = `<CompleteMultipartUpload>${
        etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(e)}</ETag></Part>`).join("")
      }</CompleteMultipartUpload>`;
      const done = await this.client.send({
        method: "POST",
        key,
        query: [["uploadId", uploadId]],
        headers: { "content-type": "application/xml" },
        body: new TextEncoder().encode(xml),
        signBody: true,
      });
      throwLateError(await done.text());
    } catch (e) {
      // Parts of an unfinished upload are billed until aborted: never leave one behind.
      await this.client.send({ method: "DELETE", key, query: [["uploadId", uploadId]] })
        .then((r) => r.body?.cancel(), () => {});
      throw e;
    }
  }

  async get(key: string, opts?: { range?: BlobRange }): Promise<BlobObject | null> {
    const r = opts?.range;
    const headers = r ? { range: `bytes=${r.start}-${r.end ?? ""}` } : undefined;
    const res = await this.client.send({ method: "GET", key, headers }, [404, 416]);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status === 416) {
      // A range past the end: the caller decides from the size, so answer an empty body with it.
      await res.body?.cancel();
      const st = await this.stat(key);
      return st ? { ...st, body: new Blob([]).stream() } : null;
    }
    const size = res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1] ?? declaredSize(res);
    let body = res.body ?? new Blob([]).stream();
    // Asked for identity, fetch no longer decompresses by itself: a proxy that compresses anyway is undone here.
    if (gzipped(res)) body = body.pipeThrough(new DecompressionStream("gzip"));
    if (size !== null) return { ...info(key, res, Number(size)), body };
    // The size was left out anyway: it is never taken for 0, the object is read to learn it.
    const all = await new Response(body).bytes();
    return { ...info(key, res, all.byteLength), body: new Blob([all]).stream() };
  }

  /** An object's first n bytes, whole size and ETag, all of one version of it; null when absent. */
  async peek(key: string, n: number): Promise<{ head: Uint8Array; size: number; etag: string } | null> {
    const res = await this.client.send({ method: "GET", key, headers: { range: `bytes=0-${n - 1}` } }, [404, 416]);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status === 416) {
      // An empty object has no first byte to range over; HEAD answers the rest.
      await res.body?.cancel();
      const st = await this.client.send({ method: "HEAD", key }, [404]);
      if (st.status === 404) return null;
      const size = Number(st.headers.get("content-length") ?? 0);
      return { head: new Uint8Array(), size, etag: st.headers.get("etag") ?? "" };
    }
    const total = res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1];
    const parts: Uint8Array[] = [];
    let got = 0;
    // A server that ignores Range sends it all: only what was asked for is read.
    for await (const c of res.body ?? []) {
      parts.push(c);
      if ((got += c.byteLength) >= n) break;
    }
    return {
      head: concat(parts).subarray(0, n),
      size: Number(total ?? res.headers.get("content-length") ?? 0),
      etag: res.headers.get("etag") ?? "",
    };
  }

  /** Copies an object inside the bucket under a new type; fails when from is no longer the version etag names. */
  async copy(from: string, to: string, meta: BlobMeta & { etag?: string }): Promise<void> {
    const res = await this.client.send({
      method: "PUT",
      key: to,
      headers: {
        "x-amz-copy-source": `/${uriEncode(this.cfg.bucket)}/${uriEncode(from, true)}`,
        // Without REPLACE the copy keeps the source's type, which is the one the client claimed.
        "x-amz-metadata-directive": "REPLACE",
        ...(meta.etag ? { "x-amz-copy-source-if-match": meta.etag } : {}),
        ...(meta.type ? { "content-type": meta.type } : {}),
      },
    });
    throwLateError(await res.text());
  }

  async stat(key: string): Promise<BlobInfo | null> {
    const res = await this.client.send({ method: "HEAD", key }, [404]);
    await res.body?.cancel();
    if (res.status === 404) return null;
    const size = declaredSize(res);
    if (size !== null) return info(key, res, Number(size));
    const read = await this.get(key);
    if (!read) return null;
    const { body, ...found } = read;
    await body.cancel();
    return found;
  }

  async delete(key: string): Promise<void> {
    // S3 answers 204 for a missing key too; 404 only comes from odd gateways, and absence is the goal anyway.
    (await this.client.send({ method: "DELETE", key }, [404])).body?.cancel();
  }

  async deletePrefix(prefix: string): Promise<void> {
    // Listed fully first: deleting while paginating would shift the continuation under S3's feet on some servers.
    await this.deleteKeys(await Array.fromAsync(this.list(prefix), (o) => o.key));
  }

  async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const xml = `<Delete><Quiet>true</Quiet>${
        keys.slice(i, i + DELETE_BATCH).map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`).join("")
      }</Delete>`;
      const body = new TextEncoder().encode(xml);
      const res = await this.client.send({
        method: "POST",
        query: [["delete", ""]],
        headers: { "content-type": "application/xml", "content-md5": md5Base64(body) },
        body,
        signBody: true,
      });
      const errs = xmlAll(await res.text(), "Error");
      if (errs.length) {
        throw new S3Error(500, xmlOne(errs[0], "Code") ?? "DeleteFailed", `${errs.length} key(s) not deleted`);
      }
    }
  }

  async *list(prefix: string): AsyncIterable<BlobInfo> {
    let token: string | undefined;
    do {
      const query: [string, string][] = [["list-type", "2"], ["prefix", prefix]];
      if (token) query.push(["continuation-token", token]);
      const xml = await (await this.client.send({ method: "GET", query })).text();
      for (const c of xmlAll(xml, "Contents")) {
        const key = xmlOne(c, "Key") ?? "";
        // A "directory" placeholder some consoles create is not a blob.
        if (!key || key.endsWith("/")) continue;
        const lm = xmlOne(c, "LastModified");
        // ListObjectsV2 carries no Content-Type; HEAD each would cost a call per blob, so it stays unknown here.
        yield { key, size: Number(xmlOne(c, "Size") ?? 0), type: "", modified: lm ? new Date(lm) : new Date(0) };
      }
      token = xmlOne(xml, "IsTruncated") === "true" ? xmlOne(xml, "NextContinuationToken") : undefined;
    } while (token);
  }
}
