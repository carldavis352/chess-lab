# AGENTS.md

Instructions for any AI agent working in this repository. People: see `CONTRIBUTING.md`.

## What this is

Chess Lab reviews chess games with Stockfish and a small AI coach, on the user's own computer. `server/` (Express) owns files and engines, `client/` (Angular) is the web app, `mcp/` gives AI apps the same API. The design is in `docs/architecture.md`.

## Commands

```sh
npm install
npm run build
npm run typecheck
npm test               # no real engine, AI or network
npm run docs:check
npm run check:private  # personal-data check (see below)
```

Root scripts in `scripts/` and `test/` run directly in Node 24 (type stripping): erasable TypeScript only, imports with the `.ts` extension.

## Never touch a live copy

Use port 8961 and the settings in `data/dev` (`npm run dev` does), or `npm run demo`. The product's port is 8960, and the user may be running it. Never test with the user's own games or settings file.

## Privacy (hard rule)

This repository is public. Nothing personal may appear in tracked files, file names, commit messages, branch names, pull requests or release notes: no IP addresses, host or device names, people's names, private project names, email addresses or local paths.

- Tests, demo games and pictures use invented names (`Robin Vale`, `Kit Harlow`) and documentation addresses (`100.64.0.10`, `example.com`).
- Private context lives in gitignored files (`CLAUDE.local.md`, `AGENTS.local.md`). Read them if present; never copy from them.
- Run `npm run check:private` before every commit, and `node scripts/check-private.ts --stdin < body.md` on a pull request body.

## Rules for the code

- **The coach never claims more than Stockfish found.** Facts come from `server/src/engine/`; a model only words them; `assistants/check.ts` checks the words. A new kind of claim in a prompt needs a check, or a reason it can't have one.
- The app works with no AI. Say in the app when something leaves the computer.
- Only the server reads or writes the data folder. Keep the file formats compatible: people have years of games in them.
- Anything from a request is checked before use. Paths go through `platform/pathSafety.ts`. Programs are started with argument lists, never a shell string.
- Keys are never logged, sent to the browser or put in a URL.
- Keep files under about 400 lines where you can, and dependencies few.

## Commits

- Conventional commits; they decide version numbers and release notes.
- AI-written commits end with a `Co-Authored-By: … <noreply@…>` line, and nothing that links to a private conversation.
- One branch and pull request per piece of work. The maintainer merges.
