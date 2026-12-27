import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowLeft, ChevronLeft, ChevronRight, ClipboardCheck, Flag, FlipVertical2, Undo2 } from 'lucide-react';
import type { PositionEvaluator } from '../../core/engineEvaluator';
import { addTargetsToRepertoire, prepRepertoireId, type LineMove } from '../../core/opponentPrep';
import { STANDARD_START_FEN } from '../../core/pgnCompiler';
import {
  canTakeBack,
  gameFen,
  isMyTurn,
  loadSparringSession,
  moveLabel,
  otherColor,
  playMyMove,
  saveSparringSession,
  STRENGTHS,
  type SparringGame,
  type SparringSession,
} from '../../core/sparring';
import type { BotEngine } from '../../core/sparringEngine';
import type { Repertoire } from '../../core/types';
import type { VenomRepDB } from '../../db';
import { isPromotionMove, legalDests } from '../board/chessUtils';
import { ChessgroundBoard } from '../board/ChessgroundBoard';
import { PromotionPicker, type PromotionPiece } from '../board/PromotionPicker';
import { uciToArrow } from '../board/shapes';
import { isCapture, playSound, readSoundMuted } from '../drill/sounds';
import { CopyPgnButton, SparringReview, type ReviewFocus } from './SparringReview';
import { SparringSetupForm, type SparringStart } from './SparringSetupForm';
import { useSparring } from './useSparring';

export interface SparringProps {
  /** Who to set up a game against, or `null` to go on with the stored game. */
  start: SparringStart | null;
  repertoires: Repertoire[];
  /** Save a changed or new repertoire. Without it nothing can be added. */
  onSaveRepertoire?: (repertoire: Repertoire) => void;
  onClose: () => void;
  database: VenomRepDB;
  engine?: BotEngine;
  evaluate?: PositionEvaluator;
  botDelayMs?: number;
}

const toolButton =
  'flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl bg-white/5 px-1 py-1.5 text-[11px] font-medium leading-tight text-neutral-100 transition-colors enabled:hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35 lg:min-h-12 lg:flex-row lg:gap-2 lg:px-3 lg:text-sm';
const smallButton =
  'rounded-lg bg-white/5 px-3 py-2 text-sm font-medium text-neutral-100 ring-1 ring-white/10 hover:bg-white/10';
const primaryButton = 'rounded-lg bg-violet-600 px-3 py-2 text-sm font-semibold text-white ring-1 ring-violet-400 hover:bg-violet-500';

/** A game against another player's openings: setting it up, playing it and looking back at it. */
export function Sparring({ start, onClose, database, ...rest }: SparringProps) {
  const sparring = useSparring({ resume: start === null, database, ...rest });
  const { session, dispatch } = sparring;
  /** For the next game: from the prep screen, or the game before. */
  const [next, setNext] = useState<SparringStart | null>(start);
  const [unfinished] = useState(() => (start ? loadSparringSession() : null));
  const opponent = session?.game.opponent ?? next?.opponent;

  const close = () => {
    // The game stays, and the prep screen offers to go on with it.
    if (session) saveSparringSession({ ...session, open: false });
    onClose();
  };

  return (
    <section aria-label="Sparring" data-testid="sparring" className="max-w-6xl space-y-3 px-3 lg:px-0">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={close}
          className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 ring-1 ring-white/10 hover:bg-white/10"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back
        </button>
        <h2 className="min-w-0 truncate text-sm font-semibold text-neutral-100">
          Sparring{opponent ? ` against ${opponent}` : ''}
        </h2>
        {session && (
          <span className="ml-auto shrink-0 text-xs text-neutral-400">
            {session.game.myColor === 'w' ? 'White' : 'Black'} · {STRENGTHS[session.game.strength].label}
          </span>
        )}
      </div>
      {session ? (
        <SparringBoard
          key={session.game.seed}
          {...sparring}
          {...rest}
          session={session}
          onNewGame={() => {
            setNext(session.game);
            saveSparringSession(null);
            dispatch({ type: 'close' });
          }}
        />
      ) : next ? (
        <SparringSetupForm
          start={next}
          database={database}
          {...(unfinished?.game.status === 'playing' && next === start ? { unfinishedAgainst: unfinished.game.opponent } : {})}
          onStart={(setup) => dispatch({ type: 'start', setup })}
        />
      ) : (
        <p className="text-sm text-neutral-300">There is no game to go on with.</p>
      )}
    </section>
  );
}

type SparringBoardProps = Omit<ReturnType<typeof useSparring>, 'session'> &
  Pick<SparringProps, 'repertoires' | 'onSaveRepertoire'> & { session: SparringSession; onNewGame: () => void };

function resultText({ status, outcome, myColor, opponent, moves }: SparringGame): string {
  const count = Math.ceil(moves.length / 2);
  if (status === 'stopped') return `Stopped after ${count} ${count === 1 ? 'move' : 'moves'}.`;
  if (outcome?.result === '1/2-1/2') return `Draw: ${outcome.reason}.`;
  if (outcome?.reason === 'you resigned') return `You resigned. ${opponent} wins.`;
  const won = outcome?.result === (myColor === 'w' ? '1-0' : '0-1');
  return `${won ? 'You win' : `${opponent} wins`} by ${outcome?.reason}.`;
}

function SparringBoard({
  session,
  dispatch,
  bookStatus,
  progress,
  engineFailed,
  retryEngine,
  playWithoutEngine,
  repertoires,
  onSaveRepertoire,
  onNewGame,
}: SparringBoardProps) {
  const { game, review, flipped } = session;
  const { opponent, moves } = game;
  const playing = game.status === 'playing';
  const fen = gameFen(game);
  const myTurn = playing && isMyTurn(game) && bookStatus === 'ready';

  const [promotion, setPromotion] = useState<{ from: string; to: string } | null>(null);
  const [bounce, setBounce] = useState(0);
  const [resigning, setResigning] = useState(false);
  /** In the review: how many moves are on the board, and what the arrows show. */
  const [shownPly, setShownPly] = useState<number | null>(null);
  const [focus, setFocus] = useState<ReviewFocus | null>(null);

  // On a phone the board and what is said about it only fit on the screen together without what is above them.
  const top = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (window.matchMedia?.('(max-width: 1023px)').matches) top.current?.scrollIntoView({ block: 'start' });
  }, [playing]);

  const ply = playing ? moves.length : (shownPly ?? moves.length);
  const shownFen = ply === moves.length ? fen : ply === 0 ? STANDARD_START_FEN : moves[ply - 1]!.fenAfter;
  const lastUci = moves[ply - 1]?.uci;
  const lastMove = useMemo<[string, string] | undefined>(
    () => (lastUci ? [lastUci.slice(0, 2), lastUci.slice(2, 4)] : undefined),
    [lastUci],
  );
  const dests = useMemo(() => (myTurn ? legalDests(fen) : undefined), [myTurn, fen]);
  const shapes = useMemo(
    () =>
      playing || !focus
        ? []
        : [
            ...(focus.myMoveUci ? [uciToArrow(focus.myMoveUci, focus.betterUcis.length > 0 ? 'red' : 'blue')] : []),
            ...focus.betterUcis.map((uci) => uciToArrow(uci, 'green')),
          ].filter((s) => s !== null),
    [playing, focus],
  );

  const commit = (uci: string) => {
    const after = playMyMove(game, uci);
    if (after === game) {
      setBounce((b) => b + 1);
      return;
    }
    dispatch({ type: 'my-move', uci });
    setResigning(false);
    playSound(isCapture(fen, gameFen(after)) ? 'capture' : 'move', readSoundMuted());
  };
  const onMove = (from: string, to: string) => {
    if (isPromotionMove(fen, from, to)) setPromotion({ from, to });
    else commit(`${from}${to}`);
  };
  const onPromote = (piece: PromotionPiece | null) => {
    setPromotion(null);
    if (promotion && piece) commit(`${promotion.from}${promotion.to}${piece}`);
    else setBounce((b) => b + 1);
  };
  const step = (to: number) => {
    setFocus(null);
    setShownPly(Math.max(0, Math.min(moves.length, to)));
  };

  const addLine = (line: LineMove[]) => {
    const id = prepRepertoireId(opponent, game.platform, game.myColor);
    const { repertoire } = addTargetsToRepertoire({
      existing: repertoires.find((r) => r.id === id),
      targets: [{ line }],
      id,
      name: `Prep vs ${opponent}`,
      color: game.myColor,
    });
    onSaveRepertoire?.(repertoire);
    dispatch({ type: 'added' });
  };

  const { strength, usualOnly, myColor, platform, since } = game;
  const rematch = () =>
    dispatch({
      type: 'start',
      setup: { opponent, platform, ...(since ? { since } : {}), myColor, strength, usualOnly },
    });

  return (
    <div ref={top} className="flex scroll-mt-28 flex-col gap-3 lg:flex-row lg:items-start lg:gap-5">
      <div
        className={clsx(
          'lg:w-[min(64vh,430px)] lg:flex-none xl:w-[min(70vh,520px)]',
          // In the review the board stays in view below the app's header, small enough on a phone to read on.
          !playing && 'sticky top-27 z-10 -mx-1 bg-neutral-950 px-[calc(50%-7rem)] py-2 lg:top-20 lg:mx-0 lg:p-0',
        )}
      >
        <ChessgroundBoard
          fen={shownFen}
          orientation={flipped ? otherColor(myColor) : myColor}
          dests={dests}
          movableColor={myColor}
          lastMove={lastMove}
          shapes={shapes}
          resetToken={bounce}
          onMove={onMove}
          className="overflow-hidden rounded-lg shadow-xl"
        >
          {promotion && myTurn && <PromotionPicker onChoose={onPromote} />}
        </ChessgroundBoard>
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {playing ? (
          <>
            {bookStatus === 'missing' ? (
              <Notice>
                {opponent}'s games are no longer on this device. Go back and press "Show what they play" to download
                them again, then return to this game.
              </Notice>
            ) : engineFailed ? (
              <Notice
                actions={
                  <>
                    <button type="button" className={smallButton} onClick={retryEngine}>
                      Try again
                    </button>
                    <button type="button" className={smallButton} onClick={playWithoutEngine}>
                      Go on with simple moves
                    </button>
                  </>
                }
              >
                {opponent}'s games end here, and Stockfish isn't answering. You can go on against a much simpler
                engine, or stop and look at the game.
              </Notice>
            ) : (
              <Status game={game} loading={bookStatus === 'loading'} />
            )}

            {resigning ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl bg-neutral-900 p-3 ring-1 ring-white/10">
                <span className="text-sm text-neutral-100">Resign this game?</span>
                <button
                  type="button"
                  className="rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-500"
                  onClick={() => dispatch({ type: 'resign' })}
                >
                  Yes, resign
                </button>
                <button type="button" className={smallButton} onClick={() => setResigning(false)}>
                  Play on
                </button>
              </div>
            ) : (
              <div className="flex gap-1.5" role="group" aria-label="Game actions">
                <button
                  type="button"
                  className={toolButton}
                  disabled={!canTakeBack(game)}
                  onClick={() => {
                    setPromotion(null);
                    dispatch({ type: 'take-back' });
                  }}
                >
                  <Undo2 className="h-5 w-5" aria-hidden="true" />
                  Take back
                </button>
                <button type="button" className={toolButton} onClick={() => dispatch({ type: 'flip' })}>
                  <FlipVertical2 className="h-5 w-5" aria-hidden="true" />
                  Flip board
                </button>
                <button type="button" className={toolButton} onClick={() => setResigning(true)}>
                  <Flag className="h-5 w-5" aria-hidden="true" />
                  Resign
                </button>
                <button
                  type="button"
                  className={toolButton}
                  disabled={!moves.some((m) => m.source === 'me')}
                  onClick={() => dispatch({ type: 'stop' })}
                >
                  <ClipboardCheck className="h-5 w-5" aria-hidden="true" />
                  Stop and review
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 data-testid="sparring-result" className="text-base font-semibold text-neutral-100">
                {resultText(game)}
              </h3>
              <div className="flex gap-1.5" role="group" aria-label="Step through the game">
                <button type="button" aria-label="Previous move" className={smallButton} disabled={ply === 0} onClick={() => step(ply - 1)}>
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Next move"
                  className={smallButton}
                  disabled={ply === moves.length}
                  onClick={() => step(ply + 1)}
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
                <button type="button" aria-label="Flip board" className={smallButton} onClick={() => dispatch({ type: 'flip' })}>
                  <FlipVertical2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
            {review && (
              <SparringReview
                game={game}
                review={review}
                repertoires={repertoires}
                progress={progress}
                focusId={focus?.id}
                onFocus={(f) => {
                  setFocus(f);
                  setShownPly(f.ply);
                }}
                onTryAgain={(from) => dispatch({ type: 'restart-from', ply: from })}
                onCheckAgain={() => dispatch({ type: 'check-again' })}
                {...(onSaveRepertoire ? { onAddLine: addLine } : {})}
              />
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={primaryButton} onClick={rematch}>
                Rematch
              </button>
              {game.status === 'stopped' && (
                <button type="button" className={smallButton} onClick={() => dispatch({ type: 'continue' })}>
                  Continue this game
                </button>
              )}
              <button type="button" className={smallButton} onClick={onNewGame}>
                New game
              </button>
              <CopyPgnButton game={game} className={smallButton} />
            </div>
          </>
        )}
        <MoveList game={game} shownPly={ply} />
      </div>
    </div>
  );
}

function Notice({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div role="alert" className="space-y-2 rounded-xl bg-amber-500/10 p-3 text-sm text-amber-100 ring-1 ring-amber-400/40">
      <p>{children}</p>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** What the bot just played and where it came from. Says nothing about the move it is about to play. */
function Status({ game, loading }: { game: SparringGame; loading: boolean }) {
  const { moves, opponent } = game;
  const ply = moves.findLastIndex((m) => m.source !== 'me');
  const last = moves[ply];
  const inBook = last?.source === 'book';
  const justLeft = last && !inBook && !moves.slice(0, ply).some((m) => m.source === 'engine' || m.source === 'simple');
  const engine = last?.source === 'simple' ? 'a simple engine' : `Stockfish (${STRENGTHS[game.strength].label})`;

  return (
    <div
      role="status"
      data-testid="sparring-status"
      className={clsx(
        'min-h-18 rounded-xl p-3 ring-1',
        justLeft ? 'bg-amber-500/10 ring-amber-400/40' : 'bg-neutral-900 ring-white/10',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-neutral-100">
          {loading
            ? `Loading ${opponent}'s games…`
            : !isMyTurn(game)
              ? `${opponent} is thinking…`
              : last
                ? `${opponent} played ${moveLabel(ply, last.san)}`
                : 'Your move'}
        </span>
        {last && (
          <span
            data-testid="sparring-book-badge"
            className={clsx(
              'shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1',
              inBook ? 'bg-emerald-500/15 text-emerald-200 ring-emerald-400/30' : 'bg-amber-500/20 text-amber-200 ring-amber-400/40',
            )}
          >
            {inBook ? 'In book' : 'Out of book'}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-neutral-400">
        {!last
          ? `${opponent} will answer from their own games.`
          : !isMyTurn(game)
            ? '\u00a0'
            : inBook
              ? `Played in ${last.games} of ${last.total} games.`
              : justLeft
                ? `You have left ${opponent}'s games. From here on ${engine} plays for them.`
                : `Not from their games: ${engine} plays for them.`}
      </p>
    </div>
  );
}

function MoveList({ game, shownPly }: { game: SparringGame; shownPly: number }) {
  if (game.moves.length === 0) return null;
  return (
    <ol
      aria-label="Moves"
      data-testid="sparring-moves"
      className="flex max-h-40 flex-wrap gap-x-1.5 gap-y-1 overflow-y-auto rounded-xl bg-neutral-900 p-3 font-mono text-xs ring-1 ring-white/10 lg:max-h-none"
    >
      {game.moves.map((m, ply) => (
        <li
          key={ply}
          aria-current={ply === shownPly - 1 ? 'step' : undefined}
          className={clsx('rounded px-1', ply === shownPly - 1 ? 'bg-violet-600/40 text-white' : 'text-neutral-300')}
        >
          {ply % 2 === 0 && <span className="text-neutral-500">{ply / 2 + 1}. </span>}
          {m.san}
        </li>
      ))}
    </ol>
  );
}
