import { useState } from 'react';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { formatLine, type LineMove } from '../../core/opponentPrep';
import {
  biggestMistake,
  bookEndPly,
  gamePgn,
  moveLabel,
  myMoveBefore,
  repertoireAddition,
  type SparringGame,
  type SparringReview as Review,
} from '../../core/sparring';
import type { Repertoire } from '../../core/types';

/** A moment of the game to show on the board: the position before move `ply`, with my move and better ones. */
export interface ReviewFocus {
  id: string;
  ply: number;
  myMoveUci?: string;
  betterUcis: string[];
}

export interface SparringReviewProps {
  game: SparringGame;
  review: Review;
  repertoires: Repertoire[];
  progress: { checked: number; total: number } | null;
  focusId: string | undefined;
  onFocus: (focus: ReviewFocus) => void;
  onTryAgain: (ply: number) => void;
  onCheckAgain: () => void;
  /** Leave out to hide "Add … to my repertoire". */
  onAddLine?: (line: LineMove[]) => void;
}

const button =
  'inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-1.5 text-xs font-medium text-neutral-100 ring-1 ring-white/10 hover:bg-white/10';

function Item({
  title,
  testId,
  focused,
  onShow,
  children,
  actions,
}: {
  title: string;
  testId: string;
  focused: boolean;
  onShow?: () => void;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li
      data-testid={testId}
      className={clsx('space-y-2 rounded-xl bg-neutral-900 p-3 ring-1', focused ? 'ring-violet-400' : 'ring-white/10')}
    >
      <h4 className="text-xs font-medium text-neutral-400">{title}</h4>
      <p className="text-sm text-neutral-100">{children}</p>
      {(onShow || actions) && (
        <div className="flex flex-wrap gap-2">
          {onShow && (
            <button type="button" aria-pressed={focused} className={button} onClick={onShow}>
              Show on board
            </button>
          )}
          {actions}
        </div>
      )}
    </li>
  );
}

const pawns = (cp: number) => (cp / 100).toFixed(1);

/** What happened: where their games ended, where I left my prep, and my biggest mistake. */
export function SparringReview({
  game,
  review,
  repertoires,
  progress,
  focusId,
  onFocus,
  onTryAgain,
  onCheckAgain,
  onAddLine,
}: SparringReviewProps) {
  const { prep, checks } = review;
  const show = (id: string, ply: number, myMoveUci?: string, betterUcis: string[] = []) => ({
    focused: focusId === id,
    onShow: () => onFocus({ id, ply, betterUcis, ...(myMoveUci ? { myMoveUci } : {}) }),
  });
  const tryAgain = (ply: number) => (
    <button type="button" className={button} onClick={() => onTryAgain(ply)}>
      Try again from here
    </button>
  );
  const label = (ply: number) => moveLabel(ply, game.moves[ply]!.san);

  const bookEnd = bookEndPly(game);
  const beforeEnd = bookEnd === null ? null : myMoveBefore(game, bookEnd);
  const botMoved = game.moves.some((m) => m.source !== 'me');

  const mistake = Array.isArray(checks) ? biggestMistake(game, checks) : null;
  const addition = mistake && Array.isArray(checks) ? repertoireAddition(game, mistake, checks, repertoires) : null;
  const checkedMoves = Array.isArray(checks) ? checks.filter((c) => c.ply >= game.fromPly).length : 0;
  const better = mistake ? moveLabel(mistake.ply, mistake.bestSan) : '';

  return (
    <ul className="space-y-2" data-testid="sparring-review">
      {botMoved && (
        <Item
          title={`${game.opponent}'s games`}
          testId="review-book-end"
          {...(beforeEnd === null
            ? { focused: false }
            : { ...show('book-end', beforeEnd, game.moves[beforeEnd]!.uci), actions: tryAgain(beforeEnd) })}
        >
          {bookEnd === null
            ? `You stayed in ${game.opponent}'s games the whole way.`
            : beforeEnd === null
              ? `${game.opponent} had no game to follow from the first move.`
              : `They ended after your ${label(beforeEnd)}. From ${label(bookEnd)} on it was the engine playing.`}
        </Item>
      )}

      {prep.kind === 'left' ? (
        <Item
          title="Your repertoire"
          testId="review-prep"
          {...show('prep', prep.ply, game.moves[prep.ply]!.uci, prep.said.map((m) => m.uci))}
          actions={tryAgain(prep.ply)}
        >
          You left it with {label(prep.ply)}. It says{' '}
          <strong>{prep.said.map((m) => moveLabel(prep.ply, m.san)).join(' or ')}</strong> ({prep.repertoire}).
        </Item>
      ) : (
        <Item
          title="Your repertoire"
          testId="review-prep"
          {...(prep.kind === 'ended' ? show('prep', prep.ply) : { focused: false })}
        >
          {prep.kind === 'followed'
            ? 'You followed it the whole way.'
            : prep.kind === 'none'
              ? 'It has none of these positions.'
              : `You followed it until it ran out${
                  prep.ply > 0 ? ` after ${label(prep.ply - 1)}` : ''
                }: there is no answer ready.`}
        </Item>
      )}

      {mistake ? (
        <Item
          title="Your biggest mistake"
          testId="review-mistake"
          {...show('mistake', mistake.ply, game.moves[mistake.ply]!.uci, [mistake.bestUci])}
          actions={
            <>
              {tryAgain(mistake.ply)}
              {onAddLine &&
                (review.added ? (
                  <span role="status" className="self-center text-xs text-emerald-300">
                    Added to your repertoire against {game.opponent}
                  </span>
                ) : (
                  addition && (
                    <button type="button" className={button} onClick={() => onAddLine(addition)} title={formatLine(addition)}>
                      Add {better} to my repertoire
                    </button>
                  )
                ))}
            </>
          }
        >
          {label(mistake.ply)} lost {pawns(mistake.lossCp)} pawns. Better was <strong>{better}</strong>.
        </Item>
      ) : (
        <Item
          title="Your biggest mistake"
          testId="review-mistake"
          focused={false}
          actions={
            checks === 'unavailable' ? (
              <button type="button" className={button} onClick={onCheckAgain}>
                Check again
              </button>
            ) : undefined
          }
        >
          {checks === null ? (
            <span role="status">
              Stockfish is checking your moves{progress ? `: ${progress.checked} of ${progress.total}` : ''}…
            </span>
          ) : checks === 'unavailable' ? (
            "Stockfish isn't answering, so your moves were not checked."
          ) : checkedMoves === 0 ? (
            'You made no move in this game.'
          ) : (
            `None worth mentioning in your first ${checkedMoves === 1 ? 'move' : `${checkedMoves} moves`}.`
          )}
        </Item>
      )}
    </ul>
  );
}

/** Copies the game; where the browser forbids that (no https), the text is shown for copying by hand. */
export function CopyPgnButton({ game, className }: { game: SparringGame; className: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const copy = async () => {
    try {
      await globalThis.navigator.clipboard.writeText(gamePgn(game));
      setState('copied');
    } catch {
      setState('manual');
    }
  };
  return (
    <>
      <button type="button" className={className} onClick={() => void copy()}>
        {state === 'copied' ? 'PGN copied' : 'Copy PGN'}
      </button>
      {state === 'manual' && (
        <textarea
          readOnly
          rows={6}
          aria-label="PGN of the game"
          value={gamePgn(game)}
          onFocus={(e) => e.target.select()}
          className="w-full rounded-lg bg-neutral-900 p-2 font-mono text-xs text-neutral-200 ring-1 ring-white/15"
        />
      )}
    </>
  );
}
