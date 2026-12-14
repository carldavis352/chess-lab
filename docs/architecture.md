# How it works

Three TypeScript packages in one npm workspace:

```text
browser ── client/ (Angular, chessground)
   │  HTTP and server-sent events, /api
server/ (Express, chessops) ── Stockfish, over UCI
   │                        └─ coaches: local model, API, AI command-line tool
   └─ your data folder (PGN, JSON, Markdown)
mcp/ (MCP over stdio) ── HTTP ── server/
```

The **server** is the only part that touches files or engines. The client draws the board, and the MCP server is a thin layer over the same HTTP API.

## Server

| Where | What |
| --- | --- |
| `app.ts`, `server.ts` | the Express app, and starting it |
| `config.ts`, `settings.ts`, `setup.ts` | the settings file, the Settings page, setup from a command line |
| `platform/` | who may call, safe paths, whole-file writes, network addresses |
| `chess/` | positions and PGN |
| `engine/` | finding, running and downloading engines; analysis; the play coach's reasons |
| `assistants/` | the coach chat |
| `puzzles/`, `rating.ts` | puzzles, spaced review, ratings |
| `store.ts` | every other read and write in the data folder |

**Files are the database.** They are read again on each request, so a PGN dropped into the folder shows up on the next refresh. Writes go to a temporary file that then replaces the old one.

**Engines are pooled** by purpose (playing, analysis, single questions), so their settings never mix. Each runs one search at a time.

## The coach

`assistants/answer.ts` runs one question from start to finish:

1. `chat.ts` has Stockfish analyse the position and the moves named in the question. `engine/coach.ts` gives the reasons for the last move.
2. `chat.ts` builds the prompt. Models reached over HTTP get the compact one, with the board as facts from `board.ts`.
3. `http.ts` or `providers.ts` asks the model.
4. `check.ts` compares the answer with the board and the engine's lines.
5. If it fails twice, `explain.ts` writes the answer from the engine's findings.

Nothing a model writes is ever run. Answers are shown as cleaned Markdown, without images.

## Who may call

There is no sign-in, so `platform/guard.ts` makes sure "can reach the port" means the user. It refuses unknown host names, which stops another site pointing its own name at your computer, and requests that a browser marks as coming from another site. Only a request from the computer itself can see or change settings.

## Client

Each page is a component loaded when it is opened. The logic that needs no browser is in `client/src/app/chess/logic/`, where it is tested: the move tree, clocks, resuming, puzzles and the saved game's headers.

## The Windows program

`installer/ChessLab.cs` is a small tray program. It starts the server hidden and holds a pipe to it. When the pipe closes, however that happens, the server stops.
