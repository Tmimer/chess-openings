/** Start-up and sync against a real (in-memory) database: stored reviews must survive both. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createEmptyCard, fsrs, Rating } from 'ts-fsrs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import type { ChessgroundBoardProps } from './components/board/ChessgroundBoard';
import { fromFsrsCard } from './core/types';
import type { NormalizedFen, Repertoire } from './core/types';
import { createEmptyPersonalBook } from './core/personalBookEngine';
import { db, ensureSeedRepertoiresLoaded, exportBackupJson, getRepertoireById, savePersonalBook, saveRepertoire } from './db';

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

describe('the drill and the panels around it', () => {
  it('hides the tree while a move is asked for, and shows it on request (E2E_BUGS.md P1-2a)', async () => {
    const { rootFen } = await reviewEverything([(await getRepertoireById(MORRA))!.rootFen]);
    expect(rootFen).toBeTruthy();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('tree-concealed')).toBeTruthy());
    fireEvent.click(screen.getByTestId('reveal-tree-btn'));
    expect(screen.getAllByTestId('tree-node-e2e4').length).toBeGreaterThan(0);
    act(() => board.props.onMove!('e2', 'e4'));
    expect(screen.queryByTestId('tree-concealed')).toBeNull();
  });

  it('shows the same number of due cards everywhere (P1-8)', async () => {
    const rep = (await getRepertoireById(MORRA))!;
    const trainable = Object.values(rep.nodes).filter((n) => n.card).map((n) => n.fen);
    // Some new, and one learning card that is due again.
    const reviewed = await reviewEverything(trainable.slice(0, 5));
    const learning = reviewed.nodes[trainable[7]!]!;
    await saveRepertoire({
      ...reviewed,
      nodes: { ...reviewed.nodes, [learning.fen]: { ...learning, card: { ...learning.card!, state: 1, due: new Date(Date.now() - 1000).toISOString(), lastReviewMs: Date.now() } } },
    });
    render(<App />);
    await waitFor(() => expect(screen.getByTestId('due-cards-badge').textContent).toBe('Due: 6'));
    expect(screen.getByTestId('fsrs-summary').textContent).toContain('New: 5');
    expect(screen.getByTestId('fsrs-summary').textContent).toContain('Due: 6');
    fireEvent.click(screen.getByTestId('progress-tab'));
    expect(screen.getByTestId('stat-due').textContent).toContain('Due now6');
  });

  it('"Variation Tree & PGN" opens the PGN panel and closes it again (P2-4)', async () => {
    render(<App />);
    const button = await screen.findByTestId('tree-view-btn');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    expect(screen.getByTestId('pgn-panel')).toBeTruthy();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Drill' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(button);
    expect(screen.queryByTestId('pgn-panel')).toBeNull();
  });

  it('Escape closes the panels above the page (P2-6)', async () => {
    render(<App />);
    for (const [button, panel] of [['manage-repertoires-btn', 'repertoire-manager'], ['backup-settings-btn', 'backup-settings-panel']] as const) {
      fireEvent.click(await screen.findByTestId(button));
      expect(screen.getByTestId(panel)).toBeTruthy();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId(panel)).toBeNull();
    }
  });
});

describe('a big backup (P0-1)', () => {
  it('is never put into the text box, but can be restored from a file', async () => {
    const book = createEmptyPersonalBook({ username: 'Big', platform: 'chesscom', color: 'w' });
    const [node] = Object.values(book.nodes);
    for (let i = 0; i < 15_000; i += 1) book.nodes[`${node!.fen} ${i}` as NormalizedFen] = node!;
    await savePersonalBook(book);
    render(<App />);
    fireEvent.click(await screen.findByTestId('backup-settings-btn'));
    const saved: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (saved.push(b), 'blob:x'), revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: 'Generate JSON' }));
    await waitFor(() => expect(screen.getByTestId('backup-status').textContent).toContain('too much to show as text'));
    fireEvent.click(screen.getByRole('button', { name: 'Download .json' }));
    await waitFor(() => expect(screen.getByTestId('backup-status').textContent).toContain('Downloaded'));
    expect((screen.getByLabelText('Backup JSON') as HTMLTextAreaElement).value).toBe('');
    expect(saved).toHaveLength(1);

    await db.personalBooks.clear();
    fireEvent.change(screen.getByTestId('backup-file-input'), { target: { files: [saved[0]] } });
    await waitFor(() => expect(screen.getByTestId('backup-status').textContent).toContain('Restored 4'));
    expect(Object.keys((await db.personalBooks.get(book.id))!.nodes)).toHaveLength(15_001);
  });
});

describe('seed reset safety confirmation (P0-4)', () => {
  it('requires a two-step confirmation before wiping starter edits and FSRS progress', async () => {
    await reviewEverything();
    const repsBefore = await repsOf();
    expect(repsBefore).toBeGreaterThan(10);

    render(<App />);
    fireEvent.click(await screen.findByTestId('backup-settings-btn'));

    // First click only opens the confirmation bar; nothing is wiped.
    fireEvent.click(screen.getByTestId('reset-seed-repertoires-btn'));
    expect(screen.getByTestId('reset-seed-confirm-bar')).toBeTruthy();
    expect(await repsOf()).toBe(repsBefore);

    // Cancel leaves progress intact.
    fireEvent.click(screen.getByTestId('cancel-reset-seed-repertoires-btn'));
    expect(screen.queryByTestId('reset-seed-confirm-bar')).toBeNull();
    expect(await repsOf()).toBe(repsBefore);

    // Confirming resets the starter seeds.
    fireEvent.click(screen.getByTestId('reset-seed-repertoires-btn'));
    fireEvent.click(screen.getByTestId('confirm-reset-seed-repertoires-btn'));
    await waitFor(() => expect(screen.getByTestId('backup-status').textContent).toContain('Reset starter seed repertoires'));
    expect(await repsOf()).toBe(0);
  });
});
