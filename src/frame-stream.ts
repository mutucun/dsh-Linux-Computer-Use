/** Latest-frame capture stream with single-flight capture and dropped-tick accounting. */
import type { DesktopQueue } from './commands.ts'

export interface FrameStreamOptions {
  /** Desired interval between completed captures, in milliseconds. */
  intervalMs: number | (() => number)
  /** Per-capture deadline. */
  timeoutMs: number
  /** Only timer-driven captures acquire this queue. Tool calls already hold it. */
  queue?: Pick<DesktopQueue, 'busy' | 'run'>
  /** Revoke the last observation when the stream is no longer usable. */
  discard?: () => void
}

/**
 * Continuously refreshes one latest value without queueing stale ticks.
 *
 * A tick that arrives while a capture is in flight is dropped (`dropped`), so a slow
 * compositor cannot build an unbounded backlog. `pause()` waits for the current
 * capture to settle and postpones the next tick while a caller performs an action.
 */
export class FrameStream<T> {
  private timer: ReturnType<typeof setTimeout> | undefined
  private inFlight: Promise<T> | undefined
  private readonly lifetime = new AbortController()
  private paused = false
  private frame: T | undefined
  private failure: unknown
  private wakePending = false
  private lastAttempt = 0
  eventWakeups = 0
  captures = 0
  dropped = 0
  missed = false
  lastCaptureMs = 0

  constructor(private readonly capture: (signal: AbortSignal, previous?: T, background?: boolean) => Promise<T>, private readonly options: FrameStreamOptions) {}

  get latest(): T | undefined { return this.frame }
  get error(): unknown { return this.failure }
  get isStopped(): boolean { return this.lifetime.signal.aborted }
  get signal(): AbortSignal { return this.lifetime.signal }
  get intervalMs(): number {
    const { intervalMs } = this.options
    return typeof intervalMs === 'number' ? intervalMs : intervalMs()
  }

  /** Capture the first frame, then keep the latest frame refreshed. */
  async start(signal: AbortSignal): Promise<T> {
    const frame = await this.refresh(signal)
    this.schedule()
    return frame
  }

  private schedule(): void {
    if (this.isStopped || this.paused) return
    clearTimeout(this.timer)
    // Bound event traffic even if the queue is busy or a change arrives mid-capture.
    const delay = this.wakePending ? Math.min(this.intervalMs, Math.max(0, 125 - (Date.now() - this.lastAttempt))) : this.intervalMs
    this.timer = setTimeout(() => { void this.tick() }, delay)
    this.timer.unref?.()
  }

  /** Make foreground validation mandatory immediately. Coalesce background work. */
  wake(): void {
    if (this.isStopped || this.wakePending) return
    this.missed = true
    this.wakePending = true
    if (this.paused || this.inFlight) return
    this.schedule()
  }

  private async tick(): Promise<void> {
    if (this.isStopped || this.paused) return
    const { queue, timeoutMs } = this.options
    if (this.inFlight || queue?.busy) {
      this.dropped++
      this.missed = true
      this.lastAttempt = Date.now()
      this.wakePending = false
      this.schedule()
      return
    }
    if (this.wakePending) this.eventWakeups++
    try {
      const refresh = (signal: AbortSignal) => this.refresh(signal, this.frame, true)
      if (queue) await queue.run(this.lifetime.signal, refresh, timeoutMs)
      else await refresh(AbortSignal.timeout(timeoutMs))
    } catch (error) {
      if (this.error === undefined) this.invalidate(error)
    } finally {
      this.schedule()
    }
  }

  invalidate(error: unknown): void {
    this.frame = undefined
    this.failure = error ?? new Error('Live frame unavailable')
    this.options.discard?.()
  }

  /** Capture now unless a scheduled capture is already in flight. */
  async refresh(signal: AbortSignal, previous?: T, background = false): Promise<T> {
    const combined = AbortSignal.any([this.lifetime.signal, signal])
    combined.throwIfAborted()
    if (this.inFlight) return this.inFlight
    this.wakePending = false
    const start = performance.now()
    try {
      this.inFlight = this.capture(combined, previous, background)
      const frame = await this.inFlight
      combined.throwIfAborted()
      // An idle probe returns the exact prior object. It grants no new frame or freshness.
      if (background && previous !== undefined && frame === previous) return frame
      this.frame = frame
      this.missed = this.wakePending
      this.lastCaptureMs = Math.round(performance.now() - start)
      this.captures++
      this.failure = undefined
      return this.frame
    } catch (error) {
      this.invalidate(error)
      throw error
    } finally {
      this.lastAttempt = Date.now()
      this.inFlight = undefined
    }
  }

  /** Stop scheduling and wait for an in-flight capture to settle. */
  async pause(): Promise<void> {
    this.paused = true
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    await this.inFlight
  }

  resume(): void {
    if (this.isStopped) return
    this.paused = false
    this.schedule()
  }

  stop(): void {
    this.lifetime.abort(new Error('Live stream stopped'))
    this.invalidate(this.lifetime.signal.reason)
    this.paused = true
    this.wakePending = false
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
  }
}
