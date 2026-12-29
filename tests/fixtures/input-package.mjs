/** Check a packed worker through its real JS entry and private credential-only sockets. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const archive = resolve(process.argv[2] ?? '')
assert.ok(archive.endsWith('.tgz'), 'Pass the path to a local plugin tarball')
const root = await mkdtemp(join(tmpdir(), 'dsh-input-'))
const paths = ['package.json', 'dist/input-worker.js', 'dist/helper.js', 'helper/input_worker.py', 'helper/desktop.py', 'helper/foreign.py', 'helper/dsh_keyboard.py']
const servers = [], children = [], probes = [0, 0]
let fallbacks = 0
try {
  for (const dir of ['dist', 'helper']) await mkdir(join(root, dir))
  for (const file of paths) {
    const bytes = execFileSync('tar', ['-xOzf', archive, `package/${file}`])
    await writeFile(join(root, file), bytes, { flag: 'wx' })
  }
  for (const [i, name] of ['wayland-test', 'niri-test'].entries()) {
    const server = createServer(socket => { probes[i]++; socket.resume() })
    server.listen(join(root, name))
    await once(server, 'listening')
    servers.push(server)
  }
  const { makeInputHelper } = await import(pathToFileURL(join(root, 'dist/input-worker.js')))
  const commands = {
    pipe([python, flag, script]) {
      assert.equal(script, join(root, 'helper/input_worker.py'))
      const child = spawn(python, ['-B', flag, script], { cwd: root, env: {
        HOME: root, PATH: process.env.PATH, XDG_RUNTIME_DIR: root, WAYLAND_DISPLAY: 'wayland-test', NIRI_SOCKET: join(root, 'niri-test'),
      } })
      const done = once(child, 'close')
      children.push({ child, done })
      return { stdin: child.stdin, stdout: child.stdout, done, terminate: () => child.kill('SIGTERM'),
        waitForExit: async signal => signal
          ? Promise.race([done.then(() => true), once(signal, 'abort').then(() => false)])
          : done.then(() => true) }
    },
    async run() { fallbacks++; throw new Error('Unexpected one-shot fallback') },
  }
  const helper = makeInputHelper(commands, 'python3', { commandTimeoutMs: 5000 })
  try {
    const signal = AbortSignal.timeout(10_000)
    for (let i = 1; i <= 20; i++) {
      const reply = await helper({ operation: 'check' }, signal)
      assert.equal(reply.matched, true)
      assert.equal(reply.id, i)
    }
  } finally { await helper.dispose() }
  assert.equal(children.length, 1)
  assert.equal((await children[0].done)[0], 0)
  assert.equal(fallbacks, 0)
  assert.deepEqual(probes, [20, 20])
  console.log('OK: 20 checks, 1 worker, 0 fallbacks, 40 identity probes, clean exit')
} finally {
  for (const { child } of children) if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
  for (const server of servers) await new Promise(resolve => server.close(resolve))
  for (const file of paths) await unlink(join(root, file)).catch(error => { if (error.code !== 'ENOENT') throw error })
  for (const dir of ['dist', 'helper']) await rmdir(join(root, dir))
  await rmdir(root)
}
