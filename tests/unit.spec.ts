/** Pure geometry, environment parsing, schema validation and deterministic queue lifetime tests. */
import { expect, it } from 'vitest'
import { z } from 'zod'
import { frameFor, mapPoint, Window, type DesktopState } from '../src/state.ts'
import { DesktopQueue } from '../src/commands.ts'
import { Input } from '../src/backend.ts'
import { SCROLL_UNITS_PER_LINE, scrollSteps } from '../src/input.ts'
import { sessionEnvironment, Config } from '../src/index.ts'
import { cropPng, decodePng, pngDimensions } from '../src/png.ts'
import { KWinWindows } from '../src/windows/kwin.ts'

function desktop(): DesktopState {
  return {
    windows: [{ id: 7, title: 'Fixture', app_id: 'fixture', pid: 42, workspace_id: 8, is_focused: true,
      layout: { tile_pos_in_workspace_view: [10, 20], window_offset_in_tile: [2, 3], window_size: [800, 600] } }],
    workspaces: [{ id: 8, idx: 1, name: null, output: 'portrait', is_active: true }],
    outputs: { portrait: { logical: { x: -1000, y: 200, width: 1000, height: 1600, scale: 1.5, transform: '90' } } },
  }
}

it('maps normalized image pixels once into rotated/scaled output-local logical coordinates', () => {
  const frame = frameFor(desktop(), 7)
  expect(mapPoint(frame, { width: 400, height: 300 }, 200, 150)).toEqual({ x: 412, y: 323 })
  expect(frame.outputX).toBe(-1000)
  expect(() => mapPoint(frame, { width: 400, height: 300 }, 400, 1)).toThrow('outside')
  expect(() => mapPoint(frame, { width: 400, height: 300 }, NaN, 1)).toThrow('outside')
})

it('refuses absent, offscreen, partially visible and malformed windows', () => {
  const state = desktop()
  expect(() => frameFor(state, 99)).toThrow('no longer exists')
  state.windows[0]!.layout.tile_pos_in_workspace_view = null
  expect(() => frameFor(state, 7)).toThrow('position is not available')
  expect(frameFor(state, 7, 'output')).toMatchObject({ x: 0, y: 0, width: 1000, height: 1600 })
  state.windows[0]!.layout.tile_pos_in_workspace_view = [-30, 0]
  expect(() => frameFor(state, 7)).toThrow('partly off-screen')
  expect(Window.safeParse({ id: 1 }).success).toBe(false)
})

it('invalidates metadata fingerprints when focus, PID, app identity or output geometry changes', () => {
  const state = desktop()
  const original = frameFor(state, 7).fingerprint
  for (const patch of [{ is_focused: false }, { pid: 43 }, { app_id: 'another' }]) {
    const next = desktop(); Object.assign(next.windows[0]!, patch)
    expect(frameFor(next, 7).fingerprint).not.toBe(original)
  }
  state.outputs.portrait!.logical!.scale = 2
  expect(frameFor(state, 7).fingerprint).not.toBe(original)
})

it('keeps session selection explicit and accepts literal non-shell input', () => {
  expect(() => Config({ niriCommand: ' ' })).toThrow()
  expect(() => Config({ maxOutputBytes: Infinity })).toThrow()
  expect(() => sessionEnvironment(Config({ waylandDisplay: 'wayland-1', runtimeDir: '/run/test' }), {}, 'niri')).toThrow('NIRI_SOCKET')
  expect(() => sessionEnvironment(Config({ runtimeDir: '/run/test' }), {}, 'niri')).toThrow('WAYLAND_DISPLAY')
  const env = sessionEnvironment(Config({ socketPath: '/run/niri.sock', runtimeDir: '/run/test', waylandDisplay: 'wayland-test' }), {}, 'niri')
  expect(env.NIRI_SOCKET).toBe('/run/niri.sock')
  expect(env.LC_CTYPE).toBe('C.UTF-8')
  expect(sessionEnvironment(Config({ waylandDisplay: 'wayland-1', runtimeDir: '/run/test' }), { LANG: 'ja_JP.UTF-8' }, 'sway'))
    .toEqual({ WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/test', LANG: 'ja_JP.UTF-8' })
  expect(Input.parse({ kind: 'text', text: '$(touch /tmp/not-run)' }).kind).toBe('text')
  expect(Input.safeParse({ kind: 'key', key: '-k Return' }).success).toBe(false)
  expect(Input.safeParse({ kind: 'quit' }).success).toBe(false)
})

it('defines scroll amounts in scroll pixels and converts them to wheel steps', () => {
  expect(SCROLL_UNITS_PER_LINE).toBe(100)
  expect([0, 49, 100, 150, -250, 1000].map(scrollSteps)).toEqual([0, 1, 1, 2, -3, 10])
  expect(JSON.stringify(z.toJSONSchema(Input, { target: 'draft-7', io: 'input' }))).toContain('100 units = one wheel line')
})

it('serializes calls, rejects overflow, cancels queued work and joins active teardown', async () => {
  const queue = new DesktopQueue(2, 10_000)
  const entered = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  const first = queue.run(new AbortController().signal, async signal => {
    entered.resolve()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    exited.resolve()
    signal.throwIfAborted()
  })
  await entered.promise
  let secondStarted = false
  const second = queue.run(new AbortController().signal, async () => { secondStarted = true })
  await expect(queue.run(new AbortController().signal, async () => {})).rejects.toThrow('full')
  const settled = Promise.allSettled([first, second])
  await queue.dispose()
  await exited.promise
  expect((await settled).map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect(secondStarted).toBe(false)
  await expect(queue.run(new AbortController().signal, async () => {})).rejects.toThrow('unloaded')
})


it('crops RGBA PNG scanlines to a KWin window rectangle', () => {
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHUlEQVR4nGNkYGD4b8QgwgDDLAw2IgwMDAhMWAAAn74Dg7oHwd0AAAAASUVORK5CYII=', 'base64')
  expect(pngDimensions(data)).toEqual({ width: 4, height: 4 })
  const cropped = decodePng(cropPng(data, { x: 1, y: 1, width: 2, height: 2, outputWidth: 4, outputHeight: 4 }))
  expect(cropped.width).toBe(2)
  expect(cropped.height).toBe(2)
  expect([...cropped.data]).toEqual([50, 60, 40, 255, 100, 60, 60, 255, 50, 120, 60, 255, 100, 120, 80, 255])
})

it('reads KWin windows, caches short probes and invalidates on focus', async () => {
  const calls: string[][] = []
  const uuid = '11111111-2222-3333-4444-555555555555'
  const payload = { windows: [{ uuid, title: 'Editor', appId: 'org.test.Editor', pid: 42, x: 10, y: 20, width: 640, height: 480, minimized: false, active: true }],
    active: uuid, cursor: { x: 5, y: 6 } }
  const commands = { async run(args: string[]) {
    calls.push(args)
    return args.at(-2) === 'focus' ? JSON.stringify({ dispatched: true }) : JSON.stringify(payload)
  } }
  const kwin = new KWinWindows(commands, 'python3')
  const first = await kwin.probe(AbortSignal.timeout(1_000))
  expect(first.windows[0]).toMatchObject({ appId: 'org.test.Editor', active: true, x: 10 })
  await kwin.probe(AbortSignal.timeout(1_000))
  expect(calls).toHaveLength(1)
  await expect(kwin.focus(uuid, AbortSignal.timeout(1_000))).resolves.toEqual({ dispatched: true })
  await kwin.probe(AbortSignal.timeout(1_000))
  expect(calls.filter(args => args.at(-2) !== 'focus')).toHaveLength(2)
})
