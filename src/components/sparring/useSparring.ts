import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { getAnalysisStockfishBridge, getSharedPositionEvaluator, type PositionEvaluator } from '../../core/engineEvaluator';
import { personalBookSince } from '../../core/personalBookEngine';
import {
  applyBotReply,
  checkMyMoves,
  chooseBookMove,
  gameFen,
  isMyTurn,
  loadSparringSession,
  otherColor,
  prepReport,
  saveSparringSession,
  seededRandom,
  STRENGTHS,
  type SparringSetup,
} from '../../core/sparring';
import {
  createBotEngine,
  createSimpleBotEngine,
  EngineUnavailableError,
  type BotEngine,
} from '../../core/sparringEngine';
import type { PersonalBook, Repertoire } from '../../core/types';
import type { VenomRepDB } from '../../db';
import { isCapture, playSound, readSoundMuted } from '../drill/sounds';
import { sparringReducer } from './sparringSession';

/** The review gives up when the engine is silent for this long. */
const REVIEW_TIMEOUT_MS = 45_000;

export type BookState = { status: 'loading' | 'missing'; book: null } | { status: 'ready'; book: PersonalBook };

/** Their downloaded games for the color they play against me. */
export function useOpponentBook(
  database: VenomRepDB,
  setup: Pick<SparringSetup, 'opponent' | 'platform' | 'myColor' | 'since'> | undefined,
): BookState {
  const id = setup && `${setup.platform}-${setup.opponent.toLowerCase()}-${otherColor(setup.myColor)}`;
  const since = setup?.since;
  const key = `${id}|${since}`;
  const [loaded, setLoaded] = useState<{ key: string; book: PersonalBook | null } | null>(null);
  useEffect(() => {
    if (!id) return;
    let current = true;
    void database.opponentBooks
      .get(id)
      .catch(() => undefined)
      .then((stored) => {
        const book = stored && since ? personalBookSince(stored, since) : stored;
        if (current) setLoaded({ key, book: book && book.totalGamesIndexed > 0 ? book : null });
      });
    return () => {
      current = false;
    };
  }, [database, id, since, key]);

  if (loaded?.key !== key) return { status: 'loading', book: null };
  return loaded.book ? { status: 'ready', book: loaded.book } : { status: 'missing', book: null };
}

export interface UseSparringOptions {
  /** Begin with the game kept from last time. */
  resume: boolean;
  repertoires: Repertoire[];
  database: VenomRepDB;
  engine?: BotEngine;
  evaluate?: PositionEvaluator;
  /** Pause before the bot moves (default: about half a second to a second). */
  botDelayMs?: number;
}

/** The running game: plays the bot's moves, keeps the game stored, and has it reviewed at the end. */
export function useSparring({ resume, repertoires, database, engine, evaluate, botDelayMs }: UseSparringOptions) {
  const [session, dispatch] = useReducer(sparringReducer, null, () => (resume ? loadSparringSession() : null));
  const game = session?.game;
  const review = session?.review ?? null;
  const { status: bookStatus, book } = useOpponentBook(database, game);

  useEffect(() => {
    if (session) saveSparringSession(session);
  }, [session]);

  /* ------------------------------- the bot ------------------------------- */

  const [stockfish] = useState<BotEngine>(() => engine ?? createBotEngine());
  const [simple] = useState<BotEngine>(createSimpleBotEngine);
  /** The position Stockfish had no answer for: the user says how to go on. */
  const [failedAt, setFailedAt] = useState<string | null>(null);
  const [useSimple, setUseSimple] = useState(false);
  useEffect(
    () => () => {
      stockfish.dispose();
      simple.dispose();
    },
    [stockfish, simple],
  );
  const playing = game?.status === 'playing';
  useEffect(() => {
    if (playing) stockfish.warmUp();
  }, [playing, stockfish]);

  // The bot starts again for a new position, not for every new session object.
  const latest = useRef(game);
  useEffect(() => {
    latest.current = game;
  });

  const position = game && `${game.seed}|${gameFen(game)}`;
  const botToMove = playing && !isMyTurn(game);
  const engineFailed = botToMove && failedAt === position;
  useEffect(() => {
    const game = latest.current;
    if (!botToMove || !position || !game || !book || engineFailed) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { seed, usualOnly } = game;
    const fen = gameFen(game);

    const answer = async () => {
      const delayMs = botDelayMs ?? 450 + 550 * seededRandom(seed + game.moves.length)();
      const pause = new Promise((resolve) => setTimeout(resolve, delayMs));
      const known = chooseBookMove(book, fen, { seed, usualOnly });
      const reply = known
        ? { seed, fen, uci: known.uci, source: 'book' as const, games: known.games, total: known.total }
        : {
            seed,
            fen,
            uci: await (useSimple ? simple : stockfish).bestMove(fen, STRENGTHS[game.strength].elo, signal),
            source: useSimple ? ('simple' as const) : ('engine' as const),
          };
      await pause;
      if (signal.aborted) return;
      const after = applyBotReply(game, reply);
      // Without this the game would wait forever for a move that was refused.
      if (after === game) throw new EngineUnavailableError();
      dispatch({ type: 'bot-reply', reply });
      playSound(isCapture(fen, gameFen(after)) ? 'capture' : 'move', readSoundMuted());
    };
    answer().catch(() => {
      if (!signal.aborted) setFailedAt(position);
    });
    return () => controller.abort();
  }, [position, botToMove, book, engineFailed, useSimple, stockfish, simple, botDelayMs]);

  /* ------------------------------ the review ----------------------------- */

  // Before the browser paints, so that the ended game never shows without its review.
  useLayoutEffect(() => {
    if (game && !playing && !review) dispatch({ type: 'review', prep: prepReport(game, repertoires) });
  }, [game, playing, review, repertoires]);

  const [progress, setProgress] = useState<{ checked: number; total: number } | null>(null);
  const checking = review?.checks === null;
  useEffect(() => {
    if (!checking || !game) return;
    const controller = new AbortController();
    const giveUp = () => {
      controller.abort();
      dispatch({ type: 'checked', game, checks: 'unavailable' });
    };
    let watchdog = setTimeout(giveUp, REVIEW_TIMEOUT_MS);
    checkMyMoves(game, evaluate ?? getSharedPositionEvaluator(), {
      signal: controller.signal,
      onProgress: (checked, total) => {
        if (controller.signal.aborted) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(giveUp, REVIEW_TIMEOUT_MS);
        setProgress({ checked, total });
      },
    })
      .then((checks) => {
        const standIn = !evaluate && getAnalysisStockfishBridge().isFallbackEngine;
        const silent = checks.length === 0 && game.moves.some((m) => m.source === 'me');
        if (!controller.signal.aborted) {
          dispatch({ type: 'checked', game, checks: standIn || silent ? 'unavailable' : checks });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) dispatch({ type: 'checked', game, checks: 'unavailable' });
      })
      .finally(() => clearTimeout(watchdog));
    return () => {
      clearTimeout(watchdog);
      controller.abort();
    };
  }, [checking, game, evaluate]);

  return {
    session,
    dispatch,
    bookStatus,
    progress,
    engineFailed,
    retryEngine: () => setFailedAt(null),
    playWithoutEngine: () => {
      setUseSimple(true);
      setFailedAt(null);
    },
  };
}
