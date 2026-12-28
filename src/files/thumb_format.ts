/** The formats a file field may opt into for its thumbs (`thumbFormats`), and which one a request's Accept gets. */

export type ThumbFormat = "webp" | "avif";
export const THUMB_FORMATS: readonly ThumbFormat[] = ["webp", "avif"];

/** The type PB's CreateThumb encodes a thumb in, by its original's stored type. */
export function defaultThumbType(originalType: string): "image/jpeg" | "image/gif" | "image/png" {
  return originalType === "image/jpeg" || originalType === "image/gif" ? originalType : "image/png";
}

function parseAccept(accept: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of accept.split(",")) {
    const [type, ...params] = item.split(";").map((s) => s.trim().toLowerCase());
    if (!type) continue;
    const q = Number(params.find((p) => p.startsWith("q="))?.slice(2) ?? 1);
    out.set(type, Number.isNaN(q) ? 1 : q);
  }
  return out;
}

/**
 * The format to serve instead of `today`'s type, or undefined to keep it. A format counts only when Accept names it:
 * browsers without WebP or AVIF also send wildcards. The highest q wins, a tie going to the field's order and to the new
 * format over today's.
 */
export function pickThumbFormat(
  accept: string | undefined,
  today: string,
  formats: readonly ThumbFormat[],
): ThumbFormat | undefined {
  if (!accept || !formats.length) return undefined;
  const q = parseAccept(accept);
  let best: ThumbFormat | undefined;
  let bestQ = q.get(today) ?? q.get("image/*") ?? q.get("*/*") ?? 0;
  for (const f of formats) {
    const mine = q.get(`image/${f}`) ?? 0;
    if (mine > 0 && (best ? mine > bestQ : mine >= bestQ)) [best, bestQ] = [f, mine];
  }
  return best;
}
