import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { makeInputHelper } from '../src/input-worker.ts'

function fixture() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const terminate = vi.fn()
  const child = { stdin, stdout, terminate, done: new Promise<void>(() => {}), waitForExit: async () => true }
  const run = vi.fn(async (_argv: string[], _signal: AbortSignal, input?: string) => JSON.stringify({ matched: true, from: 'fallback', input }))
  const pipe = vi.fn(() => child)
  const helper = makeInputHelper({ pipe, run } as any, 'fixture-python', { commandTimeoutMs: 1_000 } as any)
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

it('rejects invalid handshake before sending any request', async () => {
  const { helper, stdout, stdin, run } = fixture()
  stdout.write('{"ready":0}\n')
  await expect(helper({ operation: 'check' }, new AbortController().signal)).resolves.toMatchObject({ from: 'fallback' })
  expect(run).toHaveBeenCalledOnce()
  expect(stdin.readableLength).toBe(0)
  await helper.dispose()
})
