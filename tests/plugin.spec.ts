/** Stock released Harness composition, failed-start rollback, stale tokens and quiescent unload. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ComputerUse from '@deepseek-ai/dsh-computer-use'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeTool } from './execute.ts'
import { z } from 'zod'
import * as Provider from '../src/index.ts'
import { fakeDesktop } from './fake-desktop.ts'
import { ScreencopyWorker } from '../src/desktops/screencopy.ts'
import { WaylandDesktop } from '../src/desktops/wayland.ts'
import { frameFor, type DesktopState } from '../src/state.ts'

const resources: { ctx: Context; root: string }[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, root } of resources.splice(0)) {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  }
})
async function setup(options: object = {}, hang = false) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-niri-plugin-'))
  const ctx = new Context(); resources.push({ ctx, root })
  const { state, save, config } = await fakeDesktop(root, hang)
  await ctx.plugin(ComputerUse); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(NativeExecutor)
  await ctx.plugin(Attachments, { dshHome: join(root, 'store') })
  const provider = ctx.plugin(Provider, { ...config, ...options })
  let sequence = 0
  const call = (name: string, args: object) => executeTool(ctx, name, args, String(++sequence))
  const successful = async (name: string, args: object) => {
    const result = await call(name, args)
    if (result.isError) throw new Error(JSON.stringify(result.content))
    return result
  }
  const snapshot = async () => z.object({ data: z.object({ snapshotId: z.string() }) }).parse((await successful('niri_capture', { windowId: 7 })).value).data.snapshotId
  return { ctx, root, provider, state, save, call, successful, snapshot }
}

it('registers six ordinary tools on stock Harness, captures durable images and starts read-only', async () => {
  const fixture = await setup(); await fixture.provider.await()
  expect((await fixture.ctx.systemPrompt.assemble()).tools).toHaveLength(10)
  const capture = await fixture.successful('niri_capture', { windowId: 7 })
  expect(capture.content.some(block => block.type === 'image')).toBe(true)
  expect(JSON.stringify(capture.value)).not.toContain('iVBOR')
  expect((await fixture.call('niri_window', { windowId: 7, expectedAppId: 'fixture', action: 'focus' })).isError).toBe(true)
  await fixture.provider.dispose()
  expect(fixture.ctx.computerUse.providerName).toBeUndefined()
  expect(fixture.ctx.tools.schemas()).toEqual([])
})

it('registers a separate read-only wait tool only when requested and validates selectors', async () => {
  const f = await setup({ sessionWaitTool: true })
  await f.provider.await()
  expect((await f.ctx.systemPrompt.assemble()).tools).toHaveLength(11)
  const condition = { kind: 'windowVisible', appId: 'fixture', timeoutMs: 3000 }
  expect((await f.successful('computer_session_wait', { condition })).value).toMatchObject({ data: { wait: { matched: true, windowId: 7 } } })
  expect((await f.call('computer_session_wait', { condition: { kind: 'windowVisible' } })).isError).toBe(true)
  expect((await f.call('computer_session_wait', { condition: { kind: 'stable' } })).isError).toBe(true)
  await f.provider.dispose()
  expect(f.ctx.tools.schemas()).toEqual([])
})

it('rejects stale focus, coordinates, wrong token kinds and token reuse before input', async () => {
  const f = await setup({ readOnly: false }); await f.provider.await()
  const id = await f.snapshot()
  expect((await f.call('niri_input', { snapshotId: id, action: { kind: 'click', x: 1, y: 0 } })).isError).toBe(true)
  f.state.windows[0]!.is_focused = false; await f.save()
  expect((await f.call('niri_input', { snapshotId: id, action: { kind: 'text', text: 'wrong target' } })).isError).toBe(true)
  f.state.windows[0]!.is_focused = true; await f.save()
  await f.successful('niri_input', { snapshotId: id, action: { kind: 'text', text: '$(literal)\n你好' } })
  expect((await f.call('niri_input', { snapshotId: id, action: { kind: 'text', text: 'duplicate' } })).isError).toBe(true)
  const tree = await f.successful('niri_accessibility', { windowId: 7 })
  const semanticId = z.object({ data: z.object({ snapshotId: z.string() }) }).parse(tree.value).data.snapshotId
  expect((await f.call('niri_input', { snapshotId: semanticId, action: { kind: 'text', text: 'bad kind' } })).isError).toBe(true)
  expect((await f.call('niri_activate', { snapshotId: semanticId, path: [1], action: 'click' })).isError).toBe(true)
  await f.successful('niri_activate', { snapshotId: semanticId, path: [0], action: 'click' })
  const lines = (await readFile(join(f.root, 'commands.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; input: string })
  const typed = lines.filter(line => line.args.at(-1) === '-')
  expect(typed.map(line => line.input)).toEqual(['$(literal)\n你好'])
  expect(typed[0]?.args.slice(0, 3)).toEqual(['-s', '150', '-'])
})

it('evicts old capabilities and rejects expired tokens without typing', async () => {
  const f = await setup({ readOnly: false, maxSnapshots: 1 }); await f.provider.await()
  const old = await f.snapshot()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const recent = await f.snapshot()
  expect((await f.call('niri_input', { snapshotId: old, action: { kind: 'text', text: 'evicted' } })).isError).toBe(true)
  clock.mockReturnValue(31_000)
  expect((await f.call('niri_input', { snapshotId: recent, action: { kind: 'text', text: 'expired' } })).isError).toBe(true)
  const log = await readFile(join(f.root, 'commands.jsonl'), 'utf8')
  expect(log).not.toContain('"-s","150","-"]')
})

it('filters app identities and fails capture rather than guessing tiled coordinates', async () => {
  const blocked = await setup({ allowedAppIds: ['another-app'] }); await blocked.provider.await()
  expect((await blocked.call('niri_capture', { windowId: 7 })).isError).toBe(true)
  const f = await setup(); await f.provider.await()
  const state = { ...f.state, windows: f.state.windows.map(window => ({ ...window, layout: { ...window.layout, tile_pos_in_workspace_view: null } })) }
  await writeFile(join(f.root, 'state.json'), JSON.stringify(state))
  expect((await f.call('niri_capture', { windowId: 7 })).isError).toBe(true)
  await f.successful('niri_capture', { windowId: 7, area: 'output' })
  await f.successful('niri_accessibility', { windowId: 7 })
})

it('cancels unfinished setup and retains computer-use ownership until the child exits', async () => {
  const f = await setup({}, true)
  let pid = 0
  await vi.waitFor(async () => { pid = Number(await readFile(join(f.root, 'ready'), 'utf8')); expect(pid).toBeGreaterThan(0) })
  const stopped = f.provider.dispose()
  expect(f.ctx.computerUse.providerName).toBe('niri')
  await stopped
  expect(() => process.kill(pid, 0)).toThrow()
  expect(f.ctx.computerUse.providerName).toBeUndefined()
})

it('dispatches stable workspace IDs via the niri socket helper', async () => {
  const f = await setup({ readOnly: false }); await f.provider.await()
  await f.successful('niri_window', { windowId: 7, expectedAppId: 'fixture', action: 'move', workspaceId: 8 })
  const log = (await readFile(join(f.root, 'commands.jsonl'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line) as { args: string[]; input: string })
  expect(log.some(line => line.args.includes('raw-request'))).toBe(false)
  const command = log.find(line => line.input.includes('MoveWindowToWorkspace'))
  expect(JSON.parse(command?.input ?? 'null')).toEqual({
    operation: 'window_action', action: { MoveWindowToWorkspace: { window_id: 7, reference: { Id: 8 }, focus: true } },
  })
})

it('resolves semantic targets without sharing a screen and honors read-only and app filters', async () => {
  const f = await setup({ compositor: 'portal' })
  await f.provider.await()
  const result = await f.successful('niri_observe', {})
  const { accessibilityTargets } = z.object({ data: z.object({ accessibilityTargets: z.array(z.object({ id: z.number(), pid: z.number() })) }) }).parse(result.value).data
  expect(accessibilityTargets[0]!.pid).toBe(123)
  const tree = await f.successful('niri_accessibility', { windowId: accessibilityTargets[0]!.id })
  const { snapshotId } = z.object({ data: z.object({ snapshotId: z.string() }) }).parse(tree.value).data
  expect((await f.call('niri_activate', { snapshotId, path: [0], action: 'click' })).isError).toBe(true)
  expect(await readFile(join(f.root, 'portal.jsonl'), 'utf8')).not.toContain('"open"')
  const restricted = await setup({ compositor: 'portal', allowedAppIds: ['fixture'] })
  await restricted.provider.await()
  expect((await restricted.successful('niri_observe', {})).value).toMatchObject({ data: { windows: [], accessibilityTargets: [] } })
  expect((await restricted.call('niri_capture', { windowId: 0, area: 'output' })).isError).toBe(true)
})

it('opens the portal only on explicit output capture and discards revoked grants', async () => {
  const f = await setup({ compositor: 'portal', accessibility: false, readOnly: false })
  await f.provider.await()
  const observe = await f.successful('niri_observe', {})
  expect(observe.value).toMatchObject({ data: { windows: [{ id: 0, targetKind: 'portal', is_focused: false }] } })
  expect((await f.call('niri_capture', { windowId: 0 })).isError).toBe(true)
  const events = async () => (await readFile(join(f.root, 'portal.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(await events()).toEqual([{ operation: 'probe' }])
  const capture = await f.successful('niri_capture', { windowId: 0, area: 'output' })
  const { snapshotId } = z.object({ data: z.object({ snapshotId: z.string() }) }).parse(capture.value).data
  expect(await events()).toContainEqual({ operation: 'open', input: true })
  await writeFile(join(f.root, 'revoked'), 'yes')
  expect((await f.call('niri_input', { snapshotId, action: { kind: 'text', text: 'stale' } })).isError).toBe(true)
  expect((await events()).some(e => e.operation === 'type')).toBe(false)
})

it('never reopens a revoked portal from a live refresh', async () => {
  const f = await setup({ compositor: 'portal', accessibility: false })
  await f.provider.await()
  const start = await f.successful('computer_session_start', { windowId: 0, area: 'output' })
  const { sessionId } = z.object({ data: z.object({ sessionId: z.string() }) }).parse(start.value).data
  await writeFile(join(f.root, 'revoked'), 'yes')
  const frame = () => f.call('computer_session_frame', { sessionId })
  await vi.waitFor(async () => expect((await frame()).isError).toBe(true), { timeout: 3_000 })
  // Allow a second tick after status reported the lost grant.
  await new Promise(resolve => setTimeout(resolve, 800))
  expect((await frame()).isError).toBe(true)
  await f.successful('computer_session_stop', { sessionId })
  const log = await readFile(join(f.root, 'portal.jsonl'), 'utf8')
  expect(log.match(/"operation":"open"/g)).toHaveLength(1)
})

it('keeps one managed native helper across captures and releases it on unload', async () => {
  const f = await setup({ waylandCapture: 'screencopy' })
  f.state.windows[0]!.layout.window_size = [1, 1]
  await f.save()
  await f.provider.await()
  const first = await f.snapshot()
  const result = await f.successful('computer_session_start', { windowId: 7, area: 'window' })
  const { data } = z.object({ data: z.object({ sessionId: z.string(), snapshotId: z.string() }) }).parse(result.value)
  expect(data.snapshotId).not.toBe(first)
  const frame = await f.successful('computer_session_frame', { sessionId: data.sessionId, includeStats: true })
  expect(frame.value).toMatchObject({ data: { stats: { transport: { capture: 'screencopy', inventory: 'cli' } } } })
  await f.successful('computer_session_stop', { sessionId: data.sessionId })
  const records = (await readFile(join(f.root, 'native.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(records.length).toBeGreaterThanOrEqual(2)
  expect(new Set(records.map(r => r.pid)).size).toBe(1)
  expect(records[0].request).toEqual({ output: 'test', area: 'window', x: 0, y: 0, width: 1, height: 1,
    outputWidth: 100, outputHeight: 100, scale: 1, maxBytes: 16_777_216 })
  await f.provider.dispose()
  expect(() => process.kill(records[0].pid, 0)).toThrow()
})

function nativeFixture(mode: 'auto' | 'screencopy' | 'grim' = 'auto') {
  const state: DesktopState = { windows: [{ id: 7, title: 'fixture', app_id: 'fixture', pid: 42, workspace_id: null,
    output: 'test', is_focused: true, layout: { tile_pos_in_workspace_view: [0, 0], window_offset_in_tile: [0, 0], window_size: [1, 1] } }],
  outputs: { test: { logical: { x: 0, y: 0, width: 100, height: 100, scale: 1, transform: 'Normal' } } }, workspaces: [] }
  const stdin = new PassThrough(); const stdout = new PassThrough()
  const terminate = vi.fn(); const pipe = vi.fn(() => ({ stdin, stdout, terminate, done: new Promise<void>(() => {}), waitForExit: async () => true }))
  const run = vi.fn(async (args: string[]) => { await writeFile(args.at(-1)!, 'fallback'); return '' })
  const helper = vi.fn(async () => ({ protocols: { zwlr_screencopy_manager_v1: 3 }, outputs: ['test'], accessibility: false }))
  const windows = { name: 'niri', state: async () => state, initialize: async () => {}, action: async () => {} }
  const desktop = new WaylandDesktop({ run }, Provider.Config({ waylandCapture: mode }), helper, windows,
    () => new ScreencopyWorker({ pipe } as any, 'fixture', 1024))
  return { desktop, stdin, stdout, terminate, run, pipe, helper, frame: frameFor(state, 7) }
}

it.each([['{"error":"identity"}', 'identity'], ['{"error":"limit"}', 'maxImageBytes'], ['{"bytes":1025}', 'maxImageBytes'],
  ['{"bytes":-2}', 'length'], ['x'.repeat(257), 'header length'], ['bad', 'frame header'], ['{"bytes":45}\n' + '0'.repeat(45), 'PNG']])(
  'rejects invalid worker data (%#) without fallback', async (message, pattern) => {
    const { desktop, stdin, stdout, run, terminate, frame } = nativeFixture()
    const signal = AbortSignal.timeout(2_000)
    await desktop.initialize(signal)
    stdin.once('data', () => {
      stdout.write(message!.slice(0, 2))
      stdout.write(message!.slice(2) + (message!.includes('\n') ? '' : '\n'))
    })
    await expect(desktop.capture(frame, signal)).rejects.toThrow(pattern)
    expect(run).not.toHaveBeenCalled()
    expect(terminate).toHaveBeenCalledOnce()
    await desktop.dispose()
  })

it('falls back only in auto mode, rechecks compositor identity and avoids a respawn loop', async () => {
  const signal = AbortSignal.timeout(2_000)
  for (const mode of ['auto', 'grim', 'screencopy'] as const) {
    const { desktop, stdin, stdout, run, pipe, helper, frame } = nativeFixture(mode)
    await desktop.initialize(signal)
    stdin.once('data', () => stdout.write('{"error":"unsupported"}\n'))
    if (mode === 'screencopy') {
      await expect(desktop.capture(frame, signal)).rejects.toThrow('unsupported')
      expect(run).not.toHaveBeenCalled()
    } else {
      for (let i = 0; i < 2; i++) expect((await desktop.capture(frame, signal)).toString()).toBe('fallback')
      expect(run).toHaveBeenCalledTimes(2)
      expect(helper).toHaveBeenCalledTimes(3)
      expect(desktop.transport().capture).toBe('grim')
    }
    expect(pipe).toHaveBeenCalledTimes(mode === 'grim' ? 0 : 1)
    await desktop.dispose()
  }
})

it('terminates a pending worker on abort and never retries the capture', async () => {
  const { desktop, stdin, run, terminate, frame } = nativeFixture()
  const controller = new AbortController()
  await desktop.initialize(controller.signal)
  stdin.once('data', () => controller.abort(new Error('cancelled')))
  await expect(desktop.capture(frame, controller.signal)).rejects.toThrow('cancelled')
  expect(terminate).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  await desktop.dispose()
})

it('rejects partial binary frames without retrying a different capture backend', async () => {
  const { desktop, stdin, stdout, run, frame } = nativeFixture()
  const signal = AbortSignal.timeout(2_000)
  await desktop.initialize(signal)
  stdin.once('data', () => stdout.end('{"bytes":80}\ntruncated'))
  await expect(desktop.capture(frame, signal)).rejects.toThrow('Truncated')
  expect(run).not.toHaveBeenCalled()
  await desktop.dispose()
})

it.each(['screencopy', 'auto'] as const)('keeps winit Flipped180 regions in logical coordinates with %s capture', async mode => {
  const { desktop, stdin, stdout, pipe, run } = nativeFixture(mode)
  const signal = AbortSignal.timeout(2_000)
  const state: DesktopState = {
    windows: [{ id: 2, title: 'fixture', app_id: 'fixture', pid: 42, workspace_id: null, output: 'winit', is_focused: true,
      layout: { tile_pos_in_workspace_view: [17, 13], window_offset_in_tile: [2, 3], window_size: [934, 1019] } }],
    outputs: { winit: { logical: { x: -1920, y: 0, width: 1920, height: 1053, scale: 1, transform: 'Flipped180' } } },
    workspaces: [],
  }
  const requests: object[] = []
  stdin.on('data', chunk => {
    const request = JSON.parse(chunk.toString())
    requests.push(request)
    stdout.write(frameReply(request.width, request.height))
  })
  try {
    await desktop.initialize(signal)
    for (const area of ['window', 'output'] as const) {
      await desktop.capture(frameFor(state, 2, area), signal)
      expect(desktop.transport().capture).toBe('screencopy')
    }
    expect(requests).toMatchObject([
      { output: 'winit', transform: 'Flipped180', area: 'window', x: 19, y: 16, width: 934, height: 1019 },
      { output: 'winit', transform: 'Flipped180', area: 'output', x: 0, y: 0, width: 1920, height: 1053 },
    ])
    expect(pipe).toHaveBeenCalledOnce()
    expect(run).not.toHaveBeenCalled()
  } finally { await desktop.dispose() }
})

it('routes rotated and nonintegral output geometries through grim only in auto mode', async () => {
  const signal = AbortSignal.timeout(2_000)
  for (const mode of ['auto', 'screencopy'] as const) {
    const { desktop, pipe, frame } = nativeFixture(mode)
    await desktop.initialize(signal)
    for (const patch of [{ transform: '90' as const }, { outputWidth: 100.5 }]) {
      const capture = desktop.capture({ ...frame, ...patch }, signal)
      if (mode === 'auto') expect((await capture).toString()).toBe('fallback')
      else await expect(capture).rejects.toThrow('geometry')
    }
    expect(pipe).not.toHaveBeenCalled()
    await desktop.dispose()
  }
})

/** Minimal framing fixture. The separate Python wire test uses real PNG encoding. */
function frameReply(width: number, height: number) {
  const payload = Buffer.alloc(60)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(payload)
  payload.writeUInt32BE(width, 16)
  payload.writeUInt32BE(height, 20)
  Buffer.from('0000000049454e44ae426082', 'hex').copy(payload, 48)
  return Buffer.concat([Buffer.from('{"bytes":60}\n'), payload])
}

it('closes the idle capture worker and lazily opens a new one', async () => {
  vi.useFakeTimers()
  const signal = new AbortController().signal
  const { desktop, frame, pipe, stdin, stdout } = nativeFixture()
  try {
    await desktop.initialize(signal)
    stdin.once('data', () => stdout.write(frameReply(1, 1)))
    await desktop.capture(frame, signal)
    expect(stdin.writableEnded).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(stdin.writableEnded).toBe(true)
    expect(pipe).toHaveBeenCalledOnce()
    const next = new PassThrough()
    next.on('data', () => stdout2.write(frameReply(1, 1)))
    const stdout2 = new PassThrough()
    pipe.mockReturnValueOnce({ ...pipe.mock.results[0]!.value, stdin: next, stdout: stdout2 })
    await desktop.capture(frame, signal)
    expect(pipe).toHaveBeenCalledTimes(2)
  } finally { await desktop.dispose(); vi.useRealTimers() }
})
