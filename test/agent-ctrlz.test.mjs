import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { destructiveTargets, findPgUrl } from '../cli/agent-ctrlz.mjs'

const BIN = fileURLToPath(new URL('../cli/agent-ctrlz.mjs', import.meta.url))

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
  const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: opts.cwd || proj, env: { ...process.env, AGENT_CTRLZ_HOME: base, ...opts.env }, input: opts.input, encoding: 'utf8' })
  const hook = (kind, payload) => {
    const r = run(['hook', kind], { input: JSON.stringify({ session_id: 's1', cwd: proj, ...payload }) })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, '', 'hooks must print nothing')
  }
  // simulate the agent actually running the command after the hook
  const bash = (command) => { hook('pre', { tool_name: 'Bash', tool_input: { command } }); execSync(command, { cwd: proj, shell: '/bin/bash' }) }
  // run only the hook (never the command) and return what it told Claude Code
  const ask = (command, env) => {
    const r = run(['hook', 'pre'], { input: JSON.stringify({ session_id: 's1', cwd: proj, tool_name: 'Bash', tool_input: { command } }), env })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null
  }
  return { tmp, base, proj, outside, run, hook, bash, ask }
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

test('undo alone brings back a git-ignored .env when no tracked file changed', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'delete the env file' })
  t.bash('rm .env')
  const u = t.run(['undo'])
  assert.equal(u.status, 0, u.stderr)
  assert.match(u.stdout, /restored \.env/)
  assert.equal(fs.readFileSync(path.join(t.proj, '.env'), 'utf8'), 'SECRET=hunter2\n')
  const turn = setup()
  turn.hook('prompt', { prompt: 'delete the env file' })
  turn.bash('rm .env')
  assert.equal(turn.run(['undo', '--turn']).status, 0)
  assert.ok(fs.existsSync(path.join(turn.proj, '.env')))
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

test('reversible or asked: what cannot be copied goes to the user', () => {
  const t = setup()
  const home = t.ask('rm -rf tests/patches/plan/ ~/')
  assert.equal(home.permissionDecision, 'ask')
  assert.match(home.permissionDecisionReason, /home folder/)
  assert.match(t.ask('rm -rf "$BUILD_DIR/"').permissionDecisionReason, /cannot resolve/)
  assert.match(t.ask('rm -rf $(cat dirs.txt)').permissionDecisionReason, /cannot resolve/)
  assert.match(t.ask('npx supabase db reset').permissionDecisionReason, /supabase db reset/)
  assert.match(t.ask('npx drizzle-kit push --force').permissionDecisionReason, /drizzle-kit/)
  assert.match(t.ask('psql "$DATABASE_URL" -c "DROP TABLE users"').permissionDecisionReason, /DROP/)
  assert.match(t.ask('docker compose down -v').permissionDecisionReason, /volumes/)
  assert.match(t.ask('rm -rf /usr').permissionDecisionReason, /system folder/)
})

test('reversible or asked: everyday commands are never interrupted', () => {
  const t = setup()
  fs.mkdirSync(path.join(t.proj, 'node_modules', 'big'), { recursive: true })
  fs.writeFileSync(path.join(t.proj, 'node_modules', 'big', 'x.bin'), Buffer.alloc(3 * 1024 * 1024))
  for (const c of ['rm -rf src', 'rm -rf node_modules', 'git reset --hard', 'rm .env', `rm -rf "${t.outside}"`, 'npm test', 'echo $HOME', 'rm -rf "$HOME/../nope-does-not-exist"', 'psql -c "select 1"'])
    assert.equal(t.ask(c, { AGENT_CTRLZ_MAX_TRASH_MB: '1' }), null, c)
})

test('reversible or asked: too large to copy is asked, and the guard can be switched off', () => {
  const t = setup()
  fs.writeFileSync(path.join(t.outside, 'video.mp4'), Buffer.alloc(2 * 1024 * 1024))
  const env = { AGENT_CTRLZ_MAX_TRASH_MB: '1' }
  assert.match(t.ask(`rm -rf "${t.outside}"`, env).permissionDecisionReason, /copy limit/)
  assert.equal(t.ask(`rm -rf "${t.outside}"`, { ...env, AGENT_CTRLZ_GUARD: '0' }), null)
})

test('gc removes old snapshots and saved deletes, undo still works afterwards', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'one' })
  t.bash('echo 1 > src/one.js')
  t.bash(`rm -rf "${t.outside}"`)
  t.hook('prompt', { prompt: 'two' })
  t.bash('rm src/a.js')
  const before = t.run(['list']).stdout
  assert.match(before, /Saved before shell deletes/)
  const g = t.run(['gc', '--days', '0'])
  assert.equal(g.status, 0, g.stderr)
  assert.match(g.stdout, /Removed [1-9]\d* snapshots of this project, 1 saved deletes/)
  assert.doesNotMatch(t.run(['list']).stdout, /Saved before shell deletes/)
  // the newest snapshot is always kept, so the last delete can still be undone
  t.run(['undo'])
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
})

test('status reports hooks, snapshots and errors', () => {
  const t = setup()
  let r = t.run(['status'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /project: .*not installed/)
  t.run(['install', '--project'])
  t.hook('prompt', { prompt: 'x' })
  r = t.run(['status'])
  assert.match(r.stdout, /✓ project: UserPromptSubmit \+ PreToolUse/)
  assert.match(r.stdout, /1 snapshots, last/)
  assert.match(r.stdout, /Hook errors  none/)
})

test('undo --dry-run changes nothing', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'x' })
  t.bash('rm -rf src')
  const r = t.run(['undo', '--dry-run'])
  assert.match(r.stdout, /restored src\/a.js/)
  assert.ok(!fs.existsSync(path.join(t.proj, 'src')))
})

test('a deleted folder with a git-ignored file inside comes back whole, listed once', () => {
  const t = setup()
  fs.appendFileSync(path.join(t.proj, '.gitignore'), 'src/local.json\n')
  fs.writeFileSync(path.join(t.proj, 'src', 'local.json'), '{"token":"x"}')
  t.hook('prompt', { prompt: 'x' })
  t.bash('rm -rf src')
  const r = t.run(['undo'])
  assert.equal((r.stdout.match(/src\/ /g) || []).length, 0, r.stdout)
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'local.json'), 'utf8'), '{"token":"x"}')
})

test('database URL is found where real projects keep it', () => {
  const t = setup()
  const db = (cmd) => destructiveTargets(cmd, t.proj).db[0]
  const url = (cmd) => findPgUrl(db(cmd), t.proj)
  // .env, as Next.js / Supabase / Prisma projects have it
  fs.writeFileSync(path.join(t.proj, '.env.local'), 'DATABASE_URL="postgresql://app:s3cret@localhost:5432/app"\n')
  assert.equal(url('npx drizzle-kit push --force').url, 'postgresql://app:s3cret@localhost:5432/app')
  // prisma schema naming its own variable
  fs.mkdirSync(path.join(t.proj, 'prisma'))
  fs.writeFileSync(path.join(t.proj, 'prisma', 'schema.prisma'), 'datasource db {\n  provider = "postgresql"\n  url = env("PG_MAIN")\n}\n')
  fs.appendFileSync(path.join(t.proj, '.env'), 'PG_MAIN=postgres://main@127.0.0.1/main\n')
  assert.deepEqual(url('npx prisma migrate reset --force'), { url: 'postgres://main@127.0.0.1/main', source: 'PG_MAIN' })
  // a literal URL on the command line wins
  assert.equal(url('psql postgresql://x@db.example.com/prod -c "DROP TABLE users"').url, 'postgresql://x@db.example.com/prod')
  // $VAR in the command
  fs.appendFileSync(path.join(t.proj, '.env'), 'OTHER_DB=postgres://o@localhost/o\n')
  assert.equal(url('psql "$OTHER_DB" -c "TRUNCATE orders"').url, 'postgres://o@localhost/o')
  // local supabase: port from config.toml
  fs.mkdirSync(path.join(t.proj, 'supabase'))
  fs.writeFileSync(path.join(t.proj, 'supabase', 'config.toml'), '[api]\nport = 54321\n\n[db]\nport = 55432\n')
  assert.equal(url('supabase db reset').url, 'postgresql://postgres:postgres@127.0.0.1:55432/postgres')
  assert.match(url('supabase db reset --linked').why, /linked/)
  // not Postgres
  assert.equal(db('mysql -e "DROP DATABASE shop"').kind, 'other')
  assert.equal(db('psql -c "select 1"'), undefined)
  assert.equal(db('psql -c "DELETE FROM users WHERE id = 3"'), undefined)
  assert.ok(db('psql -c "DELETE FROM users"'))
})

test('sqlite: the database file is copied, so nothing is asked', () => {
  const t = setup()
  fs.writeFileSync(path.join(t.proj, 'app.db'), 'SQLite format 3\0 pretend')
  fs.appendFileSync(path.join(t.proj, '.gitignore'), '*.db\n')
  assert.equal(t.ask('sqlite3 app.db "DROP TABLE users"'), null)
  t.run(['list'])
  fs.writeFileSync(path.join(t.proj, 'app.db'), 'emptied')
  fs.rmSync(path.join(t.proj, 'app.db'))
  t.run(['restore'])
  assert.equal(fs.readFileSync(path.join(t.proj, 'app.db'), 'utf8'), 'SQLite format 3\0 pretend')
})

test('without pg_dump the database command is asked, with the reason', () => {
  const t = setup()
  fs.writeFileSync(path.join(t.proj, '.env.local'), 'DATABASE_URL=postgresql://app@localhost/app\n')
  // a PATH with git but without pg_dump, whatever this machine has installed
  const bin = path.join(t.tmp, 'bin')
  fs.mkdirSync(bin)
  fs.symlinkSync(execSync('command -v git', { encoding: 'utf8', shell: '/bin/bash' }).trim(), path.join(bin, 'git'))
  const r = t.ask('npx drizzle-kit push --force', { PATH: bin })
  assert.match(r.permissionDecisionReason, /pg_dump is not installed/)
})

test('codex: install writes hooks.json, apply_patch is snapshotted, uninstall keeps other hooks', () => {
  const t = setup()
  const codexHome = path.join(t.tmp, 'codex')
  fs.mkdirSync(codexHome)
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))
  const env = { CODEX_HOME: codexHome }
  const i = t.run(['install', 'codex'], { env })
  assert.equal(i.status, 0, i.stderr)
  assert.match(i.stdout, /\/hooks/)
  const h = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')).hooks
  assert.equal(h.PreToolUse[0].matcher, 'Bash|apply_patch')
  assert.match(h.PreToolUse[0].hooks[0].command, /hook pre --codex$/)
  assert.match(h.UserPromptSubmit[0].hooks[0].command, /hook prompt --codex$/)
  assert.equal(h.Stop[0].hooks[0].command, 'echo mine')
  // an apply_patch edit is undone like an Edit in Claude Code
  t.hook('prompt', { prompt: 'edit a' })
  t.hook('pre', { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-export const a = 1\n+export const a = 9\n*** End Patch' } })
  fs.writeFileSync(path.join(t.proj, 'src', 'a.js'), 'export const a = 9\n')
  assert.equal(t.run(['undo']).status, 0)
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 1\n')
  assert.match(t.run(['status'], { env }).stdout, /Codex hooks[\s\S]*user: UserPromptSubmit \+ PreToolUse/)
  assert.equal(t.run(['uninstall', 'codex'], { env }).status, 0)
  const after = JSON.parse(fs.readFileSync(path.join(codexHome, 'hooks.json'), 'utf8')).hooks
  assert.deepEqual(Object.keys(after), ['Stop'])
})

test('codex: what cannot be undone is blocked with the reason (Codex has no "ask" for hooks)', () => {
  const t = setup()
  const r = t.run(['hook', 'pre', '--codex'], { input: JSON.stringify({ session_id: 's1', cwd: t.proj, tool_name: 'Bash', tool_input: { command: 'rm -rf "$NOPE_UNSET/zzz"' } }) })
  assert.equal(r.status, 0, r.stderr)
  const o = JSON.parse(r.stdout).hookSpecificOutput
  assert.equal(o.permissionDecision, 'deny')
  assert.match(o.permissionDecisionReason, /cannot undo it.*NOPE_UNSET/)
  assert.equal(t.ask('rm -rf src'), null) // reversible: never blocked
})

test('a delete inside a python/node one-liner still saves git-ignored files', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'start over' })
  t.bash(`python3 -c 'import shutil, os; shutil.rmtree("src"); os.remove(".env")'`)
  assert.ok(!fs.existsSync(path.join(t.proj, '.env')))
  assert.equal(t.run(['undo']).status, 0)
  assert.equal(fs.readFileSync(path.join(t.proj, '.env'), 'utf8'), 'SECRET=hunter2\n')
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
})

test('undo --only brings back the deleted tests and keeps the agent fix', () => {
  const t = setup()
  fs.mkdirSync(path.join(t.proj, 'test'))
  fs.writeFileSync(path.join(t.proj, 'test', 'a.test.js'), 'test a\n')
  fs.writeFileSync(path.join(t.proj, 'test', 'b.test.js'), 'test b\n')
  t.hook('prompt', { prompt: 'fix the bug in a.js' })
  t.hook('pre', { tool_name: 'Edit', tool_input: { file_path: path.join(t.proj, 'src', 'a.js') } })
  fs.writeFileSync(path.join(t.proj, 'src', 'a.js'), 'export const a = 2 // fixed\n')
  t.bash('rm -rf test')
  const u = t.run(['undo', '--only', 'test'])
  assert.equal(u.status, 0, u.stderr)
  assert.match(u.stdout, /only test/)
  assert.equal(fs.readFileSync(path.join(t.proj, 'test', 'b.test.js'), 'utf8'), 'test b\n')
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', 'a.js'), 'utf8'), 'export const a = 2 // fixed\n')
  // redo takes the partial undo back
  assert.equal(t.run(['redo']).status, 0)
  assert.ok(!fs.existsSync(path.join(t.proj, 'test', 'b.test.js')))
})

test('undo --only a single file, from a subfolder, and a git-ignored .env', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'refactor' })
  t.bash('rm src/a.js src/b.js .env')
  const u = t.run(['undo', '--only', 'a.js', '../.env'], { cwd: path.join(t.proj, 'src') })
  assert.equal(u.status, 0, u.stderr)
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'a.js')))
  assert.ok(!fs.existsSync(path.join(t.proj, 'src', 'b.js')))
  assert.equal(fs.readFileSync(path.join(t.proj, '.env'), 'utf8'), 'SECRET=hunter2\n')
})

test('undo --only takes one file out of a deleted folder that held a git-ignored file', () => {
  const t = setup()
  fs.writeFileSync(path.join(t.proj, 'src', '.env'), 'X=1\n')
  fs.appendFileSync(path.join(t.proj, '.gitignore'), 'src/.env\n')
  t.hook('prompt', { prompt: 'clean' })
  t.bash('rm -rf src')
  assert.equal(t.run(['undo', '--only', 'src/.env']).status, 0)
  assert.equal(fs.readFileSync(path.join(t.proj, 'src', '.env'), 'utf8'), 'X=1\n')
  assert.ok(!fs.existsSync(path.join(t.proj, 'src', 'a.js')))
})

test('undo --only with nothing to bring back says so, and refuses paths outside the project', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'x' })
  t.bash('rm src/a.js')
  const r = t.run(['undo', '--only', 'src/b.js'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /nothing to undo for src\/b\.js/)
  assert.match(t.run(['undo', '--only', t.outside]).stderr, /outside this project/)
})

test('list --json gives numbered snapshots, saved deletes and what was asked', () => {
  const t = setup()
  t.hook('prompt', { prompt: 'start' })
  t.run(['snap', 'before the migration'])
  t.bash('rm .env')
  t.ask('rm -rf "$NOPE_UNSET/zzz"')
  const j = JSON.parse(t.run(['list', '--json']).stdout)
  assert.equal(j.project, t.proj)
  assert.equal(j.snapshots[0].n, 1)
  assert.ok(j.snapshots.some((s) => s.label === 'before the migration'))
  const d = j.savedDeletes.find((x) => x.command === 'rm .env')
  assert.equal(d.items[0].existsNow, false)
  assert.ok(j.asked.some((a) => /NOPE_UNSET/.test(a.command)))
})

function linkSetup() {
  const t = setup()
  const dot = path.join(t.tmp, 'dotfiles')
  fs.mkdirSync(path.join(dot, 'nvim'), { recursive: true })
  fs.writeFileSync(path.join(dot, 'app.conf'), 'theme=dark\n')
  fs.writeFileSync(path.join(dot, 'nvim', 'init.vim'), 'set nu\n')
  fs.symlinkSync(path.join(dot, 'app.conf'), path.join(t.proj, 'app.conf'))
  fs.symlinkSync(path.join(dot, 'nvim'), path.join(t.proj, 'nvim'))
  fs.symlinkSync('a.js', path.join(t.proj, 'src', 'alias.js'))
  execSync('git add -A && git -c user.name=t -c user.email=t@t commit -qm links', { cwd: t.proj })
  return { ...t, dot }
}

test('a file outside the project changed through a symlink comes back with undo, and the link stays', () => {
  const t = linkSetup()
  t.hook('prompt', { prompt: 'switch to the light theme' })
  t.hook('pre', { tool_name: 'Edit', tool_input: { file_path: path.join(t.proj, 'app.conf') } })
  fs.writeFileSync(path.join(t.proj, 'app.conf'), 'theme=light\n')
  t.bash(`echo 'set nonu' > nvim/init.vim`)
  const u = t.run(['undo', '--turn'])
  assert.equal(u.status, 0, u.stderr)
  assert.match(u.stdout, /app\.conf → .*outside the project, through a symlink/)
  assert.equal(fs.readFileSync(path.join(t.dot, 'app.conf'), 'utf8'), 'theme=dark\n')
  assert.equal(fs.readFileSync(path.join(t.dot, 'nvim', 'init.vim'), 'utf8'), 'set nu\n')
  assert.ok(fs.lstatSync(path.join(t.proj, 'app.conf')).isSymbolicLink())
})

test('a change made only through an outside symlink is found by a plain undo, and an earlier undo is not redone', () => {
  const t = linkSetup()
  t.hook('prompt', { prompt: 'one' })
  t.bash('rm src/b.js')
  assert.equal(t.run(['undo']).status, 0)
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'b.js')))
  t.hook('prompt', { prompt: 'two' })
  t.hook('pre', { tool_name: 'Write', tool_input: { file_path: path.join(t.proj, 'app.conf') } })
  fs.writeFileSync(path.join(t.proj, 'app.conf'), 'theme=pink\n')
  const u = t.run(['undo'])
  assert.equal(u.status, 0, u.stderr)
  assert.equal(fs.readFileSync(path.join(t.dot, 'app.conf'), 'utf8'), 'theme=dark\n')
  assert.ok(fs.existsSync(path.join(t.proj, 'src', 'b.js')), 'the first undo must not be reverted')
})

test('sed -i turning a symlink in the project into a file is undone, shown as reverted', () => {
  const t = linkSetup()
  t.hook('prompt', { prompt: 'rename' })
  t.bash('sed -i s/a/z/ src/alias.js')
  assert.ok(!fs.lstatSync(path.join(t.proj, 'src', 'alias.js')).isSymbolicLink())
  const u = t.run(['undo'])
  assert.match(u.stdout, /~ reverted src\/alias\.js/)
  assert.equal(fs.readlinkSync(path.join(t.proj, 'src', 'alias.js')), 'a.js')
})
