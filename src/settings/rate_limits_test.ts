import { assertEquals } from "@std/assert";
import { findRateLimitRule, ipMatcher } from "./rate_limits.ts";
import { resolveSettings, validateSettings } from "./mod.ts";
import type { RateLimitRule } from "./model.ts";

const rule = (label: string, audience = "", maxRequests = 1): RateLimitRule => ({
  label,
  audience,
  duration: 1,
  maxRequests,
});

Deno.test("rate limit rules: labels in order, exact before prefix, the audience filters both", () => {
  const rules = [rule("/"), rule("/api/"), rule("*:create"), rule("posts:create", "@auth"), rule("POST /api/x")];
  const find = (labels: string[], ...audiences: string[]) => findRateLimitRule(rules, labels, audiences)?.label;
  assertEquals(find(["posts:create", "*:create", "/api/y"], "", "@auth"), "posts:create");
  assertEquals(find(["posts:create", "*:create", "/api/y"], "", "@guest"), "*:create");
  assertEquals(find(["POST /api/x", "/api/x"], ""), "POST /api/x");
  // Prefix rules go in the order they were written, as in PB; "/api" itself is under "/api/".
  assertEquals(find(["GET /api/x", "/api/x"], ""), "/");
  assertEquals(findRateLimitRule([rule("/api/")], ["GET /api", "/api"], [""])?.label, "/api/");
  assertEquals(findRateLimitRule([rule("/api/")], ["GET /apix", "/apix"], [""]), undefined);
  // Saved before settings were validated: skipped, never a crash.
  assertEquals(findRateLimitRule([rule("/", "", 0), {} as RateLimitRule], ["/"], [""]), undefined);
  assertEquals(findRateLimitRule(null as unknown as RateLimitRule[], ["/"], [""]), undefined);
});

Deno.test("excluded IPs: single addresses and subnets of both families; anything else is ignored", () => {
  const has = ipMatcher(["10.0.0.1", "10.1.0.0/16", "2001:db8::/32", "nope", "1.2.3.4/99", ""]);
  assertEquals(["10.0.0.1", "10.1.200.3", "2001:db8::5"].map(has), [true, true, true]);
  assertEquals(["10.0.0.2", "10.2.0.1", "2001:db9::5", "1.2.3.4", "", "garbage"].map(has), Array(6).fill(false));
});

Deno.test("rate limit settings: PB's validation, and the defaults pass it", () => {
  const errors = (rateLimits: Record<string, unknown>) =>
    (validateSettings(resolveSettings({ rateLimits: rateLimits as never })) as Record<string, unknown>).rateLimits;
  assertEquals(errors({ enabled: true }), undefined);
  assertEquals(errors({ enabled: false, rules: [] }), undefined);
  assertEquals(errors({ enabled: true, rules: [] }), {
    rules: { code: "validation_required", message: "Cannot be blank." },
  });
  assertEquals(
    errors({
      rules: [{ label: "not valid!", audience: "x", duration: 0, maxRequests: -1 }],
      excludedIPs: ["10.0.0.0/8", "x"],
    }),
    {
      rules: {
        0: {
          label: { code: "validation_match_invalid", message: "Must be in a valid format." },
          maxRequests: { code: "validation_min_greater_equal_than_required", message: "Must be no less than 1." },
          duration: { code: "validation_required", message: "Cannot be blank." },
          audience: { code: "validation_in_invalid", message: "Must be a valid value." },
        },
      },
      excludedIPs: { 1: { code: "validation_invlaid_ip_or_subnet", message: "Invalid IP or CIDR subnet." } },
    },
  );
  const twice = errors({ rules: [rule("/api/"), rule("/api/", "@auth")] }) as {
    rules: Record<string, { label: { code: string } }>;
  };
  assertEquals(twice.rules["1"].label.code, "validation_conflicting_rate_limit_rule");
  assertEquals(errors({ rules: {} }), { rules: { code: "validation_invalid_value", message: "Must be a list." } });
});
