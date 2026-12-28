import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url";

/** Web Push on WebCrypto: message encryption (RFC 8291, aes128gcm of RFC 8188) and VAPID (RFC 8292). */

type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const P256 = { name: "ECDH", namedCurve: "P-256" };
const RECORD_SIZE = 4096;

/** The key pair the server signs with; the browser gets the public one when it subscribes. Both base64url, raw. */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** A P-256 pair: the raw public point (65 bytes) and the private scalar, base64url. */
export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: encodeBase64Url(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: d!,
  };
}

/** The pair as a JWK: WebCrypto takes no raw private key. */
export function toJwk({ publicKey, privateKey }: VapidKeys): JsonWebKey {
  const point = decodeBase64Url(publicKey);
  if (point.length !== 65 || point[0] !== 4) throw new Error("web push: publicKey must be a raw P-256 point");
  return {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64Url(point.slice(1, 33)),
    y: encodeBase64Url(point.slice(33)),
    d: privateKey,
  };
}

async function hkdf(salt: Bytes, secret: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

const concat = (...parts: Bytes[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export interface PushKeys {
  /** The browser's public key (PushSubscription.keys), base64url. */
  p256dh: string;
  auth: string;
}

/** The encrypted body of one push. `fixed` pins the server's one-time key and salt (the RFC's example). */
export async function encryptPush(
  payload: Bytes,
  keys: PushKeys,
  fixed?: { keys: VapidKeys; salt: Bytes },
): Promise<Bytes> {
  const theirs = decodeBase64Url(keys.p256dh);
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const pair = fixed
    ? { privateKey: await crypto.subtle.importKey("jwk", toJwk(fixed.keys), P256, false, ["deriveBits"]) }
    : await crypto.subtle.generateKey(P256, true, ["deriveBits"]);
  const ours = "publicKey" in pair
    ? new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
    : decodeBase64Url(fixed!.keys.publicKey);
  const peer = await crypto.subtle.importKey("raw", theirs, P256, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256));
  const ikm = await hkdf(decodeBase64Url(keys.auth), shared, concat(utf8("WebPush: info\0"), theirs, ours), 32);
  const key = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  // 0x02 ends the last (here the only) record.
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, concat(payload, new Uint8Array([2])));
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = ours.length;
  return concat(header, ours, new Uint8Array(sealed));
}

/** The Authorization header that tells the push service who sends (RFC 8292). */
export async function vapidHeader(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now = Date.now(),
): Promise<string> {
  const part = (v: unknown) => encodeBase64Url(utf8(JSON.stringify(v)));
  // Services refuse more than 24 h ahead.
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const alg = { name: "ECDSA", namedCurve: "P-256" };
  const key = await crypto.subtle.importKey("jwk", toJwk(keys), alg, false, ["sign"]);
  // WebCrypto already answers r || s, the form a JWS takes.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8(unsigned));
  return `vapid t=${unsigned}.${encodeBase64Url(sig)}, k=${keys.publicKey}`;
}
