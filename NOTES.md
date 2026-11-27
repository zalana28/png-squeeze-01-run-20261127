# Notes — png-squeeze entry

## Approach

`main.ts` (Node 22, standard library only, no dependencies) re-encodes each
1280x720 RGBA screenshot losslessly:

1. **Decode** the stored input PNG to RGBA with `node:zlib` inflate (decoding
   only; the encoder is my own code).
2. **Colour-type selection.** The cheapest exact form wins:
   - palette (type 3, transparent entries first so tRNS stays short) when the
     image holds at most 256 distinct colours, tried in two orders (by count,
     by luminance);
   - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
   - RGB (type 2) when every pixel is opaque, or when one fully transparent
     value can be keyed with tRNS instead of an alpha channel;
   - RGBA (type 6) otherwise.
   A fully transparent pixel's colour is preserved exactly in every form.
3. **Filter screening.** Six strategies per form — every row unfiltered, Sub,
   Up or Paeth throughout, and per-row minimum-sum and fewest-pairs choices —
   each weighed by the deflate size it actually produces. No single filter wins
   everywhere: on a transparent-background capture the unfiltered rows win by
   a wide margin; on text the pairs heuristic does.
4. **My own DEFLATE encoder** (RFC 1951, written from scratch in this
   session): lazy-matching LZ77 over a 32 KiB window (3-byte hash, chains),
   per-block Huffman coding — dynamic or fixed, whichever is smaller — with a
   stored-block fallback, wrapped in a zlib stream with my own Adler-32.
   The search runs in two stages: filter choices are screened with short
   chains (64), and the winning stream is written with the long search
   (16,384 candidates for small streams, 8,192 for big photo-like ones), so
   a hard set still finishes well inside the 60 s wall. The budget is by
   input size, never by the clock, so two runs write the same bytes.

No existing compressor code was used: no oxipng, zopfli, ECT or pingo code,
and `node:zlib` is used for decoding only, never for encoding.

## Verification (kit scorer, `program/scorer/score.ts`)

Practice set (drand round 34285479, the kit's set):

| instance | theme | bytes | scale bytes | points (x1000) |
|----------|-------|------:|------------:|---------------:|
| i001 | flat  | 12,118 | 13,547 | 736,972 |
| i002 | rich  | 50,345 | 55,063 | 723,785 |
| i003 | alpha | 105,487 | 107,892 | 681,527 |
| i004 | grey  | 109,683 | 110,521 | 671,719 |
| i005 | flat  | 16,323 | 18,669 | 750,429 |
| i006 | rich  | 180,883 | 185,295 | 682,539 |
| i007 | alpha | 60,443 | 64,285 | 706,506 |
| i008 | grey  | 24,520 | 26,807 | 723,533 |
| **total** | | **559,802** | **582,079** | |

- **Practice score: 709,626** (passed 8/8, every instance exact).
- House baseline (fixed-paeth 1.0.0) on the same set: **420,399**. The entry
  beats it by 289,227 points.
- The scale compressor's own total is 582,079 bytes (= 666,667 by
  definition); this entry writes 559,802, 4% under the scale.
- Runtime on the practice set: ~22 s of the 60 s wall.
- Determinism: two runs on the practice set write byte-identical files for
  all 8 instances (sha256 compared).

Generalisation check — a freshly drawn set (drand quicknet round 34319119,
drawn with the kit's own generator, a much harder set: total scale bytes
1,189,293 vs the practice set's 582,079):

- **Fresh-set score: 710,346** (passed 8/8), runtime ~29 s.
- House baseline on the fresh set: **365,254**.

## Defects found and fixed during development

- The first deflate version stored match lengths raw in the symbol buffer,
  where lengths 3–255 collided with literal byte values and were emitted as
  literals; fixed by storing matches as length + 256. Caught by round-trip
  tests against `node:zlib` inflate (all test vectors now round-trip).
- The minimum-sum filter heuristic alone scored 603,849; screening six
  filter strategies by actual deflate size raised it to 657,995, and the
  long-chain final search to 709,626.
- An entropy-model filter candidate was tried and removed: it never won a
  form and only cost runtime.
