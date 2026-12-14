# Chess Lab

Review your chess games with Stockfish and a small AI coach, on your own computer.

Stockfish finds the moves. The coach explains them in plain words, and its answer is checked against Stockfish before you see it, so a small free model is enough. You can also use it with no AI at all.

![A game under review: the board, the moves with a blunder marked, and the engine's better move](docs/images/review.png)

## What it does

- **Review your games.** Import PGN files from chess.com or Lichess. Every move is judged, with accuracy for each side and the line you missed.
- **Ask the coach.** "Why was that a blunder?" "What should I be thinking about here?"
- **Play Stockfish** at levels from gentle to full strength, with or without clocks, in standard chess or Chess960. A coach can stop you when you blunder, say why, and let you try again.
- **Train.** Puzzles from your own mistakes or from Lichess, and eleven endgame drills.
- **Keep your files.** Games, analysis and answers are ordinary files in a folder you choose. No account, no tracking.

![The coach explaining a mistake, with a note saying how the answer was made](docs/images/coach.png)

## Install

**Windows:** download `chess-lab-setup-….exe` from [Releases](../../releases/latest) and run it. It asks where to keep your games, and fetches Stockfish if you don't have it. The installer isn't signed, so Windows may warn you: choose **More info**, then **Run anyway**.

**Linux and macOS:** install [Node.js 24](https://nodejs.org) or newer and Stockfish, unpack `chess-lab-v….tar.gz` from [Releases](../../releases/latest), and run `./start.sh`. Then open <http://127.0.0.1:8960>.

More detail, updating and removing: [Installing](docs/install.md).

## Choose a coach

| Coach | Costs | Your games |
| --- | --- | --- |
| A local model through [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai) | free | stay on your computer |
| Any service with an OpenAI-style API, using your own key | what the service charges | sent to that service |
| Claude Code, Codex, Grok or Antigravity, if you're signed in to it | part of your plan | sent to that service |
| Stockfish only, no AI | free | stay on your computer |

Local models and signed-in tools are found automatically. See [The coach](docs/coach.md).

## Documentation

- [User guide](docs/user-guide.md): every page of the app
- [The coach](docs/coach.md): choosing a model, and how answers are checked
- [Settings](docs/settings.md): the settings file, other engines, using it from your phone
- [Use it from an AI app](docs/mcp.md): the MCP server
- [Privacy](docs/privacy.md): what is stored, and what is ever sent
- [How it works](docs/architecture.md): the design, for contributors
- [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), [Releasing](docs/releasing.md)

## License

Chess Lab's own code is [MIT](LICENSE). It uses [chessground](https://github.com/lichess-org/chessground) and [chessops](https://github.com/niklasf/chessops) from Lichess, which are GPL-3.0-or-later, so a built copy as a whole is under the GPL's terms. [Third-party notices](THIRD_PARTY_NOTICES.md) has the details.
