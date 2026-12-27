/** The niri socket accepts one JSON request and reply per line, in order. */
import { stat } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { isAbsolute } from 'node:path'

export type InventoryQuery = 'Windows' | 'Workspaces' | 'Outputs'
export class IpcUnavailable extends Error {}

function isVariant(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1
}

export function parseNiriMessage(line: Buffer) {
  let message: unknown
  try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)) }
  catch { throw new Error('Invalid niri IPC JSON') }
  if (!isVariant(message)) throw new Error('Mismatched niri IPC reply')
  return message
}

/** One reader per desktop queue. Only inventory reads can use this transport. */
export class NiriIpc {
  private socket?: Socket
  private identity = ''
  private pending?: { resolve: (line: Buffer) => void; reject: (error: Error) => void }
  private chunks: Buffer[] = []
  private bytes = 0

  constructor(private readonly path: string, private readonly limit: number) {}

  async connect(signal: AbortSignal) {
    signal.throwIfAborted()
    if (!isAbsolute(this.path) || this.path.includes('\0') || Buffer.byteLength(this.path) > 107) throw new Error('Invalid niri IPC socket path')
    const info = await stat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    signal.throwIfAborted()
    if (!info?.isSocket()) throw new IpcUnavailable('No niri socket')
    const identity = `${info.dev}:${info.ino}`
    if (this.socket && this.identity === identity && !this.socket.destroyed) return
    this.close()
    this.identity = identity
    const socket = this.socket = createConnection(this.path)
    socket.unref()
    const disconnect = () => {
      if (this.socket === socket) this.close(this.bytes ? new Error('Truncated niri IPC reply') : new IpcUnavailable('niri IPC disconnected'))
    }
    socket.on('error', disconnect).on('end', disconnect).on('close', disconnect)
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket) return
      const end = chunk.indexOf(10)
      if (!this.pending || (end >= 0 && end !== chunk.length - 1)) return this.close(new Error('Unexpected niri IPC reply'))
      this.bytes += end < 0 ? chunk.length : end
      if (this.bytes > this.limit) return this.close(new Error('niri IPC reply exceeds maxOutputBytes'))
      this.chunks.push(end < 0 ? chunk : chunk.subarray(0, end))
      if (end < 0) return
      this.pending.resolve(Buffer.concat(this.chunks, this.bytes))
      delete this.pending
      this.chunks = []
      this.bytes = 0
    })
  }

  async query(name: InventoryQuery, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const socket = this.socket
    if (!socket || socket.destroyed) throw new IpcUnavailable('niri IPC closed')
    if (this.pending) throw new Error('Overlapping niri IPC requests')
    const cancel = () => this.close(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const line = await new Promise<Buffer>((resolve, reject) => {
        this.pending = { resolve, reject }
        socket.write(JSON.stringify(name) + '\n')
      })
      signal.throwIfAborted()
      const { Ok, Err } = parseNiriMessage(line)
      if (typeof Err === 'string') throw new IpcUnavailable('niri IPC query unsupported')
      if (!isVariant(Ok) || !Object.hasOwn(Ok, name)) throw new Error('Mismatched niri IPC reply')
      return Ok[name]
    } finally { signal.removeEventListener('abort', cancel) }
  }

  close(reason = new Error('niri IPC closed')) {
    this.pending?.reject(reason)
    delete this.pending
    this.socket?.destroy()
    delete this.socket
    this.bytes = 0
    this.chunks = []
  }
}
