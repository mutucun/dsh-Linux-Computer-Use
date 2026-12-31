/** Official DSH CUA provider backed by the existing Linux Desktop module. */
import { createHash, randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { CuaBackend, CuaConfig as OfficialCuaConfig } from '@deepseek-ai/dsh-cua'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { NativeChannel, NativeClientConfig } from '@deepseek-ai/dsh-cua/native-client'
import type { DesktopBackend } from './backend.ts'
import type { Config } from './config.ts'
import { Input, SCROLL_UNITS_PER_LINE } from './input.ts'
import { windowVisibility, type DesktopState } from './state.ts'

type LinuxCuaOptions = { backend: DesktopBackend; config: Config }
type Request = { id: string; method: string; params: Record<string, any> }
type Snapshot = { appHandle: string; windowId: string; backendSnapshotId: Awaited<ReturnType<DesktopBackend['tree']>>['snapshotId'];
  paths: Map<string, number[]> }

type SupportedModifier = 'ctrl' | 'alt' | 'shift' | 'logo' | 'altgr'
const MODIFIERS: Record<string, SupportedModifier> = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', win: 'logo', command: 'logo',
}
function modifiers(names: string[] | undefined): SupportedModifier[] {
  if (!names?.length) return []
  return names.map(name => {
    const mapped = Object.hasOwn(MODIFIERS, name) ? MODIFIERS[name] : undefined
    if (!mapped) throw new Error(`Unsupported modifier: ${name}`)
    return mapped
  })
}

const MAX_HOLD_MS = 5000

/** Validate Linux-specific constraints before acquiring a guard or opening a portal. */
function validateOptions({ method, params: p }: Request) {
  if (p.useSystemInput === true) throw new Error('Linux CUA does not support explicit useSystemInput')
  if (method === 'paste' && p.format !== undefined && p.format !== 'text') {
    throw new Error('Linux supports plain text only, not html paste')
  }
  if (method === 'performAction' && p.argument !== undefined) throw new Error('AT-SPI actions do not accept an argument')
  if (method === 'performAction' && (typeof p.action !== 'string' || !p.action)) throw new Error('Missing action name')
  if ((method === 'sendKeyEvent' || method === 'toggleMouse') && !['up', 'down'].includes(p.direction)) {
    throw new Error('Invalid direction. Use down or up.')
  }
  if (method === 'getState') {
    for (const field of ['showDiff', 'includeMenus', 'details']) {
      if (p[field] !== undefined && p[field] !== false) throw new Error(`Linux AT-SPI does not support ${field}. Request the standard tree.`)
    }
    for (const field of ['maxDepth', 'maxElements']) {
      if (p[field] !== undefined && (!Number.isSafeInteger(p[field]) || p[field] < 1)) throw new Error(`Invalid ${field}`)
    }
  }
  if (method !== 'click' && method !== 'drag' && method !== 'mouseMove' && method !== 'scroll') return
  if (p.moveBy !== undefined) throw new Error('moveBy is unavailable on Linux. Supply an absolute window point.')
  if (p.elementId !== undefined) throw new Error('Pointer input requires coordinates. Use invoke for an advertised elementId action.')
  if (p.modifiers !== undefined && (!Array.isArray(p.modifiers) || p.modifiers.length > 0)) {
    throw new Error('Linux pointer input does not support keyboard modifiers')
  }
  if (p.clickCount !== undefined && (method !== 'click' || ![1, 2].includes(p.clickCount))) throw new Error('Invalid clickCount')
  if (p.clickCount === 2 && (p.mouseButton ?? 'left') !== 'left') throw new Error('Only the left button supports clickCount 2')
  if (p.holdMs !== undefined && (method !== 'click' || !Number.isInteger(p.holdMs) || p.holdMs < 0 || p.holdMs > MAX_HOLD_MS)) {
    throw new Error(`holdMs must be an integer from 0 to ${MAX_HOLD_MS} for each click`)
  }
  if (p.mouseButton !== undefined && !['left', 'middle', 'right'].includes(p.mouseButton)) throw new Error('Invalid mouseButton')
  const ratio = p.normalized === true || p.relative === true
  const coords = method === 'drag' ? [p.fromX, p.fromY, p.toX, p.toY] : [p.x, p.y]
  if (coords.some(n => !Number.isFinite(n) || n < 0 || (ratio && (!Number.isInteger(n) || n > 999)))) {
    throw new Error('Invalid pointer coordinates. Window thousandths must be integers from 0 to 999.')
  }
  if (method === 'scroll') {
    const { deltaLinesX = 0, deltaLinesY = 0 } = p
    if ((!deltaLinesX && !deltaLinesY) || [deltaLinesX, deltaLinesY].some(n => !Number.isInteger(n) || Math.abs(n) > 10)) {
      throw new Error('Invalid deltaLines pair. Use integers from -10 to 10, with at least one nonzero axis.')
    }
  }
}

/** The host sends window units. Also accept ratios from direct protocol clients. */
function point(p: Record<string, any>, image: { width: number; height: number }) {
  const relative = p.relative === true || p.normalized === true
  const convert = (value: number, size: number) => {
    if (!relative) return value
    return Math.min(value * size / 1000, size - 1)
  }
  const x = convert(p.x, image.width)
  const y = convert(p.y, image.height)
  return { x, y }
}

/** CUA deltas are wheel lines, positive towards content above or left; Input amounts are scroll pixels, positive down or right. */
function scrollAction(p: Record<string, any>, image: { width: number; height: number }) {
  const { deltaLinesX: x = 0, deltaLinesY: y = 0 } = p
  return { kind: 'scroll', ...point(p, image), button: 'left', axis: y ? 'vertical' : 'horizontal',
    amount: -(y || x) * SCROLL_UNITS_PER_LINE, ...(x && y ? { horizontalAmount: -x * SCROLL_UNITS_PER_LINE } : {}) } as const
}

const appHandle = (appId: string) => `linux-app:${Buffer.from(appId).toString('base64url')}`
const appIdOf = (handle: string) => handle.startsWith('linux-app:') ? Buffer.from(handle.slice(10), 'base64url').toString() : handle
const windowId = (id: number) => `linux-window:${id}`
const numericWindow = (value: unknown): number => {
  if (typeof value !== 'string' || !value.startsWith('linux-window:')) throw new Error('Invalid Linux window handle')
  const id = Number(value.slice(13))
  if (!Number.isSafeInteger(id)) throw new Error('Invalid Linux window handle')
  return id
}

function capabilities({ config, backend }: LinuxCuaOptions) {
  const accessibility = config.accessibility && backend.windowAccessibility
  return {
    platform: 'linux', permissions: { accessibility, screenRecording: true },
    appLevelAccessibility: false, systemInput: false, keyboard: ['window'], sessionLocked: false,
    methods: ['getCapabilities', 'listApps', 'findApps', 'getApp', 'activate', 'show', 'listWindows',
      ...(accessibility ? ['getState', 'listActions', 'getActionSchema', 'performAction', 'invoke', 'setValue', 'selectText',
        'sendKeyEvent', 'toggleMouse'] : []),
      'mouseMove', 'click', 'typeText', 'pressKey', 'paste', 'scroll', 'drag', 'screenshot'],
    coordinateSpace: 'screenshot-pixels', browser: false,
  }
}

function bounds(state: DesktopState, window: DesktopState['windows'][number]) {
  const { output } = windowVisibility(state, window)
  if (output && (window.targetKind === 'portal' || window.targetKind === 'output')) {
    return { x: output.x, y: output.y, width: output.width, height: output.height }
  }
  const position = window.layout.tile_pos_in_workspace_view
  if (!output || !position) return { x: 0, y: 0, width: window.layout.window_size[0], height: window.layout.window_size[1] }
  const [dx, dy] = window.layout.window_offset_in_tile
  return { x: output.x + Math.ceil(position[0] + dx), y: output.y + Math.ceil(position[1] + dy),
    width: Math.floor(window.layout.window_size[0]), height: Math.floor(window.layout.window_size[1]) }
}

// PR #5: the host compares these dimensions with the original PNG before scaling.
// Decoding and cropping stay in the existing capture pipeline.
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
function screenshotSize(data: Buffer, frame: { width: number; height: number; window: { targetKind?: string | undefined } }) {
  if (data.length >= 24 && data.subarray(0, 16).equals(pngHeader)) {
    const pixelWidth = data.readUInt32BE(16), pixelHeight = data.readUInt32BE(20)
    if (!pixelWidth || !pixelHeight) throw new Error('Empty PNG image')
    return { pixelWidth, pixelHeight }
  }
  if (frame.window.targetKind) throw new Error('Missing PNG dimensions')
  return { pixelWidth: frame.width, pixelHeight: frame.height }
}

function apps(state: any) {
  const groups = new Map<string, any[]>()
  for (const window of state.windows) {
    const id = window.app_id ?? (window.pid === null ? 'unknown' : `pid:${window.pid}`)
    const group = groups.get(id) ?? []
    group.push(window); groups.set(id, group)
  }
  return [...groups].map(([id, windows]) => ({ id: appHandle(id), identity: id, name: windows[0]?.title ?? id,
    bundleId: id, isRunning: true, pid: windows[0]?.pid ?? undefined }))
}

function snapshotNode(snapshots: Map<string, Snapshot>, p: Record<string, any>, owner: object) {
  const snapshot = snapshots.get(p.snapshotId)
  if (!snapshot) throw new Error('Unknown or stale CUA snapshotId; read the accessibility tree again')
  if (p.appHandle !== snapshot.appHandle) throw new Error('Snapshot belongs to another application')
  if (p.windowId !== undefined && p.windowId !== snapshot.windowId) throw new Error('Snapshot belongs to another window')
  const path = snapshot.paths.get(p.elementId)
  if (!path) throw new Error('Unknown elementId from this snapshot')
  return { id: snapshot.backendSnapshotId, path, owner }
}

async function operation(request: Request, options: LinuxCuaOptions, owner: object, snapshots: Map<string, Snapshot>, signal: AbortSignal): Promise<JsonValue> {
  const { backend } = options
  if (request.method === 'getCapabilities') return capabilities(options)
  const p = request.params
  // A read replaces the app's current tree even if it fails or returns only the window list.
  if (request.method === 'getState') {
    for (const [key, value] of snapshots) if (value.appHandle === p.appHandle) snapshots.delete(key)
  }
  validateOptions(request)
  if (request.method === 'getActionSchema') {
    // Both official validators require an argument schema. JSON Schema `not: {}` forbids any supplied value.
    return { type: 'object', properties: { argument: { not: {}, description: 'Omit argument for AT-SPI actions.' } },
      required: [], additionalProperties: false }
  }
  if (['listActions', 'invoke', 'performAction', 'setValue', 'selectText'].includes(request.method)) {
    const ref = snapshotNode(snapshots, p, owner)
    if (request.method === 'listActions') return backend.elementActions(ref, signal)
    const result = request.method === 'invoke' || request.method === 'performAction'
      ? await backend.activate(ref.id, ref.path, request.method === 'invoke' ? undefined : p.action, owner, signal)
      : await backend.accessibilityOperation(ref, request.method === 'setValue'
        ? { operation: 'set_value', value: p.value }
        : { operation: 'select_text', text: p.text, prefix: p.prefix, suffix: p.suffix, selectionType: p.selectionType }, signal)
    if (result.dispatched) snapshots.delete(p.snapshotId)
    return { dispatched: result.dispatched }
  }
  const state = await backend.state(signal, owner)
  signal.throwIfAborted()
  const appWindows = (handle: string) => state.windows.filter(w => (w.app_id ?? (w.pid === null ? 'unknown' : `pid:${w.pid}`)) === appIdOf(handle))
  const describeWindows = () => appWindows(p.appHandle).map(w => {
    const { isOnScreen, onCurrentSpace } = windowVisibility(state, w)
    return { windowId: windowId(w.id), appName: w.app_id ?? 'Linux application', title: w.title ?? '',
      bounds: bounds(state, w), isOnScreen, onCurrentSpace }
  })
  const chooseWindow = () => {
    const windows = appWindows(p.appHandle)
    if (p.windowId !== undefined) {
      const target = windows.find(w => windowId(w.id) === p.windowId)
      if (!target) throw new Error('Window not found')
      return target
    }
    const visible = windows.filter(w => windowVisibility(state, w).isOnScreen)
    const focused = visible.filter(w => w.is_focused)
    if (focused.length === 1) return focused[0]!
    if (visible.length === 1) return visible[0]!
    if (!windows.length) throw new Error('Window not found')
    throw new Error('No unambiguous visible window. Specify windowId or focus the target first.')
  }
  if (request.method === 'listApps') return apps(state) as any
  if (request.method === 'findApps') return (apps(state) as any[])
    .filter(app => p.query == null || app.name.toLowerCase().includes(String(p.query).toLowerCase()) || app.identity.toLowerCase().includes(String(p.query).toLowerCase()))
    .slice(0, p.maxAppMatches)
    .map(app => ({ id: app.id, identity: app.identity, displayName: app.name, isRunning: app.isRunning, ...(app.pid === undefined ? {} : { pid: app.pid }) })) as any
  if (request.method === 'getApp') {
    const all = apps(state) as any[]; const selected = all.find(app => app.id === p.selector || app.identity === p.selector || app.name === p.selector)
    if (!selected) throw new Error('Application not found')
    return { appHandle: selected.id, name: selected.name, bundleId: selected.bundleId, running: true,
      authorization: { id: createHash('sha256').update(selected.identity).digest('hex'), name: selected.name } } as any
  }
  if (request.method === 'listWindows') return describeWindows() as any
  if (request.method === 'activate' || request.method === 'show') {
    const target = chooseWindow()
    await backend.windowAction({ windowId: target.id, expectedAppId: target.app_id, action: 'focus' }, signal, owner)
    return { dispatched: true, windowId: windowId(target.id), foregroundChanged: null } as any
  }
  if (request.method === 'screenshot') {
    const id = numericWindow(p.windowId)
    const target = appWindows(p.appHandle).find(w => w.id === id)
    if (!target) throw new Error('Window not found')
    const output = target.targetKind === 'portal' || target.targetKind === 'output'
    const { data, frame } = await backend.nativeCapture(id, signal, output ? 'output' : 'window', state, owner)
    const box = output ? { x: frame.outputX, y: frame.outputY, width: frame.width, height: frame.height } : bounds(state, frame.window)
    return { mimeType: 'image/png', data: data.toString('base64'), ...screenshotSize(data, frame),
      windowId: p.windowId, bounds: box, coordinateSpace: 'window-pixels' } as any
  }
  if (request.method === 'getState') {
    if (p.windowId === undefined) {
      const windows = describeWindows()
      return { appHandle: p.appHandle, windowId: null, snapshotId: `linux-snapshot:${randomUUID()}`,
        tree: windows.map(w => `${w.windowId} ${w.title}`).join('\n'), windows, truncated: false } as any
    }
    const tree = await backend.tree(chooseWindow().id, owner, signal, {
      observed: state, maxElements: p.maxElements, maxDepth: p.maxDepth,
    })
    const snapshotId = `linux-snapshot:${randomUUID()}`
    const paths = new Map<string, number[]>()
    const lines = tree.nodes.map((node, index) => {
      const element = `e${index + 1}`; paths.set(element, node.path)
      const actions = node.actions?.length ? ` actions=[${node.actions.join(', ')}]` : ''
      return `${'  '.repeat(Math.min(node.path?.length ?? 0, 20))}${element} ${node.role ?? 'element'} ${JSON.stringify(node.name ?? '')}${actions}`
    })
    if (snapshots.size >= options.config.maxSnapshots) snapshots.delete(snapshots.keys().next().value!)
    snapshots.set(snapshotId, { appHandle: p.appHandle, windowId: p.windowId, backendSnapshotId: tree.snapshotId, paths })
    const windows = describeWindows().filter(w => w.windowId === p.windowId)
    return { appHandle: p.appHandle, windowId: p.windowId, snapshotId, tree: lines.join('\n'), windows, truncated: tree.truncated }
  }
  if (request.method === 'sendKeyEvent' || request.method === 'toggleMouse') {
    const target = chooseWindow()
    // A release must still be possible when a press changed focus.
    if (p.direction === 'down' && (!target.is_focused || !windowVisibility(state, target).isOnScreen)) {
      throw new Error('Focus the visible target before sending a key or button press')
    }
    const box = bounds(state, target)
    await backend.accessibilityOperation(undefined, request.method === 'sendKeyEvent'
      ? { operation: 'key_event', key: p.key, direction: p.direction }
      : { operation: 'toggle_mouse', button: p.mouseButton, direction: p.direction,
        x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }, signal)
    return { dispatched: true }
  }
  if (request.method === 'typeText' || request.method === 'paste' || request.method === 'pressKey') {
    const target = chooseWindow()
    const action = Input.parse(request.method === 'pressKey'
      ? { kind: 'key', key: p.key, modifiers: modifiers(p.modifiers) }
      : { kind: 'text', text: p.text })
    const cap = await backend.captureForInput(target.id, owner, signal, state)
    await backend.input(cap.snapshotId, action, owner, signal)
    return { dispatched: true } as any
  }
  if (request.method === 'click' || request.method === 'mouseMove' || request.method === 'scroll' || request.method === 'drag') {
    const target = appWindows(p.appHandle).find((w: any) => windowId(w.id) === p.windowId)
    if (!target) throw new Error('Window not found')
    const image = await backend.captureForInput(target.id, owner, signal, state)
    const end = request.method === 'drag' ? point({ ...p, x: p.toX, y: p.toY }, image) : undefined
    const action: Parameters<DesktopBackend['input']>[1] = request.method === 'scroll' ? scrollAction(p, image)
      : request.method === 'click' ? { kind: 'click', ...point(p, image), button: p.mouseButton ?? 'left', axis: 'vertical',
        clickCount: p.clickCount ?? 1, holdMs: p.holdMs ?? 0 }
      : request.method === 'mouseMove' ? { kind: 'move', ...point(p, image), button: 'left', axis: 'vertical' }
      : { kind: 'drag', ...point({ ...p, x: p.fromX, y: p.fromY }, image), toX: end!.x, toY: end!.y, button: p.mouseButton ?? 'left', axis: 'vertical' }
    await backend.input(image.snapshotId, action, owner, signal)
    return request.method === 'mouseMove'
      ? { dispatched: true, hoverRoute: 'system-pointer', systemPointerMoved: true } as any
      : { dispatched: true } as any
  }
  throw new Error(`Linux CUA method ${request.method} is not implemented`)
}

export function createLinuxCuaChannel(options: LinuxCuaOptions): NativeChannel {
  const input = new PassThrough(); const output = new PassThrough(); const owner = {}
  const snapshots = new Map<string, Snapshot>()
  const pending = new Map<string, AbortController>()
  let resolveClosed!: (cleanup: Promise<void> | undefined) => void
  const done = new Promise<void>(resolve => { resolveClosed = resolve })
  let buffer = ''; let closed = false
  function finish() {
    if (!closed || pending.size || output.writableEnded) return
    snapshots.clear()
    output.end()
    resolveClosed(options.backend.releaseOwner?.(owner))
  }
  function close() {
    if (closed) return
    closed = true
    for (const controller of pending.values()) controller.abort()
    if (!input.writableEnded) input.end()
    finish()
  }
  async function dispatch(raw: string) {
    let id = 'invalid'
    try {
      const request = JSON.parse(raw) as Request & { type?: string }
      id = request.id
      if (request.type === 'cancel') { pending.get(id)?.abort(); return }
      if (request.type === 'dispatch') return
      if (pending.has(id)) throw new Error('Duplicate CUA request id')
      const controller = new AbortController()
      pending.set(id, controller)
      try {
        const result = await options.backend.queue.run(controller.signal,
          signal => operation(request, options, owner, snapshots, signal),
          request.method === 'screenshot' ? options.backend.captureTimeoutMs : undefined)
        if (!closed) output.write(JSON.stringify({ id, result }) + '\n')
      } finally {
        pending.delete(id)
        finish()
      }
    } catch (error) {
      if (!closed) output.write(JSON.stringify({ id, error: { code: 'LINUX_CUA', message: String(error) } }) + '\n')
    }
  }
  // Keep parsing control frames while the desktop queue is occupied.
  input.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk; let line
    while ((line = buffer.indexOf('\n')) >= 0) {
      const raw = buffer.slice(0, line); buffer = buffer.slice(line + 1)
      if (raw && !closed) void dispatch(raw)
    }
  }).on('end', close)
  return { stdin: input, stdout: output, done, close, waitForClose: () => done }
}

export async function installLinuxCua(ctx: Context, options: LinuxCuaOptions & { presetTools: boolean }) {
  // Load the official CUA package only when the host actually provides it:
  // older DSH releases and unit tests do not carry its 0.3 peer graph.
  const { CuaConfig, installCua } = await import('@deepseek-ai/dsh-cua')
  const config = CuaConfig({ agentPreset: options.presetTools ? 'ptc' : false, offerSkill: true,
    maxClickHoldMs: MAX_HOLD_MS, maxElements: options.config.maxTreeNodes, maxDepth: options.config.maxTreeDepth,
    allowedApps: [], standaloneRunCode: {}, blockSystemInput: true }) as OfficialCuaConfig
  const backend: CuaBackend = {
    helperPath: fileURLToPath(new URL('../helper/desktop.py', import.meta.url)),
    createChannel: (_owner, _config: NativeClientConfig) => createLinuxCuaChannel(options),
    getGuidance: kind => [
      kind === 'standalone' ? 'In cua_run_code, await cua.getApp(id) and await app.getWindow(windowId). Reuse these objects across calls.'
        : 'With cua, select an app with getApp, then choose a window from listWindows.',
      'Linux input affects the foreground desktop. Focus the target and observe again after each action. Do not request useSystemInput.',
      'Use screenshot pixels or normalized window coordinates. Linux does not support moveBy, pointer modifiers, elementId pointer targets or HTML paste.',
      options.backend.windowAccessibility ? 'Read a fresh window tree after a write. Use invoke for advertised actions. Omit argument, details, includeMenus and showDiff.'
        : 'Window accessibility is unavailable here. Use screenshots for observation.',
    ].join(' '),
    capabilities: capabilities(options) as CuaBackend['capabilities'],
    permissionParameters: () => ({}),
  }
  return installCua(ctx, config, backend)
}
