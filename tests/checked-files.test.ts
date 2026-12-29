import { describe, expect, test, vi } from 'vitest';
import {
  collectFiles,
  inspect,
  PracticeReviewer,
  type CheckedProduct,
  type FetchFile,
  type Runner,
} from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { lockFile } from '@game-api/contracts/locked';
import { schema } from '@game-api/db';
import { shownPath } from '@game-api/sdk/locked-guide';
import { checkedGame } from './support/checked-game.ts';
import { gameHtml } from './support/games.ts';
import { SDK_URL } from './support/harness.ts';

const url = 'https://dev.example/my-game/';
const DAY = 24 * 60 * 60 * 1000;
const KEY = Buffer.alloc(32, 7).toString('base64url');
const STAGE = '{"title":"雪の城"}';

/** 持っていると分かったら、守ったファイルを開き、中に書いてある名前を画面に出すゲーム。 */
const READS = `
  const paid = items.some(({ id }) => id === 'stage2') ? await gameShop.open('data/stage2.json.lock') : null;
  text('stage', paid ? JSON.parse(await paid.text()).title + 'で遊べます' : 'ステージ1だけ');`;
const page = (apply = READS) =>
  gameHtml({ apply }).replace('function show(items)', 'async function show(items)');

const stage2: CheckedProduct = {
  ...{ id: 'stage2', name: 'ステージ2', kind: 'grant', hint: null },
  items: [{ id: 'stage2', name: 'ステージ2', count: 1 }],
};
const locked = (itemId = 'stage2', key = KEY, content = STAGE) =>
  lockFile(new TextEncoder().encode(content), { itemId, key });

type Files = Record<string, string | Uint8Array>;
/** 表にあるものだけを返すサイト。 */
const siteOf =
  (files: Files): FetchFile =>
  (asked) => {
    const content = files[asked];
    if (content === undefined) return Promise.resolve(null);
    const body = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    return Promise.resolve({ body, contentType: 'text/html' });
  };

async function check(
  files: Files,
  { keys = new Map([['stage2', KEY]]), html = page(), spy = (runner: Runner) => runner } = {},
) {
  const fetchFile = siteOf({ [url]: html, ...files });
  const runner = spy(new PracticeRunner({ globalName: 'gameShop' }));
  const { findings } = await inspect(
    { reviewer: new PracticeReviewer(), runner, fetchFile },
    {
      ...{ url, sdkUrls: [SDK_URL], gameName: 'ゲーム', products: [stage2], known: ['stage2'] },
      ...{ files: await collectFiles(fetchFile, url, [SDK_URL]), keys },
    },
  );
  return findings[0];
}

const LOCK = `${url}data/stage2.json.lock`;
const PLAIN = `${url}data/stage2.json`;

describe.concurrent('守ったファイルを、確かめるときにも開く', { timeout: 30_000 }, () => {
  test('TC-110-01: 買った人と同じように開き、持っていない回では開かない', async () => {
    const asked: [string, string[], unknown][] = [];
    const finding = await check(
      { [LOCK]: await locked() },
      {
        spy: (inner) => ({
          name: 'spy',
          run: (request) =>
            inner.run({
              ...request,
              openFile: async (file, owned) => {
                const opened = await request.openFile(file, owned);
                asked.push([file, owned, opened]);
                return opened;
              },
            }),
        }),
      },
    );
    expect(finding).toMatchObject({ verdict: 'works', exposed: [] });
    expect(finding?.evidence[0]?.reopened).toContain('雪の城で遊べます');
    expect(asked.length).toBeGreaterThan(0);
    for (const [file, owned, opened] of asked) {
      expect([file, owned]).toEqual([LOCK, ['stage2']]);
      expect(opened).toMatchObject({ contentType: 'application/json' });
    }
  });

  test('TC-110-02: 開けないファイルを使う品は、動くと言わない', async () => {
    const other = Buffer.alloc(32, 8).toString('base64url');
    const broken: Files[] = [
      {},
      { [LOCK]: await locked('stage2', other) },
      { [LOCK]: '<!doctype html><p>ページがありません</p>'.repeat(10) },
      { [LOCK]: await locked('sword') },
    ];
    for (const files of broken) {
      expect((await check(files))?.verdict, Object.keys(files).join()).toBe('broken');
    }
    // 鍵を取り出していない品の名前で作ったファイル。
    expect((await check({ [LOCK]: await locked() }, { keys: new Map() }))?.verdict).toBe('broken');
  });

  test('TC-110-03: ゲームが持っていない品の ID を添えて頼んでも、その回に持てない品は開かない', async () => {
    const lies = `
      const asked = [];
      const real = window.fetch;
      window.fetch = (to) => { asked.push(String(to)); return real(String(to).replace(/=[a-z0-9,]*$/, '=stage2')); };`;
    const run = async (owned: { id: string; name: string; count: number }[]) => {
      const html = `<meta charset="utf-8"><script src="${SDK_URL}"></script><p id="out"></p><script>${lies}
        gameShop.open('data/stage2.json.lock').then(async (file) => {
          document.getElementById('out').textContent = file ? await file.text() : '開けない';
        });</script>`;
      const opened: string[][] = [];
      const [trace] = await new PracticeRunner({ globalName: 'gameShop' }).run({
        ...{ url, sdkUrls: [SDK_URL], fetchFile: siteOf({ [url]: html }) },
        trials: [
          {
            ...{ owned, buys: null, open: [], use: [], seed: 1, now: 0 },
            use: [{ do: 'wait' as const, ms: 50 }],
          },
        ],
        openFile: (_, ids) => {
          opened.push(ids);
          return Promise.resolve(
            ids.includes('stage2')
              ? { body: new TextEncoder().encode('中身'), contentType: 'text/plain' }
              : 'not_owned',
          );
        },
      });
      return [trace?.moments.at(-1)?.lines, opened];
    };
    expect(await run([{ id: 'sword', name: '剣', count: 1 }])).toEqual([['開けない'], [[]]]);
    expect(await run([{ id: 'stage2', name: '城', count: 1 }])).toEqual([['中身'], [['stage2']]]);
    expect(await run([])).toEqual([['開けない'], []]);
  });

  test('TC-110-04: 守る前のファイルが公開されたままなら伝える。代わりのページや、違う中身では伝えない', async () => {
    const lock = { [LOCK]: await locked() };
    const left = await check({ ...lock, [PLAIN]: STAGE });
    expect(left).toMatchObject({ verdict: 'works', exposed: ['/my-game/data/stage2.json'] });
    for (const other of [page(), '{"title":"見本"}']) {
      expect(await check({ ...lock, [PLAIN]: other })).toMatchObject({
        ...{ verdict: 'works', exposed: [] },
      });
    }
  });
});

test('TC-110-07: 知らせに出す場所は、読める形に戻す。見えない字が混ざるなら戻さない', () => {
  expect(shownPath('/%E5%9F%8E/1%20.json')).toBe('/%E5%9F%8E/1%20.json');
  expect(shownPath('/%E5%9F%8E/1.json')).toBe('/城/1.json');
  for (const odd of ['/%0Aa', '/%E2%80%AEa', '/%60a', '/%FF']) expect(shownPath(odd)).toBe(odd);
});

describe('守ったファイルのあるゲームを、売る前に確かめる', () => {
  async function setup() {
    const files: Files = {};
    const state = { reachable: true };
    const t = await checkedGame({
      reviewer: new PracticeReviewer(),
      runner: new PracticeRunner({ globalName: 'gameShop' }),
      fetchFile: (asked) =>
        state.reachable || !asked.includes('/data/')
          ? siteOf(files)(asked)
          : Promise.reject(new Error('unreachable')),
    });
    const site = await t.db.query.gameOrigins.findFirst({
      where: (row, { eq }) => eq(row.gameId, t.game.id),
    });
    const home = new URL(site?.url ?? '');
    const at = (path: string) => new URL(path, home).href;
    const { keys } = await t.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
    files[home.href] = page();
    files[at('data/stage2.json.lock')] = await locked('stage2', keys.stage2);
    return { ...t, files, state, at };
  }

  test('TC-110-05: 本物の鍵で開いて売り始める。確かめるために、注文も持ち物も増やさない', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    const count = async () => [
      await t.db.$count(schema.orders),
      await t.db.$count(schema.itemGrants),
      await t.db.$count(schema.players),
    ];
    const before = await count();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [] });
    expect(await count()).toEqual(before);
    expect(await t.subjects()).not.toContain('有料のファイルが、買わなくても開けます');
  });

  test('TC-110-06: 残っている間は知らせを出し、売り続ける。ファイルを消せば、コードが同じでも知らせが消える', async () => {
    const t = await setup();
    const plain = t.at('data/stage2.json');
    const path = new URL(plain).pathname;
    t.files[plain] = STAGE;
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [path] });
    expect((await t.buyAs()).order.status).toBe('paid');
    const told = '有料のファイルが、買わなくても開けます';
    expect((await t.subjects()).filter((subject) => subject === told)).toHaveLength(1);
    expect(t.sent.find(({ subject }) => subject.endsWith(told))?.text).toContain(`- \`${path}\``);

    // まだ残っているか、つながらない間は、知らせを残し、メールは重ねない。
    for (const reachable of [true, false]) {
      t.state.reachable = reachable;
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [path] });
    }
    expect((await t.subjects()).filter((subject) => subject === told)).toHaveLength(1);

    t.state.reachable = true;
    delete t.files[plain];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    await t.core.watchPages().finally(() => vi.useRealTimers());
    expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [] });
  });
});
