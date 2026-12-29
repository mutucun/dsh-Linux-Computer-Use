/** Compositor selection and the sway/Hyprland window layers, without a live session. */
import { once } from 'node:events'
import { mkdtemp, rmdir, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import type { Commands } from '../src/commands.ts'
import { Config, detectCompositor, sessionEnvironment } from '../src/index.ts'
import { SwayWindows } from '../src/windows/sway.ts'
import { NiriWindows } from '../src/windows/niri.ts'
import { WaylandDesktop } from '../src/desktops/wayland.ts'
import { DesktopBackend } from '../src/backend.ts'
import { createLinuxCuaChannel } from '../src/cua-linux.ts'
import { makeHelper } from '../src/helper.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { HyprlandWindows, addressId, idAddress } from '../src/windows/hyprland.ts'
import { transformName, windowOnOutput } from '../src/windows.ts'

function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header, 0)
  header.writeUInt32BE(13, 8)
  header.write('IHDR', 12, 'ascii')
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  return header
}


const rect = (x: number, y: number, width = 800, height = 600) => ({ x, y, width, height })

/** Answers recorded fixtures by argv and records what the layer asked for. */
class Fixture implements Commands {
  readonly calls: string[][] = []
  constructor(private readonly answers: (argv: string[]) => unknown) {}
  async run(argv: string[]): Promise<string> {
    this.calls.push(argv)
    const value = this.answers(argv)
    if (value instanceof Error) throw value
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
}

const niriState = {
  Windows: [{ id: 7, title: '编辑器', app_id: 'fixture', pid: 42, workspace_id: 1, is_focused: true,
    layout: { tile_pos_in_workspace_view: [10, 20], window_offset_in_tile: [0, 0], window_size: [640, 480] } }],
  Workspaces: [{ id: 1, idx: 1, name: null, output: 'DP-1', is_active: true }],
  Outputs: { 'DP-1': { logical: { ...rect(0, 0), scale: 1, transform: 'Normal' } } },
}
const niriReply = (name: string, value = niriState[name as keyof typeof niriState]) => JSON.stringify({ Ok: { [name]: value } }) + '\n'

/** A real private Unix stream, with no compositor, display or external commands. */
async function withNiri(respond: (socket: Socket, name: string) => void,
  test: (path: string, requests: string[], connections: Set<Socket>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'niri-ipc-'))
  const path = join(root, 'ipc.sock')
  const connections = new Set<Socket>()
  const requests: string[] = []
  const server = createServer(socket => {
    connections.add(socket)
    createInterface({ input: socket }).on('line', line => {
      const name = JSON.parse(line) as string
      requests.push(name)
      respond(socket, name)
    })
  })
  try {
    server.listen(path)
    await once(server, 'listening')
    await test(path, requests, connections)
  } finally {
    for (const socket of connections) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rmdir(root)
  }
}

it('reuses niri IPC, reads fresh state across UTF-8 fragments and keeps actions on the helper', async () => {
  let observations = 0
  await withNiri((socket, name) => {
    if (name !== 'Windows') { socket.write(niriReply(name)); return }
    const data = Buffer.from(niriReply(name, [{ ...niriState.Windows[0]!, title: `编辑器 ${++observations}` }]))
    const cut = data.indexOf('编') + 1
    socket.write(data.subarray(0, cut))
    setImmediate(() => socket.write(data.subarray(cut)))
  }, async (path, requests, connections) => {
    const commands = new Fixture(() => { throw new Error('unexpected CLI') })
    const helper = vi.fn(async () => ({ dispatched: true }))
    const layer = new NiriWindows(commands, Config({}), helper, path)
    const signal = AbortSignal.timeout(3_000)
    expect((await layer.state(signal)).windows[0]?.title).toBe('编辑器 1')
    expect((await layer.state(signal)).windows[0]?.title).toBe('编辑器 2')
    expect(layer.stateTransport).toBe('ipc')
    await layer.action({ action: 'focus', windowId: 7 }, signal)
    expect(helper).toHaveBeenCalledWith({ operation: 'window_action', action: { FocusWindow: { id: 7 } } }, signal)
    expect(connections.size).toBe(1)
    expect(requests).toEqual(['Windows', 'Workspaces', 'Outputs', 'Windows', 'Workspaces', 'Outputs'])
    const closed = once([...connections][0]!, 'close')
    layer.dispose()
    await closed
  })
})

it('discards a partial niri observation on disconnect and reconnects on the next read', async () => {
  let drop = true
  await withNiri((socket, name) => {
    if (name === 'Workspaces' && drop) { drop = false; socket.end(); return }
    socket.write(niriReply(name))
  }, async (path, _requests, connections) => {
    const commands = new Fixture(argv => argv[3] === 'outputs' ? {} : [])
    const layer = new NiriWindows(commands, Config({}), vi.fn(), path)
    try {
      const signal = AbortSignal.timeout(3_000)
      expect((await layer.state(signal)).windows).toEqual([])
      expect(layer.stateTransport).toBe('cli')
      expect(commands.calls.map(argv => argv[3])).toEqual(['windows', 'workspaces', 'outputs'])
      expect((await layer.state(signal)).windows).toHaveLength(1)
      expect(layer.stateTransport).toBe('ipc')
      expect(connections.size).toBe(2)
    } finally { layer.dispose() }
  })
})

it('backs off repeated partial niri reads up to 30 s and resets after a complete IPC inventory', async () => {
  let drop = true
  await withNiri((socket, name) => {
    if (drop && name === 'Workspaces') socket.end()
    else socket.write(niriReply(name))
  }, async (path, _requests, connections) => {
    const commands = new Fixture(argv => argv[3] === 'outputs' ? {} : [])
    const layer = new NiriWindows(commands, Config({}), vi.fn(), path)
    const signal = AbortSignal.timeout(3_000)
    const read = async () => (await layer.state(signal)).windows
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      expect(await read()).toEqual([])
      let attempts = 1
      for (const delay of [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        expect(await read()).toEqual([])
        expect(connections.size).toBe(++attempts)
        vi.advanceTimersByTime(delay - 1)
        const before = commands.calls.length
        expect(await read()).toEqual([])
        expect(layer.stateTransport).toBe('cli')
        expect(commands.calls.slice(before).map(argv => argv[3])).toEqual(['windows', 'workspaces', 'outputs'])
        expect(connections.size).toBe(attempts)
        vi.advanceTimersByTime(1)
      }
      drop = false
      expect(await read()).toHaveLength(1)
      expect(layer.stateTransport).toBe('ipc')
      drop = true
      expect(await read()).toEqual([])
      drop = false
      expect(await read()).toHaveLength(1)
    } finally { vi.useRealTimers(); layer.dispose() }
  })
})

it('backs off silent niri IPC timeouts without extending the wait on each CLI read', async () => {
  let silent = true
  await withNiri((socket, name) => {
    if (!silent) socket.write(niriReply(name))
  }, async (path, requests) => {
    const commands = new Fixture(argv => argv[3] === 'outputs' ? {} : [])
    const layer = new NiriWindows(commands, Config({ commandTimeoutMs: 100 }), vi.fn(), path)
    const signal = AbortSignal.timeout(3_000)
    vi.useFakeTimers({ toFake: ['performance'] })
    try {
      await layer.state(signal)
      await layer.state(signal)
      silent = false
      vi.advanceTimersByTime(200)
      expect((await layer.state(signal)).windows).toEqual([])
      expect(requests).toEqual(['Windows', 'Windows'])
      expect(commands.calls).toHaveLength(9)
      vi.advanceTimersByTime(50)
      expect((await layer.state(signal)).windows).toHaveLength(1)
    } finally { vi.useRealTimers(); layer.dispose() }
  })
})

it('does not convert a damaged niri error envelope or a caller cancellation into a backoff', async () => {
  const controller = new AbortController()
  let attempt = 0
  await withNiri((socket, name) => {
    if (name === 'Windows') {
      attempt++
      if (attempt === 1) { socket.end(); return }
      if (attempt === 2) { socket.write('{"Ok":{"Windows":[]},"Err":"inconsistent"}\n'); return }
      if (attempt === 3) { controller.abort(new Error('cancelled')); return }
    }
    socket.write(niriReply(name))
  }, async path => {
    const commands = new Fixture(argv => argv[3] === 'outputs' ? {} : [])
    const layer = new NiriWindows(commands, Config({}), vi.fn(), path)
    const signal = AbortSignal.timeout(3_000)
    try {
      await layer.state(signal)
      await expect(layer.state(signal)).rejects.toThrow('Mismatched')
      await expect(layer.state(controller.signal)).rejects.toThrow('cancelled')
      expect((await layer.state(signal)).windows).toHaveLength(1)
      expect(commands.calls).toHaveLength(3)
    } finally { layer.dispose() }
  })
})

it.each([['bad JSON', 'bad\n', 'Invalid'], ['wrong kind', '{"Ok":{"Outputs":{}}}\n', 'Mismatched'],
  ['truncated', '{"Ok":', 'Truncated'], ['oversize', 'x'.repeat(1025), 'maxOutputBytes']])(
  'rejects %s niri responses without falling through to another source', async (_mode, line, expected) => {
    await withNiri(socket => socket.end(line), async path => {
      const commands = new Fixture(() => [])
      const layer = new NiriWindows(commands, Config({ maxOutputBytes: 1024 }), vi.fn(), path)
      try {
        await expect(layer.state(AbortSignal.timeout(3_000))).rejects.toThrow(expected)
        expect(commands.calls).toHaveLength(0)
      } finally { layer.dispose() }
    })
  })

it('cancels an outstanding niri read without CLI retries and honors explicit overrides', async () => {
  const controller = new AbortController()
  await withNiri(() => controller.abort(new Error('cancelled by caller')), async (path, requests) => {
    const commands = new Fixture(argv => argv[3] === 'outputs' ? {} : [])
    const layer = new NiriWindows(commands, Config({}), vi.fn(), path)
    await expect(layer.state(controller.signal)).rejects.toThrow('cancelled by caller')
    expect(commands.calls).toHaveLength(0)
    layer.dispose()
    for (const opts of [{ niriCommand: 'custom' }, { niriIpc: false }]) {
      const cli = new NiriWindows(commands, Config(opts), vi.fn(), path)
      await cli.state(AbortSignal.timeout(3_000))
      expect(cli.stateTransport).toBe('cli')
      cli.dispose()
    }
    expect(commands.calls).toHaveLength(6)
    expect(requests).toEqual(['Windows'])
  })
})

it('does not open a niri connection after disposal races a pending socket lookup', async () => {
  await withNiri((socket, name) => { socket.write(niriReply(name)) }, async (path, requests, connections) => {
    const commands = new Fixture(() => { throw new Error('unexpected CLI') })
    const layer = new NiriWindows(commands, Config({}), vi.fn(), path)
    const signal = AbortSignal.timeout(3_000)
    const pending = layer.state(signal)
    layer.dispose()
    await expect(pending).rejects.toThrow('disposed')
    await expect(layer.state(signal)).rejects.toThrow('disposed')
    expect(requests).toEqual([])
    expect(connections.size).toBe(0)
    expect(commands.calls).toEqual([])
  })
})

it('counts niri command launches across fallback and persistent transports with the same calls', async () => {
  await withNiri((socket, name) => { socket.write(niriReply(name)) }, async (path, requests, connections) => {
    for (const native of [false, true]) {
      const config = { ...Config({ niriIpc: native, waylandCapture: native ? 'auto' : 'grim' }), readOnly: { get: () => false } }
      const signal = AbortSignal.timeout(5_000)
      const owner = {}
      let launches = 0
      const commands: Commands = { async run(args, _signal, input) {
        launches++
        if (args[0] === 'fixture-python') return JSON.parse(input!).operation === 'probe'
          ? JSON.stringify({ protocols: { zwlr_screencopy_manager_v1: 3, zwlr_virtual_pointer_manager_v1: 2, zwp_virtual_keyboard_manager_v1: 1 }, outputs: ['DP-1'], accessibility: false })
          : '{"dispatched":true}'
        if (args[0] === 'niri') {
          if (args[3] === 'version') return '{"cli":"test","compositor":"test"}'
          const item = Object.entries(niriState).find(([key]) => key.toLowerCase() === args[3])
          if (!item) throw new Error('unexpected inventory query')
          return JSON.stringify(item[1])
        }
        if (args[0] === 'grim') await writeFile(args.at(-1)!, pngHeader(100, 100))
        else if (args[0] !== 'wtype') throw new Error('unexpected command')
        return ''
      } }
      const helper = makeHelper(commands, 'fixture-python')
      const windows = new NiriWindows(commands, config, helper, path)
      const desktop = new WaylandDesktop(commands, config, helper, windows, () => {
        launches++
        return { capture: async () => ({ png: pngHeader(100, 100) }), close: async () => {} }
      })
      const store = { saveImage: async () => ({ attachmentId: 'fixture', width: 640, height: 480 }) } as unknown as AttachmentStore
      const backend = new DesktopBackend(commands, config, store, desktop)
      const channel = createLinuxCuaChannel({ backend, config })
      const cua = async (method: string, params = {}) => {
        const result = once(channel.stdout, 'data')
        channel.stdin.write(JSON.stringify({ id: method, method, params: { appHandle: 'fixture', windowId: 'linux-window:7', ...params } }) + '\n')
        expect(JSON.parse((await result)[0].toString()).error).toBeUndefined()
      }
      const check = (fallback: number, persistent: number) => {
        expect(launches).toBe(native ? persistent : fallback)
        launches = 0
      }
      try {
        await backend.initialize(signal)
        launches = 0
        await backend.capture(7, owner, signal); check(8, 1)
        const shot = await backend.capture(7, owner, signal); check(8, 0)
        const click = { kind: 'click', button: 'left', axis: 'vertical', x: 1, y: 2 } as const
        await backend.input(shot.data.snapshotId, click, owner, signal); check(4, 1)
        await cua('getCapabilities'); check(0, 0)
        await cua('screenshot'); check(8, 0)
        await cua('click', { x: 320, y: 240 }); check(12, 1)
        await cua('typeText', { text: 'fixture' }); check(13, 2)
        const { data } = await backend.live.start(7, 'window', owner, signal); check(8, 0)
        await backend.live.action(data.sessionId, data.frameId, [click, { kind: 'text', text: 'fixture' },
          { kind: 'key', key: 'Return', modifiers: [] }], owner, signal)
        check(38, 5)
        expect(backend.live.stats(data.sessionId, owner).transport).toEqual(native
          ? { inventory: 'ipc', capture: 'screencopy' } : { inventory: 'cli', capture: 'grim' })
      } finally { channel.close(); await channel.waitForClose(); await backend.dispose() }
    }
    expect(connections.size).toBe(1)
    expect(requests.filter(v => v === 'Windows').length).toBeGreaterThan(10)
  })
})

const swayTree = {
  id: 1, type: 'root', name: 'root', rect: rect(0, 0), nodes: [{
    id: 2, type: 'output', name: 'DP-1', rect: rect(0, 0, 2560, 1440), nodes: [{
      id: 8, type: 'workspace', name: '1', num: 1, output: 'DP-1', rect: rect(0, 0, 2560, 1440), focused: false, nodes: [
        { id: 7, type: 'con', name: 'Fixture', app_id: 'fixture', pid: 42, focused: true, rect: rect(100, 50), nodes: [] },
        { id: 9, type: 'con', name: 'Hidden', app_id: 'other', pid: 43, focused: false, rect: rect(900, 50), nodes: [] },
      ],
      floating_nodes: [{ id: 10, type: 'floating_con', name: 'Float', app_id: 'float', pid: 44, focused: false, rect: rect(1200, 700), nodes: [] }],
    }],
  }],
}

const swayOutputs = [{ name: 'DP-1', active: true, rect: rect(0, 0, 2560, 1440), scale: 1.25, transform: 'normal' }]

it('normalizes clockwise Sway rotations and keeps the visible workspace on an unfocused output', async () => {
  const tree = structuredClone(swayTree)
  tree.nodes[0]!.nodes[0]!.nodes[0]!.focused = false
  for (const [transform, expected] of [['90', '270'], ['270', '90'], ['flipped-90', 'Flipped270'], ['flipped-270', 'Flipped90']]) {
    const outputs = [{ ...swayOutputs[0], current_workspace: '1', transform }]
    const commands = new Fixture(argv => argv.includes('get_tree') ? tree : outputs)
    const state = await new SwayWindows(commands, Config({})).state(new AbortController().signal)
    expect(state.outputs['DP-1']?.logical?.transform).toBe(expected)
    expect(state.workspaces[0]?.is_active).toBe(true)
  }
})

it('maps a sway tree onto the shared state shape and filters hidden workspaces', async () => {
  const commands = new Fixture(argv => argv.includes('get_tree') ? swayTree : argv.includes('get_outputs') ? swayOutputs : { major: 1, minor: 10 })
  const layer = new SwayWindows(commands, Config({}))
  const state = await layer.state(new AbortController().signal)
  expect(state.outputs['DP-1']?.logical).toMatchObject({ width: 2560, height: 1440, scale: 1.25, transform: 'Normal' })
  expect(state.windows.map(window => [window.id, window.app_id, window.workspace_id, window.is_focused]))
    .toEqual([[7, 'fixture', 8, true], [9, 'other', 8, false], [10, 'float', 8, false]])
  expect(state.windows[0]?.layout).toMatchObject({ tile_pos_in_workspace_view: [100, 50], window_size: [800, 600] })
  expect(state.workspaces).toEqual([{ id: 8, idx: 1, name: '1', output: 'DP-1', is_active: true }])
  await layer.initialize(new AbortController().signal)
})

it('drives sway through criteria and resolves the workspace name for a move', async () => {
  const commands = new Fixture(argv => argv.includes('get_tree') ? swayTree : argv.includes('get_outputs') ? swayOutputs : '')
  const layer = new SwayWindows(commands, Config({}))
  const signal = new AbortController().signal
  await layer.action({ windowId: 7, action: 'focus' }, signal)
  await layer.action({ windowId: 7, action: 'float' }, signal)
  await layer.action({ windowId: 7, action: 'tile' }, signal)
  await layer.action({ windowId: 7, action: 'move', workspaceId: 8 }, signal)
  const sent = commands.calls.filter(argv => argv[1]?.startsWith('[con_id='))
  expect(sent.map(argv => argv[2])).toEqual(['focus', 'floating enable', 'floating disable', 'move container to workspace "1"'])
  await expect(layer.action({ windowId: 7, action: 'move', workspaceId: 99 }, signal)).rejects.toThrow('resolvable name')
})

const monitors = [{ id: 0, name: 'eDP-1', x: 0, y: 0, width: 2048, height: 1280, scale: 1.25, transform: 0, focused: true,
  activeWorkspace: { id: 1, name: 'one' } }]
const clients = [
  { address: '0x55d0aabbccdd', title: 'Fixture', class: 'fixture', pid: 42, workspace: { id: 1, name: 'one' },
    at: [10, 20], size: [700, 500], floating: false, focusHistoryID: 0, monitor: 0, mapped: true },
  { address: '0x55d0eeff0011', title: 'Float', class: 'float', pid: 44, workspace: { id: 3, name: 'three' },
    at: [900, 200], size: [400, 300], floating: true, focusHistoryID: 2, monitor: 0, mapped: true },
]

it('maps Hyprland monitors and clients, keeping addresses reversible', async () => {
  const commands = new Fixture(argv => argv.includes('monitors') ? monitors : clients)
  const layer = new HyprlandWindows(commands, Config({}))
  const state = await layer.state(new AbortController().signal)
  // 2048x1280 is the mode size; at scale 1.25 the layout rectangle is 1638.4x1024.
  expect(state.outputs['eDP-1']?.logical).toMatchObject({ width: 1638.4, height: 1024, scale: 1.25, transform: 'Normal' })
  expect(state.windows.map(window => [window.app_id, window.is_focused, window.workspace_id]))
    .toEqual([['fixture', true, 1], ['float', false, 3]])
  expect(state.windows[0]?.layout).toMatchObject({ tile_pos_in_workspace_view: [10, 20], window_size: [700, 500] })
  expect(state.workspaces.map(workspace => [workspace.id, workspace.is_active])).toEqual([[1, true], [3, false]])
  for (const client of clients) expect(idAddress(addressId(client.address))).toBe(client.address)
  await expect(layer.state(new AbortController().signal)).resolves.toBeDefined()
})

it('toggles Hyprland floating only when the current mode differs', async () => {
  const commands = new Fixture(argv => argv.includes('version') ? { tag: 'v0.57.2' } : argv.includes('monitors') ? monitors : clients)
  const layer = new HyprlandWindows(commands, Config({}))
  const signal = new AbortController().signal
  await layer.action({ windowId: addressId(clients[0]!.address), action: 'float' }, signal)
  await layer.action({ windowId: addressId(clients[1]!.address), action: 'float' }, signal)
  await layer.action({ windowId: addressId(clients[0]!.address), action: 'focus' }, signal)
  await layer.action({ windowId: addressId(clients[0]!.address), action: 'move', workspaceId: 3 }, signal)
  const dispatches = commands.calls.filter(argv => argv[1] === 'dispatch').map(argv => argv[2])
  expect(dispatches).toEqual([
    `hl.dsp.window.float({ action = "enable", window = "address:${clients[0]!.address}" })`,
    `hl.dsp.focus({ window = "address:${clients[0]!.address}" })`,
    `hl.dsp.window.move({ workspace = 3, window = "address:${clients[0]!.address}" })`,
  ])
})

it('falls back to keyword dispatchers on Hyprland releases before 0.57', async () => {
  const commands = new Fixture(argv => argv.includes('version') ? { tag: 'v0.56.1' } : argv.includes('monitors') ? monitors : clients)
  const layer = new HyprlandWindows(commands, Config({}))
  const signal = new AbortController().signal
  await layer.initialize(signal)
  await layer.action({ windowId: addressId(clients[0]!.address), action: 'focus' }, signal)
  await layer.action({ windowId: addressId(clients[0]!.address), action: 'move', workspaceId: 3 }, signal)
  const dispatches = commands.calls.filter(argv => argv[1] === 'dispatch').map(argv => argv.slice(2).join(' '))
  expect(dispatches).toEqual([
    `focuswindow address:${clients[0]!.address}`,
    `movetoworkspace 3,address:${clients[0]!.address}`,
  ])
})

it('converts Hyprland physical mode sizes into logical output rectangles', async () => {
  const scaled = [{ ...monitors[0]!, width: 3840, height: 2160, scale: 2 }]
  const commands = new Fixture(argv => argv.includes('monitors') ? scaled : clients)
  const layer = new HyprlandWindows(commands, Config({}))
  const state = await layer.state(new AbortController().signal)
  expect(state.outputs['eDP-1']?.logical).toMatchObject({ width: 1920, height: 1080, scale: 2 })
})

it('normalizes transforms and rejects unknown spellings', () => {
  expect(['normal', '0', 0].map(value => transformName(value))).toEqual(['Normal', 'Normal', 'Normal'])
  expect(transformName('flipped-90')).toBe('Flipped90')
  expect(transformName(7)).toBe('Flipped270')
  expect(() => transformName('diagonal')).toThrow('Unsupported output transform')
})

it('converts absolute layout rectangles into output-local positions', () => {
  const window = windowOnOutput({ id: 1, title: 't', appId: 'a', pid: 1, workspaceId: 2, focused: true,
    output: { x: 2048, y: 0, width: 2048, height: 1280 }, rect: { x: 2100, y: 100, width: 500, height: 400 } })
  expect(window.layout.tile_pos_in_workspace_view).toEqual([52, 100])
  expect(window.layout.window_offset_in_tile).toEqual([0, 0])
  expect(window.layout.window_size).toEqual([500, 400])
})

it('detects the compositor from explicit settings or session markers', () => {
  expect(detectCompositor(Config({ compositor: 'sway' }), {})).toBe('sway')
  expect(detectCompositor(Config({}), { NIRI_SOCKET: '/run/niri.sock' })).toBe('niri')
  expect(detectCompositor(Config({}), { SWAYSOCK: '/run/sway.sock' })).toBe('sway')
  expect(detectCompositor(Config({ socketPath: '/run/niri.sock' }), {})).toBe('niri')
  expect(detectCompositor(Config({}), { HYPRLAND_INSTANCE_SIGNATURE: 'sig' })).toBe('hyprland')
  expect(() => detectCompositor(Config({}), {})).toThrow('Cannot detect the compositor')
  expect(sessionEnvironment(Config({ runtimeDir: '/run/user/1000', waylandDisplay: 'wayland-1' }), {}, 'sway'))
    .toEqual({ WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000', LC_CTYPE: 'C.UTF-8' })
})
