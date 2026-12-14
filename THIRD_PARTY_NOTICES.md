# Third-party notices

Chess Lab's own code is under the [MIT license](LICENSE). It is built on other people's work.

## GPL components

| Component | License | Source |
| --- | --- | --- |
| chessground, the board and its pieces | GPL-3.0-or-later | <https://github.com/lichess-org/chessground> |
| chessops, chess rules | GPL-3.0-or-later | <https://github.com/niklasf/chessops> |

Both are part of every built copy of Chess Lab, so a built copy as a whole is distributed under the GNU General Public License, version 3 or later. The MIT license still covers Chess Lab's own source files on their own.

The complete source of a release is this repository at that release's tag, together with the packages that `package-lock.json` names at their exact versions. Releases include the license text as `licenses/GPL-3.0.txt`.

## Everything else

Releases also include:

- `licenses/web-app.txt`: the packages in the web app, such as Angular
- `licenses/server-packages.txt`: the packages the server uses, such as Express
- `node/LICENSE` (Windows installer): Node.js

## Not included

**Stockfish** (GPL-3.0) is a separate program. Chess Lab runs the copy on your computer. On Windows, setup can download the official build from [its own releases](https://github.com/official-stockfish/Stockfish/releases).

**Lichess puzzles** are downloaded from the [Lichess open database](https://database.lichess.org) (CC0) when you ask for them.
