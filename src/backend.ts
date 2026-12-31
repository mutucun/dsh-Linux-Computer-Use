/** Niri observations, bounded snapshot capabilities and serialized desktop operations. */
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { z } from 'zod'
import type { Config } from './config.ts'
import type { Commands } from './commands.ts'
import { DesktopQueue } from './commands.ts'
import { frameFor, mapPoint, type DesktopState, type Frame, type Region } from './state.ts'
import { allowedWindows, type WindowRequest } from './windows.ts'
import type { CaptureHint, Desktop, LiveSample, PointerEvent } from './desktop.ts'
import { targetId } from './windows/generic.ts'
import { LiveSessionManager, type FrameTimings } from './live-session.ts'
import type { TransportCounts } from './helper.ts'
import { checkInput, Input } from './input.ts'
export { Input } from './input.ts'

/** Opaque, activation-local observation capability. */
export const SnapshotId = z.string().uuid().brand<'NiriSnapshotId'>()
/** An AT-SPI node is re-resolved and matched before activation. */
export const AccessibleNode = z.object({ path: z.array(z.number().int().nonnegative()).max(32), name: z.string(), role: z.string(), actions: z.array(z.string()) })
const Tree = z.object({ nodes: z.array(AccessibleNode), truncated: z.boolean() })
const AccessibleIdentity = z.object({ pid: z.number().int().positive(), title: z.string().min(1) })
const AccessibleList = z.object({ targets: z.array(AccessibleIdentity) })
type SemanticTarget = { id: number; pid: number; title: string; fingerprint?: string }
type TreeRef = { id: z.infer<typeof SnapshotId>; path: number[]; owner: object | undefined }
type TreeOptions = { observed: DesktopState; maxElements?: number; maxDepth?: number }
// Extra fields are private to the validated CUA channel. Ordinary tool schemas stay unchanged.
type DesktopInput = z.infer<typeof Input> & { clickCount?: 1 | 2; holdMs?: number; horizontalAmount?: number }
type Observation = {
  data: { snapshotId: z.infer<typeof SnapshotId>; windowId: number; area: Frame['area']; output: string;
    width: number; height: number; coordinates: 'stored-image-pixels'; region?: Region; changedRegions?: Region[] }
  image: ImageAttachmentRef
}
/** Private to one live stream. Never serialized into tool results. */
export interface LiveCapture {
  region?: Region
  trackChanges?: boolean
  counters: TransportCounts
  timings?: FrameTimings
  grantId?: string
  afterInput?: true
  transport?: { capture: string; inventory: string }
  hint?: CaptureHint
  attachmentSaves: number
  fresh(): boolean
  last?: {
    fingerprint: string
    digest: string
    rawDigest?: string
    image: ImageAttachmentRef
    valid(): boolean
    release(): void
  }
}
type Snapshot = { owner: object | undefined; expires: number } & (
  | { kind: 'image'; image: Pick<ImageAttachmentRef, 'width' | 'height'>; frame: Frame; fresh?: () => boolean }
  | { kind: 'tree'; nodes: z.infer<typeof AccessibleNode>[]; target: SemanticTarget }
)

/** Change hints describe the stored image, including any host-side resizing. */
function changedRegions(image: ImageAttachmentRef, mask?: number): Region[] {
  const { width, height } = image
  if (!mask || mask === 65535 || Math.min(width, height) < 4) return [{ x: 0, y: 0, width, height }]
  const result: Region[] = []
  for (let bit = 0; bit < 16; bit++) {
    if (!(mask & (1 << bit))) continue
    const col = bit % 4, row = Math.floor(bit / 4)
    const x = Math.floor(width * col / 4), y = Math.floor(height * row / 4)
    result.push({ x, y, width: Math.ceil(width * (col + 1) / 4) - x, height: Math.ceil(height * (row + 1) / 4) - y })
  }
  return result
}

/** Stateful provider implementation; the plugin owns its queue and all registrations. */
export class DesktopBackend {
  readonly queue: DesktopQueue
  readonly live: LiveSessionManager
  private readonly snapshots = new Map<z.infer<typeof SnapshotId>, Snapshot>()
  private capabilities: unknown
  get captureTimeoutMs() { return this.desktop.prepareCapture ? this.config.portalTimeoutMs : this.config.commandTimeoutMs }
  constructor(private readonly commands: Commands, private readonly config: Config, private readonly attachments: AttachmentStore,
    private readonly desktop: Desktop) {
    this.queue = new DesktopQueue(config.maxPendingCalls, config.commandTimeoutMs)
    this.live = new LiveSessionManager(this)
  }
  get configForLive() { return this.config }
  /** CUA window handles can address AT-SPI only on desktops sharing the same target IDs. */
  get windowAccessibility() { return this.config.accessibility && !this.independentAccessibility() }

  watchChanges(notify: () => void, windowId?: number): () => void {
    return this.desktop.watchChanges?.(notify, windowId) ?? (() => {})
  }

  /** Verify the selected compositor and required protocols without moving input.
   * @param signal - startup cancellation.
   */
  async initialize(signal: AbortSignal): Promise<void> {
    this.capabilities = await this.desktop.initialize(signal)
  }

  /** Query current IPC state; these three reads are not an atomic compositor transaction.
   * @param signal - execution cancellation.
   * @returns parsed windows, stable workspace ids and logical output geometry.
   */
  async state(signal: AbortSignal, owner?: object, windowId?: number): Promise<DesktopState> {
    const state = await this.desktop.state(signal, owner, windowId)
    return { ...state, windows: allowedWindows(state, this.config.allowedAppIds) }
  }

  /** Observe without launching apps, activating windows or reading clipboard contents.
   * @param signal - invocation cancellation.
   * @returns current state and the selected session's capabilities.
   */
  async observe(signal: AbortSignal, owner?: object) {
    const state = await this.state(signal, owner)
    const capabilities = state.windows.some(w => w.targetKind === 'kwin')
      ? { ...this.capabilities as object, windowActions: ['focus'] } : this.capabilities
    const result = { ...state, capabilities, readOnly: this.config.readOnly.get() }
    if (!this.independentAccessibility()) return result
    try {
      return { ...result, accessibilityTargets: await this.accessibleTargets(signal) }
    } catch (error) {
      signal.throwIfAborted()
      return { ...result, accessibilityTargets: [], notices: [...(state.notices ?? []),
        `AT-SPI unavailable: ${String(error).split('\n')[0]?.slice(0, 160)}`] }
    }
  }

  /** Capture a client rectangle or its entire output without changing the clipboard.
   * @param windowId - stable window id from observation.
   * @param owner - invoking Agent, used to scope snapshot capabilities.
   * @param signal - invocation cancellation.
   * @param area - explicit capture extent; output includes other visible applications.
   * @param live - optional per-session grant and last observation.
   * @returns a durable image reference and input-coordinate metadata.
   */
  capture(windowId: number, owner: object | undefined, signal: AbortSignal, area?: Frame['area'], live?: undefined, region?: Region): Promise<Observation>
  capture(windowId: number, owner: object | undefined, signal: AbortSignal, area: Frame['area'], live: LiveCapture): Promise<Observation | undefined>
  async capture(windowId: number, owner: object | undefined, signal: AbortSignal, area: Frame['area'] = 'window', live?: LiveCapture, region?: Region): Promise<Observation | undefined> {
    await this.desktop.prepareCapture?.(windowId, area, owner, signal, live?.grantId)
    signal.throwIfAborted()
    const beforeState = performance.now()
    const frame = frameFor(await this.state(signal, owner, windowId), windowId, area, live?.region ?? region)
    const initialMs = performance.now() - beforeState
    const cached = live?.last
    const expected = live?.hint?.compare ?? live?.hint?.previous
    // An acknowledged batch consumes its old snapshot. Only its immutable image
    // can be compared, and only after a full new copy of the same target.
    const postInput = Boolean(live?.afterInput && live.hint?.compare)
    const hint = expected && cached?.fingerprint === frame.fingerprint && cached.rawDigest === expected && (postInput || cached.valid())
      ? live?.hint : undefined
    const request: CaptureHint = hint ?? { live: true }
    if (live?.trackChanges) request.trackChanges = true
    const { sample, verifyMs } = await this.checkedSample(frame, signal, owner, live ? request : undefined)
    signal.throwIfAborted()
    let attachmentMs = 0
    let image: ImageAttachmentRef
    let digest: string | undefined
    if (sample.kind === 'guard') throw new Error('Unexpected batch guard in live capture')
    if (sample.kind !== 'png') {
      if (!hint || !cached || (!postInput && !cached.valid()) || live?.last !== cached ||
          (sample.kind === 'idle' ? !hint.damage || postInput : sample.rawDigest !== expected)) {
        throw new Error('Invalid live capture reference; observe again')
      }
      if (sample.kind === 'idle') return undefined
      digest = cached.digest
      image = cached.image
    } else {
      digest = live ? createHash('sha256').update(sample.data).digest('hex') : undefined
      if (cached && cached.digest === digest && cached.fingerprint === frame.fingerprint && cached.valid()) image = cached.image
      else {
        const beforeSave = performance.now()
        image = await this.attachments.saveImage({ data: sample.data, mediaType: 'image/png', name: 'niri-window.png' })
        attachmentMs = Math.round(performance.now() - beforeSave)
        if (live) live.attachmentSaves++
      }
    }
    signal.throwIfAborted()
    cached?.release()
    const expires = Date.now() + this.config.snapshotTtlMs
    const snapshotId = this.remember({ kind: 'image', owner, frame, image, expires, ...(live ? { fresh: live.fresh } : {}) })
    if (live && digest !== undefined) {
      live.timings = { captureMs: sample.captureMs ?? null, encodeMs: sample.encodeMs ?? null,
        ipcMs: Math.round(initialMs + verifyMs), attachmentMs }
      live.transport = this.desktop.transport?.() ?? { capture: this.desktop.name, inventory: this.desktop.name }
      if (frame.window.sessionId) live.grantId = frame.window.sessionId
      live.last = { fingerprint: frame.fingerprint, digest, ...(sample.rawDigest ? { rawDigest: sample.rawDigest } : {}), image,
        valid: () => this.snapshots.has(snapshotId) && expires > Date.now() &&
          (!frame.window.sessionId || this.desktop.ownsGrant?.(frame.window.sessionId, owner) !== false),
        release: () => { this.snapshots.delete(snapshotId) } }
    }
    const unchanged = cached?.fingerprint === frame.fingerprint && cached.digest === digest
    return { data: { snapshotId, windowId, area, output: frame.output, width: image.width, height: image.height,
      ...(live?.trackChanges ? { changedRegions: unchanged ? [] : changedRegions(image, sample.changeMask) } : {}),
      ...(frame.region ? { region: { ...frame.region } } : {}), coordinates: 'stored-image-pixels' }, image }
  }

  private async checkedSample(frame: Frame, signal: AbortSignal, owner: object | undefined, hint?: CaptureHint) {
    signal.throwIfAborted()
    const sample: LiveSample = hint && this.desktop.captureLive
      ? await this.desktop.captureLive(frame, signal, hint)
      : { kind: 'png', data: await this.desktop.capture(frame, signal, hint) }
    const beforeState = performance.now()
    if (frameFor(await this.state(signal, owner, frame.window.id), frame.window.id, frame.area, frame.region).fingerprint !== frame.fingerprint) {
      throw new Error('Window changed during capture; capture again')
    }
    if (sample.kind === 'png' && sample.data.byteLength > this.config.maxImageBytes) throw new Error('Screenshot exceeds maxImageBytes')
    return { sample, verifyMs: performance.now() - beforeState }
  }

  /** Capture raw PNG bytes for the official CUA native protocol. */
  async nativeCapture(windowId: number, signal: AbortSignal, area: Frame['area'] = 'window', observed?: DesktopState, owner?: object) {
    signal.throwIfAborted()
    if (this.desktop.prepareCapture) {
      const grant = observed?.windows.find(w => w.id === windowId)?.sessionId
      if (!owner || !grant) throw new Error('Missing portal observation')
      const picker = windowId === 0 && area === 'output' && grant === 'pending'
      await this.desktop.prepareCapture(windowId, area, owner, signal, picker ? undefined : grant)
      if (picker) observed = undefined
    }
    const frame = frameFor(observed ?? await this.state(signal, owner, windowId), windowId, area)
    const { sample } = await this.checkedSample(frame, signal, owner)
    if (sample.kind !== 'png') throw new Error('Missing native image')
    return { data: sample.data, frame }
  }

  private async guardInput(frame: Frame, signal: AbortSignal, owner: object | undefined) {
    const { sample } = await this.checkedSample(frame, signal, owner, this.desktop.captureLive ? { live: true, guard: true } : undefined)
    signal.throwIfAborted()
    if (sample.kind !== 'guard' && sample.kind !== 'png') throw new Error('Missing input observation')
  }

  /** CUA has already mapped the model image to window units. Its internal
   * one-shot guard needs fresh geometry, without persisting another attachment. */
  async captureForInput(windowId: number, owner: object, signal: AbortSignal, observed: DesktopState) {
    this.writable()
    await this.desktop.prepareCapture?.(windowId, 'window', owner, signal)
    const frame = frameFor(observed, windowId, 'window')
    await this.guardInput(frame, signal, owner)
    const { width, height } = frame
    const snapshotId = this.remember({ kind: 'image', owner, frame, image: { width, height }, expires: Date.now() + this.config.snapshotTtlMs })
    return { snapshotId, width, height }
  }

  /** Internal, single-use batch guard. Keep the dimensions the caller actually saw.
   * A new window layout requires observation before interpreting further coordinates. */
  async captureStep(windowId: number, owner: object | undefined, signal: AbortSignal, area: Frame['area'],
    live: LiveCapture, fresh: () => boolean) {
    const last = live.last
    if (!last) throw new Error('Missing batch reference frame')
    await this.desktop.prepareCapture?.(windowId, area, owner, signal, live.grantId)
    const frame = frameFor(await this.state(signal, owner, windowId), windowId, area, live.region)
    if (frame.fingerprint !== last.fingerprint) throw new Error('Window changed during batch')
    await this.guardInput(frame, signal, owner)
    const { width, height } = last.image
    const snapshotId = this.remember({ kind: 'image', owner, frame, image: { width, height }, fresh,
      expires: Date.now() + this.config.snapshotTtlMs })
    return { snapshotId, release: () => this.snapshots.delete(snapshotId) }
  }

  /** Use niri's semantic API instead of simulated desktop shortcuts.
   * @param request - focus or move operation, with app identity copied from observation.
   * @param signal - invocation cancellation.
   * @returns dispatch acknowledgement and a fresh, non-atomic state observation.
   */
  async windowAction(request: { windowId: number; expectedAppId: string | null; action: 'focus' | 'move' | 'float' | 'tile'; workspaceId?: number | undefined }, signal: AbortSignal, owner?: object) {
    this.writable()
    const state = await this.state(signal, owner)
    const window = state.windows.find(item => item.id === request.windowId)
    if (!window || window.app_id !== request.expectedAppId) throw new Error('Window identity changed or is not allowed; observe again')
    if (request.action === 'move' && !state.workspaces.some(item => item.id === request.workspaceId)) throw new Error('A current workspaceId is required for move')
    this.writable()
    this.snapshots.clear()
    const target: WindowRequest = { windowId: request.windowId, action: request.action, ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }) }
    await this.desktop.windowAction(target, signal, owner)
    let after = await this.state(signal, owner)
    if (window.targetKind === 'kwin') {
      // KWin applies focus asynchronously. Only repeat observations, never the action.
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted()
        const current = after.windows.find(w => w.id === window.id && w.sessionId === window.sessionId &&
          w.app_id === window.app_id && w.pid === window.pid)
        if (current?.is_focused) break
        if (!current || attempt >= 5) throw new Error('KWin focus not confirmed. Observe again before continuing.')
        await delay(40, undefined, { signal })
        after = await this.state(signal, owner)
      }
    }
    return { dispatched: true, ...after }
  }

  /** Dispatch one pixel/keyboard operation, consuming its fresh observation token.
   * @param id - image snapshot capability.
   * @param action - bounded, validated input operation.
   * @param owner - invoking Agent.
   * @param signal - invocation cancellation.
   * @returns dispatch acknowledgement; applications must still be observed for success.
   */
  async input(id: z.infer<typeof SnapshotId>, action: DesktopInput, owner: object | undefined, signal: AbortSignal) {
    this.writable()
    const snapshot = await this.current(id, owner, signal)
    if (snapshot.kind !== 'image') throw new Error('Input requires a screenshot snapshotId')
    if (snapshot.fresh && !snapshot.fresh()) throw new Error('Live frame expired during validation; request a fresh frame')
    const { targetKind, is_focused } = snapshot.frame.window
    const sharedOutput = this.config.allowedAppIds.length === 0 && snapshot.frame.area === 'output' && (
      (targetKind === 'portal' && this.desktop.name === 'portal') ||
      (targetKind === 'output' && this.desktop.name === 'generic' && this.config.allowOutputInput))
    if (!is_focused && !sharedOutput) throw new Error('Focus the target window and capture again before input')
    checkInput(action, snapshot.image, this.config.maxTextLength)
    const preparation = action.kind === 'text' || action.kind === 'key' ? this.desktop.prepareKeyboard?.(action, signal) : undefined
    const sendPrepared = preparation && await preparation
    if (preparation) {
      // Setting a keymap can outlive both focus and the original frame.
      if (await this.current(id, owner, signal) !== snapshot || (snapshot.fresh && !snapshot.fresh())) {
        throw new Error('Keyboard target expired during preparation')
      }
      signal.throwIfAborted()
    }
    let point: { x: number; y: number } | undefined
    let target: { x: number; y: number } | undefined
    if ('x' in action) {
      point = mapPoint(snapshot.frame, snapshot.image, action.x, action.y)
      if (action.kind === 'drag') target = mapPoint(snapshot.frame, snapshot.image, action.toX!, action.toY!)
    }
    signal.throwIfAborted()
    this.writable()
    this.snapshots.clear() // Failed or partial input also invalidates earlier capabilities.
    if (sendPrepared) await sendPrepared()
    else if (action.kind === 'text') await this.desktop.type(action.text, signal, snapshot.frame)
    else if (action.kind === 'key') await this.desktop.key(action.key, action.modifiers, signal, snapshot.frame)
    else {
      const event: PointerEvent = {
        kind: action.kind, button: action.button, axis: action.axis, amount: action.amount,
        point: point!, ...(target ? { target } : {}), ...(action.holdMs ? { holdMs: action.holdMs } : {}),
      }
      await this.desktop.pointer(event, snapshot.frame, signal)
      const second = action.kind === 'click' && action.clickCount === 2 ? event
        : action.kind === 'scroll' && action.horizontalAmount !== undefined
          ? { ...event, axis: 'horizontal' as const, amount: action.horizontalAmount } : undefined
      if (second) {
        try {
          // The first dispatch consumed the token. Only finish this gesture on the same live target.
          signal.throwIfAborted()
          await this.revalidate(snapshot, signal)
          signal.throwIfAborted()
          this.writable()
          await this.desktop.pointer(second, snapshot.frame, signal)
        } catch (cause) {
          throw new Error(`1 ${action.kind} step acknowledged. Observe again and do not replay. ${String(cause)}`, { cause })
        }
      }
    }
    return { dispatched: true, windowId: snapshot.frame.window.id, instruction: 'Observe application state before deciding whether the task succeeded.' }
  }

  /** Read a bounded accessibility tree for one unambiguously matched app window.
   * @param windowId - visible window id.
   * @param owner - invoking Agent.
   * @param signal - invocation cancellation.
   * @returns semantic node paths, actions and a scoped snapshot id.
   */
  async tree(windowId: number, owner: object | undefined, signal: AbortSignal, options?: TreeOptions) {
    const target = await this.semanticTarget(windowId, signal, options?.observed)
    const request = this.accessibilityRequest(target)
    if (options?.maxElements !== undefined) request.maxNodes = Math.min(request.maxNodes, options.maxElements)
    if (options?.maxDepth !== undefined) request.maxDepth = Math.min(request.maxDepth, options.maxDepth)
    const tree = Tree.parse(await this.desktop.tree({ ...request, operation: 'tree' }, signal))
    if (options && JSON.stringify(await this.semanticTarget(windowId, signal)) !== JSON.stringify(target)) {
      throw new Error('Window changed while reading the accessibility tree. Observe again.')
    }
    signal.throwIfAborted()
    const snapshotId = this.remember({ kind: 'tree', target, owner, expires: Date.now() + this.config.snapshotTtlMs, nodes: tree.nodes })
    return { snapshotId, windowId, ...tree }
  }

  assertElementWait() {
    if (!this.config.accessibility) throw new Error('Accessibility is disabled')
    if (this.independentAccessibility()) throw new Error('This desktop requires a separate accessibility target. Use niri_accessibility.')
  }

  /** A poll must not allocate a tree snapshot or evict a live input capability. */
  async visibleElements(windowId: number, signal: AbortSignal) {
    this.assertElementWait()
    const target = await this.semanticTarget(windowId, signal)
    const tree = Tree.parse(await this.desktop.tree({ ...this.accessibilityRequest(target), operation: 'tree', visibleOnly: true }, signal))
    if (JSON.stringify(await this.semanticTarget(windowId, signal)) !== JSON.stringify(target)) {
      throw new Error('Window changed while checking visible elements')
    }
    return tree
  }

  /** Resolve a node only from the owner's current, bounded tree. */
  private async treeElement({ id, path, owner }: TreeRef, signal: AbortSignal) {
    const snapshot = await this.current(id, owner, signal)
    if (snapshot.kind !== 'tree') throw new Error('Accessibility actions require a tree snapshotId')
    const node = snapshot.nodes.find(item => JSON.stringify(item.path) === JSON.stringify(path))
    if (!node) throw new Error('Node/action was not advertised in this snapshot')
    return { node, target: snapshot.target }
  }

  async elementActions(ref: TreeRef, signal: AbortSignal) {
    return (await this.treeElement(ref, signal)).node.actions
  }

  /** Only standalone key/button events have no tree. Node writes consume the validated tree before dispatch. */
  async accessibilityOperation(ref: TreeRef | undefined, request: { operation: string; [key: string]: unknown }, signal: AbortSignal) {
    this.writable()
    if (!this.config.accessibility) throw new Error('Accessibility is disabled in this deployment')
    const edit = request.operation === 'set_value' || request.operation === 'select_text'
    if (edit !== Boolean(ref) || (!edit && !['key_event', 'toggle_mouse'].includes(request.operation))) {
      throw new Error('Invalid accessibility operation or missing tree snapshotId')
    }
    const element = ref && await this.treeElement(ref, signal)
    // Resolving a target may outlive an operator change to the volatile setting.
    signal.throwIfAborted()
    this.writable()
    this.snapshots.clear()
    const command = element ? { ...request, ...this.accessibilityRequest(element.target), node: element.node } : request
    return z.object({ dispatched: z.literal(true) }).parse(await this.desktop.tree(command, signal))
  }

  /** Activate only a node/action pair advertised by this Agent's prior tree.
   * @param id - tree snapshot capability.
   * @param path - exact child-index path in that tree.
   * @param action - advertised AT-SPI action name.
   * @param owner - invoking Agent.
   * @param signal - invocation cancellation.
   * @returns application dispatch acknowledgement.
   */
  async activate(id: z.infer<typeof SnapshotId>, path: number[], action: string | undefined, owner: object | undefined, signal: AbortSignal) {
    this.writable()
    const { node, target } = await this.treeElement({ id, path, owner }, signal)
    if (action === undefined && !node.actions.length) return { dispatched: false }
    const selected = action ?? node.actions[0]!
    if (!node.actions.includes(selected)) throw new Error('The node does not advertise that action')
    signal.throwIfAborted()
    this.writable()
    this.snapshots.clear()
    return z.object({ dispatched: z.literal(true) }).parse(await this.desktop.activate({ ...this.accessibilityRequest(target), operation: 'act', node, action: selected }, signal))
  }

  releaseOwner(owner: object) {
    for (const [id, snapshot] of this.snapshots) if (snapshot.owner === owner) this.snapshots.delete(id)
    return this.desktop.releaseOwner?.(owner)
  }

  /** Stop pending input before the plugin releases the exclusive provider slot. */
  async dispose(): Promise<void> { await this.live.dispose(); await this.queue.dispose(); this.snapshots.clear(); await this.desktop.dispose?.() }

  private writable(): void { if (this.config.readOnly.get()) throw new Error('Desktop is read-only; enable input in trusted plugin Settings first') }
  private independentAccessibility() { return this.desktop.name === 'generic' || this.desktop.name === 'portal' }
  private async accessibleTargets(signal: AbortSignal): Promise<SemanticTarget[]> {
    if (!this.config.accessibility || this.config.allowedAppIds.length) return []
    const timeoutMs = Math.min(2000, this.config.commandTimeoutMs)
    const list = AccessibleList.parse(await this.desktop.tree({ operation: 'list_accessible', maxNodes: this.config.maxTreeNodes,
      maxTextLength: this.config.maxTextLength, timeoutMs }, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])))
    return list.targets.map(({ pid, title }) => ({ pid, title, id: 2 ** 50 + targetId('atspi', JSON.stringify([pid, title])) }))
  }
  private async semanticTarget(id: number, signal: AbortSignal, observed?: DesktopState): Promise<SemanticTarget> {
    if (!this.config.accessibility) throw new Error('Accessibility is disabled in this deployment')
    if (this.independentAccessibility()) {
      const matches = (await this.accessibleTargets(signal)).filter(target => target.id === id)
      if (matches.length !== 1) throw new Error('Use an unambiguous ID from niri_observe.accessibilityTargets')
      return matches[0]!
    }
    const frame = frameFor(observed ?? await this.state(signal), id, 'output')
    if (frame.window.pid === null || frame.window.title === null) throw new Error('AT-SPI requires a window PID and title')
    return { id, pid: frame.window.pid, title: frame.window.title, fingerprint: frame.fingerprint }
  }
  private accessibilityRequest({ pid, title }: SemanticTarget) {
    return { pid, title, maxNodes: this.config.maxTreeNodes, maxDepth: this.config.maxTreeDepth, maxTextLength: this.config.maxTextLength, timeoutMs: this.config.commandTimeoutMs }
  }
  private remember(snapshot: Snapshot): z.infer<typeof SnapshotId> {
    for (const [id, item] of this.snapshots) if (item.expires <= Date.now()) this.snapshots.delete(id)
    while (this.snapshots.size >= this.config.maxSnapshots) this.snapshots.delete(this.snapshots.keys().next().value!)
    const id = SnapshotId.parse(randomUUID())
    this.snapshots.set(id, snapshot)
    return id
  }
  private async current(id: z.infer<typeof SnapshotId>, owner: object | undefined, signal: AbortSignal): Promise<Snapshot> {
    const snapshot = this.snapshots.get(id)
    if (!snapshot || snapshot.owner !== owner || snapshot.expires <= Date.now()) throw new Error('Unknown, expired, consumed, or foreign snapshotId; observe again')
    await this.revalidate(snapshot, signal)
    signal.throwIfAborted()
    if (this.snapshots.get(id) !== snapshot) throw new Error('Snapshot invalidated during validation. Observe again.')
    return snapshot
  }

  private async revalidate(snapshot: Snapshot, signal: AbortSignal) {
    const changed = snapshot.kind === 'tree'
      ? JSON.stringify(await this.semanticTarget(snapshot.target.id, signal)) !== JSON.stringify(snapshot.target)
      : frameFor(await this.state(signal, snapshot.owner, snapshot.frame.window.id), snapshot.frame.window.id, snapshot.frame.area, snapshot.frame.region).fingerprint !== snapshot.frame.fingerprint
    if (changed) throw new Error('Focus, identity or window geometry changed; observe again')
    if (snapshot.expires <= Date.now()) throw new Error('Snapshot expired during validation; observe again')
  }
}
