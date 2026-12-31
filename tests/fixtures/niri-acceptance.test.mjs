/** Replay the shared acceptance flow without a display, GTK or real input. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DesktopBackend } from '../../dist/backend.js'
import { createTools } from '../../dist/tools.js'
import { NiriWindows } from '../../dist/windows/niri.js'
import { WaylandDesktop } from '../../dist/desktops/wayland.js'
import { countTransport } from '../../dist/helper.js'

async function replay(t, { positioned = false, replace = false, mode = 'screencopy', batch = false, observe = false, keyboard = false,
  providerName = 'niri', capabilities = { desktop: 'wayland', compositor: 'niri' } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'niri-acceptance-test-'))
  const app = join(root, 'app', 'state.json')
  const verdict = join(root, 'acceptance.json')
  await mkdir(join(root, 'app'))
  const fixture = { text: '', count: 0, button: [40, 30], pid: 42 }
  const publish = () => writeFile(app, JSON.stringify(fixture))
  await publish()
  const actions = [], areas = []
  const layout = { tile_pos_in_workspace_view: positioned ? [20, 10] : null,
    window_offset_in_tile: [0, 0], window_size: [640, 420] }
  const window = { id: 2, pid: fixture.pid, app_id: 'desktop.py', title: 'DSH Niri Fixture',
    is_focused: true, workspace_id: 7, layout }
  const state = { windows: [window], workspaces: [{ id: 7, name: null, idx: 1, output: 'winit', is_active: true }],
    outputs: { winit: { logical: { x: 0, y: 0, width: 1280, height: 800, scale: 1, transform: 'Flipped180' } } } }
  let delayed = 0
  const layer = new NiriWindows({}, {}, async ({ action }) => {
    actions.push(action)
    if (action.MoveWindowToFloating) delayed = 2
    return { dispatched: true }
  })
  const click = async () => { fixture.count++; await publish() }
  let selectAll = false
  const desktop = {
    name: 'niri', initialize: async () => capabilities, transport: () => ({ inventory: 'ipc', capture: mode }),
    async state() {
      // The float acknowledgement can still carry the old layout.
      if (delayed && --delayed === 0) layout.tile_pos_in_workspace_view = [20, 10]
      return structuredClone(state)
    },
    async windowAction(request, signal) {
      await layer.action(request, signal)
      if (replace && request.action === 'focus') window.pid++
    },
    async capture(frame) { areas.push(frame.area); return Buffer.from(`synthetic frame ${frame.width} ${frame.height}`) },
    async type(text) { fixture.text = text; await publish() },
    prepareKeyboard(action) {
      if (!keyboard) return undefined
      if (action.kind === 'text') {
        if (!/^[ -~]{1,256}$/.test(action.text)) return undefined
        return async () => { countTransport('keyboardDispatches'); fixture.text += action.text; await publish() }
      }
      if (action.kind === 'key' && ['BackSpace', 'a'].includes(action.key)) {
        return async () => {
          countTransport('keyboardDispatches')
          if (action.key === 'a' && action.modifiers.includes('ctrl')) selectAll = true
          else if (action.key === 'BackSpace') {
            if (selectAll) { fixture.text = ''; selectAll = false } else fixture.text = fixture.text.slice(0, -1)
          }
          await publish()
        }
      }
      return undefined
    },
    async pointer({ point }) { assert.deepEqual(point, { x: 60, y: 40 }); await click() },
    tree: async () => ({ nodes: [{ name: 'Increment counter', role: 'button', path: [0], actions: ['click'] }], truncated: false }),
    async activate() { await click(); return { dispatched: true } },
  }
  const config = { allowedAppIds: [], readOnly: { get: () => false }, accessibility: true,
    maxPendingCalls: 8, commandTimeoutMs: 5000, snapshotTtlMs: 30000, maxSnapshots: 16, maxTextLength: 100, maxImageBytes: 1024 }
  const moves = []
  if (batch) {
    const clickPointer = desktop.pointer
    desktop.pointer = async event => {
      if (event.kind === 'move') moves.push(event.point)
      else await clickPointer(event)
    }
    if (mode === 'screencopy') {
      const native = new WaylandDesktop({}, { ...config, waylandCapture: mode },
        async () => ({ protocols: { zwlr_screencopy_manager_v1: 3 }, outputs: ['winit'], accessibility: false }),
        { name: 'niri', initialize: async () => {} }, () => ({ close: async () => {},
          capture: async (frame, signal, hint) => hint.guard ? { guard: true, captureMs: 1, encodeMs: 0 }
            : { png: await desktop.capture(frame, signal), captureMs: 2, encodeMs: 1 } }))
      await native.initialize(AbortSignal.timeout(2000))
      desktop.captureLive = native.captureLive.bind(native)
      desktop.dispose = native.dispose.bind(native)
    }
  }
  const backend = new DesktopBackend({}, config, { saveImage: async ({ data }) => {
    const [, , width, height] = data.toString().split(' ')
    return { attachmentId: 'fixture', mediaType: 'image/png', bytes: data.length, width: Number(width), height: Number(height) }
  } }, desktop)
  t.after(async () => {
    await backend.dispose()
    await unlink(app)
    await unlink(verdict)
    await rmdir(join(root, 'app'))
    await rmdir(root)
  })
  await backend.initialize(AbortSignal.timeout(5000))
  const tools = createTools(backend), agent = {}
  const ctx = { computerUse: { providerName }, tools: { getAll: () => tools,
    async execute({ calls: [call], signal }) {
      const tool = tools.find(item => item.name === call.name)
      const value = await tool.execute(JSON.parse(call.arguments), { agent, signal })
      return { results: [{ callId: call.id, result: { value, content: value.image ? [{ type: 'image' }] : [] } }] }
    },
  } }
  const previous = process.env
  try {
    process.env = { SWAY_ACCEPTANCE_ROOT: root, SWAY_ACCEPTANCE_PROVIDER: 'niri', SWAY_ACCEPTANCE_CAPTURE: mode }
    if (batch) process.env.SWAY_ACCEPTANCE_BATCH = '1'
    if (observe) process.env.SWAY_ACCEPTANCE_OBSERVE = '1'
    if (keyboard) process.env.SWAY_ACCEPTANCE_KEYBOARD = '1'
    const { apply } = await import(`./sway-acceptance.mjs?case=${t.name}`)
    await apply(ctx)
  } finally { process.env = previous }
  const result = JSON.parse(await readFile(verdict, 'utf8'))
  return { result, actions, areas, fixture, moves }
}

for (const mode of ['screencopy', 'grim']) {
  test(`CUA registration keeps the niri desktop and all action checks on ${mode}`, async t => {
    const { result, fixture } = await replay(t, { mode, providerName: 'dsh-cua', batch: true, observe: true })
    assert.equal(result.ok, true, result.steps.at(-1).error)
    assert.equal(result.provider, 'dsh-cua')
    assert.equal(result.backend, 'niri')
    assert.equal(fixture.count, 3)
    assert.equal(fixture.text, '你好 sway')
    assert.equal(result.steps.find(s => s.step === 'live-observe').detail.matched, true)
    assert.equal(result.steps.find(s => s.step === 'live-batch').detail.batchStatus, 'completed')
  })

  test(`region, visible window and postcondition on ${mode} use the selected session`, async t => {
    const { result, fixture } = await replay(t, { mode, observe: true, batch: true })
    assert.equal(result.ok, true, result.steps.at(-1).error)
    assert.equal(fixture.count, 3)
    const report = result.steps.find(item => item.step === 'live-observe')
    assert.equal(report.detail.matched, true)
    assert.equal(report.detail.width, 32)
  })

  test(`optional three-move batch on ${mode} reports intermediate frames and preserves the counter`, async t => {
    const { result, fixture, moves } = await replay(t, { mode, batch: true })
    assert.equal(result.ok, true, result.steps.at(-1).error)
    assert.deepEqual(moves, [61, 62, 60].map(x => ({ x, y: 40 })))
    assert.equal(fixture.count, 3)
    const stats = result.steps.find(item => item.step === 'live-batch').detail
    assert.equal(stats.intermediateFrames, 2)
    assert.equal(stats.skippedEncodes, mode === 'screencopy' ? 2 : 0)
  })

  test(`a focused tiled fixture gains a window origin before ${mode} capture`, async t => {
    const { result, actions, areas, fixture } = await replay(t, { mode })
    assert.equal(result.ok, true, result.steps.at(-1).error)
    assert.equal(result.steps[0].detail.geometry[0].transform, 'Flipped180')
    assert.deepEqual(actions, [{ FocusWindow: { id: 2 } }, { MoveWindowToFloating: { id: 2 } }])
    assert.ok(areas.length >= 4 && areas.every(area => area === 'window'))
    assert.equal(fixture.count, 3)
    assert.equal(fixture.text, '你好 sway')
  })
}

test('matches the registry and observed backend independently for all five acceptance targets', async () => {
  const { observeDesktop } = await import('./sway-acceptance.mjs')
  const targets = ['niri', 'sway', 'generic', 'hyprland', 'x11']
  for (const expected of targets) {
    for (const actual of targets) {
      const capabilities = actual === 'x11' ? { desktop: 'x11', inventory: 'ewmh' } : { desktop: 'wayland', compositor: actual }
      const tools = { async execute({ calls: [call] }) {
        assert.equal(call.name, 'niri_observe')
        return { results: [{ callId: call.id, result: { value: { data: { capabilities } } } }] }
      } }
      for (const providerName of [expected, 'dsh-cua', 'other']) {
        const check = observeDesktop({ tools, computerUse: { providerName } }, expected)
        if (providerName === 'other') await assert.rejects(check, /provider/)
        else if (actual !== expected) await assert.rejects(check, /backend|desktop/)
        else assert.equal((await check).backend, actual)
      }
    }
  }
})

for (const [label, providerName, capabilities, error] of [
  ['unrelated provider', 'other', { desktop: 'wayland', compositor: 'niri' }, /provider/],
  ['wrong Wayland compositor', 'dsh-cua', { desktop: 'wayland', compositor: 'sway' }, /backend/],
  ['missing compositor', 'dsh-cua', { desktop: 'wayland' }, /backend/],
  ['wrong platform', 'dsh-cua', { desktop: 'x11', compositor: 'niri' }, /desktop/],
  ['legacy service with a different backend', 'niri', { desktop: 'wayland', compositor: 'generic' }, /backend/],
]) {
  test(`rejects ${label} before any action`, async t => {
    const { result, actions, areas, fixture } = await replay(t, { providerName, capabilities })
    assert.equal(result.ok, false)
    assert.match(result.steps.at(-1).error, error)
    assert.deepEqual(actions, [])
    assert.deepEqual(areas, [])
    assert.equal(fixture.count, 0)
    assert.equal(fixture.text, '')
  })
}

test('an already positioned fixture stays in its original layout', async t => {
  const { result, actions } = await replay(t, { positioned: true })
  assert.equal(result.ok, true, result.steps.at(-1).error)
  assert.deepEqual(actions, [{ FocusWindow: { id: 2 } }])
})

test('a replacement fixture is rejected before floating or capturing it', async t => {
  const { result, actions, areas } = await replay(t, { replace: true })
  assert.equal(result.ok, false)
  assert.match(result.steps.at(-1).error, /identity/)
  assert.deepEqual(actions, [{ FocusWindow: { id: 2 } }])
  assert.deepEqual(areas, [])
})

test('optional keyboard check types and clears with persistent dispatches only', async t => {
  const { result, fixture } = await replay(t, { keyboard: true })
  assert.equal(result.ok, true, result.steps.at(-1).error)
  assert.equal(fixture.text, '你好 sway')
  assert.equal(fixture.count, 3)
  const typed = result.steps.find(item => item.step === 'keyboard-type')
  const cleared = result.steps.find(item => item.step === 'keyboard-clear')
  assert(typed && cleared, 'missing keyboard check steps')
  assert.equal(typed.detail.wtypeStarts, 0)
  assert.equal(cleared.detail.wtypeStarts, 0)
  assert(typed.detail.keyboardDispatches >= 1)
  assert(cleared.detail.keyboardDispatches >= typed.detail.keyboardDispatches + 3)
})
