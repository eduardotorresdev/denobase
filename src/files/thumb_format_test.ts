import { assertEquals } from "@std/assert";
import { GifWriter } from "omggif";
import { photo, pngOf, twoTone } from "./testkit.ts";
import { decodeImage, encodeImage, isAnimatedGif, sniffFormat } from "./image.ts";
import { renderThumb } from "./thumbs.ts";
import { pickThumbFormat } from "./thumb_format.ts";

Deno.test("pickThumbFormat follows Accept's q-values, and needs the format named", () => {
  const png = "image/png", both = ["avif", "webp"] as const;
  const chrome = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
  assertEquals(pickThumbFormat(chrome, png, both), "avif");
  assertEquals(pickThumbFormat(chrome, png, ["webp", "avif"]), "webp");
  assertEquals(pickThumbFormat(chrome, png, ["webp"]), "webp");
  assertEquals(pickThumbFormat(chrome, png, []), undefined);
  assertEquals(pickThumbFormat("image/avif;q=0.5, image/webp;q=0.9, */*;q=0.1", png, both), "webp");
  // Wildcards alone come from clients that may not decode either.
  for (const accept of [undefined, "", "*/*", "image/*", "image/png,image/*;q=0.8,*/*;q=0.5"]) {
    assertEquals(pickThumbFormat(accept, png, both), undefined, accept);
  }
  // Refused, or less wanted than what is served today.
  assertEquals(pickThumbFormat("image/webp;q=0, */*", png, ["webp"]), undefined);
  assertEquals(pickThumbFormat("image/png, image/webp;q=0.5", png, ["webp"]), undefined);
  assertEquals(pickThumbFormat("image/png;q=0.4, IMAGE/WEBP; Q=0.5", png, ["webp"]), "webp");
});

Deno.test("renderThumb encodes WebP and AVIF at the same pixels, smaller than PB's format", async () => {
  const src = pngOf(photo(200, 100));
  const today = await renderThumb(src, "image/png", "50x50");
  for (const f of ["webp", "avif"] as const) {
    const t = await renderThumb(src, "image/png", "50x50", f);
    assertEquals(t.type, `image/${f}`);
    assertEquals(t.bytes.length < today.bytes.length, true);
  }
  const webp = await renderThumb(src, "image/png", "50x50", "webp");
  assertEquals(sniffFormat(webp.bytes), "webp");
  const img = await decodeImage(webp.bytes);
  assertEquals([img.width, img.height], [50, 50]);
});

Deno.test("renderThumb keeps PB's thumb when the format is not smaller", async () => {
  const src = pngOf(twoTone(200, 100, "lr"));
  const today = await renderThumb(src, "image/png", "10x10");
  assertEquals(await renderThumb(src, "image/png", "10x10", "avif"), today);
});

Deno.test("an animated GIF keeps PB's GIF thumb; a still one may change format", async () => {
  const w = 60, h = 60;
  const buf = new Uint8Array(w * h * 4);
  const gif = new GifWriter(buf, w, h, { palette: [0xff0000, 0x0000ff], loop: 0 });
  for (let frame = 0; frame < 2; frame++) {
    gif.addFrame(0, 0, w, h, Array.from({ length: w * h }, (_, i) => (i + frame) & 1), { delay: 10 });
  }
  const animated = buf.slice(0, gif.end());
  assertEquals(isAnimatedGif(animated), true);
  assertEquals((await renderThumb(animated, "image/gif", "50x50", "webp")).type, "image/gif");

  const still = encodeImage(photo(200, 100), "gif");
  assertEquals(isAnimatedGif(still), false);
  assertEquals((await renderThumb(still, "image/gif", "100x100", "webp")).type, "image/webp");
});
