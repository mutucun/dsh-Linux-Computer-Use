import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { Config } from '../src/index.ts'
import { NiriWindows } from '../src/windows/niri.ts'

it('subscribes lazily, ignores the initial snapshot batch, and coalesces change hints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'niri-events-'))
  const path = join(root, 'ipc.sock')
  const sockets = new Set<Socket>()
  const requests: string[] = []
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    createInterface({ input: socket }).on('line', line => {
      requests.push(JSON.parse(line) as string)
      socket.write('{"Ok":"Handled"}\n')
      socket.write('{"WorkspacesChanged":{"workspaces":[]}}\n')
      socket.write('{"WindowsChanged":{"windows":[]}}\n')
      socket.write('{"ConfigLoaded":{"failed":false}}\n')
    })
  })
  server.listen(path)
  await once(server, 'listening')
  const layer = new NiriWindows({ run: async () => { throw new Error('unexpected command') } }, Config({}), async () => ({}), path, true)
  let changes = 0
  const unsubscribe = layer.watchChanges(() => { changes++ })
  try {
    await expect.poll(() => requests).toEqual(['EventStream'])
    expect(changes).toBe(0)
    const socket = [...sockets][0]!
    socket.write('{"WindowLayoutsChanged":{"changes":[[7,{}]]}}\n')
    socket.write('{"WindowFocusChanged":{"id":7}}\n')
    await expect.poll(() => changes).toBe(1)
    socket.write('{"WindowFocusChanged":{"id":7}}\n')
    await expect.poll(() => changes).toBe(2)
    unsubscribe()
    await once(socket, 'close')
    expect(sockets.size).toBe(0)
    expect(requests).toEqual(['EventStream'])
  } finally {
    unsubscribe()
    layer.dispose()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

it('does not open an event connection when events are disabled', async () => {
  const layer = new NiriWindows({ run: async () => { throw new Error('unexpected command') } }, Config({}), async () => ({}), '/tmp/unused-niri-events.sock', false)
  const unsubscribe = layer.watchChanges(() => { throw new Error('must not notify') })
  unsubscribe()
  layer.dispose()
})

async function events(stall = false) {
  const root = await mkdtemp(join(tmpdir(), 'event-filter-'))
  const path = join(root, 'ipc.sock')
  const requests: Socket[] = []
  const server = createServer(socket => {
    createInterface({ input: socket }).on('line', line => {
      if (JSON.parse(line) !== 'EventStream') return socket.destroy()
      requests.push(socket)
      if (!stall || requests.length > 1) socket.write('{"Ok":"Handled"}\n')
    })
  })
  server.listen(path)
  await once(server, 'listening')
  const layer = new NiriWindows({ run: async () => { throw new Error('unexpected CLI') } },
    Config({ commandTimeoutMs: 100 }), async () => ({}), path, true)
  const counts = [0, 0, 0]
  const off = [7, 8, undefined].map((id, index) => layer.watchChanges(() => { counts[index]!++ }, id))
  return { requests, counts, off, async close() {
    layer.dispose()
    for (const socket of requests) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  } }
}

it('filters unrelated events per window, preserving output, focus and unknown changes', async () => {
  const { requests, counts, off, close } = await events()
  try {
    await expect.poll(() => requests.length).toBe(1)
    const send = (message: object) => requests[0]!.write(JSON.stringify(message) + '\n')
    for (let i = 0; i < 6; i++) {
      send({ WindowFocusTimestampChanged: { id: 8 } })
      await delay(50)
    }
    send({ CastsChanged: { casts: [] } })
    send({ ScreenshotCaptured: {} })
    send({ KeyboardLayoutSwitched: { idx: 1 } })
    await delay(60)
    expect(counts).toEqual([0, 0, 0])
    send({ WindowOpenedOrChanged: { window: { id: 8, is_focused: false } } })
    send({ WindowClosed: { id: 9 } })
    await expect.poll(() => counts).toEqual([0, 1, 1])
    send({ WindowLayoutsChanged: { changes: [[7, {}], [11, {}]] } })
    await expect.poll(() => counts).toEqual([1, 1, 2])
    send({ WindowFocusChanged: { id: 9 } })
    await expect.poll(() => counts).toEqual([2, 2, 3])
    off[1]!()
    send({ FutureEvent: {} })
    await expect.poll(() => counts).toEqual([3, 2, 4])
  } finally { await close() }
})

it('retires a stalled event handshake and accepts events on the replacement', async () => {
  const { requests, counts, close } = await events(true)
  try {
    await expect.poll(() => requests.length, { timeout: 1800 }).toBe(2)
    expect(requests[0]!.destroyed).toBe(true)
    requests[1]!.write('{"WindowClosed":{"id":7}}\n')
    await expect.poll(() => counts).toEqual([1, 0, 1])
  } finally { await close() }
})
