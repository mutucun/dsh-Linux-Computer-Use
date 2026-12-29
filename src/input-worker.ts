/** Persistent, sequential Wayland input helper. A transport failure never retries an input. */
import { dirname, join } from 'node:path'
import type { LocalCommands } from './commands.ts'
import type { Config } from './config.ts'
import { countTransport, helperPath, makeHelper, type DisposableHelper } from './helper.ts'

const script = join(dirname(helperPath), 'input_worker.py')

/** Startup failed before any request was sent; the caller may use the one-shot helper. */
export class InputWorkerUnavailable extends Error {}

export class InputWorker {
  private child?: ReturnType<LocalCommands['pipe']>
  private readyPromise?: Promise<void>
  private resolveReady?: () => void
  private rejectReady?: (error: unknown) => void
  private pending?: { id: number; ack: 'matched' | 'dispatched' | 'prepared'; resolve: (value: unknown) => void; reject: (error: unknown) => void }
  private sequence = 0
  private buffer = ''
  private disposed = false
  private busy = false
  private idle?: NodeJS.Timeout
  private startupCleanup?: () => void
  private closing?: Promise<void>
  private closeError?: Error

  constructor(private readonly commands: Pick<LocalCommands, 'pipe'>, private readonly python: string, private readonly config: Config) {}

  private start(signal: AbortSignal): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    this.sequence = 0
    this.buffer = ''
    countTransport('inputWorkerStarts')
    const child = this.child = this.commands.pipe([this.python, '-u', script])
    const ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.readyPromise = ready
    // A retired process may emit exit, buffered output or EPIPE after its replacement starts.
    const failed = (error: unknown) => { if (child === this.child) this.fail(error) }
    const timeout = Math.min(1_500, this.config.commandTimeoutMs)
    const timer = setTimeout(() => failed(new InputWorkerUnavailable('Wayland input worker startup timed out')), timeout)
    timer.unref()
    const abort = () => failed(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    this.startupCleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      delete this.startupCleanup
    }
    child.stdin?.on('error', failed)
    child.stdout?.on('error', failed).on('end', () => failed(new InputWorkerUnavailable('Wayland input worker disconnected')))
      .on('data', (chunk: Buffer) => { if (child === this.child) this.receive(chunk) })
    void child.done.then(() => failed(new InputWorkerUnavailable('Wayland input worker exited')), failed)
    if (!child.stdin || !child.stdout) failed(new InputWorkerUnavailable('Wayland input worker pipes unavailable'))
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
        if (reply?.ready !== 1 || Object.keys(reply).length !== 1) return this.fail(new InputWorkerUnavailable('Wayland input worker handshake failed'))
        this.resolveReady()
        delete this.resolveReady
        delete this.rejectReady
        this.startupCleanup?.()
        continue
      }
      const pending = this.pending
      if (!pending) return this.fail(new Error('Unsolicited Wayland input worker reply'))
      // Python ends the channel on error. Only its terminal errors may omit id.
      if (reply?.error !== undefined && (reply.id === undefined || reply.id === pending.id)) {
        const error = new Error(reply.error === 'identity' ? 'Wayland display identity changed; observe again' : 'Wayland input worker failed')
        delete this.pending
        pending.reject(error)
        return this.fail(error)
      }
      if (reply?.id !== pending.id || Object.keys(reply).length !== 2 ||
          (pending.ack === 'prepared' ? typeof reply.prepared !== 'boolean' : reply[pending.ack] !== true)) {
        return this.fail(new Error('Mismatched Wayland input worker reply'))
      }
      delete this.pending
      pending.resolve(reply)
    }
  }

  private fail(error: unknown, graceful = false): void {
    const child = this.child
    if (!child) return
    delete this.child
    if (this.idle) { clearTimeout(this.idle); delete this.idle }
    this.startupCleanup?.()
    const failure = this.pending ? new Error('Wayland input worker failed during a request', { cause: error }) : error
    this.rejectReady?.(failure)
    delete this.resolveReady
    delete this.rejectReady
    delete this.readyPromise
    this.pending?.reject(failure)
    delete this.pending
    this.buffer = ''
    this.closing = this.retire(child, graceful).catch(cause => {
      this.closeError = new Error('Cannot confirm Wayland input worker exit', { cause })
    })
  }

  private async retire(child: ReturnType<LocalCommands['pipe']>, graceful: boolean) {
    if (graceful) {
      child.stdin?.end()
      if (await child.waitForExit(AbortSignal.timeout(1_000))) return
    }
    child.terminate()
    await child.waitForExit()
  }

  private async join() {
    await this.closing
    if (this.closeError) throw this.closeError
  }

  async call(request: object, signal: AbortSignal): Promise<unknown> {
    if (this.busy) throw new Error('Concurrent Wayland input requests are not supported')
    this.busy = true
    try {
      if (this.closing) await this.join()
      signal.throwIfAborted()
      if (this.disposed) throw new Error('Wayland input worker closed')
      clearTimeout(this.idle)
      delete this.idle
      try { await this.start(signal) }
      catch (error) {
        await this.join()
        signal.throwIfAborted()
        if (this.disposed) throw new Error('Wayland input worker closed')
        throw error instanceof InputWorkerUnavailable ? error : new InputWorkerUnavailable('Wayland input worker unavailable', { cause: error })
      }
      if (this.disposed) throw new Error('Wayland input worker closed')
      if (!this.child?.stdin) throw new InputWorkerUnavailable('Wayland input worker unavailable')
      try { return await this.send(request, signal) }
      finally { if (this.child) this.armIdle() }
    } finally { this.busy = false }
  }

  private async send(request: object, signal: AbortSignal) {
    signal.throwIfAborted()
    const operation = 'operation' in request ? request.operation : undefined
    if (operation !== 'check' && this.config.readOnly.get()) throw new Error('Desktop is read-only')
    const id = ++this.sequence
    return await new Promise<unknown>((resolve, reject) => {
      const abort = () => this.fail(signal.reason instanceof Error ? signal.reason : new Error('Wayland input cancelled'))
      const done = () => {
        signal.removeEventListener('abort', abort)
        if (this.pending?.id === id) delete this.pending
      }
      const pending = {
        id,
        ack: operation === 'check' ? 'matched' as const : operation === 'prepare_keyboard' ? 'prepared' as const : 'dispatched' as const,
        resolve: (value: unknown) => { done(); resolve(value) },
        reject: (error: unknown) => { done(); reject(error) },
      }
      this.pending = pending
      signal.addEventListener('abort', abort, { once: true })
      try { this.child!.stdin!.write(JSON.stringify({ ...request, id }) + '\n') }
      catch (error) { this.fail(error) }
    })
  }

  private armIdle(): void {
    const idle = this.idle = setTimeout(() => {
      if (this.idle === idle && !this.busy) this.fail(new Error('Wayland input worker idle'), true)
    }, 30_000)
    idle.unref()
  }

  async close(): Promise<void> {
    this.disposed = true
    this.fail(new Error('Wayland input worker closed'), !this.busy)
    await this.join()
  }
}

/** Use the persistent worker for pointer/check calls, falling back only before a request is sent. */
export function makeInputHelper(commands: LocalCommands, python: string, config: Config): DisposableHelper {
  const base = makeHelper(commands, python)
  const worker = new InputWorker(commands, python, config)
  const helper = (async (request: object, signal: AbortSignal) => {
    const operation = (request as { operation?: unknown }).operation
    if (operation !== 'check' && operation !== 'pointer' && operation !== 'prepare_keyboard' && operation !== 'keyboard') return base(request, signal)
    try { return await worker.call(request, signal) }
    catch (error) {
      if (!(error instanceof InputWorkerUnavailable) || signal.aborted) throw error
      if (operation === 'keyboard') throw error
      if (operation === 'prepare_keyboard') return { prepared: false }
      if (operation === 'pointer' && config.readOnly.get()) throw new Error('Desktop is read-only')
      countTransport('fallbackCount')
      return base(request, signal)
    }
  }) as DisposableHelper
  helper.dispose = () => worker.close()
  return helper
}
