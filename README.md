# agent-ctrlz

Undo for coding agents, including what they delete through the shell.

![Claude Code deletes src and a git-ignored .env and says the .env is "gone for good"; one agent-ctrlz undo brings everything back](demo/demo.gif)

<sub>A real run: Claude Code 2.1 with <code>claude -p</code>. The agent's own words are quoted as it wrote them. Replayed from the captured output by <a href="demo/demo.html">demo/demo.html</a>.</sub>

Claude Code's `/rewind` restores files the agent changed with its edit tools. Its [documentation](https://code.claude.com/docs/en/checkpointing) says what it does not cover: files changed by Bash commands (`rm`, `mv`, `git reset --hard`, scripts) are not tracked. Those are exactly the changes that hurt.

agent-ctrlz hooks into the agent and takes a snapshot of your project before every prompt and before every shell command or file edit. When a shell command is about to delete or overwrite something, it copies those paths aside first, including git-ignored files like `.env` and paths outside the project. It never blocks the agent.

```
$ npx github:kushoevskiv/agent-ctrlz install
$ claude
> clean up the repo
  ● Bash(rm -rf src .env)
$ agent-ctrlz undo
Going back to prompt 12s ago: clean up the repo
  + restored src/payments.js
  + restored src/util.js
  + restored .env (saved before: rm -rf src .env)
```

## What it covers

| Lost by the agent | `/rewind` in Claude Code | agent-ctrlz |
|---|---|---|
| File changed with Edit / Write | ✅ | ✅ |
| File deleted or changed by a shell command in the project | ❌ (not tracked, per docs) | ✅ snapshot |
| Uncommitted work wiped by `git reset --hard` / `git clean` | ❌ | ✅ snapshot |
| Git-ignored file deleted (`.env`, local config) | ❌ | ✅ copied before the command |
| Files outside the project (`rm -rf ~/something`) | ❌ | ✅ copied before the command (size limit) |
| Database dropped or reset | ❌ | ❌ planned for v0.2 (`pg_dump` before `supabase db reset`, `prisma migrate reset`, `DROP`) |

## Commands

```
agent-ctrlz install [--project]     add the hooks to Claude Code (user settings, or this project's)
agent-ctrlz list [--all]            snapshots of this project + copies saved before shell deletes
agent-ctrlz undo                    go back to the last snapshot that differs from your files now
agent-ctrlz undo --turn             go back to the start of the agent's last turn
agent-ctrlz undo --to <n>           go back to snapshot n from "list"
agent-ctrlz redo                    cancel the last undo
agent-ctrlz diff [--to <n>] [-p]    what changed since a snapshot
agent-ctrlz restore [id] [--force]  put back files saved before an rm / mv / git clean
agent-ctrlz snap [label]            take a snapshot by hand
agent-ctrlz uninstall [--project]
```

`undo` and `redo` accept `--dry-run`. Every undo first snapshots the current state, so an undo can always be undone.

## How it works

- **Snapshots** go to a separate git repository in `~/.agent-ctrlz/projects/<id>/`. Your own `.git`, branches, index and history are never touched. Untracked files are included, your `.gitignore` is respected, `node_modules`, `.venv`, `.next` and files over 10 MB are skipped. Unchanged states are not stored twice.
- **Shell commands** are parsed before they run. `rm`, `mv`, `cp`/`install` over an existing file, `> file`, `truncate`, `dd of=`, `sed -i`, `find -delete`, `rsync --delete`, `git clean`, `git reset --hard`, `git checkout -- .`, `git restore` and `git stash` are recognized, through `cd`, `&&`, `sudo` and globs. Targets that the snapshot cannot hold (ignored files, whole directories, paths outside the project) are copied to `~/.agent-ctrlz/trash/` first, up to 500 MB per command.
- **Hooks never fail the agent.** Any error is written to `~/.agent-ctrlz/errors.log` and the command runs normally. A hook takes about 60 ms on a 200-file project.

Settings via environment variables: `AGENT_CTRLZ_HOME`, `AGENT_CTRLZ_MAX_FILE_MB` (10), `AGENT_CTRLZ_MAX_TRASH_MB` (500), `AGENT_CTRLZ_MAX_FILES` (50000).

## Limits

- Claude Code only for now. Codex CLI support is planned; it is not claimed until it is tested.
- Command parsing is best effort. A deletion hidden inside a script (`python cleanup.py`) is caught by the project snapshot, but not for git-ignored files or paths outside the project.
- Snapshots are local and are not a backup of your disk. They do not protect against a command that deletes `~/.agent-ctrlz` itself.
- Linux and macOS. Needs Node 22+ and git.

## License

MIT
