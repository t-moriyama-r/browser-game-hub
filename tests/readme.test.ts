import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const path = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const readme = readFileSync(path('README.md'), 'utf8');
const images = readdirSync(path('docs/images'));
const links = [...readme.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map(([, to = '']) => to);
const local = links.filter((to) => !/^[a-z]+:/.test(to));

describe('README', () => {
  it('TC-2-01: リンクと画像の先が、すべてリポジトリにある', () => {
    expect(local.length).toBeGreaterThan(0);
    expect(local.filter((to) => !existsSync(path(to)))).toEqual([]);
  });

  it('TC-2-02: 撮った画像と動画は、どれも README から使っている', () => {
    expect(images.length).toBeGreaterThan(0);
    expect(images.filter((name) => !local.includes(`docs/images/${name}`))).toEqual([]);
  });

  it('TC-2-03: 画像には、見えない人にも伝わる説明が付いている', () => {
    expect(readme).not.toMatch(/!\[\s*\]/);
  });

  it('TC-2-04: 練習用でお金が動かないことを、最初の画像より前に書いている', () => {
    const notice = readme.indexOf('本物のお金は動きません');
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(readme.indexOf('!['));
  });

  it('TC-2-05: 重い画像と動画を入れない', () => {
    const limit = (name: string) => (name.endsWith('.png') ? 300_000 : 5_000_000);
    const heavy = images.filter((name) => statSync(path(`docs/images/${name}`)).size > limit(name));
    expect(heavy).toEqual([]);
  });
});
