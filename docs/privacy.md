# Privacy

Chess Lab has no account, no tracking and no server of its own. It runs on your computer.

## What is stored

- **Your data folder:** games, analysis, coach conversations, puzzles and reviews, as ordinary files.
- **The settings file:** see [Settings](settings.md) for where it is. It holds an API key only if you put one there.
- **Your browser:** the theme, your last choices on the Play page and the coach you picked.
- **On Windows, `%LOCALAPPDATA%\Chess Lab`:** the downloaded Stockfish, and a log of the last run.

## What is sent, and when

| When | What goes where |
| --- | --- |
| You ask an online coach a question | your question, the game's moves, the position, Stockfish's findings and that conversation, to the service you chose |
| The app lists the online coaches | a request for the list of models, to the service in your settings |
| You import Lichess puzzles | a download from `database.lichess.org`; nothing about you |
| Stockfish is installed for you (Windows) | a download from its GitHub releases |
| You connect an AI app over [MCP](mcp.md) | whatever that app reads, to its AI service |

Nothing else. The line under the question box says whether a question will leave the computer. Chess Lab doesn't check for updates.

An AI command-line tool may keep its own record of what it was asked, as its settings say.

## Who can reach it

By default the app answers only on this computer, and it refuses requests that come from other websites open in your browser. If you let other devices in through a [private network](settings.md#using-it-from-your-phone), they can use the app and see your games, but not the settings, or where files are on your computer.
