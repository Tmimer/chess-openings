import React, { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Swords } from 'lucide-react';
import { getSharedPositionEvaluator, type PositionEvaluator } from '../../core/engineEvaluator';
import { createDefaultGameIndexer, type GameBatchIndexer } from '../../core/gameIndexer';
import { getLichessToken } from '../../core/lichessToken';
import {
  addTargetsToRepertoire,
  bestCompatible,
  findOpponentTargets,
  fitsWith,
  formatLine,
  lockedMoves,
  MIN_FREQUENCY,
  MIN_GAMES,
  prepRepertoireId,
  usualMoves,
  type OpponentTarget,
  type UsualMoves,
} from '../../core/opponentPrep';
import {
  createEmptyPersonalBook,
  formatYearMonthUtc,
  personalBookSince,
  sameIndexFilters,
  streamChessComArchives,
  streamLichessPersonalGames,
} from '../../core/personalBookEngine';
import { makeFilteredFetchFn, type GameSpeed } from '../../core/speedFilter';
import { hasOpenSparringGame, loadSparringSession, saveSparringSession } from '../../core/sparring';
import type { BotEngine } from '../../core/sparringEngine';
import type { Color, GameFilters, NormalizedFen, PersonalBook, Repertoire, RepertoireNode } from '../../core/types';
import { db, type VenomRepDB } from '../../db';
import { ChessgroundBoard } from '../board/ChessgroundBoard';
import { Sparring } from '../sparring/Sparring';
import type { SparringStart } from '../sparring/SparringSetupForm';

type Platform = 'chesscom' | 'lichess';

const RANGES = [
  { months: 3, label: 'Last 3 months' },
  { months: 6, label: 'Last 6 months' },
  { months: 12, label: 'Last year' },
  { months: 0, label: 'All time' },
];

export interface OpponentPrepProps {
  repertoires: Repertoire[];
  onInjectAndDrill: (
    repertoire: Repertoire,
    drillNodes: RepertoireNode[],
    focusFen: NormalizedFen,
  ) => void | Promise<void>;
  /** Save a changed or new repertoire and stay here. */
  onSaveRepertoire?: (repertoire: Repertoire) => void;
  database?: VenomRepDB;
  streamChessComFn?: typeof streamChessComArchives;
  streamLichessFn?: typeof streamLichessPersonalGames;
  evaluate?: PositionEvaluator;
  createIndexerFn?: () => GameBatchIndexer;
  fetchFn?: typeof fetch;
  /** Plays the sparring bot's moves once the opponent's games end. */
  sparringEngine?: BotEngine;
  /** Pause before the sparring bot moves. */
  botDelayMs?: number;
}

interface Results {
  /** Lines where they go wrong; `null` until the engine check is done (or for good, if it was stopped). */
  targets: OpponentTarget[] | null;
  username: string;
  platform: Platform;
  myColor: Color;
  /** The first month (`YYYY/MM`) whose games count; missing = all of them. */
  since?: string;
  games: number;
  /** My moves already in this prep repertoire: the ticked lines have to agree with them. */
  locked: Map<string, string>;
  usual: UsualMoves[];
}

/** The position on the board: after one of their usual moves, or at the end of a line. */
interface Preview {
  id: string;
  fen: string;
  uci: string;
}

function previewOf(t: OpponentTarget): Preview {
  const last = t.line.at(-1)!;
  return { id: t.id, fen: last.fenAfter, uci: last.uci };
}

const usualId = (p: UsualMoves, uci: string) => `usual|${p.after}|${uci}`;

const percent = (value: number) => `${Math.round(value * 100)}%`;

function describe(t: OpponentTarget): string {
  const often = `Comes up in ${percent(t.frequency)} of games if you play these moves.`;
  const m = t.mistake;
  return m
    ? `${often} They play ${m.san} ${percent(m.share)} of the time here (${m.games} games), and it loses ${(m.lossCp / 100).toFixed(1)} pawns.`
    : `${often} They score ${percent(t.score)} here in ${t.games} games (usually ${percent(t.baseline)}).`;
}

/** Prepare against another player from their games, and play against a bot that opens like them. */
export function OpponentPrep({ onSaveRepertoire, sparringEngine, botDelayMs, ...prep }: OpponentPrepProps) {
  const { repertoires, database = db, evaluate } = prep;
  /** The sparring screen takes the place of the preparation; `'saved'` = go on with the stored game. */
  const [sparring, setSparring] = useState<SparringStart | 'saved' | null>(() =>
    hasOpenSparringGame() ? 'saved' : null,
  );
  const [savedGame, setSavedGame] = useState(() => loadSparringSession()?.game ?? null);
  const chip = 'rounded-lg px-3 py-2 text-sm ring-1';

  return (
    <>
      {sparring && (
        <Sparring
          start={sparring === 'saved' ? null : sparring}
          repertoires={repertoires}
          onSaveRepertoire={onSaveRepertoire}
          onClose={() => {
            setSavedGame(loadSparringSession()?.game ?? null);
            setSparring(null);
          }}
          database={database}
          engine={sparringEngine}
          evaluate={evaluate}
          botDelayMs={botDelayMs}
        />
      )}
      {/* Stays while sparring, with its results and a search that may still be running. */}
      <PrepScreen {...prep} hidden={sparring !== null} onSpar={setSparring}>
        {savedGame && (
          <div
            data-testid="saved-sparring-game"
            className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-neutral-900 p-3 ring-1 ring-white/10"
          >
            <p className="text-sm text-neutral-100">
              {savedGame.status === 'playing'
                ? `Your sparring game against ${savedGame.opponent} is waiting.`
                : `Your last sparring game was against ${savedGame.opponent}.`}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className={clsx(chip, 'bg-violet-600 text-white ring-violet-400')}
                onClick={() => setSparring('saved')}
              >
                {savedGame.status === 'playing' ? 'Go on playing' : 'See the review'}
              </button>
              <button
                type="button"
                className={clsx(chip, 'bg-neutral-800 text-neutral-300 ring-white/10')}
                onClick={() => {
                  saveSparringSession(null);
                  setSavedGame(null);
                }}
              >
                Delete it
              </button>
            </div>
          </div>
        )}
      </PrepScreen>
    </>
  );
}

type PrepScreenProps = Omit<OpponentPrepProps, 'onSaveRepertoire' | 'sparringEngine' | 'botDelayMs'> & {
  hidden: boolean;
  onSpar: (start: SparringStart) => void;
  /** Shown above the form. */
  children: ReactNode;
};

function PrepScreen({
  repertoires,
  onInjectAndDrill,
  hidden,
  onSpar,
  children,
  database = db,
  streamChessComFn = streamChessComArchives,
  streamLichessFn = streamLichessPersonalGames,
  evaluate,
  createIndexerFn = createDefaultGameIndexer,
  fetchFn = globalThis.fetch.bind(globalThis),
}: PrepScreenProps): React.ReactElement {
  const [platform, setPlatform] = useState<Platform>('chesscom');
  const [username, setUsername] = useState('');
  const [myColor, setMyColor] = useState<Color>('w');
  const [speeds, setSpeeds] = useState<GameSpeed[]>(['blitz', 'rapid']);
  const [months, setMonths] = useState(12);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<Results | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<Preview | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const busy = status !== null;
  const name = username.trim();

  const analyze = async () => {
    const controller = new AbortController();
    abort.current = controller;
    const { signal } = controller;
    setError(null);
    setResults(null);
    setPreview(null);
    setSelected(new Set());
    setStatus('Downloading games…');
    try {
      const theirColor: Color = myColor === 'w' ? 'b' : 'w';
      const now = new Date();
      // Whole months, so that the stored games stay usable for the rest of the month.
      const minDateMs = months ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1) : undefined;
      const filters: GameFilters = { speeds, ...(minDateMs === undefined ? {} : { minDateMs }) };

      // Both colors are downloaded at once: switching colors later needs no new download.
      const books = await Promise.all(
        (['w', 'b'] as const).map(async (color) => {
          const stored = await database.opponentBooks.get(`${platform}-${name.toLowerCase()}-${color}`);
          return stored?.speedsApplied && sameIndexFilters(stored, { ...filters, speeds: [...speeds].sort() })
            ? stored
            : { ...createEmptyPersonalBook({ username: name, platform, color }), speedsApplied: true };
        }),
      );
      const [white, black] = books as [PersonalBook, PersonalBook];
      const common = {
        username: name,
        book: { white, black },
        indexer: createIndexerFn(),
        signal,
        fetchFn: makeFilteredFetchFn(fetchFn, speeds),
        ...filters,
      };
      let indexed = 0;
      const onProgress = (p: { monthsCompleted: number; totalMonths: number; gamesIndexed: number }) => {
        indexed += p.gamesIndexed;
        setStatus(
          platform === 'chesscom'
            ? `Downloading month ${p.monthsCompleted} of ${p.totalMonths}…`
            : `Downloading games… ${indexed}`,
        );
      };
      try {
        if (platform === 'chesscom') await streamChessComFn({ ...common, onProgress });
        else await streamLichessFn({ ...common, onProgress, token: getLichessToken() ?? undefined });
      } finally {
        // What arrived before a stop or a failure is kept for the next run.
        await database.opponentBooks.bulkPut(books);
      }

      const theirs = theirColor === 'w' ? white : black;
      const since = minDateMs === undefined ? undefined : formatYearMonthUtc(new Date(minDateMs));
      const book = since === undefined ? theirs : personalBookSince(theirs, since);
      if (book.totalGamesIndexed === 0) {
        setError(
          `No games found for ${name} as ${theirColor === 'w' ? 'White' : 'Black'} with these time controls and dates.`,
        );
        return;
      }
      const existing = repertoires.find((r) => r.id === prepRepertoireId(name, platform, myColor));
      const locked = lockedMoves(existing);
      // Their usual moves need no engine: show them while it looks for mistakes.
      const usual = usualMoves(book);
      const found: Results = {
        targets: null,
        username: name,
        platform,
        myColor,
        ...(since === undefined ? {} : { since }),
        games: book.totalGamesIndexed,
        locked,
        usual,
      };
      setResults(found);
      const first = usual[0]?.moves[0];
      if (first) setPreview({ id: usualId(usual[0]!, first.uci), fen: first.nextFen, uci: first.uci });

      setStatus('Looking for repeated mistakes with Stockfish…');
      const targets = await findOpponentTargets(book, evaluate ?? getSharedPositionEvaluator(), {
        signal,
        locked,
        onProgress: ({ checked, total, found: count }) =>
          setStatus(`Looking for repeated mistakes with Stockfish: ${checked} of ${total} positions, ${count} found…`),
      });
      setResults({ ...found, targets });
      setSelected(new Set(bestCompatible(targets, locked).map((t) => t.id)));
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : 'The analysis failed.');
    } finally {
      if (abort.current === controller) setStatus(null);
    }
  };

  const addAndDrill = async () => {
    if (!results?.targets) return;
    const chosen = results.targets.filter((t) => selected.has(t.id));
    if (chosen.length === 0) return;
    const id = prepRepertoireId(results.username, results.platform, results.myColor);
    const { repertoire, drillNodes } = addTargetsToRepertoire({
      existing: repertoires.find((r) => r.id === id),
      targets: chosen,
      id,
      name: `Prep vs ${results.username}`,
      color: results.myColor,
    });
    await onInjectAndDrill(repertoire, drillNodes, repertoire.rootFen);
  };

  const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  const field = 'rounded-lg bg-neutral-800 px-3 py-2 text-sm text-neutral-100 ring-1 ring-white/10';
  const chip = (on: boolean) =>
    clsx(
      'rounded-lg px-3 py-2 text-sm ring-1',
      on ? 'bg-violet-600 text-white ring-violet-400' : 'bg-neutral-800 text-neutral-300 ring-white/10',
    );
  const ticked = results?.targets?.filter((t) => selected.has(t.id)) ?? [];

  return (
    <section aria-label="Prepare against a player" hidden={hidden} className="space-y-3 px-3 lg:px-0">
      {children}
      <form
        className="flex flex-wrap items-end gap-3 rounded-2xl bg-neutral-900 p-4 ring-1 ring-white/10"
        onSubmit={(e) => {
          e.preventDefault();
          if (name && speeds.length > 0 && !busy) void analyze();
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-neutral-400">
          Site
          <select className={field} value={platform} onChange={(e) => setPlatform(e.target.value as Platform)} disabled={busy}>
            <option value="chesscom">Chess.com</option>
            <option value="lichess">Lichess</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-400">
          Opponent's username
          <input className={field} value={username} onChange={(e) => setUsername(e.target.value)} disabled={busy} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-400">
          I play
          <select className={field} value={myColor} onChange={(e) => setMyColor(e.target.value as Color)} disabled={busy}>
            <option value="w">White</option>
            <option value="b">Black</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-neutral-400">
          Their games from
          <select className={field} value={months} onChange={(e) => setMonths(Number(e.target.value))} disabled={busy}>
            {RANGES.map((r) => (
              <option key={r.months} value={r.months}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <div className="flex gap-1" role="group" aria-label="Time controls">
          {(['bullet', 'blitz', 'rapid'] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={speeds.includes(s)}
              className={chip(speeds.includes(s))}
              onClick={() => setSpeeds((list) => toggle(list, s))}
              disabled={busy}
            >
              {s[0]!.toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>
        {busy ? (
          <button type="button" className={chip(false)} onClick={() => abort.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="submit" className={clsx(chip(true), 'disabled:opacity-50')} disabled={!name || speeds.length === 0}>
            Show what they play
          </button>
        )}
      </form>

      {status && (
        <p role="status" className="text-sm text-neutral-300">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg bg-red-950 p-3 text-sm text-red-200">
          {error}
        </p>
      )}

      {results && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            data-testid="start-sparring-btn"
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-2 text-sm font-semibold text-amber-100 ring-1 ring-amber-400/50 hover:bg-amber-500/30"
            onClick={() =>
              onSpar({
                opponent: results.username,
                platform: results.platform,
                myColor: results.myColor,
                ...(results.since === undefined ? {} : { since: results.since }),
              })
            }
          >
            <Swords className="h-4 w-4" aria-hidden="true" />
            Spar against {results.username}
          </button>
          <span className="text-xs text-neutral-400">Play a game against a bot that opens the way they do.</span>
        </div>
      )}

      {results && (
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <div className="min-w-0 flex-1 space-y-4">
            <section data-testid="opponent-usual-moves" aria-label="What they usually play" className="space-y-2">
              <h3 className="text-sm font-semibold text-neutral-100">What {results.username} usually plays</h3>
              {results.usual.length > 0 ? (
                <>
                  <p className="text-xs text-neutral-400">
                    From {results.games} games as {results.myColor === 'w' ? 'Black' : 'White'}, the most common
                    positions first. Moves under {percent(MIN_FREQUENCY)} are left out. Tap a move to see it on the
                    board.
                  </p>
                  <ul className="space-y-2">
                    {results.usual.map((p) => (
                      <li
                        key={p.after}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-neutral-900 p-3 ring-1 ring-white/10"
                      >
                        <span className="text-sm font-semibold text-neutral-100">
                          {p.after ? `After ${p.after}` : 'First move'}{' '}
                          <span className="text-xs font-normal text-neutral-400">({p.games} games)</span>
                        </span>
                        <div className="flex flex-wrap gap-2">
                          {p.moves.map((m) => {
                            const id = usualId(p, m.uci);
                            return (
                              <button
                                key={m.uci}
                                type="button"
                                aria-pressed={preview?.id === id}
                                className={clsx(
                                  'rounded-lg bg-neutral-800 px-3 py-2 text-sm text-neutral-100 ring-1',
                                  preview?.id === id ? 'ring-violet-400' : 'ring-white/10',
                                )}
                                onClick={() => setPreview({ id, fen: m.nextFen, uci: m.uci })}
                              >
                                <span className="font-semibold">{m.san}</span> {percent(m.share)}{' '}
                                <span className="text-xs text-neutral-400">({m.games})</span>
                              </button>
                            );
                          })}
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="text-sm text-neutral-300">
                  {results.games} games are too few to say what they usually play. Try a longer period or more time
                  controls.
                </p>
              )}
            </section>

            {results.targets && (
              <section data-testid="opponent-mistakes" aria-label="Where they go wrong" className="space-y-2">
                <h3 className="text-sm font-semibold text-neutral-100">Where they go wrong</h3>
                {results.targets.length === 0 ? (
                  <p className="text-sm text-neutral-300">
                    Nothing worth preparing, which is common. A line has to come up in at least{' '}
                    {percent(MIN_FREQUENCY)} of games, be reached {MIN_GAMES} times or more, and show a repeated
                    mistake or results too bad to be luck.
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-neutral-400">
                      The most common lines first. Lines that need a different move from you than a ticked one are
                      greyed out: untick to switch.
                    </p>
                    <ul className="space-y-2">
                      {results.targets.map((t) => {
                        const blocked = !selected.has(t.id) && !fitsWith(t, ticked, results.locked);
                        return (
                        <li
                          key={t.id}
                          data-testid="opponent-target"
                          className={clsx(
                            'flex gap-3 rounded-xl bg-neutral-900 p-3 ring-1',
                            preview?.id === t.id ? 'ring-violet-400' : 'ring-white/10',
                            blocked && 'opacity-60',
                          )}
                        >
                          <input
                            type="checkbox"
                            aria-label={`Add ${formatLine(t.line)}`}
                            checked={selected.has(t.id)}
                            disabled={blocked}
                            onChange={() =>
                              setSelected((s) => {
                                const next = new Set(s);
                                if (!next.delete(t.id)) next.add(t.id);
                                return next;
                              })
                            }
                          />
                          <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setPreview(previewOf(t))}>
                            <span className="block text-sm font-semibold text-neutral-100">{formatLine(t.line)}</span>
                            <span className="block text-xs text-neutral-400">{describe(t)}</span>
                          </button>
                        </li>
                        );
                      })}
                    </ul>
                    <button
                      type="button"
                      className={clsx(chip(true), 'disabled:opacity-50')}
                      disabled={selected.size === 0}
                      onClick={() => void addAndDrill()}
                    >
                      Add {selected.size} {selected.size === 1 ? 'line' : 'lines'} and drill
                    </button>
                  </>
                )}
              </section>
            )}
            {!results.targets && !busy && !error && (
              <p className="text-sm text-neutral-300">Stopped before the search for repeated mistakes was done.</p>
            )}
          </div>
          {preview && (
            // Stays in view below the app's sticky header (7rem at most); above the list on a phone.
            <div className="sticky top-28 z-10 order-first w-full shrink-0 bg-neutral-950 py-2 lg:order-none lg:max-w-sm lg:py-0">
              <div className="mx-auto max-w-56 lg:max-w-none">
                <ChessgroundBoard
                  fen={preview.fen}
                  orientation={results.myColor}
                  lastMove={[preview.uci.slice(0, 2), preview.uci.slice(2, 4)]}
                />
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
