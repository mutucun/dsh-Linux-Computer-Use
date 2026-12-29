/** Latest-frame desktop sessions for low-latency Computer Use loops. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { DesktopBackend, LiveCapture, SnapshotId } from './backend.ts'
import { FrameStream } from './frame-stream.ts'
import { liveOperations, TransportCounts } from './helper.ts'
import { checkInput, Input } from './input.ts'
import type { Region } from './state.ts'

export const LiveSessionId = z.string().uuid().brand<'LinuxLiveSessionId'>()
export const LiveFrameId = z.string().uuid().brand<'LinuxLiveFrameId'>()
export const LiveActions = z.array(Input).min(1).max(16)
export type LiveAction = z.infer<typeof Input>

interface BatchProgress {
  failedStep: number
  total: number
  dispatched: number
  phase: 'preflight' | 'dispatch' | 'refresh'
}

/** Tool hosts preserve the message even when they do not expose error properties. */
class BatchError extends Error {
  constructor(readonly progress: BatchProgress, cause: unknown) {
    const { failedStep, total, dispatched, phase } = progress
    const hint = phase === 'preflight' ? 'Correct the batch before retrying.'
      : `${phase === 'dispatch' ? 'The current input may have taken effect. ' : ''}Observe a fresh frame before continuing. Do not replay the batch.`
    super(`Batch step ${failedStep}/${total} (${phase}), ${dispatched} dispatches acknowledged. ${hint} ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

export interface LiveFrameResult {
  data: {
    sessionId: string
    frameId: string
    snapshotId: z.infer<typeof SnapshotId>
    windowId: number
    area: 'window' | 'output'
    region?: Region
    changedRegions?: Region[]
    output: string
    width: number
    height: number
    coordinates: 'stored-image-pixels'
    capturedAt: number
  }
  image: ImageAttachmentRef
}

export interface LiveSessionLimits {
  /** Maximum live sessions held by this backend. */
  maxSessions?: number
  /** Maximum live sessions per Agent owner. */
  maxSessionsPerOwner?: number
  /** Sliding-window limits for starts and action batches. */
  maxSessionStartsPerMinute?: number
  maxActionBatchesPerMinute?: number
  actionWindowMs?: number
  /** Clock injection for deterministic rate-limit tests. */
  now?: () => number
}

export interface FrameTimings {
  captureMs: number | null
  encodeMs: number | null
  attachmentMs: number
  ipcMs: number
}

interface BatchTimings {
  batchMs: number
  batchQueueMs: number
  batchDispatchMs: number
  batchRefreshMs: number
  batchSize: number
  batchDispatched: number
  batchStatus: 'completed' | 'failed'
}

export interface LiveSessionStats extends TransportCounts, FrameTimings, Partial<BatchTimings> {
  eventWakeups: number
  frames: number
  intermediateFrames: number
  droppedFrames: number
  actions: number
  frameAgeMs: number | null
  lastCaptureMs: number
  intervalMs: number
  attachmentSaves: number
  lastBatchFailure?: BatchProgress
  transport?: { capture: string; inventory: string }
}

type Session = {
  id: z.infer<typeof LiveSessionId>
  owner: object | undefined
  capture: LiveCapture
  stream: FrameStream<LiveFrameResult>
  expiresAt: number
  idle?: NodeJS.Timeout
  unwatch?: () => void
  batch?: BatchTimings
  actions: number
  intermediateFrames: number
  lastBatchFailure?: BatchProgress
  stopped: boolean
}

/** Owns a bounded latest-frame session. Every action consumes the current stream frame token. */
export class LiveSessionManager {
  private readonly sessions = new Map<z.infer<typeof LiveSessionId>, Session>()
  private disposed = false
  // Keep rate limits across stops without retaining Agents after their lifetime.
  private readonly anonymous = {}
  private readonly starts = new WeakMap<object, number[]>()
  private readonly batches = new WeakMap<object, number[]>()
  private readonly maxSessions: number
  private readonly maxSessionsPerOwner: number
  private readonly maxSessionStartsPerMinute: number
  private readonly maxActionBatchesPerMinute: number
  private readonly actionWindowMs: number
  private readonly now: () => number

  constructor(private readonly backend: DesktopBackend, private readonly ttlMs = 30_000, private readonly fps = 2,
    limits: LiveSessionLimits = {}) {
    this.maxSessions = limits.maxSessions ?? 8
    this.maxSessionsPerOwner = limits.maxSessionsPerOwner ?? 4
    this.maxSessionStartsPerMinute = limits.maxSessionStartsPerMinute ?? 10
    this.maxActionBatchesPerMinute = limits.maxActionBatchesPerMinute ?? 120
    this.actionWindowMs = limits.actionWindowMs ?? 60_000
    this.now = limits.now ?? (() => Date.now())
  }

  async start(windowId: number, area: 'window' | 'output', owner: object | undefined, signal: AbortSignal, region?: Region, trackChanges = false) {
    if (this.disposed) throw new Error('Live session manager unloaded')
    // Timers may be delayed by a busy event loop. Never count expired slots.
    for (const session of this.sessions.values()) if (session.expiresAt <= this.now()) this.stopSession(session)
    if (this.sessions.size >= this.maxSessions) throw new Error('Too many live desktop sessions')
    const ownerCount = [...this.sessions.values()].filter(session => session.owner === owner).length
    if (ownerCount >= this.maxSessionsPerOwner) throw new Error('Too many live desktop sessions for this Agent')
    this.checkRate(this.starts, owner, this.maxSessionStartsPerMinute, 'Live session start rate limit exceeded')
    const id = LiveSessionId.parse(randomUUID())
    const config = this.backend.configForLive
    const base = Math.max(50, Math.round(1000 / this.fps))
    const maxAge = config.liveMaxFrameAgeMs ?? 1_500
    const adaptive = config.liveAdaptiveRefresh !== false && config.snapshotTtlMs >= base * 2
    let stable = 0
    let interval = base
    const adjust = (unchanged: boolean, hadFrame: boolean) => {
      if (!adaptive) return
      stable = unchanged ? stable + 1 : 0
      interval = stable >= 3 ? Math.min(2_000, config.snapshotTtlMs / 2, base * (stable >= 6 ? 4 : 2))
        : hadFrame && !unchanged ? Math.max(50, Math.round(base / 2)) : base
    }
    const capture: LiveCapture = { ...(region ? { region: { ...region } } : {}), trackChanges, counters: new TransportCounts(), attachmentSaves: 0, fresh: () => {
      const frame = stream.latest
      if (!frame || stream.missed) return false
      const age = this.now() - frame.data.capturedAt
      return age >= 0 && age < maxAge
    } }
    const stream: FrameStream<LiveFrameResult> = new FrameStream<LiveFrameResult>(async (currentSignal, previous, background) => {
      const last = capture.last
      const reusable = last?.valid() !== false
      const capturedAt = this.now()
      capture.hint = { live: true }
      if (last?.rawDigest && (capture.afterInput || (previous && reusable))) {
        if (background && !stream.missed) Object.assign(capture.hint, { previous: last.rawDigest, damage: true })
        else capture.hint.compare = last.rawDigest
      }
      let result
      try { result = await liveOperations.run(capture.counters, () => this.backend.capture(windowId, owner, currentSignal, area, capture)) }
      finally { delete capture.hint }
      if (!result) {
        if (!previous || !background) throw new Error('No live frame returned')
        adjust(true, true)
        return previous
      }
      const { data, image } = result
      // Background observations may renew an unchanged view. Explicit refreshes
      // after input never reuse an action token, even if no pixels changed.
      const unchanged = previous && reusable && last?.fingerprint === capture.last?.fingerprint && last?.digest === capture.last?.digest
        && previous.image.attachmentId === image.attachmentId
        && previous.data.width === data.width && previous.data.height === data.height && previous.data.output === data.output
      const frameId = unchanged ? previous.data.frameId : LiveFrameId.parse(randomUUID())
      adjust(Boolean(unchanged), Boolean(last))
      return { image, data: { ...data, coordinates: 'stored-image-pixels', sessionId: id, frameId, capturedAt } }
    }, { intervalMs: () => interval, timeoutMs: config.commandTimeoutMs,
      queue: this.backend.queue, discard: () => { capture.last?.release(); delete capture.last; stable = 0; interval = base } })
    let frame: LiveFrameResult
    try {
      frame = await stream.start(signal)
      if (this.disposed) throw new Error('Live session manager unloaded')
    } catch (error) {
      stream.stop()
      throw error
    }
    const session: Session = { id, owner, capture, stream, expiresAt: 0, actions: 0, intermediateFrames: 0, stopped: false }
    session.unwatch = this.backend.watchChanges?.(() => stream.wake(), area === 'window' ? windowId : undefined)
    this.sessions.set(id, session)
    this.renew(session)
    this.recordRate(this.starts, owner)
    return frame
  }

  async frame(id: string, owner: object | undefined, signal: AbortSignal, refresh = false) {
    const session = this.get(id, owner)
    signal.throwIfAborted()
    if (session.stream.error !== undefined && !refresh) throw session.stream.error
    this.renew(session)
    if (refresh || session.capture.last?.valid() === false || !session.capture.fresh()) {
      // Restart the interval at the end of this read, even if the old timer
      // would have fired during or immediately after it.
      try {
        await session.stream.pause()
        return await session.stream.refresh(signal, session.stream.latest)
      } finally { session.stream.resume() }
    }
    return session.stream.latest!
  }

  async action(id: string, frameId: string, actions: LiveAction[], owner: object | undefined, signal: AbortSignal, queueWaitMs = 0) {
    const session = this.get(id, owner)
    const latest = session.stream.latest
    if (!latest || latest.data.frameId !== frameId || session.capture.last?.valid() === false) throw new Error('Live frame expired; request a fresh frame before acting')
    const start = performance.now()
    const batch: BatchTimings = { batchMs: 0, batchQueueMs: queueWaitMs, batchDispatchMs: 0, batchRefreshMs: 0,
      batchSize: actions.length, batchDispatched: 0, batchStatus: 'failed' }
    try {
      const result = await this.dispatchBatch(session, latest, actions, signal, batch)
      batch.batchStatus = 'completed'
      return result
    } finally {
      batch.batchMs = Math.round(performance.now() - start)
      batch.batchDispatchMs = Math.round(batch.batchDispatchMs)
      batch.batchRefreshMs = Math.round(batch.batchRefreshMs)
      session.batch = batch
    }
  }

  private async dispatchBatch(session: Session, latest: LiveFrameResult, actions: LiveAction[], signal: AbortSignal, batch: BatchTimings) {
    const { owner } = session
    const frameId = latest.data.frameId
    for (const [index, action] of actions.entries()) {
      try { checkInput(action, latest.data, this.backend.configForLive.maxTextLength) }
      catch (error) {
        session.lastBatchFailure = { failedStep: index + 1, total: actions.length, dispatched: 0, phase: 'preflight' }
        throw new BatchError(session.lastBatchFailure, error)
      }
    }
    this.checkRate(this.batches, owner, this.maxActionBatchesPerMinute, 'Live action batch rate limit exceeded')
    // A foreground action is active work, never idle time.
    clearTimeout(session.idle)
    session.expiresAt = Infinity
    let step: Awaited<ReturnType<DesktopBackend['captureStep']>> | undefined
    try {
      await session.stream.pause()
      // Do the refresh inline while holding the desktop queue. A changed view
      // remains available for the next read, but cannot authorize this action.
      if (!session.capture.fresh()) {
        const before = performance.now()
        try { await session.stream.refresh(signal, session.stream.latest) }
        finally { batch.batchRefreshMs += performance.now() - before }
      }
      if ((session.stream.latest?.data.frameId ?? '') !== frameId) throw new Error('Live frame expired; request a fresh frame before acting')
      if (!session.capture.fresh()) throw new Error('Live frame expired during capture; request a fresh frame')
      const results: { kind: string; dispatched: boolean }[] = []
      this.recordRate(this.batches, owner)
      for (const [index, action] of actions.entries()) {
        let phase: BatchProgress['phase'] = 'dispatch'
        let sincePhase = performance.now()
        try {
          signal.throwIfAborted()
          const snapshotId = step?.snapshotId ?? session.stream.latest!.data.snapshotId
          const result = await liveOperations.run(session.capture.counters, () => this.backend.input(snapshotId, action, owner, signal))
          step = undefined
          results.push({ kind: action.kind, dispatched: Boolean(result.dispatched) })
          session.actions++
          batch.batchDispatched++
          const now = performance.now()
          batch.batchDispatchMs += now - sincePhase
          sincePhase = now
          phase = 'refresh'
          if (index + 1 < actions.length && session.capture.last) {
            const since = this.now()
            const maxAge = this.backend.configForLive.liveMaxFrameAgeMs ?? 1_500
            const fresh = () => {
              const age = this.now() - since
              return !session.stopped && age >= 0 && age < maxAge
            }
            step = await liveOperations.run(session.capture.counters, () =>
              this.backend.captureStep(latest.data.windowId, owner, signal, latest.data.area, session.capture, fresh))
            session.intermediateFrames++
          } else {
            session.capture.afterInput = true
            try { await session.stream.refresh(signal) }
            finally { delete session.capture.afterInput }
          }
        } catch (error) {
          // A partial dispatch must never become retryable through its old frame.
          session.lastBatchFailure = { failedStep: index + 1, total: actions.length, dispatched: results.length, phase }
          const failure = new BatchError(session.lastBatchFailure, error)
          session.stream.invalidate(failure)
          throw failure
        } finally {
          const elapsed = performance.now() - sincePhase
          if (phase === 'dispatch') batch.batchDispatchMs += elapsed
          else batch.batchRefreshMs += elapsed
        }
      }
      delete session.lastBatchFailure
      return { results, frame: session.stream.latest! }
    } finally {
      step?.release()
      this.renew(session)
      session.stream.resume()
    }
  }

  currentFrame(id: string, owner: object | undefined) {
    const { stream, capture } = this.get(id, owner)
    return capture.last?.valid() && capture.fresh() ? stream.latest : undefined
  }

  /** Owner-scoped comparison state. Raw digests are not tool output. */
  observation(id: string, owner: object | undefined): {
    signal: AbortSignal; actions: number; windowId: number; marker: string; counters: TransportCounts
  } {
    const { stream, capture, actions } = this.get(id, owner)
    const last = capture.last
    const latest = stream.latest
    if (!last || !latest) throw stream.error ?? new Error('Observe a fresh frame before waiting')
    return { signal: stream.signal, actions, windowId: latest.data.windowId, marker: `${last.fingerprint}/${last.digest}`, counters: capture.counters }
  }

  async stop(id: string, owner: object | undefined) {
    const session = this.get(id, owner)
    this.stopSession(session)
    return { stopped: true, sessionId: session.id }
  }

  /** Observable stream counters for diagnostics and tests. */
  stats(id: string, owner: object | undefined): LiveSessionStats {
    const session = this.get(id, owner)
    const { stream, actions, capture } = session
    return { frames: stream.captures + session.intermediateFrames, intermediateFrames: session.intermediateFrames, droppedFrames: stream.dropped, actions,
      ...capture.counters, ...session.batch, eventWakeups: stream.eventWakeups,
      ...(capture.timings ?? { captureMs: null, encodeMs: null, ipcMs: 0, attachmentMs: 0 }),
      ...(session.lastBatchFailure ? { lastBatchFailure: { ...session.lastBatchFailure } } : {}),
      frameAgeMs: stream.latest ? Math.max(0, this.now() - stream.latest.data.capturedAt) : null,
      lastCaptureMs: stream.lastCaptureMs, intervalMs: stream.intervalMs, attachmentSaves: capture.attachmentSaves,
      ...(capture.transport ? { transport: { ...capture.transport } } : {}) }
  }

  async dispose() {
    this.disposed = true
    for (const session of this.sessions.values()) this.stopSession(session)
  }

  private checkRate(map: WeakMap<object, number[]>, owner: object | undefined, limit: number, message: string): void {
    const now = this.now()
    const key = owner ?? this.anonymous
    const recent = (map.get(key) ?? []).filter(time => now - time < this.actionWindowMs)
    map.set(key, recent)
    if (recent.length >= limit) throw new Error(message)
  }

  private recordRate(map: WeakMap<object, number[]>, owner: object | undefined): void {
    const key = owner ?? this.anonymous
    const recent = map.get(key) ?? []
    recent.push(this.now())
    map.set(key, recent)
  }

  private get(id: string, owner: object | undefined) {
    const session = this.sessions.get(LiveSessionId.parse(id))
    if (session && session.expiresAt <= this.now()) this.stopSession(session)
    if (!session || session.stopped || session.owner !== owner) throw new Error('Unknown, expired or foreign live session')
    return session
  }

  private renew(session: Session) {
    if (session.stopped) return
    clearTimeout(session.idle)
    session.expiresAt = this.now() + this.ttlMs
    session.idle = setTimeout(() => this.stopSession(session), this.ttlMs)
    session.idle.unref()
  }

  private stopSession(session: Session) {
    clearTimeout(session.idle)
    session.unwatch?.()
    delete session.unwatch
    this.sessions.delete(session.id)
    session.stopped = true
    session.stream.stop()
  }
}
