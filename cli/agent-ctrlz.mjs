#!/usr/bin/env node
// agent-ctrlz: undo for coding agents, including what they delete through the shell.
// Zero dependencies. Needs Node >= 22 and git.

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '0.6.1'
const HOME = os.homedir()
const BASE = process.env.AGENT_CTRLZ_HOME || path.join(HOME, '.agent-ctrlz')
const MAX_FILE = Number(process.env.AGENT_CTRLZ_MAX_FILE_MB || 10) * 1024 * 1024
const MAX_TRASH = Number(process.env.AGENT_CTRLZ_MAX_TRASH_MB || 500) * 1024 * 1024
const MAX_FILES = Number(process.env.AGENT_CTRLZ_MAX_FILES || 50000)
const KEEP_DAYS = Number(process.env.AGENT_CTRLZ_KEEP_DAYS || 7)
const DEFAULT_EXCLUDES = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/', '.turbo/', '.cache/', '.DS_Store']
// folders a package manager or build can recreate: not copied, not counted against the size limit
const REGEN = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.turbo', '.cache', '.pytest_cache', '.mypy_cache'])
const GUARD = process.env.AGENT_CTRLZ_GUARD !== '0'

// ---------- small helpers ----------

const isTTY = process.stdout.isTTY
const c = (code, s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s)
const dim = (s) => c('2', s)
const bold = (s) => c('1', s)
const red = (s) => c('31', s)
const green = (s) => c('32', s)
const yellow = (s) => c('33', s)

function die(msg) {
  console.error(red('agent-ctrlz: ') + msg)
  process.exit(1)
}

function ago(iso) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

function short(s, n = 60) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function fmtBytes(b) {
  if (b < 1024) return `${b} B`
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`
  return `${(b / 1024 / 1024).toFixed(1)} MB`
}

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

// ---------- project + snapshot store ----------

function projectRoot(cwd) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' })
  const root = r.status === 0 ? r.stdout.trim() : cwd
  return fs.realpathSync(root)
}

function unsafeRoot(root) {
  return root === '/' || root === HOME || root === path.dirname(HOME)
}

function store(root) {
  const id = createHash('sha1').update(root).digest('hex').slice(0, 12)
  const dir = path.join(BASE, 'projects', id)
  return { root, dir, gitDir: path.join(dir, 'snapshots.git'), log: path.join(dir, 'log.jsonl') }
}

function git(st, args, opts = {}) {
  const env = {
    ...process.env,
    GIT_DIR: st.gitDir,
    GIT_WORK_TREE: st.root,
    GIT_AUTHOR_NAME: 'agent-ctrlz', GIT_AUTHOR_EMAIL: 'agent-ctrlz@localhost',
    GIT_COMMITTER_NAME: 'agent-ctrlz', GIT_COMMITTER_EMAIL: 'agent-ctrlz@localhost',
    GIT_OPTIONAL_LOCKS: '0',
  }
  delete env.GIT_INDEX_FILE
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
      cwd: st.root, env, encoding: opts.encoding ?? 'utf8', maxBuffer: 256 * 1024 * 1024, input: opts.input,
    })
    if (r.status === 0 || opts.allowFail) return r
    if (/index\.lock|could not lock/i.test(r.stderr || '') && attempt < 4) { sleep(150); continue }
    throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim()}`)
  }
}

function ensureStore(st) {
  if (fs.existsSync(path.join(st.gitDir, 'HEAD'))) return
  fs.mkdirSync(st.dir, { recursive: true })
  spawnSync('git', ['init', '--quiet', '--bare', st.gitDir])
  spawnSync('git', ['--git-dir', st.gitDir, 'config', 'core.bare', 'false'])
  fs.writeFileSync(path.join(st.dir, 'meta.json'), JSON.stringify({ root: st.root, created: new Date().toISOString() }, null, 2))
}

function readLog(st) {
  if (!fs.existsSync(st.log)) return []
  return fs.readFileSync(st.log, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

function appendLog(st, entry) {
  fs.appendFileSync(st.log, JSON.stringify(entry) + '\n')
}

function headCommit(st) {
  const r = git(st, ['rev-parse', '--verify', '-q', 'refs/heads/main'], { allowFail: true })
  return r.status === 0 ? r.stdout.trim() : null
}

function treeOf(st, commit) {
  return git(st, ['rev-parse', `${commit}^{tree}`]).stdout.trim()
}

function writeExcludes(st) {
  const info = path.join(st.gitDir, 'info')
  fs.mkdirSync(info, { recursive: true })
  const lines = [...DEFAULT_EXCLUDES]
  const listed = git(st, ['ls-files', '-z', '--others', '--exclude-standard'], { allowFail: true })
  const others = (listed.stdout || '').split('\0').filter(Boolean)
  if (others.length > MAX_FILES) return { tooMany: others.length }
  for (const rel of others) {
    try {
      const s = fs.lstatSync(path.join(st.root, rel))
      if (s.isFile() && s.size > MAX_FILE) lines.push('/' + rel.replace(/([*?[\\])/g, '\\$1'))
    } catch {}
  }
  fs.writeFileSync(path.join(info, 'exclude'), lines.join('\n') + '\n')
  return {}
}

// Take a snapshot of the project's working tree. Returns the log entry, or null if nothing changed.
function snapshot(root, { event, label, session, force = false }) {
  const st = store(root)
  ensureStore(st)
  // first pass writes default excludes so ls-files does not walk node_modules and friends
  if (!fs.existsSync(path.join(st.gitDir, 'info', 'exclude'))) {
    fs.mkdirSync(path.join(st.gitDir, 'info'), { recursive: true })
    fs.writeFileSync(path.join(st.gitDir, 'info', 'exclude'), DEFAULT_EXCLUDES.join('\n') + '\n')
  }
  const ex = writeExcludes(st)
  if (ex.tooMany) throw new Error(`project has ${ex.tooMany} untracked files (limit ${MAX_FILES}); snapshot skipped`)
  git(st, ['add', '-A', '--ignore-errors', '.'], { allowFail: true })
  const tree = git(st, ['write-tree']).stdout.trim()
  const parent = headCommit(st)
  if (!force && parent && treeOf(st, parent) === tree) return null
  const msg = `${event}: ${short(label, 200)}`
  // no parent: every snapshot stands alone, so old ones can be pruned without rewriting history
  const commit = git(st, ['commit-tree', tree, '-m', msg]).stdout.trim()
  git(st, ['update-ref', `refs/snaps/${commit}`, commit])
  git(st, ['update-ref', 'refs/heads/main', commit])
  const entry = { commit, tree, time: new Date().toISOString(), event, label: short(label, 200), session: session || null }
  appendLog(st, entry)
  return entry
}

// ---------- cleanup ----------

function gc(root, days = KEEP_DAYS) {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString()
  let snaps = 0, trash = 0
  if (root) {
    const st = store(root)
    if (fs.existsSync(path.join(st.gitDir, 'HEAD'))) {
      const log = readLog(st)
      const keep = log.filter((e) => e.time >= cutoff)
      if (!keep.length && log.length) keep.push(log[log.length - 1]) // always keep the newest
      const live = new Set(keep.flatMap((e) => [e.commit, e.from, e.to].filter(Boolean)))
      for (const e of log) {
        if (live.has(e.commit)) continue
        git(st, ['update-ref', '-d', `refs/snaps/${e.commit}`], { allowFail: true })
        snaps++
      }
      if (snaps) {
        fs.writeFileSync(st.log, keep.map((e) => JSON.stringify(e) + '\n').join(''))
        git(st, ['reflog', 'expire', '--expire=now', '--all'], { allowFail: true })
        git(st, ['gc', '--prune=now', '--quiet'], { allowFail: true })
      }
    }
  }
  for (const t of listTrash()) {
    if (t.time >= cutoff) continue
    fs.rmSync(path.join(BASE, 'trash', t.id), { recursive: true, force: true })
    trash++
  }
  let dbs = 0
  for (const d of listDb()) {
    if (d.time >= cutoff) continue
    fs.rmSync(path.join(BASE, 'db', d.id), { recursive: true, force: true })
    dbs++
  }
  return { snaps, trash, dbs }
}

function maybeGc(root) {
  // at most once a day per project, from the prompt hook
  const st = store(root)
  const mark = path.join(st.dir, 'last-gc')
  try { if (Date.now() - fs.statSync(mark).mtimeMs < 86400000) return } catch {}
  fs.mkdirSync(st.dir, { recursive: true })
  fs.writeFileSync(mark, new Date().toISOString())
  gc(root)
}

// ---------- shell command parsing (best effort, never blocks) ----------

function tokenize(cmd) {
  // returns list of segments; each segment = { words: [...], redirects: [...] }
  const segs = []
  let words = [], redirects = [], cur = '', has = false, i = 0, pendingRedirect = false
  const pushWord = () => {
    if (!has) return
    if (pendingRedirect) { redirects.push(cur); pendingRedirect = false } else words.push(cur)
    cur = ''; has = false
  }
  const endSeg = () => { pushWord(); if (words.length || redirects.length) segs.push({ words, redirects }); words = []; redirects = [] }
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === "'") { const j = cmd.indexOf("'", i + 1); cur += cmd.slice(i + 1, j < 0 ? undefined : j); has = true; i = j < 0 ? cmd.length : j + 1; continue }
    if (ch === '"') {
      let j = i + 1
      while (j < cmd.length && cmd[j] !== '"') { if (cmd[j] === '\\' && j + 1 < cmd.length) { cur += cmd[j + 1]; j += 2; continue } cur += cmd[j]; j++ }
      has = true; i = j + 1; continue
    }
    if (ch === '\\' && i + 1 < cmd.length) { if (cmd[i + 1] !== '\n') { cur += cmd[i + 1]; has = true } i += 2; continue }
    if (ch === '#' && !has) { while (i < cmd.length && cmd[i] !== '\n') i++; continue }
    if (ch === ' ' || ch === '\t') { pushWord(); i++; continue }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      endSeg(); i++; continue
    }
    if (ch === '>') {
      pushWord()
      // drop a leading fd number like 2>
      if (words.length && /^\d$/.test(words[words.length - 1]) && cmd[i - 1] !== ' ') words.pop()
      const append = cmd[i + 1] === '>'
      i += append ? 2 : 1
      if (cmd[i] === '&') { i++; while (/\d|-/.test(cmd[i] || '')) i++; continue } // 2>&1
      if (!append) pendingRedirect = true
      continue
    }
    if (ch === '<') { pushWord(); i++; if (cmd[i] === '<') { i++ } continue }
    cur += ch; has = true; i++
  }
  endSeg()
  return segs
}

function expandWord(w, cwd) {
  if (w === '~') w = HOME
  else if (w.startsWith('~/')) w = HOME + w.slice(1)
  w = w.replace(/\$\{?HOME\}?/g, HOME).replace(/\$\{?PWD\}?/g, cwd)
  if (/\$/.test(w)) return [] // unknown variable, cannot resolve safely
  const abs = path.resolve(cwd, w)
  if (/[*?[]/.test(w)) {
    try { return fs.globSync(abs).map((p) => path.resolve(cwd, p)) } catch { return [] }
  }
  return [abs]
}

function nonOptions(words) {
  const out = []
  let endOpts = false
  for (const w of words) {
    if (!endOpts && w === '--') { endOpts = true; continue }
    if (!endOpts && w.startsWith('-') && w !== '-') continue
    out.push(w)
  }
  return out
}

const PREFIXES = new Set(['sudo', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'env', 'xargs', 'doas'])

// Figure out which existing paths a shell command is about to delete or overwrite.
export function destructiveTargets(cmd, cwd0) {
  const targets = []
  const reasons = new Set()
  const opaque = [] // delete arguments we cannot resolve ($VAR, `cmd`, $(cmd))
  const db = [] // commands that destroy database data, which no file snapshot can bring back
  let cwd = cwd0
  for (const { words: raw, redirects } of tokenize(cmd)) {
    let words = raw.filter((w, i) => !(i === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)))
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift()
    while (words.length && PREFIXES.has(words[0])) { words.shift(); while (words[0]?.startsWith('-')) words.shift() }
    for (const r of redirects) if (r && r !== '/dev/null') { targets.push(...expandWord(r, cwd)); reasons.add('redirect >') }
    if (!words.length) continue
    const [cmd0, ...args] = words
    const name = path.basename(cmd0)
    const add = (list, why) => { for (const w of list) targets.push(...expandWord(w, cwd)); if (list.length) reasons.add(why) }
    const addDel = (list, why) => { for (const w of list) if (unresolved(w)) opaque.push(w); add(list, why) }
    const line = words.join(' ')
    for (const [re, what, kind] of DB_PATTERNS) {
      if (!re.test(line)) continue
      if (kind === 'sqlite') {
        // the database is a file: copy it like any other target
        const file = nonOptions(args).find((a) => !/\s/.test(a) && fs.existsSync(path.resolve(cwd, a)))
        if (file) { add([file], 'sqlite3'); break }
        db.push({ what, kind: 'other', line, cwd })
      } else db.push({ what, kind, line, cwd })
      break
    }
    if (name === 'cd') { const d = args[0] ? expandWord(args[0], cwd)[0] : HOME; if (d) cwd = d; continue }
    if (name === 'rm' || name === 'unlink' || name === 'rmdir' || name === 'shred' || name === 'trash' || name === 'trash-put') addDel(nonOptions(args), name)
    else if (name === 'mv') { const a = nonOptions(args); addDel(a.slice(0, -1), 'mv'); add(a.slice(-1), 'mv') }
    else if (name === 'cp' || name === 'install' || name === 'ln') { const a = nonOptions(args); if (a.length >= 2) add([a[a.length - 1]], name + ' (overwrite)') }
    else if (name === 'truncate') add(nonOptions(args.filter((a, i) => !/^-s$/.test(args[i - 1] ?? ''))).filter((a) => !/^[+-]?\d/.test(a)), 'truncate')
    else if (name === 'dd') add(args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)), 'dd of=')
    else if (name === 'sed' || name === 'perl') {
      if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
        const a = nonOptions(args)
        add(a.slice(args.includes('-e') || args.includes('-f') ? 0 : 1).filter((x) => fs.existsSync(path.resolve(cwd, x))), name + ' -i')
      }
    } else if (name === 'find') {
      if (args.includes('-delete') || args.some((a, i) => a === '-exec' && /^(rm|shred|unlink)$/.test(path.basename(args[i + 1] || '')))) {
        const starts = []
        for (const a of args) { if (a.startsWith('-') || a === '!' || a === '(') break; starts.push(a) }
        addDel(starts.length ? starts : ['.'], 'find -delete')
      }
    } else if (name === 'rsync') {
      if (args.some((a) => a.startsWith('--delete'))) { const a = nonOptions(args); if (a.length >= 2) addDel([a[a.length - 1]], 'rsync --delete') }
    } else if (name === 'git') {
      const sub = args.find((a) => !a.startsWith('-'))
      if (sub === 'clean' || (sub === 'reset' && args.includes('--hard')) || sub === 'restore' || sub === 'stash' ||
          (sub === 'checkout' && (args.includes('--') || args.includes('.') || args.includes('-f')))) {
        const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' })
        if (r.status === 0) { targets.push(r.stdout.trim()); reasons.add(`git ${sub}`) }
      }
    }
  }
  const seen = new Set()
  const existing = []
  for (const t of targets) {
    if (seen.has(t)) continue
    seen.add(t)
    try { fs.lstatSync(t); existing.push(t) } catch {}
  }
  return { paths: existing, reasons: [...reasons], cwd, opaque, db }
}

function unresolved(w) {
  return /`/.test(w) || /\$/.test(w.replace(/\$\{?(HOME|PWD)\}?/g, ''))
}

// [pattern, what it does, kind]: 'pg' and 'supabase' can be snapshotted with pg_dump, 'sqlite' is a file we copy
const DB_PATTERNS = [
  [/\bsupabase\s+db\s+reset\b/, 'supabase db reset wipes the database', 'supabase'],
  [/\bdrizzle-kit\s+push\b.*--force\b/, 'drizzle-kit push --force accepts every data-loss statement', 'pg'],
  [/\bprisma\s+migrate\s+reset\b/, 'prisma migrate reset drops the database', 'pg'],
  [/\bprisma\s+db\s+push\b.*--(force-reset|accept-data-loss)\b/, 'prisma db push --force-reset / --accept-data-loss drops data', 'pg'],
  [/\bsqlite3\b.*\b(DROP\s+(TABLE|VIEW|INDEX)|DELETE\s+FROM|TRUNCATE)\b/i, 'SQL DROP / DELETE in SQLite', 'sqlite'],
  [/\b(psql|pgcli|prisma\s+db\s+execute|supabase)\b.*\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE|DELETE\s+FROM\s+\S+\s*(;|"|'|$))/i, 'SQL DROP / TRUNCATE / DELETE without WHERE', 'pg'],
  [/\b(mysql|mariadb)\b.*\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i, 'SQL DROP / TRUNCATE in MySQL', 'other'],
  [/\b(dropdb|dropuser)\b/, 'dropdb deletes a database', 'other'],
  [/\bdocker\s+volume\s+(rm|prune)\b/, 'docker volume rm deletes the data in the volume', 'other'],
  [/\bdocker[\s-]compose\b.*\bdown\b.*(\s-v\b|--volumes)/, 'docker compose down -v deletes the volumes', 'other'],
  [/\brails\s+db:(drop|reset|schema:load)\b/, 'rails db:drop / reset', 'other'],
  [/\bmanage\.py\s+(flush|reset_db)\b/, 'manage.py flush deletes all rows', 'other'],
]

// ---------- trash (copies of paths outside snapshots, or ignored by them) ----------

// bytes that would be copied (regenerable folders skipped); Infinity when over the limit or too many files
function sizeOf(p, limit, maxEntries = 100000) {
  let total = 0, entries = 0
  const stack = [p]
  while (stack.length) {
    const cur = stack.pop()
    let s
    try { s = fs.lstatSync(cur) } catch { continue }
    if (++entries > maxEntries) return Infinity
    if (s.isDirectory()) {
      if (cur !== p && REGEN.has(path.basename(cur))) continue
      let names = []
      try { names = fs.readdirSync(cur) } catch {}
      for (const n of names) stack.push(path.join(cur, n))
    } else total += s.size
    if (total > limit) return Infinity
  }
  return total
}

const SYSTEM_DIRS = new Set(['/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/opt', '/proc', '/root', '/sbin', '/srv', '/sys', '/usr', '/var',
  '/Applications', '/Library', '/System', '/Users', '/Volumes', '/private'])

// Reasons this command cannot be made reversible. Empty means: go ahead, we have a copy.
export function irreversible(t, root) {
  const why = []
  for (const w of t.opaque) why.push(`it deletes "${w}", which agent-ctrlz cannot resolve before it runs`)
  let budget = MAX_TRASH
  for (const p of t.paths) {
    const home = p === HOME || HOME.startsWith(p + path.sep)
    if (home) { why.push(`${p} is your home folder or contains it`); continue }
    if (SYSTEM_DIRS.has(p)) { why.push(`${p} is a system folder`); continue }
    if (root && p === root) continue // git reset/clean on the project: the snapshot covers it
    let isDir = false
    try { isDir = fs.lstatSync(p).isDirectory() } catch {}
    if (root && !isDir && insideSnapshot(root, p)) continue
    if (isDir && REGEN.has(path.basename(p))) continue
    const size = sizeOf(p, budget)
    if (size === Infinity) why.push(`${p} is larger than the ${fmtBytes(MAX_TRASH)} copy limit`)
    else budget -= size
  }
  return why
}

// ---------- database snapshots (Postgres via pg_dump) ----------

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal', ''])
const DUMP_TIMEOUT = Number(process.env.AGENT_CTRLZ_DUMP_TIMEOUT_S || 120) * 1000

function parseEnvFile(file) {
  const out = {}
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return out }
  for (const raw of text.split('\n')) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let v = m[2]
    if (/^["']/.test(v)) v = v.slice(1, v.lastIndexOf(v[0]) > 0 ? v.lastIndexOf(v[0]) : undefined)
    else v = v.replace(/\s+#.*$/, '')
    out[m[1]] = v
  }
  return out
}

function lookupVar(name, dirs) {
  if (process.env[name]) return process.env[name]
  for (const d of dirs) for (const f of ['.env.local', '.env.development.local', '.env.development', '.env']) {
    const v = parseEnvFile(path.join(d, f))[name]
    if (v) return v
  }
  return null
}

function firstExisting(dirs, names) {
  for (const d of dirs) for (const n of names) { const f = path.join(d, n); if (fs.existsSync(f)) return f }
  return null
}

// Find the Postgres URL a destructive database command is about to hit. Returns { url, source } or { why }.
export function findPgUrl(entry, root) {
  const { line, kind, cwd } = entry
  const dirs = [...new Set([cwd, root].filter(Boolean))]
  const lit = line.match(/postgres(?:ql)?:\/\/[^\s'"]+/)
  if (lit) return { url: lit[0], source: 'command line' }
  if (kind === 'supabase') {
    if (/--linked\b/.test(line)) return { why: 'it targets the linked (remote) Supabase project, whose database password agent-ctrlz does not have' }
    const cfg = firstExisting(dirs, ['supabase/config.toml'])
    let port = 54322
    if (cfg) { const m = fs.readFileSync(cfg, 'utf8').match(/\[db\][^[]*?\bport\s*=\s*(\d+)/); if (m) port = Number(m[1]) }
    return { url: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`, source: cfg ? 'supabase/config.toml' : 'Supabase local default' }
  }
  const names = [...line.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)].map((m) => m[1])
  if (/\bprisma\b/.test(line)) {
    const schemaArg = line.match(/--schema[=\s]+(\S+)/)?.[1]
    const files = [schemaArg && path.resolve(cwd, schemaArg), firstExisting(dirs, ['prisma.config.ts', 'prisma.config.js', 'prisma/schema.prisma', 'schema.prisma'])].filter(Boolean)
    for (const f of files) { try { for (const m of fs.readFileSync(f, 'utf8').matchAll(/env\(\s*["'](\w+)["']\s*\)/g)) names.push(m[1]) } catch {} }
  }
  if (/\bdrizzle-kit\b/.test(line)) {
    const cfg = line.match(/--config[=\s]+(\S+)/)?.[1]
    const f = cfg ? path.resolve(cwd, cfg) : firstExisting(dirs, ['drizzle.config.ts', 'drizzle.config.js', 'drizzle.config.mjs', 'drizzle.config.cjs'])
    try { for (const m of fs.readFileSync(f, 'utf8').matchAll(/process\.env\.(\w+)|env\(\s*["'](\w+)["']/g)) names.push(m[1] || m[2]) } catch {}
  }
  names.push('DATABASE_URL', 'POSTGRES_URL', 'DIRECT_URL', 'SUPABASE_DB_URL')
  for (const n of [...new Set(names)]) {
    const v = lookupVar(n, dirs)
    if (v && /^postgres(ql)?:\/\//.test(v)) return { url: v, source: n }
    if (v && /^(file:|mysql:|sqlserver:|mongodb)/.test(v)) return { why: `${n} points to a ${v.split(':')[0]} database; agent-ctrlz only snapshots Postgres` }
  }
  return { why: 'agent-ctrlz could not find the database URL to snapshot it first' }
}

function redact(url) {
  try { const u = new URL(url); if (u.password) u.password = '***'; return u.toString() } catch { return url.replace(/:[^:@/]+@/, ':***@') }
}

function dbHost(url) {
  try { return new URL(url).hostname } catch { return '?' }
}

function pgDump(entry, root, cmd, session) {
  const found = findPgUrl(entry, root)
  if (found.why) return { why: `${entry.what}, and ${found.why}` }
  const ver = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' })
  if (ver.error) return { why: `${entry.what}, and pg_dump is not installed, so no snapshot could be taken (install the Postgres client tools)` }
  const id = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '') + '-' + randomBytes(2).toString('hex')
  const dir = path.join(BASE, 'db', id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'dump.pgdump')
  const r = spawnSync('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${file}`, `--dbname=${found.url}`], {
    encoding: 'utf8', timeout: DUMP_TIMEOUT, env: { ...process.env, PGCONNECT_TIMEOUT: '10' },
  })
  if (r.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true })
    const err = r.error?.code === 'ETIMEDOUT' ? `it took longer than ${DUMP_TIMEOUT / 1000} s` : short((r.stderr || '').replace(/^pg_dump: (error: )?/, ''), 160)
    return { why: `${entry.what}, and the snapshot of ${redact(found.url)} failed: ${err}` }
  }
  fs.chmodSync(file, 0o600) // the dump holds every row of the database
  const host = dbHost(found.url)
  const manifest = { id, time: new Date().toISOString(), command: cmd, cwd: entry.cwd, project: root, session: session || null,
    url: found.url, shown: redact(found.url), source: found.source, host, bytes: fs.statSync(file).size, pg_dump: ver.stdout.trim() }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
  if (!LOCAL_HOSTS.has(host)) {
    return { id, why: `${entry.what} on ${host}, which is not on this machine. A snapshot was saved first (agent-ctrlz restore-db ${id}), but restoring it later would lose anything written after now` }
  }
  return { id }
}

function listDb() {
  const dir = path.join(BASE, 'db')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map((id) => readJSON(path.join(dir, id, 'manifest.json'), null)).filter(Boolean).sort((a, b) => b.time.localeCompare(a.time))
}

function insideSnapshot(root, p) {
  // a path is already covered by the snapshot if it lives in the project and git does not ignore it
  if (!root) return false
  const rel = path.relative(root, p)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false
  if (rel === '') return true
  const st = store(root)
  const r = git(st, ['check-ignore', '-q', '--', rel], { allowFail: true })
  return r.status !== 0
}

// A delete written inside a script (python -c "shutil.rmtree(...)", node -e "fs.rmSync(...)") can't be parsed.
// The project snapshot still covers normal files; git-ignored files (.env, local config) are copied here first.
const SCRIPT_DELETE = /\b(shutil\.rmtree|os\.(remove|unlink|rmdir|removedirs)|\.unlink\(|\.rmdir\(|\.rmtree\(|send2trash|fs\.(promises\.)?(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)|rimraf|FileUtils\.rm|Remove-Item|File\.delete|unlink\s*\()/

function ignoredPaths(root) {
  const st = store(root)
  if (!fs.existsSync(st.gitDir)) return []
  const r = git(st, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { allowFail: true })
  if (r.status !== 0) return []
  return r.stdout.split('\0').filter(Boolean)
    .filter((rel) => !rel.split('/').some((seg) => REGEN.has(seg)))
    .map((rel) => path.join(root, rel.replace(/\/$/, '')))
    .filter((p) => { try { const s = fs.lstatSync(p); return s.isDirectory() || s.size <= MAX_FILE } catch { return false } })
    .slice(0, 2000)
}

// A path in the project that is (or sits under) a symlink to somewhere outside it, like a dotfile manager's
// link: the snapshot keeps only the link, so a write through it changes a file no snapshot holds.
// Returns that real path, or null.
export function linkedOutside(root, p) {
  if (!root || !p) return null
  const rel = path.relative(root, p)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  let real
  try { real = fs.realpathSync(p) } catch { return null }
  let realRoot = root
  try { realRoot = fs.realpathSync(root) } catch {}
  const r = path.relative(realRoot, real)
  return r.startsWith('..') || path.isAbsolute(r) ? real : null
}

function trashCopy({ paths, reasons, cmd, cwd, session, root, via = {} }) {
  const items = []
  let budget = MAX_TRASH
  const id = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '') + '-' + randomBytes(2).toString('hex')
  const dir = path.join(BASE, 'trash', id)
  for (const p of paths) {
    const covered = root && p !== root && insideSnapshot(root, p) && !fs.lstatSync(p).isDirectory()
    // whole directories and ignored/outside files are copied; plain tracked files are in the snapshot already
    if (covered) { items.push({ path: p, copied: false, note: 'in snapshot' }); continue }
    if (p === root && root) { items.push({ path: p, copied: false, note: 'in snapshot' }); continue }
    const bytes = sizeOf(p, budget)
    if (bytes === Infinity) { items.push({ path: p, copied: false, bytes, note: `too large (limit ${fmtBytes(MAX_TRASH)})` }); continue }
    try {
      const dest = path.join(dir, 'files', p)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const filter = (src) => src === p || !REGEN.has(path.basename(src)) || !fs.lstatSync(src).isDirectory()
      if (fs.lstatSync(p).isDirectory() && REGEN.has(path.basename(p))) { items.push({ path: p, copied: false, note: 'regenerable, not copied' }); continue }
      fs.cpSync(p, dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: false, force: true, filter })
      budget -= bytes
      items.push({ path: p, copied: true, bytes, type: fs.lstatSync(p).isDirectory() ? 'dir' : 'file', ...(via[p] ? { via: via[p] } : {}) })
    } catch (e) {
      items.push({ path: p, copied: false, note: String(e.message || e) })
    }
  }
  if (!items.some((i) => i.copied)) return null
  fs.mkdirSync(dir, { recursive: true })
  const manifest = { id, time: new Date().toISOString(), cwd, command: cmd, reasons, session: session || null, project: root, items }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
}

function appendGuard(entry) {
  fs.mkdirSync(BASE, { recursive: true })
  fs.appendFileSync(path.join(BASE, 'asked.jsonl'), JSON.stringify(entry) + '\n')
}

function listTrash() {
  const dir = path.join(BASE, 'trash')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map((id) => readJSON(path.join(dir, id, 'manifest.json'), null)).filter(Boolean).sort((a, b) => b.time.localeCompare(a.time))
}

// ---------- hook entry point (must never fail the agent) ----------

function readStdin() {
  try { return fs.readFileSync(0, 'utf8') } catch { return '' }
}

function hook(kind, agent = 'claude') {
  const errLog = path.join(BASE, 'errors.log')
  try {
    const input = JSON.parse(readStdin() || '{}')
    const cwd = input.cwd && fs.existsSync(input.cwd) ? input.cwd : process.cwd()
    const session = input.session_id
    let root = projectRoot(cwd)
    if (unsafeRoot(root)) root = null
    if (kind === 'prompt') {
      if (root) snapshot(root, { event: 'prompt', label: input.prompt || '(prompt)', session })
      if (root) maybeGc(root)
    } else if (kind === 'pre') {
      const tool = input.tool_name || 'tool'
      const ti = input.tool_input || {}
      if (tool === 'Bash') {
        const cmd = String(ti.command || '')
        const t = destructiveTargets(cmd, cwd)
        if (root) snapshot(root, { event: 'bash', label: cmd, session })
        // databases first: a snapshot that works makes the command reversible
        const dbWhy = t.db.map((d) => (d.kind === 'other' ? { why: `${d.what}, and agent-ctrlz can only snapshot Postgres` } : pgDump(d, root, cmd, session))).filter((r) => r.why).map((r) => r.why)
        const why = GUARD ? [...dbWhy, ...irreversible(t, root)] : []
        if (root && SCRIPT_DELETE.test(cmd)) {
          const extra = ignoredPaths(root).filter((p) => !t.paths.includes(p))
          if (extra.length) { t.paths.push(...extra); t.reasons.push('script delete: git-ignored files copied first') }
        }
        const via = {}
        for (const p of [...t.paths]) {
          const real = linkedOutside(root, p)
          if (real && !t.paths.includes(real)) { t.paths.push(real); via[real] = p; t.reasons.push(`${p} links outside the project: ${real} copied first`) }
        }
        if (t.paths.length) trashCopy({ ...t, paths: t.paths.filter((p) => !why.some((w) => w.startsWith(`${p} is `))), cmd, cwd, session, root, via })
        if (why.length) {
          // the one case where we step in: let the user decide, with the reason in front of them
          // Codex does not support "ask" from a hook yet (it would run the command), so there we block and say why
          const reason = agent === 'codex'
            ? `agent-ctrlz blocked this command because it cannot undo it: ${why.join('; ')}. Tell the user what you wanted to run and why; if they are sure, they can run it themselves.`
            : `agent-ctrlz cannot undo this command: ${why.join('; ')}. Allow it only if you are sure.`
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: agent === 'codex' ? 'deny' : 'ask', permissionDecisionReason: reason } }))
          appendGuard({ time: new Date().toISOString(), cwd, command: cmd, why, session, agent, decision: agent === 'codex' ? 'blocked' : 'asked' })
        }
      } else if (root) {
        const file = ti.file_path || ti.notebook_path || (tool === 'apply_patch' ? (String(ti.command || '').match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/m)?.[1] || '') : '')
        snapshot(root, { event: tool.toLowerCase(), label: `${tool} ${file}`.trim(), session })
        const abs = file && path.resolve(cwd, file)
        const real = abs && fs.existsSync(abs) && linkedOutside(root, abs)
        if (real) trashCopy({ paths: [real], reasons: [`${abs} links outside the project`], cmd: `${tool} ${file}`, cwd, session, root, via: { [real]: abs } })
      }
    }
  } catch (e) {
    try { fs.mkdirSync(BASE, { recursive: true }); fs.appendFileSync(errLog, `${new Date().toISOString()} ${kind}: ${e.stack || e}\n`) } catch {}
  }
  process.exit(0)
}

// ---------- restore ----------

function changes(st, from, to) {
  const r = git(st, ['diff-tree', '-r', '-z', '--name-status', '--no-renames', from, to])
  const parts = r.stdout.split('\0').filter(Boolean)
  const out = []
  for (let i = 0; i < parts.length; i += 2) out.push({ status: parts[i], file: parts[i + 1] })
  return out
}

// --only a.js src/: the paths given, relative to the current folder, as paths inside the project
function onlyPaths(args, root) {
  const i = args.indexOf('--only')
  if (i < 0) return null
  const out = []
  for (const a of args.slice(i + 1)) {
    if (a.startsWith('-')) break
    const rel = path.relative(root, path.resolve(process.cwd(), a)).replace(/\/+$/, '')
    if (rel.startsWith('..') || path.isAbsolute(rel)) die(`--only: ${a} is outside this project (${root})`)
    out.push(rel)
  }
  if (!out.length) die('--only needs one or more files or folders')
  return out
}

function matchesOnly(only, rel) {
  return !only || only.some((p) => p === '' || rel === p || rel.startsWith(p + '/'))
}

// a copy saved before a shell delete that holds something --only asks for (the path itself, or a path inside a saved folder)
function trashHasOnly(only, root, x) {
  const rel = path.relative(root, x.path)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false
  return matchesOnly(only, rel) || (x.type === 'dir' && only.some((p) => p.startsWith(rel + '/')))
}

function restoreTo(st, target, current, dry, only = null) {
  // what will change in the working tree when going from `current` to `target`
  const diff = changes(st, current, target).filter((d) => matchesOnly(only, d.file))
  if (dry) return diff
  if (only) {
    // only some paths: put back just those files, leave everything else as it is now
    for (const d of diff) if (d.status === 'D') { try { fs.rmSync(path.join(st.root, d.file), { force: true }) } catch {} }
    const files = diff.filter((d) => d.status !== 'D').map((d) => d.file)
    if (files.length) git(st, ['--literal-pathspecs', 'checkout', target, '--pathspec-from-file=-', '--pathspec-file-nul'], { input: files.join('\0') })
    return diff
  }
  for (const d of diff) if (d.status === 'D') { try { fs.rmSync(path.join(st.root, d.file), { force: true }) } catch {} }
  git(st, ['read-tree', target])
  const files = diff.filter((d) => d.status !== 'D').map((d) => d.file)
  if (files.length) git(st, ['checkout-index', '-f', '-z', '--stdin'], { input: files.join('\0') })
  return diff
}

function printDiff(diff, verb = '') {
  const mark = { A: green('+ restored'), M: yellow('~ reverted'), T: yellow('~ reverted'), D: red('- removed ') }
  const shown = diff.slice(0, 40)
  for (const d of shown) console.log(`  ${mark[d.status] || d.status} ${d.file}`)
  if (diff.length > shown.length) console.log(dim(`  … and ${diff.length - shown.length} more`))
  if (!diff.length) console.log(dim(`  nothing ${verb || 'to change'}`))
}

// ---------- CLI commands ----------

function currentStore() {
  const root = projectRoot(process.cwd())
  const st = store(root)
  if (!fs.existsSync(path.join(st.gitDir, 'HEAD'))) die(`no snapshots for ${root} yet. Run "agent-ctrlz install" and start an agent session, or "agent-ctrlz snap".`)
  return st
}

function cmdList(args) {
  const all = args.includes('--all')
  const root = projectRoot(process.cwd())
  const st = store(root)
  const log = readLog(st).reverse()
  if (args.includes('--json')) {
    // for agents and scripts: the numbers match "undo --to <n>"
    const trash = listTrash().filter((t) => t.project === root || t.cwd?.startsWith(root) || t.items.some((x) => !x.path.startsWith(root)))
    const asked = fs.existsSync(path.join(BASE, 'asked.jsonl')) ? fs.readFileSync(path.join(BASE, 'asked.jsonl'), 'utf8').split('\n').filter(Boolean).map(readJSONLine).filter((a) => !a.cwd || a.cwd.startsWith(root)) : []
    console.log(JSON.stringify({
      project: root,
      snapshots: log.map((e, i) => ({ n: i + 1, time: e.time, event: e.event, label: e.label, commit: e.commit.slice(0, 12) })),
      savedDeletes: trash.map((t) => ({ id: t.id, time: t.time, command: t.command, items: t.items.map((x) => ({ path: x.path, type: x.type, copied: !!x.copied, bytes: x.bytes || 0, existsNow: fs.existsSync(x.path) })) })),
      databaseSnapshots: listDb().map((d) => ({ id: d.id, time: d.time, command: d.command, database: d.shown, bytes: d.bytes })),
      asked,
    }, null, 2))
    return
  }
  console.log(bold(`Snapshots of ${root}`) + dim('  (newest first; undo goes back to these)'))
  if (!log.length) console.log(dim('  none yet'))
  log.slice(0, all ? log.length : 15).forEach((e, i) => {
    console.log(`  ${String(i + 1).padStart(3)}  ${dim(ago(e.time).padEnd(8))} ${e.event.padEnd(12)} ${short(e.label, 70)}`)
  })
  if (!all && log.length > 15) console.log(dim(`  … ${log.length - 15} older, use --all`))
  const trash = listTrash().filter((t) => all || t.project === root || t.cwd?.startsWith(root) || t.items.some((x) => !x.path.startsWith(root)))
  if (trash.length) {
    console.log('\n' + bold('Saved before shell deletes') + dim('  (agent-ctrlz restore <id>)'))
    for (const t of trash.slice(0, all ? trash.length : 10)) {
      const copied = t.items.filter((x) => x.copied)
      console.log(`  ${t.id}  ${dim(ago(t.time).padEnd(8))} ${short(t.command, 50)}`)
      for (const x of copied.slice(0, 3)) console.log(dim(`      ${x.path}${x.type === 'dir' ? '/' : ''} (${fmtBytes(x.bytes || 0)})`))
      if (copied.length > 3) console.log(dim(`      … ${copied.length - 3} more`))
    }
  }
  printDbList(all)
}

function printDbList(all) {
  const dbs = listDb()
  if (!dbs.length) return
  console.log('\n' + bold('Database snapshots') + dim('  (agent-ctrlz restore-db <id>)'))
  for (const d of dbs.slice(0, all ? dbs.length : 10)) {
    console.log(`  ${d.id}  ${dim(ago(d.time).padEnd(8))} ${short(d.command, 50)}`)
    console.log(dim(`      ${d.shown} (${fmtBytes(d.bytes)}, from ${d.source})`))
  }
}

function cmdRestoreDb(args) {
  const id = args.find((a) => !a.startsWith('-') && args[args.indexOf(a) - 1] !== '--to')
  const dbs = listDb()
  const d = id ? dbs.find((x) => x.id === id || x.id.startsWith(id)) : dbs[0]
  if (!d) die(id ? `no database snapshot ${id}` : 'no database snapshots yet')
  const toIdx = args.indexOf('--to')
  const url = toIdx >= 0 ? args[toIdx + 1] : d.url
  if (!url) die('--to needs a Postgres URL')
  console.log(`Database snapshot ${bold(d.id)} ${dim(ago(d.time))}, taken before: ${short(d.command, 70)}`)
  console.log(`  restore into ${bold(redact(url))}: tables in the snapshot are dropped and recreated with the data from then`)
  if (!LOCAL_HOSTS.has(dbHost(url))) console.log(yellow(`  ${dbHost(url)} is not on this machine: anything written there since the snapshot will be lost`))
  if (args.includes('--dry-run')) return
  if (!confirm('Restore this database?', args)) { console.log(dim('Nothing changed.')); return }
  const r = spawnSync('pg_restore', ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', `--dbname=${url}`, path.join(BASE, 'db', d.id, 'dump.pgdump')], { encoding: 'utf8' })
  if (r.error) die('pg_restore is not installed (install the Postgres client tools)')
  if (r.status !== 0) die(`pg_restore failed, nothing was changed (single transaction):\n${(r.stderr || '').trim().split('\n').slice(0, 8).join('\n')}`)
  console.log(green('Done.') + ' The database is back to the snapshot.')
}

function pickTarget(st, log, current, args, fallback = () => null) {
  const toIdx = args.indexOf('--to')
  if (toIdx >= 0) {
    const v = args[toIdx + 1]
    if (!v) die('--to needs a number from "agent-ctrlz list"')
    const rev = log.slice().reverse()
    const e = /^\d+$/.test(v) && Number(v) <= rev.length ? rev[Number(v) - 1] : log.find((x) => x.commit.startsWith(v))
    if (!e) die(`no snapshot ${v}`)
    return e
  }
  if (args.includes('--turn')) {
    // back to the start of the latest agent turn whose state differs from now
    const curTree = treeOf(st, current)
    for (let i = log.length - 1; i >= 0; i--) if (log[i].event === 'prompt' && log[i].tree !== curTree) return log[i]
    return fallback('prompt') || die('no earlier turn to go back to')
  }
  const curTree = treeOf(st, current)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    // an 'undo' entry holds the files from before that undo: going back to it would be a redo
    if (e.commit !== current && e.tree !== curTree && !['before-undo', 'before-redo', 'undo'].includes(e.event)) return e
  }
  return fallback() || die('nothing to undo: every snapshot matches the current files')
}

function confirm(question, args) {
  if (args.includes('--yes') || args.includes('-y') || !process.stdin.isTTY) return true
  process.stdout.write(`\n${question} ${dim('[y/N]')} `)
  const buf = Buffer.alloc(64)
  let answer = ''
  try { answer = buf.subarray(0, fs.readSync(0, buf, 0, 64, null)).toString() } catch {}
  return /^y(es)?$/i.test(answer.trim())
}

function cmdUndo(args) {
  const st = currentStore()
  const dry = args.includes('--dry-run')
  const before = snapshot(st.root, { event: 'before-undo', label: 'state before undo', force: false })
  const current = before ? before.commit : headCommit(st)
  const log = readLog(st).filter((e) => e.commit !== current)
  // the tracked files can match every snapshot while a git-ignored file (like .env) was deleted:
  // then the newest snapshot is the target, so the copies saved since it come back. Only the newest: an
  // older copy of a file deleted on purpose later must not come back. Tracked files match it, so they stay.
  // (or a file outside the project the agent changed through a symlink: then it differs from the copy)
  const differs = (t, i) => { try { return !fs.readFileSync(i.path).equals(fs.readFileSync(path.join(BASE, 'trash', t.id, 'files', i.path))) } catch { return true } }
  const missingSince = (e) => listTrash().some((t) => t.time >= e.time && t.items.some((i) => i.copied && (!fs.existsSync(i.path) || (i.via && i.type === 'file' && differs(t, i)))))
  const fallback = (event) => {
    const e = readLog(st).reverse().find((x) => x.event !== 'before-undo' && x.event !== 'undo' && (!event || x.event === event))
    return e && missingSince(e) ? e : null
  }
  const only = onlyPaths(args, st.root)
  // with --only and no --to/--turn: the newest snapshot where those paths differ from now
  const pickOnly = () => {
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]
      if (e.event === 'before-undo' || e.event === 'before-redo') continue
      if (changes(st, current, e.commit).some((d) => matchesOnly(only, d.file))) return e
      if (listTrash().some((t) => t.time >= e.time && t.items.some((x) => x.copied && trashHasOnly(only, st.root, x) && only.some((p) => !fs.existsSync(path.join(st.root, p)))))) return e
    }
    return die(`nothing to undo for ${only.join(', ')}: no snapshot has a different version`)
  }
  const target = only && !args.includes('--to') && !args.includes('--turn') ? pickOnly() : pickTarget(st, log, current, args, fallback)
  // plan first: files from the snapshot, plus copies taken before shell deletes since then
  const diff = restoreTo(st, target.commit, current, true, only)
  const fromTrash = [], outside = [], linked = []
  for (const t of listTrash().filter((t) => t.time >= target.time)) {
    for (const x of t.items.filter((i) => i.copied)) {
      const rel = path.relative(st.root, x.path)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        // a file outside the project that the agent changed through a symlink in it: the oldest copy since the target wins
        const linkRel = x.via ? path.relative(st.root, x.via) : null
        if (linkRel && !linkRel.startsWith('..') && matchesOnly(only, linkRel)) { if (!linked.some((l) => l.path === x.path)) linked.unshift({ ...x, linkRel, id: t.id }); else linked[linked.findIndex((l) => l.path === x.path)] = { ...x, linkRel, id: t.id } }
        else if (!only) outside.push({ id: t.id, path: x.path })
        continue
      }
      if (only && !trashHasOnly(only, st.root, x)) continue
      if (fs.existsSync(x.path) || fromTrash.some((f) => f.path === x.path)) continue
      // a folder the snapshot already brings back is only merged in, to add what git ignored (like src/.env)
      const merge = diff.some((d) => d.file === rel || d.file.startsWith(rel + '/'))
      fromTrash.push({ ...x, rel, id: t.id, command: t.command, merge })
    }
  }
  console.log(`Back to ${bold(target.event)} ${dim(ago(target.time))}: ${short(target.label, 70)}` + (only ? dim(`  (only ${only.map((p) => p || '.').join(', ')})`) : ''))
  if (diff.length || !fromTrash.some((f) => !f.merge)) printDiff(diff)
  for (const f of fromTrash.filter((f) => !f.merge)) {
    const inside = only && f.type === 'dir' ? only.filter((p) => p.startsWith(f.rel + '/')) : []
    for (const shown of inside.length ? inside : [f.rel + (f.type === 'dir' ? '/' : '')]) console.log(`  ${green('+ restored')} ${shown} ${dim('(saved before: ' + short(f.command, 40) + ')')}`)
  }
  for (const l of linked) console.log(`  ${yellow('~ reverted')} ${l.linkRel} ${dim('→ ' + l.path + ' (outside the project, through a symlink)')}`)
  for (const o of outside) console.log(yellow(`  outside this project: ${o.path}`) + dim(`  → agent-ctrlz restore ${o.id}${fs.existsSync(o.path) ? ' --force' : ''}`))
  if (dry || (!diff.length && !fromTrash.length && !linked.length)) return
  if (!confirm('Apply this undo?', args)) { console.log(dim('Nothing changed.')); return }
  restoreTo(st, target.commit, current, false, only)
  for (const l of linked) {
    // write the saved content into the real file, so the link (and any other link to it) stays as it is
    const src = path.join(BASE, 'trash', l.id, 'files', l.path)
    if (l.type === 'file') { fs.mkdirSync(path.dirname(l.path), { recursive: true }); fs.writeFileSync(l.path, fs.readFileSync(src)) }
    else fs.cpSync(src, l.path, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, force: true })
  }
  for (const f of fromTrash) {
    const src = path.join(BASE, 'trash', f.id, 'files', f.path)
    // a folder copy with --only inside it: take just the paths asked for
    const picks = only && f.type === 'dir' ? only.filter((p) => p.startsWith(f.rel + '/')).map((p) => path.join(st.root, p)) : []
    for (const dest of picks.length ? picks : [f.path]) {
      const from = path.join(src, path.relative(f.path, dest))
      if (!fs.existsSync(from)) continue
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.cpSync(from, dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, force: false, errorOnExist: false })
    }
  }
  appendLog(st, { commit: current, tree: treeOf(st, current), time: new Date().toISOString(), event: 'undo', label: `undo to ${target.commit.slice(0, 8)}` + (only ? ` (only ${only.join(', ')})` : ''), from: current, to: target.commit })
  console.log(green('Done.') + dim(` Changed your mind? "agent-ctrlz redo" brings the files back as they were before this undo.`))
}

function cmdRedo(args) {
  const st = currentStore()
  const log = readLog(st)
  const lastUndo = [...log].reverse().find((e) => e.event === 'undo')
  if (!lastUndo) die('nothing to redo')
  const before = snapshot(st.root, { event: 'before-redo', label: 'state before redo' })
  const current = before ? before.commit : headCommit(st)
  console.log(`Back to the files as they were before the last undo ${dim(ago(lastUndo.time))}`)
  const diff = restoreTo(st, lastUndo.from, current, true)
  printDiff(diff)
  if (args.includes('--dry-run') || !diff.length) return
  if (!confirm('Apply this redo?', args)) { console.log(dim('Nothing changed.')); return }
  restoreTo(st, lastUndo.from, current, false)
  console.log(green('Done.'))
  appendLog(st, { commit: lastUndo.from, tree: treeOf(st, lastUndo.from), time: new Date().toISOString(), event: 'redo', label: `redo to ${lastUndo.from.slice(0, 8)}` })
}

function cmdDiff(args) {
  const st = currentStore()
  const before = snapshot(st.root, { event: 'manual', label: 'diff check' })
  const current = before ? before.commit : headCommit(st)
  const log = readLog(st).filter((e) => e.commit !== current)
  const target = pickTarget(st, log, current, args)
  console.log(`Since ${bold(target.event)} ${dim(ago(target.time))}: ${short(target.label, 70)}`)
  const diff = changes(st, target.commit, current)
  const mark = { A: green('+ added   '), M: yellow('~ modified'), T: yellow('~ modified'), D: red('- deleted ') }
  for (const d of diff.slice(0, 60)) console.log(`  ${mark[d.status] || d.status} ${d.file}`)
  if (!diff.length) console.log(dim('  no changes'))
  if (args.includes('-p')) {
    const r = git(st, ['diff', '--no-color', target.commit, current])
    process.stdout.write(r.stdout)
  }
}

function cmdRestore(args) {
  const id = args.find((a) => !a.startsWith('-'))
  const force = args.includes('--force')
  const trash = listTrash()
  const t = id ? trash.find((x) => x.id === id || x.id.startsWith(id)) : trash[0]
  if (!t) die(id ? `no saved delete ${id}` : 'nothing saved yet')
  console.log(`Restoring what was saved before: ${bold(short(t.command, 70))} ${dim(ago(t.time))}`)
  let n = 0
  for (const x of t.items.filter((i) => i.copied)) {
    const src = path.join(BASE, 'trash', t.id, 'files', x.path)
    const exists = fs.existsSync(x.path)
    if (exists && !force && x.type !== 'dir') { console.log(yellow(`  skipped ${x.path} (exists; use --force to overwrite)`)); continue }
    fs.mkdirSync(path.dirname(x.path), { recursive: true })
    // directories merge: files that still exist are kept unless --force
    fs.cpSync(src, x.path, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, force, errorOnExist: false })
    console.log(green('  + restored ') + x.path + (x.type === 'dir' ? '/' : ''))
    n++
  }
  if (!n) console.log(dim('  nothing restored'))
}

function cmdSnap(args) {
  const root = projectRoot(process.cwd())
  if (unsafeRoot(root)) die(`refusing to snapshot ${root}; cd into a project first`)
  const e = snapshot(root, { event: 'manual', label: args.join(' ') || 'manual snapshot', force: true })
  console.log(`Snapshot saved for ${root} ${dim(e.commit.slice(0, 8))}`)
}

// ---------- install / uninstall ----------

const HOOK_MARK = 'agent-ctrlz'

const AGENTS = {
  claude: { name: 'Claude Code', dir: '.claude', file: 'settings.json', home: () => path.join(HOME, '.claude'), pre: 'Bash|Write|Edit|MultiEdit|NotebookEdit' },
  codex: { name: 'Codex', dir: '.codex', file: 'hooks.json', home: () => process.env.CODEX_HOME || path.join(HOME, '.codex'), pre: 'Bash|apply_patch' },
}

function agentOf(args) {
  const a = args.find((x) => !x.startsWith('-')) || 'claude'
  const key = a === 'claude-code' ? 'claude' : a
  if (!AGENTS[key]) die(`unknown agent "${a}". Use: agent-ctrlz install [claude|codex]`)
  return key
}

function settingsPath(args, agent = 'claude') {
  const A = AGENTS[agent]
  return args.includes('--project') ? path.join(process.cwd(), A.dir, A.file) : path.join(A.home(), A.file)
}

function selfCopy() {
  const bin = path.join(BASE, 'bin', 'agent-ctrlz.mjs')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.copyFileSync(fileURLToPath(import.meta.url), bin)
  return bin
}

function hookedIn(file) {
  const st = readJSON(file, null)
  return Object.values(st?.hooks || {}).some((gs) => (gs || []).some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(HOOK_MARK) && !String(h.command || '').includes('--plugin'))))
}

function pluginInstalled() {
  const st = readJSON(path.join(HOME, '.claude', 'plugins', 'installed_plugins.json'), null)
  return Object.keys(st?.plugins || {}).some((k) => k.startsWith('agent-ctrlz@'))
}

function cmdInstall(args) {
  const agent = agentOf(args)
  const A = AGENTS[agent]
  const file = settingsPath(args, agent)
  const settings = readJSON(file, {})
  const bin = selfCopy()
  const run = (k) => `"${process.execPath}" "${bin}" hook ${k}${agent === 'codex' ? ' --codex' : ''}`
  settings.hooks ||= {}
  const strip = (arr) => (arr || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes(HOOK_MARK)) })).filter((g) => g.hooks.length)
  settings.hooks.UserPromptSubmit = [...strip(settings.hooks.UserPromptSubmit), { hooks: [{ type: 'command', command: run('prompt'), timeout: 30 }] }]
  settings.hooks.PreToolUse = [...strip(settings.hooks.PreToolUse), { matcher: A.pre, hooks: [{ type: 'command', command: run('pre'), timeout: 30 }] }]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.agent-ctrlz.bak')
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  console.log(green('Installed') + ` for ${A.name} in ${file}`)
  console.log(dim(`Hooks run ${bin}. Snapshots go to ${BASE}.`))
  if (agent === 'codex') console.log(yellow('Codex skips new hooks until you trust them: start codex, type /hooks and trust the two agent-ctrlz hooks.'))
  console.log(`Start a new ${A.name} session, then use ${bold('agent-ctrlz list')} / ${bold('undo')} in your project.`)
}

function cmdUninstall(args) {
  const file = settingsPath(args, agentOf(args))
  const settings = readJSON(file, null)
  if (!settings?.hooks) die(`no hooks in ${file}`)
  for (const k of Object.keys(settings.hooks)) {
    settings.hooks[k] = settings.hooks[k].map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes(HOOK_MARK)) })).filter((g) => g.hooks.length)
    if (!settings.hooks[k].length) delete settings.hooks[k]
  }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  console.log(`Removed agent-ctrlz hooks from ${file}. Your snapshots stay in ${BASE} until you delete that folder.`)
}

function dirSize(p) { const n = sizeOf(p, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER); return n === Infinity ? 0 : n }

function cmdStatus() {
  const ok = (b) => (b ? green('✓') : red('✗'))
  console.log(`${bold('agent-ctrlz')} ${VERSION}  ${dim(BASE)}`)
  console.log(`  asking before irreversible commands: ${GUARD ? green('on') : yellow('off (AGENT_CTRLZ_GUARD=0)')}   keeping: ${KEEP_DAYS} days`)
  let any = false
  for (const [agent, A] of Object.entries(AGENTS)) {
  console.log(bold(`\n${A.name} hooks`))
  for (const [where, file] of [['user', settingsPath([], agent)], ['project', settingsPath(['--project'], agent)]]) {
    const st = readJSON(file, null)
    const cmds = Object.entries(st?.hooks || {}).flatMap(([ev, gs]) => gs.flatMap((g) => (g.hooks || []).map((h) => [ev, String(h.command || '')]))).filter(([, c]) => c.includes(HOOK_MARK))
    if (!cmds.length) { console.log(`  ${dim('-')} ${where}: ${dim('not installed')} ${dim(file)}`); continue }
    any = true
    const bin = cmds[0][1].match(/"([^"]+agent-ctrlz\.mjs)"/)?.[1]
    const events = [...new Set(cmds.map(([ev]) => ev))]
    const good = bin && fs.existsSync(bin) && events.includes('UserPromptSubmit') && events.includes('PreToolUse')
    console.log(`  ${ok(good)} ${where}: ${events.join(' + ')} ${dim(file)}`)
    if (bin && !fs.existsSync(bin)) console.log(red(`    hook script missing: ${bin}. Run "agent-ctrlz install${agent === 'codex' ? ' codex' : ''}" again.`))
    if (good && agent === 'codex') console.log(dim('    Codex runs them only after you trust them in /hooks'))
  }
  }
  if (pluginInstalled()) { any = true; console.log(bold('\nClaude Code plugin') + `\n  ${green('✓')} agent-ctrlz plugin installed ${dim('(its hooks step aside if the ones above are also installed)')}`) }
  if (!any) console.log(yellow('\n  Not installed. Run "agent-ctrlz install" (Claude Code) or "agent-ctrlz install codex".'))
  const root = projectRoot(process.cwd())
  const st = store(root)
  const log = readLog(st)
  console.log(bold('\nThis project') + dim(`  ${root}`))
  if (!log.length) console.log(dim('  no snapshots yet: start a Claude Code or Codex session here and send a prompt'))
  else console.log(`  ${log.length} snapshots, last ${ago(log[log.length - 1].time)}, ${fmtBytes(dirSize(st.dir))} on disk`)
  const trash = listTrash()
  console.log(bold('\nSaved before shell deletes') + `  ${trash.length} ${dim('(' + fmtBytes(dirSize(path.join(BASE, 'trash'))) + ')')}`)
  const asked = fs.existsSync(path.join(BASE, 'asked.jsonl')) ? fs.readFileSync(path.join(BASE, 'asked.jsonl'), 'utf8').split('\n').filter(Boolean) : []
  if (asked.length) {
    const last = readJSONLine(asked[asked.length - 1])
    console.log(bold('Asked you first') + `  ${asked.length} times, last ${ago(last.time)}: ${dim(short(last.command, 60))}`)
  }
  const errFile = path.join(BASE, 'errors.log')
  const errs = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8').split('\n').filter((l) => /^\d{4}-/.test(l)) : []
  console.log(bold('Hook errors') + `  ${errs.length ? yellow(errs.length + ' (see ' + errFile + ')') : green('none')}`)
  if (errs.length) console.log(dim('  last: ' + short(errs[errs.length - 1], 120)))
}

function readJSONLine(l) { try { return JSON.parse(l) } catch { return {} } }

function cmdGc(args) {
  const i = args.indexOf('--days')
  const days = i >= 0 ? Number(args[i + 1]) : KEEP_DAYS
  if (!(days >= 0)) die('--days needs a number')
  const root = projectRoot(process.cwd())
  const r = gc(unsafeRoot(root) ? null : root, days)
  console.log(`Removed ${r.snaps} snapshots of this project, ${r.trash} saved deletes and ${r.dbs} database snapshots older than ${days} days.`)
}

function help() {
  console.log(`${bold('agent-ctrlz')} ${VERSION}: undo for coding agents, including what they delete through the shell

  ${bold('agent-ctrlz install')} [codex] [--project]  add hooks to Claude Code, or to Codex (user settings, or this project's)
  ${bold('agent-ctrlz list')} [--all]          snapshots of this project + copies saved before shell deletes
  ${bold('agent-ctrlz list --json')}           the same for agents and scripts, with what you were asked
  ${bold('agent-ctrlz undo')}                  go back to the last snapshot that differs from your files now
  ${bold('agent-ctrlz undo --turn')}           go back to the start of the agent's last turn
  ${bold('agent-ctrlz undo --to')} <n>         go back to snapshot n from "list"
  ${bold('agent-ctrlz undo --only')} <paths>  bring back only these files or folders, keep every other change
  ${bold('agent-ctrlz redo')}                  cancel the last undo
  ${bold('agent-ctrlz diff')} [--to n] [-p]    what changed since a snapshot
  ${bold('agent-ctrlz restore')} [id] [--force] put back files saved before an rm/mv/git clean (also outside the project)
  ${bold('agent-ctrlz restore-db')} [id] [--to url] put a database back to its snapshot (taken before supabase db reset, drizzle push --force, DROP …)
  ${bold('agent-ctrlz snap')} [label]          take a snapshot by hand
  ${bold('agent-ctrlz status')}                are the hooks working? disk use, errors
  ${bold('agent-ctrlz gc')} [--days n]         remove snapshots and saved deletes older than n days (default ${KEEP_DAYS}, also runs daily)
  ${bold('agent-ctrlz uninstall')} [codex] [--project]

  undo and redo show what will change and ask before applying. --yes skips the question, --dry-run only shows.`)
}

// ---------- main ----------

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2)
  try {
    switch (cmd) {
      case 'hook':
        // the plugin's hooks step aside when hooks from "agent-ctrlz install" are also there, so nothing runs twice
        if (args.includes('--plugin') && ['user', 'project'].some((w) => hookedIn(settingsPath(w === 'project' ? ['--project'] : [], 'claude')))) break
        hook(args[0], args.includes('--codex') ? 'codex' : 'claude'); break
      case 'install': cmdInstall(args); break
      case 'uninstall': cmdUninstall(args); break
      case 'list': case 'ls': case 'log': cmdList(args); break
      case 'undo': cmdUndo(args); break
      case 'redo': cmdRedo(args); break
      case 'diff': cmdDiff(args); break
      case 'restore': cmdRestore(args); break
      case 'restore-db': cmdRestoreDb(args); break
      case 'snap': cmdSnap(args); break
      case 'status': case 'doctor': cmdStatus(); break
      case 'gc': cmdGc(args); break
      case '-v': case '--version': console.log(VERSION); break
      default: help()
    }
  } catch (e) {
    die(e.message || String(e))
  }
}
