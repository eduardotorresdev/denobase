import type { ApiError } from "../core/errors.ts";
import { EMAIL } from "../core/text.ts";
import { isTimeZone, Schedule } from "../cron/schedule.ts";
import type { Settings } from "./model.ts";
import { checkRateLimits } from "./rate_limits.ts";

type Errs = ApiError["data"];
type Tree = { [key: string]: unknown };

const isNames = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

function cronError(expression: string): string | undefined {
  try {
    new Schedule(expression);
  } catch (e) {
    return (e as Error).message;
  }
}

/** The PB validation rules a client can trip; nested errors keep PB's shape (data.meta.appName.code). */
export function validateSettings(s: Settings): Errs {
  const errs: Tree = {};
  /** The last rule a field breaks is the one it answers with. */
  const rule = (path: string, ok: boolean, code: string, message: string) => {
    if (ok) return;
    const keys = path.split("."), field = keys.pop()!;
    const group = keys.reduce((at, k) => (at[k] ??= {}) as Tree, errs);
    group[field] = { code: `validation_${code}`, message };
  };
  const required = (path: string, v: unknown) => rule(path, !!v, "required", "Cannot be blank.");
  const min = (path: string, ok: boolean, n: number) =>
    rule(path, ok, "min_greater_equal_than_required", `Must be no less than ${n}.`);

  const { meta, smtp, batch, logs, traces, oauth, backups } = s;
  required("meta.appName", meta.appName);
  rule("meta.appName", !(meta.appName?.length > 255), "length_out_of_range", "The length must be between 1 and 255.");
  required("meta.appURL", meta.appURL);
  rule("meta.appURL", !meta.appURL || URL.canParse(meta.appURL), "is_url", "Must be a valid URL.");
  required("meta.timezone", meta.timezone);
  const zone = !meta.timezone || isTimeZone(meta.timezone);
  rule("meta.timezone", zone, "invalid_timezone", "Must be a valid IANA timezone.");
  required("meta.senderName", meta.senderName);
  required("meta.senderAddress", meta.senderAddress);
  const email = !meta.senderAddress || EMAIL.test(meta.senderAddress);
  rule("meta.senderAddress", email, "is_email", "Must be a valid email address.");
  if (smtp.enabled) { for (const k of ["host", "port"] as const) required(`smtp.${k}`, smtp[k]); }
  // PB S3Config.Validate: every connection field is required once enabled, the endpoint a URL.
  for (const [at, c] of [["s3", s.s3], ["backups.s3", backups.s3]] as const) {
    if (!c.enabled) continue;
    for (const k of ["endpoint", "bucket", "region", "accessKey", "secret"] as const) required(`${at}.${k}`, c[k]);
    // Like ozzo is.URL, a bare host ("s3.example.com") is a URL too.
    const url = !c.endpoint || URL.canParse(c.endpoint) || URL.canParse(`https://${c.endpoint}`);
    rule(`${at}.endpoint`, url, "is_url", "Must be a valid URL.");
  }
  for (const k of ["maxRequests", "timeout"] as const) min(`batch.${k}`, !(batch[k] < 0), 0);
  checkRateLimits(s.rateLimits, rule);
  min("logs.maxDays", !(logs.maxDays < 0), 0);
  for (const k of ["maxDays", "minDurationMs", "slowMs", "maxSpansPerTrace"] as const) {
    min(`traces.${k}`, traces[k] >= 0, 0);
  }
  const ratio = traces.sampleRatio >= 0 && traces.sampleRatio <= 1;
  rule("traces.sampleRatio", ratio, "out_of_range", "Must be between 0 and 1.");
  rule("traces.propagateHosts", isNames(traces.propagateHosts), "invalid_value", "Must be a list of host names.");
  for (const k of ["accessTokenTTL", "refreshTokenTTL", "codeTTL", "sessionTTL"] as const) {
    min(`oauth.${k}`, Number.isInteger(oauth[k]) && oauth[k] >= 1, 1);
  }
  rule("oauth.codeTTL", !(oauth.codeTTL > 600), "out_of_range", "Must be at most 600.");
  for (const k of ["cimdAllowDomains", "cimdDenyDomains", "allowedRedirectHosts"] as const) {
    rule(`oauth.${k}`, isNames(oauth[k]), "invalid_value", "Must be a list of names.");
  }
  min("notifications.maxDays", s.notifications.maxDays >= 0, 0);
  const cron = backups.cron ? cronError(backups.cron) : undefined;
  rule("backups.cron", cron === undefined, "invalid_cron", cron!);
  min("backups.cronMaxKeep", !(backups.cronMaxKeep < 0), 0);
  return errs as unknown as Errs;
}
