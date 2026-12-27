/** Persistent, sequential Wayland input helper. A transport failure never retries an input. */
import { fileURLToPath } from 'node:url'
import type { LocalCommands } from './commands.ts'
import type { Config } from './config.ts'
import { makeHelper, type DisposableHelper } from './helper.ts'

const script = fileURLToPath(new URL('../../helper/input_worker.py', import.meta.url))

/** Startup failed before any request was sent; the caller may use the one-shot helper. */
export class InputWorkerUnavailable extends Error {}

export class InputWorker {
  private child?: ReturnType<LocalCommands['pipe']>
  private readyPromise?: Promise<void>
  private resolveReady?: () => void
  private rejectReady?: (error: unknown) => void
  private pending?: { id: number; resolve: (value: unknown) => void; reject: (error: unknown) => void }
  private sequence = 0
  private buffer = ''
  private ended = true
  private idle?: NodeJS.Timeout
  private startupCleanup?: () => void
  private closing?: Promise<void>

  constructor(private readonly commands: Pick<LocalCommands, 'pipe'>, private readonly python: string, private readonly config: Config) {}

  private start(signal: AbortSignal): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    this.ended = false
    this.sequence = 0
    this.buffer = ''
    const child = this.child = this.commands.pipe([this.python, '-u', script])
    const failed = (error: unknown) => this.fail(error)
    child.stdin?.on('error', failed)
    child.stdout?.on('error', failed).on('end', () => failed(new InputWorkerUnavailable('Wayland input worker disconnected'))).on('data', (chunk: Buffer) => this.receive(chunk))
    void child.done.then(() => failed(new InputWorkerUnavailable('Wayland input worker exited')), failed)
    const ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.readyPromise = ready
    const timeout = Math.min(1_500, this.config.commandTimeoutMs)
    const timer = setTimeout(() => this.fail(new InputWorkerUnavailable('Wayland input worker startup timed out')), timeout)
    timer.unref()
    const abort = () => this.fail(new InputWorkerUnavailable('Wayland input worker startup cancelled'))
    signal.addEventListener('abort', abort, { once: true })
    this.startupCleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      delete this.startupCleanup
    }
    ready.then(() => this.startupCleanup?.(), () => this.startupCleanup?.())
    return ready
  }

  private receive(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    if (Buffer.byteLength(this.buffer) > 65_536) return this.fail(new Error('Invalid Wayland input worker reply'))
    let end: number
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 1)
      let reply: Record<string, unknown>
      try { reply = JSON.parse(line) as Record<string, unknown> }
      catch { return this.fail(new Error('Invalid Wayland input worker reply')) }
      if (this.resolveReady) {
        if (reply?.ready !== 1) return this.fail(new InputWorkerUnavailable('Wayland input worker handshake failed'))
        this.resolveReady()
        delete this.resolveReady
        delete this.rejectReady
        this.startupCleanup?.()
        continue
      }
      const pending = this.pending
      if (!pending) return this.fail(new Error('Unsolicited Wayland input worker reply'))
      if (reply?.id !== pending.id) return this.fail(new Error('Mismatched Wayland input worker reply'))
      delete this.pending
      if (reply.error === 'identity') pending.reject(new Error('Wayland display identity changed; observe again'))
      else if (reply.error !== undefined) pending.reject(new Error(`Wayland input worker ${String(reply.error)}`))
      else pending.resolve(reply)
    }
  }

  private fail(error: unknown): void {
    if (this.ended) return
    this.ended = true
    if (this.idle) { clearTimeout(this.idle); delete this.idle }
    this.startupCleanup?.()
    const failure = this.pending ? new Error('Wayland input worker failed during a request', { cause: error }) : error
    this.rejectReady?.(failure)
    delete this.resolveReady
    delete this.rejectReady
    delete this.readyPromise
    this.pending?.reject(failure)
    delete this.pending
    const child = this.child
    delete this.child
    child?.terminate()
  }

  async call(request: object, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    if (this.pending) throw new Error('Concurrent Wayland input requests are not supported')
    try { await this.start(signal) }
    catch (error) {
      await this.close()
      throw error instanceof InputWorkerUnavailable ? error : new InputWorkerUnavailable('Wayland input worker unavailable', { cause: error })
    }
    signal.throwIfAborted()
    if (this.ended || !this.child?.stdin) {
      await this.close()
      throw new InputWorkerUnavailable('Wayland input worker unavailable')
    }
    const id = ++this.sequence
    return await new Promise<unknown>((resolve, reject) => {
      const abort = () => this.fail(signal.reason instanceof Error ? signal.reason : new Error('Wayland input cancelled'))
      const done = () => {
        signal.removeEventListener('abort', abort)
        if (this.pending?.id === id) delete this.pending
      }
      const pending = {
        id,
        resolve: (value: unknown) => { done(); this.armIdle(); resolve(value) },
        reject: (error: unknown) => { done(); reject(error) },
      }
      this.pending = pending
      signal.addEventListener('abort', abort, { once: true })
      try { this.child!.stdin!.write(JSON.stringify({ ...request, id }) + '\n') }
      catch (error) { this.fail(error); pending.reject(error) }
    })
  }

  private armIdle(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(() => { void this.close().catch(() => undefined) }, 30_000)
    this.idle.unref()
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      this.ended = true
      if (this.idle) { clearTimeout(this.idle); delete this.idle }
      this.startupCleanup?.()
      const error = new InputWorkerUnavailable('Wayland input worker closed')
      this.rejectReady?.(error)
      delete this.resolveReady
      delete this.rejectReady
      delete this.readyPromise
      this.pending?.reject(new Error('Wayland input worker closed'))
      delete this.pending
      const child = this.child
      delete this.child
      this.buffer = ''
      if (!child) return
      if (!child.stdin?.writableEnded) child.stdin?.end()
      if (!await child.waitForExit(AbortSignal.timeout(1_000))) {
        child.terminate()
        await child.waitForExit()
      }
    })()
    try { await this.closing } finally { delete this.closing }
  }
}

/** Use the persistent worker for pointer/check calls, falling back only before a request is sent. */
export function makeInputHelper(commands: LocalCommands, python: string, config: Config): DisposableHelper {
  const base = makeHelper(commands, python)
  const worker = new InputWorker(commands, python, config)
  const helper = (async (request: object, signal: AbortSignal) => {
    const operation = (request as { operation?: unknown }).operation
    if (operation !== 'check' && operation !== 'pointer') return base(request, signal)
    try { return await worker.call(request, signal) }
    catch (error) {
      if (error instanceof InputWorkerUnavailable && !signal.aborted) return base(request, signal)
      throw error
    }
  }) as DisposableHelper
  helper.dispose = () => worker.close()
  return helper
}
