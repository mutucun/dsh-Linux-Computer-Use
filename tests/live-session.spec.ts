import { afterEach, expect, it, vi } from 'vitest'
import { LiveSessionManager } from '../src/live-session.ts'
import { DesktopBackend, SnapshotId } from '../src/backend.ts'
import { createTools } from '../src/tools.ts'
import type { Desktop } from '../src/desktop.ts'
import type { Config } from '../src/config.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'

afterEach(() => { vi.useRealTimers() })

function fakeBackend() {
  let counter = 0
  const actions: unknown[] = []
  return {
    actions,
    configForLive: { commandTimeoutMs: 1000 },
    queue: { run: async (_signal: AbortSignal, body: (signal: AbortSignal) => Promise<unknown>) => body(_signal) },
    async capture(windowId: number, owner: object | undefined, _signal: AbortSignal, area: 'window' | 'output') {
      const frame = ++counter
      return { data: { snapshotId: `snapshot-${frame}`, windowId, area, output: 'DP-1', width: 640, height: 480, coordinates: 'stored-image-pixels' as const }, image: { attachmentId: `image-${frame}`, mediaType: 'image/png' as const, bytes: 1, width: 640, height: 480 } }
    },
    async input(snapshotId: string, action: unknown) { actions.push([snapshotId, action]); return { dispatched: true } },
    dispose: async () => undefined,
  } as any
}

/** Keep real queue, snapshot expiry, frame fingerprints and input checks. */
function fixture(options: Partial<Config> = {}) {
  const output = { x: 0, y: 0, width: 800, height: 600, scale: 1, transform: 'Normal' as const }
  const capture = vi.fn(async (): Promise<Buffer> => Buffer.from('same image'))
  const type = vi.fn(async () => {})
  const desktop = { name: 'fixture', capture, type, state: async () => ({
    windows: [{ id: 7, pid: 42, app_id: 'fixture', title: 'Fixture', workspace_id: null, output: 'DP-1', is_focused: true,
      layout: { tile_pos_in_workspace_view: [0, 0], window_size: [800, 600], window_offset_in_tile: [0, 0] } }],
    workspaces: [], outputs: { 'DP-1': { logical: output } },
  }) } as unknown as Desktop
  const config = { commandTimeoutMs: 5_000, maxPendingCalls: 8, maxImageBytes: 1024, maxSnapshots: 16, snapshotTtlMs: 750,
    allowedAppIds: [], readOnly: { get: () => false }, maxTextLength: 100, ...options } as unknown as Config
  const saveImage = vi.fn(async ({ data }: { data: Buffer }) => ({ attachmentId: data.toString(), width: 800, height: 600,
    mediaType: 'image/png', bytes: data.length }))
  const backend = new DesktopBackend({ run: vi.fn() }, config, { saveImage } as unknown as AttachmentStore, desktop)
  return { backend, live: backend.live, desktop, output, capture, saveImage, type, owner: {}, signal: new AbortController().signal }
}

it('waits for a visible window outside the desktop queue and respects the allowed application list', async () => {
  vi.useFakeTimers()
  const { backend, desktop, signal, owner, capture } = fixture({ sessionWaitTool: true, allowedAppIds: ['fixture'] })
  const wait = createTools(backend).find(t => t.name === 'computer_session_wait')!
  const state = await desktop.state(signal)
  state.windows[0]!.visible = false
  desktop.state = async () => state
  const run = (appId: string) => wait.execute({ condition: { kind: 'windowVisible', appId, timeoutMs: 250, intervalMs: 100 } }, { agent: owner, signal } as any)
  try {
    const waiting = run('fixture')
    await vi.advanceTimersByTimeAsync(50)
    expect(backend.queue.busy).toBe(false)
    await backend.queue.run(signal, async () => { state.windows[0]!.visible = true })
    await vi.advanceTimersByTimeAsync(50)
    await expect(waiting).resolves.toMatchObject({ data: { wait: { matched: true, attempts: 2, windowId: 7 } } })
    state.windows[0]!.app_id = 'outside'
    const missing = run('outside')
    await vi.advanceTimersByTimeAsync(250)
    await expect(missing).resolves.toMatchObject({ data: { wait: { matched: false, timedOut: true } } })
    expect(capture).not.toHaveBeenCalled()
  } finally { await backend.dispose() }
})

it('waits for consecutive stable observations and cancels on session stop', async () => {
  vi.useFakeTimers()
  const { backend, live, owner, signal, capture } = fixture({ snapshotTtlMs: 30000 })
  const frame = createTools(backend).find(t => t.name === 'computer_session_frame')!
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const args = { sessionId: data.sessionId, waitFor: { kind: 'stable', stableMs: 200, intervalMs: 100, timeoutMs: 800 } }
    const pending = frame.execute(args, { agent: owner, signal } as any)
    await vi.advanceTimersByTimeAsync(50)
    capture.mockResolvedValue(Buffer.from('later'))
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toMatchObject({ data: { wait: { matched: true, attempts: 4, elapsedMs: 300 } } })
    await expect(frame.execute(args, { agent: {}, signal } as any)).rejects.toThrow('foreign')
    const stopped = expect(frame.execute(args, { agent: owner, signal } as any)).rejects.toThrow(/stopped|abort/i)
    await vi.advanceTimersByTimeAsync(20)
    await live.stop(data.sessionId, owner)
    await stopped
    expect(backend.queue.busy).toBe(false)
  } finally { await backend.dispose() }
})

it('checks a visible element after dispatch and never replays on an unmet expectation', async () => {
  vi.useFakeTimers()
  const { backend, desktop, live, owner, signal, type } = fixture({ accessibility: true, maxSnapshots: 1 })
  const tree = vi.fn(async () => ({ nodes: [{ path: [1], name: 'Ready', role: 'dialog', actions: [] }], truncated: false }))
  desktop.tree = tree
  const tool = createTools(backend).find(t => t.name === 'computer_session_action')!
  const action = [{ kind: 'text', text: 'once' }]
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const run = (frameId: string, condition: object) => tool.execute({ sessionId: data.sessionId, frameId,
      actions: action, expect: condition }, { agent: owner, signal } as any) as Promise<any>
    const matched = await run(data.frameId, { kind: 'elementVisible', name: 'Ready', role: 'dialog' })
    expect(matched.data.verification).toMatchObject({ matched: true, attempts: 1 })
    expect(tree).toHaveBeenCalledWith(expect.objectContaining({ visibleOnly: true, pid: 42 }), expect.anything())
    const pending = run(matched.data.frameId, { kind: 'changed', timeoutMs: 300, intervalMs: 100 })
    await vi.advanceTimersByTimeAsync(300)
    const timedOut = await pending
    expect(timedOut.data.verification).toMatchObject({ matched: false, timedOut: true })
    expect(timedOut.data.results).toEqual([{ kind: 'text', dispatched: true }])
    expect(type).toHaveBeenCalledTimes(2)
    await expect(run(matched.data.frameId, { kind: 'changed' })).rejects.toThrow('expired')
    await expect(run(timedOut.data.frameId, { kind: 'elementVisible' })).rejects.toThrow()
    expect(type).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

it('keeps crops in logical units and maps scaled live input to the cropped origin for every step', async () => {
  const { backend, desktop, owner, signal, capture, saveImage } = fixture()
  const state = await desktop.state(signal)
  state.windows[0]!.layout.tile_pos_in_workspace_view = [40, 30]
  state.windows[0]!.layout.window_size = [600, 400]
  desktop.state = async () => state
  desktop.pointer = vi.fn(async () => {})
  saveImage.mockImplementation(async () => ({ attachmentId: 'small', bytes: 10, mediaType: 'image/png', width: 100, height: 50 }))
  const invoke = (name: string, args: object) => createTools(backend).find(tool => tool.name === name)!
    .execute(args, { agent: owner, signal } as any) as Promise<any>
  const region = { x: 100, y: 75, width: 200, height: 100 }
  try {
    const args = { windowId: 7, area: 'window', region }
    const still = await invoke('niri_capture', args)
    expect(still.data).toMatchObject({ region, area: 'window', width: 100, height: 50 })
    const { data } = await invoke('computer_session_start', args)
    expect(data.region).toEqual(region)
    const moved = await invoke('computer_session_action', { sessionId: data.sessionId, frameId: data.frameId,
      actions: [{ kind: 'move', x: 25, y: 10 }, { kind: 'click', x: 50, y: 25 }] })
    expect(moved.data.region).toEqual(region)
    expect(desktop.pointer).toHaveBeenNthCalledWith(1, expect.objectContaining({ point: { x: 190, y: 125 } }), expect.anything(), expect.any(AbortSignal))
    expect(desktop.pointer).toHaveBeenNthCalledWith(2, expect.objectContaining({ point: { x: 240, y: 155 } }), expect.anything(), expect.any(AbortSignal))
    expect(capture).toHaveBeenCalledTimes(4)
    for (const args of capture.mock.calls as unknown[][]) expect(args[0]).toMatchObject({ x: 140, y: 105, width: 200, height: 100 })
    state.windows[0]!.layout.window_size = [250, 250]
    await expect(invoke('computer_session_frame', { sessionId: data.sessionId, refresh: true })).rejects.toThrow(/region/i)
    expect(capture).toHaveBeenCalledTimes(4)
  } finally { await backend.dispose() }
})

it.each([{ x: -1 }, { width: 0 }, { height: 1.5 }, { x: 799 }, { width: Number.MAX_SAFE_INTEGER }])(
  'fails before capture for invalid crop geometry (%#)', async part => {
    const { backend, capture, signal, owner } = fixture()
    const tool = createTools(backend).find(item => item.name === 'niri_capture')!
    try {
      await expect(tool.execute({ windowId: 7, region: { x: 10, y: 10, width: 20, height: 20, ...part } },
        { agent: owner, signal } as any)).rejects.toThrow()
      expect(capture).not.toHaveBeenCalled()
    } finally { await backend.dispose() }
  })

it('treats immediate changes as verification and does not issue a redundant copy', async () => {
  const { backend, live, signal, owner, capture, type } = fixture()
  const tool = createTools(backend).find(t => t.name === 'computer_session_action')!
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    capture.mockResolvedValue(Buffer.from('changed'))
    const result = await tool.execute({ sessionId: data.sessionId, frameId: data.frameId,
      actions: [{ kind: 'text', text: 'once' }], expect: { kind: 'changed' } }, { agent: owner, signal } as any)
    expect(result).toMatchObject({ data: { verification: { matched: true }, results: [{ dispatched: true }] } })
    expect(capture).toHaveBeenCalledTimes(2)
    expect(type).toHaveBeenCalledOnce()
  } finally { await backend.dispose() }
})

it('reports an interrupted verification without sending twice, and rejects unsupported checks before input', async () => {
  vi.useFakeTimers()
  const { backend, owner, live, signal, type } = fixture({ accessibility: false })
  const tool = createTools(backend).find(t => t.name === 'computer_session_action')!
  const controller = new AbortController()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const request = { sessionId: data.sessionId, frameId: data.frameId, actions: [{ kind: 'text', text: 'once' }] }
    await expect(tool.execute({ ...request, expect: { kind: 'elementVisible', name: 'button' } },
      { agent: owner, signal } as any)).rejects.toThrow('disabled')
    expect(type).not.toHaveBeenCalled()
    const check = expect(tool.execute({ ...request, expect: { kind: 'changed' } }, { agent: owner, signal: controller.signal } as any))
      .rejects.toThrow(/1 actions acknowledged.*do not replay/)
    await vi.advanceTimersByTimeAsync(20)
    controller.abort()
    await check
    expect(type).toHaveBeenCalledOnce()
    await expect(tool.execute(request, { agent: owner, signal } as any)).rejects.toThrow('expired')
  } finally { await backend.dispose() }
})

it('reuses the stored attachment only for identical captures within one live session', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, saveImage, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(capture).toHaveBeenCalledTimes(11)
    expect(saveImage).toHaveBeenCalledOnce()
    capture.mockResolvedValue(Buffer.from('new image'))
    await vi.advanceTimersByTimeAsync(500)
    expect(saveImage).toHaveBeenCalledTimes(2)
    await live.stop(data.sessionId, owner)
    await live.start(7, 'window', {}, signal)
    expect(saveImage).toHaveBeenCalledTimes(3)
  } finally { await backend.dispose() }
})

it('keeps stationary frames actionable with a fresh snapshot and rotates the id after input', async () => {
  vi.useFakeTimers()
  const { backend, live, type, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(1_500)
    const { data: current } = await live.frame(data.sessionId, owner, signal)
    expect(current.frameId).toBe(data.frameId)
    expect(current.snapshotId).not.toBe(data.snapshotId)
    expect(current.capturedAt).toBeGreaterThan(data.capturedAt)
    const actions = [{ kind: 'text' as const, text: 'once' }]
    const result = await live.action(data.sessionId, data.frameId, actions, owner, signal)
    expect(result.frame.data.frameId).not.toBe(data.frameId)
    await expect(live.action(data.sessionId, data.frameId, actions, owner, signal)).rejects.toThrow('expired')
    expect(type).toHaveBeenCalledOnce()
  } finally { await backend.dispose() }
})

it('does not revive tokens consumed by another tool even on an unchanged desktop', async () => {
  vi.useFakeTimers()
  const { backend, live, type, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const action = { kind: 'text' as const, text: 'once' }
    await backend.input(SnapshotId.parse(data.snapshotId), action, owner, signal)
    await vi.advanceTimersByTimeAsync(500)
    await expect(live.action(data.sessionId, data.frameId, [action], owner, signal)).rejects.toThrow('expired')
    const current = await live.frame(data.sessionId, owner, signal)
    await backend.input(SnapshotId.parse(current.data.snapshotId), action, owner, signal)
    const replacement = await live.frame(data.sessionId, owner, signal)
    expect(replacement.data.frameId).not.toBe(current.data.frameId)
    expect(type).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

it('invalidates a frame when either desktop metadata or image content changes', async () => {
  vi.useFakeTimers()
  const { backend, live, output, capture, type, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    output.scale = 2
    await vi.advanceTimersByTimeAsync(500)
    const scaled = await live.frame(data.sessionId, owner, signal)
    expect(scaled.data.frameId).not.toBe(data.frameId)
    capture.mockResolvedValue(Buffer.from('other image'))
    await vi.advanceTimersByTimeAsync(500)
    await expect(live.action(data.sessionId, scaled.data.frameId, [{ kind: 'text', text: 'old' }], owner, signal)).rejects.toThrow('expired')
    expect(type).not.toHaveBeenCalled()
  } finally { await backend.dispose() }
})

it('reports failed refreshes, retires the last snapshot and recovers with a new id', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, type, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    capture.mockRejectedValueOnce(new Error('display unavailable'))
    await vi.advanceTimersByTimeAsync(500)
    await expect(live.frame(data.sessionId, owner, signal)).rejects.toThrow('display unavailable')
    const action = { kind: 'text' as const, text: 'old' }
    await expect(live.action(data.sessionId, data.frameId, [action], owner, signal)).rejects.toThrow('expired')
    await expect(backend.input(SnapshotId.parse(data.snapshotId), action, owner, signal)).rejects.toThrow('snapshotId')
    expect(type).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    const fresh = await live.frame(data.sessionId, owner, signal)
    expect(fresh.data.frameId).not.toBe(data.frameId)
    await live.stop(data.sessionId, owner)
    await expect(backend.input(SnapshotId.parse(fresh.data.snapshotId), action, owner, signal)).rejects.toThrow('snapshotId')
  } finally { await backend.dispose() }
})

it.each([
  { kind: 'drag', x: 10, y: 20, toX: 30 },
  { kind: 'drag', x: 10, y: 20, toX: 800, toY: 10 },
  { kind: 'click', x: -1, y: 10 },
  { kind: 'scroll', x: 2, y: 2 },
  { kind: 'text', text: 'x'.repeat(101) },
  { kind: 'text', text: 'abc\0def' },
])('preflights later invalid inputs before dispatching any part of a batch (%#)', async action => {
  const { backend, live, type, owner, signal, capture } = fixture()
  const tool = createTools(backend).find(t => t.name === 'computer_session_action')!
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const first = { kind: 'text' as const, text: 'first' }
    const args = { sessionId: data.sessionId, frameId: data.frameId, actions: [first, action] }
    const result = tool.execute(args, { agent: owner, signal } as any)
    await expect(result).rejects.toMatchObject({ progress: { failedStep: 2, phase: 'preflight', dispatched: 0 } })
    expect(type).not.toHaveBeenCalled()
    expect(capture).toHaveBeenCalledOnce()
    await live.action(data.sessionId, data.frameId, [first], owner, signal)
    expect(type).toHaveBeenCalledOnce()
  } finally { await backend.dispose() }
})

it.each(['dispatch', 'refresh'] as const)('reports acknowledged inputs on %s failure and permits explicit observation', async phase => {
  const { backend, live, capture, type, owner, signal } = fixture()
  const tool = createTools(backend).find(t => t.name === 'computer_session_frame')!
  const actions = ['alpha', 'bravo', 'charlie'].map(text => ({ kind: 'text' as const, text }))
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    if (phase === 'dispatch') type.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('delivery unclear'))
    else capture.mockResolvedValueOnce(Buffer.from('next')).mockRejectedValueOnce(new Error('refresh failed'))
    const progress = { failedStep: 2, phase, total: 3, dispatched: phase === 'dispatch' ? 1 : 2 }
    await expect(live.action(data.sessionId, data.frameId, actions, owner, signal)).rejects.toMatchObject({
      progress, message: expect.stringContaining('step 2/3'),
    })
    await expect(live.frame(data.sessionId, owner, signal)).rejects.toThrow('Do not replay')
    const args = { sessionId: data.sessionId, refresh: true, includeStats: true }
    const read = (agent: object) => tool.execute(args, { signal, agent } as any)
    await expect(read({})).rejects.toThrow('foreign')
    await expect(read(owner)).resolves.toMatchObject({ data: { frameId: expect.not.stringMatching(data.frameId), stats: { lastBatchFailure: progress } } })
    await expect(live.action(data.sessionId, data.frameId, actions, owner, signal)).rejects.toThrow('expired')
    expect(type).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

it('reports total and last-frame times and keeps failed batch timing local', async () => {
  vi.useFakeTimers()
  const { backend, live, owner, signal, type, capture } = fixture({ snapshotTtlMs: 30_000 })
  const action = createTools(backend).find(t => t.name === 'computer_session_action')!
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const other = await live.start(7, 'window', {}, signal)
    type.mockImplementation(async () => { vi.advanceTimersByTime(7) })
    capture.mockImplementation(async () => { vi.advanceTimersByTime(11); return Buffer.from('same image') })
    const args = { sessionId: data.sessionId, frameId: data.frameId, includeStats: true,
      actions: [{ kind: 'text' as const, text: 'one' }, { kind: 'text' as const, text: 'two' }] }
    const pending = action.execute(args, { agent: owner, signal } as any)
    vi.advanceTimersByTime(5)
    const result = await pending as any
    expect(result.data.stats).toMatchObject({ batchMs: 36, batchDispatchMs: 14, batchRefreshMs: 22,
      batchQueueMs: 5, batchSize: 2, batchDispatched: 2, batchStatus: 'completed', lastCaptureMs: 11 })
    expect(() => live.stats(other.data.sessionId, owner)).toThrow('foreign')
    type.mockImplementationOnce(async () => { vi.advanceTimersByTime(9); throw new Error('interrupted') })
    await expect(live.action(data.sessionId, result.data.frameId, args.actions, owner, signal)).rejects.toThrow('interrupted')
    expect(live.stats(data.sessionId, owner)).toMatchObject({ batchMs: 9, batchDispatchMs: 9, batchRefreshMs: 0,
      batchQueueMs: 0, batchDispatched: 0, batchStatus: 'failed', lastBatchFailure: { phase: 'dispatch' } })
  } finally { await backend.dispose() }
})

it('never repeats partial input or reissues its frame after a failed batch', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, type, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const actions = [{ kind: 'text' as const, text: 'once' }, { kind: 'text' as const, text: 'twice' }]
    capture.mockRejectedValueOnce(new Error('lost after input'))
    await expect(live.action(data.sessionId, data.frameId, actions, owner, signal)).rejects.toThrow('lost after input')
    await expect(live.frame(data.sessionId, owner, signal)).rejects.toThrow('lost after input')
    await vi.advanceTimersByTimeAsync(500)
    const fresh = await live.frame(data.sessionId, owner, signal)
    expect(fresh.data.frameId).not.toBe(data.frameId)
    type.mockRejectedValueOnce(new Error('partial dispatch'))
    await expect(live.action(data.sessionId, fresh.data.frameId, actions, owner, signal)).rejects.toThrow('partial dispatch')
    await vi.advanceTimersByTimeAsync(500)
    await expect(live.action(data.sessionId, fresh.data.frameId, actions, owner, signal)).rejects.toThrow('expired')
    expect(type).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

it('bounds repeated event wakeups and forces foreground validation before the timer', async () => {
  vi.useFakeTimers()
  const { backend, live, desktop, capture, owner, signal, type } = fixture({ snapshotTtlMs: 30_000 })
  let wake!: () => void
  const unwatch = vi.fn()
  desktop.watchChanges = (listener, id) => { expect(id).toBe(7); wake = listener; return unwatch }
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    for (let i = 0; i < 12; i++) { wake(); await vi.advanceTimersByTimeAsync(25) }
    expect(capture).toHaveBeenCalledTimes(3)
    expect(live.stats(data.sessionId, owner)).toMatchObject({ eventWakeups: 2, droppedFrames: 0 })
    capture.mockResolvedValue(Buffer.from('changed'))
    wake()
    await expect(live.action(data.sessionId, data.frameId, [{ kind: 'text', text: 'once' }], owner, signal)).rejects.toThrow('expired')
    expect(type).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(125)
    expect(capture).toHaveBeenCalledTimes(4)
    await live.stop(data.sessionId, owner)
    expect(unwatch).toHaveBeenCalledOnce()
  } finally { await backend.dispose() }
})

it('preserves one trailing event when the compositor changes during a copy', async () => {
  vi.useFakeTimers()
  const { backend, live, desktop, capture, owner, signal } = fixture({ snapshotTtlMs: 30_000 })
  let wake!: () => void
  desktop.watchChanges = listener => { wake = listener; return () => {} }
  const copy = Promise.withResolvers<Buffer>()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    capture.mockReturnValueOnce(copy.promise)
    await vi.advanceTimersByTimeAsync(500)
    wake(); wake(); wake()
    copy.resolve(Buffer.from('same image'))
    await vi.advanceTimersByTimeAsync(124)
    expect(capture).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(capture).toHaveBeenCalledTimes(3)
    expect(live.stats(data.sessionId, owner)).toMatchObject({ eventWakeups: 1, droppedFrames: 0 })
    await vi.advanceTimersByTimeAsync(125)
    expect(capture).toHaveBeenCalledTimes(3)
  } finally { copy.resolve(Buffer.from('done')); await backend.dispose() }
})

it('drops one event tick while busy without a zero-delay retry', async () => {
  vi.useFakeTimers()
  const { backend, live, desktop, capture, owner, signal } = fixture()
  let wake!: () => void
  desktop.watchChanges = (listener, id) => { expect(id).toBeUndefined(); wake = listener; return () => {} }
  const busy = Promise.withResolvers<void>()
  try {
    const { data } = await live.start(7, 'output', owner, signal)
    const pending = backend.queue.run(signal, () => busy.promise)
    wake()
    await vi.advanceTimersByTimeAsync(250)
    expect(live.stats(data.sessionId, owner).droppedFrames).toBe(1)
    busy.resolve()
    await pending
    await live.frame(data.sessionId, owner, signal)
    expect(capture).toHaveBeenCalledTimes(2)
  } finally { busy.resolve(); await backend.dispose() }
})

it('skips busy ticks and serializes foreground work behind an active refresh', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, owner, signal } = fixture()
  const foreground = Promise.withResolvers<void>()
  const background = Promise.withResolvers<Buffer>()
  try {
    const { data } = await backend.queue.run(signal, s => live.start(7, 'output', owner, s))
    const pending = backend.queue.run(signal, () => foreground.promise)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(capture).toHaveBeenCalledOnce()
    expect(live.stats(data.sessionId, owner).droppedFrames).toBe(2)
    foreground.resolve()
    await pending
    capture.mockReturnValueOnce(background.promise)
    await vi.advanceTimersByTimeAsync(500)
    expect(capture).toHaveBeenCalledTimes(2)
    const entered = vi.fn(async () => {})
    const waiting = backend.queue.run(signal, entered)
    await vi.advanceTimersByTimeAsync(10)
    expect(entered).not.toHaveBeenCalled()
    background.resolve(Buffer.from('new image'))
    await waiting
    expect(entered).toHaveBeenCalledOnce()
    const frame = await live.frame(data.sessionId, owner, signal)
    await backend.queue.run(signal, s => live.action(data.sessionId, frame.data.frameId, [{ kind: 'text', text: 'ok' }], owner, s))
  } finally {
    foreground.resolve()
    background.resolve(Buffer.from('done'))
    await backend.dispose()
  }
})

it.each(['read', 'changed', 'same', 'failed'])('rechecks skipped frames before %s without replaying input', async mode => {
  vi.useFakeTimers()
  const { backend, live, capture, type, owner, signal } = fixture({ snapshotTtlMs: 30_000 })
  const gate = Promise.withResolvers<void>()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const pending = backend.queue.run(signal, () => gate.promise)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(live.stats(data.sessionId, owner).droppedFrames).toBe(10)
    gate.resolve()
    await pending
    if (mode === 'failed') capture.mockRejectedValueOnce(new Error('disconnected'))
    else if (mode !== 'same') capture.mockResolvedValue(Buffer.from('new page'))
    if (mode === 'read') {
      const frame = await backend.queue.run(signal, s => live.frame(data.sessionId, owner, s))
      expect(frame.data.frameId).not.toBe(data.frameId)
      expect(frame.data.capturedAt - data.capturedAt).toBe(5_000)
    } else {
      const request = backend.queue.run(signal, s => live.action(data.sessionId, data.frameId, [{ kind: 'text', text: 'once' }], owner, s))
      if (mode === 'same') await expect(request).resolves.toMatchObject({ results: [{ dispatched: true }] })
      else await expect(request).rejects.toThrow(mode === 'failed' ? 'disconnected' : 'expired')
      if (mode === 'changed') expect((await live.frame(data.sessionId, owner, signal)).data.frameId).not.toBe(data.frameId)
      if (mode === 'failed') await expect(live.frame(data.sessionId, owner, signal)).rejects.toThrow('disconnected')
    }
    expect(capture).toHaveBeenCalledTimes(mode === 'same' ? 3 : 2)
    expect(type).toHaveBeenCalledTimes(mode === 'same' ? 1 : 0)
  } finally { gate.resolve(); await backend.dispose() }
})

it('limits frame age even before a scheduled refresh and reports stats only to the owner', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, owner, signal } = fixture({ snapshotTtlMs: 30_000, liveMaxFrameAgeMs: 200 })
  const tool = createTools(backend).find(t => t.name === 'computer_session_frame')!
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(200)
    const args = { sessionId: data.sessionId, includeStats: true }
    const read = (agent: object) => tool.execute(args, { agent, signal } as any)
    await expect(read({})).rejects.toThrow('foreign')
    await expect(read(owner)).resolves.toMatchObject({ data: { frameId: data.frameId, stats: {
      frames: 2, actions: 0, frameAgeMs: 0, droppedFrames: 0, attachmentSaves: 1, queueWaitMs: expect.any(Number), lastCaptureMs: expect.any(Number),
      captureMs: null, encodeMs: null, attachmentMs: 0, ipcMs: expect.any(Number), bufferReuses: 0, skippedEncodes: 0,
      inputWorkerStarts: 0, fallbackCount: 0, eventWakeups: 0, idleProbes: 0, screencopyRequests: 0,
    } } })
    expect(capture).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

it.each([100, 20])('does not recapture or count an old tick %i ms after a foreground read starts', async remaining => {
  vi.useFakeTimers()
  const { backend, live, capture, owner, signal } = fixture({ snapshotTtlMs: 30_000 })
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(6500 - remaining)
    const before = capture.mock.calls.length
    capture.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 57))
      return Buffer.from('same image')
    })
    const request = backend.queue.run(signal, s => live.frame(data.sessionId, owner, s))
    await vi.advanceTimersByTimeAsync(remaining + 60)
    await request
    expect(capture).toHaveBeenCalledTimes(before + 1)
    expect(live.stats(data.sessionId, owner).droppedFrames).toBe(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(capture).toHaveBeenCalledTimes(before + 2)
  } finally { await backend.dispose() }
})

it('backs off after identical frames and speeds up after input', async () => {
  vi.useFakeTimers()
  const { backend, live, capture, owner, signal } = fixture({ snapshotTtlMs: 30_000 })
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(capture.mock.calls.length).toBeLessThan(11)
    expect(live.stats(data.sessionId, owner).intervalMs).toBeGreaterThan(500)
    await live.action(data.sessionId, data.frameId, [{ kind: 'text', text: 'resume' }], owner, signal)
    expect(live.stats(data.sessionId, owner).intervalMs).toBeLessThanOrEqual(500)
    const count = capture.mock.calls.length
    await vi.advanceTimersByTimeAsync(500)
    expect(capture.mock.calls.length).toBeGreaterThan(count)
  } finally { await backend.dispose() }
})

it('enforces frame age for ordinary input using a live snapshot even at a fixed cadence', async () => {
  vi.useFakeTimers()
  const { backend, live, type, owner, signal, capture } = fixture({ snapshotTtlMs: 30_000, liveAdaptiveRefresh: false, liveMaxFrameAgeMs: 200 })
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(210)
    await expect(backend.input(data.snapshotId, { kind: 'text', text: 'late' }, owner, signal)).rejects.toThrow('expired')
    expect(type).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4_790)
    expect(capture).toHaveBeenCalledTimes(11)
    expect(live.stats(data.sessionId, owner).intervalMs).toBe(500)
  } finally { await backend.dispose() }
})

it('checks every intermediate frame without storing it and preserves scaled coordinates', async () => {
  const { backend, live, desktop, capture, saveImage, owner, signal } = fixture()
  const pointer = vi.fn(async () => {})
  desktop.pointer = pointer
  saveImage.mockImplementation(async () => ({ attachmentId: 'small', mediaType: 'image/png', bytes: 1, width: 400, height: 300 }))
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    const result = await live.action(data.sessionId, data.frameId, [
      { kind: 'text', text: 'one' },
      { kind: 'click', x: 200, y: 150, axis: 'vertical', button: 'left' },
      { kind: 'text', text: 'two' },
    ], owner, signal)
    expect(pointer).toHaveBeenCalledWith(expect.objectContaining({ point: { x: 400, y: 300 } }), expect.anything(), expect.anything())
    expect(capture).toHaveBeenCalledTimes(4)
    expect(saveImage).toHaveBeenCalledTimes(2)
    expect(result.frame.data.frameId).not.toBe(data.frameId)
    expect(live.stats(data.sessionId, owner)).toMatchObject({ frames: 4, intermediateFrames: 2, attachmentSaves: 2, actions: 3 })
  } finally { await backend.dispose() }
})

it('stops a batch when its coordinate space changes between actions', async () => {
  const { backend, live, output, type, saveImage, owner, signal } = fixture()
  try {
    const { data } = await live.start(7, 'window', owner, signal)
    type.mockImplementationOnce(async () => { output.scale = 2 })
    const actions = ['first','second'].map(text => ({ kind: 'text' as const, text }))
    await expect(live.action(data.sessionId, data.frameId, actions, owner, signal)).rejects.toMatchObject({
      progress: { failedStep: 1, phase: 'refresh', dispatched: 1 },
    })
    expect(type).toHaveBeenCalledOnce()
    expect(saveImage).toHaveBeenCalledOnce()
    await expect(live.frame(data.sessionId, owner, signal, true)).resolves.toHaveProperty('image')
  } finally { await backend.dispose() }
})

it('keeps only the newest frame and executes an ordered action batch', async () => {
  const backend = fakeBackend(); const manager = new LiveSessionManager(backend, 10_000, 100)
  const owner = {}; const started = await manager.start(7, 'output', owner, new AbortController().signal)
  expect(started.data.frameId).toBeTruthy()
  const result = await manager.action(started.data.sessionId, started.data.frameId, [
    { kind: 'text', text: 'one' }, { kind: 'key', key: 'Return', modifiers: [] },
  ], owner, new AbortController().signal)
  expect(backend.actions.map((item: any) => item[0])).toEqual(['snapshot-1', 'snapshot-2'])
  expect(result.frame.data.snapshotId).toBe('snapshot-3')
  await manager.stop(started.data.sessionId, owner)
})

it('rejects a foreign owner and an expired frame', async () => {
  const backend = fakeBackend(); const manager = new LiveSessionManager(backend, 10, 100)
  const owner = {}; const started = await manager.start(7, 'output', owner, new AbortController().signal)
  await expect(manager.frame(started.data.sessionId, {}, new AbortController().signal)).rejects.toThrow('foreign')
  await new Promise(resolve => setTimeout(resolve, 20))
  await expect(manager.action(started.data.sessionId, started.data.frameId, [{ kind: 'text', text: 'late' }], owner, new AbortController().signal)).rejects.toThrow('expired')
})

it('renews on reads, then releases idle sessions and stops captures without another call', async () => {
  vi.useFakeTimers()
  const backend = fakeBackend()
  const capture = vi.spyOn(backend, 'capture')
  const manager = new LiveSessionManager(backend, 1_200, 2, { maxSessions: 1 })
  const owner = {}; const signal = new AbortController().signal
  try {
    const { data } = await manager.start(7, 'output', owner, signal)
    await vi.advanceTimersByTimeAsync(1_000)
    await manager.frame(data.sessionId, owner, signal)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(manager.stats(data.sessionId, owner).frames).toBe(5)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(capture).toHaveBeenCalledTimes(5)
    await expect(manager.frame(data.sessionId, owner, signal)).rejects.toThrow('expired')
    await expect(manager.start(7, 'output', owner, signal)).resolves.toHaveProperty('data.frameId')
  } finally { await manager.dispose() }
})

it.each(['expire', 'stop', 'dispose'])('cancels a pending refresh on %s', async end => {
  vi.useFakeTimers()
  const backend = fakeBackend()
  const manager = new LiveSessionManager(backend, 800)
  const owner = {}; const signal = new AbortController().signal
  const { data } = await manager.start(7, 'output', owner, signal)
  let cancelled = false
  const capture = vi.spyOn(backend, 'capture').mockImplementation((_id, _owner, pending) =>
    new Promise((_resolve, reject) => (pending as AbortSignal).addEventListener('abort', () => {
      cancelled = true
      reject(new Error('cancelled'))
    }, { once: true })))
  try {
    await vi.advanceTimersByTimeAsync(500)
    expect(capture).toHaveBeenCalledOnce()
    if (end === 'stop') await manager.stop(data.sessionId, owner)
    else if (end === 'dispose') await manager.dispose()
    else await vi.advanceTimersByTimeAsync(300)
    expect(cancelled).toBe(true)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(capture).toHaveBeenCalledOnce()
  } finally { await manager.dispose() }
})

it('drops scheduled ticks while a capture is in flight', async () => {
  const backend = fakeBackend()
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const capture = backend.capture
  backend.capture = async (...args: any[]) => {
    if (++calls === 2) await gate.promise
    return capture(...args)
  }
  const manager = new LiveSessionManager(backend, 10_000, 100)
  const owner = {}
  const started = await manager.start(7, 'output', owner, new AbortController().signal)
  const session = [...(manager as any).sessions.values()][0]
  const pending = session.stream.refresh(new AbortController().signal)
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(session.stream.dropped).toBeGreaterThan(0)
  gate.resolve()
  await pending
  await manager.stop(started.data.sessionId, owner)
})

it('enforces session and action batch limits', async () => {
  let now = 0
  const manager = new LiveSessionManager(fakeBackend(), 10_000, 2, {
    maxSessions: 2, maxSessionsPerOwner: 1, maxSessionStartsPerMinute: 2, maxActionBatchesPerMinute: 1,
    actionWindowMs: 1_000, now: () => now,
  })
  const owner = {}; const signal = new AbortController().signal
  const started = await manager.start(7, 'output', owner, signal)
  await expect(manager.start(7, 'output', owner, signal)).rejects.toThrow('for this Agent')
  const first = await manager.action(started.data.sessionId, started.data.frameId, [{ kind: 'text', text: 'a' }], owner, signal)
  expect(first.results[0]!.dispatched).toBe(true)
  await expect(manager.action(started.data.sessionId, first.frame.data.frameId, [{ kind: 'text', text: 'b' }], owner, signal))
    .rejects.toThrow('rate limit')
  now += 1_001
  await expect(manager.action(started.data.sessionId, first.frame.data.frameId, [{ kind: 'text', text: 'b' }], owner, signal))
    .resolves.toMatchObject({ results: [{ dispatched: true }] })
  expect(manager.stats(started.data.sessionId, owner).frames).toBeGreaterThanOrEqual(3)
})
