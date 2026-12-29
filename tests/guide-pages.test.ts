/** 使い方のページ(docs/guide)が、いまのコードと合っていて、読む人を迷わせないか。 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { errorCodes } from '@game-api/contracts';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { practiceRules } from '@game-api/server';
import { buildGuide } from '../scripts/guide.ts';

const at = (path: string) => new URL(`../docs/guide/${path}`, import.meta.url);
const built = buildGuide();
const markdown = [...built].filter(([name]) => name.endsWith('.md'));
const html = built.get('index.html') ?? '';
const page = (name: string) => built.get(name) ?? '';

describe('使い方のページ', () => {
  test('TC-87-01: 置いてあるページは、いまの文と名前から作ったものと同じ。違うときは pnpm guide', () => {
    const placed = readdirSync(at('')).filter((name) => /\.(md|html)$/.test(name));
    expect(placed.sort()).toEqual([...built.keys()].sort());
    for (const [name, text] of built) expect(readFileSync(at(name), 'utf8'), name).toBe(text);
  });

  test('TC-87-02: 画像はすべて使っていて、重くない', () => {
    const images = readdirSync(at('img'));
    expect(images.length).toBeGreaterThan(20);
    const all = markdown.map(([, text]) => text).join('\n');
    for (const name of images) {
      expect(all, name).toContain(`img/${name}`);
      expect(html, name).toContain(`img/${name}`);
      expect(statSync(at(`img/${name}`)).size, name).toBeLessThan(150_000);
    }
  });

  test('TC-87-03: どのページも、まだ使えないことと、数字と名前が仮であることを、最初に出す', () => {
    for (const [name, text] of markdown) {
      const before = text.slice(0, text.search(/<img|^## /m) >>> 0);
      expect(before, name).toContain('まだ使えません');
      expect(before, name).toContain(`数字と、英字の名前(${SDK_GLOBAL})は、まだ仮`);
    }
    expect(html.slice(0, html.indexOf('<nav'))).toContain('まだ使えません');
  });

  test('TC-87-04: 見本のほかのアドレスや住所を書かず、行き先は決まった所だけにする', () => {
    const allowed = /^(localhost|(.+\.)?example(\.com)?|www\.caa\.go\.jp|fonts\.googleapis\.com)$/;
    for (const [name, text] of built) {
      for (const [, host = ''] of text.matchAll(/https?:\/\/([\w.-]+)/g)) {
        expect(host, name).toMatch(allowed);
      }
      for (const [, host = ''] of text.matchAll(/[\w.+-]+@([\w-]+\.[\w.-]+)/g)) {
        expect(host, name).toMatch(/^example\.com$/);
      }
    }
  });

  test('TC-87-05: お金と年齢の数字は、いまの設定と同じ', () => {
    const { payoutRules, sellerRules, minimumAge, checks } = practiceRules;
    const { servicePercent, paymentFeePercent, terms } = payoutRules;
    if (!terms.JP) throw new Error('日本の振込の決まりがありません');
    const { minimum, cost } = terms.JP;
    const yen = (amount: number) => `${amount.toLocaleString('en-US')}円`;
    const money = page('money.md');
    const share = 100 - servicePercent;
    expect(money).toContain(`**${yen((300 * share) / 100)}**(${share}%)`);
    expect(money).toContain(`**いくらから:** ${yen(minimum)}`);
    expect(money).toContain(`1か月に${yen(sellerRules.newDeveloperMonthlySales ?? 0)}まで`);
    expect(money).toContain(`(${yen(cost.fixed)}と、振り込む額の${cost.percent}%)`);
    expect(money).toContain(`売れた額の${paymentFeePercent}%`);
    expect(page('players.md')).toContain(`${minimumAge}歳未満`);
    expect(page('trouble.md')).toContain(`1日${checks.perDay}回まで`);
  });

  test('TC-87-06: 自動で返す範囲など、知られると避けられる数字は書かない', () => {
    const { refunds } = practiceRules.checks;
    const text = page('players.md');
    expect(text).toContain('の人が見て決めます');
    for (const amount of [refunds?.perOrder, refunds?.perDay]) {
      expect(text).not.toContain(`${amount?.toLocaleString('en-US')}円`);
    }
    expect(text).not.toMatch(/\d+(日で\d+)?件まで/);
  });

  test('TC-87-07: 直し方を書いたエラーは、どれも本当に出るもの', () => {
    const listed = [...page('code.md').matchAll(/^\| `(\w+)` \|/gm)].map(([, code]) => code);
    expect(listed.length).toBeGreaterThan(8);
    const own = readFileSync(new URL('../packages/sdk/src/index.ts', import.meta.url), 'utf8');
    const known = new Set<string | undefined>(errorCodes);
    expect(listed.filter((code) => !known.has(code) && !own.includes(`'${code}'`))).toEqual([]);
  });
});
