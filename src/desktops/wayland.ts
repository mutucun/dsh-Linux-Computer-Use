/** Wayland desktop with native frame transport and a grim compatibility path. */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { Commands } from '../commands.ts'
import type { Config } from '../config.ts'
import { countTransport, type Helper } from '../helper.ts'
import type { CaptureHint, CaptureMetadata, Desktop, LiveSample, PointerEvent } from '../desktop.ts'
import type { DesktopState, Frame } from '../state.ts'
import type { WindowLayer, WindowRequest } from '../windows.ts'
import { CaptureUnavailable, type ScreencopyWorker } from './screencopy.ts'

type Worker = Pick<ScreencopyWorker, 'capture' | 'close'>

const Probe = z.object({
  protocols: z.record(z.string(), z.number().int()),
  outputs: z.array(z.string()),
  accessibility: z.boolean(),
  inputWorker: z.boolean().optional(),
})

/** Capture and input need the wlroots protocols; the window layer supplies inventory. */
export class WaylandDesktop implements Desktop {
  readonly name: string
  private protocols: Record<string, number> = {}
  private worker?: Worker
  private idle?: NodeJS.Timeout
  private closing = Promise.resolve()
  private retryAt = 0
  private lastCapture = 'none'
  private lastPng?: { rawDigest: string; fingerprint: string; data: Buffer }
  private baseline?: { rawDigest: string; fingerprint: string; idle: number }
  private lastMeta: CaptureMetadata = {}
  private persistentKeyboard = false
  constructor(
    private readonly commands: Commands,
    private readonly config: Config,
    private readonly helper: Helper,
    private readonly windows: WindowLayer,
    private readonly connect?: () => Worker,
  ) {
    this.name = windows.name
  }

  async initialize(signal: AbortSignal) {
    const capabilities = Probe.parse(await this.helper({ operation: 'probe', accessibility: this.config.accessibility }, signal))
    const p = this.protocols = capabilities.protocols
    this.persistentKeyboard = this.config.waylandKeyboard === 'persistent' && this.config.wtypeCommand === 'wtype' &&
      capabilities.inputWorker === true && !!p.zwp_virtual_keyboard_manager_v1
    await this.windows.initialize(signal)
    return { ...capabilities, desktop: 'wayland', compositor: this.name,
      capture: !!p.zwlr_screencopy_manager_v1, pointer: (p.zwlr_virtual_pointer_manager_v1 ?? 0) >= 2,
      keyboard: !!p.zwp_virtual_keyboard_manager_v1,
      windowActions: this.name !== 'generic' ? ['focus', 'move', 'float', 'tile'] : p.zwlr_foreign_toplevel_manager_v1 ? ['focus'] : [],
      outputInput: this.name === 'generic' && this.config.allowOutputInput && this.config.allowedAppIds.length === 0 }
  }

  state(signal: AbortSignal): Promise<DesktopState> {
    return this.windows.state(signal)
  }

  transport() { return { capture: this.lastCapture, inventory: this.windows.stateTransport ?? this.name } }

  captureMeta(): CaptureMetadata { return this.lastMeta }

  watchChanges(notify: () => void, windowId?: number): () => void {
    return this.windows.watchChanges?.(notify, windowId) ?? (() => {})
  }

  private release() {
    clearTimeout(this.idle)
    delete this.lastPng
    delete this.baseline
    if (this.worker) {
      this.closing = this.worker.close()
      delete this.worker
    }
    return this.closing
  }

  async dispose() {
    this.windows.dispose?.()
    await (this.helper as Helper & { dispose?: () => Promise<void> }).dispose?.()
    await this.release()
  }

  windowAction(request: WindowRequest, signal: AbortSignal): Promise<void> {
    return this.windows.action(request, signal)
  }

  async capture(frame: Frame, signal: AbortSignal, hint?: CaptureHint): Promise<Buffer> {
    if (hint?.guard) throw new Error('A batch guard cannot supply an image')
    // The byte-oriented API always returns a complete PNG. Live sessions instead
    // hold their own immutable attachment and never use this compatibility cache.
    let sample = await this.sample(frame, signal, hint)
    if (sample.kind === 'idle') sample = await this.sample(frame, signal, { live: true,
      ...(hint?.previous ? { previous: hint.previous } : {}) })
    if (sample.kind === 'unchanged') {
      if (this.lastPng?.rawDigest === sample.rawDigest && this.lastPng.fingerprint === frame.fingerprint) return this.lastPng.data
      sample = await this.sample(frame, signal, { live: true })
    }
    if (sample.kind !== 'png') throw new Error('Wayland capture returned no PNG')
    if (sample.rawDigest) this.lastPng = { rawDigest: sample.rawDigest, fingerprint: frame.fingerprint, data: sample.data }
    return sample.data
  }

  captureLive(frame: Frame, signal: AbortSignal, hint: CaptureHint): Promise<LiveSample> {
    return this.sample(frame, signal, hint)
  }

  private async sample(frame: Frame, signal: AbortSignal, hint?: CaptureHint): Promise<LiveSample> {
    this.lastMeta = {}
    if (!this.protocols.zwlr_screencopy_manager_v1) throw new Error('No zwlr_screencopy_manager_v1. Select compositor: portal for ScreenCast.')
    const mode = this.config.waylandCapture
    // Both layouts preserve the buffer axes. The encoder corrects the row order.
    const supported = (frame.transform === 'Normal' || frame.transform === 'Flipped180')
      && [frame.x, frame.y, frame.width, frame.height, frame.outputWidth, frame.outputHeight].every(Number.isSafeInteger)
    if (mode === 'screencopy' && !this.connect) throw new Error('Native screencopy worker is unavailable')
    if (mode === 'screencopy' && !supported) {
      throw new Error(`Unsupported native screencopy geometry (${frame.transform}, ${frame.outputWidth}x${frame.outputHeight}, scale ${frame.scale})`)
    }
    if (supported && this.connect && (mode === 'screencopy' || (mode === 'auto' && this.config.grimCommand === 'grim' && Date.now() >= this.retryAt))) {
      clearTimeout(this.idle)
      await this.closing
      signal.throwIfAborted()
      try {
        const worker = this.worker ??= this.connect()
        // Damage tracking belongs to the manager, not a window or an Agent.
        // A different region may still compare bytes after a regular copy.
        const baseline = this.baseline
        if (hint?.damage && (!baseline || baseline.fingerprint !== frame.fingerprint ||
            baseline.rawDigest !== hint.previous || baseline.idle >= 3)) {
          hint = { ...hint }
          delete hint.damage
        }
        countTransport('screencopyRequests')
        const { png, idle, unchanged, guard, ...meta } = await worker.capture(frame, signal, hint)
        signal.throwIfAborted()
        let sample: LiveSample
        if (guard) {
          if (!hint?.guard || png || idle || unchanged || meta.rawDigest) throw new Error('Invalid Wayland guard')
          delete this.baseline
          sample = { kind: 'guard', ...meta }
        } else if (idle && baseline && hint?.damage && !png && !unchanged && !meta.rawDigest) {
          baseline.idle++
          sample = { kind: 'idle', ...meta }
        } else {
          if (unchanged && !idle && !png && meta.rawDigest && meta.rawDigest === (hint?.compare ?? hint?.previous)) {
            sample = { kind: 'unchanged', ...meta, rawDigest: meta.rawDigest }
          } else if (png && !idle && !unchanged) sample = { kind: 'png', data: png, ...meta }
          else throw new Error('Invalid Wayland capture result')
          if (meta.rawDigest) this.baseline = { rawDigest: meta.rawDigest, fingerprint: frame.fingerprint, idle: 0 }
          else delete this.baseline
        }
        if (meta.bufferReused) countTransport('bufferReuses')
        if (guard || unchanged) countTransport('skippedEncodes')
        if (idle) countTransport('idleProbes')
        this.lastMeta = meta
        this.lastCapture = 'screencopy'
        this.idle = setTimeout(() => {
          // Keep the rejected close for the next capture/disposal to report.
          void this.release().catch(() => { this.retryAt = Date.now() + 30_000 })
        }, 30_000)
        this.idle.unref()
        return sample
      } catch (error) {
        await this.release()
        signal.throwIfAborted()
        if (mode !== 'auto' || !(error instanceof CaptureUnavailable)) throw error
        countTransport('fallbackCount')
        this.retryAt = Date.now() + 30_000
      }
    }
    delete this.baseline
    delete this.lastPng
    const root = await mkdtemp(join(tmpdir(), 'dsh-niri-capture-'))
    try {
      const path = join(root, 'window.png')
      await this.helper({ operation: 'check' }, signal)
      const extent = frame.area === 'output' && !frame.region ? ['-o', frame.output]
        : ['-g', `${frame.outputX + frame.x},${frame.outputY + frame.y} ${frame.width}x${frame.height}`]
      await this.commands.run([this.config.grimCommand, '-s', '1', ...extent, path], signal)
      if ((await stat(path)).size > this.config.maxImageBytes) throw new Error('Screenshot exceeds maxImageBytes')
      const bytes = await readFile(path, { signal })
      this.lastCapture = 'grim'
      return { kind: 'png', data: bytes }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  async pointer(event: PointerEvent, frame: Frame, signal: AbortSignal): Promise<void> {
    if ((this.protocols.zwlr_virtual_pointer_manager_v1 ?? 0) < 2) throw new Error('Pointer input requires zwlr_virtual_pointer_manager_v1 v2. Try compositor: portal.')
    await this.helper({
      operation: 'pointer', kind: event.kind, button: event.button, axis: event.axis, amount: event.amount,
      ...(event.holdMs ? { holdMs: event.holdMs } : {}),
      x: event.point.x, y: event.point.y, ...(event.target ? { toX: event.target.x, toY: event.target.y } : {}),
      output: frame.output, transform: frame.transform, width: frame.outputWidth, height: frame.outputHeight,
    }, signal)
  }

  prepareKeyboard(action: { kind: 'text'; text: string } | { kind: 'key'; key: string; modifiers: string[] }, signal: AbortSignal) {
    if (!this.persistentKeyboard || (action.kind === 'text' && !/^[ -~]{1,256}$/u.test(action.text))) return undefined
    return this.prepareKeys(action, signal)
  }

  private async prepareKeys(action: object, signal: AbortSignal) {
    if (this.config.readOnly.get()) throw new Error('Desktop is read-only')
    const reply = await this.helper({ ...action, operation: 'prepare_keyboard', settleMs: this.config.keyboardSettleMs }, signal)
    signal.throwIfAborted()
    if (this.config.readOnly.get()) throw new Error('Desktop is read-only')
    if (z.strictObject({ prepared: z.literal(false), id: z.number().int().positive().optional() }).safeParse(reply).success) {
      countTransport('fallbackCount')
      return undefined
    }
    const { id } = z.strictObject({ prepared: z.literal(true), id: z.number().int().positive() }).parse(reply)
    return async () => {
      signal.throwIfAborted()
      if (this.config.readOnly.get()) throw new Error('Desktop is read-only')
      const ack = await this.helper({ operation: 'keyboard', preparedId: id }, signal)
      z.object({ dispatched: z.literal(true) }).parse(ack)
      countTransport('keyboardDispatches')
    }
  }

  async type(text: string, signal: AbortSignal): Promise<void> {
    await this.checkKeyboard(signal)
    // The compositor applies a new virtual keyboard's keymap asynchronously; without this
    // pause the first key event is routinely dropped (measured 3/5 on sway 1.12).
    countTransport('wtypeStarts')
    await this.commands.run([this.config.wtypeCommand, '-s', String(this.config.keyboardSettleMs), '-'], signal, text)
  }

  tree(request: object, signal: AbortSignal): Promise<unknown> {
    return this.helper(request, signal)
  }

  activate(request: object, signal: AbortSignal): Promise<unknown> {
    return this.helper(request, signal)
  }

  private async checkKeyboard(signal: AbortSignal): Promise<void> {
    if (!this.protocols.zwp_virtual_keyboard_manager_v1) throw new Error('Keyboard input requires zwp_virtual_keyboard_manager_v1. Try compositor: portal.')
    await this.helper({ operation: 'check' }, signal)
    if (this.config.readOnly.get()) throw new Error('Desktop is read-only')
  }

  async key(key: string, modifiers: string[], signal: AbortSignal): Promise<void> {
    await this.checkKeyboard(signal)
    countTransport('wtypeStarts')
    await this.commands.run([this.config.wtypeCommand, '-s', String(this.config.keyboardSettleMs),
      ...modifiers.flatMap(modifier => ['-M', modifier]), '-k', key,
      ...[...modifiers].reverse().flatMap(modifier => ['-m', modifier])], signal)
  }
}
