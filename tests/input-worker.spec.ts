import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { makeInputHelper } from '../src/input-worker.ts'
import { DesktopBackend } from '../src/backend.ts'
import { WaylandDesktop } from '../src/desktops/wayland.ts'
import { Config } from '../src/config.ts'
import type { DesktopState } from '../src/state.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'

function fixture(readOnly = () => false) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const terminate = vi.fn()
  const child = { stdin, stdout, terminate, done: new Promise<void>(() => {}), waitForExit: async () => true }
  const run = vi.fn(async (_argv: string[], _signal: AbortSignal, input?: string) => JSON.stringify({ matched: true, from: 'fallback', input }))
  const pipe = vi.fn(() => child)
  const helper = makeInputHelper({ pipe, run } as any, 'fixture-python', { commandTimeoutMs: 1_000, readOnly: { get: readOnly } } as any)
  return { helper, stdin, stdout, terminate, run, pipe, child }
}

function answer(stdin: PassThrough, stdout: PassThrough, handler: (request: any) => unknown) {
  stdin.setEncoding('utf8')
  let buffer = ''
  stdin.on('data', (chunk: string) => {
    buffer += chunk
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const request = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      const reply = handler(request)
      if (reply !== undefined) stdout.write(JSON.stringify(reply) + '\n')
    }
  })
}

it('reuses one sequential input worker for checks and pointer actions', async () => {
  const { helper, stdin, stdout, pipe, run } = fixture()
  answer(stdin, stdout, request => request.operation === 'check'
    ? { id: request.id, matched: true } : { id: request.id, dispatched: true })
  stdout.write('{"ready":1}\n')
  const signal = new AbortController().signal
  expect(await helper({ operation: 'check' }, signal)).toMatchObject({ matched: true })
  expect(await helper({ operation: 'pointer', kind: 'click', output: 'test', width: 100, height: 100,
    x: 10, y: 20, transform: 'Normal' }, signal)).toMatchObject({ dispatched: true })
  expect(pipe).toHaveBeenCalledOnce()
  expect(pipe).toHaveBeenCalledWith(['fixture-python', '-u', fileURLToPath(new URL('../helper/input_worker.py', import.meta.url))])
  expect(run).not.toHaveBeenCalled()
  await helper.dispose()
})

it('falls back only when the worker cannot start, never after a pointer request was sent', async () => {
  const fallback = fixture()
  fallback.stdout.end()
  const signal = new AbortController().signal
  await expect(fallback.helper({ operation: 'check' }, signal)).resolves.toMatchObject({ from: 'fallback' })
  expect(fallback.run).toHaveBeenCalledOnce()
  await fallback.helper.dispose()

  const sent = fixture()
  answer(sent.stdin, sent.stdout, () => undefined)
  sent.stdout.write('{"ready":1}\n')
  const pending = sent.helper({ operation: 'pointer', kind: 'click', output: 'test', width: 100, height: 100,
    x: 10, y: 20, transform: 'Normal' }, signal)
  await new Promise(resolve => setImmediate(resolve))
  sent.stdout.end()
  await expect(pending).rejects.toThrow('failed during a request')
  expect(sent.run).not.toHaveBeenCalled()
  await sent.helper.dispose()
})

it('does not retry an identity change through the one-shot helper', async () => {
  const { helper, stdin, stdout, run } = fixture()
  answer(stdin, stdout, request => ({ id: request.id, error: 'identity' }))
  stdout.write('{"ready":1}\n')
  await expect(helper({ operation: 'check' }, new AbortController().signal)).rejects.toThrow('identity')
  expect(run).not.toHaveBeenCalled()
  await helper.dispose()
})

it.each(['enabled', 'default', 'unicode', 'unavailable', 'lost', 'focus', 'readonly'])(
  'only sends prepared keyboard input with fresh authorization (%s)', async mode => {
    let readOnly = false
    const { helper, stdin, stdout, run } = fixture(() => readOnly)
    const state: DesktopState = { windows: [{ id: 7, title: 'Test', pid: 15, workspace_id: null, is_focused: true,
      app_id: 'fixture', output: 'out', layout: { window_size: [100, 100], tile_pos_in_workspace_view: [0, 0], window_offset_in_tile: [0, 0] } }],
      workspaces: [], outputs: { out: { logical: { x: 0, y: 0, width: 100, height: 100, scale: 1, transform: 'Normal' as const } } } }
    const messages: any[] = []
    answer(stdin, stdout, r => {
      messages.push(r)
      if (r.operation === 'check') return { id: r.id, matched: true }
      if (r.operation === 'prepare_keyboard') {
        if (mode === 'focus') state.windows[0]!.is_focused = false
        if (mode === 'readonly') readOnly = true
        return { id: r.id, prepared: mode !== 'unavailable' }
      }
      return mode === 'lost' ? { error: 'failed' } : { id: r.id, dispatched: true }
    })
    stdout.write('{"ready":1}\n')
    const config = { ...Config({ waylandCapture: 'screencopy', ...(mode === 'default' ? {} : { waylandKeyboard: 'persistent' }) }),
      readOnly: { get: () => readOnly } }
    const route = Object.assign(async (r: object, signal: AbortSignal) => 'operation' in r && r.operation === 'probe'
      ? { inputWorker: true, outputs: ['out'], accessibility: false, protocols: { zwlr_screencopy_manager_v1: 3, zwp_virtual_keyboard_manager_v1: 1 } }
      : helper(r, signal), { dispose: helper.dispose })
    const external = vi.fn(async () => '')
    const desktop = new WaylandDesktop({ run: external }, config, route, { name: 'fixture', state: async () => structuredClone(state),
      initialize: async () => {}, action: async () => {} }, () => ({ capture: async () => ({ png: Buffer.from('fixture') }), close: async () => {} }))
    const backend = new DesktopBackend({ run: vi.fn() }, config, { saveImage: async () => ({ width: 100, height: 100 }) } as unknown as AttachmentStore, desktop)
    const owner = {}, signal = AbortSignal.timeout(3000)
    try {
      await backend.initialize(signal)
      const { data } = await backend.capture(7, owner, signal)
      const input = backend.input(data.snapshotId, { kind: 'text', text: mode === 'unicode' ? '你好' : 'Ab3' }, owner, signal)
      if (['readonly', 'focus', 'lost'].includes(mode)) await expect(input).rejects.toThrow(/read-only|changed|failed/)
      else await expect(input).resolves.toMatchObject({ dispatched: true })
      const fallback = ['default', 'unicode', 'unavailable'].includes(mode)
      expect(external).toHaveBeenCalledTimes(fallback ? 1 : 0)
      expect(run).not.toHaveBeenCalled()
      const operations = messages.map(r => r.operation)
      if (mode === 'enabled' || mode === 'lost') {
        expect(operations).toEqual(['prepare_keyboard', 'keyboard'])
        expect(messages[1]).toEqual({ operation: 'keyboard', preparedId: 1, id: 2 })
      } else if (mode === 'unavailable') expect(operations).toEqual(['prepare_keyboard', 'check'])
      else expect(operations).toEqual([fallback ? 'check' : 'prepare_keyboard'])
    } finally { await backend.dispose() }
  })

it('rejects invalid handshake before sending any request', async () => {
  const { helper, stdout, stdin, run } = fixture()
  stdout.write('{"ready":0}\n')
  await expect(helper({ operation: 'check' }, new AbortController().signal)).resolves.toMatchObject({ from: 'fallback' })
  expect(run).toHaveBeenCalledOnce()
  expect(stdin.readableLength).toBe(0)
  await helper.dispose()
})

it.each(['identity', 'failed'])('recognizes the Python terminal %s reply without a request id', async error => {
  const { helper, stdin, stdout, run } = fixture()
  answer(stdin, stdout, () => ({ error }))
  stdout.write('{"ready":1}\n')
  try {
    await expect(helper({ operation: 'check' }, AbortSignal.timeout(2000))).rejects.toThrow(
      error === 'identity' ? 'identity changed' : 'worker failed')
    expect(run).not.toHaveBeenCalled()
  } finally { await helper.dispose() }
})

it.each([{ id: 2, matched: true }, { id: 1 }, { id: 1, matched: false }, { id: 1, dispatched: true }])(
  'rejects an invalid check acknowledgement without falling back (%#)', async reply => {
    const { helper, stdin, stdout, run } = fixture()
    answer(stdin, stdout, () => reply)
    stdout.write('{"ready":1}\n')
    try {
      await expect(helper({ operation: 'check' }, AbortSignal.timeout(2000))).rejects.toThrow()
      expect(run).not.toHaveBeenCalled()
    } finally { await helper.dispose() }
  })

it('counts idle time from completion and never closes an in-flight request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { helper, stdin, stdout, run } = fixture()
  const signal = new AbortController().signal
  const seen: number[] = []
  answer(stdin, stdout, request => {
    seen.push(request.id)
    if (request.id === 1) return { id: 1, matched: true }
  })
  stdout.write('{"ready":1}\n')
  try {
    await helper({ operation: 'check' }, signal)
    await vi.advanceTimersByTimeAsync(29_999)
    const outcome = helper({ operation: 'check' }, signal).catch(error => error)
    await vi.advanceTimersByTimeAsync(20)
    expect(seen).toEqual([1, 2])
    expect(stdin.writableEnded).toBe(false)
    stdout.write('{"id":2,"matched":true}\n')
    await expect(outcome).resolves.toMatchObject({ matched: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(stdin.writableEnded).toBe(true)
    expect(run).not.toHaveBeenCalled()
  } finally { vi.useRealTimers(); await helper.dispose() }
})

it('ignores late stdout, exit and error callbacks from a retired worker', async () => {
  const first = fixture(), second = fixture()
  const oldExit = Promise.withResolvers<void>()
  first.child.done = oldExit.promise
  first.pipe.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
  const signal = AbortSignal.timeout(2000)
  try {
    first.stdout.write('{"ready":1}\n')
    const delivery = first.helper({ operation: 'check' }, signal)
    await nextTurn()
    first.stdout.emit('error', new Error('retired'))
    await expect(delivery).rejects.toThrow('during a request')
    second.stdout.write('{"ready":1}\n')
    const pending = first.helper({ operation: 'check' }, signal).catch(error => error)
    await nextTurn()
    oldExit.resolve()
    await nextTurn()
    first.stdout.write('{"id":1,"matched":false}\n')
    first.stdin.emit('error', new Error('late error'))
    second.stdout.write('{"id":1,"matched":true}\n')
    await expect(pending).resolves.toMatchObject({ matched: true })
    expect(second.terminate).not.toHaveBeenCalled()
    expect(first.run).not.toHaveBeenCalled()
  } finally { await first.helper.dispose(); await second.helper.dispose() }
})

it('cancels an in-flight pointer once and joins the worker before disposal', async () => {
  const { helper, child, stdin, stdout, run, terminate } = fixture()
  const exited = Promise.withResolvers<boolean>()
  const wait = vi.fn(() => exited.promise)
  child.waitForExit = wait
  const sent = vi.fn()
  stdin.on('data', sent)
  stdout.write('{"ready":1}\n')
  const controller = new AbortController()
  const pending = helper({ operation: 'pointer' }, controller.signal)
  await nextTurn()
  controller.abort()
  const rejected = expect(pending).rejects.toThrow()
  const closed = helper.dispose()
  exited.resolve(true)
  await Promise.all([rejected, closed])
  expect(sent).toHaveBeenCalledOnce()
  expect(terminate).toHaveBeenCalledOnce()
  expect(wait).toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('does not send or fall back if disposed during startup', async () => {
  const { helper, stdin, run } = fixture()
  const pending = helper({ operation: 'pointer' }, AbortSignal.timeout(2000))
  const rejected = expect(pending).rejects.toThrow('closed')
  await helper.dispose()
  await rejected
  expect(stdin.readableLength).toBe(0)
  expect(run).not.toHaveBeenCalled()
})

it.each([0, 1])('rechecks read-only before dispatch when the handshake returns %i', async ready => {
  let readOnly = false
  const { helper, stdin, stdout, run } = fixture(() => readOnly)
  try {
    const pending = helper({ operation: 'pointer' }, AbortSignal.timeout(2000))
    readOnly = true
    stdout.write(JSON.stringify({ ready }) + '\n')
    await expect(pending).rejects.toThrow('read-only')
    expect(run).not.toHaveBeenCalled()
    expect(stdin.readableLength).toBe(0)
  } finally { await helper.dispose() }
})
