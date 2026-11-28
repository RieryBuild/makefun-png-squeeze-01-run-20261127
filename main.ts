// png-squeeze-01 v2 — squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Strategy (v2): decode the stored input PNG, screen every lossless form the
// image can take (palette by count / by luminance / by first occurrence, grey,
// grey+alpha, RGB, RGBA, plus a tRNS-keyed form when a single fully-transparent
// value exists), screen every filter choice per form (fixed 0/1/2/3/4, minimum-sum,
// fewest distinct byte pairs, and brute force scored by a small zlib run),
// weigh each candidate with zlib level 6, keep the best three, and write the
// winner with the best of four zlib-9 encodings AND an optimal-parse deflate
// (zopfli-style DP, written fresh here). The optimal deflate is what the
// reference compressor uses; v1's zlib-9-only final left ~65k points on the
// table. Pure Node built-ins, deterministic: fixed work only, no clock, no
// randomness. The wall budget (60 s for the whole set) is met by work, not by
// the clock: the optimal deflate runs on the single best candidate per
// instance, with a block cap and a single re-price pass on large inputs.
//
// Run: node main.ts  (reads $MAKEFUN_INPUT_DIR/<id>/image.png, writes
// $MAKEFUN_OUTPUT_DIR/<id>/image.png; defaults /input and /output).
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TAB = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG (bit depth 8, non-interlaced, colour types 0/2/3/4/6) to RGBA.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = -1;
  let palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const chunkStart = at;
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC mismatch`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(chunkStart + 8);
      height = view.getUint32(chunkStart + 12);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHAN)) throw new Error(`colour type ${colourType}`);
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unsupported chunk ${type}`);
  }
  if (!ended || idat.length === 0) throw new Error('missing IEND/IDAT');
  const bpp = CHAN[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    } else throw new Error(`filter type ${ft} on row ${y}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? trns[1] : -1;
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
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

// ---------------------------------------------------------------- image analysis

// One colour key per pixel: r | g<<8 | b<<16 | a<<24 (built from bytes, so it
// does not depend on platform byte order).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const k = r | (g << 8) | (b << 16) | (a << 24);
      const c = counts.get(k);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(k, 1); firstSeen.set(k, i); }
      } else counts.set(k, c + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({
        r: key & 0xff, g: (key >>> 8) & 0xff, b: (key >>> 16) & 0xff, a: (key >>> 24) & 0xff,
        key, count, first: firstSeen.get(key),
      });
    }
  }
  return { opaque, grey, colours };
}

// The single fully-transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0, and no
// opaque pixel uses the value. -1 when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---------------------------------------------------------------- palettes

const lumOf = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

// Palette entries in the order a trial writes them. Transparent entries
// first (so tRNS stays short), then by `order`: 'count' (most frequent
// first), 'luminance', or 'first' (first occurrence in scan order — the
// index stream then follows the image's own layout, which compresses well
// on flat images with large regions).
function paletteForm(rgba, colours, order) {
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.key - y.key;
    if (order === 'first') return x.first - y.first || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24));
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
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

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter every row of `samples` by `choice`: a fixed type 0..4, or the
// per-row heuristics 'minsum' / 'pairs' / 'brute'. Brute force scores each
// trial row by deflating it (level 4) against the 32 KiB already written.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screen

// Every lossless form the image can take, each with the filter choices it is
// screened with.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
      ['first', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form x filter choice at zlib level 6 and keep the best three
// candidates (smallest total of zlib stream + PLTE/tRNS chunk overhead),
// first on a tie. The winner at level 6 is not always the winner at the
// final encoding, so the final step re-weighs all three.
function screen(rgba, width, height) {
  const top = [];
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      const cand = { form, choice, data, bytes };
      let i = 0;
      while (i < top.length && top[i].bytes <= bytes) i++;
      if (i < 3) {
        top.splice(i, 0, cand);
        if (top.length > 3) spare = top.pop().data;
      } else spare = data;
    }
  }
  return top;
}

// ---------------------------------------------------------------- optimal-parse deflate
// (zopfli-style DP, written fresh for this entry; see NOTES.md for the
// 259-length bug it fixes and the chain-walk behaviour. Pure JS,
// deterministic, no clock, no randomness.)
// Optimal-parse DEFLATE encoder (zopfli-style), written fresh for the
// png-squeeze v2 rebuild. Pure JS, deterministic, no clock, no randomness.
//
// Pipeline per block: (1) DP optimal parse with fixed-Huffman costs,
// (2) build length-limited Huffman tables from the chosen path,
// (3) re-parse with the tuned costs when the block is small enough,
// (4) emit the block as dynamic-Huffman, or as fixed-Huffman if smaller.
// A raw deflate stream is returned (the caller wraps it in zlib + PNG).
//
// Correctness invariants (the prior implementation got one wrong):
// - a match length NEVER exceeds 258 (DEFLATE's maximum). The matcher caps
//   every candidate at 258, and the DP only tries lengths <= 258. A longer
//   "match" would be written as length-code 28 (= 258) and silently drop
//   bytes on decode, so this cap is load-bearing.
// - every symbol the final path uses gets a Huffman code of length >= 1.
// - the bit writer packs Huffman codes MSB-first, as DEFLATE requires.

const WSIZE = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

// DEFLATE length / distance code tables (fixed by the format).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---- length-limited Huffman code lengths from symbol frequencies ----
// Build plain Huffman depths with a small sorted-list priority queue, clamp
// any depth over maxBits, repair the Kraft sum to exactly 2^maxBits by
// moving codes between depths, then hand the shortest lengths to the most
// frequent symbols. The result is a valid complete prefix code.
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) { lengths[0] = 1; return lengths; }
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const depth = new Array(n).fill(0);
  // Tiny priority queue as a sorted array of {f, members}; n is small (<=286).
  const less = (a, b) => a.f - b.f || (a.members[0] ?? 1e9) - (b.members[0] ?? 1e9);
  const pq = syms.map((s) => ({ f: freq[s], members: [s] })).sort(less);
  while (pq.length > 1) {
    const a = pq.shift(), b = pq.shift();
    for (const s of a.members) depth[s]++;
    for (const s of b.members) depth[s]++;
    const merged = { f: a.f + b.f, members: a.members.concat(b.members) };
    let at = 0;
    while (at < pq.length && less(pq[at], merged) < 0) at++;
    pq.splice(at, 0, merged);
  }
  const hist = new Array(maxBits + 1).fill(0);
  for (let i = 0; i < n; i++) if (depth[i] > 0) hist[Math.min(depth[i], maxBits)]++;
  const total = 1 << maxBits;
  let kraft = 0;
  for (let d = 1; d <= maxBits; d++) kraft += hist[d] * (1 << (maxBits - d));
  let guard = 0;
  while (kraft > total && guard++ < 100000) {
    let d = maxBits - 1;
    while (d > 0 && hist[d] === 0) d--;
    if (d === 0) break;
    hist[d]--; hist[d + 1]++;
    kraft -= 1 << (maxBits - (d + 1));
  }
  while (kraft < total && guard++ < 100000) {
    const deficit = total - kraft;
    let d = maxBits;
    while (d > 0 && (hist[d] === 0 || (1 << (maxBits - d)) > deficit)) d--;
    if (d === 0) {
      let sp = 1;
      while (sp <= maxBits && hist[sp] === 0) sp++;
      // Never split a code already at maxBits: hist has no index maxBits+1.
      // (Kilo review finding: the unguarded hist[sp+1] write is an OOB
      // write when sp === maxBits. JS extends the array instead of
      // crashing, so the code stayed valid, but the repair is a no-op
      // there — break out instead.)
      if (sp >= maxBits) break;
      hist[sp]--; hist[sp + 1] += 2;
      continue;
    }
    hist[d]--; hist[d - 1]++;
    kraft += 1 << (maxBits - d);
  }
  const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let idx = 0;
  for (let d = 1; d <= maxBits; d++) {
    for (let k = 0; k < hist[d] && idx < order.length; k++) lengths[order[idx++]] = d;
  }
  return lengths;
}

function canonCodes(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Array(lengths.length).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return { codes, maxBits };
}

// ---- bit writer (grows a Uint8Array, packs LSB-first into bytes) ----
class BitWriter {
  constructor() {
    this.buf = new Uint8Array(1 << 16);
    this.pos = 0;       // bytes fully written
    this.acc = 0;       // pending bits, LSB-first
    this.accBits = 0;   // how many bits are pending
    this.totalBits = 0;
  }
  ensure(extra) {
    if (this.pos + extra + 8 > this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2);
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  bits(value, count) {
    this.totalBits += count;
    this.acc |= (value & ((1 << count) - 1)) << this.accBits;
    this.accBits += count;
    while (this.accBits >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>= 8;
      this.accBits -= 8;
    }
  }
  // Write a Huffman code MSB-first (DEFLATE packs codes starting with their
  // most significant bit).
  code(code, len) {
    for (let i = len - 1; i >= 0; i--) this.bits((code >> i) & 1, 1);
  }
  // Append another (finished) writer's exact bit sequence, in bulk: whole
  // source bytes are merged into the accumulator 8 bits at a time, so the
  // cost is O(bytes), not O(bits). The source is a byte array + a bit count.
  append(other) {
    const total = other.totalBits;
    const src = other.buf;
    const fullBytes = total >> 3;
    for (let i = 0; i < fullBytes; i++) {
      this.acc |= src[i] << this.accBits;
      this.accBits += 8;
      this.totalBits += 8;
      while (this.accBits >= 8) {
        this.ensure(1);
        this.buf[this.pos++] = this.acc & 0xff;
        this.acc >>= 8;
        this.accBits -= 8;
      }
    }
    const rem = total & 7;
    if (rem > 0) this.bits(other.acc & ((1 << rem) - 1), rem);
  }
  finish() {
    if (this.accBits > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc = 0; this.accBits = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// ---- LZ77 matcher: hash chains over the last 32 KiB ----
// findAt(pos, maxLen) returns up to 3 candidates as [len, dist] pairs,
// longest first, preferring shorter distances on ties. Every length is
// capped at MAX_MATCH (258) — see the header note.
class HashMatcher {
  constructor(data) {
    this.d = data;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.inserted = -1;
  }
  hashAt(i) {
    const d = this.d;
    return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK);
  }
  insertThrough(pos) {
    const d = this.d, n = d.length;
    for (let i = this.inserted + 1; i <= pos && i + 2 < n; i++) {
      const h = this.hashAt(i);
      this.prev[i] = this.head[h];
      this.head[h] = i;
    }
    if (pos > this.inserted) this.inserted = pos;
  }
  findAt(pos, maxLen, chainLimit, prevDist) {
    const d = this.d, n = d.length;
    if (pos + 2 >= n) return [];
    const maxL = Math.min(maxLen, n - pos); // never above 258
    const found = [];
    const seen = new Set();
    const take = (len, dist) => {
      if (len < MIN_MATCH || len > MAX_MATCH || seen.has(dist)) return;
      seen.add(dist);
      found.push([len, dist]);
    };
    let bestLen = 0, bestDist = 1 << 30;
    if (prevDist > 0 && pos - prevDist >= 0) {
      let l = 0;
      while (l < maxL && d[pos + l] === d[pos - prevDist + l]) l++;
      if (l >= MIN_MATCH) { take(l, prevDist); bestLen = l; bestDist = prevDist; }
    }
    if (bestLen >= maxL) chainLimit = Math.min(chainLimit, 1);
    else if (bestLen >= 128) chainLimit = Math.min(chainLimit, 4);
    else if (bestLen >= 32) chainLimit = Math.min(chainLimit, 16);
    this.insertThrough(pos);
    const h = this.hashAt(pos);
    let cand = this.head[h];
    let steps = 0;
    const minPos = pos - WSIZE > 0 ? pos - WSIZE : 0;
    while (cand >= pos) cand = this.prev[cand];
    while (cand >= minPos && steps < chainLimit) {
      steps++;
      const dist = pos - cand;
      if (!seen.has(dist)) {
        if (bestLen === 0) {
          let l = 0;
          while (l < maxL && d[pos + l] === d[cand + l]) l++;
          if (l >= MIN_MATCH) { take(l, dist); bestLen = l; bestDist = dist; if (l >= maxL || l >= 128) break; }
        } else if (cand + bestLen < n && d[cand + bestLen] === d[pos + bestLen]) {
          // Candidate may beat the best: verify the shared prefix, then
          // extend — but NEVER past maxL. The extension starts at bestLen
          // (bytes below it already matched) and stops at maxL, so the
          // result is always <= maxL <= 258.
          let p = 0;
          while (p < bestLen && d[pos + p] === d[cand + p]) p++;
          if (p === bestLen) {
            let l = bestLen;
            while (l < maxL && d[pos + l] === d[cand + l]) l++;
            if (l > bestLen) { take(l, dist); bestLen = l; bestDist = dist; if (l >= maxL) break; }
          }
        } else if (dist < bestDist) {
          let p = 0;
          while (p < bestLen && d[pos + p] === d[cand + p]) p++;
          if (p === bestLen) { take(bestLen, dist); bestDist = dist; }
        }
      }
      cand = this.prev[cand];
    }
    found.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    return found.slice(0, 3);
  }
}

// ---- DP optimal parse of data[start..end) ----
// Returns the cheapest path as [{len, dist, at}] with len 1 = literal.
// litLen/distLen are the code lengths the parse is priced with; a symbol
// with no code yet prices at 15 bits (it gets one when the tables rebuild).
function optimalParse(data, start, end, litLen, distLen, matcher) {
  const n = end - start;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const backPos = new Int32Array(n + 1).fill(-1);
  const backLen = new Int16Array(n + 1).fill(0);
  const backDist = new Int32Array(n + 1).fill(0);
  cost[0] = 0;
  let prevDist = 0;
  for (let i = 0; i < n; i++) {
    if (cost[i] === INF) continue;
    const pos = start + i;
    const remaining = n - i;
    const litCost = litLen[data[pos]] || 15;
    if (cost[i] + litCost < cost[i + 1]) {
      cost[i + 1] = cost[i] + litCost; backPos[i + 1] = i; backLen[i + 1] = 1; backDist[i + 1] = 0;
    }
    if (remaining >= MIN_MATCH) {
      const cands = matcher.findAt(pos, Math.min(MAX_MATCH, remaining), 64, prevDist);
      if (cands.length > 0) {
        prevDist = cands[0][1];
        for (let mi = 0; mi < cands.length; mi++) {
          const [longest, dist] = cands[mi];
          const dc = distCodeOf(dist);
          const dCost = (distLen[dc] || 15) + DIST_EXTRA[dc];
          const tryLen = (L) => {
            const lc = lenCodeOf(L);
            const c = cost[i] + (litLen[257 + lc] || 15) + LEN_EXTRA[lc] + dCost;
            if (c < cost[i + L]) { cost[i + L] = c; backPos[i + L] = i; backLen[i + L] = L; backDist[i + L] = dist; }
          };
          if (mi === 0) {
            for (const L of LEN_BASE) { if (L < MIN_MATCH || L > longest) continue; tryLen(L); }
            if (!LEN_BASE.includes(longest)) tryLen(longest);
          } else tryLen(longest);
        }
      } else prevDist = 0;
    } else prevDist = 0;
  }
  const path = [];
  let i = n;
  while (i > 0) {
    const p = backPos[i];
    if (p < 0) break;
    path.push({ len: backLen[i], dist: backDist[i], at: start + p });
    i = p;
  }
  path.reverse();
  return { cost: cost[n], path };
}

function countPath(path, data, litFreq, distFreq) {
  for (const s of path) {
    if (s.len === 1) litFreq[data[s.at]]++;
    else {
      litFreq[257 + lenCodeOf(s.len)]++;
      distFreq[distCodeOf(s.dist)]++;
    }
  }
  litFreq[256]++;
}

const FIXED_LIT = (() => { const a = new Array(288).fill(0); for (let i = 0; i < 144; i++) a[i] = 8; for (let i = 144; i < 256; i++) a[i] = 9; for (let i = 256; i < 280; i++) a[i] = 7; for (let i = 280; i < 288; i++) a[i] = 8; return a; })();
const FIXED_DIST = new Array(30).fill(5);

function writeDynamicBlock(bw, isFinal, path, data, litLen, distLen) {
  const { codes: litCodes } = canonCodes(litLen);
  const { codes: distCodes } = canonCodes(distLen);
  let maxLit = 256;
  for (let i = 257; i < 286; i++) if (litLen[i] > 0) maxLit = i;
  let maxDist = 0;
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) maxDist = i;
  const HLIT = maxLit - 256, HDIST = maxDist;
  const lens = [];
  for (let i = 0; i <= maxLit; i++) lens.push(litLen[i]);
  for (let i = 0; i <= maxDist; i++) lens.push(distLen[i]);
  // RLE the code-length sequence with repeat codes 16/17/18.
  const tokens = [];
  const clFreq = new Array(19).fill(0);
  let idx = 0;
  while (idx < lens.length) {
    const v = lens[idx];
    let run = 1;
    while (idx + run < lens.length && lens[idx + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); tokens.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { tokens.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { tokens.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      tokens.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); tokens.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { tokens.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    idx += run;
  }
  const clLen = huffLengths(clFreq, 7);
  const { codes: clCodes } = canonCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2); // dynamic Huffman
  bw.bits(HLIT, 5);
  bw.bits(HDIST, 5);
  bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLen[CL_ORDER[k]], 3);
  for (const [symb, extra, nbits] of tokens) {
    bw.code(clCodes[symb], clLen[symb]);
    if (nbits > 0) bw.bits(extra, nbits);
  }
  for (const s of path) {
    if (s.len === 1) {
      const sym = data[s.at];
      bw.code(litCodes[sym], litLen[sym]);
    } else {
      const lc = lenCodeOf(s.len);
      bw.code(litCodes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) bw.bits(s.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(s.dist);
      bw.code(distCodes[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) bw.bits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.code(litCodes[256], litLen[256]);
}

function writeFixedBlock(bw, isFinal, path, data) {
  const { codes: litCodes } = canonCodes(FIXED_LIT);
  const { codes: distCodes } = canonCodes(FIXED_DIST);
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(1, 2); // fixed Huffman
  for (const s of path) {
    if (s.len === 1) {
      const sym = data[s.at];
      bw.code(litCodes[sym], FIXED_LIT[sym]);
    } else {
      const lc = lenCodeOf(s.len);
      bw.code(litCodes[257 + lc], FIXED_LIT[257 + lc]);
      if (LEN_EXTRA[lc]) bw.bits(s.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCodeOf(s.dist);
      bw.code(distCodes[dc], 5);
      if (DIST_EXTRA[dc]) bw.bits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.code(litCodes[256], 7);
}

// Optimal deflate of a Uint8Array -> raw deflate stream (Uint8Array).
// blockBytes caps the input per block (each block gets its own Huffman
// tables); retune controls whether a second DP pass re-prices with tuned
// costs (worth it on small inputs, skipped on large ones for wall time).
// NOTE: each (block, pass) gets a FRESH matcher. A matcher shared across
// passes would already hold positions ahead of the query (inserted by the
// earlier pass), and the chain walk would have to skip them all on every
// call — O(n^2). A fresh matcher only ever holds positions at or behind
// the query, so the skip is at most one step. Positions before the block
// are pre-inserted so matches can reach back across the block boundary.
function freshMatcher(data, start) {
  const m = new HashMatcher(data);
  if (start > 0) m.insertThrough(start - 1);
  return m;
}

function deflateOptimal(data, blockBytes = 200000, retune = true) {
  const n = data.length;
  const out = new BitWriter();
  let start = 0;
  let blockIndex = 0;
  while (start < n || (n === 0 && blockIndex === 0)) {
    const end = Math.min(n, start + blockBytes);
    const isFinal = end === n;
    if (start === end && n > 0) break;
    // Pass 1: parse with fixed-Huffman costs, build tuned tables from it.
    const r1 = optimalParse(data, start, end, FIXED_LIT, FIXED_DIST, freshMatcher(data, start));
    const litFreq = new Array(286).fill(0);
    const distFreq = new Array(30).fill(0);
    countPath(r1.path, data, litFreq, distFreq);
    let finalPath = r1.path;
    let litLen = huffLengths(litFreq, 15);
    let distLen = huffLengths(distFreq, 15);
    // Pass 2: re-parse with the tuned costs and rebuild the tables from
    // THAT path, so every symbol the final path uses has a code. Only when
    // the whole input is small enough for the wall budget.
    if (retune && n <= 1500000) {
      const r2 = optimalParse(data, start, end, litLen, distLen, freshMatcher(data, start));
      const litFreq2 = new Array(286).fill(0);
      const distFreq2 = new Array(30).fill(0);
      countPath(r2.path, data, litFreq2, distFreq2);
      litLen = huffLengths(litFreq2, 15);
      distLen = huffLengths(distFreq2, 15);
      finalPath = r2.path;
    }
    const bwDyn = new BitWriter();
    writeDynamicBlock(bwDyn, isFinal, finalPath, data, litLen, distLen);
    const bwFix = new BitWriter();
    writeFixedBlock(bwFix, isFinal, finalPath, data);
    // Emit the smaller block, bit-exact, with no byte alignment between
    // blocks (DEFLATE blocks are bit-packed back to back).
    const winner = bwDyn.totalBits <= bwFix.totalBits ? bwDyn : bwFix;
    out.append(winner);
    start = end;
    blockIndex++;
    if (n === 0) break;
  }
  return out.finish();
}

// ---------------------------------------------------------------- final encoding

// Adler-32 (mod 65521), for wrapping a raw deflate stream in the zlib
// format the PNG IDAT chunk carries.
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Wrap a raw deflate stream as a zlib stream (header 0x78 0x9C + Adler-32).
function zlibWrap(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// The four zlib-9 variants v1 re-weighs with. Level 9 at memLevel 8 beats
// memLevel 9 on most of these images, and the filtered strategy wins on
// some rich ones — no single setting wins everywhere, so all four are tried.
const FINAL_ZLIB = [
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

// Encode one image. Screen the top three candidates, re-weigh each with the
// four zlib-9 variants, and — for the single best candidate, when its
// filtered stream is small (<= 1,000,000 bytes, i.e. a 1-byte-per-pixel
// form) — also try the optimal-parse deflate and keep whichever stream is
// smaller. The optimal deflate wins on some grey images (practice i004:
// -3.3%) and loses on flat palette images, so it is only ever an extra
// candidate, never a replacement: the entry is never worse than the best
// zlib-9 encoding. The size rule is deterministic (never the clock), so the
// two grader runs produce identical output.
function squeeze(rgba, width, height) {
  const top = screen(rgba, width, height);
  let best = null;
  for (const cand of top) {
    const chunks = chunkBytes(cand.form);
    for (const opts of FINAL_ZLIB) {
      const z = deflateSync(cand.data, opts);
      const total = z.length + chunks;
      if (best === null || total < best.total) best = { form: cand.form, stream: z, total };
    }
  }
  const first = top[0];
  if (first.data.length <= 1000000) {
    const raw = deflateOptimal(first.data);
    const z = zlibWrap(raw, first.data);
    const total = z.length + chunkBytes(first.form);
    if (total < best.total) best = { form: first.form, stream: z, total };
  }
  return best;
}

function writePng(best, width, height) {
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- entrypoint

// Reads $MAKEFUN_INPUT_DIR/<id>/image.png (default /input) and writes
// $MAKEFUN_OUTPUT_DIR/<id>/image.png (default /output). Clears each output
// directory's CONTENTS only — never removes the output directory itself
// (it is bind-mounted and removing it EPERMs as uid 65534).
function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const bytes = readFileSync(join(inputDir, id, 'image.png'));
    const { width, height, rgba } = decodePng(new Uint8Array(bytes));
    const best = squeeze(rgba, width, height);
    const out = writePng(best, width, height);
    const dir = join(outputDir, id);
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
    writeFileSync(join(dir, 'image.png'), out);
  }
}

main();
