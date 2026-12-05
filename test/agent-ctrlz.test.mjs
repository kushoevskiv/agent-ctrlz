import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { destructiveTargets } from '../bin/agent-ctrlz.mjs'

const BIN = fileURLToPath(new URL('../bin/agent-ctrlz.mjs', import.meta.url))

function setup() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'actz-')))
  const base = path.join(tmp, 'store')
  const proj = path.join(tmp, 'proj')
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(proj, 'src', 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(proj, 'src', 'b.js'), 'export const b = 2\n')
  fs.writeFileSync(path.join(proj, '.gitignore'), '.env\nnode_modules/\n')
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=hunter2\n')
  fs.writeFileSync(path.join(outside, 'notes.txt'), 'keep me\n')
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: proj })
  const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd || proj, env: { ...process.env, AGENT_CTRLZ_HOME: base }, input: opts.input, encoding: 'utf8' })
  const hook = (kind, payload) => {
    const r = run(['hook', kind], { input: JSON.stringify({ session_id: 's1', cwd: proj, ...payload }) })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, '', 'hooks must print nothing')
  }
  // simulate the agent actually running the command after the hook
  const bash = (command) => { hook('pre', { tool_name: 'Bash', tool_input: { command } }); execSync(command, { cwd: proj, shell: '/bin/bash' }) }
  return { tmp, base, proj, outside, run, hook, bash }
}

test('rm -rf inside the project is undone', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'clean up the src folder' })
  t.bash('rm -rf src')
  assert.ok(!fs.existsSync(path.join(t.proj, 'src')))
  const u = t.run(['undo'])
  assert.equal(u.status, 0, u.stderr)
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 1\n')
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'b.js')))
})

test('redo cancels the undo', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'x' })
  t.bash('rm src/a.js && echo new > src/c.js')
  t.run(['undo'])
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
  assert.ok(!fs.existsSync(path.join(t.proj, 'src', 'c.js')))
  const r = t.run(['redo'])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!fs.existsSync(path.join(t.proj, 'src', 'a.js')))
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'c.js'), 'utf8'), 'new\n')
})

test('git-ignored .env deleted by the agent can be restored', () => {
  const t = setup()
  t.bash('rm .env')
  assert.ok(!fs.existsSync(path.join(t.proj, '.env')))
  const r = t.run(['restore'])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(fs.readFileSync(path.join(t.proj, '.env'), 'utf8'), 'SECRET=hunter2\n')
})

test('one undo brings back both tracked files and a git-ignored .env', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'start fresh' })
  t.bash('rm -rf src .env')
  const u = t.run(['undo'])
  assert.equal(u.status, 0, u.stderr)
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
  assert.equal(fs.readFileSync(path.join(t.proj, '.env'), 'utf8'), 'SECRET=hunter2\n')
})

test('files outside the project deleted through the shell can be restored', () => {
  const t = setup()
  t.bash(`rm -rf "${t.outside}"`)
  assert.ok(!fs.existsSync(t.outside))
  t.run(['restore'])
  assert.equal(fs.readFileSync(path.join(t.outside, 'notes.txt'), 'utf8'), 'keep me\n')
})

test('git reset --hard loses uncommitted work, undo brings it back', () => {
  const t = setup()
  fs.writeFileSync(path.join(t.proj, 'src', 'a.js'), 'export const a = 42 // two hours of work\n')
  fs.writeFileSync(path.join(t.proj, 'src', 'wip.js'), 'untracked work\n')
  t.hook('prompt', { prompt: 'fix the build' })
  t.bash('git reset --hard -q && git clean -fdq')
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 1\n')
  assert.ok(!fs.existsSync(path.join(t.proj, 'src', 'wip.js')))
  t.run(['undo'])
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 42 // two hours of work\n')
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'wip.js'), 'utf8'), 'untracked work\n')
})

test('undo --turn goes back across several edits in one turn', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'refactor' })
  t.bash('echo one >> src/a.js')
  t.bash('echo two >> src/a.js')
  t.hook('pre', { tool_name: 'Edit', tool_input: { file_path: path.join(t.proj, 'src/a.js') } })
  fs.writeFileSync(path.join(t.proj, 'src', 'a.js'), 'totally rewritten\n')
  t.run(['undo', '--turn'])
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 1\n')
})

test('the user\'s own git repo is untouched', () => {
  const t = setup()
  const before = execSync('git status --porcelain && git log --oneline | wc -l', { cwd: t.proj, encoding: 'utf8' })
  t.hook('prompt', { prompt: 'x' })
  t.bash('echo hi > src/new.js')
  t.run(['undo'])
  const after = execSync('git status --porcelain && git log --oneline | wc -l', { cwd: t.proj, encoding: 'utf8' })
  assert.equal(after, before)
})

test('hooks never fail the agent, even on garbage input', () => {
  const t = setup()
  const r = t.run(['hook', 'pre'], { input: 'not json' })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
})

test('install and uninstall keep other hooks', () => {
  const t = setup()
  const settings = path.join(t.proj, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(settings))
  fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] }] }, model: 'x' }))
  assert.equal(t.run(['install', '--project']).status, 0)
  t.run(['install', '--project']) // twice must not duplicate
  let s = JSON.parse(fs.readFileSync(settings, 'utf8'))
  assert.equal(s.hooks.PreToolUse.length, 2)
  assert.equal(s.hooks.UserPromptSubmit.length, 1)
  assert.equal(t.run(['uninstall', '--project']).status, 0)
  s = JSON.parse(fs.readFileSync(settings, 'utf8'))
  assert.deepEqual(s.hooks, { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] }] })
  assert.equal(s.model, 'x')
})

test('command parser finds what is about to be destroyed', () => {
  const t = setup()
  const p = (cmd) => destructiveTargets(cmd, t.proj).paths.map((x) => path.relative(t.proj, x) || '.')
  assert.deepEqual(p('rm -rf src'), ['src'])
  assert.deepEqual(p('cd src && rm -f a.js b.js'), ['src/a.js', 'src/b.js'])
  assert.deepEqual(p('rm src/*.js'), ['src/a.js', 'src/b.js'])
  assert.deepEqual(p('echo x > .env'), ['.env'])
  assert.deepEqual(p('echo x >> .env'), [])
  assert.deepEqual(p('ls 2>/dev/null; cat src/a.js 2>&1'), [])
  assert.deepEqual(p('find src -name "*.js" -delete'), ['src'])
  assert.deepEqual(p('mv src/a.js src/b.js'), ['src/a.js', 'src/b.js'])
  assert.deepEqual(p('git reset --hard HEAD~3'), ['.'])
  assert.deepEqual(p("sed -i 's/1/2/' src/a.js"), ['src/a.js'])
  assert.deepEqual(p('sudo rm -rf ./src'), ['src'])
  assert.deepEqual(p('echo "rm -rf src"'), [])
  assert.deepEqual(p('git status && npm test'), [])
})
