import type {
  EngineInfo,
  GameAnalysis,
  GameDetail,
  GameSummary,
  ImportResult,
  MoveAnalysis,
  OpeningStats,
  PositionAnalysis,
  PositionInfo,
  Question,
} from './api.js';

/**
 * Tool output as plain text. Models read a numbered move list and a drawn board
 * far more reliably than JSON or a bare FEN, so every position comes with its
 * board, and every move with its number.
 */

const MARK: Record<MoveAnalysis['judgement'], string> = {
  best: '',
  good: '',
  inaccuracy: '?!',
  mistake: '?',
  blunder: '??',
};

function players(g: GameSummary): string {
  const side = (name: string | null, elo: string | null) => `${name ?? '?'}${elo ? ` (${elo})` : ''}`;
  return `${side(g.white, g.whiteElo)} vs ${side(g.black, g.blackElo)}`;
}

export function formatEngines(engines: EngineInfo[]): string {
  if (engines.length === 0) return 'No engines configured. Install Stockfish (winget install Stockfish.Stockfish).';
  return engines
    .map((e) => {
      if (!e.available) return `## ${e.name} (\`${e.id}\`) — UNAVAILABLE: ${e.error}`;
      const levels = e.levels.map((l) => `- \`${l.id}\` — ${l.label}${l.blurb ? `: ${l.blurb}` : ''}`).join('\n');
      return `## ${e.version ?? e.name} (\`${e.id}\`)${e.chess960 ? ' — plays Chess960/Freestyle' : ''}\nLevels (weakest first):\n${levels}`;
    })
    .join('\n\n');
}

export function formatGameList(games: GameSummary[], total: number): string {
  if (games.length === 0) return 'No games found.';
  const rows = games.map((g) => {
    const flags = [
      g.variant === 'chess960' ? 'Chess960' : null,
      g.analysed ? 'analysed' : null,
      g.reviewed ? 'reviewed' : null,
      g.questions.open ? `${g.questions.open} open question${g.questions.open > 1 ? 's' : ''}` : null,
    ].filter(Boolean);
    const opening = g.opening ?? g.eco ?? '';
    return `- \`${g.id}\` — ${g.date ?? 'undated'} — ${players(g)} — ${g.result}${opening ? ` — ${opening}` : ''} — ${Math.ceil(g.plies / 2)} moves${flags.length ? ` [${flags.join(', ')}]` : ''}`;
  });
  const more = total > games.length ? `\n\n(${total - games.length} more — narrow with player or query.)` : '';
  return `${total} game${total === 1 ? '' : 's'}:\n${rows.join('\n')}${more}`;
}

/** "12. Nf3" or "12... Nc6". */
export function moveLabel(m: { moveNumber: number; color: 'white' | 'black'; san: string }): string {
  return `${m.moveNumber}${m.color === 'white' ? '.' : '...'} ${m.san}`;
}

/** The game's moves, numbered, with evals and judgements when an analysis exists. */
export function formatMoves(game: GameDetail, analysis: GameAnalysis | null): string {
  const parts: string[] = [];
  game.moves.forEach((m, i) => {
    const a = analysis?.moves[i];
    const after = analysis?.positions[i + 1];
    let token = m.color === 'white' ? `${m.moveNumber}. ${m.san}` : i === 0 ? `${m.moveNumber}... ${m.san}` : m.san;
    if (a) token += MARK[a.judgement];
    if (after) token += ` (${after.evalText})`;
    if (m.comments.length) token += ` {${m.comments.join(' ').replace(/\s+/g, ' ').trim()}}`;
    parts.push(token);
  });
  return parts.join(' ');
}

export function formatSummary(analysis: GameAnalysis, game: GameSummary): string {
  const line = (color: 'white' | 'black', name: string | null) => {
    const s = analysis.summary[color];
    return `- ${name ?? color} (${color}): accuracy ${s.accuracy}%, avg centipawn loss ${s.acpl}, ${s.inaccuracies} inaccuracies, ${s.mistakes} mistakes, ${s.blunders} blunders`;
  };
  return [
    `Engine: ${analysis.engineVersion ?? analysis.engine}, depth ${analysis.depth} (analysed ${analysis.analysedAt.slice(0, 10)})`,
    line('white', game.white),
    line('black', game.black),
  ].join('\n');
}

/** Every inaccuracy or worse, with what the engine wanted instead. */
export function formatKeyMoments(analysis: GameAnalysis): string {
  const moments = analysis.moves.filter((m) => m.judgement === 'inaccuracy' || m.judgement === 'mistake' || m.judgement === 'blunder');
  if (moments.length === 0) return 'No inaccuracies, mistakes or blunders.';
  return moments
    .map((m) => {
      const turning = analysis.turningPoint === m.ply ? ' ← TURNING POINT' : '';
      const best = m.best ? ` Best was ${m.best}${m.bestLine.length > 1 ? ` (line: ${m.bestLine.join(' ')})` : ''}.` : '';
      const note = m.note ? ` ${m.note}.` : '';
      return `- ply ${m.ply}: ${moveLabel(m)}${MARK[m.judgement]} — ${m.judgement}; ${m.color}'s win chance ${m.winBefore}% → ${m.winAfter}%.${best}${note}${turning}`;
    })
    .join('\n');
}

export function formatGame(game: GameDetail, analysis: GameAnalysis | null, analysisStatus: string, review: string | null, questions: Question[]): string {
  const header = [
    `# ${players(game)} — ${game.result}`,
    `id: \`${game.id}\``,
    [game.date, game.event, game.timeControl ? `time control ${game.timeControl}` : null, game.termination].filter(Boolean).join(' · '),
    game.opening || game.eco ? `Opening: ${[game.eco, game.opening].filter(Boolean).join(' ')}` : null,
    game.variant === 'chess960' ? `Chess960 / Freestyle — start FEN: ${game.startFen}` : null,
    game.link ? `Source: ${game.link}` : null,
    game.error ? `WARNING: ${game.error}` : null,
  ].filter(Boolean);

  const sections = [header.join('\n'), `## Moves\n${formatMoves(game, analysis)}`];
  if (analysis) {
    sections.push(`## Engine summary${analysisStatus === 'stale' ? ' (STALE — the moves changed since; re-run analyze_game)' : ''}\n${formatSummary(analysis, game)}`);
    sections.push(`## Key moments\n${formatKeyMoments(analysis)}`);
  } else {
    sections.push(`## Engine analysis\n${analysisStatus === 'running' ? 'Running — call analyze_game again shortly.' : 'Not analysed yet — call analyze_game.'}`);
  }
  if (questions.length) {
    sections.push(
      `## Questions on this game\n${questions
        .map((q) => `- \`${q.id}\` (${q.status}) at ply ${q.ply ?? '?'}${q.lastMove ? ` after ${q.lastMove}` : ''}: ${q.question}`)
        .join('\n')}`,
    );
  }
  sections.push(review ? `## Existing review\n${review}` : '## Review\nNo review saved yet.');
  return sections.join('\n\n');
}

export function formatPosition(p: PositionInfo): string {
  const lines: string[] = [];
  if (p.game !== undefined) {
    lines.push(`Game \`${p.game}\`, ply ${p.ply} of ${p.plies}${p.lastMove ? ` — after ${p.lastMove}` : ' — start position'}`);
    if (p.nextMove) lines.push(`Move played next in the game: ${p.nextMove}`);
    if (p.comments?.length) lines.push(`Comments: ${p.comments.join(' ')}`);
  } else if (p.line.length) {
    lines.push(`After: ${p.line.join(' ')}`);
  }
  lines.push('', p.board, '', `FEN: ${p.fen}`);
  if (p.chess960) lines.push('Chess960 / Freestyle rules (castling = king onto own rook).');
  if (p.status) lines.push(`Game over: ${p.status}`);
  else lines.push(`${p.check ? 'In check. ' : ''}Legal moves (${p.legalMoves.length}): ${p.legalMoves.join(' ')}`);
  if (p.eval) lines.push(`Stored engine eval: ${p.eval.text} (depth ${p.eval.depth}); best ${p.eval.best ?? '—'}; line ${p.eval.line.join(' ')}`);
  return lines.join('\n');
}

export function formatPositionAnalysis(a: PositionAnalysis): string {
  const lines = a.lines.length
    ? a.lines.map((l) => `${l.rank}. ${l.evalText} (depth ${l.depth}): ${l.text}`).join('\n')
    : 'No moves: the game is over in this position.';
  return [`${a.line.length ? `After: ${a.line.join(' ')}\n\n` : ''}${a.board}`, `FEN: ${a.fen}`, `${a.version ?? a.engine}, evals from White's side:`, lines].join('\n');
}

export function formatQuestions(questions: Question[]): string {
  if (questions.length === 0) return 'No questions.';
  return questions
    .map((q) =>
      [
        `## \`${q.id}\` — ${q.status}`,
        q.game ? `Game \`${q.game}\`, ply ${q.ply ?? '?'}${q.lastMove ? `, after ${q.lastMove}` : ''}` : 'Loose position (no game)',
        `FEN: ${q.fen}`,
        `Asked ${q.asked.slice(0, 16).replace('T', ' ')}: ${q.question}`,
        q.answer ? `Answer: ${q.answer}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
}

export function formatImport(r: ImportResult): string {
  const out = [`Imported ${r.imported.length} game${r.imported.length === 1 ? '' : 's'}.`];
  for (const g of r.imported) out.push(`- \`${g.id}\` — ${g.white ?? '?'} vs ${g.black ?? '?'}${g.date ? `, ${g.date}` : ''}`);
  if (r.duplicates.length) out.push(`Already in the data folder (skipped): ${r.duplicates.map((d) => `\`${d.id}\``).join(', ')}`);
  for (const x of r.rejected) out.push(`Rejected game #${x.index}: ${x.reason}`);
  return out.join('\n');
}

export function formatOpenings(s: OpeningStats): string {
  if (s.openings.length === 0) return `No standard games${s.player ? ` for ${s.player}` : ''}.`;
  const t = (x: { wins: number; draws: number; losses: number }) => `+${x.wins} =${x.draws} -${x.losses}`;
  const rows = s.openings.map(
    (o) =>
      `- ${o.opening}${o.eco ? ` (${o.eco})` : ''}: ${o.count} game${o.count === 1 ? '' : 's'}, score ${o.score ?? '—'}%` +
      (s.player ? ` — as White ${t(o.white)}, as Black ${t(o.black)}` : ` — White ${t(o.white)}`) +
      ` — e.g. ${o.games.slice(0, 3).map((g) => `\`${g}\``).join(', ')}`,
  );
  return `${s.games} standard games${s.player ? ` for ${s.player}` : ''}, by opening:\n${rows.join('\n')}`;
}
