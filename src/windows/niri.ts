/** niri window layer: IPC inventory and socket-dispatched semantic actions. */
import { z } from 'zod'
import type { Commands } from '../commands.ts'
import type { Config } from '../config.ts'
import type { Helper } from '../helper.ts'
import { Output, Window, Workspace, type DesktopState } from '../state.ts'
import { helperAction, type WindowLayer, type WindowRequest } from '../windows.ts'
import { IpcUnavailable, NiriIpc, type InventoryQuery } from './niri-ipc.ts'

/** niri reports logical geometry directly, so state parsing is shared verbatim. */
export class NiriWindows implements WindowLayer {
  readonly name = 'niri'
  private readonly ipc?: NiriIpc
  private disposed = false
  stateTransport: 'ipc' | 'cli' = 'cli'
  constructor(private readonly commands: Commands, private readonly config: Config, private readonly helper: Helper, socketPath?: string) {
    if (socketPath && config.niriIpc !== false && config.niriCommand === 'niri') this.ipc = new NiriIpc(socketPath, config.maxOutputBytes)
  }

  async state(signal: AbortSignal): Promise<DesktopState> {
    signal.throwIfAborted()
    if (this.disposed) throw new Error('niri window layer disposed')
    const ipc = this.ipc
    if (ipc) {
      const timeout = AbortSignal.timeout(Math.min(1_500, this.config.commandTimeoutMs))
      const budget = AbortSignal.any([signal, timeout])
      try {
        await ipc.connect(budget)
        const state = await this.inventory(name => ipc.query(name, budget))
        this.stateTransport = 'ipc'
        return state
      } catch (error) {
        ipc.close()
        signal.throwIfAborted()
        if (this.disposed || (!(error instanceof IpcUnavailable) && !timeout.aborted)) throw error
        // Discard the entire observation if any part lost the connection.
      }
    }
    this.stateTransport = 'cli'
    return this.inventory(async name => JSON.parse(await this.commands.run([this.config.niriCommand, 'msg', '--json', name.toLowerCase()], signal)))
  }

  private async inventory(query: (name: InventoryQuery) => Promise<unknown>): Promise<DesktopState> {
    return {
      windows: z.array(Window).parse(await query('Windows')),
      workspaces: z.array(Workspace).parse(await query('Workspaces')),
      outputs: z.record(z.string(), Output).parse(await query('Outputs')),
    }
  }

  dispose() { this.disposed = true; this.ipc?.close() }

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
