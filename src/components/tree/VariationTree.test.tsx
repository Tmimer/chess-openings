import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { State } from 'ts-fsrs';
import { compilePgnToRepertoire, exportRepertoireToPgn, normalizeFen } from '../../core/pgnCompiler';
import type { Repertoire } from '../../core/types';
import { VariationTree } from './VariationTree';

afterEach(() => {
  cleanup();
});

const NOW = new Date('2026-05-01T12:00:00.000Z');

function makeTranspositionRep(): Repertoire {
  // 1. d4 d5 2. c4 e6 3. Nc3 Nf6 and 1. c4 e6 2. Nc3 d5 3. d4 Nf6 transpose into the same QGD node!
  return compilePgnToRepertoire(
    '1. d4 (1. c4 e6 2. Nc3 d5 3. d4 Nf6) d5 2. c4 e6 3. Nc3 Nf6 *',
    'QGD Transposition',
    'w',
    { id: 'rep-trans', now: NOW },
  );
}

describe('VariationTree', () => {
  it('renders collapsible DAG branches and selects nodes / starts subtree drills on click', () => {
    const rep = compilePgnToRepertoire(
      '1. e4 e5 (1... c5 2. Nf3 d6) 2. Nf3 Nc6 *',
      'Open & Sicilian',
      'w',
      { id: 'rep-branches', now: NOW },
    );

    const onSelectNode = vi.fn();
    const onDrillSubtree = vi.fn();

    render(
      <VariationTree
        repertoire={rep}
        onSelectNode={onSelectNode}
        onDrillSubtree={onDrillSubtree}
        now={() => NOW}
      />,
    );

    expect(screen.getByText('1. e4')).toBeDefined();
    expect(screen.getByText('1... e5')).toBeDefined();
    expect(screen.getByText('1... c5')).toBeDefined();
    expect(screen.getByText('2... d6')).toBeDefined();

    // Collapse the 1... c5 branch
    fireEvent.click(screen.getByRole('button', { name: 'Collapse 1... c5' }));
    expect(screen.queryByText('2... d6')).toBeNull();

    // Re-expand 1... c5
    fireEvent.click(screen.getByRole('button', { name: 'Expand 1... c5' }));
    expect(screen.getByText('2... d6')).toBeDefined();

    // Click node 1... c5 to select/focus position
    fireEvent.click(screen.getByTestId('tree-node-c7c5'));
    expect(onSelectNode).toHaveBeenCalledTimes(1);
    const afterC5 = normalizeFen('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    expect(onSelectNode.mock.calls[0]![0]).toBe(afterC5);

    // Start subtree drill from 1... c5
    fireEvent.click(screen.getByRole('button', { name: 'Drill subtree from c5' }));
    expect(onDrillSubtree).toHaveBeenCalledTimes(1);
    const [drillNodes, startFen] = onDrillSubtree.mock.calls[0]!;
    expect(startFen).toBe(afterC5);
    expect(drillNodes.map((n: { fen: string }) => n.fen)).toContain(afterC5);
  });

  it('detects transpositions across move orders and renders the Transposition Badge', () => {
    // Two games reaching the exact same 4-field FEN after 1.d4 d5 2.c4 e6 3.Nc3 and 1.c4 e6 2.Nc3 d5 3.d4
    const rep = compilePgnToRepertoire(
      `[Event "Line 1"]
1. d4 d5 2. c4 e6 3. Nc3 Nf6 *

[Event "Line 2"]
1. c4 e6 2. Nc3 d5 3. d4 Nf6 *`,
      'QGD Matrix',
      'w',
      { id: 'rep-qgd', now: NOW },
    );

    render(<VariationTree repertoire={rep} now={() => NOW} />);

    const badges = screen.getAllByTestId('transposition-badge');
    // Both 3. Nc3 (from d4 line) and 3. d4 (from c4 line) enter the same QGD position (2 incoming edges)
    expect(badges.length).toBe(2);
    expect(badges[0]!.textContent).toContain('Transposition ×2');
    expect(screen.getByText(/Merged transposition — continuation expanded in primary branch/i)).toBeDefined();
  });

  it('displays FSRS status indicators (New, Learning, Due, Lapsed, Stability days)', () => {
    const rep = compilePgnToRepertoire(
      '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *',
      'Ruy Lopez',
      'w',
      { id: 'rep-fsrs', now: NOW },
    );

    const startFen = rep.rootFen;
    const afterE4E5 = normalizeFen('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq -');
    const afterNf3Nc6 = normalizeFen('r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq -');

    // Node 1 (Root): New (0.0d)
    rep.nodes[startFen]!.card = {
      ...rep.nodes[startFen]!.card!,
      state: State.New,
      stability: 0,
      lapses: 0,
      due: NOW.toISOString(),
    };

    // Node 2 (after 1...e5): Learning (future due, 1.5d stability)
    rep.nodes[afterE4E5]!.card = {
      ...rep.nodes[afterE4E5]!.card!,
      state: State.Learning,
      stability: 1.5,
      lapses: 0,
      due: new Date(NOW.getTime() + 86_400_000).toISOString(),
    };

    // Node 3 (after 2...Nc6): Review + Due + Lapsed (2 lapses, 6.4d stability)
    rep.nodes[afterNf3Nc6]!.card = {
      ...rep.nodes[afterNf3Nc6]!.card!,
      state: State.Review,
      stability: 6.4,
      lapses: 2,
      due: new Date(NOW.getTime() - 3_600_000).toISOString(),
    };

    render(<VariationTree repertoire={rep} now={() => NOW} />);

    const rootEl = screen.getByTestId('tree-root-node');
    expect(within(rootEl).getByText('New')).toBeDefined();
    expect(within(rootEl).getByText('0.0d')).toBeDefined();

    const e5Row = screen.getByTestId('tree-node-e7e5');
    expect(within(e5Row).getByText('Learning')).toBeDefined();
    expect(within(e5Row).getByText('1.5d')).toBeDefined();

    const nc6Row = screen.getByTestId('tree-node-b8c6');
    expect(within(nc6Row).getByText('Review')).toBeDefined();
    expect(within(nc6Row).getByText('Due')).toBeDefined();
    expect(within(nc6Row).getByText('Lapsed (2)')).toBeDefined();
    expect(within(nc6Row).getByText('6.4d')).toBeDefined();
  });

  it('wires PGN Import / Export directly to compilePgnToRepertoire and exportRepertoireToPgn', () => {
    const rep = makeTranspositionRep();
    const onRepertoireChange = vi.fn();

    render(<VariationTree repertoire={rep} onRepertoireChange={onRepertoireChange} now={() => NOW} />);

    fireEvent.click(screen.getByRole('button', { name: 'PGN Import / Export' }));
    const pgnPanel = screen.getByTestId('pgn-panel');
    expect(pgnPanel).toBeDefined();

    const exportedField = screen.getByLabelText('Exported PGN') as HTMLTextAreaElement;
    expect(exportedField.value).toBe(exportRepertoireToPgn(rep));

    // Invalid PGN shows error alert and does not call onRepertoireChange
    fireEvent.change(screen.getByLabelText('Import PGN Input'), { target: { value: '1. e4 (unclosed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import PGN' }));
    expect(screen.getByRole('alert')).toBeDefined();
    expect(onRepertoireChange).not.toHaveBeenCalled();

    // Valid PGN imports via compilePgnToRepertoire
    fireEvent.change(screen.getByLabelText('Import Repertoire Name'), { target: { value: 'Imported French' } });
    fireEvent.change(screen.getByLabelText('Import Repertoire Color'), { target: { value: 'b' } });
    fireEvent.change(screen.getByLabelText('Import PGN Input'), {
      target: { value: '1. e4 e6 {Solid French [%cal Ge7e6] [%csl Ge6]} 2. d4 d5 *' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Import PGN' }));

    expect(onRepertoireChange).toHaveBeenCalledTimes(1);
    const imported = onRepertoireChange.mock.calls[0]![0] as Repertoire;
    expect(imported.name).toBe('Imported French');
    expect(imported.color).toBe('b');
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    const e6Edge = imported.nodes[afterE4]?.edges.find((e) => e.uci === 'e7e6');
    expect(e6Edge?.comment).toBe('Solid French');
    expect(e6Edge?.annotations.arrows).toEqual([{ orig: 'e7', dest: 'e6', brush: 'green' }]);
    expect(e6Edge?.annotations.circles).toEqual([{ square: 'e6', brush: 'green' }]);
  });

  it('supports inline comment and [%cal] / [%csl] annotation editing on edges', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 *', 'Italian', 'w', { id: 'rep-edit', now: NOW });
    const onRepertoireChange = vi.fn();

    render(<VariationTree repertoire={rep} onRepertoireChange={onRepertoireChange} now={() => NOW} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit notes for e4' }));
    const editor = screen.getByTestId('edge-editor-e2e4');
    expect(editor).toBeDefined();

    fireEvent.change(screen.getByLabelText('Comment for e4'), {
      target: { value: 'Claim central space' },
    });
    fireEvent.change(screen.getByLabelText('[%cal] Arrows for e4'), {
      target: { value: 'Ge2e4, Rd7d5' },
    });
    fireEvent.change(screen.getByLabelText('[%csl] Circles for e4'), {
      target: { value: 'Ge4, Yd5' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save Notes' }));

    expect(onRepertoireChange).toHaveBeenCalledTimes(1);
    const updated = onRepertoireChange.mock.calls[0]![0] as Repertoire;
    const edge = updated.nodes[updated.rootFen]!.edges[0]!;
    expect(edge.comment).toBe('Claim central space');
    expect(edge.annotations.arrows).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
      { orig: 'd7', dest: 'd5', brush: 'red' },
    ]);
    expect(edge.annotations.circles).toEqual([
      { square: 'e4', brush: 'green' },
      { square: 'd5', brush: 'yellow' },
    ]);

    // Verify PGN round-trip reflects updated notes
    const pgn = exportRepertoireToPgn(updated);
    expect(pgn).toContain('{Claim central space [%cal Ge2e4,Rd7d5] [%csl Ge4,Yd5]}');
  });

  it('supports Collapse All / Expand All, Merge PGN, and quick-add arrow/circle controls', () => {
    const rep = compilePgnToRepertoire('1. e4 e5 2. Nf3 Nc6 *', 'Open', 'w', { id: 'rep-merge', now: NOW });
    const onRepertoireChange = vi.fn();

    render(<VariationTree repertoire={rep} onRepertoireChange={onRepertoireChange} now={() => NOW} />);

    // Collapse All / Expand All
    fireEvent.click(screen.getByRole('button', { name: 'Collapse All' }));
    expect(screen.queryByText('2. Nf3')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand All' }));
    expect(screen.getByText('2. Nf3')).toBeDefined();

    // Quick-add arrow & circle in inline editor
    fireEvent.click(screen.getByRole('button', { name: 'Edit notes for e4' }));
    fireEvent.change(screen.getByLabelText('Arrow origin square'), { target: { value: 'e2' } });
    fireEvent.change(screen.getByLabelText('Arrow destination square'), { target: { value: 'e4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Arrow' }));
    fireEvent.change(screen.getByLabelText('Circle square'), { target: { value: 'd5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Circle' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Notes' }));

    expect(onRepertoireChange).toHaveBeenCalledTimes(1);
    const edited = onRepertoireChange.mock.calls[0]![0] as Repertoire;
    expect(edited.nodes[edited.rootFen]!.edges[0]!.annotations.arrows).toEqual([
      { orig: 'e2', dest: 'e4', brush: 'green' },
    ]);
    expect(edited.nodes[edited.rootFen]!.edges[0]!.annotations.circles).toEqual([
      { square: 'd5', brush: 'green' },
    ]);

    // Merge PGN preserves original repertoire id & adds new sideline
    fireEvent.click(screen.getByRole('button', { name: 'PGN Import / Export' }));
    fireEvent.change(screen.getByLabelText('Import PGN Input'), { target: { value: '1. e4 c5 2. c3 *' } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge PGN' }));

    expect(onRepertoireChange).toHaveBeenCalledTimes(2);
    const merged = onRepertoireChange.mock.calls[1]![0] as Repertoire;
    expect(merged.id).toBe('rep-merge');
    const afterE4 = normalizeFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq -');
    expect(merged.nodes[afterE4]!.edges.map((e) => e.uci)).toEqual(['e7e5', 'c7c5']);
  });
});
