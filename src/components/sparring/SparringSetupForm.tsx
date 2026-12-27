import { useState } from 'react';
import clsx from 'clsx';
import {
  defaultStrength,
  STRENGTHS,
  usualOpponentRating,
  type SparringSetup,
  type Strength,
} from '../../core/sparring';
import type { Color } from '../../core/types';
import type { VenomRepDB } from '../../db';
import { useOpponentBook } from './useSparring';

/** Who to play; the rest has defaults. */
export type SparringStart = Pick<SparringSetup, 'opponent' | 'platform' | 'since' | 'myColor'> & Partial<SparringSetup>;

export interface SparringSetupFormProps {
  start: SparringStart;
  database: VenomRepDB;
  /** Name of the opponent in a game that starting a new one would replace. */
  unfinishedAgainst?: string;
  onStart: (setup: SparringSetup) => void;
}

const colorName = (c: Color) => (c === 'w' ? 'White' : 'Black');

export function SparringSetupForm({ start, database, unfinishedAgainst, onStart }: SparringSetupFormProps) {
  const [myColor, setMyColor] = useState<Color>(start.myColor);
  const [picked, setPicked] = useState<Strength | null>(start.strength ?? null);
  const [usualOnly, setUsualOnly] = useState(start.usualOnly ?? false);
  const { opponent, platform, since } = start;
  const { status, book } = useOpponentBook(database, { opponent, platform, since, myColor });

  const rating = book ? usualOpponentRating(book) : null;
  const strength = picked ?? defaultStrength(rating);
  const theirColor = colorName(myColor === 'w' ? 'b' : 'w');
  const chip = (on: boolean) =>
    clsx(
      'rounded-lg px-3 py-2 text-sm ring-1',
      on ? 'bg-violet-600 text-white ring-violet-400' : 'bg-neutral-800 text-neutral-300 ring-white/10',
    );

  return (
    <form
      data-testid="sparring-setup"
      className="max-w-xl space-y-4 rounded-2xl bg-neutral-900 p-4 ring-1 ring-white/10"
      onSubmit={(e) => {
        e.preventDefault();
        if (book) onStart({ opponent, platform, ...(since ? { since } : {}), myColor, strength, usualOnly });
      }}
    >
      <p className="text-sm text-neutral-300">
        A real game: {opponent} plays the moves from their own games, each as often as they really played it. Once
        their games end, Stockfish takes over.
      </p>

      <fieldset>
        <legend className="mb-1 text-xs text-neutral-400">I play</legend>
        <div className="flex flex-wrap items-center gap-2">
          {(['w', 'b'] as const).map((c) => (
            <button key={c} type="button" aria-pressed={myColor === c} className={chip(myColor === c)} onClick={() => setMyColor(c)}>
              {colorName(c)}
            </button>
          ))}
          <span role="status" className="text-xs text-neutral-400">
            {status === 'loading'
              ? 'Loading their games…'
              : book
                ? `${book.totalGamesIndexed} ${book.totalGamesIndexed === 1 ? 'game' : 'games'} by ${opponent} as ${theirColor}`
                : `No downloaded games by ${opponent} as ${theirColor}`}
          </span>
        </div>
      </fieldset>

      <fieldset>
        <legend className="mb-1 text-xs text-neutral-400">Stockfish plays on at</legend>
        <div className="flex flex-wrap items-center gap-2">
          {(Object.keys(STRENGTHS) as Strength[]).map((s) => (
            <button key={s} type="button" aria-pressed={strength === s} className={chip(strength === s)} onClick={() => setPicked(s)}>
              {STRENGTHS[s].label}
            </button>
          ))}
          <span className="text-xs text-neutral-400">
            About {STRENGTHS[strength].elo}.{rating === null ? '' : ` Their opponents are rated ${rating} on average.`}
          </span>
        </div>
      </fieldset>

      <label className="flex items-center gap-2 text-sm text-neutral-200">
        <input type="checkbox" checked={usualOnly} onChange={(e) => setUsualOnly(e.target.checked)} />
        <span>
          Their usual moves only <span className="text-xs text-neutral-400">(always the most common one)</span>
        </span>
      </label>

      {unfinishedAgainst && (
        <p className="text-xs text-amber-200">This replaces your unfinished game against {unfinishedAgainst}.</p>
      )}
      <button type="submit" disabled={!book} className={clsx(chip(true), 'font-semibold disabled:opacity-50')}>
        Start the game
      </button>
    </form>
  );
}
