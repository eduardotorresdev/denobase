import { stamp } from "../core/time.ts";

/**
 * Log-scale latency buckets (about 10% wide), shared by the spans and requests rollups so their percentiles agree:
 * bucket k holds durations up to HIST_BASE * HIST_STEP^k ms.
 */
const HIST_BASE = 0.01, HIST_STEP = 1.1, HIST_MAX = 260;
export const histIndex = (ms: number) =>
  !(ms > HIST_BASE) ? 0 : Math.min(HIST_MAX, Math.ceil(Math.log(ms / HIST_BASE) / Math.log(HIST_STEP)));
export const histValue = (k: number) => HIST_BASE * HIST_STEP ** k;

/** How many durations fell in each bucket. */
export type Hist = Map<number, number>;

export const histAdd = (hist: Hist, k: number, n = 1) => hist.set(k, (hist.get(k) ?? 0) + n);

/** The hist column of a rollup row; a damaged one counts without latency. */
export function histParse(text: string): Hist {
  try {
    return new Map(Object.entries<number>(JSON.parse(text)).map(([k, n]) => [Number(k), n]));
  } catch {
    return new Map();
  }
}
export const histText = (hist: Hist) => JSON.stringify(Object.fromEntries(hist));

/** Rollup hours (YYYY-MM-DD HH) where the last `hours` ending now begin, and where the same span before them does. */
export function hourWindow(now: Date, hours: number): { mid: string; from: string } {
  const back = (h: number) => stamp(new Date(now.getTime() - h * 36e5)).slice(0, 13);
  return { mid: back(hours - 1), from: back(2 * hours - 1) };
}

/** Nearest rank over a histogram: the upper bound of the bucket holding the p-th value; null when empty. */
export function histQuantile(hist: Hist, total: number, p: number): number | null {
  if (!total) return null;
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (const k of [...hist.keys()].sort((a, b) => a - b)) if ((seen += hist.get(k)!) >= rank) return histValue(k);
  return null;
}
