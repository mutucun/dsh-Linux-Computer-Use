/** A user-selected monitor, owned by one Agent and a single private portal connection. */
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { LocalCommands } from '../commands.ts'
import type { Config } from '../config.ts'
import type { Helper } from '../helper.ts'
import type { Desktop, PointerEvent } from '../desktop.ts'
import type { Frame, DesktopState } from '../state.ts'
import { outputTarget } from '../windows/generic.ts'
import { projectKWin, type KWinTarget } from '../windows/kwin.ts'
import type { WindowRequest } from '../windows.ts'

const helperPath = fileURLToPath(new URL('../../helper/portal.py', import.meta.url))
const Probe = z.object({ screencast: z.boolean(), remoteDesktop: z.boolean(), pointer: z.boolean(), keyboard: z.boolean() })
const Grant = z.object({ width: z.number().positive(), height: z.number().positive(), pointer: z.boolean(), keyboard: z.boolean(),
  position: z.tuple([z.number().int(), z.number().int()]).optional() })
const Status = z.object({ active: z.boolean(), kwin: z.unknown().optional() })
const Ack = z.object({ dispatched: z.literal(true) })
const Reply = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), result: z.unknown() }), z.object({ ok: z.literal(false), error: z.string() })])

/** One request in flight, serialized by DesktopQueue. Aborts invalidate the transport. */
export class PortalConnection {
  private readonly child: ReturnType<LocalCommands['pipe']>
  private pending: { resolve: (value: unknown) => void; reject: (error: unknown) => void } | undefined
  private ended = false
  constructor(commands: LocalCommands, python: string, limit: number) {
    const child = this.child = commands.pipe([python, helperPath])
    let buffer = ''
    const fail = (error: unknown) => {
      this.ended = true
      this.pending?.reject(error)
      child.terminate()
    }
    child.stdin?.on('error', fail)
    child.stdout?.on('error', fail).setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > limit) return fail(new Error('Portal response exceeds maxOutputBytes'))
      if (!buffer.includes('\n')) return
      try {
        if (!this.pending) throw new Error('Unsolicited portal reply')
        const reply = Reply.parse(JSON.parse(buffer))
        buffer = ''
        if (reply.ok) this.pending.resolve(reply.result)
        else this.pending.reject(new Error(reply.error))
      } catch (error) { fail(error) }
    })
    void child.done.then(() => {
      this.ended = true
      const diagnostic = child.collected.stderr?.readFrom(0).text.trim().split('\n').at(-1)?.slice(0, 300)
      this.pending?.reject(new Error(`Portal helper exited. Check Python GI, GStreamer and the session bus. ${diagnostic ?? ''}`))
    }, fail)
  }

  async request(message: object, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    if (this.ended || !this.child.stdin) throw new Error('Portal helper is no longer running')
    if (this.pending) throw new Error('Concurrent portal requests are not supported')
    const cancel = () => { this.child.terminate(); this.pending?.reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = { resolve, reject }
        this.child.stdin!.write(JSON.stringify(message) + '\n')
      })
    } finally {
      this.pending = undefined
      signal.removeEventListener('abort', cancel)
    }
  }

  async close() {
    if (!this.ended) this.child.stdin?.end()
    if (!await this.child.waitForExit(AbortSignal.timeout(1000))) {
      this.child.terminate()
      await this.child.waitForExit()
    }
  }
}

type Connection = Pick<PortalConnection, 'request' | 'close'>
type Active = z.infer<typeof Grant> & { owner: object | undefined; sessionId: string; input: boolean; connection: Connection
  targets?: Map<number, KWinTarget> }

export class PortalDesktop implements Desktop {
  readonly name = 'portal'
  private available: z.infer<typeof Probe> | undefined
  private active: Active | undefined
  private idle: NodeJS.Timeout | undefined
  private closing = Promise.resolve()
  private readonly kde: boolean
  constructor(private readonly config: Config, private readonly connect: () => Connection, private readonly helper: Helper,
    shell = process.env.XDG_CURRENT_DESKTOP ?? '') {
    this.kde = config.kdeWindows === true && shell.split(':').some(value => /^(kde|plasma)$/iu.test(value))
  }

  async initialize(signal: AbortSignal) {
    const connection = this.connect()
    try {
      this.available = Probe.parse(await connection.request({ operation: 'probe' }, signal))
      return { desktop: 'wayland', compositor: this.name, ...this.available, windowActions: [],
        capture: this.available.screencast && !this.config.allowedAppIds.length, requiresConsent: true }
    } finally { await connection.close() }
  }

  async dispose() {
    clearTimeout(this.idle)
    const session = this.active
    this.active = undefined
    if (session) this.closing = session.connection.close()
    await this.closing
  }

  private armIdle() {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => { void this.dispose().catch(() => undefined) }, this.config.portalIdleMs)
    this.idle.unref()
  }

  private async request(message: object, signal: AbortSignal) {
    const session = this.active
    if (!session) throw new Error('Portal session ended; capture again')
    clearTimeout(this.idle)
    try {
      const result = await session.connection.request(message, signal)
      this.armIdle()
      return result
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  ownsGrant(id: string, owner: object | undefined) {
    return this.active?.sessionId === id && this.active.owner === owner && !(this.active.input && this.config.readOnly.get())
  }

  async releaseOwner(owner: object) {
    if (this.active?.owner === owner) await this.dispose()
  }

  async prepareCapture(id: number, area: Frame['area'], owner: object | undefined, signal: AbortSignal, grantId?: string) {
    signal.throwIfAborted()
    const monitor = id === 0 && area === 'output'
    const window = this.kde && owner && id !== 0 && area === 'window'
    if (!monitor && !window) throw new Error('Use windowId 0 with area: output to choose a monitor in the portal')
    if (this.config.allowedAppIds.length) throw new Error('Monitor sharing is unavailable with allowedAppIds')
    if (!this.available?.screencast) throw new Error('This desktop portal does not support monitor sharing')
    const input = !this.config.readOnly.get() && !!this.available?.remoteDesktop && (this.available.keyboard || this.available.pointer)
    if (grantId !== undefined || window) {
      // Never re-open consent or replace another Agent's selection from a timer.
      if (!this.active || this.active.owner !== owner || (grantId !== undefined && this.active.sessionId !== grantId)) {
        throw new Error('Portal sharing ended or changed; start a new session')
      }
      if (input !== this.active.input) {
        await this.dispose()
        throw new Error('Portal permissions changed; start a new session')
      }
      return
    }
    if (this.active && this.active.owner === owner && input === this.active.input) return
    await this.dispose()
    signal.throwIfAborted()
    const connection = this.connect()
    try {
      const grant = Grant.parse(await connection.request({ operation: 'open', input,
        ...(this.kde && owner ? { kdeWindows: true } : {}) }, signal))
      signal.throwIfAborted()
      if (input && this.config.readOnly.get()) throw new Error('Desktop changed to read-only during consent')
      this.active = { ...grant, owner, sessionId: randomUUID(), input, connection }
      this.armIdle()
    } catch (error) { await connection.close(); throw error }
  }

  async state(signal: AbortSignal, owner?: object, windowId?: number): Promise<DesktopState> {
    if (this.active && this.active.input && this.config.readOnly.get()) await this.dispose()
    const query = this.kde && owner !== undefined && windowId !== 0 && !this.config.allowedAppIds.length
    let inventory: ReturnType<typeof projectKWin>
    if (this.active && this.active.owner === owner) {
      const current = this.active
      delete current.targets
      const status = Status.parse(await this.request({ operation: 'status', ...(query ? { windows: true } : {}) }, signal))
      signal.throwIfAborted()
      if (!status.active) await this.dispose()
      else if (query) {
        inventory = projectKWin(status.kwin, current)
        if (inventory) current.targets = inventory.targets
      }
    }
    const session = this.active?.owner === owner ? this.active : undefined
    if (!this.available?.screencast || this.config.allowedAppIds.length) {
      return { windows: [], outputs: {}, workspaces: [], notices: [this.config.allowedAppIds.length
        ? 'Portal monitor sharing cannot enforce allowedAppIds.' : 'No ScreenCast monitor source. Check the desktop portal backend.'] }
    }
    const target = outputTarget('Shared monitor', session?.sessionId ?? 'pending')
    return {
      windows: [target, ...(inventory?.windows ?? [])], workspaces: inventory ? [inventory.workspace] : [], outputs: session ? { 'Shared monitor': { logical: {
        x: session.position?.[0] ?? 0, y: session.position?.[1] ?? 0, width: session.width, height: session.height, scale: 1, transform: 'Normal',
      } } } : {},
      notices: [session ? `Shared monitor. Granted pointer=${session.pointer}, keyboard=${session.keyboard}. Keyboard follows desktop focus.`
        : 'Use niri_capture with windowId 0 and area=output. The system portal will ask the user to select one monitor.',
      ...(session && query ? [inventory?.notice ?? 'KWin unavailable or ambiguous. Only the shared monitor is available.'] : [])],
    }
  }

  private selection(frame: Frame) {
    if (!this.active || frame.window.sessionId !== this.active.sessionId) throw new Error('Portal selection changed')
    if (frame.window.targetKind === 'portal' && frame.area === 'output') return {}
    const target = this.active.targets?.get(frame.window.id)
    if (frame.area !== 'window' || !target?.active || !target.clear) throw new Error('KWin target unavailable')
    return { target }
  }

  async capture(frame: Frame, signal: AbortSignal) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-portal-'))
    try {
      const path = join(root, 'frame.png')
      const { x, y, width, height } = frame
      const region = frame.area === 'window' ? { x, y, width, height } : frame.region
      z.object({ captured: z.literal(true) }).parse(await this.request({ operation: 'capture', path, ...this.selection(frame),
        ...(region ? { region } : {}), maxBytes: this.config.maxImageBytes }, signal))
      if ((await stat(path)).size > this.config.maxImageBytes) throw new Error('Screenshot exceeds maxImageBytes')
      return await readFile(path)
    } finally { await rm(root, { recursive: true, force: true }) }
  }

  private async send(device: 'keyboard' | 'pointer', request: object, signal: AbortSignal, frame: Frame) {
    if (!this.active?.input || !this.active[device] || this.config.readOnly.get()) throw new Error(`Portal ${device} access not granted`)
    Ack.parse(await this.request({ ...request, ...this.selection(frame) }, signal))
  }
  pointer(event: PointerEvent, frame: Frame, signal: AbortSignal) {
    return this.send('pointer', { operation: 'pointer', kind: event.kind, button: event.button, axis: event.axis,
      ...(event.holdMs ? { holdMs: event.holdMs } : {}),
      amount: event.amount, ...event.point, toX: event.target?.x, toY: event.target?.y }, signal, frame)
  }
  type(text: string, signal: AbortSignal, frame: Frame) { return this.send('keyboard', { operation: 'type', text }, signal, frame) }
  key(key: string, modifiers: string[], signal: AbortSignal, frame: Frame) { return this.send('keyboard', { operation: 'key', key, modifiers }, signal, frame) }
  async windowAction(request: WindowRequest, signal: AbortSignal, owner?: object) {
    const session = this.active
    const target = session?.targets?.get(request.windowId)
    signal.throwIfAborted()
    if (!this.kde || request.action !== 'focus' || !target || !session || !owner || session.owner !== owner) {
      throw new Error('Only focus on a current KWin window is supported by the portal')
    }
    if (this.config.readOnly.get() || !session.input || !(session.pointer || session.keyboard)) {
      throw new Error('Portal input access is required for focus')
    }
    if (!target.active) Ack.parse(await this.request({ operation: 'focus', target }, signal))
    signal.throwIfAborted()
  }
  async tree(request: object, signal: AbortSignal) {
    if (this.kde && 'operation' in request && (request.operation === 'key_event' || request.operation === 'toggle_mouse')) {
      throw new Error('KWin window input requires a complete pressKey, click or drag operation')
    }
    return this.helper({ ...request, platform: 'portal' }, signal)
  }
  activate(request: object, signal: AbortSignal) { return this.tree(request, signal) }
}
