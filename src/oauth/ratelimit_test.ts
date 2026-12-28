import { assertEquals } from "@std/assert";
import { RateLimiter } from "./ratelimit.ts";

Deno.test("rate limiter: a fixed window per key", () => {
  const l = new RateLimiter();
  assertEquals([l.hit("a", 2, 1000, 0), l.hit("a", 2, 1000, 10), l.hit("a", 2, 1000, 999)], [true, true, false]);
  assertEquals(l.hit("b", 2, 1000, 999), true);
  assertEquals([l.count("a", 999), l.count("a", 1000)], [3, 0]);
  assertEquals(l.hit("a", 2, 1000, 1000), true);
});

Deno.test("rate limiter: never holds more than maxKeys, dropping ended windows first, then the oldest", () => {
  const l = new RateLimiter(3);
  l.hit("long", 1, 60_000, 0);
  l.hit("short", 1, 10, 0);
  l.hit("mid", 1, 60_000, 0);
  l.hit("new", 1, 60_000, 20);
  assertEquals([l.size, l.count("long", 20), l.count("short", 20), l.count("mid", 20)], [3, 1, 0, 1]);
  // Nothing has ended: the window that started first makes room.
  l.hit("newer", 1, 60_000, 30);
  assertEquals([l.size, l.count("long", 30), l.count("mid", 30), l.count("newer", 30)], [3, 0, 1, 1]);
  for (let i = 0; i < 1000; i++) l.hit(`k${i}`, 1, 60_000, 40);
  assertEquals(l.size, 3);
});
