# AGENTS.md

agent-ctrlz is an undo tool for coding agents. People rely on it when something has already gone wrong, so a change that loses a file is worse than any missing feature.

## Commands

- Run all tests: `npm test` (takes about 10 seconds, needs Node 22+ and git)
- Run one test: `node --test --test-name-pattern="<part of the name>" test/`
- Try the CLI without touching your real snapshots: `AGENT_CTRLZ_HOME=$(mktemp -d) node cli/agent-ctrlz.mjs <command>`

There is nothing to install and no build step.

## Layout

- `cli/agent-ctrlz.mjs`: the whole tool (command parser, snapshots, hooks, CLI)
- `test/agent-ctrlz.test.mjs`: all tests, each in its own temporary folder
- `hooks/hooks.json`, `.claude-plugin/`: the Claude Code plugin
- `demo/`, `media/`: recordings and launch material. Don't edit these.

## Rules

- **No dependencies.** Use Node's standard library and the `git` command only. (`pg_dump` and `pg_restore` are called only for database snapshots.)
- **A hook must never break the agent.** On any error, write to `errors.log`, exit 0 and let the command run. Print nothing unless the hook is asking or blocking.
- **Never touch the user's own git data.** Snapshots live in a separate repository under `~/.agent-ctrlz/`. Don't write to the project's `.git`, index, branches or history.
- **If a command can't be made reversible, ask. Don't guess.** Codex can't ask from a hook, so there the command is blocked with the reason.
- **Every undo stays undoable.** Snapshot the current state before changing any file.

## Testing

- Every bug fix starts with a test that fails without the fix.
- Run destructive commands only inside the temporary folder from `setup()` in the test file. Never run them on real paths, not even to try something out.
- Run `npm test` before you say a change is done, and report failures as they are.

## Docs and releases

- When behaviour changes, update the README table and "Limits" in the same change. Claim only what a test or a real run has shown.
- Don't bump the version, publish to npm or push unless you are asked to.
- The version is written in four places that must match: `package.json`, `VERSION` in `cli/agent-ctrlz.mjs`, `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.
