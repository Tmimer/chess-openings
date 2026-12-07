/**
 * Vite build plugin: emits `sw.js` (from `pwa/sw-template.js`) with the full precache list — every built
 * asset plus everything in `public/` (Stockfish WASM, icons, manifest) — and a cache name derived from
 * their content, so each deploy gets a fresh cache. All URLs are relative to the service worker scope,
 * which makes it work under a sub-path such as GitHub Pages' `/<repo>/`.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Plugin } from 'vite';

const TEMPLATE = new URL('./sw-template.js', import.meta.url);

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

export function serviceWorkerPlugin(): Plugin {
  let publicDir = '';
  return {
    name: 'venomrep-service-worker',
    apply: 'build',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const template = readFileSync(TEMPLATE, 'utf8');
      const hash = createHash('sha256');
      hash.update(template);
      const built = Object.keys(bundle).filter((f) => !f.endsWith('.map') && f !== 'sw.js');
      for (const name of built.sort()) {
        const chunk = bundle[name]!;
        hash.update(name);
        hash.update(chunk.type === 'chunk' ? chunk.code : chunk.source);
      }
      const fromPublic = publicDir
        ? listFiles(publicDir)
            .map((full) => {
              hash.update(readFileSync(full));
              return relative(publicDir, full).split('\\').join('/');
            })
            .filter((f) => f !== 'sw.js')
        : [];

      const precache = [...new Set(['./', 'index.html', ...built, ...fromPublic])];
      const cacheName = `venomrep-${hash.digest('hex').slice(0, 12)}`;
      const source = template
        .replace('__CACHE_NAME__', cacheName)
        .replace('__PRECACHE__', JSON.stringify(precache, null, 2));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}
