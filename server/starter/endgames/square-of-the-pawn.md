---
name: Catch the runner
group: Pawn endings
order: 7
fen: 8/8/8/5k2/P7/8/8/7K b - - 0 1
goal: draw
moves: 12
summary: Can the king catch a passed pawn? Draw the square and see.
source: https://tablebase.lichess.ovh/standard?fen=8/8/8/5k2/P7/8/8/7K_b_-_-_0_1
---

Draw a square from the pawn to the last rank, as wide as it is long. If the king can **step into that square**, it catches the pawn.

1. Count from the pawn to its queening square, then the same number of files across.
2. If it is your move and the king can reach that square's edge, you are in time.
3. Run **diagonally**: each step goes up the board and across it at once.

With a pawn still on its first square, count it as one square further on, because it can take two steps at once.
