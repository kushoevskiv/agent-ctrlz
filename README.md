# agent-ctrlz

[![npm](https://img.shields.io/npm/v/agent-ctrlz)](https://www.npmjs.com/package/agent-ctrlz) [![license](https://img.shields.io/github/license/kushoevskiv/agent-ctrlz)](LICENSE) ![Claude Code](https://img.shields.io/badge/works%20with-Claude%20Code-d97757) ![Codex](https://img.shields.io/badge/works%20with-Codex-111111)

Undo for coding agents (Claude Code and Codex), including what they delete through the shell.

**Everything the agent does is either reversible, or you are asked first.**

![Claude Code deletes src and a git-ignored .env and says the .env is "gone for good"; one agent-ctrlz undo brings everything back](https://raw.githubusercontent.com/kushoevskiv/agent-ctrlz/main/demo/demo.gif)

<sub>A real run: Claude Code 2.1 with <code>claude -p</code>, agent-ctrlz 0.2. The agent's own words are quoted as it wrote them. Replayed from the captured output by <a href="https://github.com/kushoevskiv/agent-ctrlz/blob/main/demo/demo.html">demo/demo.html</a>.</sub>

Claude Code's `/rewind` (alias `/undo`) restores files the agent changed with its edit tools, plus later Bash changes to a file the agent had already edited with those tools. Its [documentation](https://code.claude.com/docs/en/checkpointing) is explicit about the rest: "A file that only Bash commands changed isn't tracked and stays as it is." A `.env` the agent never opened, a folder removed with `rm -rf`, work wiped by `git reset --hard`: those are exactly the changes that hurt.

agent-ctrlz hooks into the agent and takes a snapshot of your project before every prompt and before every shell command or file edit. When a shell command is about to delete or overwrite something, it copies those paths aside first, including git-ignored files like `.env` and paths outside the project. It does not block the agent: the command runs, and you can undo it.

The one exception is a command it cannot make reversible: `rm -rf ~/`, a delete through a variable it cannot see (`rm -rf "$BUILD_DIR/"`, the pattern behind several home-folder wipes), a folder over the copy limit, or a database reset. Then Claude Code shows you the reason and asks before it runs, even if you allowed Bash commands up front:

```
 Hook PreToolUse:Bash requires confirmation for this command:
 agent-ctrlz cannot undo this command: it deletes "$NOPE_UNSET/zzz", which
 agent-ctrlz cannot resolve before it runs. Allow it only if you are sure.
 Do you want to proceed?
 ❯ 1. Yes  2. No
```

```
$ npx agent-ctrlz install
$ claude
> clean up the repo
  ● Bash(rm -rf src .env)
$ agent-ctrlz undo
Back to prompt 12s ago: clean up the repo
  + restored src/payments.js
  + restored src/util.js
  + restored .env (saved before: rm -rf src .env)

Apply this undo? [y/N] y
Done.
```

Longer write-up: [Claude Code's /rewind doesn't track Bash. Here's what that misses.](https://dev.to/kushoevskiv/claude-codes-rewind-doesnt-track-bash-heres-what-that-misses-3898)

## Install

**As a Claude Code plugin**, from inside Claude Code:

```
/plugin install agent-ctrlz --marketplace kushoevskiv/agent-ctrlz
```

On Claude Code older than 2.1.275: `/plugin marketplace add kushoevskiv/agent-ctrlz`, then `/plugin install agent-ctrlz@agent-ctrlz`. The plugin adds the hooks; for `undo`, `list` and the other commands use `npx agent-ctrlz <command>` (or install the CLI below). If you also ran `agent-ctrlz install`, the plugin's hooks step aside so nothing runs twice.

**Or with the CLI** (Claude Code and Codex):

```
npm install -g agent-ctrlz     # or use npx agent-ctrlz <command> each time
agent-ctrlz install            # Claude Code: adds the hooks to ~/.claude/settings.json
agent-ctrlz install codex      # Codex: adds the hooks to ~/.codex/hooks.json
agent-ctrlz status             # check that they are active
```

Start a new session afterwards. **Codex** skips new hooks until you trust them: start `codex`, type `/hooks` and trust the two agent-ctrlz hooks. `agent-ctrlz uninstall [codex]` removes the hooks and leaves your other settings alone.

### Codex

Codex sends the same hook events, so snapshots, copies before deletes, database dumps and `undo` work the same way, including edits made with its `apply_patch` tool. One difference: Codex does not support "ask" from a hook yet (it would run the command anyway). So for the few commands agent-ctrlz cannot make reversible, Codex is **blocked** with the reason instead, and the agent tells you; if you are sure, run it yourself.

In our tests Codex's own guard refused `rm -rf src .env`, and the agent then did the same delete with `python3 -c 'shutil.rmtree(…)'`. agent-ctrlz copies git-ignored files like `.env` before a delete written inside a script, so one undo still brought everything back.

### Undo from the chat (paid skill)

The CLI is free and stays free. If you want your agent to drive it from the chat (bring back only the files you name and keep the rest, take named checkpoints before risky work, report what a session deleted, and protect agents without hooks such as Cursor or Copilot), there is a skill on Agensi: [Undo AI Agent Changes](https://www.agensi.io/skills/undo-ai-agent-changes-restore-deleted-files-env). Buying it supports this project.

## What it covers

| Lost by the agent | `/rewind` in Claude Code | agent-ctrlz |
|---|---|---|
| File changed with Edit / Write | ✅ | ✅ |
| File the agent edited earlier, then changed by a shell command | ✅ (per docs) | ✅ snapshot |
| File only a shell command touched (deleted, moved, overwritten) | ❌ (not tracked, per docs) | ✅ snapshot |
| Uncommitted work wiped by `git reset --hard` / `git clean` | ⚠️ only files the agent had edited | ✅ snapshot |
| Git-ignored file deleted (`.env`, local config) | ❌ | ✅ copied before the command |
| Files outside the project (`rm -rf ~/something`) | ❌ | ✅ copied before the command (500 MB limit) |
| Home folder, system folder, or anything over the limit | ❌ | ⚠️ you are asked first, with the reason |
| `rm -rf "$VAR/"`, `rm -rf $(…)`: targets unknown until it runs | ❌ | ⚠️ you are asked first |
| Local Postgres reset or dropped (`supabase db reset`, `drizzle-kit push --force`, `prisma migrate reset`, `psql … DROP TABLE`) | ❌ | ✅ `pg_dump` snapshot first, `agent-ctrlz restore-db` |
| The same on a remote database (Supabase cloud, Neon, RDS) | ❌ | ⚠️ snapshot first, and you are asked: a restore would lose writes made after it |
| SQLite (`sqlite3 app.db "DROP TABLE …"`) | ❌ | ✅ the file is copied first |
| MySQL, `docker volume rm`, `docker compose down -v`, `rails db:drop` | ❌ | ⚠️ you are asked first |
| `rm -rf node_modules`, `.venv`, `.next` | ❌ | not copied (a package manager recreates them), never asked |
| Edits made by a subagent | ⚠️ only files the main agent had already edited ([per docs](https://code.claude.com/docs/en/checkpointing)) | ✅ the subagent's tools go through the same hooks (tested with a Task subagent in Claude Code 2.1.337) |
| A file behind a symlink that points outside the project (dotfile managers) | ❌ skipped (per docs) | ✅ the real file is copied before the write; `undo` writes it back and the link stays |
| A symlink in the project replaced by a file (`sed -i` does this) | ❌ skipped (per docs) | ✅ the link comes back |
| A hard-linked file | ❌ skipped (per docs) | ⚠️ the project's copy comes back as a separate file; other links to it keep the change (`node_modules`, where pnpm hard-links, is never saved anyway) |

## Databases

Before a command that destroys database data, agent-ctrlz finds the database URL the way the command itself would: a URL on the command line, a `$VARIABLE` in it, `env("…")` in the Prisma schema or config, `process.env.…` in `drizzle.config.*`, `supabase/config.toml` for a local Supabase, then `.env.local`, `.env.development` and `.env`. It runs `pg_dump` (2 minute limit) and lets the command run only if the dump worked.

```
$ agent-ctrlz restore-db
Database snapshot 20261205T200022-798e 8s ago, taken before: psql "$DATABASE_URL" -c "DROP TABLE users"
  restore into postgresql://app@localhost:55499/shop: tables in the snapshot are dropped and recreated with the data from then

Restore this database? [y/N] y
Done. The database is back to the snapshot.
```

The restore runs in one transaction: if anything fails, the database is left as it was. Dumps are stored with owner-only permissions in `~/.agent-ctrlz/db/` and removed after 7 days like everything else. No `pg_dump` installed, a URL it cannot find, or `supabase db reset --linked` (no password): you are asked, with the reason.

Tested end to end against PostgreSQL 18: a real Claude Code session dropped a `users` table, `restore-db` brought back the rows and the id sequence.

## Commands

```
agent-ctrlz install [--project]     add the hooks to Claude Code (user settings, or this project's)
agent-ctrlz list [--all]            snapshots of this project + copies saved before shell deletes
agent-ctrlz list --json             the same as JSON, for agents and scripts
agent-ctrlz undo                    go back to the last snapshot that differs from your files now
agent-ctrlz undo --turn             go back to the start of the agent's last turn
agent-ctrlz undo --to <n>           go back to snapshot n from "list"
agent-ctrlz undo --only <paths>     bring back only these files or folders, keep every other change
agent-ctrlz redo                    cancel the last undo
agent-ctrlz diff [--to <n>] [-p]    what changed since a snapshot
agent-ctrlz restore [id] [--force]  put back files saved before an rm / mv / git clean
agent-ctrlz restore-db [id] [--to url]  put a database back to the snapshot taken before a reset / DROP
agent-ctrlz snap [label]            take a snapshot by hand
agent-ctrlz status                  are the hooks working? snapshots, disk use, errors
agent-ctrlz gc [--days n]           remove snapshots and saved deletes older than n days
agent-ctrlz uninstall [--project]
```

`undo --only` is for "keep the fix, bring back the tests": it picks the newest snapshot where those paths differ from now and leaves every other file as it is, including git-ignored files inside a deleted folder (`undo --only src/.env`).

`undo` and `redo` show what will change and ask before applying (`--yes` skips the question, `--dry-run` only shows). Every undo first snapshots the current state, so an undo can always be undone. Snapshots and saved deletes older than 7 days are removed once a day; the newest snapshot of a project is always kept.

## How it works

- **Snapshots** go to a separate git repository in `~/.agent-ctrlz/projects/<id>/`. Your own `.git`, branches, index and history are never touched. Untracked files are included, your `.gitignore` is respected, `node_modules`, `.venv`, `.next` and files over 10 MB are skipped. Unchanged states are not stored twice.
- **Shell commands** are parsed before they run. `rm`, `mv`, `cp`/`install` over an existing file, `> file`, `truncate`, `dd of=`, `sed -i`, `find -delete`, `rsync --delete`, `git clean`, `git reset --hard`, `git checkout -- .`, `git restore` and `git stash` are recognized, through `cd`, `&&`, `sudo` and globs. Targets that the snapshot cannot hold (ignored files, whole directories, paths outside the project) are copied to `~/.agent-ctrlz/trash/` first, up to 500 MB per command.
- **Asking** uses Claude Code's own permission prompt (`permissionDecision: "ask"`). Every time it asks is logged to `~/.agent-ctrlz/asked.jsonl`. Turn it off with `AGENT_CTRLZ_GUARD=0`.
- **Hooks never fail the agent.** Any error is written to `~/.agent-ctrlz/errors.log` and the command runs normally. A hook takes about 60 ms on a 200-file project.

Settings via environment variables: `AGENT_CTRLZ_GUARD` (1), `AGENT_CTRLZ_KEEP_DAYS` (7), `AGENT_CTRLZ_DUMP_TIMEOUT_S` (120), `AGENT_CTRLZ_HOME`, `AGENT_CTRLZ_MAX_FILE_MB` (10), `AGENT_CTRLZ_MAX_TRASH_MB` (500), `AGENT_CTRLZ_MAX_FILES` (50000).

## Limits

- Claude Code and Codex CLI. Codex was tested with `codex exec` (0.174) and hook trust bypassed for the test; the `/hooks` trust step itself is Codex's own.
- Command parsing is best effort. A delete written in a one-liner (`python3 -c "shutil.rmtree(…)"`, `node -e "fs.rmSync(…)"`) also copies the project's git-ignored files first. A delete hidden inside a script file (`python cleanup.py`) is caught by the project snapshot, but not for git-ignored files or paths outside the project.
- Snapshots are local and are not a backup of your disk. They do not protect against a command that deletes `~/.agent-ctrlz` itself.
- Asking was tested in normal and `--allowedTools` sessions and in `claude -p` (where it blocks, since nobody can answer). It was not tested with `--dangerously-skip-permissions`.
- `install --project` puts the hooks in `.claude/settings.json`, so Claude Code asks you to trust the folder the first time. The default user-level install does not.
- Database snapshots are Postgres only and need the Postgres client tools (`pg_dump`, `pg_restore`). A `pg_dump` older than the server refuses to dump; you are asked in that case.
- Linux and macOS. Needs Node 22+ and git.

## License

MIT
