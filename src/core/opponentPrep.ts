/**
 * Opponent preparation: from another player's games, find the positions where they habitually go wrong or score
 * badly, reachable through moves they really play, and turn the chosen lines into a repertoire.
 *
 * What a player plays is far more stable than how they score: over 200 frequent habits of one player with 7,000
 * games, the usual move was played 82% of the time in one year and 80% in the next, while positions where they
 * scored 12 points below average were only 2 points below it a year later. So a line has to be common
 * ({@link MIN_FREQUENCY}), and a bad score alone has to be too bad for luck ({@link MIN_WEAKNESS_Z}).
 *
 * The input is a `PersonalBook` of the OPPONENT, for the color THEY play, so every win/draw/loss count in it is
 * theirs. "My" color is the other one.
 */
import { Chess } from 'chess.js';
import { evaluateMoveWithEngine, type PositionEvaluator } from './engineEvaluator';
import { compilePgnToRepertoire, normalizeFen, STANDARD_START_FEN } from './pgnCompiler';
import type { Color, NormalizedFen, PersonalBook, PersonalNode, Repertoire, RepertoireNode } from './types';

/** A line must come up in at least this share of games in which I play my moves. */
export const MIN_FREQUENCY = 0.15;
/** Their games a position needs before it says anything. */
export const MIN_GAMES = 10;
/** How far below their own average a position must score to count as weak. */
export const MIN_WEAKNESS = 0.05;
/**
 * ... and how many standard errors below it. A book has dozens of positions, so some always score badly by luck:
 * with the results of 450 real games shuffled at random, 2 still "finds" a weak spot in a third of the tries,
 * 2.5 in one of ten, and 3 in one of fifty.
 */
export const MIN_WEAKNESS_Z = 3;
/** Games added at their average score, so that a handful of games doesn't look like a pattern. */
export const PRIOR_GAMES = 10;
/** Centipawns their usual move must lose to count as a habitual mistake. */
export const HABIT_MISTAKE_CP = 100;
/** Centipawns one of MY moves may lose before the line leading through it is rejected. */
export const MAX_MY_LOSS_CP = 80;
/** Their most played move must be at least this share of their games in the position to be a "habit". */
const MIN_HABIT_SHARE = 0.5;
const MY_MOVES_PER_POSITION = 4;
const MAX_PLIES = 20;

export interface LineMove {
  uci: string;
  san: string;
  fenBefore: NormalizedFen;
  fenAfter: NormalizedFen;
  /** `true` for my move, `false` for theirs. */
  mine: boolean;
}

/** A position worth steering into, before the engine has looked at it. */
export interface OpponentCandidate {
  fen: NormalizedFen;
  path: LineMove[];
  /** Chance they follow their side of `path`: the product of how often they played each of their moves. */
  reach: number;
  /** Their games in this position. */
  games: number;
  /** Their score here (win 1, draw 0.5), 0..1. */
  score: number;
  /** Their average score with this color minus their (smoothed) score here; 0 if that may well be luck. */
  weakness: number;
  /** Their usual move here, when it is their turn and they mostly play one move. */
  habit?: { uci: string; san: string; nextFen: NormalizedFen; games: number; share: number };
}

export interface OpponentTarget {
  id: string;
  kind: 'habit-mistake' | 'weak-position';
  /** Full line from the start: my moves and theirs, ending with my move whenever one is known. */
  line: LineMove[];
  /** How often the line comes up if I play my moves, their mistake included: at least {@link MIN_FREQUENCY}. */
  frequency: number;
  games: number;
  score: number;
  baseline: number;
  /** Their mistaken move, how often they play it in that position, and what it costs, for `habit-mistake`. */
  mistake?: { san: string; share: number; games: number; lossCp: number };
  /** Value of having the line ready: how common it is, times how much it gains. */
  priority: number;
}

export interface CandidateOptions {
  /** Ignore positions with fewer of their games than this (default {@link MIN_GAMES}). */
  minGames?: number;
  /** Ignore lines that come up less often than this (default {@link MIN_FREQUENCY}). */
  minFrequency?: number;
}

const scoreOf = (s: { wins: number; draws: number }, games: number) => (s.wins + 0.5 * s.draws) / games;

/** Their average score with this color: the root of their book. */
export function baselineScore(book: PersonalBook): number {
  const root = book.nodes[normalizeFen(STANDARD_START_FEN)];
  return root && root.totalGames > 0 ? scoreOf(root, root.totalGames) : 0.5;
}

/** How far below average they score in `node`, smoothed; 0 unless it is more than luck explains. */
function weaknessOf(node: PersonalNode, baseline: number): number {
  const n = node.totalGames;
  const standardError = Math.sqrt((baseline * (1 - baseline)) / n);
  const gap = baseline - scoreOf(node, n);
  if (gap <= 0 || gap < MIN_WEAKNESS_Z * standardError) return 0;
  const weakness = baseline - (node.wins + 0.5 * node.draws + PRIOR_GAMES * baseline) / (n + PRIOR_GAMES);
  return weakness >= MIN_WEAKNESS ? weakness : 0;
}

/**
 * Walk their book from the start, most likely positions first. At their turn follow their moves while the line
 * stays common enough; at my turn follow the moves their past opponents tried. `locked` fixes my move in
 * positions where I already have one.
 */
export function findCandidates(
  book: PersonalBook,
  options: CandidateOptions = {},
  locked: ReadonlyMap<string, string> = new Map(),
): OpponentCandidate[] {
  const minGames = Math.max(1, options.minGames ?? MIN_GAMES);
  const minFrequency = options.minFrequency ?? MIN_FREQUENCY;
  const theirColor = book.color;
  const baseline = baselineScore(book);
  const rootFen = normalizeFen(STANDARD_START_FEN);
  const queue: Array<{ fen: NormalizedFen; path: LineMove[]; reach: number }> = [
    { fen: rootFen, path: [], reach: 1 },
  ];
  const visited = new Set<string>();
  const found: OpponentCandidate[] = [];

  while (queue.length > 0) {
    // Best first, so that a position keeps the most likely way into it.
    queue.sort((a, b) => b.reach - a.reach || a.path.length - b.path.length);
    const { fen, path, reach } = queue.shift()!;
    if (visited.has(fen)) continue;
    visited.add(fen);
    const node: PersonalNode | undefined = book.nodes[fen];
    if (!node || node.totalGames < minGames) continue;

    const theirTurn = node.turn === theirColor;
    const moves = Object.values(theirTurn ? node.playerMoves : node.opponentMoves).sort((a, b) => b.games - a.games);
    const moveGames = moves.reduce((sum, m) => sum + m.games, 0);

    if (path.length > 0) {
      const top = theirTurn ? moves[0] : undefined;
      const share = top ? top.games / moveGames : 0;
      const habit =
        top && share >= MIN_HABIT_SHARE && reach * share >= minFrequency
          ? { uci: top.uci, san: top.san, nextFen: top.nextFen, games: top.games, share }
          : undefined;
      const weakness = weaknessOf(node, baseline);
      if (habit || weakness > 0) {
        found.push({
          fen,
          path,
          reach,
          games: node.totalGames,
          score: scoreOf(node, node.totalGames),
          weakness,
          ...(habit ? { habit } : {}),
        });
      }
    }
    if (path.length >= MAX_PLIES) continue;

    const mine = locked.get(fen);
    const follow = theirTurn
      ? moves.filter((m) => reach * (m.games / moveGames) >= minFrequency)
      : mine !== undefined
        ? moves.filter((m) => m.uci === mine)
        : moves.slice(0, MY_MOVES_PER_POSITION);
    for (const m of follow) {
      queue.push({
        fen: m.nextFen,
        path: [...path, { uci: m.uci, san: m.san, fenBefore: fen, fenAfter: m.nextFen, mine: !theirTurn }],
        reach: theirTurn ? reach * (m.games / moveGames) : reach,
      });
    }
  }
  return found;
}

function playUci(fen: string, uci: string): LineMove | undefined {
  const board = new Chess(`${normalizeFen(fen)} 0 1`);
  try {
    const move = board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.slice(4, 5) || undefined });
    return {
      uci,
      san: move.san,
      fenBefore: normalizeFen(fen),
      fenAfter: normalizeFen(board.fen()),
      mine: true,
    };
  } catch {
    return undefined;
  }
}

export interface FindTargetsOptions extends CandidateOptions {
  /** Most candidates the engine looks at (default 150: enough for thousands of games), the most common first. */
  maxChecks?: number;
  /** My moves already decided, position FEN to UCI. */
  locked?: ReadonlyMap<string, string>;
  signal?: AbortSignal;
  onProgress?: (progress: { checked: number; total: number; found: number }) => void;
}

/**
 * Check the most promising candidates with the engine. Lines through a move of mine that loses too much are
 * dropped: a blunder that happened to win against them once is not preparation. The most common lines come first,
 * and there are only as many as pass, often none. The targets are alternatives: two of
 * them may want different moves of mine in the same position (see {@link fitsWith}).
 */
export async function findOpponentTargets(
  book: PersonalBook,
  evaluate: PositionEvaluator,
  options: FindTargetsOptions = {},
): Promise<OpponentTarget[]> {
  const { signal } = options;
  const baseline = baselineScore(book);
  const candidates = findCandidates(book, options, options.locked)
    .sort((a, b) => b.reach - a.reach || a.path.length - b.path.length)
    .slice(0, options.maxChecks ?? 150);

  const lossCache = new Map<string, number | undefined>();
  const lossOf = async (fen: string, uci: string): Promise<number | undefined> => {
    const key = `${fen}|${uci}`;
    if (!lossCache.has(key)) {
      const res = await evaluateMoveWithEngine(evaluate, fen, uci, signal);
      lossCache.set(key, res?.evalLossCp);
    }
    return lossCache.get(key);
  };
  const bestMove = async (fen: string): Promise<LineMove | undefined> => {
    const res = await evaluate(`${fen} 0 1`, signal);
    return res?.bestMoveUci ? playUci(fen, res.bestMoveUci) : undefined;
  };

  const targets: OpponentTarget[] = [];
  let checked = 0;
  for (const candidate of candidates) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    options.onProgress?.({ checked: checked++, total: candidates.length, found: targets.length });

    let sound = true;
    for (const move of candidate.path) {
      if (!move.mine) continue;
      const loss = await lossOf(move.fenBefore, move.uci);
      if (loss === undefined || loss > MAX_MY_LOSS_CP) {
        sound = false;
        break;
      }
    }
    if (!sound) continue;

    const line = [...candidate.path];
    let mistake: OpponentTarget['mistake'];
    const { habit } = candidate;
    if (habit) {
      const lossCp = await lossOf(candidate.fen, habit.uci);
      if (lossCp !== undefined && lossCp >= HABIT_MISTAKE_CP) {
        mistake = { san: habit.san, share: habit.share, games: habit.games, lossCp };
        line.push({
          uci: habit.uci,
          san: habit.san,
          fenBefore: candidate.fen,
          fenAfter: habit.nextFen,
          mine: false,
        });
      }
    }
    if (!mistake && candidate.weakness === 0) continue;

    const last = line[line.length - 1]!;
    if (!last.mine) {
      const reply = await bestMove(last.fenAfter);
      if (reply) line.push(reply);
    } else if (!mistake && candidate.fen.split(' ')[1] !== book.color) {
      const reply = await bestMove(candidate.fen);
      if (reply) line.push(reply);
    }
    if (!line.some((m) => m.mine)) continue;

    const frequency = candidate.reach * (mistake?.share ?? 1);
    const gain = mistake ? Math.min(mistake.lossCp, 300) / 400 : candidate.weakness;
    targets.push({
      id: `${mistake ? 'mistake' : 'weak'}|${candidate.fen}`,
      kind: mistake ? 'habit-mistake' : 'weak-position',
      line,
      frequency,
      games: candidate.games,
      score: candidate.score,
      baseline,
      ...(mistake ? { mistake } : {}),
      priority: frequency * gain,
    });
  }
  options.onProgress?.({ checked, total: candidates.length, found: targets.length });

  return dropRepeats(
    targets.sort((a, b) => b.frequency - a.frequency || b.priority - a.priority || a.line.length - b.line.length),
  );
}

/**
 * Weak positions along one line are mostly the same lost games counted again: keep the most common one, and none
 * on the way to or after a mistake, which says why they lose. Expects the most common lines first.
 */
function dropRepeats(targets: OpponentTarget[]): OpponentTarget[] {
  const key = (t: OpponentTarget) => `${t.line.map((m) => m.uci).join(' ')} `;
  const sameLine = (a: OpponentTarget, b: OpponentTarget) => key(a).startsWith(key(b)) || key(b).startsWith(key(a));
  const kept = targets.filter((t) => t.kind === 'habit-mistake');
  for (const t of targets) if (t.kind === 'weak-position' && !kept.some((k) => sameLine(k, t))) kept.push(t);
  return targets.filter((t) => kept.includes(t));
}

/** What they usually play in one early position. */
export interface UsualMoves {
  /** `''` for the starting position. */
  after: string;
  games: number;
  /** Their moves with a share of at least {@link MIN_FREQUENCY}, the most played first. */
  moves: Array<{ uci: string; san: string; nextFen: NormalizedFen; games: number; share: number }>;
}

/**
 * Their usual replies in the positions of the first moves they reached most, the most common positions first.
 * This is the reliable part of the preparation: it needs no engine, and players keep their openings.
 */
export function usualMoves(
  book: PersonalBook,
  { maxPlies = 5, maxPositions = 10, minGames = MIN_GAMES } = {},
): UsualMoves[] {
  const found: UsualMoves[] = [];
  const seen = new Set<string>();
  let level: Array<{ fen: NormalizedFen; line: Array<{ san: string }> }> = [
    { fen: normalizeFen(STANDARD_START_FEN), line: [] },
  ];
  for (let ply = 0; ply <= maxPlies && level.length > 0; ply++) {
    const next: typeof level = [];
    for (const { fen, line } of level) {
      const node: PersonalNode | undefined = book.nodes[fen];
      if (seen.has(fen) || !node || node.totalGames < minGames) continue;
      seen.add(fen);
      const theirTurn = node.turn === book.color;
      const moves = Object.values(theirTurn ? node.playerMoves : node.opponentMoves).sort((a, b) => b.games - a.games);
      const total = moves.reduce((sum, m) => sum + m.games, 0);
      if (theirTurn && total > 0) {
        found.push({
          after: formatLine(line),
          games: total,
          moves: moves
            .map((m) => ({ uci: m.uci, san: m.san, nextFen: m.nextFen, games: m.games, share: m.games / total }))
            .filter((m) => m.share >= MIN_FREQUENCY),
        });
      }
      for (const m of moves) next.push({ fen: m.nextFen, line: [...line, { san: m.san }] });
    }
    // The most played way into a position names it.
    level = next.sort((a, b) => (book.nodes[b.fen]?.totalGames ?? 0) - (book.nodes[a.fen]?.totalGames ?? 0));
  }
  return found
    .filter((p) => p.moves.length > 0)
    .sort((a, b) => b.games - a.games)
    .slice(0, maxPositions);
}

/** My move in every position of `lines`, or `undefined` if two of them want different ones in the same position. */
function myMovesOf(lines: OpponentTarget[], locked: ReadonlyMap<string, string>): Map<string, string> | undefined {
  const moves = new Map(locked);
  for (const target of lines) {
    for (const m of target.line) {
      if (!m.mine) continue;
      if ((moves.get(m.fenBefore) ?? m.uci) !== m.uci) return undefined;
      moves.set(m.fenBefore, m.uci);
    }
  }
  return moves;
}

/** Whether `target` can go into one repertoire together with `chosen`. */
export function fitsWith(
  target: OpponentTarget,
  chosen: OpponentTarget[],
  locked: ReadonlyMap<string, string> = new Map(),
): boolean {
  return myMovesOf([...chosen, target], locked) !== undefined;
}

/**
 * The lines to tick to begin with: a set that agrees on my moves, with the largest total priority. A line is
 * tried as the starting point each time, so that the top line's first move doesn't decide everything.
 */
export function bestCompatible(
  targets: OpponentTarget[],
  locked: ReadonlyMap<string, string> = new Map(),
): OpponentTarget[] {
  let best: OpponentTarget[] = [];
  let bestTotal = 0;
  for (const start of targets) {
    const set: OpponentTarget[] = [];
    for (const target of [start, ...targets.filter((t) => t !== start)]) {
      if (fitsWith(target, set, locked)) set.push(target);
    }
    const total = set.reduce((sum, t) => sum + t.priority, 0);
    if (total > bestTotal) {
      best = set;
      bestTotal = total;
    }
  }
  return best;
}

/** `1. e4 c5 2. d4` */
export function formatLine(line: ReadonlyArray<{ san: string }>): string {
  return line.map((m, i) => (i % 2 === 0 ? `${i / 2 + 1}. ${m.san}` : m.san)).join(' ');
}

export function prepRepertoireId(username: string, platform: string, myColor: Color): string {
  return `prep-${platform}-${username.toLowerCase()}-${myColor}`;
}

/** My moves already in a repertoire (the first edge is the main line), for {@link FindTargetsOptions.locked}. */
export function lockedMoves(repertoire: Repertoire | undefined): Map<string, string> {
  const locked = new Map<string, string>();
  for (const node of Object.values(repertoire?.nodes ?? {})) {
    if (node.turn === repertoire!.color && node.edges[0]) locked.set(node.fen, node.edges[0].uci);
  }
  return locked;
}

/**
 * Add the targets' lines to the prep repertoire (creating it if needed). Existing moves and review schedules
 * stay. Returns the positions of these lines where I move, for drilling them.
 */
export function addTargetsToRepertoire(params: {
  existing?: Repertoire;
  targets: ReadonlyArray<Pick<OpponentTarget, 'line'>>;
  id: string;
  name: string;
  color: Color;
  now?: Date;
}): { repertoire: Repertoire; drillNodes: RepertoireNode[] } {
  const { existing, targets, id, name, color, now = new Date() } = params;
  const pgn = targets.map((t) => `${formatLine(t.line)} *`).join('\n\n');
  const added = compilePgnToRepertoire(pgn, name, color, { id, now });

  const nodes: Record<string, RepertoireNode> = { ...existing?.nodes };
  for (const node of Object.values(added.nodes)) {
    const old = nodes[node.fen];
    if (!old) {
      nodes[node.fen] = node;
      continue;
    }
    const edges = [...old.edges, ...node.edges.filter((e) => !old.edges.some((o) => o.uci === e.uci))];
    const card = old.card ?? node.card;
    nodes[node.fen] = { ...old, edges, ...(card ? { card } : {}) };
  }

  const drillFens = new Set<string>();
  for (const t of targets) for (const m of t.line) if (m.mine) drillFens.add(m.fenBefore);

  return {
    repertoire: {
      ...(existing ?? added),
      nodes: nodes as Record<NormalizedFen, RepertoireNode>,
      updatedAt: now.getTime(),
    },
    drillNodes: [...drillFens].map((fen) => nodes[fen]!).filter((n) => n.card),
  };
}
