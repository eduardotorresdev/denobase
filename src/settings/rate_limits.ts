import { BlockList, isIP } from "node:net";
import type { RateLimitRule, Settings } from "./model.ts";

/** PB core/settings_model.go, RateLimitsConfig: which rule a request falls under, and what makes the rules valid. */

const LABEL = /^(\w+ \/[\w/-]*|\/[\w/-]*|\w+:\w+|\*:\w+|\w+)$/;
const AUDIENCES = ["", "@guest", "@auth"];

/**
 * PB FindRateLimitRule: labels are tried in order, each first against a rule with that very label, then as a path
 * under the rules that end with "/". Only rules of one of the audiences count.
 */
export function findRateLimitRule(
  rules: readonly RateLimitRule[],
  labels: readonly string[],
  audiences: readonly string[],
): RateLimitRule | undefined {
  // Settings saved before they were validated may hold anything: a rule that cannot limit is no rule.
  const mine = list(rules).filter((r) =>
    typeof r?.label === "string" && r.maxRequests >= 1 && r.duration >= 1 && audiences.includes(r.audience ?? "")
  );
  const prefixes = mine.filter((r) => r.label.endsWith("/"));
  for (const label of labels) {
    const rule = mine.find((r) => r.label === label) ?? prefixes.find((r) => `${label}/`.startsWith(r.label));
    if (rule) return rule;
  }
  return undefined;
}

const list = <T>(v: readonly T[]): readonly T[] => (Array.isArray(v) ? v : []);

/** Adds an IP or a CIDR subnet to block; false when it is neither. */
function addIp(block: BlockList, item: unknown): boolean {
  if (typeof item !== "string") return false;
  const [address, bits, ...rest] = item.split("/");
  const version = isIP(address);
  if (!version || rest.length) return false;
  const family = version === 6 ? "ipv6" : "ipv4";
  if (bits === undefined) block.addAddress(address, family);
  else if (/^\d{1,3}$/.test(bits) && Number(bits) <= (version === 6 ? 128 : 32)) {
    block.addSubnet(address, Number(bits), family);
  } else return false;
  return true;
}

/** PB isIPInList over a list read once: single IPs and subnets, what is neither ignored. */
export function ipMatcher(items: readonly string[]): (ip: string) => boolean {
  const block = new BlockList();
  for (const item of list(items)) addIp(block, item);
  return (ip) => {
    const version = isIP(ip);
    return version !== 0 && block.check(ip, version === 6 ? "ipv6" : "ipv4");
  };
}

type Report = (path: string, ok: boolean, code: string, message: string) => void;

/** PB RateLimitsConfig.Validate, through validateSettings' own `rule`; a field reports the first rule it breaks. */
export function checkRateLimits(cfg: Settings["rateLimits"], report: Report): void {
  const fail = (path: string, code: string, message: string) => report(`rateLimits.${path}`, false, code, message);
  const rules = list(cfg.rules);
  for (const k of ["rules", "excludedIPs"] as const) {
    if (cfg[k] && !Array.isArray(cfg[k])) return fail(k, "invalid_value", "Must be a list.");
  }
  if (cfg.enabled && !rules.length) fail("rules", "required", "Cannot be blank.");
  const seen: string[] = [];
  const conflict = rules.findIndex((r) => {
    const key = `${r?.label}@@${r?.audience ?? ""}`;
    if (seen.some((k) => k.startsWith(key) || key.startsWith(k))) return true;
    seen.push(key);
    return false;
  });
  if (conflict >= 0) {
    fail(
      `rules.${conflict}.label`,
      "conflicting_rate_limit_rule",
      `Rate limit rule configuration with label ${
        rules[conflict]?.label
      } already exists or conflicts with another rule.`,
    );
  } else {
    rules.forEach((r, i) => {
      if (!r?.label) fail(`rules.${i}.label`, "required", "Cannot be blank.");
      else if (typeof r.label !== "string" || !LABEL.test(r.label)) {
        fail(`rules.${i}.label`, "match_invalid", "Must be in a valid format.");
      }
      for (const k of ["maxRequests", "duration"] as const) {
        if (!r?.[k]) fail(`rules.${i}.${k}`, "required", "Cannot be blank.");
        else if (!Number.isInteger(r[k]) || r[k] < 1) {
          fail(`rules.${i}.${k}`, "min_greater_equal_than_required", "Must be no less than 1.");
        }
      }
      if (!AUDIENCES.includes(r?.audience ?? "")) fail(`rules.${i}.audience`, "in_invalid", "Must be a valid value.");
    });
  }
  list(cfg.excludedIPs).forEach((ip, i) => {
    if (!ip) fail(`excludedIPs.${i}`, "required", "Cannot be blank.");
    // PB's own spelling of the code.
    else if (!addIp(new BlockList(), ip)) {
      fail(`excludedIPs.${i}`, "invlaid_ip_or_subnet", "Invalid IP or CIDR subnet.");
    }
  });
}
