// png-squeeze: my own lossless PNG re-encoder, written from scratch in this session.
//
// What it does, per screenshot (1280x720 RGBA, stored PNG in):
//   1. Decode the input PNG to RGBA with node:zlib's inflate (decoding only;
//      the *encoder* below is my own code).
//   2. Pick the cheapest exact form of the image:
//        - palette (colour type 3) when it holds at most 256 distinct colours,
//          transparent entries first so tRNS stays short, tried in two orders
//          (by count, by luminance);
//        - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) when every pixel is opaque, or when one fully
//          transparent value can be keyed with tRNS instead of an alpha channel;
//        - RGBA (type 6) otherwise.
//      A fully transparent pixel's colour is preserved exactly in every form:
//      the palette keeps its RGBA entry, grey/RGB forms only use a tRNS key
//      when no opaque pixel shares the key value.
//   3. Filter each row. No single filter wins everywhere, so six strategies
//      are screened -- every row unfiltered, Sub, Up or Paeth throughout,
//      and per-row minimum-sum and fewest-pairs choices -- and each is
//      weighed by the deflate size it actually produces; the smallest wins.
//      (On a transparent-background capture the unfiltered rows win by a
//      wide margin; on text the pairs heuristic does.)
//   4. Compress the filtered bytes with my own DEFLATE encoder: lazy-matching
//      LZ77 over a 32 KiB window (3-byte hash, chains), then per-block
//      Huffman coding, dynamic or fixed, whichever is smaller, with a stored
//      fallback; wrapped in a zlib stream with my own Adler-32. The search
//      runs in two stages: filter choices are screened with short chains
//      (the ranking between filters is wide, so a weak search orders them
//      right), and the winning stream is written with the long search --
//      16,384 candidates for small streams, 8,192 for big photo-like ones,
//      so a hard set still finishes well inside the wall.
//   5. Write the smallest form as a PNG (IHDR, PLTE, tRNS, IDAT, IEND only).
//
// Determinism: no clock, no randomness, no environment input; every choice is
// a pure function of the input bytes, ties broken by a fixed order. The whole
// set is processed in one run, well inside the 60 s wall budget (work-bounded,
// never clock-bounded).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG, ISO 3309) and Adler-32 (zlib), both from their definitions.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunk writing.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, non-interlaced; colour types 0/2/3/4/6).
// The input screenshots are colour type 6 stored PNGs; the general path is
// here so any valid input the contest could hand us still decodes.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0), height: dv.getUint32(4),
        depth: data[8], colourType: data[9], interlace: data[12],
      };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error(`row ${y} has filter type ${ft}`);
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, the distinct colours (up to 256), and
// the one fully-transparent value a tRNS key could name, if there is one.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  // The one fully transparent value (grey sample or RGB triple): every
  // non-opaque pixel is exactly that value at alpha 0, and no opaque pixel
  // shares the value. Null when there is none.
  let key = -1;
  let hasKey = true;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) { hasKey = false; break; }
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) { hasKey = false; break; }
  }
  if (hasKey && key !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) { hasKey = false; break; }
    }
  }
  return { opaque, grey, colours, key: hasKey && key !== -1 ? key : null };
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha, so tRNS is short),
// then by count (most used first) or by luminance (neighbours in the index
// stream then hold similar brightness, which filters compress better).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// PNG row filtering: per row, try all five filters, keep the smallest
// signed-absolute sum (the PNG spec's minimum-sum heuristic).
// ---------------------------------------------------------------------------

function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// How many distinct pairs of neighbouring bytes a filtered row holds: a
// row whose bytes repeat in few pairs compresses well under LZ77, so the
// fewest-pairs filter is a good choice even when its signed sum is not.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filterPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      const s = pairsOf(trial[t], seen, ++stamp);
      if (s < best) {
        best = s;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// The filtered data of an image under one filter choice: a fixed filter
// (0, 1, 2 or 4) for every row, or 'minsum' / 'pairs' per row.
function filterImage(samples, width, height, bpp, choice) {
  if (choice === 'minsum') return filterMinsum(samples, width, height, bpp);
  if (choice === 'pairs') return filterPairs(samples, width, height, bpp);
  return filterFixed(samples, width, height, bpp, choice);
}

// The filter choices screened for every form: the fixed filters, the
// minimum-sum heuristic and the fewest-pairs heuristic. No single one wins
// everywhere -- on a transparent-background capture the unfiltered rows win
// by a wide margin, on text the pairs heuristic does -- so each is weighed
// by the deflate size it actually produces.
const FILTER_CHOICES = [0, 1, 2, 4, 'minsum', 'pairs'];

// ---------------------------------------------------------------------------
// DEFLATE (RFC 1951), written from scratch: lazy-matching LZ77 plus
// per-block Huffman coding (dynamic or fixed, whichever is smaller), with a
// stored-block fallback. No use of zlib's deflate anywhere here.
// ---------------------------------------------------------------------------

// Length codes 257..285: base length and extra bits (RFC 1951 section 3.2.5).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Fixed Huffman literal lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
// Order the code-length code's lengths are sent in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lengthCode(len) {
  // The length code for a match length 3..258, and its extra bits value.
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return [257 + lo, len - LEN_BASE[lo], LEN_EXTRA[lo]];
}

function distanceCode(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return [lo, dist - DIST_BASE[lo], DIST_EXTRA[lo]];
}

// Optimal (shortest total) code lengths for `freqs`, capped at `maxBits`.
// Built by the textbook heap Huffman construction; if any length would pass
// the cap, fall back to a fixed valid assignment (most frequent symbols get
// the short lengths 1..6, the rest the cap) -- always a legal prefix code,
// and the cap is only ever reached on extremely skewed distributions.
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Binary heap of tree nodes, smallest frequency first; ties broken by a
  // running sequence number so the result is fully deterministic.
  const heap = [];
  let seq = 0;
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f < heap[i].f || (heap[p].f === heap[i].f && heap[p].s <= heap[i].s)) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l].f < heap[m].f || (heap[l].f === heap[m].f && heap[l].s < heap[m].s))) m = l;
        if (r < heap.length && (heap[r].f < heap[m].f || (heap[r].f === heap[m].f && heap[r].s < heap[m].s))) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push({ f: freqs[s], s: seq++, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ f: a.f + b.f, s: seq++, sym: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  let maxLen = 0;
  for (const s of syms) if (lengths[s] > maxLen) maxLen = lengths[s];
  if (maxLen <= maxBits) return lengths;
  // Too deep: rebuild the lengths as a complete prefix code (Kraft sum
  // exactly 1, so it stays legal even for the code-length code, which the
  // decoder requires complete). Most frequent symbols first: start with
  // two codes of length 1, then for each further symbol split the longest
  // code under the cap into two codes one longer. The cap is never hit
  // before every symbol has a code (at most 2^maxBits symbols fit).
  syms.sort((a, b) => freqs[b] - freqs[a] || a - b);
  lengths.fill(0);
  lengths[syms[0]] = 1;
  lengths[syms[1]] = 1;
  for (let i = 2; i < syms.length; i++) {
    // The longest code under the cap (one always exists while fewer than
    // 2^maxBits symbols are placed, since the code is complete).
    let j = -1;
    for (let k = 0; k < i; k++) {
      if (lengths[syms[k]] < maxBits && (j === -1 || lengths[syms[k]] > lengths[syms[j]])) j = k;
    }
    lengths[syms[j]]++;
    lengths[syms[i]] = lengths[syms[j]];
  }
  return lengths;
}

// Canonical Huffman codes from code lengths: codes assigned in increasing
// (length, symbol) order. Returns Uint32Array of codes, or null if the
// lengths do not form a legal prefix code.
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const codes = new Uint32Array(lengths.length);
  let code = 0;
  const next = new Uint32Array(maxLen + 1);
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return codes;
}

// Reverse the low `len` bits of `code` (DEFLATE writes Huffman codes
// most-significant-bit first, packed least-significant-bit first).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n > this.out.length) {
      const bigger = new Uint8Array(Math.max(this.out.length * 2, this.pos + n));
      bigger.set(this.out.subarray(0, this.pos));
      this.out = bigger;
    }
  }
  bits(value, len) {
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Write a Huffman code (stored most-significant-bit first).
  code(value, len) {
    this.bits(reverseBits(value, len), len);
  }
  align() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(data) {
    this.ensure(data.length);
    this.out.set(data, this.pos);
    this.pos += data.length;
  }
  result() {
    this.align();
    return this.out.subarray(0, this.pos);
  }
}

// Run-length encode the code lengths (litlen lengths then distance lengths)
// into the code-length alphabet (0..18), as RFC 1951 section 3.2.7.
function rleLengths(lengths) {
  const seq = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        seq.push([18, take - 11, 7]);
        left -= take;
      }
      if (left >= 3) {
        seq.push([17, left - 3, 3]);
        left = 0;
      }
      while (left-- > 0) seq.push([0, 0, 0]);
    } else {
      seq.push([v, 0, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        seq.push([16, take - 3, 2]);
        left -= take;
      }
      while (left-- > 0) seq.push([v, 0, 0]);
    }
    i += run;
  }
  return seq;
}

// The zlib stream of `data`: my DEFLATE, or stored blocks when that would
// be larger. `data` is the filtered PNG bytes of one image. `maxChain` caps
// the match search: a small cap screens filter choices cheaply, a large cap
// squeezes the final stream.
function deflateZlib(data, maxChain) {
  const n = data.length;
  const writer = new BitWriter(n + 1024);
  const MAX_CHAIN = maxChain;
  const GOOD_LEN = 258;
  const WINDOW = 32768;
  const BLOCK_SYMS = 65536;
  const BLOCK_BYTES = 131072;

  // Hash chains over the input: head[hash] is the latest position with that
  // 3-byte hash, prev[pos] the one before it.
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) * 2654435761) >>> (32 - HASH_BITS) & (HASH_SIZE - 1);

  // The current block's symbols: literals are their byte value (0..255),
  // matches are their length + 256 (259..514); dist holds the match distance
  // (0 for literals). The +256 keeps matches distinct from literal bytes.
  const symLit = new Uint16Array(BLOCK_SYMS);
  const symDist = new Uint16Array(BLOCK_SYMS);
  let symCount = 0;
  let blockStart = 0;

  const insert = (p) => {
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };

  const findMatch = (pos) => {
    if (pos + 3 > n) return [0, 0];
    const maxLen = Math.min(258, n - pos);
    const limit = pos > WINDOW ? pos - WINDOW : 0;
    let cand = head[hashAt(pos)];
    let bestLen = 0;
    let bestDist = 0;
    let chain = MAX_CHAIN;
    let steps = 0;
    while (cand >= limit && cand >= 0 && steps++ < chain) {
      // Quick reject on the first byte and the byte just past the current
      // best length; then compare in full.
      if (data[cand] === data[pos] && data[cand + bestLen] === data[pos + bestLen]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[pos + l]) l++;
        if (l > bestLen) {
          bestLen = l;
          bestDist = pos - cand;
          if (l >= maxLen) break;
          if (l >= GOOD_LEN) chain = 32;
        }
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };

  const emitLiteral = (v) => {
    symLit[symCount] = v;
    symDist[symCount] = 0;
    symCount++;
  };
  const emitMatch = (len, dist) => {
    symLit[symCount] = len + 256;
    symDist[symCount] = dist;
    symCount++;
  };

  // Flush the current block as one DEFLATE block (dynamic or fixed Huffman,
  // whichever is smaller; stored when even that is larger than raw).
  const flushBlock = (isFinal) => {
    if (symCount === 0 && !isFinal) return;
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let i = 0; i < symCount; i++) {
      const s = symLit[i];
      if (s < 256) litFreq[s]++;
      else {
        const [lc] = lengthCode(s - 256);
        litFreq[lc]++;
        const [dc] = distanceCode(symDist[i]);
        distFreq[dc]++;
      }
    }
    litFreq[256] = 1;
    const litLen = huffmanLengths(litFreq, 15);
    let distLen = huffmanLengths(distFreq, 15);
    // A block with no matches still needs one distance code: a single code
    // of length 1 (the "one distance code" case of the spec).
    let hasDist = false;
    for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { hasDist = true; break; }
    if (!hasDist) {
      distLen = new Uint8Array(30);
      distLen[0] = 1;
    }
    // Trim trailing zero lengths (at least 257 litlen, at least 1 distance).
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const allLens = new Uint8Array(hlit + hdist);
    allLens.set(litLen.subarray(0, hlit));
    allLens.set(distLen.subarray(0, hdist), hlit);
    const rle = rleLengths(allLens);
    const clFreq = new Uint32Array(19);
    for (const [sym] of rle) clFreq[sym]++;
    // The code-length code needs at least two symbols to be a complete
    // code; if the RLE stream used only one, add a dummy of length 1.
    let clDistinct = 0;
    for (let i = 0; i < 19; i++) if (clFreq[i] > 0) clDistinct++;
    if (clDistinct === 1) {
      for (let i = 0; i < 19; i++) {
        if (clFreq[i] === 0) { clFreq[i] = 1; break; }
      }
    }
    const clLen = huffmanLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;

    // Bit cost of the dynamic header.
    let dynCost = 3 + 5 + 5 + 4 + 3 * hclen;
    for (const [sym] of rle) dynCost += clLen[sym];
    for (let s = 0; s < 286; s++) dynCost += litFreq[s] * litLen[s];
    for (let s = 0; s < 30; s++) dynCost += distFreq[s] * distLen[s];
    // Bit cost of a fixed-Huffman block.
    let fixedCost = 3;
    for (let s = 0; s < 286; s++) fixedCost += litFreq[s] * FIXED_LIT_LEN[s];
    for (let s = 0; s < 30; s++) fixedCost += distFreq[s] * 5;
    // Raw size of the block's input, for the stored fallback.
    const rawBytes = (flushBlock.pos ?? 0) - blockStart;
    const rawBits = rawBytes * 8;

    if (Math.min(dynCost, fixedCost) >= rawBits + 40 && rawBytes > 0) {
      // Stored: each chunk is its own DEFLATE block (BFINAL + BTYPE 00,
      // byte-aligned, LEN/NLEN + raw bytes), at most 65535 bytes a chunk.
      let at = blockStart;
      const end = flushBlock.pos ?? 0;
      while (at < end) {
        const take = Math.min(65535, end - at);
        const last = isFinal && at + take >= end ? 1 : 0;
        writer.bits(last, 1);
        writer.bits(0, 2);
        writer.align();
        writer.ensure(5 + take);
        writer.out[writer.pos++] = take & 0xff;
        writer.out[writer.pos++] = take >>> 8;
        writer.out[writer.pos++] = ~take & 0xff;
        writer.out[writer.pos++] = (~take >>> 8) & 0xff;
        writer.out.set(data.subarray(at, at + take), writer.pos);
        writer.pos += take;
        at += take;
      }
    } else if (fixedCost <= dynCost) {
      writer.bits(isFinal ? 1 : 0, 1);
      writer.bits(1, 2);
      const litCodes = canonicalCodes(FIXED_LIT_LEN);
      const distCodes = new Uint32Array(30);
      for (let d = 0; d < 30; d++) distCodes[d] = d;
      for (let i = 0; i < symCount; i++) {
        const s = symLit[i];
        if (s < 256) {
          writer.code(litCodes[s], FIXED_LIT_LEN[s]);
        } else {
          const [lc, le, lb] = lengthCode(s - 256);
          writer.code(litCodes[lc], FIXED_LIT_LEN[lc]);
          if (lb > 0) writer.bits(le, lb);
          const [dc, de, db] = distanceCode(symDist[i]);
          writer.code(distCodes[dc], 5);
          if (db > 0) writer.bits(de, db);
        }
      }
      writer.code(litCodes[256], FIXED_LIT_LEN[256]);
    } else {
      writer.bits(isFinal ? 1 : 0, 1);
      writer.bits(2, 2);
      writer.bits(hlit - 257, 5);
      writer.bits(hdist - 1, 5);
      writer.bits(hclen - 4, 4);
      for (let i = 0; i < hclen; i++) writer.bits(clLen[CL_ORDER[i]], 3);
      const litCodes = canonicalCodes(litLen);
      const distCodes = canonicalCodes(distLen);
      const clCodes = canonicalCodes(clLen);
      for (const [sym, extra, ebits] of rle) {
        writer.code(clCodes[sym], clLen[sym]);
        if (ebits > 0) writer.bits(extra, ebits);
      }
      for (let i = 0; i < symCount; i++) {
        const s = symLit[i];
        if (s < 256) {
          writer.code(litCodes[s], litLen[s]);
        } else {
          const [lc, le, lb] = lengthCode(s - 256);
          writer.code(litCodes[lc], litLen[lc]);
          if (lb > 0) writer.bits(le, lb);
          const [dc, de, db] = distanceCode(symDist[i]);
          writer.code(distCodes[dc], distLen[dc]);
          if (db > 0) writer.bits(de, db);
        }
      }
      writer.code(litCodes[256], litLen[256]);
    }
    symCount = 0;
    blockStart = flushBlock.pos ?? 0;
  };

  // Main LZ77 pass with lazy matching. A match of LAZY_SKIP or longer is
  // taken at once: checking the next position as well would rarely beat it,
  // and the search it saves is the run's main cost.
  const LAZY_SKIP = 32;
  let pos = 0;
  flushBlock.pos = 0;
  while (pos < n) {
    if (pos + 3 <= n) {
      const [len0, dist0] = findMatch(pos);
      let lazy = false;
      if (len0 >= 3 && len0 < LAZY_SKIP) {
        const [len1] = findMatch(pos + 1);
        lazy = len1 > len0;
      }
      if (lazy) {
        emitLiteral(data[pos]);
        insert(pos);
        pos++;
      } else if (len0 >= 3 && !(len0 === 3 && dist0 > 4096)) {
        emitMatch(len0, dist0);
        for (let p = pos; p < pos + len0; p++) insert(p);
        pos += len0;
      } else {
        emitLiteral(data[pos]);
        insert(pos);
        pos++;
      }
    } else {
      emitLiteral(data[pos]);
      insert(pos);
      pos++;
    }
    flushBlock.pos = pos;
    if (symCount >= BLOCK_SYMS || pos - blockStart >= BLOCK_BYTES) {
      flushBlock(false);
    }
  }
  flushBlock(true);

  const deflated = writer.result();
  const adler = adler32(data);
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflated, 2);
  out[out.length - 4] = (adler >>> 24) & 0xff;
  out[out.length - 3] = (adler >>> 16) & 0xff;
  out[out.length - 2] = (adler >>> 8) & 0xff;
  out[out.length - 1] = adler & 0xff;
  return out;
}

// ---------------------------------------------------------------------------
// One image: try every exact form, keep the smallest PNG.
// ---------------------------------------------------------------------------

function encodeImage(rgba, width, height) {
  const { opaque, grey, colours, key } = analyse(rgba);
  let best = null;
  // Screen the filter choices with a cheap deflate (short chains: the
  // ranking between filters is wide, so a weak search still orders them
  // right), then write the winner with the full search. This spends the
  // match budget where it matters -- on the bytes that ship.
  const SCREEN_CHAIN = 64;
  const tryForm = (colourType, samples, bpp, plte, trns) => {
    let bestRaw = null;
    let bestSize = Infinity;
    for (const choice of FILTER_CHOICES) {
      const raw = filterImage(samples, width, height, bpp, choice);
      const size = deflateZlib(raw, SCREEN_CHAIN).length;
      if (size < bestSize) {
        bestSize = size;
        bestRaw = raw;
      }
    }
    // The match budget follows the work: small filtered streams can afford
    // the longest search, big ones (photo-like RGB/RGBA) get a shorter one,
    // so a hard set still finishes well inside the wall. Budgeted by input
    // size, never by the clock, so two runs write the same bytes.
    const chain = bestRaw.length <= 1500000 ? 16384 : 8192;
    const zlib = deflateZlib(bestRaw, chain);
    const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
    if (plte !== null) chunks.push(['PLTE', plte]);
    if (trns !== null) chunks.push(['tRNS', trns]);
    chunks.push(['IDAT', zlib]);
    chunks.push(['IEND', new Uint8Array(0)]);
    const png = pngOf(chunks);
    if (best === null || png.length < best.length) best = png;
  };

  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    tryForm(3, byCount.indices, 1, byCount.plte, byCount.trns);
    const byLum = paletteForm(rgba, colours, 'luminance');
    tryForm(3, byLum.indices, 1, byLum.plte, byLum.trns);
    // A palette image that is not grey is already in its smallest form.
    if (!grey) return best;
  }
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  tryForm(ct, samplesOf(rgba, ct), bpp, null, trns);
  return best;
}

// ---------------------------------------------------------------------------
// Main: /input/<id>/image.png -> /output/<id>/image.png, one run, whole set.
// ---------------------------------------------------------------------------

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}: not ${WIDTH}x${HEIGHT}`);
  const png = encodeImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.error(`${id}: ${png.length} bytes`);
}
