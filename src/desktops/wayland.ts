/** Wayland desktop with native frame transport and a grim compatibility path. */
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { Commands } from '../commands.ts'
import type { Config } from '../config.ts'
import type { Helper } from '../helper.ts'
import type { CaptureHint, CaptureMetadata, Desktop, PointerEvent } from '../desktop.ts'
import type { DesktopState, Frame } from '../state.ts'
import type { WindowLayer, WindowRequest } from '../windows.ts'
import { CaptureUnavailable, type CaptureResult, type ScreencopyWorker } from './screencopy.ts'

type Worker = Pick<ScreencopyWorker, 'capture' | 'close'>

const Probe = z.object({
  protocols: z.record(z.string(), z.number().int()),
  outputs: z.array(z.string()),
  accessibility: z.boolean(),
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
  private lastPng?: { rawDigest?: string; data: Buffer }
  private lastMeta: CaptureMetadata = {}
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

  watchChanges(notify: () => void): () => void {
    return this.windows.watchChanges?.(notify) ?? (() => {})
  }

  private release() {
    clearTimeout(this.idle)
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
        const run = async (requestHint?: CaptureHint): Promise<CaptureResult> => {
          let result = await worker.capture(frame, signal, requestHint)
          if (result.idle) {
            result = await worker.capture(frame, signal, { live: true,
              ...(requestHint?.previous ? { previous: requestHint.previous } : {}) })
          }
          const setMeta = (value: CaptureResult) => {
            this.lastMeta = {
              ...(value.rawDigest ? { rawDigest: value.rawDigest } : {}),
              ...(value.captureMs !== undefined ? { captureMs: value.captureMs } : {}),
              ...(value.encodeMs !== undefined ? { encodeMs: value.encodeMs } : {}),
              ...(value.bufferReused !== undefined ? { bufferReused: value.bufferReused } : {}),
            }
          }
          if (result.unchanged) {
            if (this.lastPng && result.rawDigest && this.lastPng.rawDigest === result.rawDigest) {
              setMeta(result)
              return { ...result, png: this.lastPng.data }
            }
            if (requestHint?.live) result = await worker.capture(frame, signal, { live: true })
          }
          if (!result.png) throw new Error('Wayland capture returned no PNG')
          if (result.rawDigest) this.lastPng = { rawDigest: result.rawDigest, data: result.png }
          setMeta(result)
          return result
        }
        const result = await run(hint)
        signal.throwIfAborted()
        this.lastCapture = 'screencopy'
        this.idle = setTimeout(() => {
          // Keep the rejected close for the next capture/disposal to report.
          void this.release().catch(() => { this.retryAt = Date.now() + 30_000 })
        }, 30_000)
        this.idle.unref()
        return result.png!
      } catch (error) {
        await this.release()
        signal.throwIfAborted()
        if (mode !== 'auto' || !(error instanceof CaptureUnavailable)) throw error
        this.retryAt = Date.now() + 30_000
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'dsh-niri-capture-'))
    try {
      const path = join(root, 'window.png')
      await this.helper({ operation: 'check' }, signal)
      const extent = frame.area === 'output' ? ['-o', frame.output]
        : ['-g', `${frame.outputX + frame.x},${frame.outputY + frame.y} ${frame.width}x${frame.height}`]
      await this.commands.run([this.config.grimCommand, '-s', '1', ...extent, path], signal)
      if ((await stat(path)).size > this.config.maxImageBytes) throw new Error('Screenshot exceeds maxImageBytes')
      const bytes = await readFile(path, { signal })
      this.lastCapture = 'grim'
      return bytes
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  async pointer(event: PointerEvent, frame: Frame, signal: AbortSignal): Promise<void> {
    if ((this.protocols.zwlr_virtual_pointer_manager_v1 ?? 0) < 2) throw new Error('Pointer input requires zwlr_virtual_pointer_manager_v1 v2. Try compositor: portal.')
    await this.helper({
      operation: 'pointer', kind: event.kind, button: event.button, axis: event.axis, amount: event.amount,
      x: event.point.x, y: event.point.y, ...(event.target ? { toX: event.target.x, toY: event.target.y } : {}),
      output: frame.output, transform: frame.transform, width: frame.outputWidth, height: frame.outputHeight,
    }, signal)
  }

  async type(text: string, signal: AbortSignal): Promise<void> {
    await this.checkKeyboard(signal)
    // The compositor applies a new virtual keyboard's keymap asynchronously; without this
    // pause the first key event is routinely dropped (measured 3/5 on sway 1.12).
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
    await this.commands.run([this.config.wtypeCommand, '-s', String(this.config.keyboardSettleMs),
      ...modifiers.flatMap(modifier => ['-M', modifier]), '-k', key,
      ...[...modifiers].reverse().flatMap(modifier => ['-m', modifier])], signal)
  }
}
