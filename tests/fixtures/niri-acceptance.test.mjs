/** Replay the shared acceptance flow without a display, GTK or real input. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DesktopBackend } from '../../dist/backend.js'
import { createTools } from '../../dist/tools.js'
import { NiriWindows } from '../../dist/windows/niri.js'

async function replay(t, { positioned = false, replace = false, mode = 'screencopy' } = {}) {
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
  const desktop = {
    name: 'niri', initialize: async () => ({}), transport: () => ({ inventory: 'ipc', capture: mode }),
    async state() {
      // The float acknowledgement can still carry the old layout.
      if (delayed && --delayed === 0) layout.tile_pos_in_workspace_view = [20, 10]
      return structuredClone(state)
    },
    async windowAction(request, signal) {
      await layer.action(request, signal)
      if (replace && request.action === 'focus') window.pid++
    },
    async capture(frame) { areas.push(frame.area); return Buffer.from('synthetic frame') },
    async type(text) { fixture.text = text; await publish() },
    async pointer({ point }) { assert.deepEqual(point, { x: 60, y: 40 }); await click() },
    tree: async () => ({ nodes: [{ name: 'Increment counter', role: 'button', path: [0], actions: ['click'] }], truncated: false }),
    async activate() { await click(); return { dispatched: true } },
  }
  const config = { allowedAppIds: [], readOnly: { get: () => false }, accessibility: true,
    maxPendingCalls: 8, commandTimeoutMs: 5000, snapshotTtlMs: 30000, maxSnapshots: 16, maxTextLength: 100, maxImageBytes: 1024 }
  const backend = new DesktopBackend({}, config, { saveImage: async () => ({ attachmentId: 'fixture',
    mediaType: 'image/png', bytes: 15, width: 640, height: 420 }) }, desktop)
  t.after(async () => {
    await backend.dispose()
    await unlink(app)
    await unlink(verdict)
    await rmdir(join(root, 'app'))
    await rmdir(root)
  })
  await backend.initialize(AbortSignal.timeout(5000))
  const tools = createTools(backend), agent = {}
  const ctx = { computerUse: { providerName: 'niri' }, tools: { getAll: () => tools,
    async execute({ calls: [call], signal }) {
      const tool = tools.find(item => item.name === call.name)
      const value = await tool.execute(JSON.parse(call.arguments), { agent, signal })
      return { results: [{ callId: call.id, result: { value, content: value.image ? [{ type: 'image' }] : [] } }] }
    },
  } }
  const previous = process.env
  try {
    process.env = { SWAY_ACCEPTANCE_ROOT: root, SWAY_ACCEPTANCE_PROVIDER: 'niri', SWAY_ACCEPTANCE_CAPTURE: mode }
    const { apply } = await import(`./sway-acceptance.mjs?case=${t.name}`)
    await apply(ctx)
  } finally { process.env = previous }
  const result = JSON.parse(await readFile(verdict, 'utf8'))
  return { result, actions, areas, fixture }
}

for (const mode of ['screencopy', 'grim']) {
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
