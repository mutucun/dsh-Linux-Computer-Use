/** KDE/KWin window inventory over the session bus for the portal adapter. */
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import type { Commands } from '../commands.ts'

const helperPath = fileURLToPath(new URL('../../helper/kwin.py', import.meta.url))
const Win = z.object({
  uuid: z.string().min(1), title: z.string().nullable().optional(), appId: z.string().nullable().optional(),
  pid: z.number().int().nullable().optional(), x: z.number(), y: z.number(), width: z.number(), height: z.number(),
  minimized: z.boolean().optional(), active: z.boolean().optional(),
})
const Probe = z.object({
  windows: z.array(Win), active: z.string().nullable().optional(),
  cursor: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
})
const Dispatched = z.object({ dispatched: z.literal(true) })
type ProbeValue = z.infer<typeof Probe>

/** KWin focuses and geometry feed input guards, so keep the cache short. */
const CACHE_MS = 1_500

export class KWinWindows {
  private cache: { at: number; value: ProbeValue } | undefined
  constructor(private readonly commands: Commands, private readonly python: string) {}

  async probe(signal: AbortSignal, fresh = false): Promise<ProbeValue> {
    if (!fresh && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.value
    const output = await this.commands.run([this.python, helperPath], signal)
    const value = Probe.parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as unknown)
    this.cache = { at: Date.now(), value }
    return value
  }

  async detect(signal: AbortSignal): Promise<boolean> {
    try {
      await this.probe(signal, true)
      return true
    } catch {
      return false
    }
  }

  async focus(uuid: string, signal: AbortSignal): Promise<{ dispatched: true }> {
    const output = await this.commands.run([this.python, helperPath, 'focus', uuid], signal)
    const value = Dispatched.parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}') as unknown)
    this.cache = undefined
    return value
  }

}
