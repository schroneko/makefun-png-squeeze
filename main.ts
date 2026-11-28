'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { constants, deflateRawSync, deflateSync, inflateSync } = require('node:zlib')

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const channels = [1, 0, 3, 1, 2, 0, 4]
const crcTable = new Uint32Array(256)
const magnitude = new Uint8Array(256)
for (let i = 0; i < 256; i++) {
  let crc = i
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  crcTable[i] = crc
  magnitude[i] = Math.min(i, 256 - i)
}

function chunk(name, data) {
  const result = Buffer.allocUnsafe(12 + data.length)
  result.writeUInt32BE(data.length, 0)
  result.write(name, 4, 4, 'ascii')
  data.copy(result, 8)
  let crc = 0xffffffff
  for (let i = 4; i < result.length - 4; i++) {
    crc = crcTable[(crc ^ result[i]) & 255] ^ (crc >>> 8)
  }
  result.writeUInt32BE((~crc) >>> 0, result.length - 4)
  return result
}

function paeth(left, up, corner) {
  const dl = Math.abs(up - corner)
  const du = Math.abs(left - corner)
  const dc = Math.abs(left + up - 2 * corner)
  if (dl <= du && dl <= dc) return left
  return du <= dc ? up : corner
}

function decode(png) {
  if (!signature.equals(png.subarray(0, 8)) || png.readUInt32BE(8) !== 13 ||
      png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Invalid PNG header')
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (!width || !height || png[24] !== 8 || png[25] !== 6 ||
      png[26] || png[27] || png[28]) throw new Error('Expected non-interlaced 8-bit RGBA')
  const pieces = []
  for (let pos = 33; pos < png.length;) {
    const length = png.readUInt32BE(pos)
    const name = png.toString('ascii', pos + 4, pos + 8)
    if (pos + 12 + length > png.length) throw new Error('Truncated PNG chunk')
    if (name === 'IDAT') pieces.push(png.subarray(pos + 8, pos + 8 + length))
    if (name === 'IEND') break
    pos += 12 + length
  }
  const stride = width * 4
  const size = (stride + 1) * height
  const encoded = inflateSync(Buffer.concat(pieces), { maxOutputLength: size })
  if (encoded.length !== size) throw new Error('Incorrect scanline data length')
  const rgba = Buffer.allocUnsafe(stride * height)
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1)
    const dst = y * stride
    const filter = encoded[src]
    if (filter === 0) {
      encoded.copy(rgba, dst, src + 1, src + 1 + stride)
      continue
    }
    if (filter > 4) throw new Error('Invalid row filter')
    for (let x = 0; x < stride; x++) {
      const i = dst + x
      const left = x >= 4 ? rgba[i - 4] : 0
      const up = y ? rgba[i - stride] : 0
      let prediction
      switch (filter) {
        case 1: prediction = left; break
        case 2: prediction = up; break
        case 3: prediction = (left + up) >>> 1; break
        case 4: prediction = paeth(left, up, y && x >= 4 ? rgba[i - stride - 4] : 0)
      }
      rgba[i] = encoded[src + 1 + x] + prediction
    }
  }
  return { width, height, rgba }
}

function analyse(rgba) {
  let grey = true
  let opaque = true
  let singleKey = true
  let key = -1
  let indexed = true
  const indices = Buffer.allocUnsafe(rgba.length / 4)
  const ids = new Map()
  const entries = []
  for (let p = 0; p < rgba.length; p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3]
    if (r !== g || g !== b) grey = false
    if (a !== 255) {
      opaque = false
      const rgb = (r << 16) | (g << 8) | b
      if (a !== 0 || (key !== -1 && key !== rgb)) singleKey = false
      key = rgb
    }
    if (indexed) {
      const color = rgba.readUInt32BE(p)
      let id = ids.get(color)
      if (id === undefined) {
        id = entries.length
        if (id === 256) {
          indexed = false
          continue
        }
        ids.set(color, id)
        entries.push({ r, g, b, a, id, count: 0, luma: 299 * r + 587 * g + 114 * b })
      }
      indices[p / 4] = id
      entries[id].count++
    }
  }
  if (opaque || !singleKey) key = -1
  if (key !== -1) {
    // A colour key would also hide an opaque pixel with the same RGB.
    const collision = key * 256 + 255
    for (let p = 0; p < rgba.length; p += 4) {
      if (rgba.readUInt32BE(p) === collision) {
        key = -1
        break
      }
    }
  }
  return { grey, opaque, key, indices, entries: indexed ? entries : [] }
}

function paletteFormat(indices, order) {
  const plte = Buffer.allocUnsafe(order.length * 3)
  const alpha = Buffer.allocUnsafe(order.length)
  const lookup = new Uint8Array(256)
  let alphaLength = 0
  for (const [i, color] of order.entries()) {
    plte[3 * i] = color.r
    plte[3 * i + 1] = color.g
    plte[3 * i + 2] = color.b
    alpha[i] = color.a
    if (color.a !== 255) alphaLength = i + 1
    lookup[color.id] = i
  }
  const raw = Buffer.allocUnsafe(indices.length)
  for (let p = 0; p < raw.length; p++) raw[p] = lookup[indices[p]]
  return { type: 3, raw, plte, trns: alpha.subarray(0, alphaLength) }
}

function directFormat(rgba, type, key = -1) {
  if (type === 6) return { type, raw: rgba }
  const raw = Buffer.allocUnsafe(rgba.length / 4 * channels[type])
  for (let src = 0, dst = 0; src < rgba.length; src += 4) {
    raw[dst++] = rgba[src]
    if (type === 2) {
      raw[dst++] = rgba[src + 1]
      raw[dst++] = rgba[src + 2]
    } else if (type === 4) {
      raw[dst++] = rgba[src + 3]
    }
  }
  let trns
  if (key !== -1) {
    trns = type === 0 ? Buffer.from([0, key & 255]) :
      Buffer.from([0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255])
  }
  return { type, raw, trns }
}

function* formats(rgba) {
  const { grey, opaque, key, indices, entries } = analyse(rgba)
  yield directFormat(rgba, grey ? (opaque ? 0 : 4) : (opaque ? 2 : 6))
  if (key !== -1) yield directFormat(rgba, grey ? 0 : 2, key)
  if (entries.length) {
    yield paletteFormat(indices, entries)
    const common = entries.reduce((a, b) => a.count >= b.count ? a : b)
    const order = [common, ...entries.filter(e => e !== common).sort((a, b) =>
      a.a - b.a || a.luma - b.luma || a.id - b.id)]
    if (order.some((color, i) => color.id !== i)) yield paletteFormat(indices, order)
  }
}

// Each stream is a complete set of legal scanlines. A row can be copied
// between streams because predictors use the original, reconstructed pixels.
function filterStreams(raw, stride, bpp, height) {
  const pitch = stride + 1
  const streams = Array.from({ length: 6 }, () => Buffer.allocUnsafe(pitch * height))
  const [none, sub, up, average, paethRows, adaptive] = streams
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const row = raw.subarray(y * stride, (y + 1) * stride)
    const pos = y * pitch
    for (let f = 0; f < 5; f++) streams[f][pos] = f
    row.copy(none, pos + 1)
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0
    for (let x = 0; x < stride; x++) {
      const value = row[x], above = prev[x]
      const left = x < bpp ? 0 : row[x - bpp]
      const corner = x < bpp ? 0 : prev[x - bpp]
      const d1 = (value - left) & 255
      const d2 = (value - above) & 255
      const d3 = (value - ((above + left) >>> 1)) & 255
      const d4 = (value - paeth(left, above, corner)) & 255
      const i = pos + 1 + x
      sub[i] = d1
      up[i] = d2
      average[i] = d3
      paethRows[i] = d4
      s0 += magnitude[value]
      s1 += magnitude[d1]
      s2 += magnitude[d2]
      s3 += magnitude[d3]
      s4 += magnitude[d4]
    }
    const scores = [s0, s1, s2, s3, s4]
    const best = scores.indexOf(Math.min(s0, s1, s2, s3, s4))
    streams[best].copy(adaptive, pos, pos, pos + pitch)
    prev = row
  }
  return streams
}

function filterCandidates(streams, pitch) {
  const mixed = Buffer.allocUnsafe(streams[0].length)
  const scores = new Float64Array(streams.length)
  const winners = new Set()
  const bandSize = 32 * pitch
  for (let pos = 0; pos < mixed.length; pos += bandSize) {
    const end = Math.min(pos + bandSize, mixed.length)
    let best = 0, smallest = Infinity
    for (let f = 0; f < streams.length; f++) {
      const size = deflateSync(streams[f].subarray(pos, end), { level: 3 }).length
      scores[f] += size
      if (size < smallest) {
        smallest = size
        best = f
      }
    }
    streams[best].copy(mixed, pos, pos, end)
    winners.add(best)
  }
  const ranked = streams.map((_, f) => f).sort((a, b) => scores[a] - scores[b])
  // Include MSAD even when independent band probes favour fixed filters.
  const candidates = [...new Set([5, ranked[0], ranked[1]])].map(f => streams[f])
  if (winners.size > 1) candidates.push(mixed)
  return { candidates, probeLevel: scores[ranked[0]] > 96000 ? 4 : 6 }
}

// Probe one row with the actual preceding bytes as a DEFLATE dictionary.
// Only the chosen residuals go into the image. The final stream starts fresh.
function dictionaryRows(streams, pitch) {
  const out = Buffer.allocUnsafe(streams[0].length)
  for (let pos = 0; pos < out.length; pos += pitch) {
    const dictionary = out.subarray(Math.max(0, pos - 16384), pos)
    let best = 0, smallest = Infinity
    for (let f = 0; f < 5; f++) {
      const row = streams[f].subarray(pos, pos + pitch)
      const size = deflateRawSync(row, { level: 3, memLevel: 7, dictionary }).length
      if (size < smallest) {
        smallest = size
        best = f
      }
    }
    streams[best].copy(out, pos, pos, pos + pitch)
  }
  return out
}

function encode({ width, height, rgba }) {
  let best
  const finalists = []
  function consider(candidate, data) {
    const size = data.length + candidate.overhead
    if (!best || size < best.size) best = { ...candidate.format, data, size }
    return size
  }
  function probe(candidate, stream, level) {
    if (finalists.some(c => c.format === candidate.format && c.stream.equals(stream))) return
    const size = consider(candidate, deflateSync(stream, { level }))
    finalists.push({ ...candidate, stream, size })
    finalists.sort((a, b) => a.size - b.size)
    if (finalists.length > 2) finalists.pop()
  }
  for (const format of formats(rgba)) {
    const bpp = channels[format.type]
    const pitch = width * bpp + 1
    const streams = filterStreams(format.raw, pitch - 1, bpp, height)
    const { candidates, probeLevel } = filterCandidates(streams, pitch)
    const overhead = (format.plte ? 12 + format.plte.length : 0) +
      (format.trns?.length ? 12 + format.trns.length : 0)
    const candidate = { format, streams, pitch, overhead }
    for (const stream of candidates) probe(candidate, stream, probeLevel)
  }
  const first = finalists[0]
  // The work limit depends on bytes, so scheduler load cannot change the PNG.
  if (first.size <= 96000) {
    probe(first, dictionaryRows(first.streams, first.pitch), 6)
    for (const candidate of finalists) {
      consider(candidate, deflateSync(candidate.stream, { level: 9, memLevel: 9 }))
    }
  } else {
    consider(first, deflateSync(first.stream, { level: 7, memLevel: 9 }))
  }
  const leader = finalists[0]
  consider(leader, deflateSync(leader.stream, {
    level: 9, memLevel: 9, strategy: constants.Z_FILTERED
  }))
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = best.type
  const parts = [signature, chunk('IHDR', header)]
  if (best.plte) parts.push(chunk('PLTE', best.plte))
  if (best.trns?.length) parts.push(chunk('tRNS', best.trns))
  parts.push(chunk('IDAT', best.data), chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

function convert(input, output) {
  fs.writeFileSync(output, encode(decode(fs.readFileSync(input))))
}

// Harness driver (program/v1): /input/<id>/image.png -> /output/<id>/image.png
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input'
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output'
for (const id of fs.readdirSync(I).sort()) {
  const src = path.join(I, id, 'image.png')
  if (!fs.existsSync(src)) continue
  fs.mkdirSync(path.join(O, id), { recursive: true })
  convert(src, path.join(O, id, 'image.png'))
}
