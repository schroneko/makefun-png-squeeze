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

// ---- Optimal-parse DEFLATE (zopfli-style) ----------------------------------
const LEN_SYM = new Uint16Array(259)
const LEN_EXTRA = new Uint8Array(259)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
const LEN_EBITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
const DIST_EBITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
const DIST_SYM = new Uint8Array(32769)
for (let s = 0; s < 29; s++) {
  const top = s === 28 ? 258 : LEN_BASE[s + 1] - 1
  for (let l = LEN_BASE[s]; l <= top; l++) { LEN_SYM[l] = 257 + s; LEN_EXTRA[l] = LEN_EBITS[s] }
}
LEN_SYM[258] = 285; LEN_EXTRA[258] = 0
for (let s = 0; s < 30; s++) {
  const top = s === 29 ? 32768 : DIST_BASE[s + 1] - 1
  for (let d = DIST_BASE[s]; d <= top; d++) DIST_SYM[d] = s
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
const NOJUMP = !!process.env.NOJUMP
const SLIDE = !process.env.NOSLIDE
const RUNOPT = !process.env.NORUN
const MAX_MATCH = 258
const WINDOW = 32768

// Length-limited Huffman code lengths by package-merge (boundary-free form).
function huffmanLengths(freq, n, limit, out) {
  out.fill(0, 0, n)
  const syms = []
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i)
  if (syms.length === 0) return out
  if (syms.length === 1) { out[syms[0]] = 1; return out }
  syms.sort((a, b) => freq[a] - freq[b] || a - b)
  const m = syms.length
  const lw = syms.map(s => freq[s])
  // lists[j]: arrays of weights and kinds (-1 package, else leaf index)
  const W = [], K = []
  W.push(Float64Array.from(lw)); K.push(Int32Array.from(syms.map((_, i) => i)))
  for (let j = 1; j < limit; j++) {
    const pw = W[j - 1], np = pw.length >> 1
    const w = new Float64Array(m + np), k = new Int32Array(m + np)
    let a = 0, b = 0, o = 0
    while (a < m || b < np) {
      const pkw = b < np ? pw[2 * b] + pw[2 * b + 1] : Infinity
      if (a < m && lw[a] <= pkw) { w[o] = lw[a]; k[o++] = a++ } else { w[o] = pkw; k[o++] = -1; b++ }
    }
    W.push(w); K.push(k)
  }
  let take = 2 * m - 2
  for (let j = limit - 1; j >= 0 && take > 0; j--) {
    const k = K[j]
    let packages = 0
    for (let t = 0; t < take; t++) { if (k[t] >= 0) out[syms[k[t]]]++; else packages++ }
    take = packages * 2
  }
  return out
}

// Run-length code a code-length sequence; returns symbols (with extra in high bits).
function rleLengths(lens, total, use16, use17, use18, outSyms, clFreq) {
  let ns = 0
  for (let i = 0; i < total;) {
    const v = lens[i]
    let run = 1
    while (i + run < total && lens[i + run] === v) run++
    let left = run
    if (v === 0 && (use17 || use18)) {
      while (left >= 3) {
        if (use18 && left >= 11) { const r = Math.min(left, 138); outSyms[ns++] = 18 | ((r - 11) << 8); clFreq[18]++; left -= r }
        else if (use17) { const r = Math.min(left, 10); outSyms[ns++] = 17 | ((r - 3) << 8); clFreq[17]++; left -= r }
        else break
      }
    } else if (v !== 0 && use16 && run >= 4) {
      outSyms[ns++] = v; clFreq[v]++; left--
      while (left >= 3) { const r = Math.min(left, 6); outSyms[ns++] = 16 | ((r - 3) << 8); clFreq[16]++; left -= r }
    }
    while (left-- > 0) { outSyms[ns++] = v; clFreq[v]++ }
    i += run
  }
  return ns
}

const tmpLens = new Uint8Array(320)
const tmpSyms = new Int32Array(320)
const clFreqT = new Int32Array(19)
const clLensT = new Uint8Array(19)

// Compute full block code: lengths + header. Returns { bits, ll, dl, hlit, hdist, header }
function buildBlock(llFreq, dFreq, extraBits) {
  const ll = huffmanLengths(llFreq, 286, 15, new Uint8Array(286))
  const dl = huffmanLengths(dFreq, 30, 15, new Uint8Array(30))
  let used = 0
  for (let i = 0; i < 30; i++) if (dl[i]) used++
  if (used === 0) { dl[0] = 1; dl[1] = 1 } else if (used === 1) { if (dl[0]) dl[1] = 1; else dl[0] = 1 }
  let hlit = 286; while (hlit > 257 && ll[hlit - 1] === 0) hlit--
  let hdist = 30; while (hdist > 1 && dl[hdist - 1] === 0) hdist--
  const total = hlit + hdist
  tmpLens.set(ll.subarray(0, hlit), 0); tmpLens.set(dl.subarray(0, hdist), hlit)
  let bestH = Infinity, best = null
  for (let v = 0; v < 8; v++) {
    clFreqT.fill(0)
    const ns = rleLengths(tmpLens, total, v & 1, v & 2, v & 4, tmpSyms, clFreqT)
    huffmanLengths(clFreqT, 19, 7, clLensT)
    let hclen = 19; while (hclen > 4 && clLensT[CL_ORDER[hclen - 1]] === 0) hclen--
    let bits = 14 + hclen * 3
    for (let s = 0; s < ns; s++) {
      const sym = tmpSyms[s] & 255
      bits += clLensT[sym] + (sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0)
    }
    if (bits < bestH) { bestH = bits; best = { syms: tmpSyms.slice(0, ns), cl: clLensT.slice(), hclen } }
  }
  let bits = 3 + bestH + extraBits
  for (let i = 0; i < 286; i++) bits += llFreq[i] * ll[i]
  for (let i = 0; i < 30; i++) bits += dFreq[i] * dl[i]
  return { bits, ll, dl, hlit, hdist, header: best }
}

class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.acc = 0; this.n = 0 }
  write(value, bits) {
    this.acc |= value << this.n; this.n += bits
    while (this.n >= 8) { this.buf[this.pos++] = this.acc & 255; this.acc >>>= 8; this.n -= 8 }
  }
  finish() { if (this.n > 0) { this.buf[this.pos++] = this.acc & 255; this.acc = 0; this.n = 0 } return this.buf.subarray(0, this.pos) }
}

function canonicalCodes(lens, n) {
  const count = new Uint16Array(16), next = new Uint16Array(16), codes = new Uint16Array(n)
  for (let i = 0; i < n; i++) count[lens[i]]++
  count[0] = 0
  let code = 0
  for (let b = 1; b < 16; b++) { code = (code + count[b - 1]) << 1; next[b] = code }
  for (let i = 0; i < n; i++) {
    const l = lens[i]
    if (!l) continue
    let c = next[l]++, r = 0
    for (let b = 0; b < l; b++) { r = (r << 1) | (c & 1); c >>= 1 }
    codes[i] = r
  }
  return codes
}

// Match finder over the whole stream; stores the smallest distance for each
// length (as breakpoints), and marks positions that take a forced 258 match.
// Binary-tree match finder (LZMA bt style) keyed by the exact first three bytes.
// For each position it reports every new longer match with the nearest distance.
let headTable = null
function findMatches(d, cutValue, skipLimit = MAX_MATCH) {
  const n = d.length
  if (!headTable) headTable = new Int32Array(1 << 24)
  const head = headTable
  head.fill(-1)
  const son = new Int32Array(2 * n)
  const bpOff = new Int32Array(n + 1)
  const bpCnt = new Uint16Array(n)
  const jump = new Uint8Array(n)
  let cap = n * 2 + 1024
  let bpLen = new Uint16Array(cap), bpDist = new Uint16Array(cap)
  let k = 0
  let i = 0
  let skipUntil = 0
  // run[p]: length of the run of equal bytes starting at p (capped).
  const run = new Uint16Array(n + 1)
  for (let p = n - 1; p >= 0; p--) run[p] = p + 1 < n && d[p + 1] === d[p] ? (run[p + 1] < 4096 ? run[p + 1] + 1 : 4096) : 1
  for (i = 0; i < n; i++) {
    const report = i >= skipUntil
    if (report) bpOff[i] = k
    if (i + 3 > n) continue
    if (k + 260 > cap) {
      cap *= 2
      const a = new Uint16Array(cap); a.set(bpLen); bpLen = a
      const b = new Uint16Array(cap); b.set(bpDist); bpDist = b
    }
    const lim0 = report ? MAX_MATCH : skipLimit
    if (lim0 === 0) continue
    const lenLimit = n - i < lim0 ? n - i : lim0
    const h = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]
    let cur = head[h]
    head[h] = i
    let p0 = 2 * i + 1, p1 = 2 * i
    let len0 = 0, len1 = 0, maxLen = 2
    let cut = cutValue
    const k0 = k
    for (;;) {
      const delta = i - cur
      if (cur < 0 || delta > WINDOW || cut-- === 0) { son[p0] = -1; son[p1] = -1; break }
      const pair = 2 * cur
      let len = len0 < len1 ? len0 : len1
      if (d[cur + len] === d[i + len]) {
        for (;;) {
          const ra = run[cur + len]
          if (ra > 8 && RUNOPT) {
            const rb = run[i + len]
            len += ra < rb ? ra : rb
            if (len >= lenLimit) { len = lenLimit; break }
            if (ra !== rb || d[cur + len] !== d[i + len]) break
          } else if (++len === lenLimit || d[cur + len] !== d[i + len]) break
        }
        if (len > maxLen) {
          maxLen = len
          if (report) { bpLen[k] = len; bpDist[k] = delta; k++ }
          if (len === lenLimit) { son[p1] = son[pair]; son[p0] = son[pair + 1]; break }
        }
      }
      if (d[cur + len] < d[i + len]) { son[p1] = cur; p1 = pair + 1; cur = son[p1]; len1 = len }
      else { son[p0] = cur; p0 = pair; cur = son[p0]; len0 = len }
    }
    if (!report) continue
    bpCnt[i] = k - k0
    if (maxLen === MAX_MATCH && SLIDE) { jump[i] = 1; continue }
    if (maxLen === MAX_MATCH && !NOJUMP) {
      jump[i] = 1
      bpLen[k0] = MAX_MATCH; bpDist[k0] = bpDist[k - 1]; k = k0 + 1; bpCnt[i] = 1
      skipUntil = i + MAX_MATCH
    }
  }
  return { n, bpOff, bpCnt, bpLen, bpDist, jump }
}

let costArr = null, fromLen = null, fromDist = null
function costsFromStats(llFreq, dFreq) {
  const lit = new Float64Array(286), lenC = new Float64Array(259), dist = new Float64Array(30)
  let sum = 0
  for (let i = 0; i < 286; i++) sum += llFreq[i]
  let lsum = Math.log2(sum || 1)
  for (let i = 0; i < 286; i++) lit[i] = llFreq[i] ? lsum - Math.log2(llFreq[i]) : lsum + 1
  for (let l = 3; l <= 258; l++) lenC[l] = lit[LEN_SYM[l]] + LEN_EXTRA[l]
  let dsum = 0
  for (let i = 0; i < 30; i++) dsum += dFreq[i]
  const ds = Math.log2(dsum || 1)
  for (let i = 0; i < 30; i++) dist[i] = (dFreq[i] ? ds - Math.log2(dFreq[i]) : ds + 1) + DIST_EBITS[i]
  return { lit, lenC, dist }
}

function fixedCosts() {
  const lit = new Float64Array(286), lenC = new Float64Array(259), dist = new Float64Array(30)
  for (let i = 0; i < 286; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8
  for (let l = 3; l <= 258; l++) lenC[l] = lit[LEN_SYM[l]] + LEN_EXTRA[l]
  for (let i = 0; i < 30; i++) dist[i] = 5 + DIST_EBITS[i]
  return { lit, lenC, dist }
}

// Shortest path over [start, end); appends symbols to lz arrays, returns count.
function parseRange(d, M, start, end, costs, outLen, outVal) {
  const { lit, lenC, dist } = costs
  const { bpOff, bpCnt, bpLen, bpDist, jump } = M
  const cost = costArr, fl = fromLen, fd = fromDist
  for (let i = start; i <= end; i++) cost[i] = Infinity
  cost[start] = 0
  let i = start
  while (i < end) {
    const ci = cost[i]
    if (SLIDE && jump[i]) {
      let c = ci + lit[d[i]]
      if (c < cost[i + 1]) { cost[i + 1] = c; fl[i + 1] = 1; fd[i + 1] = 0 }
      const off = bpOff[i], cnt = bpCnt[i], lim = end - i
      for (let s = 0; s < cnt; s++) {
        let L = bpLen[off + s]
        if (L > lim) L = lim
        const dd = bpDist[off + s]
        const cc = ci + dist[DIST_SYM[dd]] + lenC[L]
        if (cc < cost[i + L]) { cost[i + L] = cc; fl[i + L] = L; fd[i + L] = dd }
        if (L === lim) break
      }
      i++
      continue
    }
    if (jump[i] && i + MAX_MATCH <= end) {
      const dd = bpDist[bpOff[i]]
      const c = ci + lenC[MAX_MATCH] + dist[DIST_SYM[dd]]
      const t = i + MAX_MATCH
      if (c < cost[t]) { cost[t] = c; fl[t] = MAX_MATCH; fd[t] = dd }
      i = t
      continue
    }
    let c = ci + lit[d[i]]
    if (c < cost[i + 1]) { cost[i + 1] = c; fl[i + 1] = 1; fd[i + 1] = 0 }
    const off = bpOff[i], cnt = bpCnt[i]
    const lim = end - i
    let lo = 3
    for (let s = 0; s < cnt && lo <= lim; s++) {
      let hi = bpLen[off + s]
      if (hi > lim) hi = lim
      const dd = bpDist[off + s]
      const base = ci + dist[DIST_SYM[dd]]
      for (let L = lo; L <= hi; L++) {
        const cc = base + lenC[L]
        if (cc < cost[i + L]) { cost[i + L] = cc; fl[i + L] = L; fd[i + L] = dd }
      }
      lo = hi + 1
    }
    i++
  }
  // backtrace
  let cnt = 0
  for (let p = end; p > start;) { cnt++; p -= fl[p] }
  let w = cnt
  for (let p = end; p > start;) {
    const L = fl[p]
    w--
    if (L === 1) { outLen[w] = 0; outVal[w] = d[p - 1] } else { outLen[w] = L; outVal[w] = fd[p] }
    p -= L
  }
  return cnt
}

function statsOf(lzLen, lzVal, a, b, llFreq, dFreq) {
  llFreq.fill(0); dFreq.fill(0)
  let extra = 0
  for (let s = a; s < b; s++) {
    const L = lzLen[s]
    if (L === 0) llFreq[lzVal[s]]++
    else {
      llFreq[LEN_SYM[L]]++; extra += LEN_EXTRA[L]
      const ds = DIST_SYM[lzVal[s]]; dFreq[ds]++; extra += DIST_EBITS[ds]
    }
  }
  llFreq[256]++
  return extra
}

function blockBits(lzLen, lzVal, a, b) {
  const llF = new Float64Array(286), dF = new Float64Array(30)
  const extra = statsOf(lzLen, lzVal, a, b, llF, dF)
  return buildBlock(llF, dF, extra).bits
}

// Split symbol range into blocks: greedy recursive best split on a grid.
function splitBlocks(lzLen, lzVal, nsym, maxBlocks) {
  const G = Math.max(64, Math.ceil(nsym / 2048))
  const S = Math.ceil(nsym / G)
  const P = new Float64Array((S + 1) * 316)
  const PE = new Float64Array(S + 1)
  const cur = new Float64Array(316)
  let extra = 0
  for (let k = 0; k < S; k++) {
    const a = k * G, b = Math.min(nsym, a + G)
    for (let s = a; s < b; s++) {
      const L = lzLen[s]
      if (L === 0) cur[lzVal[s]]++
      else {
        cur[LEN_SYM[L]]++; extra += LEN_EXTRA[L]
        const ds = DIST_SYM[lzVal[s]]; cur[286 + ds]++; extra += DIST_EBITS[ds]
      }
    }
    P.set(cur, (k + 1) * 316); PE[k + 1] = extra
  }
  const llF = new Float64Array(286), dF = new Float64Array(30)
  const memo = new Map()
  function cost(a, b) { // grid indices
    const key = a * 65536 + b
    let v = memo.get(key)
    if (v !== undefined) return v
    const oa = a * 316, ob = b * 316
    for (let i = 0; i < 286; i++) llF[i] = P[ob + i] - P[oa + i]
    for (let i = 0; i < 30; i++) dF[i] = P[ob + 286 + i] - P[oa + 286 + i]
    llF[256]++
    v = buildBlock(llF, dF, PE[b] - PE[a]).bits
    memo.set(key, v)
    return v
  }
  const splits = [0, S]
  const queue = [[0, S]]
  while (queue.length && splits.length - 1 < maxBlocks) {
    // pick segment with largest gain
    let bestGain = 0, bestQ = -1, bestK = -1
    for (let q = 0; q < queue.length; q++) {
      const [a, b] = queue[q]
      if (b - a < 2) continue
      if (queue[q].k === undefined) {
        const whole = cost(a, b)
        let lo = a + 1, hi = b - 1
        let bk = -1, bc = Infinity
        // coarse-to-fine search
        let step = Math.max(1, Math.floor((hi - lo) / 16))
        let L = lo, H = hi
        for (;;) {
          for (let k = L; k <= H; k += step) {
            const c = cost(a, k) + cost(k, b)
            if (c < bc) { bc = c; bk = k }
          }
          if (step === 1) break
          L = Math.max(lo, bk - step); H = Math.min(hi, bk + step)
          step = Math.max(1, Math.floor(step / 4))
        }
        queue[q].k = bk; queue[q].gain = whole - bc
      }
      if (queue[q].gain > bestGain) { bestGain = queue[q].gain; bestQ = q; bestK = queue[q].k }
    }
    if (bestQ < 0 || bestGain < 64) break
    const [a, b] = queue[bestQ]
    queue.splice(bestQ, 1, [a, bestK], [bestK, b])
    splits.push(bestK)
  }
  splits.sort((x, y) => x - y)
  return splits.map(k => Math.min(nsym, k * G))
}

function writeBlock(bw, lzLen, lzVal, a, b, final) {
  const llF = new Float64Array(286), dF = new Float64Array(30)
  const extra = statsOf(lzLen, lzVal, a, b, llF, dF)
  const blk = buildBlock(llF, dF, extra)
  const { ll, dl, hlit, hdist, header } = blk
  bw.write(final ? 1 : 0, 1); bw.write(2, 2)
  bw.write(hlit - 257, 5); bw.write(hdist - 1, 5); bw.write(header.hclen - 4, 4)
  for (let i = 0; i < header.hclen; i++) bw.write(header.cl[CL_ORDER[i]], 3)
  const clCodes = canonicalCodes(header.cl, 19)
  for (const s of header.syms) {
    const sym = s & 255, ex = s >>> 8
    bw.write(clCodes[sym], header.cl[sym])
    if (sym === 16) bw.write(ex, 2); else if (sym === 17) bw.write(ex, 3); else if (sym === 18) bw.write(ex, 7)
  }
  const llC = canonicalCodes(ll, 286), dC = canonicalCodes(dl, 30)
  for (let s = a; s < b; s++) {
    const L = lzLen[s]
    if (L === 0) { const v = lzVal[s]; bw.write(llC[v], ll[v]) }
    else {
      const ls = LEN_SYM[L]
      bw.write(llC[ls], ll[ls])
      if (LEN_EXTRA[L]) bw.write(L - LEN_BASE[ls - 257], LEN_EXTRA[L])
      const dd = lzVal[s], ds = DIST_SYM[dd]
      bw.write(dC[ds], dl[ds])
      if (DIST_EBITS[ds]) bw.write(dd - DIST_BASE[ds], DIST_EBITS[ds])
    }
  }
  bw.write(llC[256], ll[256])
  return blk.bits
}

function adler32(d) {
  let a = 1, b = 0
  for (let i = 0; i < d.length;) {
    const e = Math.min(d.length, i + 3800)
    for (; i < e; i++) { a += d[i]; b += a }
    a %= 65521; b %= 65521
  }
  return ((b << 16) | a) >>> 0
}

function zopfliZlib(d, opts) {
  const n = d.length
  const { chain = 64, iterations = 5, maxBlocks = 40, nice = MAX_MATCH } = opts
  const M = findMatches(d, chain, opts.skipLimit)
  if (!costArr || costArr.length < n + 1) {
    costArr = new Float64Array(n + 1); fromLen = new Uint16Array(n + 1); fromDist = new Uint16Array(n + 1)
  }
  const lzLen = new Uint16Array(n), lzVal = new Uint16Array(n)
  // initial parse with fixed costs, then one whole-stream stats pass
  let nsym = parseRange(d, M, 0, n, fixedCosts(), lzLen, lzVal)
  {
    const llF = new Float64Array(286), dF = new Float64Array(30)
    statsOf(lzLen, lzVal, 0, nsym, llF, dF)
    nsym = parseRange(d, M, 0, n, costsFromStats(llF, dF), lzLen, lzVal)
  }
  const symSplits = splitBlocks(lzLen, lzVal, nsym, maxBlocks)
  // byte positions of splits
  const bytePos = new Int32Array(nsym + 1)
  for (let s = 0, p = 0; s < nsym; s++) { bytePos[s] = p; p += lzLen[s] || 1 }
  bytePos[nsym] = n
  const bounds = symSplits.map(s => bytePos[s])
  // optimize each block
  const outLen = new Uint16Array(n), outVal = new Uint16Array(n)
  const tLen = new Uint16Array(n), tVal = new Uint16Array(n)
  const blockStarts = []
  let total = 0
  const llF = new Float64Array(286), dF = new Float64Array(30)
  for (let bi = 0; bi + 1 < bounds.length; bi++) {
    const a = bounds[bi], b = bounds[bi + 1]
    if (a >= b) continue
    // seed stats from the current global parse within this block
    const sa = symSplits[bi], sb = symSplits[bi + 1]
    statsOf(lzLen, lzVal, sa, sb, llF, dF)
    let bestBits = blockBits(lzLen, lzVal, sa, sb), bestCnt = sb - sa
    let bestL = lzLen.slice(sa, sb), bestV = lzVal.slice(sa, sb)
    for (let it = 0; it < iterations; it++) {
      const cnt = parseRange(d, M, a, b, costsFromStats(llF, dF), tLen, tVal)
      const bits = blockBits(tLen, tVal, 0, cnt)
      statsOf(tLen, tVal, 0, cnt, llF, dF)
      if (bits < bestBits) { bestBits = bits; bestCnt = cnt; bestL = tLen.slice(0, cnt); bestV = tVal.slice(0, cnt) }
      else if (it > 1) break
    }
    blockStarts.push(total)
    outLen.set(bestL, total); outVal.set(bestV, total); total += bestCnt
  }
  blockStarts.push(total)
  // optionally re-split the optimized stream
  const resplit = splitBlocks(outLen, outVal, total, maxBlocks)
  const costOf = bs => { let s = 0; for (let k = 0; k + 1 < bs.length; k++) if (bs[k] < bs[k + 1]) s += blockBits(outLen, outVal, bs[k], bs[k + 1]); return s }
  const useBounds = costOf(resplit) < costOf(blockStarts) ? resplit : blockStarts
  if (process.env.ZDEBUG) console.error("blocks", bounds.length - 1, resplit.length - 1, useBounds === resplit ? "resplit" : "first", costOf(resplit) / 8 | 0, costOf(blockStarts) / 8 | 0)
  const bw = new BitWriter(n + (n >> 3) + 1024)
  bw.write(0x78, 8); bw.write(0xda, 8)
  const segs = []
  for (let k = 0; k + 1 < useBounds.length; k++) if (useBounds[k] < useBounds[k + 1]) segs.push([useBounds[k], useBounds[k + 1]])
  for (let k = 0; k < segs.length; k++) writeBlock(bw, outLen, outVal, segs[k][0], segs[k][1], k === segs.length - 1)
  const body = bw.finish()
  const out = Buffer.allocUnsafe(body.length + 4)
  out.set(body, 0)
  out.writeUInt32BE(adler32(d), body.length)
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
    if (finalists.length > 3) finalists.pop()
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
  probe(first, dictionaryRows(first.streams, first.pitch), 6)
  // Rank finalists by a strong zlib pass; the work depends only on bytes.
  for (const candidate of finalists) {
    candidate.z9 = consider(candidate, deflateSync(candidate.stream, { level: 9, memLevel: 9 }))
  }
  const ranked = [...finalists].sort((a, b) => a.z9 - b.z9)
  const tries = ranked[0].stream.length <= 1000000 ? 2 : 1
  for (let t = 0; t < tries && t < ranked.length; t++) {
    const leader = ranked[t]
    const t0 = Date.now()
    const z = zopfliZlib(leader.stream, { chain: 256, iterations: 3 })
    if (inflateSync(z).equals(leader.stream)) consider(leader, z)
    if (process.env.ZDEBUG) console.error('zopfli', t, leader.stream.length, leader.z9, z.length, Date.now() - t0, 'ms')
  }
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

module.exports = { decode, encode, formats, filterStreams, filterCandidates, dictionaryRows, zopfliZlib, findMatches, channels }

// Harness driver (program/v1): /input/<id>/image.png -> /output/<id>/image.png
if (require.main === module) {
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input'
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output'
for (const id of fs.readdirSync(I).sort()) {
  const src = path.join(I, id, 'image.png')
  if (!fs.existsSync(src)) continue
  fs.mkdirSync(path.join(O, id), { recursive: true })
  convert(src, path.join(O, id, 'image.png'))
}
}
