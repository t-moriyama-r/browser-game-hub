import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  collectFiles,
  inspect,
  PracticeReviewer,
  type CheckedProduct,
  lookAtLocked,
  lockedFiles,
  openingIn,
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

type Checked = Awaited<ReturnType<typeof checkedGame>>;
const url = 'https://dev.example/my-game/';
const DAY = 24 * 60 * 60 * 1000;
const KEY = Buffer.alloc(32, 7).toString('base64url');
const STAGE = '{"title":"雪の城"}';

/** 持っていると分かったら、守ったファイルを開き、中に書いてある名前を画面に出すゲーム。 */
const READS = `
  const paid = items.some(({ id }) => id === 'stage2') ? await gameShop.open('data/stage2.json.lock') : null;
  text('stage', paid ? JSON.parse(await paid.text()).title + 'で遊べます' : 'ステージ1だけ');`;
/** 守ったファイルが開けないときは、中身なしで進むゲーム。 */
const LENIENT = READS.replace(
  "open('data/stage2.json.lock')",
  'open(\'data/stage2.json.lock\').catch(() => ({ text: async () => \'{"title":"城"}\' }))',
);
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
    expect(finding).toMatchObject({ verdict: 'works', locked: ['/my-game/data/stage2.json'] });
    expect(finding?.evidence[0]?.reopened).toContain('雪の城で遊べます');
    expect(asked.length).toBeGreaterThan(0);
    for (const [file, owned, opened] of asked) {
      expect([file, owned]).toEqual([LOCK, ['stage2']]);
      expect(opened).toMatchObject({ contentType: 'application/json' });
    }
  });

  test.each<[string, () => Promise<Files> | Files, Map<string, string>?]>([
    ['ファイルがない', () => ({})],
    [
      '別の鍵で作った',
      async () => ({ [LOCK]: await locked('stage2', Buffer.alloc(32, 8).toString('base64url')) }),
    ],
    [
      '代わりのページが返る',
      () => ({ [LOCK]: '<!doctype html><p>ページがありません</p>'.repeat(10) }),
    ],
    ['別の品のもの', async () => ({ [LOCK]: await locked('sword') })],
    ['守ると決めていない品のもの', async () => ({ [LOCK]: await locked() }), new Map()],
  ])('TC-110-02: 開けないファイルを使う品は、動くと言わない: %s', async (_, files, keys) => {
    expect((await check(await files(), { ...(keys && { keys }) }))?.verdict).toBe('broken');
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

  test('TC-110-04: 守る前のファイルが公開されたままか。代わりのページや、違う中身では残っていないとし、分からなければ null', async () => {
    const path = '/my-game/data/stage2.json';
    const look = async (files: Files, fetchFile = siteOf(files)) => {
      const keys = new Map([['stage2', KEY]]);
      return (await lookAtLocked(path, { page: url, keys, fetchFile })).isLeftOpen;
    };
    const lock = { [LOCK]: await locked() };
    expect(await look({ ...lock, [PLAIN]: STAGE })).toBe(true);
    for (const other of [page(), '{"title":"見本"}'])
      expect(await look({ ...lock, [PLAIN]: other })).toBe(false);
    for (const files of [{}, lock, { [PLAIN]: STAGE }]) expect(await look(files)).toBe(false);
    expect(await look({}, () => Promise.reject(new Error('down')))).toBeNull();
  });

  test('TC-181-01: いまの鍵で開かないファイルを見分ける。取れないときは決めない。ないファイルと、知らない品のものは数えない', async () => {
    const path = '/my-game/data/stage2.json';
    const look = (files: Files, key = KEY, fetchFile = siteOf(files)) =>
      lookAtLocked(path, { page: url, keys: new Map([['stage2', key]]), fetchFile });
    const mine = { [LOCK]: await locked(), [PLAIN]: STAGE };
    expect(await look(mine)).toEqual({ isLeftOpen: true, isClosed: false, item: 'stage2' });
    const other = randomBytes(32).toString('base64url');
    // 中身を比べられないので、公開されたままかどうかは決めない。
    expect(await look(mine, other)).toEqual({ isLeftOpen: null, isClosed: true, item: 'stage2' });
    const alone = { [LOCK]: mine[LOCK] };
    expect(await look(alone, other)).toMatchObject({ isLeftOpen: false, isClosed: true });
    for (const files of [{ [LOCK]: await locked('sword') }, {}, { [LOCK]: page() }])
      expect(await look(files)).toMatchObject({ isClosed: false });
    const down = () => Promise.reject(new Error('down'));
    expect(await look({}, KEY, down)).toEqual({ isLeftOpen: null, isClosed: null, item: null });
  });

  test('TC-110-10: 持っていない品の鍵では開かず、同じファイルは1回だけ開く', async () => {
    const files = { [LOCK]: await locked(), [`${url}sword.lock`]: await locked('sword') };
    const keys = new Map([
      ['stage2', KEY],
      ['sword', KEY],
    ]);
    const { openFile, askedFor } = lockedFiles(siteOf(files), { page: url, keys });
    expect(await openFile(LOCK, ['sword'])).toBe('not_owned');
    expect(await openFile(LOCK, [])).toBe('not_owned');
    expect(askedFor([{ id: 'stage2' }])).toEqual({ locked: [], unopened: [], isAllOpened: true });
    const [one, other] = await Promise.all([
      openFile(LOCK, ['stage2']),
      openFile(LOCK, ['stage2']),
    ]);
    expect(one).toMatchObject({ contentType: 'application/json' });
    expect(other).toBe(one);
    expect(await openFile(LOCK, ['sword'])).toBe('not_owned');
    await openFile(`${url}sword.lock`, ['sword']);
    const own = ['/my-game/data/stage2.json'];
    expect(askedFor([{ id: 'stage2' }])).toEqual({ locked: own, unopened: [], isAllOpened: true });
    // ほかのサイトのものは開くが、場所は覚えない。
    const far = 'https://cdn.jsdelivr.net/x.lock';
    const others = lockedFiles(siteOf({ [far]: await locked() }), { page: url, keys });
    expect(await others.openFile(far, ['stage2'])).toMatchObject({
      body: expect.anything() as unknown,
    });
    expect(others.askedFor([{ id: 'stage2' }])).toEqual({
      locked: [],
      unopened: [],
      isAllOpened: true,
    });
    const wrong = new Map([['stage2', randomBytes(32).toString('base64url')]]);
    const farther = lockedFiles(siteOf({ [far]: await locked() }), { page: url, keys: wrong });
    expect(await farther.openFile(far, ['stage2'])).toBe('broken');
    expect(farther.askedFor([{ id: 'stage2' }])).toEqual({
      locked: [],
      unopened: [],
      isAllOpened: false,
    });
    // 開けなかったものも、直るまで見張るために覚える。
    const old = lockedFiles(
      siteOf({ [LOCK]: await locked('stage2', randomBytes(32).toString('base64url')) }),
      { page: url, keys },
    );
    expect(await old.openFile(LOCK, ['stage2'])).toBe('broken');
    expect(old.askedFor([{ id: 'stage2' }])).toEqual({
      locked: own,
      unopened: own,
      isAllOpened: false,
    });
  });

  test('TC-110-11: 代役の印から、元の住所と、その回に持てる品だけを取り出す', () => {
    const item = (id: string) => ({ id, name: id, count: 1 });
    const trial = { owned: [item('sword')], buys: { product: 'x', gives: [item('stage2')] } };
    const opening = (asked: string) => openingIn(asked, 'log1', trial);
    expect(opening(`${LOCK}?log1=sword,stage2,shield`)).toEqual({
      ...{ url: LOCK, owned: ['sword', 'stage2'] },
    });
    expect(opening(`${LOCK}?v=1&b&log1=shield`)).toEqual({ url: `${LOCK}?v=1&b`, owned: [] });
    expect(opening(`${LOCK}?v=log1`)).toBeNull();
  });
});

test('TC-110-07: 知らせに出す場所は、読める形に戻す。見えない字が混ざるなら戻さない', () => {
  expect(shownPath('/%E5%9F%8E/1%20.json')).toBe('/%E5%9F%8E/1%20.json');
  expect(shownPath('/%E5%9F%8E/1.json')).toBe('/城/1.json');
  for (const odd of ['/%0Aa', '/%E2%80%AEa', '/%60a', '/%FF']) expect(shownPath(odd)).toBe(odd);
});

// 本物のブラウザの代役を何度も動かすので、混んだ機械では時間がかかる。
describe('守ったファイルのあるゲームを、売る前に確かめる', { timeout: 60_000 }, () => {
  async function setup() {
    const files: Files = {};
    const state = { plain: true, down: false, slow: null as (() => void) | null };
    const t = await checkedGame({
      reviewer: new PracticeReviewer(),
      runner: new PracticeRunner({ globalName: 'gameShop' }),
      fetchFile: (asked) => {
        if (asked.includes('/slow/')) state.slow?.();
        if (state.down && asked.endsWith('.lock')) return Promise.reject(new Error('unreachable'));
        return state.plain || !asked.endsWith('.json')
          ? siteOf(files)(asked)
          : Promise.reject(new Error('unreachable'));
      },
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

  /** 翌日の見回り。 */
  async function nextDay({ core }: Pick<Checked, 'core'>, days = 1, onStep = () => undefined) {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * DAY });
    await core.watchPages({ onStep }).finally(() => vi.useRealTimers());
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
    expect(await t.subjects()).not.toContain('有料のファイルが、買わなくても開ける状態です');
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
    const told = '有料のファイルが、買わなくても開ける状態です';
    expect((await t.subjects()).filter((subject) => subject === told)).toHaveLength(1);
    expect(t.sent.find(({ subject }) => subject.endsWith(told))?.text).toContain(`- \`${path}\``);

    // まだ残っているか、つながらない間は、知らせを残し、メールは重ねない。
    for (const isPlain of [true, false]) {
      t.state.plain = isPlain;
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [path] });
    }
    expect((await t.subjects()).filter((subject) => subject === told)).toHaveLength(1);

    t.state.plain = true;
    delete t.files[plain];
    await nextDay(t);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [] });
  });

  test('TC-110-12: 元のファイルが取れなくても、品の結果は変えない。取れるようになった次の見回りで知らせる', async () => {
    const t = await setup();
    const plain = t.at('data/stage2.json');
    t.files[plain] = STAGE;
    t.state.plain = false;
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', exposed: [] });
    t.state.plain = true;
    await nextDay(t);
    expect(await t.stateOf()).toMatchObject({ exposed: [new URL(plain).pathname] });
    // 売っていない品では、知らせない。
    await t.core.deliverMails();
    t.sent.length = 0;
    await t.db.update(schema.productChecks).set({ exposed: [] });
    const stops = [
      () => t.db.update(schema.products).set({ active: false }),
      () => t.db.update(schema.productChecks).set({ status: 'stopped' }),
    ];
    for (const [index, stop] of stops.entries()) {
      await stop();
      await nextDay(t, index + 2);
      expect(await t.stateOf()).toMatchObject({ exposed: [] });
      expect(await t.subjects()).toEqual([]);
      await t.db.update(schema.products).set({ active: true });
    }
  });

  test('TC-181-02: 開かないファイルに替わったら、売ったまま、見回りで開発者に1回だけ知らせる。直すと知らせが消える', async () => {
    const t = await setup();
    const plain = t.at('data/stage2.json');
    const path = new URL(plain).pathname;
    t.files[plain] = STAGE;
    await t.tryOut('stage2');
    await t.core.runChecks();
    const all = await t.subjects();
    const right = t.files[`${plain}.lock`] ?? '';
    t.files[`${plain}.lock`] = await locked('stage2', randomBytes(32).toString('base64url'));
    for (const day of [1, 2]) await nextDay(t, day);
    // 比べられない間は、元のファイルが残っているという知らせも残す。
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'passed', pending: false, unopened: [`${path}.lock`], exposed: [path] },
    });
    expect((await t.buyAs()).order.status).toBe('paid');
    const told = '買った人が、有料のファイルを開けません';
    // 翌日の時刻で頼んだメールを、いま送る。
    await t.db.update(schema.mails).set({ nextAttemptAt: new Date(0) });
    const news = (await t.subjects()).filter((subject) => !all.includes(subject));
    expect(news.filter((subject) => subject.endsWith(told))).toHaveLength(1);
    expect(t.sent.find(({ subject }) => subject.endsWith(told))?.text).toContain(`${path}.lock`);

    // 前に「動く」と答えた品でも、ファイルが開かないうちは、人に回す。
    const [made] = await t.report();
    const { contentHash } = schema.productChecks;
    await t.db.update(schema.productChecks).set({ reportedHash: sql`${contentHash}` });
    await t.core.runChecks();
    expect(await t.reportState(made)).toBe('person');

    // つながらない間は、前の結果のまま残す。
    t.state.down = true;
    await nextDay(t, 3);
    expect(await t.stateOf()).toMatchObject({ unopened: [`${path}.lock`] });
    t.state.down = false;
    t.files[`${plain}.lock`] = right;
    await nextDay(t, 4);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', unopened: [] });
  });

  test('TC-181-05: 「使えない」に答える前に、もう一度ファイルを見る。開かなくなっていれば人に回し、直っていれば使い方を返す', async () => {
    const t = await setup();
    const lock = t.at('data/stage2.json.lock');
    await t.tryOut('stage2');
    await t.core.runChecks();
    const right = t.files[lock] ?? '';
    const wrong = await locked('stage2', randomBytes(32).toString('base64url'));
    // 同じページで1回は見直してあり、前の結果で答える場面にする。
    const { contentHash } = schema.productChecks;
    const known = () =>
      t.db.update(schema.productChecks).set({ reportedHash: sql`${contentHash}` });
    await known();
    t.files[lock] = wrong;
    const [first] = await t.report();
    await t.core.runChecks();
    expect(await t.reportState(first)).toBe('person');
    expect((await t.todos())[0]).toMatchObject({ cause: 'file_unopened' });

    // 運営が見終えたあとで、開発者が直した。次の見回りを待たずに、直ったと分かる。
    await t.db.update(schema.productChecks).set({
      ...{ reviewSince: null, reviewCause: null, reviewBy: null },
    });
    expect(await t.stateOf()).toMatchObject({ unopened: [expect.stringContaining('.lock')] });
    t.files[lock] = right;
    const [second] = await t.report();
    await t.core.runChecks();
    expect(await t.reportState(second)).toBe('answered');
    expect(await t.stateOf()).toMatchObject({ state: 'passed', unopened: [] });

    // 開発者の「もう一度確認する」と重なっても、同じように、答える前に見る。
    await known();
    t.files[lock] = wrong;
    const [third] = await t.report();
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.reportState(third)).toBe('person');
  });

  test('TC-181-07: 画面は変わっても、守ったファイルが開かなければ、「動いています」とは答えない。見張りも続ける', async () => {
    const t = await setup();
    const plain = t.at('data/stage2.json');
    t.files[t.at('')] = page(LENIENT);
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', unopened: [] });
    t.files[`${plain}.lock`] = await locked('stage2', randomBytes(32).toString('base64url'));
    const [made] = await t.report();
    await t.core.runChecks();
    expect(await t.reportState(made)).toBe('person');
    expect((await t.todos())[0]).toMatchObject({ cause: 'file_unopened' });
    const { pathname } = new URL(plain);
    const id = await t.productId();
    const rowOf = () =>
      t.db.query.productChecks.findFirst({ where: (one, { eq: is }) => is(one.productId, id) });
    const row = await rowOf();
    const [lockedFiles, unopened] = [[pathname], [pathname]];
    expect(row).toMatchObject({ status: 'passed', lockedFiles, unopened });

    // 開かないまま、ページの別の所だけを変えて頼み直しても、人が見る期限は外れない。
    const { reviewBy } = row ?? {};
    expect(reviewBy).toBeInstanceOf(Date);
    t.files[t.at('')] = `${page(LENIENT)}<!-- 2 -->`;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await rowOf()).toMatchObject({ reviewCause: 'file_unopened', reviewBy, unopened });
    const reports = await t.db.query.itemReports.findMany({
      where: (one, { eq: is }) => is(one.productId, id),
    });
    expect(reports.map(({ status, verdict }) => [status, verdict])).toEqual([['person', 'unsure']]);
  });

  test('TC-181-06: 別のファイルも開かなくなったら、もう1通だけ知らせる', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    await t.core.runChecks();
    const one = t.at('data/stage2.json.lock');
    const two = t.at('data/map.json.lock');
    const wrong = await locked('stage2', randomBytes(32).toString('base64url'));
    const files = [one, two].map((file) => new URL(file).pathname.replace('.lock', ''));
    await t.db.update(schema.productChecks).set({ lockedFiles: files });
    t.files[two] = t.files[one] ?? '';
    t.files[one] = wrong;
    const told = '買った人が、有料のファイルを開けません';
    const letters = async () => {
      await t.db.update(schema.mails).set({ nextAttemptAt: new Date(0) });
      return (await t.subjects()).filter((subject) => subject.endsWith(told)).length;
    };
    await nextDay(t, 1);
    expect(await letters()).toBe(1);
    t.files[two] = wrong;
    for (const day of [2, 3]) await nextDay(t, day);
    expect(await letters()).toBe(2);
    expect((await t.stateOf())?.unopened).toHaveLength(2);
  });

  test('TC-181-12: 直したあと、頼む前に見回りが来ても、自動で確かめ直して期限を外す。人が通した品でも同じ', async () => {
    const t = await setup();
    const lock = t.at('data/stage2.json.lock');
    await t.tryOut('stage2');
    await t.core.runChecks();
    const right = t.files[lock] ?? '';
    t.files[lock] = await locked('stage2', randomBytes(32).toString('base64url'));
    const { contentHash } = schema.productChecks;
    const known = { reportedHash: sql`${contentHash}`, byPerson: true };
    await t.db.update(schema.productChecks).set(known);
    await t.report();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ until: expect.any(String) as string });
    t.files[lock] = right;
    await t.core.watchPages({ restMs: 0 });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null, unopened: [] });
  });

  test('TC-181-13: ページが変わっても、覚えているファイルが開かない間は、期限なしに「動く」と決めない', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    await t.core.runChecks();
    const other = t.at('data/map.json');
    t.files[`${other}.lock`] = await locked('stage2', randomBytes(32).toString('base64url'));
    const files = [t.at('data/stage2.json'), other].map((file) => new URL(file).pathname);
    await t.db.update(schema.productChecks).set({ lockedFiles: files });
    t.files[t.at('')] = `${page()}<!-- 2 -->`;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'passed', note: 'file_unopened', until: expect.any(String) as string },
    });
    // 期限が過ぎて止まったあとに頼み直しても、開かない間は売り始めない。
    await t.db.update(schema.productChecks).set({ reviewBy: new Date(0) });
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review', unopened: [`${files[1]}.lock`] });
    // もう使っていないファイルなら、消して頼み直す。
    delete t.files[`${other}.lock`];
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', note: null, until: null });
  });

  test('TC-181-15: 取るたびに開いたり開かなかったりするサイトでも、1日の上限で終わり、仕事を繰り返さない', async () => {
    const t = await setup();
    const lock = t.at('data/stage2.json.lock');
    await t.tryOut('stage2');
    await t.core.runChecks();
    const right = t.files[lock] ?? '';
    const wrong = await locked('stage2', randomBytes(32).toString('base64url'));
    // 今日の回数を使い切り、開かないために人を待っている品。
    await t.db.update(schema.gameChecks).set({ reviews: 5, reviewedAt: new Date() });
    const { contentHash } = schema.productChecks;
    await t.db.update(schema.productChecks).set({
      ...{ reportedHash: sql`${contentHash}`, unopened: [new URL(lock).pathname.slice(0, -5)] },
      ...{ reviewSince: new Date(), reviewCause: 'file_unopened' },
      ...{ reviewBy: new Date(Date.now() + DAY) },
    });
    let asked = 0;
    Object.defineProperty(t.files, lock, { get: () => ((asked += 1) % 2 ? right : wrong) });
    await t.report();
    const stop = new AbortController();
    let steps = 0;
    const onStep = () => void ((steps += 1) > 200 && stop.abort());
    await t.core.runChecks({ signal: stop.signal, onStep });
    // 1日1回の見回りが頼むのも、1回に1つまで。
    await t.core.watchPages({ restMs: 0 });
    await t.core.runChecks({ signal: stop.signal, onStep });
    expect(stop.signal.aborted).toBe(false);
  });

  test('TC-181-10: 開かないまま、間に「動かない」がはさまっても、売り始めずに人を待つ', async () => {
    const t = await setup();
    const { pathname } = new URL(t.at('data/stage2.json'));
    t.files[t.at('')] = page(LENIENT);
    await t.tryOut('stage2');
    await t.core.runChecks();
    t.files[t.at('data/stage2.json.lock')] = await locked(
      ...(['stage2', randomBytes(32).toString('base64url')] as const),
    );
    t.files[t.at('')] = page('');
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    t.files[t.at('')] = `${page(LENIENT)}<!-- 2 -->`;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review', unopened: [`${pathname}.lock`] });
  });

  test('TC-181-09: 売っている間に見つかった開かないファイルも、直して頼み直せば、期限なしに戻る。知らせは1通のまま', async () => {
    const t = await setup();
    const lock = t.at('data/stage2.json.lock');
    await t.tryOut('stage2');
    await t.core.runChecks();
    const right = t.files[lock] ?? '';
    t.files[lock] = await locked('stage2', randomBytes(32).toString('base64url'));
    const { contentHash } = schema.productChecks;
    await t.db.update(schema.productChecks).set({ reportedHash: sql`${contentHash}` });
    await t.report();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'passed', until: expect.any(String) as string },
    });
    t.files[lock] = right;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null, unopened: [] });
    const told = '買った人が、有料のファイルを開けません';
    expect((await t.subjects()).filter((subject) => subject.endsWith(told))).toHaveLength(1);
  });

  test('TC-181-11: 期限が過ぎて止まった品は、ファイルが開かないまま売り始めない。ファイルだけを直して頼み直せば、また売れる', async () => {
    const t = await setup();
    const plain = t.at('data/stage2.json');
    t.files[t.at('')] = page(LENIENT);
    await t.tryOut('stage2');
    await t.core.runChecks();
    const right = t.files[`${plain}.lock`] ?? '';
    t.files[`${plain}.lock`] = await locked('stage2', randomBytes(32).toString('base64url'));
    await t.report();
    await t.core.runChecks();
    const id = await t.productId();
    const rowOf = () =>
      t.db.query.productChecks.findFirst({ where: (one, { eq: is }) => is(one.productId, id) });
    const unopened = [new URL(plain).pathname];
    // 期限が過ぎて止まったあとも、開かないまま、売り始めない。
    await t.db.update(schema.productChecks).set({ reviewBy: new Date(0) });
    await t.core.runChecks();
    expect(await rowOf()).toMatchObject({ status: 'stopped', reason: 'unreviewed' });
    t.files[t.at('')] = `${page(LENIENT)}<!-- 2.5 -->`;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    const waiting = { status: 'waiting', reviewCause: 'file_unopened', unopened };
    expect(await rowOf()).toMatchObject(waiting);
    // ファイルだけを直して頼み直せば、また売れて、期限もない。
    t.files[`${plain}.lock`] = right;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await rowOf()).toMatchObject({ status: 'passed', reviewBy: null, unopened: [] });
  });

  test('TC-181-08: 返金したあとも使えるために止めた品でも、ファイルが開かないうちは、「動いています」と答えない', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    await t.core.runChecks();
    const { contentHash } = schema.productChecks;
    const made = await t.report(2);
    const lock = t.at('data/stage2.json.lock');
    t.files[lock] = await locked('stage2', randomBytes(32).toString('base64url'));
    const files = [new URL(t.at('data/stage2.json')).pathname];
    const stopped = { status: 'stopped' as const, reason: 'kept_after_refund' };
    const known = { ...stopped, reportedHash: sql`${contentHash}` };
    await t.db.update(schema.productChecks).set({ ...known, unopened: files, lockedFiles: files });
    await t.core.runChecks();
    for (const one of made) expect(await t.reportState(one)).toBe('person');
  });

  test('TC-110-13: 遅いサイトでも、1つのゲームを見る時間には上限がある', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    await t.core.runChecks();
    const lockedFiles = Array.from({ length: 20 }, (_, i) => `/slow/${i}.json`);
    await t.db.update(schema.productChecks).set({ lockedFiles });
    const asked = vi.fn();
    t.state.slow = () => {
      asked();
      vi.setSystemTime(Date.now() + 25_000);
    };
    const steps = vi.fn();
    await nextDay(t, 1, steps);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(steps.mock.calls.length).toBeGreaterThanOrEqual(3);
    // 止める合図のあとは、見に行かない。
    asked.mockClear();
    const stopping = new AbortController();
    t.state.slow = () => (asked(), stopping.abort());
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks({ signal: stopping.signal });
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
