/** niri window layer: IPC inventory and socket-dispatched semantic actions. */
import { z } from 'zod'
import type { Commands } from '../commands.ts'
import type { Config } from '../config.ts'
import { countTransport, type Helper } from '../helper.ts'
import { Output, Window, Workspace, type DesktopState } from '../state.ts'
import { helperAction, type WindowLayer, type WindowRequest } from '../windows.ts'
import { IpcUnavailable, NiriIpc, type InventoryQuery } from './niri-ipc.ts'
import { NiriEvents } from './niri-events.ts'

/** niri reports logical geometry directly, so state parsing is shared verbatim. */
export class NiriWindows implements WindowLayer {
  readonly name = 'niri'
  private readonly ipc?: NiriIpc
  private readonly events?: NiriEvents
  private retryAt = 0
  private retryDelay = 0
  private readonly lifetime = new AbortController()
  stateTransport: 'ipc' | 'cli' = 'cli'
  constructor(private readonly commands: Commands, private readonly config: Config, private readonly helper: Helper, socketPath?: string, eventsEnabled = false) {
    if (socketPath && config.niriIpc !== false && config.niriCommand === 'niri') this.ipc = new NiriIpc(socketPath, config.maxOutputBytes)
    if (socketPath && this.ipc && eventsEnabled) this.events = new NiriEvents(socketPath, config.maxOutputBytes, config.commandTimeoutMs)
  }

  watchChanges(notify: () => void, windowId?: number): () => void {
    return this.events?.subscribe(notify, windowId) ?? (() => {})
  }

  async state(signal: AbortSignal): Promise<DesktopState> {
    signal.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    const ipc = this.ipc
    if (ipc && performance.now() >= this.retryAt) {
      const timeout = AbortSignal.timeout(Math.min(1_500, this.config.commandTimeoutMs))
      const budget = AbortSignal.any([signal, this.lifetime.signal, timeout])
      try {
        await ipc.connect(budget)
        const state = await this.inventory(name => {
          countTransport('ipcRequests')
          return ipc.query(name, budget)
        })
        budget.throwIfAborted()
        this.retryAt = this.retryDelay = 0
        this.stateTransport = 'ipc'
        return state
      } catch (error) {
        ipc.close()
        signal.throwIfAborted()
        this.lifetime.signal.throwIfAborted()
        const timedOut = timeout.aborted && error === timeout.reason
        if (!(error instanceof IpcUnavailable) && !timedOut) throw error
        countTransport('fallbackCount')
        // Try the next read immediately on a single drop. Only a full inventory resets the delay.
        this.retryAt = performance.now() + this.retryDelay
        this.retryDelay = Math.min(30_000, this.retryDelay * 2 || 250)
      }
    }
    this.stateTransport = 'cli'
    const cli = AbortSignal.any([signal, this.lifetime.signal])
    return this.inventory(async name => JSON.parse(await this.commands.run([this.config.niriCommand, 'msg', '--json', name.toLowerCase()], cli)))
  }

  private async inventory(query: (name: InventoryQuery) => Promise<unknown>): Promise<DesktopState> {
    return {
      windows: z.array(Window).parse(await query('Windows')),
      workspaces: z.array(Workspace).parse(await query('Workspaces')),
      outputs: z.record(z.string(), Output).parse(await query('Outputs')),
    }
  }

  dispose() {
    this.lifetime.abort(new Error('niri window layer disposed'))
    this.events?.dispose()
    this.ipc?.close()
  }

  async initialize(signal: AbortSignal): Promise<void> {
    z.object({ cli: z.string(), compositor: z.string() })
      .parse(JSON.parse(await this.commands.run([this.config.niriCommand, 'msg', '--json', 'version'], signal)))
  }

  async action(request: WindowRequest, signal: AbortSignal): Promise<void> {
    const action = request.action === 'focus' ? { FocusWindow: { id: request.windowId } }
      : request.action === 'float' ? { MoveWindowToFloating: { id: request.windowId } }
      : request.action === 'tile' ? { MoveWindowToTiling: { id: request.windowId } }
      : { MoveWindowToWorkspace: { window_id: request.windowId, reference: { Id: request.workspaceId }, focus: true } }
    await helperAction(this.helper, action, signal)
  }
}
