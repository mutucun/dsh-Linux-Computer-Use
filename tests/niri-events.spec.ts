import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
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
