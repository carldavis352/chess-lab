# Use it from an AI app

Chess Lab has an [MCP](https://modelcontextprotocol.io) server, so an AI app can read your games, ask Stockfish and write reviews into the app.

## Connect it

Chess Lab must be running. The MCP server is `mcp/dist/index.js` in the program's folder.

**Claude Code**, with the Windows installer:

```powershell
$lab = "$env:LOCALAPPDATA\Programs\Chess Lab"
claude mcp add chess-lab -- "$lab\node\node.exe" "$lab\app\mcp\dist\index.js"
```

**Claude Code**, on Linux or macOS, from the Chess Lab folder:

```sh
claude mcp add chess-lab -- node "$PWD/mcp/dist/index.js"
```

**Other apps** take the same command and argument in their own settings. If you changed the port, set `CHESS_URL`, such as `http://127.0.0.1:9000`.

## What to ask

- "Review my last game." The review appears on the game's **Review** tab. There is a ready prompt for it, `review-game`.
- "Answer my chess questions." Answers the questions you saved on the **Ask** tab (`answer-questions`).
- "Which openings do I score worst in?"
- "What would a 1500 play here?"

## Tools

| Tool | Does |
| --- | --- |
| `list_games`, `get_game`, `get_position` | read your library |
| `analyze_position`, `analyze_game` | run Stockfish |
| `engine_move`, `list_engines` | what an engine level would play |
| `opening_report` | your results by opening |
| `import_pgn` | add games |
| `get_review`, `save_review` | read and write a game's review |
| `list_questions`, `answer_question` | the questions you saved |

The AI app sees whatever these tools return, so your games, player names included, go to that app's AI service.
