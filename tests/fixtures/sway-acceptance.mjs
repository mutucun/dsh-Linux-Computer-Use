/** DSH acceptance flow for the disposable GTK fixture on a private display. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

const root = process.env.SWAY_ACCEPTANCE_ROOT
const expected = ['niri_observe', 'niri_capture', 'niri_window', 'niri_input', 'niri_accessibility', 'niri_activate',
  'computer_session_start', 'computer_session_frame', 'computer_session_action', 'computer_session_stop']
const readState = () => JSON.parse(readFileSync(`${root}/app/state.json`, 'utf8'))

export const name = 'sway-acceptance'
export const inject = ['tools', 'computerUse']

async function call(ctx, name, args) {
  const id = `${name}-${Math.random()}`
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
    signal: AbortSignal.timeout(20_000),
  })
  const outcome = batch.results[0]
  assert(batch.results.length === 1 && outcome?.callId === id, `${name}: missing or mismatched result`)
  const result = outcome.result
  if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.content).slice(0, 400)}`)
  // Some hosts expose only the rendered JSON text, others also retain the canonical value.
  const data = result.value?.data ?? JSON.parse(result.content.find(block => block.type === 'text')?.text)
  if (name === 'niri_capture') assert(result.content.some(block => block.type === 'image'), 'missing image')
  return data
}

async function waitForState(text, count) {
  for (let left = 50; left; left--) {
    const state = readState()
    if (state.text === text && state.count === count) return state
    await delay(100)
  }
  const state = readState()
  assert.deepEqual({ text: state.text, count: state.count }, { text, count })
  return state
}

// In niri 26.04 a focused scrolling tile can have no workspace-view origin.
// Only the disposable GTK client may change layout. Keep window-local clicks.
async function prepareNiriWindow(ctx, fixture, focused) {
  const current = state => {
    const item = state.windows.find(w => w.id === fixture.id)
    assert(item && item.pid === fixture.pid && item.app_id === fixture.app_id && item.title === fixture.title,
      'niri fixture identity changed before capture')
    return item
  }
  if (current(focused).layout.tile_pos_in_workspace_view != null) return
  let state = await call(ctx, 'niri_window', { windowId: fixture.id, expectedAppId: fixture.app_id, action: 'float' })
  assert.equal(state.dispatched, true, 'fixture float was not dispatched')
  // Window actions acknowledge dispatch before the client necessarily resizes.
  // Require two consecutive observations of the same usable layout.
  let previous
  const deadline = performance.now() + 3_000
  for (;;) {
    const item = current(state)
    const { tile_pos_in_workspace_view: pos, window_size: [width, height] } = item.layout
    const ready = item.is_focused && pos != null && width > 0 && height > 0
    if (ready && previous && isDeepStrictEqual(item.layout, previous)) return { width, height }
    previous = ready ? item.layout : undefined
    assert(performance.now() < deadline, 'niri fixture did not acquire a stable focused floating layout within 3 seconds')
    await delay(50)
    state = await call(ctx, 'niri_observe', {})
  }
}

/** Check the actual desktop before any focus, capture or input. CUA owns the registry on newer hosts. */
export async function observeDesktop(ctx, expectedBackend) {
  const registered = ctx.computerUse.providerName
  if (registered !== 'dsh-cua') assert.equal(registered, expectedBackend, `expected ${expectedBackend} provider`)
  const observe = await call(ctx, 'niri_observe', {})
  const { desktop, compositor } = observe.capabilities ?? {}
  const platform = expectedBackend === 'x11' ? 'x11' : 'wayland'
  assert.equal(desktop, platform, `expected ${platform} desktop`)
  const backend = desktop === 'x11' ? desktop : compositor
  assert.equal(backend, expectedBackend, `expected ${expectedBackend} backend`)
  return { observe, backend }
}

export async function apply(ctx) {
  const steps = []
  let backend
  const record = (step, detail) => steps.push({ step, ok: true, detail })
  const save = ok => writeFileSync(`${root}/acceptance.json`, JSON.stringify({ ok, provider: ctx.computerUse.providerName, backend, steps }, null, 2))
  try {
    for (let left = 300; ; left--) {
      const tools = ctx.tools.getAll?.() ?? ctx.tools.schemas()
      const missing = expected.filter(n => !tools.some(tool => tool.name === n))
      if (!missing.length) break
      if (!left) throw new Error(`tools missing: ${missing.join(', ')}`)
      await delay(100)
    }
    const provider = process.env.SWAY_ACCEPTANCE_PROVIDER ?? 'sway'
    const generic = provider === 'generic'
    const checked = await observeDesktop(ctx, provider)
    const { observe } = checked
    backend = checked.backend
    const outputs = Object.keys(observe.outputs)
    assert(outputs.length > 0, 'no outputs')
    const inventory = observe.capabilities?.inventory
    if (process.env.SWAY_ACCEPTANCE_MANAGED === '1') assert.equal(inventory, 'ewmh', 'expected EWMH inventory')
    const geometry = provider === 'niri' ? outputs.map(name => observe.outputs[name].logical) : undefined
    record('observe', { provider: ctx.computerUse.providerName, backend, outputs, windows: observe.windows.length, inventory, geometry })

    const fixture = readState()
    const matches = observe.windows.filter(item => item.title === 'DSH Niri Fixture')
    assert.equal(matches.length, 1, 'expected exactly one GTK fixture window')
    const window = matches[0]
    const noPid = generic && window.pid == null
    if (!noPid) assert.equal(window.pid, fixture.pid, 'fixture PID mismatch')
    record('locate', { id: window.id, app_id: window.app_id, pid: window.pid, focused: window.is_focused })

    const windowId = window.id
    const focused = await call(ctx, 'niri_window', { windowId, expectedAppId: window.app_id, action: 'focus' })
    assert.equal(focused.dispatched, true)
    assert.equal(focused.windows.find(item => item.id === windowId)?.is_focused, true, 'fixture did not receive focus')
    record('focus', { dispatched: true, focused: true })
    if (provider === 'niri') {
      const floated = await prepareNiriWindow(ctx, window, focused)
      if (floated) record('float', floated)
    }

    const area = generic ? 'output' : 'window'
    async function capture() {
      const shot = await call(ctx, 'niri_capture', { windowId, area })
      assert.equal(shot.area, area)
      assert.equal(shot.windowId, windowId)
      assert(shot.width > 0 && shot.height > 0 && shot.snapshotId, 'invalid capture metadata')
      record(`capture-${area}`, { width: shot.width, height: shot.height, image: true })
      return shot.snapshotId
    }

    if (process.env.SWAY_ACCEPTANCE_KEYBOARD === '1') {
      const keyboardSession = await call(ctx, 'computer_session_start', { windowId, area })
      assert(keyboardSession.sessionId && keyboardSession.frameId, 'missing keyboard check live frame')
      try {
        const typed = await call(ctx, 'computer_session_action', { sessionId: keyboardSession.sessionId,
          frameId: keyboardSession.frameId, actions: [{ kind: 'text', text: 'Ab3' }] })
        assert.equal(typed.results[0].dispatched, true, 'persistent keyboard text not dispatched')
        await waitForState('Ab3', 0)
        const typedFrame = await call(ctx, 'computer_session_frame', { sessionId: keyboardSession.sessionId, includeStats: true })
        assert.equal(typedFrame.stats.wtypeStarts, 0, 'keyboard check fell back to wtype for text')
        assert(typedFrame.stats.keyboardDispatches >= 1, 'keyboard check did not use the persistent keyboard')
        record('keyboard-type', { keyboardDispatches: typedFrame.stats.keyboardDispatches, wtypeStarts: typedFrame.stats.wtypeStarts })
        const cleared = await call(ctx, 'computer_session_action', { sessionId: keyboardSession.sessionId,
          frameId: typedFrame.frameId, actions: [
            { kind: 'key', key: 'BackSpace', modifiers: [] },
            { kind: 'key', key: 'a', modifiers: ['ctrl'] },
            { kind: 'key', key: 'BackSpace', modifiers: [] },
          ] })
        assert.equal(cleared.results.length, 3, 'keyboard clear batch did not complete')
        assert(cleared.results.every(item => item.kind === 'key' && item.dispatched === true), 'keyboard clear keys not dispatched')
        await waitForState('', 0)
        const clearFrame = await call(ctx, 'computer_session_frame', { sessionId: keyboardSession.sessionId, includeStats: true })
        assert.equal(clearFrame.stats.wtypeStarts, 0, 'keyboard check fell back to wtype for keys')
        assert(clearFrame.stats.keyboardDispatches >= typedFrame.stats.keyboardDispatches + 3,
          'keyboard clear did not use the persistent keyboard')
        record('keyboard-clear', { keyboardDispatches: clearFrame.stats.keyboardDispatches, wtypeStarts: clearFrame.stats.wtypeStarts })
      } finally {
        await call(ctx, 'computer_session_stop', { sessionId: keyboardSession.sessionId })
      }
      record('keyboard-stop', { sessionId: keyboardSession.sessionId })
    }

    const text = '你好 sway'
    const first = await capture()
    await call(ctx, 'niri_input', { snapshotId: first, action: { kind: 'text', text } })
    await waitForState(text, 0)
    record('type', { text })

    const second = await capture()
    assert.notEqual(first, second, 'capture did not issue a fresh snapshot')
    const [x, y] = readState().button
    await call(ctx, 'niri_input', { snapshotId: second, action: { kind: 'click', x, y } })
    const clicked = await waitForState(text, 1)
    record('click', { count: clicked.count, button: [x, y], pointer: clicked.pointer_events })

    let accessibilityId = windowId
    if (noPid) {
      const targets = (observe.accessibilityTargets ?? []).filter(item => item.pid === fixture.pid && item.title === window.title)
      assert.equal(targets.length, 1, 'expected one AT-SPI target matching GTK PID and title')
      accessibilityId = targets[0].id
      record('accessibility-target', { id: accessibilityId, pid: fixture.pid, title: window.title })
    }
    const tree = await call(ctx, 'niri_accessibility', { windowId: accessibilityId })
    const node = tree.nodes.find(item => item.name === 'Increment counter' && item.actions.length > 0)
    assert(node, 'missing actionable Increment counter')
    record('accessibility', { nodes: tree.nodes.length, truncated: tree.truncated, actionable: true })
    await call(ctx, 'niri_activate', { snapshotId: tree.snapshotId, path: node.path, action: node.actions[0] })
    const activated = await waitForState(text, 2)
    record('activate', { count: activated.count })

    const observeCheck = process.env.SWAY_ACCEPTANCE_OBSERVE === '1'
    const liveStart = await call(ctx, 'computer_session_start', { windowId, area, trackChanges: observeCheck })
    assert(liveStart.sessionId && liveStart.frameId && liveStart.snapshotId, 'missing live session frame')
    record('live-start', { sessionId: liveStart.sessionId, frameId: liveStart.frameId, width: liveStart.width, height: liveStart.height })
    const [liveX, liveY] = readState().button
    const live = await call(ctx, 'computer_session_action', {
      sessionId: liveStart.sessionId, frameId: liveStart.frameId,
      actions: [{ kind: 'click', x: liveX, y: liveY }],
      ...(observeCheck ? { expect: { kind: 'elementVisible', name: 'Increment counter', timeoutMs: 5000 } } : {}),
    })
    assert.equal(live.results[0].dispatched, true, 'live action not dispatched')
    if (observeCheck) assert.equal(live.verification?.matched, true, 'visible button verification failed')
    assert.notEqual(live.frameId, liveStart.frameId, 'live action did not return a fresh frame')
    const liveState = await waitForState(text, 3)
    record('live-action', { count: liveState.count, frameId: live.frameId })
    const liveFrame = await call(ctx, 'computer_session_frame', { sessionId: liveStart.sessionId, includeStats: true })
    assert(liveFrame.frameId && liveFrame.snapshotId, 'missing live frame')
    assert.equal(liveFrame.stats.actions, 1)
    if (provider === 'niri') assert.equal(liveFrame.stats.transport.inventory, 'ipc')
    const selected = process.env.SWAY_ACCEPTANCE_CAPTURE
    if (selected && selected !== 'auto') assert.equal(liveFrame.stats.transport.capture, selected)
    record('live-frame', liveFrame.stats)
    if (process.env.SWAY_ACCEPTANCE_BATCH === '1') {
      const sessionId = liveStart.sessionId
      const moved = await call(ctx, 'computer_session_action', { sessionId, frameId: liveFrame.frameId,
        actions: [1, 2, 0].map(dx => ({ kind: 'move', x: liveX + dx, y: liveY })) })
      assert.equal(moved.results.length, 3)
      assert(moved.results.every(item => item.kind === 'move' && item.dispatched === true))
      assert.notEqual(moved.frameId, liveFrame.frameId)
      const { stats } = await call(ctx, 'computer_session_frame', { sessionId, includeStats: true })
      assert.equal(stats.actions, 4)
      assert.equal(stats.intermediateFrames, 2)
      assert.equal(stats.batchStatus, 'completed')
      assert.equal(stats.batchDispatched, 3)
      assert(Number.isFinite(stats.batchMs) && stats.batchMs >= 0)
      if (selected === 'screencopy') {
        assert(stats.skippedEncodes - liveFrame.stats.skippedEncodes >= 2)
        assert(Number.isFinite(stats.captureMs) && Number.isFinite(stats.encodeMs))
      } else if (selected === 'grim') {
        assert.equal(stats.skippedEncodes, 0)
        assert.equal(stats.encodeMs, null)
      }
      await waitForState(text, 3)
      record('live-batch', stats)
    }
    if (observeCheck) {
      const visible = await call(ctx, 'niri_observe', { waitFor: { kind: 'windowVisible', windowId, focused: true } })
      assert.equal(visible.wait?.windowId, windowId)
      const settled = await call(ctx, 'computer_session_frame', { sessionId: liveStart.sessionId,
        waitFor: { kind: 'stable', stableMs: 150, intervalMs: 80, timeoutMs: 5000 } })
      assert.equal(settled.wait?.matched, true)
      assert(Array.isArray(settled.changedRegions))
      const region = { x: Math.floor(liveX) - 16, y: Math.floor(liveY) - 8, width: 32, height: 16 }
      const crop = await call(ctx, 'niri_capture', { windowId, area, region })
      assert.deepEqual(crop.region, region)
      assert.equal(crop.width, region.width)
      assert.equal(crop.height, region.height)
      record('live-observe', { ...settled.wait, width: crop.width, height: crop.height, verified: live.verification.matched })
    }
    await call(ctx, 'computer_session_stop', { sessionId: liveStart.sessionId })
    record('live-stop', { sessionId: liveStart.sessionId })
    save(true)
  } catch (error) {
    steps.push({ step: 'flow', ok: false, error: String(error).slice(0, 400) })
    save(false)
  }
}
