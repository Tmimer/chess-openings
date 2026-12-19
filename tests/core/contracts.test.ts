/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n');

describe('src/types/contracts.ts', () => {
  it('contains CONTRACTS.md Section 3 verbatim', () => {
    const section = /## 3\.[\s\S]*?```ts\n([\s\S]*?)```/.exec(read('CONTRACTS.md'))?.[1];
    expect(section).toBeTruthy();
    expect(read('src/types/contracts.ts').endsWith(section!)).toBe(true);
  });
});