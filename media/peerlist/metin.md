# agent-ctrlz · Peerlist Launch (7 Ara 2026)

## Project name
agent-ctrlz

## Tagline
Ctrl+Z for your coding agent, even after rm -rf

## Links
- Project URL: https://github.com/kushoevskiv/agent-ctrlz
- npm: https://www.npmjs.com/package/agent-ctrlz

## Categories
Developer Tools, Open Source, AI

## Description

Claude Code's /rewind only restores files the agent changed with its edit tools. Its own docs say files changed by Bash commands are not tracked, and in auto mode the agent edits through Bash all the time.

agent-ctrlz is a small hook that takes a snapshot of your project before every prompt and every shell command, in a separate git repo (your own .git is never touched).

- One undo brings back what the agent deleted or rewrote: sed -i edits, rm -rf, uncommitted work lost to git reset --hard.
- Git-ignored files like .env and paths outside the project are copied before a delete.
- Before supabase db reset, drizzle-kit push --force or DROP TABLE, it runs pg_dump first. Restore is one command.
- It never blocks the agent. Only when a command can't be made reversible (your home folder, a delete through a variable it can't see, a remote database) does Claude Code ask you first, with the reason.

Works with Claude Code and Codex: npx agent-ctrlz install (or install codex). Free, MIT, Linux and macOS.

## Media order
1. peerlist-video.mp4 (19 s, real run)
2. peerlist-1.png (hero)
3. peerlist-2.png (reversible or asked)
4. peerlist-3.png (what /rewind misses)
(peerlist-4.png database: spare, if the gallery allows 5)

## Maker's first comment

Hi Peerlist 👋

I built this after reading a Claude Code issue where /rewind said it had restored everything, but every change made through sed and heredocs was still on disk. The person only noticed later, after building on top of code they thought was gone.

So agent-ctrlz snapshots before every shell command, not just before edits. The part I spent the most time on is the one rule: everything the agent does should be reversible, or you are asked first. Your home folder, `rm -rf "$VAR/"` and remote databases can't be copied cheaply, so those are the only times it steps in.

Tested in real Claude Code sessions: a deleted src and .env came back with one undo, and a dropped Postgres table came back with restore-db.

Codex works too. Fun fact from testing: when Codex's own guard refused rm -rf, the agent deleted the same files with python3 -c 'shutil.rmtree(...)'. agent-ctrlz copies .env before deletes written inside scripts, so undo still brought everything back.

It's a few days old, so I'd love to hear what breaks. What's the worst thing an agent has deleted on you?
