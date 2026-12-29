/** Bounded, one-request-at-a-time binary channel to the local Wayland worker. */
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { LocalCommands } from '../commands.ts'
import type { Frame } from '../state.ts'
import type { CaptureHint, CaptureMetadata } from '../desktop.ts'

const script = fileURLToPath(new URL('../../helper/screencopy.py', import.meta.url))
const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const trailer = Buffer.from('0000000049454e44ae426082', 'hex')

/** A transport or protocol limitation. Identity, cancellation and size errors never retry. */
export class CaptureUnavailable extends Error {}

export interface CaptureResult extends CaptureMetadata {
  png?: Buffer
  unchanged?: boolean
  idle?: boolean
  guard?: true
}

const digest = z.string().length(64).regex(/^[0-9a-f]+$/)
const duration = z.number().int().nonnegative()
const timings = { captureMs: duration.optional(), bufferReused: z.boolean().optional() }
const headerSchema = z.union([
  z.strictObject({ error: z.enum(['identity', 'limit', 'unsupported', 'failed']) }),
  z.strictObject({ bytes: z.number().int().min(45), rawDigest: digest.optional(), changeMask: z.number().int().min(1).max(65535).optional(),
    ...timings, encodeMs: duration.optional() }),
  z.strictObject({ unchanged: z.literal(true), rawDigest: digest, ...timings, encodeMs: z.literal(0).optional() }),
  z.strictObject({ idle: z.literal(true), ...timings, encodeMs: z.literal(0).optional() }),
  z.strictObject({ guard: z.literal(true), width: z.number().int().positive(), height: z.number().int().positive(),
    ...timings, captureMs: duration, encodeMs: z.literal(0) }),
])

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
    if (hint?.compare !== undefined && (!hint.live || hint.previous || hint.damage || hint.guard || !digest.safeParse(hint.compare).success)) {
      throw new Error('Invalid Wayland foreground comparison')
    }
    if (hint?.guard && (!hint.live || hint.previous || hint.damage)) throw new Error('Invalid Wayland guard options')
    const { output, area, x, y, width, height, outputWidth, outputHeight, scale, transform } = frame
    // capture_output_region always takes unmodified logical coordinates.
    const request = { output, area: frame.region ? 'window' : area, x, y, width, height, outputWidth, outputHeight, scale, maxBytes: this.limit,
      ...(transform === 'Normal' ? {} : { transform }),
      ...(hint?.live ? { live: true } : {}),
      ...(hint?.guard ? { guard: true } : {}),
      ...(hint?.previous ? { previous: hint.previous } : {}),
      ...(hint?.compare ? { compare: hint.compare } : {}),
      ...(hint?.trackChanges ? { trackChanges: true } : {}),
      ...(hint?.damage ? { damage: true } : {}) }
    const abort = () => this.fail(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await new Promise<CaptureResult>((resolve, reject) => {
        let header = ''
        let meta: CaptureMetadata = {}
        let payload: Buffer | undefined
        let offset = 0
        const receive = (chunk: Buffer) => {
          if (!payload) {
            const newline = chunk.indexOf(10)
            const length = newline === -1 ? chunk.length : newline
            if (header.length + length > 256) throw new Error('Invalid Wayland header length')
            header += chunk.toString('latin1', 0, length)
            if (newline === -1) return
            let fields: unknown
            try { fields = JSON.parse(header) } catch { throw new Error('Invalid Wayland frame header') }
            const parsed = headerSchema.safeParse(fields)
            if (!parsed.success) throw new Error('Invalid Wayland frame header or length')
            const reply = parsed.data
            const rest = chunk.subarray(newline + 1)
            if (!('bytes' in reply) && rest.length) throw new Error('Extra bytes after Wayland frame')
            if ('error' in reply) {
              if (reply.error === 'identity') throw new Error('Wayland display identity changed; observe again')
              if (reply.error === 'limit') throw new Error('Wayland frame exceeds maxImageBytes or memory limit')
              throw new CaptureUnavailable(`Wayland capture ${reply.error}`)
            }
            if ('changeMask' in reply && (!hint?.trackChanges || !(hint.previous || hint.compare) || !reply.rawDigest)) {
              throw new Error('Mismatched Wayland change map')
            }
            meta = {
              ...('changeMask' in reply && reply.changeMask ? { changeMask: reply.changeMask } : {}),
              ...('rawDigest' in reply && reply.rawDigest ? { rawDigest: reply.rawDigest } : {}),
              ...(reply.captureMs !== undefined ? { captureMs: reply.captureMs } : {}),
              ...(reply.encodeMs !== undefined ? { encodeMs: reply.encodeMs } : {}),
              ...(reply.bufferReused !== undefined ? { bufferReused: reply.bufferReused } : {}),
            }
            if ('guard' in reply) {
              if (!hint?.guard || reply.width !== width || reply.height !== height) throw new Error('Mismatched Wayland guard')
              delete this.pending
              resolve({ guard: true, ...meta })
              return
            }
            if (hint?.guard) throw new Error('Missing Wayland guard')
            if (!('bytes' in reply)) {
              const expected = hint?.compare ?? hint?.previous
              if (!hint?.live || !expected || ('idle' in reply ? !hint.damage : reply.rawDigest !== expected)) {
                throw new Error('Mismatched Wayland change reply')
              }
              delete this.pending
              resolve('idle' in reply ? { idle: true, ...meta } : { unchanged: true, ...meta })
              return
            }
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
          resolve({ png: payload, ...meta })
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
