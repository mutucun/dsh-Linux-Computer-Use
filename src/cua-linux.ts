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
import { SCROLL_UNITS_PER_LINE } from './input.ts'
import { windowVisibility, type DesktopState } from './state.ts'

type LinuxCuaOptions = { backend: DesktopBackend; config: Config }
type Request = { id: string; method: string; params: Record<string, any> }
type TreeNode = { path: number[]; name: string; role: string; actions: string[] }
type Snapshot = { appHandle: string; windowId: string; backendSnapshotId: string; nodes: TreeNode[]; byElement: Map<string, number> }

type SupportedModifier = 'ctrl' | 'alt' | 'shift' | 'logo' | 'altgr'
const MODIFIERS: Record<string, SupportedModifier> = {
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', win: 'logo', command: 'logo',
}
function modifiers(names: string[] | undefined): SupportedModifier[] {
  if (!names?.length) return []
  return names.map(name => {
    const mapped = MODIFIERS[name]
    if (!mapped) throw new Error(`Unsupported modifier: ${name}`)
    return mapped
  })
}

/** The host sends window units. Also accept ratios from direct protocol clients. */
function point(p: Record<string, any>, image: { width: number; height: number }) {
  const relative = p.relative === true || p.normalized === true
  const convert = (value: number, size: number) => {
    if (!Number.isFinite(value)) throw new Error('Coordinates are not finite')
    if (!relative) return value
    if (value < 0 || value > 1000) throw new Error('Coordinates are outside the window')
    return Math.min(value * size / 1000, size - 1)
  }
  const x = convert(p.x, image.width)
  const y = convert(p.y, image.height)
  return { x, y }
}

/** CUA deltas are wheel lines, positive towards content above or left; Input amounts are scroll pixels, positive down or right. */
function scrollAction(p: Record<string, any>, image: { width: number; height: number }) {
  const deltaX = Number(p.deltaLinesX ?? 0)
  const deltaY = Number(p.deltaLinesY ?? 0)
  const vertical = deltaY !== 0 || deltaX === 0
  return { kind: 'scroll', ...point(p, image), amount: -(vertical ? deltaY : deltaX) * SCROLL_UNITS_PER_LINE, button: 'left', axis: vertical ? 'vertical' : 'horizontal' }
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

function capabilities(config: Config) {
  return {
    platform: 'linux', permissions: { accessibility: config.accessibility, screenRecording: true },
    appLevelAccessibility: false, systemInput: false, keyboard: ['window'], sessionLocked: false,
    methods: ['getCapabilities', 'listApps', 'findApps', 'getApp', 'activate', 'show', 'listWindows', 'getState',
      'listActions', 'getActionSchema', 'performAction', 'invoke', 'setValue', 'selectText', 'mouseMove', 'click',
      'typeText', 'pressKey', 'sendKeyEvent', 'toggleMouse', 'paste', 'scroll', 'drag', 'screenshot'],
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

function snapshotNode(snapshots: Map<string, Snapshot>, p: Record<string, any>): TreeNode {
  const snapshot = snapshots.get(p.snapshotId)
  if (!snapshot) throw new Error('Unknown or stale CUA snapshotId; read the accessibility tree again')
  if (p.windowId !== undefined && p.windowId !== snapshot.windowId) throw new Error('Snapshot belongs to another window')
  const index = snapshot.byElement.get(p.elementId)
  if (index === undefined) throw new Error('Unknown elementId from this snapshot')
  return snapshot.nodes[index]!
}

async function operation(request: Request, options: LinuxCuaOptions, owner: object, snapshots: Map<string, Snapshot>, signal: AbortSignal): Promise<JsonValue> {
  const { backend } = options
  if (request.method === 'getCapabilities') return capabilities(options.config) as any
  const state = await backend.state(signal, owner)
  signal.throwIfAborted()
  const p = request.params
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
    const tree = await backend.tree(chooseWindow().id, owner, signal) as any
    const nodes = (tree.nodes ?? []) as TreeNode[]
    const snapshotId = `linux-snapshot:${randomUUID()}`
    const byElement = new Map<string, number>()
    const lines = nodes.map((node, index) => {
      const element = `e${index + 1}`; byElement.set(element, index)
      const actions = node.actions?.length ? ` actions=[${node.actions.join(', ')}]` : ''
      return `${'  '.repeat(Math.min(node.path?.length ?? 0, 20))}${element} ${node.role ?? 'element'} ${JSON.stringify(node.name ?? '')}${actions}`
    })
    for (const [key, value] of snapshots) if (value.appHandle === p.appHandle) snapshots.delete(key)
    snapshots.set(snapshotId, { appHandle: p.appHandle, windowId: p.windowId, backendSnapshotId: tree.snapshotId, nodes, byElement })
    return { appHandle: p.appHandle, windowId: p.windowId, snapshotId, tree: lines.join('\n'), windows: [], truncated: Boolean(tree.truncated) } as any
  }
  if (request.method === 'getActionSchema') return { type: 'object', properties: { argument: {} }, required: [], additionalProperties: false } as any
  if (request.method === 'listActions') return snapshotNode(snapshots, p).actions as any
  if (request.method === 'invoke' || request.method === 'performAction') {
    const node = snapshotNode(snapshots, p)
    const action = request.method === 'invoke' ? node.actions[0] : p.action as string
    if (request.method === 'invoke' && !action) return { dispatched: false } as any
    if (!action || !node.actions.includes(action)) throw new Error('The node does not advertise that action')
    const snapshot = snapshots.get(p.snapshotId)!
    await backend.activate(snapshot.backendSnapshotId as any, node.path, action, owner, signal)
    snapshots.delete(p.snapshotId)
    return { dispatched: true } as any
  }
  if (request.method === 'setValue' || request.method === 'selectText') {
    const snapshot = snapshots.get(p.snapshotId)
    const node = snapshotNode(snapshots, p)
    if (request.method === 'setValue') {
      await backend.accessibilityOperation(numericWindow(snapshot!.windowId),
        { operation: 'set_value', node, value: p.value }, signal)
    } else {
      await backend.accessibilityOperation(numericWindow(snapshot!.windowId), { operation: 'select_text', node,
        text: p.text, prefix: p.prefix, suffix: p.suffix, selectionType: p.selectionType }, signal)
    }
    return { dispatched: true } as any
  }
  if (request.method === 'sendKeyEvent') {
    await backend.accessibilityOperation(undefined, { operation: 'key_event', key: p.key, direction: p.direction }, signal)
    return { dispatched: true } as any
  }
  if (request.method === 'toggleMouse') {
    const target = appWindows(p.appHandle).find((w: any) => windowId(w.id) === p.windowId)
    if (!target) throw new Error('Window not found')
    const box = bounds(state, target)
    await backend.accessibilityOperation(undefined, { operation: 'toggle_mouse', button: p.mouseButton,
      direction: p.direction, x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) },
      signal)
    return { dispatched: true } as any
  }
  if (request.method === 'typeText' || request.method === 'paste' || request.method === 'pressKey') {
    const target = chooseWindow()
    const cap = await backend.captureForInput(target.id, owner, signal, state)
    await backend.input(cap.snapshotId, request.method === 'pressKey'
      ? { kind: 'key', key: p.key, modifiers: modifiers(p.modifiers) }
      : { kind: 'text', text: p.text }, owner, signal)
    return { dispatched: true } as any
  }
  if (request.method === 'click' || request.method === 'mouseMove' || request.method === 'scroll' || request.method === 'drag') {
    const target = appWindows(p.appHandle).find((w: any) => windowId(w.id) === p.windowId)
    if (!target) throw new Error('Window not found')
    const image = await backend.captureForInput(target.id, owner, signal, state)
    const end = request.method === 'drag' ? point({ ...p, x: p.toX, y: p.toY }, image) : undefined
    const action = request.method === 'scroll' ? scrollAction(p, image)
      : request.method === 'click' ? { kind: 'click', ...point(p, image), button: p.mouseButton ?? 'left', axis: 'vertical' }
      : request.method === 'mouseMove' ? { kind: 'move', ...point(p, image), button: 'left', axis: 'vertical' }
      : { kind: 'drag', ...point({ ...p, x: p.fromX, y: p.fromY }, image), toX: end!.x, toY: end!.y, button: p.mouseButton ?? 'left', axis: 'vertical' }
    await backend.input(image.snapshotId, action as any, owner, signal)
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

export async function installLinuxCua(ctx: Context, options: LinuxCuaOptions) {
  // Load the official CUA package only when the host actually provides it:
  // older DSH releases and unit tests do not carry its 0.3 peer graph.
  const { CuaConfig, installCua } = await import('@deepseek-ai/dsh-cua')
  const config = CuaConfig({ requireSystemInputApproval: false, agentPreset: false, offerSkill: true,
    allowedApps: [], standaloneRunCode: {}, blockSystemInput: true }) as OfficialCuaConfig
  const backend: CuaBackend = {
    helperPath: fileURLToPath(new URL('../helper/desktop.py', import.meta.url)),
    createChannel: (_owner, _config: NativeClientConfig) => createLinuxCuaChannel(options),
    getGuidance: () => 'Linux Computer Use selects applications and windows, reads accessibility trees and dispatches guarded screenshot-coordinate input.',
    capabilities: { ...capabilities(options.config), methods: capabilities(options.config).methods as any } as any,
    permissionParameters: () => ({}),
  }
  return installCua(ctx, config, backend)
}
