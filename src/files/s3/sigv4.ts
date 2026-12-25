/**
 * AWS Signature Version 4 for S3. Shared by the client (signs) and the fake server (verifies), and
 * pinned to AWS's published example in the tests so the two cannot drift together.
 */

import { createHash, createHmac } from "node:crypto";

export const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

const hmac = (key: Uint8Array | string, data: string) => createHmac("sha256", key).update(data);

/** RFC 3986 unreserved stays, everything else is %XX: what S3 expects (encodeURIComponent leaves !'()* alone). */
export function uriEncode(s: string, keepSlash = false): string {
  const out = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? out.replaceAll("%2F", "/") : out;
}

export const UNSIGNED = "UNSIGNED-PAYLOAD";

export interface SignInput {
  method: string;
  /** Already encoded path, as sent on the wire. */
  path: string;
  /** Decoded query pairs. */
  query: [string, string][];
  /** Lowercase names; host included. Every header here is signed. */
  headers: Record<string, string>;
  payloadHash: string;
  /** yyyymmddThhmmssZ */
  amzDate: string;
  region: string;
  accessKey: string;
  secret: string;
}

export function canonicalQuery(query: [string, string][]): string {
  return query
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

/** The Authorization header value for in. */
export function signature(input: SignInput): { authorization: string; signature: string } {
  const names = Object.keys(input.headers).sort();
  const signed = names.join(";");
  const canonical = [
    input.method,
    input.path || "/",
    canonicalQuery(input.query),
    names.map((n) => `${n}:${input.headers[n].trim().replace(/\s+/g, " ")}\n`).join(""),
    signed,
    input.payloadHash,
  ].join("\n");
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256Hex(canonical)].join("\n");
  let key = hmac(`AWS4${input.secret}`, day).digest();
  for (const part of [input.region, "s3", "aws4_request"]) key = hmac(key, part).digest();
  const sig = hmac(key, toSign).digest("hex");
  return {
    signature: sig,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${sig}`,
  };
}

export function amzDate(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
