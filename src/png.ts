/** Minimal 8-bit RGB/RGBA non-interlaced PNG crop used for KDE window screenshots. */
import { deflateSync, inflateSync } from 'node:zlib'
import type { Frame } from './state.ts'

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

function crc32(buffer: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'ascii')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

/** Read pixel dimensions from the IHDR chunk without decoding the image. */
export function pngDimensions(data: Buffer): { width: number; height: number } {
  if (data.length < 24 || !data.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image')
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

export interface DecodedPng {
  width: number
  height: number
  /** RGBA pixels, four bytes per pixel. */
  data: Buffer
}

export function decodePng(data: Buffer): DecodedPng {
  if (data.length < 33 || !data.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image')
  let offset = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  const idat: Buffer[] = []
  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset)
    const type = data.toString('ascii', offset + 4, offset + 8)
    const body = data.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      bitDepth = body[8]!
      colorType = body[9]!
      interlace = body[12]!
    } else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
  }
  if (!width || !height) throw new Error('PNG has no dimensions')
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG (bit depth ${bitDepth}, color type ${colorType}, interlace ${interlace})`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  if (raw.length < (stride + 1) * height) throw new Error('Truncated PNG data')
  const pixels = Buffer.alloc(width * height * 4)
  const previous = Buffer.alloc(stride)
  const row = Buffer.alloc(stride)
  let position = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[position++]!
    raw.copy(row, 0, position, position + stride)
    position += stride
    if (filter === 1) {
      for (let i = bpp; i < stride; i++) row[i] = (row[i]! + row[i - bpp]!) & 0xff
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++) row[i] = (row[i]! + previous[i]!) & 0xff
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? row[i - bpp]! : 0
        row[i] = (row[i]! + ((left + previous[i]!) >> 1)) & 0xff
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp]! : 0
        const b = previous[i]!
        const c = i >= bpp ? previous[i - bpp]! : 0
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
        row[i] = (row[i]! + predictor) & 0xff
      }
    } else if (filter !== 0) {
      throw new Error(`Unsupported PNG filter ${filter}`)
    }
    const outRow = y * width * 4
    for (let x = 0; x < width; x++) {
      const si = x * bpp
      const di = outRow + x * 4
      pixels[di] = row[si]!
      pixels[di + 1] = row[si + 1]!
      pixels[di + 2] = row[si + 2]!
      pixels[di + 3] = bpp === 4 ? row[si + 3]! : 255
    }
    row.copy(previous)
  }
  return { width, height, data: pixels }
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

/** Crop the stored PNG to the output-local logical rectangle described by a frame. */
export function cropPng(data: Buffer, frame: Pick<Frame, 'outputWidth' | 'outputHeight' | 'x' | 'y' | 'width' | 'height'>): Buffer {
  const png = decodePng(data)
  if (!(frame.outputWidth > 0) || !(frame.outputHeight > 0)) throw new Error('Missing output size for window crop')
  const sx = png.width / frame.outputWidth
  const sy = png.height / frame.outputHeight
  const x0 = Math.max(0, Math.min(png.width - 1, Math.round(frame.x * sx)))
  const y0 = Math.max(0, Math.min(png.height - 1, Math.round(frame.y * sy)))
  const x1 = Math.max(x0 + 1, Math.min(png.width, Math.round((frame.x + frame.width) * sx)))
  const y1 = Math.max(y0 + 1, Math.min(png.height, Math.round((frame.y + frame.height) * sy)))
  const width = x1 - x0, height = y1 - y0
  if (x0 === 0 && y0 === 0 && width === png.width && height === png.height) return data
  const out = Buffer.alloc(width * height * 4)
  for (let row = 0; row < height; row++) {
    png.data.copy(out, row * width * 4, ((y0 + row) * png.width + x0) * 4, ((y0 + row) * png.width + x0 + width) * 4)
  }
  return encodePng(width, height, out)
}
