import { Chess, normalizeMove, type Position } from 'chessops/chess';
import { makeFen, parseFen } from 'chessops/fen';
import { ChildNode, makePgn, Node, parsePgn, type PgnNodeData } from 'chessops/pgn';
import { makeSanAndPlay, parseSan } from 'chessops/san';
import { makeUci, parseUci, squareFromCoords } from 'chessops/util';
import type { Move } from 'chessops/types';

/**
 * A game as a tree of positions: the main line, the PGN's own variations, and
 * any lines the user explores on the board. Built on chessops (Lichess's rules
 * library), so Chess960 castling and every edge of the rules are handled once.
 *
 * Node ids are the UCI path from the start ("e2e4 e7e5"), so the same line
 * always has the same id — playing a move that already exists just moves to it.
 */

export type Color = 'white' | 'black';

export interface TreeNode {
  id: string;
  /** 0 at the root; N after the Nth half-move. */
  ply: number;
  fen: string;
  /** The move that led here (null at the root). */
  san: string | null;
  uci: string | null;
  /** Move number of the move that led here, and who played it. */
  moveNumber: number;
  color: Color | null;
  comments: string[];
  nags: number[];
  children: TreeNode[];
  parent: TreeNode | null;
  /** On the game's main line (first child all the way down). */
  mainline: boolean;
}

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export function positionFromFen(fen: string): Chess {
  return Chess.fromSetup(parseFen(fen.trim()).unwrap()).unwrap();
}

export function isValidFen(fen: string): boolean {
  try {
    positionFromFen(fen);
    return true;
  } catch {
    return false;
  }
}

/** A start position whose castling king or rook is off its standard square. */
export function looksLike960(fen: string): boolean {
  const pos = positionFromFen(fen);
  for (const color of ['white', 'black'] as const) {
    const back = color === 'white' ? 0 : 7;
    const rooks = pos.castles.rook[color];
    if (rooks.a === undefined && rooks.h === undefined) continue;
    if (pos.board.kingOf(color) !== squareFromCoords(4, back)) return true;
    if (rooks.a !== undefined && rooks.a !== squareFromCoords(0, back)) return true;
    if (rooks.h !== undefined && rooks.h !== squareFromCoords(7, back)) return true;
  }
  return false;
}

/** Freestyle is the current name for Chess960 (Fischer random). */
export function is960Header(variant: string | undefined): boolean {
  return /960|fischer|freestyle|frc/i.test(variant ?? '');
}

export class GameTree {
  readonly root: TreeNode;
  private readonly byId = new Map<string, TreeNode>();

  private constructor(
    readonly startFen: string,
    readonly chess960: boolean,
    readonly headers: Map<string, string>,
  ) {
    const pos = positionFromFen(startFen);
    this.root = {
      id: '',
      ply: 0,
      fen: makeFen(pos.toSetup()),
      san: null,
      uci: null,
      moveNumber: pos.fullmoves,
      color: null,
      comments: [],
      nags: [],
      children: [],
      parent: null,
      mainline: true,
    };
    this.byId.set('', this.root);
  }

  static fromFen(fen: string = START_FEN, chess960?: boolean): GameTree {
    return new GameTree(fen, chess960 ?? looksLike960(fen), new Map());
  }

  /** The first game in a PGN text. Moves that are not legal end their line. */
  static fromPgn(pgn: string): GameTree {
    const game = parsePgn(pgn)[0];
    if (!game) return GameTree.fromFen();
    const fen = game.headers.get('FEN') ?? START_FEN;
    const tree = new GameTree(fen, is960Header(game.headers.get('Variant')) || looksLike960(fen), game.headers);
    tree.root.comments = game.comments ?? [];
    tree.graft(game.moves, tree.root);
    return tree;
  }

  private graft(source: Node<PgnNodeData>, target: TreeNode): void {
    const pos = positionFromFen(target.fen);
    for (const child of source.children) {
      const move = parseSan(pos, child.data.san);
      if (!move) continue;
      const node = this.addChild(target, pos, move);
      node.comments = child.data.comments ?? [];
      node.nags = child.data.nags ?? [];
      this.graft(child, node);
    }
  }

  private addChild(parent: TreeNode, pos: Position, move: Move): TreeNode {
    const uci = makeUci(move);
    const existing = parent.children.find((c) => c.uci === uci);
    if (existing) return existing;
    const after = pos.clone();
    const color = after.turn;
    const moveNumber = after.fullmoves;
    const san = makeSanAndPlay(after, move);
    const node: TreeNode = {
      id: parent.id ? `${parent.id} ${uci}` : uci,
      ply: parent.ply + 1,
      fen: makeFen(after.toSetup()),
      san,
      uci,
      moveNumber,
      color,
      comments: [],
      nags: [],
      children: [],
      parent,
      mainline: parent.mainline && parent.children.length === 0,
    };
    parent.children.push(node);
    this.byId.set(node.id, node);
    return node;
  }

  get(id: string): TreeNode | undefined {
    return this.byId.get(id);
  }

  position(node: TreeNode): Chess {
    return positionFromFen(node.fen);
  }

  /** Play a move from `node`: the existing child if that move is known, else a new line. */
  play(node: TreeNode, move: Move): TreeNode | null {
    const pos = this.position(node);
    const normalized = 'from' in move ? normalizeMove(pos, move) : move;
    if (!pos.isLegal(normalized)) return null;
    return this.addChild(node, pos, normalized);
  }

  playUci(node: TreeNode, uci: string): TreeNode | null {
    const move = parseUci(uci);
    return move ? this.play(node, move) : null;
  }

  playSan(node: TreeNode, san: string): TreeNode | null {
    const move = parseSan(this.position(node), san);
    return move ? this.play(node, move) : null;
  }

  /** The main line, root excluded. */
  mainline(): TreeNode[] {
    const out: TreeNode[] = [];
    let node = this.root.children[0];
    while (node) {
      out.push(node);
      node = node.children[0];
    }
    return out;
  }

  /** Root … node. */
  path(node: TreeNode): TreeNode[] {
    const out: TreeNode[] = [];
    for (let n: TreeNode | null = node; n; n = n.parent) out.unshift(n);
    return out;
  }

  /** UCI moves from the start to `node` (chessops form: castling = king takes rook). */
  ucis(node: TreeNode): string[] {
    return this.path(node)
      .slice(1)
      .map((n) => n.uci!);
  }

  /** The node to show for "next": the first continuation. */
  next(node: TreeNode): TreeNode | undefined {
    return node.children[0];
  }

  /** The last node of the line through `node`. */
  lineEnd(node: TreeNode): TreeNode {
    let n = node;
    while (n.children[0]) n = n.children[0];
    return n;
  }

  /** Drop everything after `node` (a takeback in a played game). */
  truncate(node: TreeNode): void {
    const drop = (n: TreeNode) => {
      this.byId.delete(n.id);
      n.children.forEach(drop);
    };
    node.children.forEach(drop);
    node.children = [];
  }

  /**
   * Make `node` its parent's main continuation, keeping the other moves as
   * variations — a retried move becomes the game, the one taken back stays
   * on record beside it.
   */
  promote(node: TreeNode): void {
    const parent = node.parent;
    if (!parent || parent.children[0] === node) return;
    parent.children = [node, ...parent.children.filter((c) => c !== node)];
    const mark = (n: TreeNode, main: boolean) => {
      n.mainline = main;
      n.children.forEach((c, i) => mark(c, main && i === 0));
    };
    parent.children.forEach((c, i) => mark(c, parent.mainline && i === 0));
  }

  /** Remove a line the user explored (never the main line). */
  deleteLine(node: TreeNode): TreeNode | null {
    if (node.mainline || !node.parent) return null;
    const parent = node.parent;
    parent.children = parent.children.filter((c) => c !== node);
    const drop = (n: TreeNode) => {
      this.byId.delete(n.id);
      n.children.forEach(drop);
    };
    drop(node);
    return parent;
  }

  /** The tree back to PGN — main line plus every variation — with these headers. */
  toPgn(headers: Map<string, string> = this.headers): string {
    const out = new Map(headers);
    if (this.chess960) out.set('Variant', 'Chess960');
    if (this.startFen !== START_FEN || this.chess960) {
      out.set('FEN', this.root.fen);
      out.set('SetUp', '1');
    }
    const convert = (from: TreeNode): ChildNode<PgnNodeData>[] =>
      from.children.map((c) => {
        const child = new ChildNode<PgnNodeData>({
          san: c.san!,
          comments: c.comments.length ? c.comments : undefined,
          nags: c.nags.length ? c.nags : undefined,
        });
        child.children = convert(c);
        return child;
      });
    const moves = new Node<PgnNodeData>();
    moves.children = convert(this.root);
    const game = { headers: out, comments: this.root.comments, moves };
    return makePgn(game);
  }
}
