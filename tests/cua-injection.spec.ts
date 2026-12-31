import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ComputerUse from '@deepseek-ai/dsh-computer-use'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import Attachments from '@deepseek-ai/dsh-attachment-local'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { fakeDesktop } from './fake-desktop.ts'
import * as Provider from '../src/index.ts'

const installLinuxCua = vi.hoisted(() => vi.fn(async (ctx: any) => {
  // The real host CUA runtime reads ctx.agents directly from callbacks.
  expect(ctx.agents.get('agent-1')).toEqual({ id: 'agent-1' })
}))
vi.mock('../src/cua-linux.ts', () => ({ installLinuxCua }))

const roots: { ctx: Context; root: string }[] = []
afterEach(async () => {
  vi.clearAllMocks()
  for (const { ctx, root } of roots.splice(0)) {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  }
})

async function setup(withAgents: boolean, settings: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cua-inject-'))
  const ctx = new Context(); roots.push({ ctx, root })
  const { config } = await fakeDesktop(root)
  await ctx.plugin(ComputerUse); await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime); await ctx.plugin(NativeExecutor)
  await ctx.plugin(Attachments, { dshHome: join(root, 'store') })
  if (withAgents) {
    const agent = { id: 'agent-1' }
    await ctx.plugin({ name: 'host-services', apply(host) {
      host.provide('agents', { get: (id: string) => id === agent.id ? agent : undefined })
      host.provide('ptcRuntime', { retainsState: false })
      host.provide('userQuestions', {})
    } })
  }
  const provider = ctx.plugin(Provider, { ...config, ...settings })
  return { ctx, provider }
}

it('installs official CUA with agents injected instead of accessing an undeclared service', async () => {
  const { provider } = await setup(true)
  await provider.await()
  expect(installLinuxCua).toHaveBeenCalledOnce()
  expect(installLinuxCua).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ presetTools: false }))
  expect(installLinuxCua.mock.calls[0]?.[0].agents.get('agent-1')).toEqual({ id: 'agent-1' })
})

it('keeps the legacy provider path when the host has no agents service', async () => {
  const { ctx, provider } = await setup(false)
  await provider.await()
  expect(installLinuxCua).not.toHaveBeenCalled()
  expect(ctx.computerUse.providerName).toBeDefined()
  expect(ctx.tools.schemas()).toHaveLength(10)
})

it('can omit every Linux-specific tool while keeping the official provider', async () => {
  const { ctx, provider } = await setup(true, { legacyTools: false, sessionWaitTool: true })
  await provider.await()
  expect(installLinuxCua).toHaveBeenCalledOnce()
  expect(ctx.tools.schemas()).toEqual([])
})

it('never exposes legacy tools as a fallback when the operator disabled them', async () => {
  const { ctx, provider } = await setup(false, { legacyTools: false })
  await expect(provider.await().then(() => undefined)).rejects.toThrow(/legacyTools/)
  expect(ctx.computerUse.providerName).toBeUndefined()
  expect(ctx.tools.schemas()).toEqual([])
})
