/** Optional niri EventStream watcher. Events are invalidation hints, never input authority. */
import { stat } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { isAbsolute } from 'node:path'
import { parseNiriMessage } from './niri-ipc.ts'

const INITIAL_SNAPSHOT_EVENTS = new Set(['WorkspacesChanged', 'WindowsChanged', 'OverviewOpenedOrClosed', 'ConfigLoaded'])
const IGNORED_EVENTS = new Set(['ConfigLoaded', 'KeyboardLayoutsChanged', 'KeyboardLayoutSwitched'])

/** One read-only event connection, opened only while a live session is listening. */
export class NiriEvents {
  private socket?: Socket
  private listeners = new Set<() => void>()
  private buffer = Buffer.alloc(0)
  private ready = false
  private connecting = false
  private stopped = false
  private retryTimer?: NodeJS.Timeout
  private notifyTimer?: NodeJS.Timeout
  private retryDelay = 0
  private initialSeen = new Set<string>()

  constructor(private readonly path: string, private readonly limit: number) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    if (this.listeners.size === 1) void this.open()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(listener)
      if (!this.listeners.size) this.close()
    }
  }

  private async open(): Promise<void> {
    if (this.stopped || !this.listeners.size || this.socket || this.connecting) return
    this.connecting = true
    try {
      if (!isAbsolute(this.path) || this.path.includes('\0') || Buffer.byteLength(this.path) > 107) throw new Error('Invalid niri IPC socket path')
      const info = await stat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw error
      })
      if (this.stopped || !this.listeners.size) {
        this.connecting = false
        return
      }
      if (!info?.isSocket()) throw new Error('No niri socket')
      const socket = this.socket = createConnection(this.path)
      socket.unref()
      this.buffer = Buffer.alloc(0)
      this.ready = false
      this.initialSeen.clear()
      const disconnected = () => {
        if (this.socket === socket) this.fail()
      }
      socket.on('error', disconnected).on('end', disconnected).on('close', disconnected)
      socket.on('connect', () => {
        if (this.socket === socket && !this.stopped) socket.write(JSON.stringify('EventStream') + '\n')
      })
      socket.on('data', (chunk: Buffer) => {
        if (this.socket !== socket) return
        this.receive(chunk)
      })
    } catch (error) {
      this.connecting = false
      this.fail(error)
      return
    }
    this.connecting = false
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    let end: number
    while ((end = this.buffer.indexOf(10)) >= 0) {
      const line = this.buffer.subarray(0, end)
      this.buffer = this.buffer.subarray(end + 1)
      if (line.length > this.limit) return this.fail(new Error('niri event exceeds maxOutputBytes'))
      if (!this.message(line)) return
    }
    if (this.buffer.length > this.limit) this.fail(new Error('niri event exceeds maxOutputBytes'))
  }

  private message(line: Buffer): boolean {
    let message: Record<string, unknown>
    try { message = parseNiriMessage(line) }
    catch { this.fail(new Error('Invalid niri event stream reply')); return false }
    const keys = Object.keys(message)
    if (keys.length !== 1) { this.fail(new Error('Invalid niri event stream reply')); return false }
    const [kind] = keys
    if (!this.ready) {
      if (kind !== 'Ok' || message.Ok !== 'Handled') { this.fail(new Error('niri EventStream was not accepted')); return false }
      this.ready = true
      this.retryDelay = 0
      return true
    }
    if (kind === 'Ok' || kind === 'Err') { this.fail(new Error('Unexpected niri event stream reply')); return false }
    if (IGNORED_EVENTS.has(kind!)) return true
    // niri sends full-state events first on every new connection. They are
    // not changes, and must not trigger an immediate recapture.
    if (INITIAL_SNAPSHOT_EVENTS.has(kind!) && !this.initialSeen.has(kind!)) {
      this.initialSeen.add(kind!)
      return true
    }
    this.notify()
    return true
  }

  private notify(): void {
    if (this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      delete this.notifyTimer
      if (this.stopped) return
      for (const listener of this.listeners) {
        try { listener() } catch (error) { this.fail(error) }
      }
    }, 20)
    this.notifyTimer.unref()
  }

  private fail(error?: unknown): void {
    const socket = this.socket
    delete this.socket
    if (socket) socket.destroy()
    this.ready = false
    this.buffer = Buffer.alloc(0)
    if (this.notifyTimer) { clearTimeout(this.notifyTimer); delete this.notifyTimer }
    if (this.stopped || !this.listeners.size) return
    const delay = Math.min(30_000, this.retryDelay * 2 || 250)
    this.retryDelay = delay
    if (!this.retryTimer) {
      this.retryTimer = setTimeout(() => {
        delete this.retryTimer
        void this.open()
      }, delay)
      this.retryTimer.unref()
    }
    void error
  }

  private close(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); delete this.retryTimer }
    if (this.notifyTimer) { clearTimeout(this.notifyTimer); delete this.notifyTimer }
    const socket = this.socket
    delete this.socket
    if (socket) socket.destroy()
    this.ready = false
    this.buffer = Buffer.alloc(0)
    this.initialSeen.clear()
  }

  dispose(): void {
    this.stopped = true
    this.listeners.clear()
    this.close()
  }
}
