/** Start-up and sync against a real (in-memory) database: stored reviews must survive both. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createEmptyCard, fsrs, Rating } from 'ts-fsrs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import type { ChessgroundBoardProps } from './components/board/ChessgroundBoard';
import { fromFsrsCard } from './core/types';
import type { NormalizedFen, Repertoire } from './core/types';
import { db, ensureSeedRepertoiresLoaded, exportBackupJson, getRepertoireById, saveRepertoire } from './db';

const board = vi.hoisted(() => ({ props: null as unknown as ChessgroundBoardProps }));
vi.mock('./components/board/ChessgroundBoard', () => ({
  ChessgroundBoard: (props: ChessgroundBoardProps) => {
    board.props = props;
    return <div data-testid="board" />;
  },
}));

const MORRA = 'seed-smith-morra-gambit';

/** Mark every position as reviewed just now (nothing due), except `stillDue`. */
async function reviewEverything(stillDue: NormalizedFen[] = []): Promise<Repertoire> {
  const rep = (await getRepertoireById(MORRA))!;
  const now = new Date();
  const nodes = { ...rep.nodes };
  for (const node of Object.values(rep.nodes)) {
    if (!node.card || stillDue.includes(node.fen)) continue;
    const card = fsrs().next(createEmptyCard(now), now, Rating.Easy).card;
    nodes[node.fen] = { ...node, card: fromFsrsCard(card, { nodeFen: node.fen, repertoireId: rep.id }) };
  }
  return saveRepertoire({ ...rep, nodes });
}

const repsOf = async () =>
  Object.values((await getRepertoireById(MORRA))!.nodes).reduce((sum, n) => sum + (n.card?.reps ?? 0), 0);

beforeEach(async () => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  localStorage.clear();
  await Promise.all([db.repertoires.clear(), db.deletedRepertoires.clear(), db.personalBooks.clear()]);
  await ensureSeedRepertoiresLoaded();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('starting the app', () => {
  it('shows nothing to play with until the stored repertoires are there', async () => {
    render(<App />);
    expect(screen.getByTestId('app-loading')).toBeTruthy();
    expect(screen.queryByTestId('sync-btn')).toBeNull();
    expect(screen.queryByTestId('board')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('sync-btn')).toBeTruthy());
  });

  it('drills only what is due in the stored repertoire', async () => {
    const root = (await getRepertoireById(MORRA))!.rootFen;
    await reviewEverything([root]);
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('progress').textContent).toMatch(/1\D+1\b/));
    expect(screen.getByTestId('due-cards-badge').textContent).toContain('1');
  });

  it('has nothing to drill when everything was reviewed', async () => {
    await reviewEverything();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('session-complete').textContent).toContain('Nothing to drill'));
  });

  it('grading a move keeps every other stored review', async () => {
    const root = (await getRepertoireById(MORRA))!.rootFen;
    const before = await reviewEverything([root]);
    const reps = Object.values(before.nodes).reduce((sum, n) => sum + (n.card?.reps ?? 0), 0);
    expect(reps).toBeGreaterThan(10);
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('board')).toBeTruthy());
    act(() => board.props.onMove!('e2', 'e4'));
    await waitFor(async () => expect(await repsOf()).toBe(reps + 1));
  });
});

describe('sync', () => {
  it('does not write this window\'s older copy over a review saved meanwhile', async () => {
    const reviewed = await reviewEverything();
    const root = reviewed.rootFen;
    const reps = await repsOf();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('sync-btn')).toBeTruthy());

    // Another tab grades a card; this one doesn't know.
    const newer = { ...reviewed.nodes[root]!.card!, reps: 7, lastReviewMs: Date.now() + 5000 };
    await saveRepertoire({ ...reviewed, nodes: { ...reviewed.nodes, [root]: { ...reviewed.nodes[root]!, card: newer } } });

    let sent: { repertoires: Repertoire[] } | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sent = JSON.parse(String(init!.body)) as { repertoires: Repertoire[] };
      return new Response(JSON.stringify({ ...sent, syncedAt: 5 }), { status: 200 });
    });
    act(() => screen.getByTestId('sync-btn').click());
    await waitFor(() => expect(sent).toBeDefined());
    expect(sent!.repertoires.find((r) => r.id === MORRA)!.nodes[root]!.card!.reps).toBe(7);
    await waitFor(async () => expect(await repsOf()).toBe(reps + 6));
  });
});

describe('restoring a backup', () => {
  it('still lists the repertoires that were not in it', async () => {
    const all = JSON.parse(await exportBackupJson()) as { repertoires: Repertoire[] };
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('backup-settings-btn')).toBeTruthy());
    act(() => screen.getByTestId('backup-settings-btn').click());
    fireEvent.change(screen.getByPlaceholderText(/Paste exported VenomRep backup/), {
      target: { value: JSON.stringify({ repertoires: [all.repertoires[0]] }) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore JSON' }));
    await waitFor(() => expect(document.body.textContent).toContain('Restored 1 repertoire(s)'));
    expect(screen.getByTestId('repertoire-selector').querySelectorAll('option')).toHaveLength(all.repertoires.length);
  });
});
