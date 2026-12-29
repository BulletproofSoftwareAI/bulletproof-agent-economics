import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('the container image', () => {
  const dockerfile = read('Dockerfile');

  it('gets a dry run of the release workflow for a change to anything it copies in', () => {
    const paths = read('.github/workflows/release.yml')
      .split(/^    paths:\n/m)[1]
      .split('\n')
      .map((line) => /^      - (\S+)$/.exec(line)?.[1])
      .filter((path): path is string => path !== undefined);
    const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap((m) => m[1].split(' '));
    expect(copied).toContain('src/');
    const wanted = copied.flatMap((source) =>
      source === 'package*.json' ? ['package.json', 'package-lock.json'] : [source.replace(/\/$/, '/**')],
    );
    expect(wanted.filter((path) => !paths.includes(path))).toEqual([]);
  });

  it('has the base image that its comments and docs/INSTALL.md name', () => {
    const base = /^FROM (node:[\w.-]+)@/m.exec(dockerfile)?.[1];
    expect(base).toBeDefined();
    const named = [...(dockerfile + read('docs/INSTALL.md')).matchAll(/node:\d[\w.-]*/g)].map((m) => m[0]);
    expect([...new Set(named)]).toEqual([base]);
  });
});
