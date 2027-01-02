/** 使い方のページ(docs/guide)が、いまのコードと合っていて、読む人を迷わせないか。 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  errorCodes,
  PLAN_DRAWS,
  PLAN_ID,
  priceSchema,
  type ProductView,
} from '@game-api/contracts';
import { StripePaymentProvider } from '@game-api/payments';
import { practiceRules } from '@game-api/server';
import { cheapestSingle, drawOptions } from '../apps/console/src/draws.ts';
import { closingPayout, developerShare, paymentFee } from '../packages/core/src/settlement.ts';
import { text as consoleText } from '../apps/console/src/text.ts';
import { guideFile } from '../packages/sdk/src/guide-file.ts';
import { exposedRequest, lockedGuide } from '../packages/sdk/src/locked-guide.ts';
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
      expect(before, name).toContain(`数字と、サービスの名前は、まだ仮`);
    }
    expect(html.slice(0, html.indexOf('<nav'))).toContain('まだ使えません');
  });

  test('TC-183-01: 開発者だけに見せる注意を、だれでも読める文書と、AI に渡す説明に書かない', () => {
    const root = (path: string) => new URL(`../${path}`, import.meta.url);
    const markdownIn = (path: string) =>
      readdirSync(root(path), { recursive: true, encoding: 'utf8' })
        .filter((name) => /\.(md|html)$/.test(name))
        .map((name) => `${path}/${name}`);
    const files = [
      'README.md',
      // 運営と、作る人だけが読むもの(operators、running など)は除く。
      ...['developers', 'item-checks', 'selling', 'safety', 'site'].map((n) => `docs/${n}.md`),
      ...['docs/guide', 'examples', 'site'].flatMap(markdownIn),
    ];
    expect(files.length).toBeGreaterThan(20);
    const product: ProductView = {
      kind: 'grant',
      ...{ id: 'stage2', name: 'ステージ2', price: 300, payable: true },
      currency: 'JPY',
      grants: [{ id: 'stage2', name: 'ステージ2', count: 1 }],
    };
    const forAi = [
      lockedGuide([{ path: 'stage2.json', item: { id: 'stage2', name: 'ステージ2' } }]),
      exposedRequest(['stage2.json']),
      ...[[product], []].map((products) =>
        guideFile({
          ...{ serviceOrigin: 'https://hub.example.com', game: { id: 'game-1', name: 'ゲーム' } },
          ...{
            products,
            madeAt: new Date(),
            isTested: false,
            isConfirmed: false,
            hasUnconfirmed: false,
            hasSite: false,
            planProblem: null,
            repairs: [],
            isWaiting: false,
            confirmKey: 'c'.repeat(22),
            minimumAmount: 50,
            trialKey: 'k'.repeat(22),
          },
        }),
      ),
    ];
    const secret = new RegExp(
      [
        ...['改造', '詳しい人は', '書き換えられたくない', '(取り出す|書き換える)ことまでは'],
        ...['買わ(なくても|ずに)(中身|開け|使|見|手に)', 'だれでも(見られ|タダ)', '書き換えを防'],
        ...['中身を(取り出|読まれ)', '書き換えることは、止められ', 'can change the game'],
      ].join('|'),
    );
    for (const file of files) expect(readFileSync(root(file), 'utf8'), file).not.toMatch(secret);
    for (const text of forAi) expect(text).not.toMatch(secret);
    const { rule, warning } = consoleText.product;
    // 決まりは残し、注意は管理画面だけに出す。
    expect(page('rules.md')).toContain('勝ち負けや順位に影響するもの');
    expect(rule).toContain('販売できません');
    expect(warning('サービス')).toContain('改造');
  });

  test('TC-87-04: 見本のほかのアドレスや住所を書かず、行き先は決まった所だけにする', () => {
    const allowed = /^(localhost|(.+\.)?example(\.com)?|www\.caa\.go\.jp|fonts\.googleapis\.com)$/;
    for (const [name, text] of built) {
      for (const [, host = ''] of text.matchAll(/https?:\/\/([\w.-]+)/g)) {
        expect(host, name).toMatch(allowed);
      }
      // 「https://」のない、裸のドメインとメールアドレスも見る。
      const bare = /[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|jp|dev|io|app|me|info)(?![\w-])/g;
      for (const [host] of text.matchAll(bare)) expect(host, name).toMatch(allowed);
    }
  });

  test('TC-257-01: AI に貼る2行の見本と、暗号化したあとに押すボタンの名前は、管理画面と同じ', () => {
    const { request } = consoleText.handOver;
    const sample = /どんな文か見る[^<]*<\/summary>\n\n```text\n([\s\S]*?)\n```/.exec(
      page('prompts.md'),
    );
    const [first, url, ...rest] = (sample?.[1] ?? '').split('\n');
    expect(first).toBe(request);
    expect(url).toMatch(/^http:\/\/localhost:8787\/ai\/\S+\.txt$/);
    expect(rest).toEqual([]);
    expect(html).toContain(request);

    const copy = consoleText.lock.copyGuide.replace(/^3\. /, '');
    expect(page('setup.md')).toContain(`3. 「${copy}」を押して、AIに貼ります。`);
    expect(page('setup.md')).toContain(`「${consoleText.lock.make}」を押す`);
  });

  test('TC-87-05: お金と年齢の数字は、いまの設定から計算したものと同じ', () => {
    const { payoutRules, sellerRules, minimumAge, monthlyLimit } = practiceRules;
    const { servicePercent, paymentFeePercent, terms } = payoutRules;
    if (!terms.JP) throw new Error('日本の振込の決まりがありません');
    const { minimum, cost } = terms.JP;
    const lowest = new StripePaymentProvider({
      secretKey: 'sk_test_x',
      publishableKey: 'pk_test_x',
      webhookSecret: 'whsec_x',
    }).minimumAmount;
    const yen = (amount: number) => `${amount.toLocaleString('en-US')}円`;

    const money = page('money.md');
    const share = developerShare(payoutRules, 300);
    expect(money).toContain(`300円の商品が1つ売れると、${yen(share)}があなたに`);
    expect(money).toContain(`**${yen(share)}**(${100 - servicePercent}%)`);
    expect(money).toContain(`**${yen(300 - share)}**(${servicePercent}%)`);
    expect(money).toContain(`**いくらから:** ${yen(minimum)}`);
    expect(money).toContain(`1か月に${yen(sellerRules.newDeveloperMonthlySales ?? 0)}まで`);
    expect(money).toContain(`売れた額の${paymentFeePercent}%`);
    expect(money).toContain(`${yen(share)}と${yen(paymentFee(payoutRules, 300))}です`);
    expect(money).toContain(`(${yen(cost.fixed)}と、振り込む額の${cost.percent}%)`);
    expect(money).toContain(`3,000円なら、${yen(closingPayout(terms.JP, 3_000).amount)}`);
    const nothing = Number(/([\d,]+)円以下は振り込めません/.exec(money)?.[1]?.replace(',', ''));
    expect(closingPayout(terms.JP, nothing).amount).toBe(0);
    expect(closingPayout(terms.JP, nothing + 1).amount).toBeGreaterThan(0);

    const highest = 100_000;
    expect([highest, highest + 1].map((price) => priceSchema.safeParse(price).success)).toEqual([
      ...[true, false],
    ]);
    const setup = page('setup.md');
    expect(setup).toContain(`${yen(lowest)}から${yen(highest)}まで`);
    expect(setup).toContain(`1回${yen(cheapestSingle(lowest))}から`);
    expect(setup).toContain(`1人${yen(monthlyLimit ?? 0)}まで`);
    const plan = page('prompts.md');
    expect(plan).toContain(`買い切りは${yen(lowest)}以上`);
    const options = drawOptions(10, lowest).map(({ draws, price }) => `${draws}回${yen(price)}`);
    expect(plan).toContain(`1回10円なら「${options.join('、')}」`);
    expect(page('players.md')).toContain(`${minimumAge}歳未満`);
    // AI に決めてもらうときの、1回の値段。
    expect(setup).toContain(`1回${yen(Math.ceil(lowest / PLAN_DRAWS[0]))}からです`);
    // 売る内容の中の値段まで消させない。
    expect(plan).toContain(`\`id="${PLAN_ID}"\` の中だけは`);
  });

  test('TC-87-06: 返金、振込の保留、確認の回数など、知られると避けられる数字は、どのページにも書かない', () => {
    const { checks, payoutHolds, autoRefundMax } = practiceRules;
    const { perOrder, perDay, perMember, perGame } = checks.refunds ?? {};
    const amounts = [autoRefundMax, perOrder, ...payoutHolds.map(({ amount }) => amount), perDay];
    // 遊ぶ人の1か月の上限と、振込の最低額は、画面に出しているので書いてよい。
    const shown = [
      practiceRules.monthlyLimit ?? 0,
      practiceRules.payoutRules.terms.JP?.minimum ?? 0,
    ];
    const secrets = [
      ...amounts
        .filter((amount) => !shown.includes(amount ?? 0))
        .map((amount) => `${amount?.toLocaleString('en-US')}円`),
      ...[`1日${checks.perDay}回`, `${perMember?.count}件`, `${perGame}件`],
      ...payoutHolds.map(({ sales }) => `${sales}件`),
    ];
    expect(secrets.length).toBeGreaterThan(5);
    for (const [name, text] of built) {
      for (const secret of secrets) expect(text.includes(secret), `${name}: ${secret}`).toBe(false);
    }
  });

  test('TC-87-08: HTML の中の行き先は、すべてある', () => {
    const ids = new Set([...html.matchAll(/ id="([\w-]+)"/g)].map(([, id]) => id));
    const targets = [...html.matchAll(/href="#([\w-]+)"/g)].map(([, id]) => id);
    expect(targets.filter((id) => !ids.has(id))).toEqual([]);
  });

  test('TC-87-09: 状態の表は、管理画面に出る文字と同じで、行き先はその手順になっている', () => {
    const { states, ready, queued, startsAt } = consoleText.check;
    const { stopped, gameStopped, resume } = consoleText.products;
    const rows = new Map(
      [...page('trouble.md').matchAll(/^\| ([^|]+) \| ([^|]+) \|$/gm)].map(
        ([, label = '', todo = '']) => [label, todo],
      ),
    );
    // 「販売中」と「直す所あり」は、ほかの節で説明している。
    const { untested, no_site, hint, review, waiting } = states;
    expect([...rows.keys()]).toEqual(
      expect.arrayContaining([
        ...[
          untested,
          no_site,
          hint,
          review,
          ready,
          stopped,
          gameStopped,
          [startsAt('○時○分'), queued, waiting].join('、'),
        ],
      ]),
    );
    expect(rows.get(stopped)).toContain(`「${resume}」`);
    // 手順を並べ替えたのに、行き先を直し忘れると落ちる。
    expect(rows.get(states.no_site)).toContain(`「${consoleText.site.title}」`);
    expect(rows.get(ready)).toContain('(setup.md#6-お金の受け取り先を入れる)');
  });

  test('TC-87-07: 直し方を書いたエラーは、どれも本当に出るもの', () => {
    const listed = [...page('code.md').matchAll(/^\| `(\w+)` \|/gm)].map(([, code]) => code);
    expect(listed.length).toBeGreaterThan(8);
    const own = readFileSync(new URL('../packages/sdk/src/index.ts', import.meta.url), 'utf8');
    const known = new Set<string | undefined>(errorCodes);
    expect(listed.filter((code) => !known.has(code) && !own.includes(`'${code}'`))).toEqual([]);
  });
});
