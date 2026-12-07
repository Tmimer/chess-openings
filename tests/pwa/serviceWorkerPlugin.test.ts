// @vitest-environment node
// (the plugin runs in Node at build time and resolves its template via a file: import.meta.url)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorkerPlugin } from '../../pwa/serviceWorkerPlugin';

type Hook = (...args: unknown[]) => void;

function run(bundle: Record<string, unknown>, publicDir: string): string {
  const plugin = serviceWorkerPlugin();
  (plugin.configResolved as Hook)({ publicDir });
  let emitted = '';
  (plugin.generateBundle as Hook).call(
    { emitFile: (f: { fileName: string; source: string }) => (emitted = f.fileName === 'sw.js' ? f.source : emitted) },
    {},
    bundle,
  );
  return emitted;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function publicFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'venomrep-public-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'stockfish'));
  writeFileSync(join(dir, 'stockfish', 'stockfish.wasm'), 'wasm');
  writeFileSync(join(dir, 'manifest.webmanifest'), '{}');
  return dir;
}

const bundle = (code: string) => ({
  'assets/index-abc.js': { type: 'chunk', code },
  'assets/index-abc.js.map': { type: 'asset', source: '{}' },
  'assets/index-def.css': { type: 'asset', source: 'body{}' },
});

describe('serviceWorkerPlugin', () => {
  it('precaches built assets and public files with scope-relative URLs, skipping source maps', () => {
    const sw = run(bundle('console.log(1)'), publicFixture());
    const list = JSON.parse(/const PRECACHE = (\[[\s\S]*?\]);/.exec(sw)![1]!) as string[];
    expect(list).toEqual(
      expect.arrayContaining([
        './',
        'index.html',
        'assets/index-abc.js',
        'assets/index-def.css',
        'stockfish/stockfish.wasm',
        'manifest.webmanifest',
      ]),
    );
    expect(list.some((f) => f.endsWith('.map'))).toBe(false);
    expect(list.every((f) => !f.startsWith('/'))).toBe(true);
    expect(sw).not.toContain('__PRECACHE__');
  });

  it('changes the cache name when any asset changes', () => {
    const dir = publicFixture();
    const name = (code: string) => /const CACHE_NAME = '([^']+)'/.exec(run(bundle(code), dir))![1];
    expect(name('a')).toBe(name('a'));
    expect(name('a')).not.toBe(name('b'));
    expect(name('a')).toMatch(/^venomrep-[0-9a-f]{12}$/);
  });
});
