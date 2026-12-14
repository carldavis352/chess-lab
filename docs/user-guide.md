# User guide

## Your games

The **Games** page lists your library. To add games, drop PGN files on the page, choose them, or paste the text. On chess.com use **Share**, then **PGN**; on Lichess use **Share & export**, or **Export games** on your profile. A file can hold many games, and games you already have are skipped.

You can also copy PGN files straight into `games/` in your data folder.

![The games list](images/library.png)

## Reviewing a game

Open a game and choose **Analyse game**. Stockfish goes through every position and marks the moves that gave away winning chances: inaccuracy **?!**, mistake **?**, blunder **??**. The thresholds and the accuracy figure use the same formulas as Lichess.

- Step through with the arrow keys. The bar beside the board shows who is better.
- **Engine** (key `l`) shows live lines for the position on the board.
- Move a piece to explore. Your line is kept beside the game's own moves until you delete it.
- **Play from here** starts a game against Stockfish from the position.
- **Edit board** (key `e`) sets up any position by hand.

The **Review** tab holds a written review, if an AI app has made one through [MCP](mcp.md). The **Ask** tab is the coach.

## Asking the coach

Type a question under **Ask the coach**, or pick one of the suggestions. It is about the position on the board, so step to the move you mean first. Name a move in your question ("why not Nf6?") and Stockfish checks that move too.

The line under an answer says who answered and how it was checked:

- **checked against Stockfish**: the answer held up.
- **corrected after a check against Stockfish**: the first answer had a mistake in it, and the second did not.
- **did not match Stockfish**: the AI got it wrong twice, so you see Stockfish's own explanation instead.

The line under the question box says whether your question leaves the computer. [The coach](coach.md) covers choosing a model and what the check can miss.

## Playing

![The Play page](images/play.png)

Choose a level, a side and a time limit. **Gentle**, **Easy** and **Steady** are for learning. The **Rated ~** levels use Stockfish's own strength setting, whose numbers are not the same as chess.com or Lichess ratings.

**Coach** decides when the game stops to show you a mistake: on blunders, on mistakes and blunders, on every inaccuracy, or never. When it stops you, it says what went wrong and shows the reply that punishes it. You can take the move back and try again, or play on.

**Your rating** counts games against a Rated level where you had no help: coach off, evaluation bar off, no moves taken back, and no questions to the coach. It starts at 1500 and settles after a dozen games or so.

**Save & stop** keeps an unfinished game. **Resume** on the Games page carries it on, clocks included.

**Freestyle (Chess960)** shuffles the back rank. To castle, drop your king on the rook.

## Puzzles

- **From your games:** choose **Find puzzles**, and Stockfish looks through your library for moments where one move won and the others didn't.
- **From Lichess:** choose how many, which ratings and which themes. The database is a large download from Lichess, read only as far as needed.

Puzzles you miss come back later, at growing intervals, until you have solved them four times in a row.

## Endgames

Eleven drills: the basic mates, king and pawn, Lucena, Philidor, and queen endings. You play them against Stockfish at full strength.

![The endgame drills](images/endgames.png)

To add your own, put a Markdown file in `endgames/` in your data folder:

```markdown
---
name: Rook against pawn
group: Rook endings
order: 12
fen: 8/8/8/3k4/3p4/8/8/K6R w - - 0 1
goal: draw
moves: 20
summary: One line for the list.
---

The explanation, shown as a hint.
```

`goal` is `mate`, `promote` or `draw`. `moves` is how long a draw must be held.

## Your files

Everything is in the data folder you chose, as ordinary files:

| Folder | Holds |
| --- | --- |
| `games/` | your games, as PGN |
| `analysis/` | Stockfish's analysis of each game; it can be made again |
| `chats/` | what you asked the coach about each game |
| `reviews/`, `questions/` | written reviews, and questions pinned to positions |
| `puzzles/` | puzzles, and your attempts |
| `endgames/` | the endgame drills |

To back up, copy the folder. To move it, quit Chess Lab, copy the folder, then choose the new place on the **Settings** page.
