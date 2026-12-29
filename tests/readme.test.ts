import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const docs = readdirSync(join(root, 'docs')).filter((name) => name.endsWith('.md'));
const guide = readdirSync(join(root, 'docs/guide')).filter((name) => name.endsWith('.md'));
const pages = [
  'README.md',
  ...docs.map((name) => `docs/${name}`),
  ...guide.map((name) => `docs/guide/${name}`),
];
const images = readdirSync(join(root, 'docs/images'));
const readme = read('README.md');

/** コードの中の見本は、リンクとして数えない。 */
const withoutCode = (text: string) => text.replace(/^```.*?^```$/gms, '').replace(/`[^`\n]*`/g, '');
const linksOf = (text: string) =>
  [...withoutCode(text).matchAll(/\]\(([^)]+)\)|(?:src|href)="([^"]+)"/g)].map(
    ([, link, attribute]) => link ?? attribute ?? '',
  );
const localLinks = pages.flatMap((page) =>
  linksOf(read(page))
    .filter((to) => !/^[a-z]+:/.test(to))
    .map((to) => {
      const [file = '', anchor] = to.split('#');
      return { page, to, file: file ? join(dirname(page), file) : page, anchor };
    }),
);
/** GitHub が見出しに付ける名前。 */
const anchorsOf = (text: string) =>
  [...text.replace(/^```.*?^```$/gms, '').matchAll(/^#+ (.+)$/gm)].map(([, title = '']) =>
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
      .replace(/ /g, '-'),
  );

describe('README と docs/', () => {
  it('TC-2-01: リンクと画像の先が、すべてリポジトリにある', () => {
    expect(localLinks.length).toBeGreaterThan(30);
    expect(localLinks.filter(({ file }) => !existsSync(join(root, file)))).toEqual([]);
    const lost = localLinks.filter(
      ({ file, anchor }) => anchor && !anchorsOf(read(file)).includes(decodeURIComponent(anchor)),
    );
    expect(lost).toEqual([]);
  });

  it('TC-2-02: 撮った画像と動画は、どれも README か docs/ で使っている', () => {
    const used = new Set(localLinks.map(({ file }) => file));
    expect(images.length).toBeGreaterThan(0);
    expect(images.filter((name) => !used.has(`docs/images/${name}`))).toEqual([]);
  });

  it('TC-2-03: 画像には、見えない人にも伝わる説明が付いている', () => {
    for (const page of pages) {
      expect(read(page)).not.toMatch(/!\[\s*\]/);
      for (const [tag] of read(page).matchAll(/<img [^>]*>/g))
        expect(tag).toMatch(/alt="[^"]{5,}"/);
    }
  });

  it('TC-2-04: 練習用でお金が動かないことを、最初の画像より前に書いている', () => {
    const before = readme.slice(0, readme.search(/!\[|<img/));
    expect(before).toContain('本物のお金は動きません');
    expect(before).toContain('まだ申し込めません');
  });

  it('TC-2-05: 重い画像と動画を入れない', () => {
    const limit = (name: string) => (name.endsWith('.png') ? 300_000 : 5_000_000);
    const heavy = images.filter(
      (name) => statSync(join(root, 'docs/images', name)).size > limit(name),
    );
    expect(heavy).toEqual([]);
  });
});

/** 読むのは、開発のことを知らずに AI でゲームを作っている人。決まりは docs/screens.md にある。 */
describe('README の決まり', () => {
  const open = readme.replace(/<details>.*?<\/details>/gs, '');
  const guide = open.slice(open.indexOf('## 付け方'), open.indexOf('## もっと詳しく'));

  it('TC-82-01: 付け方の手順には、どれも画像か、AI に貼る文がある', () => {
    const steps = guide.split(/^### /m).slice(1);
    expect(steps.length).toBeGreaterThanOrEqual(3);
    expect(steps.length).toBeLessThanOrEqual(4);
    for (const step of steps) expect(step).toMatch(/<img |^```text$/m);
  });

  it('TC-82-02: 開いたまま見せるのは AI に貼る文だけで、コードは折りたたみの中にある', () => {
    const fences = [...open.matchAll(/^```(\w*)\n(.*?)^```$/gms)];
    expect(fences.length).toBeGreaterThanOrEqual(2);
    for (const [, language, text] of fences) {
      expect(language).toBe('text');
      expect(text).toMatch(/【[^】]+】/);
      expect(text).not.toMatch(/tsuketasu\.|<script|[{};]/);
      // 値段と、買ったことの記録は、ゲームに書かせない。
      expect(text).not.toMatch(/円|保存|覚え/);
      // 説明を持っていない AI に、勘で作らせない。
      expect(text).toMatch(/説明が(?:なければ|見つからなければ)/);
    }
    expect(open.replace(/^```.*?^```$/gms, '')).not.toMatch(/`|<pre|<code|^ {4}/m);
    expect(readme).toMatch(/<details>.*```html.*<\/details>/s);
  });

  it('TC-82-03: 短く保ち、専門の言葉を使わない', () => {
    const words = open
      .slice(0, open.indexOf('## もっと詳しく'))
      .replace(/^```.*?^```$/gms, '')
      .replace(/<[^>]+>/g, '')
      .replace(/[\s|#*-]/g, '');
    expect(words.length).toBeLessThan(700);
    expect(words).not.toMatch(/API|SDK|HTML|URL|サーバー|リポジトリ|実装|環境変数|コマンド/);
  });

  it('TC-82-04: 詳しい文書は、どれも README からたどれる', () => {
    const linked = localLinks.filter(({ page }) => page === 'README.md').map(({ file }) => file);
    expect(docs.filter((name) => !linked.includes(`docs/${name}`))).toEqual([]);
  });
});
