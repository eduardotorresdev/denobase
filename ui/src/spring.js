/**
 * Tiny spring modeled on Svelte's `spring` (svelte/motion). Numbers only. Honors prefers-reduced-motion by jumping to
 * the target.
 */

const reduced = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const PRECISION = 0.01;

/** Calls `onchange` with `initial` now and with every step toward the target; returns the function that sets it. */
export function spring(initial, { stiffness, damping }, onchange) {
  let value = initial, last = initial, target = initial;
  let frame = 0, lastTime = 0;
  onchange(value);

  function tick(now) {
    const dt = ((now - lastTime) * 60) / 1000; // 1 = one frame at 60fps
    lastTime = now;
    const delta = target - value;
    const velocity = (value - last) / (dt || 1 / 60);
    const d = (velocity + stiffness * delta - damping * velocity) * dt;
    last = value;
    if (Math.abs(d) < PRECISION && Math.abs(delta) < PRECISION) {
      value = last = target;
      frame = 0;
    } else {
      value += d;
      frame = requestAnimationFrame(tick);
    }
    onchange(value);
  }

  return (next) => {
    target = next;
    if (reduced()) {
      cancelAnimationFrame(frame);
      frame = 0;
      value = last = target;
      onchange(value);
    } else if (!frame) {
      lastTime = performance.now();
      frame = requestAnimationFrame(tick);
    }
  };
}
