# makefun-png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/RieryBuild/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/RieryBuild/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for 1280×720 RGBA screenshots: `main.ts` (pure Node
built-ins, no dependencies) decodes the stored input PNG, screens every
lossless form the image can take, and writes the smallest one back.

## How it works

- **Decode**: a self-contained PNG reader (bit depth 8, colour types 0/2/3/4/6,
  all five filters, PLTE/tRNS) to exact RGBA — including fully-transparent
  pixels' colours.
- **Forms**: palette by colour count and by luminance (≤256 colours), grey,
  grey+alpha, RGB, RGBA, plus a tRNS-keyed grey/RGB form when a single
  fully-transparent value exists.
- **Filters**: per form, fixed 0/1/2/4, minimum-absolute-sum, fewest distinct
  byte pairs, and brute force scored by a small zlib run with a 32 KiB
  dictionary context.
- **Screen**: every form × filter is weighed at zlib level 6; the best three
  candidates are re-weighed at four final encodings (level 9 at memLevel
  8/9, plain and Z_FILTERED) and the smallest total wins.
- **Deterministic**: fixed work only — no wall clock, no randomness, no
  environment reads. Two runs on the same set are byte-identical.

## Practice results (verified 27 Nov 2026, kit checker, pixel-exact)

| id | theme | bytes | scale | points | output |
|----|-------|-------|-------|--------|--------|
| i001 | flat | 12,496 | 13,547 | 718.4 | palette |
| i002 | rich | 51,852 | 55,063 | 705.5 | RGB |
| i003 | alpha | 106,527 | 107,892 | 675.1 | RGBA |
| i004 | grey | 105,605 | 110,521 | 696.3 | grey |
| i005 | flat | 16,552 | 18,669 | 742.3 | palette |
| i006 | rich | 178,606 | 185,295 | 690.7 | RGB |
| i007 | alpha | 60,890 | 64,285 | 701.9 | RGBA |
| i008 | grey | 24,897 | 26,807 | 714.2 | grey |

**Total score: 705,542 / 1,000,000** (5,644.3 / 8,000 points) — beats the
house baseline fixed-paeth 1.0.0 (420,399) by 68%. Wall time ~26 s for all 8
instances (limit 60 s); both runs byte-identical; every output decodes
pixel-exact against its input.

## Run

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

Reads `$MAKEFUN_INPUT_DIR/<id>/image.png`, writes
`$MAKEFUN_OUTPUT_DIR/<id>/image.png` for each instance directory found.

## Notes

A from-scratch optimal-parsing (zopfli-style) deflate was prototyped and
measured against this entry's zlib path: on the practice set it scored
700,510 — below the 705,542 here — and cost ~26 s extra, so the entry keeps
the zlib final encoding. The gap to the reference compressor (~770,000)
is that optimal-parsing step, left as future work.

---

Built for [make.fun](https://make.fun/?ref=wa8s3t3t&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
