import { PassThrough } from 'node:stream'
import { writeFile } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { DesktopBackend } from '../src/backend.ts'
import { createLinuxCuaChannel } from '../src/cua-linux.ts'
import { once } from 'node:events'
import { WaylandDesktop } from '../src/desktops/wayland.ts'
import { CaptureUnavailable, ScreencopyWorker } from '../src/desktops/screencopy.ts'
import { makeInputHelper } from '../src/input-worker.ts'
import { frameFor, type DesktopState } from '../src/state.ts'
import * as Provider from '../src/index.ts'

afterEach(() => { vi.useRealTimers() })

function pngReply(width: number, height: number, header: object = {}) {
  const payload = Buffer.alloc(60)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(payload)
  payload.writeUInt32BE(width, 16)
  payload.writeUInt32BE(height, 20)
  Buffer.from('0000000049454e44ae426082', 'hex').copy(payload, 48)
  return Buffer.concat([Buffer.from(JSON.stringify({ bytes: payload.length, ...header }) + '\n'), payload])
}

function fixture() {
  const state: DesktopState = {
    windows: [{ id: 7, title: 'fixture', app_id: 'fixture', pid: 42, workspace_id: null, output: 'test',
      is_focused: true, layout: { tile_pos_in_workspace_view: [0, 0], window_offset_in_tile: [0, 0], window_size: [1, 1] } }],
    outputs: { test: { logical: { x: 0, y: 0, width: 100, height: 100, scale: 1, transform: 'Normal' } } }, workspaces: [],
  }
  const stdin = new PassThrough(); const stdout = new PassThrough()
  const terminate = vi.fn()
  const pipe = vi.fn(() => ({ stdin, stdout, terminate, done: new Promise<void>(() => {}), waitForExit: async () => true }))
  const helper = vi.fn(async () => ({ protocols: { zwlr_screencopy_manager_v1: 3 }, outputs: ['test'], accessibility: false }))
  const windows = { name: 'niri', state: async () => state, initialize: async () => {}, action: async () => {} }
  const desktop = new WaylandDesktop({ run: vi.fn() }, Provider.Config({ waylandCapture: 'screencopy' }), helper, windows,
    () => new ScreencopyWorker({ pipe } as any, 'fixture', 1024))
  return { desktop, stdin, stdout, pipe, state }
}

it('negotiates live digests, reuses cached PNGs for unchanged frames, and retries an idle damage probe', async () => {
  const { desktop, stdin, stdout } = fixture()
  const requests: any[] = []
  const digest = 'a'.repeat(64)
  const first = pngReply(1, 1, { rawDigest: digest, captureMs: 3, encodeMs: 2 })
  const replies = [
    first,
    Buffer.from(JSON.stringify({ unchanged: true, rawDigest: digest, captureMs: 1, encodeMs: 0 }) + '\n'),
    Buffer.from(JSON.stringify({ idle: true, captureMs: 1, encodeMs: 0 }) + '\n'),
    pngReply(1, 1, { rawDigest: digest, captureMs: 3, encodeMs: 0 }),
  ]
  let replyIndex = 0
  stdin.on('data', (chunk: Buffer) => {
    requests.push(JSON.parse(chunk.toString().trim()))
    stdout.write(replies[replyIndex++]!)
  })
  const signal = AbortSignal.timeout(3_000)
  try {
    await desktop.initialize(signal)
    const frame = frameFor(desktopState(), 7)
    const one = await desktop.capture(frame, signal, { live: true })
    expect(requests[0]).toMatchObject({ live: true, width: 1, height: 1 })
    expect(desktop.captureMeta()).toMatchObject({ rawDigest: digest, captureMs: 3, encodeMs: 2 })
    const two = await desktop.capture(frame, signal, { live: true, previous: digest, damage: true })
    expect(requests[1]).toMatchObject({ live: true, previous: digest, damage: true })
    expect(two.equals(one)).toBe(true)
    const three = await desktop.capture(frame, signal, { live: true, previous: digest, damage: true })
    expect(requests[2]).toMatchObject({ live: true, previous: digest, damage: true })
    expect(requests[3]).toMatchObject({ live: true, previous: digest })
    expect(requests[3]?.damage).toBeUndefined()
    expect(three.equals(one)).toBe(true)
  } finally { await desktop.dispose() }
})

function desktopState(): DesktopState {
  return {
    windows: [{ id: 7, title: 'fixture', app_id: 'fixture', pid: 42, workspace_id: null, output: 'test',
      is_focused: true, layout: { tile_pos_in_workspace_view: [0, 0], window_offset_in_tile: [0, 0], window_size: [1, 1] } }],
    outputs: { test: { logical: { x: 0, y: 0, width: 100, height: 100, scale: 1, transform: 'Normal' } } }, workspaces: [],
  }
}

const digest = 'a'.repeat(64)
const header = (fields: object) => Buffer.from(JSON.stringify(fields) + '\n')

function liveFixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const { desktop, stdin, stdout, state } = fixture()
  state.windows.push({ ...state.windows[0]!, id: 8, is_focused: false,
    layout: { ...state.windows[0]!.layout, tile_pos_in_workspace_view: [10, 0] } })
  const saveImage = vi.fn(async () => ({ attachmentId: `image-${saveImage.mock.calls.length}`, width: 1, height: 1 }))
  const config = { ...Provider.Config({}), readOnly: { get: () => false } }
  const backend = new DesktopBackend({ run: vi.fn() }, config, { saveImage } as unknown as AttachmentStore, desktop)
  const requests: { x: number; previous?: string; compare?: string; damage?: true; guard?: true }[] = []
  const reply = vi.fn((req: typeof requests[number]) => {
    const rawDigest = req.x === 0 ? digest : 'b'.repeat(64)
    if (req.previous) return header({ unchanged: true, rawDigest, captureMs: 1, encodeMs: 0, bufferReused: true })
    return pngReply(1, 1, { rawDigest, captureMs: 8, encodeMs: 4 })
  })
  stdin.on('data', (data: Buffer) => {
    const req = JSON.parse(data.toString())
    requests.push(req)
    stdout.write(reply(req))
  })
  return { backend, desktop, live: backend.live, state, owner: {}, requests, saveImage, reply, signal: new AbortController().signal }
}

it('turns a cropped output into a native region request and keeps output input semantics', async () => {
  const { desktop, stdin, stdout, state } = fixture()
  const signal = AbortSignal.timeout(3000)
  const requests: object[] = []
  stdin.on('data', chunk => {
    const req = JSON.parse(chunk.toString())
    requests.push(req)
    stdout.write(pngReply(req.width, req.height))
  })
  const region = { x: 12, y: 8, width: 60, height: 40 }
  try {
    await desktop.initialize(signal)
    const frame = frameFor(state, 7, 'output', region)
    await desktop.capture(frame, signal)
    expect(frame.area).toBe('output')
    expect(requests[0]).toMatchObject({ ...region, area: 'window', outputWidth: 100, outputHeight: 100 })
  } finally { await desktop.dispose() }
})

it('projects native change tiles to the stored image and clears them on a fresh identical copy', async () => {
  const { backend, state, live, owner, signal, requests, reply, saveImage } = liveFixture()
  state.windows[0]!.layout.window_size = [80, 80]
  saveImage.mockImplementation(async () => ({ attachmentId: 'scaled', width: 40, height: 40 }))
  const next = 'c'.repeat(64)
  reply.mockReturnValueOnce(pngReply(80, 80, { rawDigest: digest }))
  const changed = pngReply(80, 80, { rawDigest: next, changeMask: 1 << 6 })
  changed[changed.length - 20] = 3
  reply.mockReturnValueOnce(changed).mockReturnValueOnce(header({ unchanged: true, rawDigest: next, encodeMs: 0 }))
  try {
    await backend.initialize(signal)
    const start = await live.start(7, 'window', owner, signal, undefined, true)
    expect(requests[0]).toMatchObject({ trackChanges: true })
    expect(start.data.changedRegions).toEqual([{ x: 0, y: 0, width: 40, height: 40 }])
    const current = await live.frame(start.data.sessionId, owner, signal, true)
    expect(current.data.changedRegions).toEqual([{ x: 20, y: 10, width: 10, height: 10 }])
    const same = await live.frame(start.data.sessionId, owner, signal, true)
    expect(same.data.changedRegions).toEqual([])
    expect(same.data.frameId).toEqual(current.data.frameId)
  } finally { await backend.dispose() }
})

it('leaves timestamps and tokens untouched on idle, backs off and rechecks stale foreground reads', async () => {
  const { backend, live, owner, requests, saveImage, reply, signal } = liveFixture()
  try {
    await backend.initialize(signal)
    const first = await live.start(7, 'window', owner, signal)
    const id = first.data.sessionId
    reply.mockImplementation(req => req.damage ? header({ idle: true, captureMs: 50, encodeMs: 0 })
      : pngReply(1, 1, { rawDigest: digest, captureMs: 6, encodeMs: 3 }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(requests).toHaveLength(3)
    expect((await live.frame(id, owner, signal)).data).toEqual(first.data)
    await vi.advanceTimersByTimeAsync(500)
    expect(live.stats(id, owner)).toMatchObject({ frames: 1, frameAgeMs: 1_500, intervalMs: 1_000 })
    expect(live.stats(id, owner)).toMatchObject({ captureMs: 8, encodeMs: 4, idleProbes: 3, skippedEncodes: 0, screencopyRequests: 4 })
    const current = await live.frame(id, owner, signal)
    expect(current.data.snapshotId).not.toBe(first.data.snapshotId)
    expect(current.data.capturedAt - first.data.capturedAt).toBe(1_500)
    expect(requests).toHaveLength(5)
    expect(requests.at(-1)?.damage).toBeUndefined()
    expect(requests.at(-1)?.previous).toBeUndefined()
    expect(saveImage).toHaveBeenCalledOnce()
    await live.frame(id, owner, signal, true)
    expect(requests).toHaveLength(6)
    expect(requests.at(-1)?.previous).toBeUndefined()
  } finally { await backend.dispose() }
})

it('uses the next scheduled tick after three timeouts and rechecks stale actions without a damage probe', async () => {
  const { backend, desktop, live, owner, requests, reply, state, signal } = liveFixture()
  const input = vi.spyOn(desktop, 'type').mockResolvedValue()
  try {
    await backend.initialize(signal)
    const { data } = await live.start(7, 'window', owner, signal)
    reply.mockImplementation(req => req.damage ? header({ idle: true, captureMs: 50, encodeMs: 0 })
      : req.previous ? header({ unchanged: true, rawDigest: digest, captureMs: 2, encodeMs: 0 })
      : pngReply(1, 1, { rawDigest: digest, captureMs: 7, encodeMs: 1 }))
    await vi.advanceTimersByTimeAsync(14_510)
    expect(requests.slice(1).map(r => Boolean(r.damage))).toEqual([true, true, true, false, true, true, true, false, true, true, true])
    expect(live.stats(data.sessionId, owner)).toMatchObject({ frames: 3, screencopyRequests: 12,
      idleProbes: 9, skippedEncodes: 2, attachmentSaves: 1, frameAgeMs: 6_010 })
    state.windows[0]!.is_focused = false
    await expect(live.action(data.sessionId, data.frameId, [{ kind: 'text', text: 'once' }], owner, signal)).rejects.toThrow('expired')
    expect(requests).toHaveLength(13)
    expect(requests.at(-1)?.previous).toBeUndefined()
    expect(input).not.toHaveBeenCalled()
  } finally { await backend.dispose() }
})

it('compares a fresh foreground copy and reuses only the image after an acknowledged action', async () => {
  const { backend, live, owner, requests, reply, signal, desktop, state, saveImage } = liveFixture()
  const input = vi.spyOn(desktop, 'type').mockResolvedValue()
  try {
    await backend.initialize(signal)
    const start = await live.start(7, 'window', owner, signal)
    const id = start.data.sessionId
    reply.mockImplementation(req => req.compare === digest
      ? header({ unchanged: true, rawDigest: digest, captureMs: 3, encodeMs: 0 })
      : pngReply(1, 1, { rawDigest: digest }))
    const fresh = await live.frame(id, owner, signal, true)
    expect(requests[1]).toMatchObject({ compare: digest })
    expect(requests[1]?.damage).toBeUndefined()
    expect(fresh.data.snapshotId).not.toBe(start.data.snapshotId)
    expect(fresh.image).toBe(start.image)
    const actions = [{ kind: 'text' as const, text: 'hello' }]
    const { frame } = await live.action(id, fresh.data.frameId, actions, owner, signal)
    expect(frame.image).toBe(start.image)
    expect(frame.data.frameId).not.toBe(fresh.data.frameId)
    expect(frame.data.snapshotId).not.toBe(fresh.data.snapshotId)
    expect(saveImage).toHaveBeenCalledOnce()
    expect(live.stats(id, owner)).toMatchObject({ skippedEncodes: 2, attachmentSaves: 1, frames: 3 })
    await expect(live.action(id, fresh.data.frameId, actions, owner, signal)).rejects.toThrow('expired')
    await backend.input(frame.data.snapshotId, actions[0]!, owner, signal)
    const renewed = await live.frame(id, owner, signal, true)
    expect(requests.at(-1)?.compare).toBeUndefined()
    expect(renewed.image).not.toBe(frame.image)
    input.mockImplementationOnce(async () => { state.windows[0]!.pid = 49 })
    const changed = await live.action(id, renewed.data.frameId, actions, owner, signal)
    expect(requests.at(-1)?.compare).toBeUndefined()
    expect(changed.frame.image).not.toBe(renewed.image)
  } finally { await backend.dispose() }
})

it.each([{ idle: true }, { unchanged: true, rawDigest: 'c'.repeat(64) }])('rejects an unconfirmed foreground comparison (%#)', async fields => {
  const { backend, live, owner, reply, signal } = liveFixture()
  try {
    await backend.initialize(signal)
    const { data } = await live.start(7, 'window', owner, signal)
    reply.mockReturnValueOnce(header(fields))
    await expect(live.frame(data.sessionId, owner, signal, true)).rejects.toThrow('Wayland')
    await expect(backend.input(data.snapshotId, { kind: 'text', text: 'test' }, owner, signal)).rejects.toThrow('consumed')
  } finally { await backend.dispose() }
})

it('does one worker request per tick for alternating windows and never shares their attachments', async () => {
  const { backend, live, owner, requests, saveImage, signal } = liveFixture()
  try {
    await backend.initialize(signal)
    const other = {}
    const a = await live.start(7, 'window', owner, signal)
    await vi.advanceTimersByTimeAsync(5)
    const b = await live.start(8, 'window', other, signal)
    await vi.advanceTimersByTimeAsync(14_505)
    expect(requests).toHaveLength(2 + 22)
    for (const req of requests.slice(2)) {
      expect(req.previous).toBe(req.x === 0 ? digest : 'b'.repeat(64))
      expect(req.damage).toBeUndefined()
    }
    expect(saveImage).toHaveBeenCalledTimes(2)
    expect(a.image).not.toBe(b.image)
    const fresh = await live.frame(a.data.sessionId, owner, signal)
    expect(fresh.image).toBe(a.image)
    expect(fresh.data.frameId).toBe(a.data.frameId)
    expect(fresh.data.snapshotId).not.toBe(a.data.snapshotId)
    expect((await live.frame(b.data.sessionId, other, signal)).image).toBe(b.image)
    for (const [id, agent] of [[a.data.sessionId, owner], [b.data.sessionId, other]] as const) {
      expect(live.stats(id, agent)).toMatchObject({ captureMs: 1, encodeMs: 0, attachmentMs: 0,
        skippedEncodes: 11, bufferReuses: 11, screencopyRequests: 12, attachmentSaves: 1, idleProbes: 0 })
    }
  } finally { await backend.dispose() }
})

it('drops the previous digest before a changed identity can be reused', async () => {
  const { backend, live, owner, requests, saveImage, state, signal } = liveFixture()
  try {
    await backend.initialize(signal)
    const first = await live.start(7, 'window', owner, signal)
    state.windows[0]!.pid = 43
    await vi.advanceTimersByTimeAsync(500)
    expect(requests[1]?.previous).toBeUndefined()
    const next = await live.frame(first.data.sessionId, owner, signal)
    expect(next.data.frameId).not.toBe(first.data.frameId)
    expect(saveImage).toHaveBeenCalledTimes(2)
  } finally { await backend.dispose() }
})

const guard = { guard: true, width: 1, height: 1, captureMs: 3, encodeMs: 0, bufferReused: true }

it('uses completed native guards for official input, but always returns PNG for a screenshot', async () => {
  const { backend, desktop, signal, requests, reply, saveImage, state } = liveFixture()
  const channel = createLinuxCuaChannel({ backend, config: backend.configForLive })
  const type = vi.spyOn(desktop, 'type').mockResolvedValue()
  vi.spyOn(desktop, 'pointer').mockResolvedValue()
  vi.spyOn(desktop, 'key').mockResolvedValue()
  const checks = vi.spyOn(desktop, 'state')
  const call = async (method: string, fields: object = {}) => {
    const response = once(channel.stdout, 'data')
    channel.stdin.write(JSON.stringify({ id: method, method, params: { appHandle: 'fixture', windowId: 'linux-window:7', ...fields } }) + '\n')
    return JSON.parse((await response)[0].toString())
  }
  try {
    await backend.initialize(signal)
    reply.mockImplementation(req => req.guard ? header(guard) : pngReply(1, 1))
    expect((await call('click', { x: 0, y: 0 })).result.dispatched).toBe(true)
    expect((await call('typeText', { text: 'fixture' })).result.dispatched).toBe(true)
    expect((await call('pressKey', { key: 'Return' })).result.dispatched).toBe(true)
    expect(checks).toHaveBeenCalledTimes(9)
    expect(requests.map(r => r.guard)).toEqual([true, true, true])
    const shot = await call('screenshot')
    expect(Buffer.from(shot.result.data, 'base64').length).toBe(60)
    expect(requests.at(-1)?.guard).toBeUndefined()
    reply.mockImplementationOnce(() => { state.windows[0]!.is_focused = false; return header(guard) })
    expect((await call('typeText', { text: 'changed' })).error.message).toContain('changed')
    expect(type).toHaveBeenCalledOnce()
    expect(saveImage).not.toHaveBeenCalled()
  } finally { channel.close(); await channel.waitForClose(); await backend.dispose() }
})

it('validates every step of a three-action batch with two guards and one final PNG', async () => {
  const { backend, desktop, live, owner, requests, saveImage, reply, signal } = liveFixture()
  const input = vi.spyOn(desktop, 'pointer').mockResolvedValue()
  vi.spyOn(desktop, 'type').mockResolvedValue()
  vi.spyOn(desktop, 'key').mockResolvedValue()
  const checks = vi.spyOn(desktop, 'state')
  try {
    await backend.initialize(signal)
    const { data } = await live.start(7, 'window', owner, signal)
    checks.mockClear()
    const png = vi.fn(() => pngReply(1, 1, { rawDigest: digest, captureMs: 3, encodeMs: 1 }))
    reply.mockImplementation(req => req.guard ? header(guard) : png())
    const result = await live.action(data.sessionId, data.frameId, [
      { kind: 'click', button: 'left', axis: 'vertical', x: 0, y: 0 },
      { kind: 'text', text: 'fixture' }, { kind: 'key', key: 'Return', modifiers: [] },
    ], owner, signal)
    expect(requests.slice(1).map(r => r.guard)).toEqual([true, true, undefined])
    expect(input).toHaveBeenCalledOnce()
    expect(png).toHaveBeenCalledOnce()
    expect(saveImage).toHaveBeenCalledTimes(2)
    expect(checks).toHaveBeenCalledTimes(9)
    expect(result.frame.data.frameId).not.toBe(data.frameId)
    expect(result.results).toHaveLength(3)
    expect(live.stats(data.sessionId, owner).intermediateFrames).toBe(2)
    expect(live.stats(data.sessionId, owner)).toMatchObject({ captureMs: 3, encodeMs: 1, screencopyRequests: 4,
      bufferReuses: 2, skippedEncodes: 2, idleProbes: 0, attachmentSaves: 2, fallbackCount: 0 })
  } finally { await backend.dispose() }
})

it('tracks actual helper launches and fallbacks by session, clearing native timings on grim', async () => {
  const signal = AbortSignal.timeout(4000)
  const owner = {}, other = {}
  const config = { ...Provider.Config({ waylandCapture: 'auto' }), readOnly: { get: () => false } }
  let launches = 0
  const commands = {
    pipe() {
      const stdin = new PassThrough(), stdout = new PassThrough()
      stdout.write(JSON.stringify({ ready: launches++ === 0 ? 0 : 1 }) + '\n')
      stdin.on('data', data => stdout.write(JSON.stringify({ id: JSON.parse(data.toString()).id, matched: true }) + '\n'))
      return { stdin, stdout, terminate: vi.fn(), done: new Promise<void>(() => {}), waitForExit: async () => true }
    },
    async run(args: string[], _signal: AbortSignal, body?: string) {
      if (args[0] === 'grim') { await writeFile(args.at(-1)!, 'compatibility'); return '' }
      if (args[0] !== 'fixture') throw new Error('Unexpected command')
      return JSON.parse(body!).operation === 'probe' ? JSON.stringify({ protocols: { zwlr_screencopy_manager_v1: 3 },
        outputs: ['test'], accessibility: false }) : '{"matched":true}'
    },
  }
  const helper = makeInputHelper(commands as any, 'fixture', config)
  const windows = { name: 'niri', state: async () => desktopState(), initialize: async () => {}, action: async () => {} }
  const capture = vi.fn().mockResolvedValueOnce({ png: Buffer.from('first'), rawDigest: digest, captureMs: 15, encodeMs: 10 })
    .mockRejectedValue(new CaptureUnavailable('unavailable'))
  const desktop = new WaylandDesktop(commands, config, helper, windows, () => ({ capture, close: async () => {} }))
  const store = { saveImage: async () => ({ attachmentId: 'fixture', width: 1, height: 1 }) } as unknown as AttachmentStore
  const backend = new DesktopBackend(commands, config, store, desktop)
  try {
    await backend.initialize(signal)
    const a = await backend.live.start(7, 'window', owner, signal)
    const b = await backend.live.start(7, 'window', other, signal)
    expect(desktop.captureMeta()).toEqual({})
    expect(backend.live.stats(b.data.sessionId, other)).toMatchObject({ captureMs: null, encodeMs: null,
      transport: { capture: 'grim' }, inputWorkerStarts: 1, fallbackCount: 2, screencopyRequests: 1 })
    expect(backend.live.stats(a.data.sessionId, owner)).toMatchObject({ captureMs: 15, encodeMs: 10,
      transport: { capture: 'screencopy' }, inputWorkerStarts: 0, fallbackCount: 0, screencopyRequests: 1 })
    await backend.live.frame(a.data.sessionId, owner, signal, true)
    await backend.live.frame(b.data.sessionId, other, signal, true)
    expect(launches).toBe(2)
    expect(backend.live.stats(a.data.sessionId, owner)).toMatchObject({ inputWorkerStarts: 1, fallbackCount: 0, encodeMs: null })
    expect(backend.live.stats(b.data.sessionId, other)).toMatchObject({ inputWorkerStarts: 1, fallbackCount: 2 })
  } finally { await backend.dispose() }
})

it.each([{ ...guard, width: 2 }, { ...guard, guard: false }, { ...guard, unchanged: true }, { idle: true }])(
  'stops a batch on malformed guard reply without repeating input (%#)', async fields => {
    const { backend, desktop, live, owner, reply, signal } = liveFixture()
    const input = vi.spyOn(desktop, 'type').mockResolvedValue()
    try {
      await backend.initialize(signal)
      const { data } = await live.start(7, 'window', owner, signal)
      reply.mockReturnValueOnce(header(fields))
      const batch = [{ kind: 'text' as const, text: 'once' }, { kind: 'text' as const, text: 'next' }]
      await expect(live.action(data.sessionId, data.frameId, batch, owner, signal)).rejects.toMatchObject({
        progress: { dispatched: 1, phase: 'refresh', failedStep: 1 },
      })
      await expect(live.action(data.sessionId, data.frameId, batch, owner, signal)).rejects.toThrow('expired')
      expect(input).toHaveBeenCalledOnce()
    } finally { await backend.dispose() }
  })

it.each([
  guard, { unchanged: true, rawDigest: 'b'.repeat(64) }, { unchanged: true, idle: true, rawDigest: digest },
  { idle: true, bytes: 60 }, { idle: true, rawDigest: digest }, { unchanged: true, rawDigest: digest, encodeMs: -1 },
  { unchanged: true, rawDigest: digest, bufferReused: 1 }, { unchanged: true, rawDigest: digest, captureMs: '0' },
])('invalidates an ambiguous or mismatched background reply (%#)', async fields => {
  const { backend, live, owner, requests, reply, signal } = liveFixture()
  try {
    await backend.initialize(signal)
    const first = await live.start(7, 'window', owner, signal)
    reply.mockReturnValueOnce(header(fields))
    await vi.advanceTimersByTimeAsync(500)
    await expect(live.frame(first.data.sessionId, owner, signal)).rejects.toThrow(/Wayland/)
    expect(requests).toHaveLength(2)
    await expect(backend.input(first.data.snapshotId, { kind: 'text', text: 'once' }, owner, signal)).rejects.toThrow('consumed')
  } finally { await backend.dispose() }
})
