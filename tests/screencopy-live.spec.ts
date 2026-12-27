import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { WaylandDesktop } from '../src/desktops/wayland.ts'
import { ScreencopyWorker } from '../src/desktops/screencopy.ts'
import { frameFor, type DesktopState } from '../src/state.ts'
import * as Provider from '../src/index.ts'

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
