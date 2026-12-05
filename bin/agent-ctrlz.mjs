#!/usr/bin/env node
// agent-ctrlz: undo for coding agents, including what they delete through the shell.
// Zero dependencies. Needs Node >= 22 and git.

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '0.2.0'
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
  return { snaps, trash }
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
    for (const [re, what] of DB_PATTERNS) if (re.test(line)) { db.push(what); break }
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

const DB_PATTERNS = [
  [/\bsupabase\s+db\s+reset\b/, 'supabase db reset wipes the database'],
  [/\bdrizzle-kit\s+push\b.*--force\b/, 'drizzle-kit push --force accepts every data-loss statement'],
  [/\bprisma\s+migrate\s+reset\b/, 'prisma migrate reset drops the database'],
  [/\bprisma\s+db\s+push\b.*--(force-reset|accept-data-loss)\b/, 'prisma db push --force-reset / --accept-data-loss drops data'],
  [/\b(psql|mysql|mariadb|sqlite3|pgcli|prisma\s+db\s+execute|supabase)\b.*\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i, 'SQL DROP / TRUNCATE'],
  [/\b(dropdb|dropuser)\b/, 'dropdb deletes a database'],
  [/\bdocker\s+volume\s+(rm|prune)\b/, 'docker volume rm deletes the data in the volume'],
  [/\bdocker[\s-]compose\b.*\bdown\b.*(\s-v\b|--volumes)/, 'docker compose down -v deletes the volumes'],
  [/\brails\s+db:(drop|reset|schema:load)\b/, 'rails db:drop / reset'],
  [/\bmanage\.py\s+(flush|reset_db)\b/, 'manage.py flush deletes all rows'],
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
  for (const d of t.db) why.push(`${d}, and agent-ctrlz does not snapshot databases yet`)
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

function trashCopy({ paths, reasons, cmd, cwd, session, root }) {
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
      items.push({ path: p, copied: true, bytes, type: fs.lstatSync(p).isDirectory() ? 'dir' : 'file' })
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

function hook(kind) {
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
        const why = GUARD ? irreversible(t, root) : []
        if (t.paths.length) trashCopy({ ...t, paths: t.paths.filter((p) => !why.some((w) => w.startsWith(`${p} is `))), cmd, cwd, session, root })
        if (why.length) {
          // the one case where we step in: let the user decide, with the reason in front of them
          const reason = `agent-ctrlz cannot undo this command: ${why.join('; ')}. Allow it only if you are sure.`
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } }))
          appendGuard({ time: new Date().toISOString(), cwd, command: cmd, why, session })
        }
      } else if (root) {
        snapshot(root, { event: tool.toLowerCase(), label: `${tool} ${ti.file_path || ti.notebook_path || ''}`, session })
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

function restoreTo(st, target, current, dry) {
  // what will change in the working tree when going from `current` to `target`
  const diff = changes(st, current, target)
  if (dry) return diff
  for (const d of diff) if (d.status === 'D') { try { fs.rmSync(path.join(st.root, d.file), { force: true }) } catch {} }
  git(st, ['read-tree', target])
  const files = diff.filter((d) => d.status !== 'D').map((d) => d.file)
  if (files.length) git(st, ['checkout-index', '-f', '-z', '--stdin'], { input: files.join('\0') })
  return diff
}

function printDiff(diff, verb = '') {
  const mark = { A: green('+ restored'), M: yellow('~ reverted'), D: red('- removed ') }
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
}

function pickTarget(st, log, current, args) {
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
    die('no earlier turn to go back to')
  }
  const curTree = treeOf(st, current)
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.commit !== current && e.tree !== curTree && e.event !== 'before-undo') return e
  }
  die('nothing to undo: every snapshot matches the current files')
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
  const target = pickTarget(st, log, current, args)
  // plan first: files from the snapshot, plus copies taken before shell deletes since then
  const diff = restoreTo(st, target.commit, current, true)
  const fromTrash = [], outside = []
  for (const t of listTrash().filter((t) => t.time >= target.time)) {
    for (const x of t.items.filter((i) => i.copied)) {
      const rel = path.relative(st.root, x.path)
      if (rel.startsWith('..') || path.isAbsolute(rel)) { outside.push({ id: t.id, path: x.path }); continue }
      if (fs.existsSync(x.path) || fromTrash.some((f) => f.path === x.path)) continue
      // a folder the snapshot already brings back is only merged in, to add what git ignored (like src/.env)
      const merge = diff.some((d) => d.file === rel || d.file.startsWith(rel + '/'))
      fromTrash.push({ ...x, rel, id: t.id, command: t.command, merge })
    }
  }
  console.log(`Back to ${bold(target.event)} ${dim(ago(target.time))}: ${short(target.label, 70)}`)
  if (diff.length || !fromTrash.some((f) => !f.merge)) printDiff(diff)
  for (const f of fromTrash.filter((f) => !f.merge)) console.log(`  ${green('+ restored')} ${f.rel}${f.type === 'dir' ? '/' : ''} ${dim('(saved before: ' + short(f.command, 40) + ')')}`)
  for (const o of outside) console.log(yellow(`  outside this project: ${o.path}`) + dim(`  → agent-ctrlz restore ${o.id}`))
  if (dry || (!diff.length && !fromTrash.length)) return
  if (!confirm('Apply this undo?', args)) { console.log(dim('Nothing changed.')); return }
  restoreTo(st, target.commit, current, false)
  for (const f of fromTrash) {
    fs.mkdirSync(path.dirname(f.path), { recursive: true })
    fs.cpSync(path.join(BASE, 'trash', f.id, 'files', f.path), f.path, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, force: false, errorOnExist: false })
  }
  appendLog(st, { commit: current, tree: treeOf(st, current), time: new Date().toISOString(), event: 'undo', label: `undo to ${target.commit.slice(0, 8)}`, from: current, to: target.commit })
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
  const mark = { A: green('+ added   '), M: yellow('~ modified'), D: red('- deleted ') }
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

function settingsPath(args) {
  return args.includes('--project') ? path.join(process.cwd(), '.claude', 'settings.json') : path.join(HOME, '.claude', 'settings.json')
}

function selfCopy() {
  const bin = path.join(BASE, 'bin', 'agent-ctrlz.mjs')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.copyFileSync(fileURLToPath(import.meta.url), bin)
  return bin
}

function cmdInstall(args) {
  const agent = args.find((a) => !a.startsWith('-')) || 'claude'
  if (agent !== 'claude') die(`only "claude" (Claude Code) is supported in v${VERSION}. Codex support is planned.`)
  const file = settingsPath(args)
  const settings = readJSON(file, {})
  const bin = selfCopy()
  const run = (k) => `"${process.execPath}" "${bin}" hook ${k}`
  settings.hooks ||= {}
  const strip = (arr) => (arr || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !String(h.command || '').includes(HOOK_MARK)) })).filter((g) => g.hooks.length)
  settings.hooks.UserPromptSubmit = [...strip(settings.hooks.UserPromptSubmit), { hooks: [{ type: 'command', command: run('prompt'), timeout: 30 }] }]
  settings.hooks.PreToolUse = [...strip(settings.hooks.PreToolUse), { matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: run('pre'), timeout: 30 }] }]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.agent-ctrlz.bak')
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  console.log(green('Installed') + ` for Claude Code in ${file}`)
  console.log(dim(`Hooks run ${bin}. Snapshots go to ${BASE}.`))
  console.log(`Start a new Claude Code session, then use ${bold('agent-ctrlz list')} / ${bold('undo')} in your project.`)
}

function cmdUninstall(args) {
  const file = settingsPath(args)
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
  console.log(bold('\nClaude Code hooks'))
  let any = false
  for (const [where, file] of [['user', path.join(HOME, '.claude', 'settings.json')], ['project', path.join(process.cwd(), '.claude', 'settings.json')]]) {
    const st = readJSON(file, null)
    const cmds = Object.entries(st?.hooks || {}).flatMap(([ev, gs]) => gs.flatMap((g) => (g.hooks || []).map((h) => [ev, String(h.command || '')]))).filter(([, c]) => c.includes(HOOK_MARK))
    if (!cmds.length) { console.log(`  ${dim('-')} ${where}: ${dim('not installed')} ${dim(file)}`); continue }
    any = true
    const bin = cmds[0][1].match(/"([^"]+agent-ctrlz\.mjs)"/)?.[1]
    const events = [...new Set(cmds.map(([ev]) => ev))]
    const good = bin && fs.existsSync(bin) && events.includes('UserPromptSubmit') && events.includes('PreToolUse')
    console.log(`  ${ok(good)} ${where}: ${events.join(' + ')} ${dim(file)}`)
    if (bin && !fs.existsSync(bin)) console.log(red(`    hook script missing: ${bin}. Run "agent-ctrlz install" again.`))
  }
  if (!any) console.log(yellow('  Not installed. Run "agent-ctrlz install".'))
  const root = projectRoot(process.cwd())
  const st = store(root)
  const log = readLog(st)
  console.log(bold('\nThis project') + dim(`  ${root}`))
  if (!log.length) console.log(dim('  no snapshots yet: start a Claude Code session here and send a prompt'))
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
  console.log(`Removed ${r.snaps} snapshots of this project and ${r.trash} saved deletes older than ${days} days.`)
}

function help() {
  console.log(`${bold('agent-ctrlz')} ${VERSION}: undo for coding agents, including what they delete through the shell

  ${bold('agent-ctrlz install')} [--project]   add hooks to Claude Code (user settings, or this project's)
  ${bold('agent-ctrlz list')} [--all]          snapshots of this project + copies saved before shell deletes
  ${bold('agent-ctrlz undo')}                  go back to the last snapshot that differs from your files now
  ${bold('agent-ctrlz undo --turn')}           go back to the start of the agent's last turn
  ${bold('agent-ctrlz undo --to')} <n>         go back to snapshot n from "list"
  ${bold('agent-ctrlz redo')}                  cancel the last undo
  ${bold('agent-ctrlz diff')} [--to n] [-p]    what changed since a snapshot
  ${bold('agent-ctrlz restore')} [id] [--force] put back files saved before an rm/mv/git clean (also outside the project)
  ${bold('agent-ctrlz snap')} [label]          take a snapshot by hand
  ${bold('agent-ctrlz status')}                are the hooks working? disk use, errors
  ${bold('agent-ctrlz gc')} [--days n]         remove snapshots and saved deletes older than n days (default ${KEEP_DAYS}, also runs daily)
  ${bold('agent-ctrlz uninstall')} [--project]

  undo and redo show what will change and ask before applying. --yes skips the question, --dry-run only shows.`)
}

// ---------- main ----------

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2)
  try {
    switch (cmd) {
      case 'hook': hook(args[0]); break
      case 'install': cmdInstall(args); break
      case 'uninstall': cmdUninstall(args); break
      case 'list': case 'ls': case 'log': cmdList(args); break
      case 'undo': cmdUndo(args); break
      case 'redo': cmdRedo(args); break
      case 'diff': cmdDiff(args); break
      case 'restore': cmdRestore(args); break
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
