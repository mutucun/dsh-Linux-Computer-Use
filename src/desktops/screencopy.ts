/** Bounded, one-request-at-a-time binary channel to the local Wayland worker. */
import { fileURLToPath } from 'node:url'
import type { LocalCommands } from '../commands.ts'
import type { Frame } from '../state.ts'
import type { CaptureHint } from '../desktop.ts'

const script = fileURLToPath(new URL('../../helper/screencopy.py', import.meta.url))
const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const trailer = Buffer.from('0000000049454e44ae426082', 'hex')

/** A transport or protocol limitation. Identity, cancellation and size errors never retry. */
export class CaptureUnavailable extends Error {}

export interface CaptureResult {
  png?: Buffer
  unchanged?: boolean
  idle?: boolean
  rawDigest?: string
  captureMs?: number
  encodeMs?: number
  bufferReused?: boolean
}

export class ScreencopyWorker {
  private readonly child: ReturnType<LocalCommands['pipe']>
  private pending?: { receive: (bytes: Buffer) => void; reject: (error: unknown) => void; partial: boolean }
  private ended = false

  constructor(commands: Pick<LocalCommands, 'pipe'>, python: string, private readonly limit: number) {
    const child = this.child = commands.pipe([python, '-u', script])
    const failed = () => this.fail(this.pending?.partial ? new Error('Truncated Wayland frame') : new CaptureUnavailable('Wayland worker disconnected'))
    child.stdin?.on('error', failed)
    child.stdout?.on('error', failed).on('end', failed).on('data', (chunk: Buffer) => {
      if (!this.pending) { this.fail(new Error('Unsolicited Wayland response')); return }
      this.pending.partial = true
      try { this.pending.receive(chunk) } catch (error) { this.fail(error) }
    })
    void child.done.then(failed, failed)
  }

  private fail(error: unknown) {
    if (this.ended) return
    this.ended = true
    this.pending?.reject(error)
    this.child.terminate()
  }

  async capture(frame: Frame, signal: AbortSignal, hint?: CaptureHint): Promise<CaptureResult> {
    signal.throwIfAborted()
    const stdin = this.child.stdin
    if (this.ended || !stdin || !this.child.stdout) throw new CaptureUnavailable('Wayland worker unavailable')
    if (this.pending) throw new Error('Concurrent Wayland captures are not supported')
    const { output, area, x, y, width, height, outputWidth, outputHeight, scale, transform } = frame
    // capture_output_region always takes unmodified logical coordinates.
    const request = { output, area, x, y, width, height, outputWidth, outputHeight, scale, maxBytes: this.limit,
      ...(transform === 'Normal' ? {} : { transform }),
      ...(hint?.live ? { live: true } : {}),
      ...(hint?.previous ? { previous: hint.previous } : {}),
      ...(hint?.damage ? { damage: true } : {}) }
    const abort = () => this.fail(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise<CaptureResult>((resolve, reject) => {
        let header = ''
        let parsedHeader: Record<string, unknown> | undefined
        let payload: Buffer | undefined
        let offset = 0
        const receive = (chunk: Buffer) => {
          if (!payload) {
            const newline = chunk.indexOf(10)
            const length = newline === -1 ? chunk.length : newline
            if (header.length + length > 256) throw new Error('Invalid Wayland header length')
            header += chunk.toString('latin1', 0, length)
            if (newline === -1) return
            let reply
            try { reply = JSON.parse(header) } catch { throw new Error('Invalid Wayland frame header') }
            if (!reply || typeof reply !== 'object') throw new Error('Invalid Wayland frame header')
            parsedHeader = reply as Record<string, unknown>
            if (reply?.error === 'identity') throw new Error('Wayland display identity changed; observe again')
            if (reply?.error === 'limit') throw new Error('Wayland frame exceeds maxImageBytes or memory limit')
            if (reply?.error === 'unsupported' || reply?.error === 'failed') throw new CaptureUnavailable(`Wayland capture ${reply.error}`)
            if (reply?.error) throw new Error('Invalid Wayland frame length')
            const rest = chunk.subarray(newline + 1)
            if (reply?.unchanged === true || reply?.idle === true) {
              if (rest.length) throw new Error('Extra bytes after Wayland frame')
              delete this.pending
              resolve({ unchanged: parsedHeader.unchanged === true, idle: parsedHeader.idle === true,
                ...(typeof parsedHeader.rawDigest === 'string' ? { rawDigest: parsedHeader.rawDigest } : {}),
                ...(typeof parsedHeader.captureMs === 'number' && Number.isFinite(parsedHeader.captureMs) ? { captureMs: parsedHeader.captureMs } : {}),
                ...(typeof parsedHeader.encodeMs === 'number' && Number.isFinite(parsedHeader.encodeMs) ? { encodeMs: parsedHeader.encodeMs } : {}),
                ...(parsedHeader.bufferReused === true ? { bufferReused: true } : {}) })
              return
            }
            if (!Number.isSafeInteger(reply?.bytes) || reply.bytes < 45) throw new Error('Invalid Wayland frame length')
            if (reply.bytes > Math.min(this.limit, 128 * 1024 * 1024)) throw new Error('Wayland frame exceeds maxImageBytes or memory limit')
            payload = Buffer.alloc(reply.bytes)
            chunk = rest
          }
          if (chunk.length > payload.length - offset) throw new Error('Extra bytes after Wayland frame')
          offset += chunk.copy(payload, offset)
          if (offset !== payload.length) return
          if (!payload.subarray(0, 8).equals(signature) || payload.toString('ascii', 12, 16) !== 'IHDR'
              || payload.readUInt32BE(16) !== width || payload.readUInt32BE(20) !== height
              || !payload.subarray(-12).equals(trailer)) throw new Error('Invalid Wayland PNG or dimensions')
          delete this.pending
          resolve({ png: payload,
            ...(typeof parsedHeader?.rawDigest === 'string' ? { rawDigest: parsedHeader.rawDigest } : {}),
            ...(typeof parsedHeader?.captureMs === 'number' && Number.isFinite(parsedHeader.captureMs) ? { captureMs: parsedHeader.captureMs } : {}),
            ...(typeof parsedHeader?.encodeMs === 'number' && Number.isFinite(parsedHeader.encodeMs) ? { encodeMs: parsedHeader.encodeMs } : {}),
            ...(parsedHeader?.bufferReused === true ? { bufferReused: true } : {}) })
        }
        this.pending = { receive, reject, partial: false }
        stdin.write(JSON.stringify(request) + '\n')
      })
    } finally {
      delete this.pending
      signal.removeEventListener('abort', abort)
    }
  }

  async close() {
    if (this.pending) this.fail(new Error('Wayland worker closed'))
    if (!this.ended) this.child.stdin?.end()
    if (!await this.child.waitForExit(AbortSignal.timeout(1_000))) {
      this.child.terminate()
      await this.child.waitForExit()
    }
  }
}
