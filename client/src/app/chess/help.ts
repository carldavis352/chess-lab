import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ChessApiService } from './chess-api.service';
import type { EngineInfo } from './models';

/** How the app works: engines, levels, analysis, Freestyle, and the AI hookup. */
@Component({
  selector: 'app-help',
  imports: [RouterLink],
  template: `
    <article class="help">
      <h1>How it works</h1>

      <h2>Engines on this computer</h2>
      @for (e of engines(); track e.id) {
        <p>
          <strong>{{ e.version ?? e.name }}</strong> (<code>{{ e.id }}</code>)
          @if (e.available) {
            — {{ e.levels.length }} levels{{ e.chess960 ? ', plays Chess960' : '' }}.
          } @else {
            — <span class="error">unavailable: {{ e.error }}</span>
          }
          <br /><span class="muted small">{{ e.path }}</span>
        </p>
      } @empty {
        <p class="error">No engine found. Install Stockfish — <code>winget install Stockfish.Stockfish</code> — and restart Chess Lab.</p>
      }
      <p>
        Any UCI engine works. Add more under <code>"engines"</code> in the settings file (path, options, and
        optionally your own difficulty levels) and restart. For practice that feels human, add
        <strong>Maia</strong> — Leela Chess Zero (lc0) running networks trained on human games at 1100–1900; see the user guide.
      </p>

      <h2>Difficulty</h2>
      <p>
        Levels are built from what the engine supports. With Stockfish: <em>Gentle</em>, <em>Easy</em> and <em>Steady</em>
        cap its skill and search depth (no rating claimed); <em>Rated ~1320</em> to <em>~3000</em> use Stockfish's own
        strength limiter, on its engine-rating scale (not chess.com or Lichess ratings); <em>Full strength</em> has no limit.
        Engines held down this way blunder like engines, not people — they play cleanly, then drop something.
      </p>

      <h2>The play coach</h2>
      <p>
        With the coach on (the <strong>Coach</strong> setting on the Play page), every move you make is checked at full
        engine strength before the engine replies — whatever level you are playing. A move bad enough pauses the game:
      </p>
      <ul>
        <li>The coach says <em>why</em> it was a mistake: a piece left where it can be taken, a defender that walked away, a
          line you opened, a fork or skewer you allowed, a mate you allowed or missed, a capture you passed up, stalemate. Every
          reason is read off Stockfish's own lines — if the engine's lines don't show it, the coach doesn't say it.</li>
        <li>The board shows their punishing reply in red; <strong>Show the better move</strong> shows the engine's choice in green.</li>
        <li><strong>Take back &amp; try again</strong> returns you to the position. The move you took back stays in the saved game
          as a variation with the coach's note on it; <strong>Play on</strong> keeps the move.</li>
      </ul>
      <p>
        Choose how strict it is: stop on blunders, on mistakes and blunders (the default), or on every inaccuracy. Smaller
        slips are noted under the move list without stopping you. The judgements use the same thresholds as
        <strong>Analyse game</strong>. Checking takes about a second, at most three.
      </p>

      <h2>Clocks and the evaluation bar</h2>
      <ul>
        <li><strong>Time</strong> on the Play page: <strong>Unlimited</strong> (no clocks), a bullet, blitz or rapid preset
          (<em>3 | 2</em> = 3 minutes each plus 2 seconds a move), or <strong>Custom</strong> minutes and increment.</li>
        <li>Your clock runs on your turn and the engine's while it thinks. Neither starts before the first move, and both stop
          while the coach checks a move or the game is paused on one. A takeback gives no time back.</li>
        <li>Look back during a game without taking anything back: click a move in the list, or use ◀ ▶ under the board
          (← → , Home, End). The board shows that position while the game carries on, and your clock keeps running on
          your turn. <strong>Back to the game</strong> (or End) returns to the latest move, where you play on.</li>
        <li><strong>Save &amp; stop</strong> pauses a game: it's saved unfinished. <strong>Resume</strong> (on the Games list,
          or the game's page) carries it on against the same engine level, with your side, the coach setting and each clock's
          time left, and keeps saving into the same game.</li>
        <li>Run out and you lose — unless the engine has too little left to mate, which is a draw. The engine is told its time
          left, so it never loses on time.</li>
        <li>The saved game keeps the time control and each move's clock (<code>[%clk]</code>, as chess.com and Lichess write
          it); the review board shows the time left after each move.</li>
        <li>The <strong>evaluation bar</strong> beside the board (on by default, toggle <strong>Eval bar</strong>) shows
          Stockfish's score for the position, as on the review board — the score only, never the best move.</li>
      </ul>

      <h2>Your rating</h2>
      <ul>
        <li>The Play page keeps a rating for you from your games against the engine — <strong>only the ones you play with no
          help</strong>. A game counts when it is against a <strong>Rated ~</strong> level (1320 and up; Gentle, Easy, Steady and
          Full strength have no rating to measure against), the coach is <strong>Off</strong> and the eval bar off the whole
          game, you take nothing back and you don't ask the coach chat anything until it is over. Looking back through the moves
          is fine.</li>
        <li>The setup says before you start whether the game will count, and the game shows <strong>Rated</strong> or
          <strong>Unrated</strong> while you play. Turning the coach or the eval bar on even once makes it unrated, even if
          you switch it off again. A finished game shows how it moved your rating.</li>
        <li>It is Glicko-2 on the Elo scale, the system Lichess uses: everyone starts at 1500, and the rating carries a
          <strong>?</strong> while it is still uncertain. The first few games move it a lot; after a dozen or so with mixed
          results it settles. Wins against a level far below you move it little.</li>
        <li>The engine levels are on Stockfish's own rating scale, so your number compares with them, not with chess.com or
          Lichess ratings. Games saved unfinished count once you resume and finish them. Games played before the rating
          existed don't count — nothing records whether you had help in them.</li>
      </ul>

      <h2>Reviewing a game</h2>
      <ul>
        <li><strong>Analyse game</strong> runs the engine over every position and judges each move by the winning chances it
          gave away — the same formulas Lichess uses (inaccuracy ?!, mistake ?, blunder ??; accuracy %).</li>
        <li>The <strong>Engine</strong> toggle (key <kbd>l</kbd>) shows live lines for whatever position is on the board. Move pieces
          to explore; your lines appear as variations. Click a line to play its first move.</li>
        <li>Keys: <kbd>←</kbd> <kbd>→</kbd> step, <kbd>↑</kbd> <kbd>↓</kbd> start / end, <kbd>f</kbd> flip, <kbd>e</kbd> edit the board.</li>
        <li><strong>Play from here</strong> sends the position to the Play page — practise converting a win or holding a draw.</li>
        <li><strong>✎ Edit board</strong> (under any board) sets up a position by hand, starting from the one on the board:
          drag any piece anywhere, with no turns or rules; drag a piece off the board or right-click it to remove it; drag new
          ones in from the rows above and below the board, or click one and then click squares. Choose who is to move and the
          castling rights, then <strong>Analyse this position</strong> or <strong>Play from here</strong>. From a game's page
          the game is left as it is and the position opens on the analysis board.</li>
      </ul>

      <h2>Puzzles</h2>
      <ul>
        <li><a routerLink="/puzzles">Puzzles</a> come from two places. <strong>Your games</strong>: on
          <strong>Puzzles &amp; progress</strong>, <strong>Find puzzles</strong> has Stockfish search every game for a move
          that handed someone a win where only one reply takes it. <strong>Lichess</strong>: import as many puzzles as you
          like from its database, by rating and theme.</li>
        <li>The opponent's move plays, then you find the best reply. A wrong move counts as a miss, but you can keep trying,
          or press <strong>Show solution</strong>. <strong>💡 Hint</strong> shows the piece, then the move.</li>
        <li>Missed puzzles come back for review at growing gaps (minutes, then days) until you solve them four times
          running. <strong>Review missed puzzles</strong> works through the ones that are due.</li>
        <li>Your puzzle rating counts first tries at Lichess puzzles, which are rated. Your own games' puzzles are for
          practice, and you can filter them to your chances, the ones you missed, or your opponents'.</li>
        <li>When a puzzle is over, <strong>Explain this puzzle</strong> asks the coach why the solution works. A game's page
          links to the puzzles found in it.</li>
        <li><strong>Endgames</strong>: drills like the basic mates, the opposition, Lucena and Philidor, played against
          Stockfish at full strength. Mate, promote, or hold the draw, with take-backs, a best-move hint and an explanation.</li>
      </ul>

      <h2>Ask the coach (chat)</h2>
      <p>
        On the Play page, and in a game's <strong>Ask</strong> tab, <strong>Ask the coach</strong> answers questions about the
        position on the board: <em>"why was that a blunder?"</em>, <em>"why not Nf6?"</em>, <em>"what are they threatening?"</em>.
        Stockfish does the chess and a small AI model does the explaining. Choose the model on the
        <a routerLink="/settings">Settings</a> page:
      </p>
      <ul>
        <li><strong>A model on this computer</strong>, through Ollama or LM Studio. It is found by itself, costs nothing, and
          nothing leaves the computer.</li>
        <li><strong>An online service</strong> that speaks the OpenAI chat API, with your own key.</li>
        <li><strong>An AI command-line tool</strong> you are signed in to: Claude Code, Codex, Grok or Antigravity. The app starts
          with its small model where it has one.</li>
        <li><strong>Stockfish only</strong>: no AI, just what the engine found, in plain sentences.</li>
      </ul>
      <p>How an answer is made:</p>
      <ul>
        <li>Stockfish checks the position first, and every move your question names. The AI gets those lines, the coach's verdict
          on your last move and your conversation, and nothing else: no files, no web, no shell.</li>
        <li>The answer is then checked. If it names a move that isn't legal, or an evaluation Stockfish didn't give, the AI is asked
          once more. If that fails too, you get Stockfish's own explanation instead. The line under each answer says which.</li>
        <li>The check can't catch everything: a legal move can still be praised for the wrong reason. When an explanation sounds
          odd, trust the engine's lines.</li>
        <li>On a saved game the conversation is kept with it (<code>chats/</code> in your data folder) and comes back when you
          reopen the game. On the Play page and the free analysis board it lasts only while the page is open.</li>
      </ul>

      <h2>Asking the AI over MCP</h2>
      <p>
        For work that should land in the data folder — written reviews, answered questions — connect the
        <strong>chess MCP server</strong> to Claude, then:
      </p>
      <ul>
        <li><em>"Review my game &lt;id&gt;"</em> — Claude analyses it with the engine and saves a review to the game's Review tab
          (MCP prompt: <code>review-game</code>).</li>
        <li>Pin questions to positions in the <strong>Ask</strong> tab, then <em>"answer my chess questions"</em>
          (<code>answer-questions</code>). Answers appear under each question.</li>
        <li><em>"What openings do I score worst in?"</em>, <em>"compare my last five losses"</em> — Claude can list, filter and
          analyse games, check any line with the engine, and ask what a 1500-level engine would play.</li>
        <li>Or click <strong>Copy as prompt</strong> on any position and paste it into Claude.</li>
      </ul>
      <p>Setup for Claude Code, from the Chess Lab folder, with Chess Lab running:</p>
      <pre><code>claude mcp add chess-lab -- node mcp/dist/index.js</code></pre>

      <h2>Freestyle (Chess960)</h2>
      <p>
        The back-rank pieces are shuffled into one of 960 start positions (bishops on opposite colours, king between the
        rooks). Castling puts king and rook on the usual squares; on the board, drop your king onto the rook you castle with.
        Pick a numbered position or a random one on the <a routerLink="/play">Play</a> page; imported Chess960 / Freestyle PGNs
        review like any other game.
      </p>

      <h2>Where things live</h2>
      <p>In your data folder (see <a routerLink="/settings">Settings</a>): <code>games/*.pgn</code>, <code>analysis/*.json</code>,
        <code>reviews/*.md</code>, <code>questions/*.md</code>. Drop PGN files into <code>games/</code> directly if you like.</p>
    </article>
  `,
  styles: `
    .help {
      max-width: 820px;
      line-height: 1.55;
    }
    h1 {
      font-size: 1.5rem;
    }
    h2 {
      font-size: 1.12rem;
      margin-top: 1.6rem;
    }
    pre {
      background: var(--code-bg);
      padding: 0.6rem 0.8rem;
      border-radius: 6px;
      overflow-x: auto;
    }
    code,
    kbd {
      background: var(--code-bg);
      padding: 0.05rem 0.3rem;
      border-radius: 4px;
      font-size: 0.9em;
    }
    .muted {
      color: var(--muted);
    }
    .small {
      font-size: 0.82rem;
    }
    .error {
      color: var(--danger-text);
    }
  `,
})
export class HelpPage {
  readonly engines = signal<EngineInfo[]>([]);

  constructor() {
    inject(ChessApiService)
      .engines()
      .subscribe({ next: (r) => this.engines.set(r.engines), error: () => this.engines.set([]) });
  }
}
