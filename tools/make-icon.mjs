#!/usr/bin/env node
/**
 * Generate icon.png from a built-in vector description.
 *
 * The market's app-side avatar renders PNG/JPEG/WebP only — an inline SVG falls
 * back to the package's first letter — and no rasterizer is available here, so
 * this file draws the mark into an RGBA buffer with signed-distance functions
 * and encodes the PNG itself. No dependencies, no network, reproducible output.
 *
 * Usage: node tools/make-icon.mjs [out.png]
 */
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

const SIZE = 128
const SS = 3
const OUT = process.argv[2] ?? new URL('../icon.png', import.meta.url).pathname

const rgb = (hex) => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
]
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const TILE_A = rgb('#f2f7ff')
const TILE_B = rgb('#d7e5ff')
const BORDER = rgb('#bcd2ff')
const EYE_A = rgb('#3b82f6')
const EYE_B = rgb('#1d4ed8')
const SLASH = rgb('#1d4ed8')

/** Signed distance to a rounded rectangle; negative inside. */
function sdRoundRect(px, py, cx, cy, half, radius) {
  const qx = Math.abs(px - cx) - (half - radius)
  const qy = Math.abs(py - cy) - (half - radius)
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0))
  return outside + Math.min(Math.max(qx, qy), 0) - radius
}

/** Distance from a point to a polyline. */
function distToPath(px, py, points) {
  let best = Infinity
  for (let i = 0; i < points.length - 1; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[i + 1]
    const dx = x2 - x1
    const dy = y2 - y1
    const lengthSq = dx * dx + dy * dy
    let t = lengthSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lengthSq
    t = Math.max(0, Math.min(1, t))
    const distance = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
    if (distance < best) best = distance
  }
  return best
}

/** One cubic Bézier segment appended as a sampled polyline. */
function cubic(points, [x0, y0], [x1, y1], [x2, y2], [x3, y3], steps = 40) {
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    const u = 1 - t
    points.push([
      u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
      u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
    ])
  }
}

// The almond eye from the SVG source, expressed in a 64-unit box then scaled.
const scale = SIZE / 64
const eye = [[9 * scale, 32 * scale]]
cubic(eye, [9 * scale, 32 * scale], [16.5 * scale, 20.5 * scale], [25 * scale, 17 * scale], [32 * scale, 17 * scale])
cubic(eye, [32 * scale, 17 * scale], [39 * scale, 17 * scale], [47.5 * scale, 20.5 * scale], [55 * scale, 32 * scale])
cubic(eye, [55 * scale, 32 * scale], [47.5 * scale, 43.5 * scale], [39 * scale, 47 * scale], [32 * scale, 47 * scale])
cubic(eye, [32 * scale, 47 * scale], [25 * scale, 47 * scale], [16.5 * scale, 43.5 * scale], [9 * scale, 32 * scale])

const centre = SIZE / 2
const pupilRadius = 6.5 * scale
const eyeHalfWidth = 2 * scale
const slashHalfWidth = 2.375 * scale
const cutHalfWidth = 5.5 * scale
const slashA = [12 * scale, 12 * scale]
const slashB = [52 * scale, 52 * scale]

/** Composite every layer at one sub-sample. */
function sample(x, y) {
  let out = [255, 255, 255]
  let alpha = 0
  const over = (colour, cover) => {
    if (cover <= 0) return
    out = mix(out, colour, cover)
    alpha = alpha + (1 - alpha) * cover
  }
  const tileSdf = sdRoundRect(x, y, centre, centre, centre, 15 * scale)
  const t = Math.max(0, Math.min(1, (x + y) / (2 * SIZE)))
  over(mix(TILE_A, TILE_B, t), Math.max(0, Math.min(1, 0.5 - tileSdf)))
  const ring = Math.abs(tileSdf + 3.5) - 1.5
  over(BORDER, Math.max(0, Math.min(1, 0.5 - ring)))
  const eyeDistance = Math.abs(distToPath(x, y, eye) - 0) - 0
  over(mix(EYE_A, EYE_B, t), Math.max(0, Math.min(1, eyeHalfWidth + 0.5 - Math.abs(distToPath(x, y, eye)))))
  const pupil = Math.hypot(x - centre, y - centre) - pupilRadius
  over(mix(EYE_A, EYE_B, t), Math.max(0, Math.min(1, 0.5 - pupil)))
  // A tile-coloured under-stroke cuts the eye, then the blue slash is drawn on top.
  const slashDistance = distToPath(x, y, [slashA, slashB])
  over(mix(TILE_A, TILE_B, t), Math.max(0, Math.min(1, cutHalfWidth + 0.5 - slashDistance)))
  over(SLASH, Math.max(0, Math.min(1, slashHalfWidth + 0.5 - slashDistance)))
  void eyeDistance
  return [out[0], out[1], out[2], alpha * 255]
}

const pixels = Buffer.alloc(SIZE * SIZE * 4)
const step = 1 / SS
for (let py = 0; py < SIZE; py += 1) {
  for (let px = 0; px < SIZE; px += 1) {
    let r = 0
    let g = 0
    let b = 0
    let a = 0
    for (let sy = 0; sy < SS; sy += 1) {
      for (let sx = 0; sx < SS; sx += 1) {
        const [sr, sg, sb, sa] = sample(px + (sx + 0.5) * step, py + (sy + 0.5) * step)
        r += sr
        g += sg
        b += sb
        a += sa
      }
    }
    const n = SS * SS
    const offset = (py * SIZE + px) * 4
    pixels[offset] = Math.round(r / n)
    pixels[offset + 1] = Math.round(g / n)
    pixels[offset + 2] = Math.round(b / n)
    pixels[offset + 3] = Math.round(a / n)
  }
}

// ── PNG encoding ────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // RGBA
const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE)
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0
  pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4)
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])
writeFileSync(OUT, png)
console.log(`wrote ${OUT} (${png.length} bytes, ${SIZE}x${SIZE} RGBA)`)
