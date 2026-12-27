/**
 * Sparring: a real game against a bot that plays another player's openings, and a short review afterwards.
 *
 * While the opponent has games in the position, the bot plays one of their real moves, as often as they played
 * it. After that an engine of limited strength takes over (see `sparringEngine.ts`). Positions are looked up by
 * normalized FEN, so a transposition leads back into their games.
 *
 * Like in `opponentPrep.ts`, the `PersonalBook` is the OPPONENT's, for the color THEY play.
 *
 * Everything here is pure (the session storage aside): a game is a plain JSON value, and every action returns a
 * new one.
 */
import { Chess } from 'chess.js';
import { evaluateMoveWithEngine, type PositionEvaluator } from './engineEvaluator';
import { formatLine, MAX_MY_LOSS_CP, prepRepertoireId, type LineMove } from './opponentPrep';
import { normalizeFen, STANDARD_START_FEN } from './pgnCompiler';
import type { Color, PersonalBook, Repertoire } from './types';

/** Their moves with fewer games than this are left out, unless they have nothing else in the position. */
export const MIN_MOVE_GAMES = 2;
/** How far into the game (counted from where it started) the review looks for my biggest mistake. */
export const REVIEW_PLIES = 20;
/** Centipawns a move must lose to be called a mistake. */
export const MISTAKE_CP = 50;

/* -------------------------------------------------------------------------- */
/* Strength after the book                                                    */
/* -------------------------------------------------------------------------- */

export type Strength = 'easy' | 'club' | 'strong';

/** `elo` is what the engine is told (`UCI_Elo`); 1320 is the lowest the bundled Stockfish offers. */
export const STRENGTHS: Record<Strength, { label: string; elo: number }> = {
  easy: { label: 'Easy', elo: 1320 },
  club: { label: 'Club', elo: 1650 },
  strong: { label: 'Strong', elo: 2100 },
};

/** The rating the indexer writes down for a game without one. */
const UNKNOWN_RATING = 1500;

/** Average rating of the people they play, which is close to their own. `null` if the games have no ratings. */
export function usualOpponentRating(book: PersonalBook): number | null {
  const root = book.nodes[normalizeFen(STANDARD_START_FEN)];
  let games = 0;
  let sum = 0;
  for (const m of Object.values({ ...root?.playerMoves, ...root?.opponentMoves })) {
    if (!(m.avgOpponentRating > 0) || m.avgOpponentRating === UNKNOWN_RATING) continue;
    games += m.games;
    sum += m.games * m.avgOpponentRating;
  }
  return games > 0 ? Math.round(sum / games) : null;
}

export function defaultStrength(rating: number | null): Strength {
  if (rating === null) return 'club';
  return rating < 1300 ? 'easy' : rating < 1850 ? 'club' : 'strong';
}

/* -------------------------------------------------------------------------- */
/* Choosing their move                                                        */
/* -------------------------------------------------------------------------- */

export interface BookMove {
  uci: string;
  san: string;
  /** Their games with this move, out of `total` games in the position. */
  games: number;
  total: number;
}

/** What the bot may play from their games in this position, the most played first. Empty = out of book. */
export function bookMoves(book: PersonalBook, fen: string): BookMove[] {
  const node = book.nodes[normalizeFen(fen)];
  if (!node || node.turn !== book.color) return [];
  const legal = new Map(new Chess(fen).moves({ verbose: true }).map((m) => [m.lan, m.san]));
  const played = Object.values(node.playerMoves).filter((m) => m.games > 0 && legal.has(m.uci));
  const total = played.reduce((sum, m) => sum + m.games, 0);
  const repeated = played.filter((m) => m.games >= MIN_MOVE_GAMES);
  return (repeated.length > 0 ? repeated : played)
    .map((m) => ({ uci: m.uci, san: legal.get(m.uci)!, games: m.games, total }))
    .sort((a, b) => b.games - a.games || (a.uci < b.uci ? -1 : 1));
}

/** Small seedable random number generator (mulberry32), 0 <= x < 1. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/**
 * Pick one of their moves, each as often as they played it. The same seed gives the same answer in the same
 * position, so taking a move back and playing it again doesn't roll the dice again.
 */
export function chooseBookMove(
  book: PersonalBook,
  fen: string,
  { seed, usualOnly = false }: { seed: number; usualOnly?: boolean },
): BookMove | null {
  const moves = bookMoves(book, fen);
  if (moves.length === 0) return null;
  if (usualOnly) return moves[0]!;
  let pick = seededRandom(seed ^ hashText(normalizeFen(fen)))() * moves.reduce((sum, m) => sum + m.games, 0);
  return moves.find((m) => (pick -= m.games) < 0) ?? moves[0]!;
}

/* -------------------------------------------------------------------------- */
/* The game                                                                   */
/* -------------------------------------------------------------------------- */

export interface SparringSetup {
  opponent: string;
  platform: PersonalBook['platform'];
  /** Only their games from this month (`YYYY/MM`) on count. */
  since?: string;
  myColor: Color;
  /** Strength of the engine once their games end. */
  strength: Strength;
  /** Always play their most common move. */
  usualOnly: boolean;
}

/** `simple`: the built-in stand-in for Stockfish. */
export type BotSource = 'book' | 'engine' | 'simple';

export interface SparringMove {
  uci: string;
  san: string;
  /** Full FENs. */
  fenBefore: string;
  fenAfter: string;
  source: 'me' | BotSource;
  /** For `book` moves, see {@link BookMove}. */
  games?: number;
  total?: number;
}

export type GameResult = '1-0' | '0-1' | '1/2-1/2';

export interface SparringGame extends SparringSetup {
  /** Seeds the bot's choices, and tells one game from the next. */
  seed: number;
  moves: SparringMove[];
  /** Moves before this one were taken over from an earlier game ("Try again from here"). */
  fromPly: number;
  /** `stopped`: ended for a review, can be continued. */
  status: 'playing' | 'stopped' | 'over';
  outcome?: { result: GameResult; reason: string };
}

export const randomSeed = () => Math.floor(Math.random() * 2 ** 32);

export function newGame(setup: SparringSetup, seed = randomSeed()): SparringGame {
  const { opponent, platform, since, myColor, strength, usualOnly } = setup;
  return {
    opponent,
    platform,
    ...(since === undefined ? {} : { since }),
    myColor,
    strength,
    usualOnly,
    seed,
    moves: [],
    fromPly: 0,
    status: 'playing',
  };
}

export const otherColor = (color: Color): Color => (color === 'w' ? 'b' : 'w');

/** The position on the board (full FEN). */
export const gameFen = (game: SparringGame): string => game.moves.at(-1)?.fenAfter ?? STANDARD_START_FEN;

/** Who moves at this point of the game. */
const colorAt = (ply: number): Color => (ply % 2 === 0 ? 'w' : 'b');

export const isMyTurn = (game: SparringGame): boolean => colorAt(game.moves.length) === game.myColor;

function endOf(board: Chess): SparringGame['outcome'] {
  if (board.isCheckmate()) return { result: board.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate' };
  const draw = (reason: string) => ({ result: '1/2-1/2' as const, reason });
  if (board.isStalemate()) return draw('stalemate');
  if (board.isInsufficientMaterial()) return draw('not enough pieces left to win');
  if (board.isThreefoldRepetition()) return draw('threefold repetition');
  if (board.isDraw()) return draw('50 moves without a capture or pawn move');
  return undefined;
}

type MoveInfo = Omit<SparringMove, 'san' | 'fenBefore' | 'fenAfter'>;

/** The game with one more move, or the same game if the move isn't possible. */
function addMove(game: SparringGame, info: MoveInfo): SparringGame {
  if (game.status !== 'playing') return game;
  // Replayed from the start: repetitions can't be seen from the position alone.
  const board = new Chess();
  for (const m of game.moves) board.move(m.uci);
  const fenBefore = board.fen();
  let san: string;
  try {
    const move = board.move(info.uci);
    // chess.js reads a promotion without a piece as something else instead of refusing it.
    if (move.lan !== info.uci) return game;
    san = move.san;
  } catch {
    return game;
  }
  const outcome = endOf(board);
  return {
    ...game,
    moves: [...game.moves, { ...info, san, fenBefore, fenAfter: board.fen() }],
    ...(outcome ? { status: 'over' as const, outcome } : {}),
  };
}

export function playMyMove(game: SparringGame, uci: string): SparringGame {
  return isMyTurn(game) ? addMove(game, { uci, source: 'me' }) : game;
}

/** The bot's answer, with the game (by its seed) and the position it was asked for. */
export interface BotReply {
  seed: number;
  fen: string;
  uci: string;
  source: BotSource;
  games?: number;
  total?: number;
}

/** Play the bot's move. A late answer, from another game or another position, changes nothing. */
export function applyBotReply(game: SparringGame, reply: BotReply): SparringGame {
  const { seed, fen, ...info } = reply;
  if (seed !== game.seed || fen !== gameFen(game) || isMyTurn(game)) return game;
  return addMove(game, info);
}

const without = (game: SparringGame): SparringGame => {
  const { outcome: _, ...rest } = game;
  return rest;
};

/** Undo my last move, and the bot's answer to it if there is one. */
export function takeBack(game: SparringGame): SparringGame {
  const mine = game.moves.findLastIndex((m) => m.source === 'me');
  if (mine < game.fromPly) return game;
  return { ...without(game), moves: game.moves.slice(0, mine), status: 'playing' };
}

export const canTakeBack = (game: SparringGame): boolean => takeBack(game) !== game;

export function resign(game: SparringGame): SparringGame {
  if (game.status !== 'playing') return game;
  return { ...game, status: 'over', outcome: { result: game.myColor === 'w' ? '0-1' : '1-0', reason: 'you resigned' } };
}

export const stopGame = (game: SparringGame): SparringGame =>
  game.status === 'playing' ? { ...game, status: 'stopped' } : game;

export const continueGame = (game: SparringGame): SparringGame =>
  game.status === 'stopped' ? { ...game, status: 'playing' } : game;

/** A new game that starts after the first `ply` moves of this one. */
export function restartFrom(game: SparringGame, ply: number, seed = randomSeed()): SparringGame {
  return { ...newGame(game, seed), moves: game.moves.slice(0, ply), fromPly: ply };
}

/** `3. Nf3` or `3... Nf6` */
export function moveLabel(ply: number, san: string): string {
  return `${Math.floor(ply / 2) + 1}${ply % 2 === 0 ? '.' : '...'} ${san}`;
}

export function gamePgn(game: SparringGame, date = new Date()): string {
  const bot = `${game.opponent.replace(/["\\]/g, '')} (sparring bot)`;
  const [white, black] = game.myColor === 'w' ? ['Me', bot] : [bot, 'Me'];
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, '0'));
  const result = game.outcome?.result ?? '*';
  const tags = { Event: 'Sparring', Site: 'VenomRep', Date: day.join('.'), White: white, Black: black, Result: result };
  const header = Object.entries(tags).map(([name, value]) => `[${name} "${value}"]`);
  return `${header.join('\n')}\n\n${[formatLine(game.moves), result].filter(Boolean).join(' ')}\n`;
}

/* -------------------------------------------------------------------------- */
/* Review                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The first bot move that no longer came from their games, or `null` while they last. After a transposition back
 * into their games the earlier gap doesn't count.
 */
export function bookEndPly(game: SparringGame): number | null {
  const lastBook = game.moves.findLastIndex((m) => m.source === 'book');
  const end = game.moves.findIndex((m, ply) => ply > lastBook && m.source !== 'me' && m.source !== 'book');
  return end < 0 ? null : end;
}

/** My last move before `ply`: where a new try has to start. `null` if I hadn't moved yet. */
export function myMoveBefore(game: SparringGame, ply: number): number | null {
  const mine = game.moves.slice(0, ply).findLastIndex((m) => m.source === 'me');
  return mine < 0 ? null : mine;
}

export type PrepReport =
  /** I had a move ready here and played another one. */
  | { kind: 'left'; ply: number; said: Array<{ uci: string; san: string }>; repertoire: string }
  /** My prep has no answer from here on. */
  | { kind: 'ended'; ply: number }
  | { kind: 'followed' }
  /** No repertoire of mine has any of these positions. */
  | { kind: 'none' };

/** My repertoire moves by position. The one made for this opponent goes before the others of that color. */
function preparedMoves(game: SparringGame, repertoires: Repertoire[]) {
  const prepId = prepRepertoireId(game.opponent, game.platform, game.myColor);
  const mine = repertoires
    .filter((r) => r.color === game.myColor)
    .sort((a, b) => Number(b.id === prepId) - Number(a.id === prepId));
  return (fen: string): { said: Array<{ uci: string; san: string }>; repertoire: string } | null => {
    const key = normalizeFen(fen);
    const having = mine.filter((r) => (r.nodes[key]?.edges.length ?? 0) > 0);
    if (having.length === 0) return null;
    // Two general repertoires may differ, and either move is fine then.
    const asked = having[0]!.id === prepId ? having.slice(0, 1) : having;
    const said = new Map(asked.flatMap((r) => r.nodes[key]!.edges.map((e) => [e.uci, { uci: e.uci, san: e.san }])));
    return { said: [...said.values()], repertoire: asked.map((r) => r.name).join(', ') };
  };
}

/** Where I left my own repertoire, or where it ran out. */
export function prepReport(game: SparringGame, repertoires: Repertoire[]): PrepReport {
  const prepared = preparedMoves(game, repertoires);
  let known = false;
  let ended: number | null = null;
  for (const [ply, move] of game.moves.entries()) {
    if (move.source !== 'me' || ply < game.fromPly) continue;
    const prep = prepared(move.fenBefore);
    if (!prep) {
      ended ??= ply;
    } else if (!prep.said.some((m) => m.uci === move.uci)) {
      return { kind: 'left', ply, ...prep };
    } else {
      known = true;
      ended = null;
    }
  }
  if (!known) return { kind: 'none' };
  return ended === null ? { kind: 'followed' } : { kind: 'ended', ply: ended };
}

export interface MoveCheck {
  ply: number;
  lossCp: number;
  bestUci: string;
  bestSan: string;
}

/**
 * Let the engine look at my moves in the first {@link REVIEW_PLIES} plies. Moves taken over from an earlier game
 * are checked too: {@link repertoireAddition} needs them. Moves the engine has no answer for are left out.
 */
export async function checkMyMoves(
  game: SparringGame,
  evaluate: PositionEvaluator,
  { signal, onProgress }: { signal?: AbortSignal; onProgress?: (checked: number, total: number) => void } = {},
): Promise<MoveCheck[]> {
  const mine = [...game.moves.entries()].filter(
    ([ply, m]) => m.source === 'me' && ply < game.fromPly + REVIEW_PLIES,
  );
  const checks: MoveCheck[] = [];
  for (const [i, [ply, move]] of mine.entries()) {
    signal?.throwIfAborted();
    onProgress?.(i, mine.length);
    const res = await evaluateMoveWithEngine(evaluate, move.fenBefore, move.uci, signal);
    const best = res && (await evaluate(move.fenBefore, signal))?.bestMoveUci;
    if (!best) continue;
    let bestSan: string;
    try {
      bestSan = new Chess(move.fenBefore).move(best).san;
    } catch {
      continue;
    }
    checks.push({ ply, lossCp: res.evalLossCp, bestUci: best, bestSan });
  }
  onProgress?.(mine.length, mine.length);
  return checks;
}

/** My most expensive move in this game, if any was bad enough to talk about. */
export function biggestMistake(game: SparringGame, checks: MoveCheck[]): MoveCheck | null {
  let worst: MoveCheck | null = null;
  for (const c of checks) {
    if (c.ply < game.fromPly || c.lossCp < MISTAKE_CP) continue;
    if (!worst || c.lossCp > worst.lossCp) worst = c;
  }
  return worst;
}

/**
 * The line up to `mistake`, ending with the engine's better move, for adding it to the repertoire for this
 * opponent. `null` if that could clash with what is there: my repertoire already has a move in that position, or
 * the way to it left my repertoire or leads through another bad move of mine.
 */
export function repertoireAddition(
  game: SparringGame,
  mistake: MoveCheck,
  checks: MoveCheck[],
  repertoires: Repertoire[],
): LineMove[] | null {
  const prepared = preparedMoves(game, repertoires);
  const wrong = game.moves[mistake.ply];
  if (!wrong || prepared(wrong.fenBefore)) return null;
  const line = game.moves.slice(0, mistake.ply);
  for (const [ply, move] of line.entries()) {
    if (move.source !== 'me') continue;
    const prep = prepared(move.fenBefore);
    const lossCp = checks.find((c) => c.ply === ply)?.lossCp ?? Infinity;
    if (prep ? !prep.said.some((m) => m.uci === move.uci) : lossCp > MAX_MY_LOSS_CP) return null;
  }
  const board = new Chess(wrong.fenBefore);
  board.move(mistake.bestUci);
  return [
    ...line.map((m) => ({
      uci: m.uci,
      san: m.san,
      fenBefore: normalizeFen(m.fenBefore),
      fenAfter: normalizeFen(m.fenAfter),
      mine: m.source === 'me',
    })),
    {
      uci: mistake.bestUci,
      san: mistake.bestSan,
      fenBefore: normalizeFen(wrong.fenBefore),
      fenAfter: normalizeFen(board.fen()),
      mine: true,
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* Keeping the game across tabs and reloads                                   */
/* -------------------------------------------------------------------------- */

export interface SparringReview {
  /** Written down when the review starts: adding a move to the repertoire must not change it. */
  prep: PrepReport;
  /** `null` until the engine is done, `'unavailable'` if it can't be reached. */
  checks: MoveCheck[] | 'unavailable' | null;
  /** The better move was added to the repertoire. */
  added?: boolean;
}

export interface SparringSession {
  version: 1;
  /** The sparring screen is the one to show; otherwise the game waits in the background. */
  open: boolean;
  flipped: boolean;
  game: SparringGame;
  review: SparringReview | null;
}

export const SPARRING_STORAGE_KEY = 'venomrep:sparring';

/** Whether the sparring screen was open when the app was last used. */
export const hasOpenSparringGame = (): boolean => loadSparringSession()?.open === true;

/** The stored game, or `null` if there is none or it can't be read. */
export function loadSparringSession(): SparringSession | null {
  try {
    const session = JSON.parse(globalThis.localStorage.getItem(SPARRING_STORAGE_KEY) ?? 'null') as SparringSession | null;
    if (session?.version !== 1 || !STRENGTHS[session.game.strength]) return null;
    const board = new Chess();
    for (const m of session.game.moves) {
      if (board.fen() !== m.fenBefore) return null;
      board.move(m.uci);
    }
    return gameFen(session.game) === board.fen() ? session : null;
  } catch {
    return null; // no storage, or not a game
  }
}

export function saveSparringSession(session: SparringSession | null): void {
  try {
    if (session) globalThis.localStorage.setItem(SPARRING_STORAGE_KEY, JSON.stringify(session));
    else globalThis.localStorage.removeItem(SPARRING_STORAGE_KEY);
  } catch {
    // Storage full or blocked: the game goes on, it just won't survive a reload.
  }
}
