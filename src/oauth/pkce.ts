import { createHash, randomBytes } from "node:crypto";

/** Secrets of the authorization server: random values, hashes and constant-time comparison. */

const enc = new TextEncoder();

/** 32 random bytes, base64url: codes, refresh tokens, session ids, txn ids, client ids and secrets. */
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

/** SHA-256 hex: what is stored for every bearer secret, so a db leak hands out nothing usable. */
export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Constant time over the longer input, so neither content nor length leaks by timing. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** RFC 7636 §4.1 verifier charset and length. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** RFC 7636 S256: BASE64URL(SHA256(ASCII(code_verifier))) == code_challenge. plain is never accepted. */
export function verifyS256(verifier: string, challenge: string): Promise<boolean> {
  return Promise.resolve(
    VERIFIER.test(verifier) && safeEqual(createHash("sha256").update(verifier).digest("base64url"), challenge),
  );
}
