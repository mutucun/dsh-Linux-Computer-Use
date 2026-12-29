/** Local, cancellable command execution without shell interpolation. */
import { homedir } from 'node:os'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Config } from './config.ts'

/** The backend's sole child-process interface; fixtures can replace it without replacing Cordis. */
export interface Commands {
  run(argv: string[], signal: AbortSignal, input?: string): Promise<string>
}
/** Delegate environment scrubbing, deadlines and process-tree termination to Harness. */
export class LocalCommands implements Commands {
  constructor(private readonly runtime: SubprocessRuntime, private readonly config: Config, private readonly env: Record<string, string>) {}
  /** A portal session must keep the same D-Bus connection across calls. */
  pipe(argv: string[]) {
    return this.runtime.spawn({ argv, cwd: homedir(), env: this.env, graceMs: this.config.terminationGraceMs,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: this.config.maxOutputBytes } } })
  }
  /** Run one argv vector and await its complete managed range.
   * @param argv - executable and literal arguments.
   * @param signal - caller and plugin lifetime cancellation.
   * @param input - optional complete stdin payload.
   * @returns bounded, lossless stdout; command failures reject.
   */
  async run(argv: string[], signal: AbortSignal, input?: string): Promise<string> {
    signal.throwIfAborted()
    const child = this.runtime.spawn({ argv, cwd: homedir(), env: this.env, signal, graceMs: this.config.terminationGraceMs,
      stdio: { stdin: input === undefined ? 'ignore' : { data: input }, stdout: { maxBytes: this.config.maxOutputBytes }, stderr: { maxBytes: this.config.maxOutputBytes } } })
    try {
      const result = await child.done
      signal.throwIfAborted()
      const output = child.collected.stdout?.readFrom(0)
      if (result.exitCode !== 0) throw new Error(`${argv[0]} failed (${result.exitCode}): ${child.collected.stderr?.readFrom(0).text ?? ''}`)
      if (output?.lossy) throw new Error('Command output exceeded maxOutputBytes')
      return output?.text ?? ''
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }
}

/** Serialize one desktop provider across Agents, including shutdown and queued cancellation. */
export class DesktopQueue {
  private readonly waiting = new Set<() => Promise<void>>()
  private draining?: Promise<void>
  private running = false
  private readonly lifetime = new AbortController()
  constructor(private readonly limit: number, private readonly timeoutMs: number) {}
  /** Background refreshes must yield to active and queued foreground work. */
  get busy() { return this.running || this.waiting.size > 0 }
  get signal(): AbortSignal { return this.lifetime.signal }
  /** Queue one action; cancelled queued work never starts.
   * @param signal - owning tool invocation's signal.
   * @param body - one complete observation or action.
   * @returns the body's result without suppressing failure.
   */
  run<T>(signal: AbortSignal, body: (signal: AbortSignal) => Promise<T>, timeoutMs = this.timeoutMs): Promise<T> {
    const combined = AbortSignal.any([signal, this.lifetime.signal, AbortSignal.timeout(timeoutMs)])
    if (combined.aborted) return Promise.reject(combined.reason)
    if (this.waiting.size + Number(this.running) >= this.limit) return Promise.reject(new Error('Niri action queue is full'))
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (this.waiting.delete(start)) reject(combined.reason)
      }
      const start = async () => {
        combined.removeEventListener('abort', cancel)
        // Once dispatched, hold the slot until the operation finishes cleanup.
        this.running = true
        try { combined.throwIfAborted(); resolve(await body(combined)) }
        catch (error) { reject(error) }
        finally { this.running = false }
      }
      this.waiting.add(start)
      combined.addEventListener('abort', cancel, { once: true })
      this.draining ??= Promise.resolve().then(async () => {
        for (const next of this.waiting) {
          this.waiting.delete(next)
          await next()
        }
        delete this.draining
      })
    })
  }
  /** Abort queued/active work and wait for every owned command and callback. */
  async dispose(): Promise<void> {
    this.lifetime.abort(new Error('Niri provider unloaded'))
    await this.draining
  }
}
