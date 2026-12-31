/** Run with an existing DSH 0.4.1-alpha.1 host and a built plugin. No screen or real input. */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeDesktop } from '../fake-desktop.ts'

assert(process.argv[2], 'Pass an existing DSH installation root')
const host = createRequire(resolve(process.argv[2], 'package.json'))
const load = name => import(host.resolve(`@deepseek-ai/${name}`))
const dist = pathToFileURL(resolve(process.argv[3] ?? fileURLToPath(new URL('../../', import.meta.url)), 'dist') + '/')
const version = host('@deepseek-ai/dsh-cua/package.json').version
const { Context } = await load('cordis')
const { createScope } = await load('dsh-scope')
const preset = await load('dsh-tool-cua')
const ctx = new Context()
const root = await mkdtemp(join(await realpath(tmpdir()), 'cua-host-fixture-'))
const agents = new Map(), scopes = [], approvals = []
// Resolve just the plugin's declared peers. The preset plugin belongs to the Host.
const peers = JSON.parse(await readFile(new URL('../package.json', dist), 'utf8')).peerDependencies
const hooks = registerHooks({ resolve(spec, context, next) {
  if (context.parentURL?.startsWith(dist.href) && Object.hasOwn(peers, spec)) {
    return next(pathToFileURL(host.resolve(spec)).href, context)
  }
  return next(spec, context)
} })
try {
  const provider = await import(new URL('index.js', dist))
  const { config } = await fakeDesktop(root)
  await ctx.use({ name: 'test-session', apply(c) {
    c.provide('agents', { list: () => [...agents.values()], get: id => agents.get(id) })
    c.provide('systemPrompt', { getSectionOrder: () => 1, tools: () => () => {}, section: () => () => {} })
    // Only the fixture application can receive session consent in this private context.
    c.provide('userQuestions', { async ask({ agent, questions }) {
      const [q] = questions
      assert.equal(q.id, 'cua-app-access')
      assert.equal(q.intent.subject.name, 'Fixture')
      approvals.push(agent.id)
      return { answers: [{ id: q.id, selected: [agent.id === 'second' ? 'Deny' : 'Allow for this session'] }] }
    } })
    c.provide('workingDirectory', { ensure: async () => root, get: () => root })
    c.provide('sandboxPolicy', { defaultMode: 'read-only', resolve: ({ session } = {}) =>
      ({ mode: 'read-only', workspaceRoot: root, sessionId: session?.id }) })
    c.provide('attachments', { saveImage() { throw Error('No screenshots in this test') } })
  } }).await()
  for (const name of ['dsh-computer-use', 'dsh-tools', 'dsh-fs-local', 'dsh-subprocess-local', 'dsh-sandbox-local']) {
    await ctx.use((await load(name)).default).await()
  }
  await ctx.use(await load('dsh-tool-registry-native')).await()
  const component = ctx.use(provider, { ...config, legacyTools: false, niriEvents: false, autoProvision: false })
  await component.await()
  await tick()
  const tools = ctx.get('tools')
  assert.equal(ctx.get('computerUse').providerName, 'dsh-cua')
  assert(ctx.get('cuaTools'))
  assert(ctx.get('cuaPrograms'))
  async function agentFor(mode, id) {
    const key = {}, scope = createScope(ctx, key)
    scopes.push(scope)
    if (mode) await scope.ctx.use(preset, { exposedTool: mode }).await()
    const agent = { id, session: { id, firstLiveSeq: 0, header: { cwd: root }, append() {} } }
    const owner = createScope(ctx, agent, { parent: key })
    scopes.push(owner)
    agent.ctx = owner.ctx
    agents.set(id, agent)
    await tick()
    const names = tools.getAll(agent).map(t => t.name)
    assert.deepEqual(names, mode ? [mode] : [])
    return agent
  }
  let serial = 0
  const run = async (agent, name, args) => {
    const id = `request-${++serial}`
    return tools.get(name, agent).execute(args, { agent, name, token: {}, callId: id, rootCallId: id,
      signal: AbortSignal.timeout(12000), deferContext() {}, logger: console })
  }
  const program = async (agent, code) => (await run(agent, 'cua_run_code', { description: 'Probe a synthetic desktop', code })).logs.join('')
  await agentFor(null, 'disabled')
  const raw = await agentFor('cua', 'raw')
  const caps = await run(raw, 'cua', { method: 'getCapabilities', params: {} })
  assert.equal(caps.platform, 'linux')
  assert.equal(caps.systemInput, false)
  const app = await run(raw, 'cua', { method: 'getApp', params: { selector: 'fixture' } })
  const target = { appHandle: app.appHandle, windowId: 'linux-window:7' }
  const click = { method: 'click', params: { ...target, normalized: true, x: 250, y: 250 } }
  await assert.rejects(run(raw, 'cua', click), /STALE_SNAPSHOT/)
  const observed = await run(raw, 'cua', { method: 'getState', params: { ...target, maxDepth: 3, maxElements: 10 } })
  assert.deepEqual(observed.windows[0].bounds, { x: 0, y: 0, width: 100, height: 100 })
  // Normalized input now passes Host coordinate resolution, and still fails the provider's read-only guard.
  await assert.rejects(run(raw, 'cua', click), /read-only/)
  const a = await agentFor('cua_run_code', 'first'), b = await agentFor('cua_run_code', 'second')
  assert.match(await program(a, 'var saved = (await cua.getCapabilities()).platform; inspect(saved)'), /linux/)
  assert.match(await program(a, 'inspect(saved + ":" + (await cua.listApps())[0].displayName)'), /linux:Fixture/)
  assert.match(await program(a, `var app = await cua.getApp('fixture'); var win = await app.getWindow((await app.getWindows())[0].windowId); inspect(win.windowId)`), /linux-window:7/)
  assert.match(await program(a, 'inspect(await win.getAccessibilityTree())'), /Increment/)
  assert.match(await program(a, `inspect(await win.listActions('e1'))`), /click/)
  assert.match(await program(a, `inspect((await win.getActionSchema('click')).properties.argument.not)`), /\{\}/)
  await assert.rejects(program(a, `await win.mouseMove([12, 9], { moveBy: true })`), /moveBy/)
  assert.match(await program(b, 'inspect(typeof saved)'), /undefined/)
  await assert.rejects(program(b, `await cua.getApp('fixture')`), /APP_ACCESS_DENIED/)
  assert.deepEqual(approvals, ['raw', 'first', 'second'])
  await ctx.get('cuaPrograms').release(a)
  assert.match(await program(a, 'inspect(typeof saved + ":" + typeof cua)'), /undefined:object/)
  await component.dispose()
  await tick()
  assert.equal(ctx.get('computerUse').providerName, undefined)
  for (const agent of agents.values()) assert.deepEqual(tools.getAll(agent), [])
  assert.equal(ctx.get('cuaPrograms'), undefined)
  const records = (await readFile(join(root, 'commands.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  const operations = records.filter(r => r.input).map(r => JSON.parse(r.input))
  assert(operations.every(r => ['probe', 'tree'].includes(r.operation)))
  assert(operations.some(r => r.operation === 'tree' && r.maxDepth === 3 && r.maxNodes === 10))
  console.log(`DSH ${version}: disabled, raw, persistent objects, consent, geometry, isolation, reset and unload passed`)
} finally {
  for (const scope of scopes.reverse()) await scope.dispose()
  await ctx.fiber.dispose()
  hooks.deregister()
  assert.equal(await realpath(root), root)
  await rm(root, { recursive: true })
}
