import { expect, it, vi } from 'vitest'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { ActionNamesResult, ActionResult, CapabilitiesResult, NativeAppsResult, NativeScreenshotResult, StateResult, WindowsResult } from '@deepseek-ai/dsh-cua/protocol'
import { createCuaApi } from '@deepseek-ai/dsh-cua/api'
import { createLinuxCuaChannel } from '../src/cua-linux.ts'
import { DesktopQueue } from '../src/commands.ts'
import { DesktopBackend } from '../src/backend.ts'
import { portalFixture } from './kwin-fixture.ts'
import type { Desktop } from '../src/desktop.ts'
import { Config } from '../src/config.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'

function fakeBackend() {
  const window = { id: 7, title: 'Editor', app_id: 'org.test.Editor', pid: 42, workspace_id: 1,
    output: 'DP-1', is_focused: true, visible: true,
    layout: { tile_pos_in_workspace_view: [10, 20], window_offset_in_tile: [0, 0], window_size: [640, 480] } }
  const state = { windows: [window], workspaces: [{ id: 1, idx: 1, name: '1', output: 'DP-1', is_active: true }],
    outputs: { 'DP-1': { logical: { x: 0, y: 0, width: 1280, height: 720, scale: 1, transform: 'Normal' as const } } } }
  const calls: unknown[] = []
  const backend = {
    windowAccessibility: true,
    queue: new DesktopQueue(8, 5_000),
    state: async () => state,
    nativeCapture: async () => ({ data: Buffer.from('png'), frame: { window, output: 'DP-1', outputX: 0, outputY: 0, width: 640, height: 480 } }),
    captureForInput: async () => ({ snapshotId: 'snap-1', width: 800, height: 600 }),
    input: async (...args: unknown[]) => { calls.push(['input', ...args]); return { dispatched: true } },
    windowAction: async (...args: unknown[]) => { calls.push(['windowAction', ...args]) },
    tree: async () => ({ snapshotId: 'backend-tree-1', nodes: [
      { path: [], name: 'Editor', role: 'frame', actions: [] },
      { path: [0], name: 'Increment', role: 'push button', actions: ['click'] },
    ], truncated: false }),
    accessibilityOperation: async (...args: unknown[]) => { calls.push(['accessibilityOperation', ...args]); return { dispatched: true } },
  } as any
  return { backend, calls }
}

async function reply(channel: ReturnType<typeof createLinuxCuaChannel>, request: object) {
  const stream = channel.stdout
  const result = new Promise<any>((resolve, reject) => {
    let text = ''
    const onData = (chunk: Buffer) => {
      text += chunk.toString()
      const index = text.indexOf('\n')
      if (index < 0) return
      stream.off('data', onData)
      try { resolve(JSON.parse(text.slice(0, index))) } catch (error) { reject(error) }
    }
    stream.on('data', onData)
  })
  channel.stdin.write(JSON.stringify({ id: 'test', ...request }) + '\n')
  return result
}

it('serializes CUA with foreground tools and cancels a waiting request before dispatch', async () => {
  const { backend, calls } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: true } as any })
  const gate = Promise.withResolvers<void>()
  const active = backend.queue.run(new AbortController().signal, () => gate.promise)
  const state = vi.spyOn(backend, 'state')
  try {
    const waiting = reply(channel, { method: 'sendKeyEvent', params: { key: 'Return', direction: 'down' } })
    await nextTurn()
    expect(state).not.toHaveBeenCalled()
    channel.stdin.write(JSON.stringify({ type: 'cancel', id: 'test' }) + '\n')
    gate.resolve()
    await active
    expect((await waiting).error.message).toMatch(/cancel|abort/i)
    expect(calls).toEqual([])
    const result = await reply(channel, { method: 'listApps', params: {} })
    expect(result.result).toHaveLength(1)
  } finally {
    gate.resolve()
    channel.close()
    await channel.waitForClose()
    await backend.queue.dispose()
  }
})

it('keeps CUA tree reads available but guards every supplementary AT-SPI write', async () => {
  let readOnly = true
  const config = { readOnly: { get: () => readOnly }, accessibility: true, allowedAppIds: [], maxSnapshots: 8,
    snapshotTtlMs: 30_000, maxPendingCalls: 8, commandTimeoutMs: 5_000 } as unknown as Config
  const { backend: source } = fakeBackend()
  const tree = vi.fn(async ({ operation }) => operation === 'tree' ? source.tree() : { dispatched: true })
  const desktop = { name: 'fixture', state: source.state, tree } as unknown as Desktop
  const backend = new DesktopBackend({ run: vi.fn() }, config, {} as AttachmentStore, desktop)
  const channel = createLinuxCuaChannel({ backend, config })
  try {
    const target = { appHandle: 'org.test.Editor', windowId: 'linux-window:7' }
    const state = await reply(channel, { method: 'getState', params: target })
    const { snapshotId } = StateResult.parse(state.result)
    const base = { ...target, snapshotId, elementId: 'e2' }
    const requests = [
      { method: 'setValue', params: { ...base, value: 'hello' } },
      { method: 'selectText', params: { ...base, text: 'Inc' } },
      { method: 'sendKeyEvent', params: { ...target, key: 'Return', direction: 'down' } },
      { method: 'toggleMouse', params: { ...target, mouseButton: 'left', direction: 'down' } },
    ]
    for (const request of requests) expect((await reply(channel, request)).error?.message).toContain('read-only')
    expect(tree).toHaveBeenCalledOnce()
    readOnly = false
    expect((await reply(channel, requests[0]!)).result).toEqual({ dispatched: true })
    readOnly = true
    expect((await reply(channel, requests[2]!)).error?.message).toContain('read-only')
    expect(tree).toHaveBeenCalledTimes(2)
  } finally {
    channel.close()
    await channel.waitForClose()
    await backend.dispose()
  }
})

it('maps Linux discovery and screenshot operations to the official CUA wire protocol', async () => {
  const { backend } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: true } as any })
  const capabilities = await reply(channel, { method: 'getCapabilities', params: {} })
  expect(CapabilitiesResult.parse(capabilities.result).platform).toBe('linux')
  const apps = await reply(channel, { method: 'listApps', params: {} })
  expect(NativeAppsResult.parse(apps.result)[0]).toMatchObject({ id: 'linux-app:b3JnLnRlc3QuRWRpdG9y', isRunning: true })
  const app = await reply(channel, { method: 'getApp', params: { selector: 'linux-app:b3JnLnRlc3QuRWRpdG9y' } })
  expect(app.result.authorization.id).toMatch(/^[a-f0-9]{64}$/)
  expect(app.result.authorization.name).toBe('Editor')
  const windows = await reply(channel, { method: 'listWindows', params: { appHandle: app.result.appHandle } })
  expect(WindowsResult.parse(windows.result)[0]).toMatchObject({ windowId: 'linux-window:7', title: 'Editor', isOnScreen: true })
  const screenshot = await reply(channel, { method: 'screenshot', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7' } })
  const shot = NativeScreenshotResult.parse(screenshot.result)
  expect(shot).toMatchObject({ mimeType: 'image/png', windowId: 'linux-window:7', pixelWidth: 640, pixelHeight: 480 })
  expect(Buffer.from(shot.data, 'base64').toString()).toBe('png')
  channel.close()
})

it('exposes accessibility element ids and maps invoke/performAction to the backend', async () => {
  const { channel, tree, close } = desktopChannel()
  const app = await reply(channel, { method: 'getApp', params: { selector: 'linux-app:b3JnLnRlc3QuRWRpdG9y' } })
  const state = await reply(channel, { method: 'getState', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7' } })
  const parsed = StateResult.parse(state.result)
  expect(parsed.tree).toContain('e2')
  expect(parsed.tree).toContain('Increment')
  const actions = await reply(channel, { method: 'listActions', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7', snapshotId: parsed.snapshotId, elementId: 'e2' } })
  expect(ActionNamesResult.parse(actions.result)).toEqual(['click'])
  const invoked = await reply(channel, { method: 'invoke', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7', snapshotId: parsed.snapshotId, elementId: 'e2' } })
  expect(ActionResult.parse(invoked.result).dispatched).toBe(true)
  expect(tree).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'act', action: 'click',
    node: expect.objectContaining({ path: [0], name: 'Increment' }) }), expect.any(AbortSignal))
  const state2 = await reply(channel, { method: 'getState', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7' } })
  const parsed2 = StateResult.parse(state2.result)
  const bad = await reply(channel, { method: 'performAction', params: { appHandle: app.result.appHandle, windowId: 'linux-window:7', snapshotId: parsed2.snapshotId, elementId: 'e2', action: 'nope' } })
  expect(bad.error.message).toContain('does not advertise')
  await close()
})

it('reports inactive workspaces consistently and selects the focused visible window in either order', async () => {
  const { backend } = fakeBackend()
  const state = await backend.state()
  state.workspaces.push({ ...state.workspaces[0], id: 2, is_active: false })
  const current = state.windows[0]
  const hidden = { ...current, id: 8, is_focused: false, workspace_id: 2 }
  const other = { ...current, id: 9, is_focused: false }
  const capture = vi.spyOn(backend, 'captureForInput')
  const channel = createLinuxCuaChannel({ backend, config: {} as Config })
  const params = { appHandle: current.app_id }
  try {
    for (const windows of [[hidden, other, current], [current, other, hidden]]) {
      state.windows = windows
      const list = WindowsResult.parse((await reply(channel, { method: 'listWindows', params })).result)
      const summary = StateResult.parse((await reply(channel, { method: 'getState', params })).result)
      expect(list.find(w => w.windowId === 'linux-window:8')).toMatchObject({ isOnScreen: false, onCurrentSpace: false })
      expect(summary.windows).toEqual(list)
      expect((await reply(channel, { method: 'typeText', params: { ...params, text: 'fixture' } })).result.dispatched).toBe(true)
      expect(capture.mock.calls.at(-1)?.[0]).toBe(7)
    }
    current.is_focused = false
    const ambiguous = await reply(channel, { method: 'pressKey', params: { ...params, key: 'Return' } })
    expect(ambiguous.error.message).toContain('windowId')
    expect(capture).toHaveBeenCalledTimes(2)
    const explicit = await reply(channel, { method: 'show', params: { ...params, windowId: 'linux-window:8' } })
    expect(explicit.result.windowId).toBe('linux-window:8')
    other.visible = false
    const only = await reply(channel, { method: 'activate', params })
    expect(only.result.windowId).toBe('linux-window:7')
    const wrong = await reply(channel, { method: 'getState', params: { appHandle: 'other.app', windowId: 'linux-window:7' } })
    expect(wrong.error.message).toContain('Window not found')
  } finally { channel.close(); await channel.waitForClose(); await backend.queue.dispose() }
})

it('converts relative coordinates and official modifier names for Linux input', async () => {
  const { backend, calls } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: true } as any })
  const app = await reply(channel, { method: 'getApp', params: { selector: 'linux-app:b3JnLnRlc3QuRWRpdG9y' } })
  const appHandle = app.result.appHandle
  await reply(channel, { method: 'click', params: { appHandle, windowId: 'linux-window:7', x: 500, y: 500, relative: true, mouseButton: 'left' } })
  const inputCall = calls.find(call => Array.isArray(call) && call[0] === 'input') as any
  expect(inputCall[2]).toMatchObject({ kind: 'click', x: 400, y: 300 })
  await reply(channel, { method: 'pressKey', params: { appHandle, windowId: 'linux-window:7', key: 'Return', modifiers: ['control', 'shift'] } })
  const keyCall = calls.filter(call => Array.isArray(call) && call[0] === 'input').at(-1) as any
  expect(keyCall[2]).toEqual({ kind: 'key', key: 'Return', modifiers: ['ctrl', 'shift'] })
  channel.close()
})

it('uses native CUA units once for 4K pointers and keeps stored-image scaling for normal tools', async () => {
  const { backend: source } = fakeBackend()
  const state = await source.state()
  const layout = state.windows[0].layout
  layout.window_size = [3840, 2160]
  layout.window_offset_in_tile = [2, 3]
  Object.assign(state.outputs['DP-1'].logical, { width: 4000, height: 2400, x: -4000, scale: 1.25 })
  const pointer = vi.fn(async (_event: unknown) => {})
  const capture = vi.fn(async () => Buffer.from('fixture'))
  const observe = vi.fn(async () => state)
  const desktop = { name: 'fixture', state: observe, capture, pointer } as unknown as Desktop
  const config = { readOnly: { get: () => false }, allowedAppIds: [], maxImageBytes: 1024, maxSnapshots: 8,
    snapshotTtlMs: 30_000, maxPendingCalls: 8, commandTimeoutMs: 5_000 } as unknown as Config
  const saveImage = vi.fn(async () => ({ attachmentId: 'fixture', width: 2730, height: 1536 }))
  const backend = new DesktopBackend({ run: vi.fn() }, config, { saveImage } as unknown as AttachmentStore, desktop)
  const channel = createLinuxCuaChannel({ backend, config })
  const target = { appHandle: 'org.test.Editor', windowId: 'linux-window:7' }
  const send = (method: string, params: object) => reply(channel, { method, params: { ...target, ...params } })
  try {
    const click = await send('click', { x: 1920, y: 1080 })
    expect(click.result?.dispatched).toBe(true)
    expect(pointer.mock.calls[0]?.[0]).toMatchObject({ point: { x: 1932, y: 1103 } })
    await send('drag', { fromX: 0, fromY: 0, toX: 3456, toY: 1944 })
    expect(pointer.mock.calls[1]?.[0]).toMatchObject({ point: { x: 12, y: 23 }, target: { x: 3468, y: 1967 } })
    await send('scroll', { x: 3839, y: 2159, deltaLinesY: -1 })
    expect(pointer.mock.calls[2]?.[0]).toMatchObject({ point: { x: 3851, y: 2182 } })
    expect((await send('mouseMove', { x: 3840, y: 10 })).error.message).toContain('outside')
    expect(pointer).toHaveBeenCalledTimes(3)
    expect(saveImage).not.toHaveBeenCalled()
    expect(capture).toHaveBeenCalled()
    const shot = await send('screenshot', {})
    expect(shot.result.bounds).toEqual({ x: -3988, y: 23, width: 3840, height: 2160 })
    const owner = {}; const signal = new AbortController().signal
    const stored = await backend.capture(7, owner, signal)
    await backend.input(stored.data.snapshotId, { kind: 'click', x: 1365, y: 768, button: 'left', axis: 'vertical' }, owner, signal)
    expect(pointer.mock.calls[3]?.[0]).toMatchObject({ point: { x: 1932, y: 1103 } })
    expect(saveImage).toHaveBeenCalledOnce()
    state.windows[0].is_focused = false
    expect((await send('click', { x: 0, y: 0 })).error.message).toContain('Focus')
    expect(pointer).toHaveBeenCalledTimes(4)
  } finally { channel.close(); await channel.waitForClose(); await backend.dispose() }
})

it('opens a monitor explicitly on its own CUA channel and reports real portal pixels alongside logical KWin bounds', async () => {
  const { backend, config, signal, requests, window, fixture } = portalFixture()
  const channel = createLinuxCuaChannel({ backend, config })
  const other = createLinuxCuaChannel({ backend, config })
  const list = async (target = channel) => NativeAppsResult.parse((await reply(target, { method: 'listApps', params: {} })).result)
  try {
    await backend.initialize(signal)
    const apps = await list()
    expect(apps).toHaveLength(1)
    expect(requests).toEqual([{ operation: 'probe' }])
    const monitor = { appHandle: apps[0]!.id, windowId: 'linux-window:0' }
    const selected = await reply(channel, { method: 'screenshot', params: monitor })
    expect(selected.error).toBeUndefined()
    expect(NativeScreenshotResult.parse(selected.result)).toMatchObject({ pixelWidth: 2560, pixelHeight: 1440,
      bounds: { x: -1280, y: 45, width: 1280, height: 720 } })
    const appHandle = (await list()).find(a => a.identity === window.appId)!.id
    const [editor] = WindowsResult.parse((await reply(channel, { method: 'listWindows', params: { appHandle } })).result)
    expect(editor?.bounds).toEqual({ x: -1260, y: 75, width: 640, height: 420 })
    const params = { appHandle, windowId: editor!.windowId }
    const image = await reply(channel, { method: 'screenshot', params })
    expect(NativeScreenshotResult.parse(image.result)).toMatchObject({ pixelWidth: 1280, pixelHeight: 840, bounds: editor!.bounds })
    expect(await list(other)).toHaveLength(1)
    expect((await reply(other, { method: 'screenshot', params })).error).toBeDefined()
    expect((await reply(channel, { method: 'click', params: { ...params, x: 100, y: 80 } })).result.dispatched).toBe(true)
    expect(requests.at(-1)).toMatchObject({ operation: 'pointer', x: 120, y: 110 })
    const start = requests.length
    expect((await reply(channel, { method: 'click', params: { ...params, x: 100, y: 80, clickCount: 2, holdMs: 40 } })).result.dispatched).toBe(true)
    expect(requests.slice(start).filter(r => r.operation === 'pointer').map(r => [r.x, r.y, r.holdMs])).toEqual([[120, 110, 40], [120, 110, 40]])
    window.clear = false
    const previous = requests.length
    expect((await reply(channel, { method: 'screenshot', params })).error).toBeDefined()
    expect(requests.slice(previous).some(r => r.operation === 'capture')).toBe(false)
    expect(requests.filter(r => r.operation === 'open')).toHaveLength(1)
    other.close(); await other.waitForClose()
    expect(fixture.closed).toBe(1)
    channel.close(); await channel.waitForClose()
    expect(fixture.closed).toBe(2)
  } finally {
    channel.close(); other.close()
    await Promise.all([channel.waitForClose(), other.waitForClose()])
    await backend.dispose()
  }
})

it('answers capability queries without accessing a display', async () => {
  const { backend } = fakeBackend()
  const state = vi.spyOn(backend, 'state')
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: false } as Config })
  try {
    const caps = CapabilitiesResult.parse((await reply(channel, { method: 'getCapabilities', params: {} })).result)
    expect(caps.platform).toBe('linux')
    expect(caps.permissions.accessibility).toBe(false)
    expect(caps.methods).toContain('pressKey')
    for (const method of ['getState', 'listActions', 'getActionSchema', 'performAction', 'invoke', 'setValue', 'selectText', 'sendKeyEvent', 'toggleMouse']) {
      expect(caps.methods).not.toContain(method)
    }
    expect(state).not.toHaveBeenCalled()
  } finally { channel.close(); await channel.waitForClose() }
})

it.each([
  ['mouseMove', { x: 2, y: 3, moveBy: true }, 'moveBy'],
  ['mouseMove', { x: -2, y: 3, moveBy: true }, 'moveBy'],
  ['click', { x: 2, y: 3, modifiers: ['ctrl'] }, 'modifiers'],
  ['drag', { fromX: 1, fromY: 2, toX: 3, toY: 4, modifiers: ['shift'] }, 'modifiers'],
  ['click', { x: 2, y: 3, clickCount: 3 }, 'clickCount'],
  ['click', { x: 2, y: 3, clickCount: 2, mouseButton: 'right' }, 'clickCount'],
  ['click', { x: 2, y: 3, holdMs: 5001 }, 'holdMs'],
  ['click', { x: 2, y: 3, useSystemInput: true }, 'useSystemInput'],
  ['click', { elementId: 'e2', snapshotId: 'old' }, 'elementId'],
  ['scroll', { x: 1, y: 1, deltaLinesX: 1, deltaLinesY: 11 }, 'deltaLines'],
  ['scroll', { x: 1, y: 1, deltaLinesX: 0, deltaLinesY: 0 }, 'deltaLines'],
  ['click', { normalized: true, x: 1000, y: 1 }, 'coordinates'],
  ['paste', { text: '<b>literal</b>', format: 'html' }, 'html'],
  ['getState', { showDiff: true }, 'showDiff'],
  ['getState', { includeMenus: true }, 'includeMenus'],
  ['getState', { details: true }, 'details'],
  ['performAction', { action: 'click', argument: {} }, 'argument'],
  ['pressKey', { key: 's', modifiers: ['constructor'] }, 'modifier'],
] as const)('rejects unsupported %s parameters before capture (%j)', async (method, extra, field) => {
  const { backend, calls } = fakeBackend()
  const capture = vi.spyOn(backend, 'captureForInput')
  const channel = createLinuxCuaChannel({ backend, config: Config({}) })
  try {
    const response = await reply(channel, { method, params: { appHandle: 'org.test.Editor', windowId: 'linux-window:7', ...extra } })
    expect(response.error?.message).toContain(field)
    expect(response.result).toBeUndefined()
    expect(capture).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  } finally { channel.close(); await channel.waitForClose(); await backend.queue.dispose() }
})

function desktopChannel() {
  const { backend: source } = fakeBackend()
  const config = { ...Config({}), readOnly: { get: () => false } } as Config
  const pointer = vi.fn<Desktop['pointer']>(async () => {})
  const tree = vi.fn(async (req: { operation: string }) => req.operation === 'tree' ? source.tree() : { dispatched: true })
  const desktop = { name: 'fixture', state: source.state, pointer, tree, activate: tree,
    capture: async () => Buffer.from('fixture') } as unknown as Desktop
  const backend = new DesktopBackend({ run: vi.fn() }, config, {} as AttachmentStore, desktop)
  const channel = createLinuxCuaChannel({ backend, config })
  const target = { appHandle: 'org.test.Editor', windowId: 'linux-window:7' }
  const send = (method: string, params: object = {}) => reply(channel, { method, params: { ...target, ...params } })
  const close = async () => { channel.close(); await channel.waitForClose(); await backend.dispose() }
  return { backend, channel, config, target, send, close, pointer, tree, desktop }
}

it('preserves both clicks, their hold durations, and signed scroll axes at the desktop boundary', async () => {
  const { send, pointer, close } = desktopChannel()
  try {
    const p = { x: 12, y: 9 }
    expect((await send('click', { ...p, mouseButton: 'left', clickCount: 2, holdMs: 45 })).result).toEqual({ dispatched: true })
    expect(pointer.mock.calls).toHaveLength(2)
    for (const [event] of pointer.mock.calls) expect(event).toMatchObject({ kind: 'click', button: 'left', holdMs: 45, point: { x: 22, y: 29 } })
    expect((await send('scroll', { ...p, deltaLinesX: 1, deltaLinesY: -2 })).result).toEqual({ dispatched: true })
    expect(pointer.mock.calls.slice(2).map(([e]) => [e.axis, e.amount])).toEqual([['vertical', 200], ['horizontal', -100]])
  } finally { await close() }
})

it.each(['focus', 'read-only', 'cancel', 'failure'] as const)('stops compound input on %s without replay', async change => {
  const { send, pointer, config, backend, channel, close } = desktopChannel()
  const state = await backend.state(new AbortController().signal)
  pointer.mockImplementationOnce(async () => {
    if (change === 'focus') state.windows[0]!.is_focused = false
    if (change === 'read-only') config.readOnly.get = () => true
    if (change === 'cancel') channel.stdin.write(JSON.stringify({ id: 'test', type: 'cancel' }) + '\n')
    if (change === 'failure') throw new Error('unconfirmed input')
  })
  try {
    const reply = await send('click', { x: 10, y: 20, clickCount: 2 })
    expect(reply.error?.message).toMatch(change === 'failure' ? /unconfirmed input/ : /1.*acknowledged.*replay/i)
    expect(pointer).toHaveBeenCalledOnce()
  } finally { await close() }
})

it.each(['sendKeyEvent', 'toggleMouse'])('checks focus before %s down while allowing release after focus loss', async method => {
  const { send, backend, tree, close } = desktopChannel()
  const params = method === 'sendKeyEvent' ? { key: 'Return' } : { mouseButton: 'left' }
  try {
    const { windows } = await backend.state(new AbortController().signal)
    expect((await send(method, { ...params, direction: 'down' })).result.dispatched).toBe(true)
    windows[0]!.is_focused = false
    expect((await send(method, { ...params, direction: 'up' })).result.dispatched).toBe(true)
    expect((await send(method, { ...params, direction: 'down' })).error?.message).toMatch(/focus/i)
    expect(tree).toHaveBeenCalledTimes(2)
  } finally { await close() }
})

it('maps CUA scroll lines to signed scroll pixels', async () => {
  const { backend, calls } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: true } as any })
  const app = await reply(channel, { method: 'getApp', params: { selector: 'linux-app:b3JnLnRlc3QuRWRpdG9y' } })
  const appHandle = app.result.appHandle
  const scroll = (params: object) => reply(channel, {
    method: 'scroll', params: { appHandle, windowId: 'linux-window:7', x: 100, y: 200, ...params },
  })
  const input = () => calls.filter(call => Array.isArray(call) && call[0] === 'input').at(-1) as any[]
  await scroll({ deltaLinesX: 0, deltaLinesY: 2 })
  expect(input()[2]).toMatchObject({ kind: 'scroll', x: 100, y: 200, amount: -200, axis: 'vertical' })
  await scroll({ deltaLinesX: -3, deltaLinesY: 0 })
  expect(input()[2]).toMatchObject({ kind: 'scroll', amount: 300, axis: 'horizontal' })
  expect((await scroll({ deltaLinesX: 1, deltaLinesY: -2 })).result.dispatched).toBe(true)
  expect(input()[2]).toMatchObject({ kind: 'scroll', amount: 200, axis: 'vertical', horizontalAmount: -100 })
  channel.close()
})

it('returns structured errors instead of dropping an official CUA request', async () => {
  const { backend } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: {} as any })
  const result = await reply(channel, { method: 'getApp', params: { selector: 'missing' } })
  expect(result.error.code).toBe('LINUX_CUA')
  expect(result.error.message).toContain('Application not found')
  channel.close()
})

it('drives the official CuaApi facade through the Linux channel', async () => {
  const { channel, close } = desktopChannel()
  const dispatch = async (operation: { method: string; params: Record<string, unknown> }) => {
    const answer = await reply(channel, { method: operation.method, params: operation.params })
    if (answer.error) throw new Error(answer.error.message)
    return answer.result
  }
  const api = createCuaApi(dispatch as any)
  const capabilities = await api.getCapabilities()
  expect(capabilities.platform).toBe('linux')
  const apps = await api.listApps()
  expect(apps[0]).toMatchObject({ displayName: 'Editor', isRunning: true })
  const app = await api.getApp(apps[0]!.id)
  const windows = await app.getWindows()
  expect(windows[0]).toMatchObject({ windowId: 'linux-window:7', title: 'Editor' })
  const window = await app.getWindow(windows[0]!.windowId)
  const tree = await window.getAccessibilityTree()
  expect(tree).toContain('Increment')
  expect(await window.listActions('e2' as never)).toEqual(['click'])
  expect(await window.getActionSchema('click')).toMatchObject({ properties: { argument: { not: {} } }, required: [], additionalProperties: false })
  const result = await window.invoke('e2' as never)
  expect(result.dispatched).toBe(true)
  await close()
})

it('reports only the observed window and honors per-read limits capped by deployment settings', async () => {
  const { send, tree, config, backend, close } = desktopChannel()
  try {
    const state = await backend.state(new AbortController().signal)
    state.windows.push({ ...state.windows[0]!, id: 8, is_focused: false })
    const first = StateResult.parse((await send('getState', { maxElements: 10, maxDepth: 3 })).result)
    expect(first.windows).toHaveLength(1)
    expect(first.windows[0]).toMatchObject({ windowId: 'linux-window:7', bounds: { x: 10, y: 20, width: 640, height: 480 } })
    expect(tree.mock.calls[0]?.[0]).toMatchObject({ maxNodes: 10, maxDepth: 3 })
    await send('getState', { maxElements: 9999, maxDepth: 95 })
    expect(tree.mock.calls[1]?.[0]).toMatchObject({ maxNodes: config.maxTreeNodes, maxDepth: config.maxTreeDepth })
    expect((await send('getState', { maxDepth: -1 })).error?.message).toContain('maxDepth')
    expect(tree).toHaveBeenCalledTimes(2)
  } finally { await close() }
})

it('rejects a window change during tree retrieval instead of returning stale bounds', async () => {
  const { send, tree, backend, close } = desktopChannel()
  try {
    const state = await backend.state(new AbortController().signal)
    tree.mockImplementationOnce(async () => {
      state.windows[0]!.layout.window_size[0]++
      return { nodes: [], truncated: false }
    })
    expect((await send('getState')).error?.message).toMatch(/changed/i)
  } finally { await close() }
})

it.each(['listActions', 'setValue', 'selectText', 'invoke', 'performAction'])('rejects %s on expired, replaced and foreign trees', async method => {
  const { send, channel, backend, config, target, tree, close } = desktopChannel()
  const other = createLinuxCuaChannel({ backend, config })
  const observe = async () => ({ snapshotId: (await send('getState')).result.snapshotId, elementId: 'e2',
    ...(method === 'setValue' ? { value: 'example' } : method === 'selectText' ? { text: 'example' } :
      method === 'performAction' ? { action: 'click' } : {}) })
  const now = vi.spyOn(Date, 'now')
  try {
    const a = await observe()
    expect((await send(method, { ...a, appHandle: 'other.app' })).error?.message).toMatch(/application/i)
    expect((await send(method, { ...a, windowId: 'linux-window:8' })).error?.message).toMatch(/window/i)
    expect((await reply(other, { method, params: { ...target, ...a } })).error?.message).toMatch(/snapshot/i)
    const b = await observe()
    expect((await send(method, a)).error?.message).toMatch(/snapshot/i)
    now.mockReturnValue(Date.now() + config.snapshotTtlMs + 1)
    expect((await send(method, b)).error?.message).toMatch(/snapshot/i)
    const c = await observe()
    await reply(channel, { method: 'getState', params: { appHandle: target.appHandle } })
    expect((await send(method, c)).error?.message).toMatch(/snapshot/i)
    expect(tree.mock.calls.map(([r]) => r.operation)).toEqual(['tree', 'tree', 'tree'])
  } finally { now.mockRestore(); other.close(); await other.waitForClose(); await close() }
})

it('expires an element when evicted or after another input and discards it after an unconfirmed write', async () => {
  const { send, config, tree, backend, close } = desktopChannel()
  config.maxSnapshots = 1
  const read = async () => ({ snapshotId: (await send('getState')).result.snapshotId, elementId: 'e2', value: 'a' })
  try {
    const evicted = await read()
    await backend.tree(7, {}, new AbortController().signal)
    expect((await send('setValue', evicted)).error?.message).toMatch(/snapshot/i)
    const lost = await read()
    await send('click', { x: 50, y: 60 })
    expect((await send('setValue', lost)).error?.message).toMatch(/snapshot/i)
    const uncertain = await read()
    tree.mockRejectedValueOnce(new Error('unconfirmed write'))
    expect((await send('setValue', uncertain)).error?.message).toContain('unconfirmed write')
    expect((await send('setValue', uncertain)).error?.message).toMatch(/snapshot/i)
    expect(tree.mock.calls.filter(([r]) => r.operation === 'set_value')).toHaveLength(1)
  } finally { await close() }
})

it('invalidates the previous element tree before a failed replacement read', async () => {
  const { send, tree, close } = desktopChannel()
  try {
    const { snapshotId } = (await send('getState')).result
    tree.mockRejectedValueOnce(new Error('unavailable'))
    expect((await send('getState')).error?.message).toContain('unavailable')
    expect((await send('selectText', { snapshotId, elementId: 'e2', text: 'abc' })).error?.message).toMatch(/snapshot/i)
    expect(tree).toHaveBeenCalledTimes(2)
  } finally { await close() }
})

it('maps setValue, selectText, sendKeyEvent and toggleMouse to the Linux backend', async () => {
  const { backend, calls } = fakeBackend()
  const channel = createLinuxCuaChannel({ backend, config: { accessibility: true } as any })
  const app = await reply(channel, { method: 'getApp', params: { selector: 'linux-app:b3JnLnRlc3QuRWRpdG9y' } })
  const appHandle = app.result.appHandle
  const state = await reply(channel, { method: 'getState', params: { appHandle, windowId: 'linux-window:7' } })
  const { snapshotId } = StateResult.parse(state.result)
  const base = { appHandle, windowId: 'linux-window:7', snapshotId, elementId: 'e2' }
  expect(ActionResult.parse((await reply(channel, { method: 'setValue', params: { ...base, value: 'hello' } })).result).dispatched).toBe(true)
  expect((await reply(channel, { method: 'selectText', params: { ...base, text: 'Inc' } })).error?.message).toMatch(/snapshot/i)
  const next = await reply(channel, { method: 'getState', params: { appHandle, windowId: 'linux-window:7' } })
  const fresh = { ...base, snapshotId: StateResult.parse(next.result).snapshotId }
  expect(ActionResult.parse((await reply(channel, { method: 'selectText', params: { ...fresh, text: 'Inc' } })).result).dispatched).toBe(true)
  expect((await reply(channel, { method: 'listActions', params: fresh })).error?.message).toMatch(/snapshot/i)
  expect(ActionResult.parse((await reply(channel, { method: 'sendKeyEvent', params: { appHandle, windowId: 'linux-window:7', key: 'Return', direction: 'down' } })).result).dispatched).toBe(true)
  expect(ActionResult.parse((await reply(channel, { method: 'toggleMouse', params: { appHandle, windowId: 'linux-window:7', mouseButton: 'left', direction: 'down' } })).result).dispatched).toBe(true)
  const ops = calls.filter(call => Array.isArray(call) && call[0] === 'accessibilityOperation').map(call => (call as any[])[2])
  expect(ops[0]).toMatchObject({ operation: 'set_value', value: 'hello' })
  expect(ops[1]).toMatchObject({ operation: 'select_text', text: 'Inc' })
  expect(ops[2]).toMatchObject({ operation: 'key_event', key: 'Return', direction: 'down' })
  expect(ops[3]).toMatchObject({ operation: 'toggle_mouse', button: 'left', direction: 'down' })
  channel.close()
})
