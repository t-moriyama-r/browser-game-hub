import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, onTestFinished, test } from 'vitest';
import { SDK_PATH } from '@game-api/contracts';
import {
  createFileFetcher,
  createPageFetcher,
  defaultLimits,
  isPublicAddress,
} from '@game-api/core';
import { sdkTagProblem } from '../packages/core/src/sdk-tag.ts';
import {
  GAME_ORIGIN,
  SERVICE_URL,
  sdkTag,
  temporaryHarness,
  useHarness,
} from './support/harness.ts';

const h = await useHarness();
const SDK = `${SERVICE_URL}${SDK_PATH}`;

describe('SDK を読み込む行を探す', () => {
  test.each([
    ['そのまま貼った行', sdkTag('g1')],
    ['大文字と一重引用符', `<SCRIPT SRC='${SDK}' DATA-GAME='g1'></SCRIPT>`],
    ['引用符なし、ほかの属性と改行', `<script async\n data-game=g1\n src=${SDK}\n></script>`],
    ['`?` を付けた住所', sdkTag('g1', `${SDK}?v=1`)],
    ['小文字にすると長さが変わる文字の後', `İİİİ${sdkTag('g1')}`],
    ['ほかのスクリプトとコメントの後', `<!-- x --><script>a()</script>${sdkTag('g1')}`],
  ])('TC-TAG-01: 見つける(%s)', (_name, html) => {
    expect(sdkTagProblem(html, [SDK], 'g1')).toBeNull();
  });

  test.each([
    ['別のゲームの ID', sdkTag('g2')],
    ['ほかのゲームの行も並んでいる', `${sdkTag('g1')}${sdkTag('g2', `${SDK}?v=1`)}`],
    ['別のサーバーの SDK', sdkTag('g1', 'https://evil.example/sdk.js')],
    ['コメントの中', `<!-- ${sdkTag('g1')} -->`],
    ['閉じていないコメントの中', `<!-- ${sdkTag('g1')}`],
    ['画面に出ているだけの文字', `&lt;script src="${SDK}" data-game="g1"&gt;`],
    ['別々のタグ', `<script src="${SDK}"></script><script data-game="g1"></script>`],
    ['似た名前の属性', `<script data-src="${SDK}" data-game="g1"></script>`],
    ['途中で切れたタグ', `<script src="${SDK}" data-game="g1"`],
    ['空のページ', ''],
  ])('TC-TAG-02: 見つけたことにしない(%s)', (_name, html) => {
    expect(sdkTagProblem(html, [SDK], 'g1')).not.toBeNull();
  });

  test('TC-TAG-03: 1MB の意地悪なページでも、すぐに終わる', () => {
    const started = performance.now();
    for (const piece of ['<!--', '<script', '<script ', '<script a', '<script a=">', 'a']) {
      sdkTagProblem(piece.repeat((1024 * 1024) / piece.length), [SDK], 'g1');
      sdkTagProblem(`<script ${piece.repeat((1024 * 1024) / piece.length)}>`, [SDK], 'g1');
    }
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe('サイトの持ち主の確認', () => {
  const page = `${GAME_ORIGIN}/my-game/`;

  test('TC-SIT-01: 行を入れる前は使えず、入れて送り直すと使える', async () => {
    const { id: developerId } = await h.core.registerDeveloper(await h.newUser(), '開発者');
    const developer = { developerId };
    const game = await h.core.createGame(developer, { name: 'ゲーム', url: page });
    const user = await h.newUser();
    const open = async () => {
      await h.core.connect(user, game.id, GAME_ORIGIN);
      return h.core.createSession(user, game.id, GAME_ORIGIN);
    };
    const put = () => h.core.putSites(developer, game.id, { sites: [page] });

    h.setPages(() => Promise.resolve('<h1>まだ</h1>'));
    const before = await put();
    expect(before.sites).toMatchObject([{ origin: GAME_ORIGIN, verified: false }]);
    // AI がそのまま直せるように、入れる行を理由に書く。
    expect(before.problems).toEqual([
      { origin: GAME_ORIGIN, message: expect.stringContaining(sdkTag(game.id)) as string },
    ]);
    await expect(open()).rejects.toMatchObject({ code: 'origin_not_allowed' });

    h.setPages(() => Promise.resolve(sdkTag(game.id)));
    expect(await put()).toMatchObject({
      sites: [{ origin: GAME_ORIGIN, verified: true }],
      problems: [],
    });
    await expect(open()).resolves.toBeDefined();
  });

  test('TC-138-07: ほかの開発者のゲームも確かめ済みの住所だけを、並んでいると伝える', async () => {
    const t = await temporaryHarness({});
    const [first, second] = [await t.newGame(), await t.newGame()];
    const put = (sites: string[]) => t.core.putSites(first.developer, first.game.id, { sites });
    const own = 'https://own.example/';
    t.setPages(() => Promise.resolve(sdkTag(first.game.id)));
    expect((await put([page, own])).shared).toEqual([GAME_ORIGIN]);
    expect(await t.core.listGames(first.developer.developerId)).toMatchObject([
      { shared: [GAME_ORIGIN] },
    ]);
    // 自分のゲームどうしと、まだ確かめていないほかの人の住所では、言わない。
    const mine = await t.core.createGame(first.developer, { name: '2つ目' });
    t.setPages(() => Promise.resolve(sdkTag(mine.id)));
    await t.core.putSites(first.developer, mine.id, { sites: [own] });
    t.setPages(() => Promise.resolve('<h1>まだ</h1>'));
    await t.core.putSites(second.developer, second.game.id, { sites: [own] });
    expect((await put([own])).shared).toEqual([]);
  });

  test('TC-SIT-02: 確かめたサイトは、後で開けなくなっても止まらない', async () => {
    const { developer, game } = await h.newGame();
    const asked: string[] = [];
    h.setPages((url) => {
      asked.push(url);
      return Promise.reject(new Error('secret-internal-detail'));
    });
    const result = await h.core.putSites(developer, game.id, {
      sites: [page, 'https://second.example/a', 'https://second.example/b'],
    });
    expect(asked).toEqual([page, 'https://second.example/a', 'https://second.example/b']);
    expect(result.sites).toEqual([
      { origin: GAME_ORIGIN, url: page, verified: true },
      { origin: 'https://second.example', url: 'https://second.example/a', verified: false },
    ]);
    expect(result.problems).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('secret-internal-detail');
  });

  test('TC-SIT-07: 同じサイトのページをいくつ送っても、1行が見つかったページを覚える', async () => {
    const { developer, game } = await h.newGame();
    const [first, second] = ['https://pages.example/me/', 'https://pages.example/me/game/'];
    h.setPages((url) => Promise.resolve(url === second ? sdkTag(game.id) : '<h1>目次</h1>'));
    const result = await h.core.putSites(developer, game.id, { sites: [first, second] });
    expect(result.sites).toEqual([
      { origin: 'https://pages.example', url: second, verified: true },
    ]);
  });

  test('TC-SIT-03: 他人のゲームでは、ページを取りに行く前に断る', async () => {
    const { game } = await h.newGame();
    const stranger = await h.core.registerDeveloper(await h.newUser(), '別の開発者');
    let asked = 0;
    h.setPages(() => {
      asked += 1;
      return Promise.resolve('');
    });
    await expect(
      h.core.putSites({ developerId: stranger.id }, game.id, { sites: ['https://x.example/'] }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(asked).toBe(0);
  });
});

describe('サイトを確かめる回数', () => {
  const pages = (count: number, host = 'https://a.example') =>
    Array.from({ length: count }, (_, i) => `${host}/${i}`);
  /** 数える窓は、ほかのテストと違う長さにして、同じサイトの分が混ざらないようにする。 */
  async function counted(limits: Partial<typeof defaultLimits>, wait = 0) {
    const t = await temporaryHarness({ limits: { ...defaultLimits, ...limits } });
    const { developer, game } = await t.newGame();
    const state = { asked: 0, open: 0, most: 0 };
    t.setPages(async () => {
      state.asked += 1;
      state.open += 1;
      state.most = Math.max(state.most, state.open);
      await new Promise((done) => setTimeout(done, wait));
      state.open -= 1;
      return '';
    });
    const put = (sites: string[], own = { developer, game }) =>
      t.core.putSites(own.developer, own.game.id, { sites });
    return { ...t, developer, game, state, put };
  }
  const tooMany = { code: 'too_many_requests' };

  test('TC-61-01: 開発者ごとの上限を超えたら、ページを取りに行かず、サイトの登録も変えない', async () => {
    const t = await counted({ pagesPerDeveloper: [{ max: 10, seconds: 600 }] });
    await t.put(pages(8));
    expect(t.state.asked).toBe(8);
    const before = await t.core.getGame(t.game.id);
    await expect(t.put(pages(3, 'https://b.example'))).rejects.toMatchObject(tooMany);
    expect(t.state.asked).toBe(8);
    expect(await t.core.getGame(t.game.id)).toEqual(before);
    // ほかの開発者は、いつもどおり。
    const other = await t.newGame();
    const asked = t.state.asked;
    await t.put(pages(3), other);
    expect(t.state.asked).toBe(asked + 3);
  });

  test('TC-61-02: 何人で頼んでも、1つのサイトを開く回数には上限がある', async () => {
    const t = await counted({ pagesPerHost: [{ max: 6, seconds: 60 }] });
    const other = await t.newGame();
    const { asked } = t.state;
    await t.put(pages(4));
    await expect(t.put(pages(4), other)).rejects.toMatchObject(tooMany);
    await t.put(pages(4, 'https://b.example'), other);
    expect(t.state.asked).toBe(asked + 8);
  });

  test('TC-61-05: 上限を超えていても、やめたサイトはすぐに外せる。新しいサイトは足せない', async () => {
    const t = await counted({ pagesPerDeveloper: [{ max: 3, seconds: 600 }] });
    const [kept, old] = ['https://kept.example/game/', 'https://old.example/'];
    t.setPages(() => Promise.resolve(sdkTag(t.game.id)));
    await t.put([kept, old]);
    let asked = 0;
    t.setPages(() => Promise.reject(new Error(`${(asked += 1)}`)));
    await expect(t.put([kept, old, 'https://new.example/'])).rejects.toMatchObject(tooMany);
    const { sites } = await t.put([kept]);
    expect(sites).toEqual([{ origin: 'https://kept.example', url: kept, verified: true }]);
    // 同じサイトでも、別のページに変えるときは、確かめるまで受けない。
    await expect(t.put(['https://kept.example/new/'])).rejects.toMatchObject(tooMany);
    await expect(t.put([kept, 'https://kept.example/new/'])).rejects.toMatchObject(tooMany);
    expect((await t.put([])).sites).toEqual([]);
    expect(asked).toBe(0);
  });

  test('TC-61-08: 上限を超えたときに残した、確かめていないサイトは、確かめていないままになる', async () => {
    const t = await counted({ pagesPerDeveloper: [{ max: 3, seconds: 120 }] });
    const [bare, old] = ['https://bare.example/', 'https://old.example/'];
    t.setPages(() => Promise.resolve('<p>タグなし</p>'));
    await t.put([bare, old]);
    t.setPages(() => Promise.resolve(sdkTag(t.game.id)));
    const { sites, problems } = await t.put([bare]);
    expect(sites).toEqual([{ origin: 'https://bare.example', url: bare, verified: false }]);
    expect(problems).toMatchObject([
      { message: expect.stringContaining('時間をおいて') as string },
    ]);
  });

  test('TC-61-06: いつもの上限なら、普通の登録と直しでは届かない', async () => {
    const t = await counted({});
    for (let i = 0; i < 30; i += 1) await t.put(['https://one.example/']);
    const many = await t.newGame();
    for (let i = 0; i < 4; i += 1) await t.put(pages(20, 'https://many.example'), many);
    // 手元のページは通信しないので、数えない。
    const local = await t.newGame();
    for (let i = 0; i < 20; i += 1) await t.put(pages(20, 'http://localhost:5173'), local);
  });

  test('TC-61-07: 使えない住所が混ざっていたら、ほかのページも開かずに断る', async () => {
    const t = await counted({});
    const mixed = ['https://a.example/', 'http://b.example/'];
    await expect(t.put(mixed)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(t.state.asked).toBe(0);
  });

  test('TC-61-03: 1回の登録で同時に開くのは4ページまで', async () => {
    const t = await counted({}, 20);
    const result = await t.put(pages(20));
    expect(t.state).toMatchObject({ asked: 20, most: 4 });
    expect(result.sites).toHaveLength(1);
  });
});

describe('登録されたページを取りに行く', () => {
  test.each([
    ...['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1'],
    ...['0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1'],
    ...['::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::a00:1', '2002:7f00:1::'],
    ...['2001:db8::1', 'localhost', ''],
  ])('TC-FET-01: 内側の番号 %s にはつながない', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
  test.each(['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111'])(
    'TC-FET-02: 公開の番号 %s にはつなぐ',
    (address) => expect(isPublicAddress(address)).toBe(true),
  );

  const dir = mkdtempSync(join(tmpdir(), 'game-api-tls-'));
  afterAll(() => rmSync(dir, { recursive: true }));
  const [keyFile, certFile] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'],
      ...['-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certFile, 'utf8');

  const site = async (listener: RequestListener) => {
    const requests: string[] = [];
    const server = createServer({ key: readFileSync(keyFile), cert }, (request, response) => {
      requests.push(request.url ?? '');
      void listener(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    return { requests, port, url: `https://localhost:${port}/` };
  };
  // 手元のサーバーにつなぐテストだけ、内側の番号を許す。
  const fetchPage = createPageFetcher({ isAllowed: () => true, ca: cert, timeoutMs: 500 });
  const open = async (target: string) => (await fetchPage(target)).html;

  test('TC-FET-03: 名前が内側を指していても、番号で書かれていても、つながない', async () => {
    const { requests, port, url } = await site((_request, response) => response.end('inside'));
    const guarded = createPageFetcher({ ca: cert });
    for (const target of [
      ...[url, `https://127.0.0.1:${port}/`, `https://[::1]:${port}/`],
      ...[`https://2130706433:${port}/`, `http://localhost:${port}/`],
    ]) {
      await expect(guarded(target)).rejects.toThrow(/not a public/);
    }
    expect(requests).toEqual([]);
    expect(await open(url)).toBe('inside');
  });

  test('TC-FET-06: 開いた小窓との通信を切る設定を、応答のヘッダーから読む', async () => {
    const { url } = await site(({ url: path }, response) => {
      if (path === '/cut') response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      response.end('');
    });
    expect((await fetchPage(url)).openerPolicy).toBeNull();
    expect((await fetchPage(`${url}cut`)).openerPolicy).toBe('same-origin');
  });

  test('TC-FET-04: 同じサイトの中の移動だけをたどる', async () => {
    const { url, requests } = await site(({ url: path }, response) => {
      const to: Record<string, string> = {
        '/': '/game/',
        '/out': 'https://other.example/',
        '/loop': '/loop',
      };
      const location = to[path ?? ''];
      if (location) response.writeHead(302, { location });
      response.end('found');
    });
    expect(await open(url)).toBe('found');
    await expect(open(`${url}out`)).rejects.toThrow('redirected to https://other.example');
    await expect(open(`${url}loop`)).rejects.toThrow('too many redirects');
    expect(requests.filter((path) => path === '/loop')).toHaveLength(4);
  });

  test('TC-FET-05: 大きすぎるページは先頭だけを読み、返事が来ない所と 404 はあきらめる', async () => {
    const { url } = await site(({ url: path }, response) => {
      if (path === '/slow') return;
      if (path === '/missing') response.statusCode = 404;
      response.end('x'.repeat(3 * 1024 * 1024));
    });
    expect(await open(url)).toHaveLength(1024 * 1024);
    await expect(open(`${url}slow`)).rejects.toThrow();
    await expect(open(`${url}missing`)).rejects.toThrow('status 404');
  });

  test('TC-FET-07: ゲームのファイルは、「ない」と「取れなかった」を分け、大きすぎれば断る', async () => {
    const { url } = await site(({ url: path }, response) => {
      const status = Number(path?.slice(1));
      if (status) response.writeHead(status, { location: 'https://127.0.0.1/' });
      response.end(path === '/big' ? 'x'.repeat(11 * 1024 * 1024) : 'ok');
    });
    const fetchFile = createFileFetcher({ isAllowed: () => true, ca: cert, timeoutMs: 1_000 });
    expect(new TextDecoder().decode((await fetchFile(url))?.body)).toBe('ok');
    for (const status of [302, 403, 404]) expect(await fetchFile(`${url}${status}`)).toBeNull();
    for (const status of [429, 503]) await expect(fetchFile(`${url}${status}`)).rejects.toThrow();
    await expect(fetchFile(`${url}big`)).rejects.toThrow('too large');
    await expect(createFileFetcher({ ca: cert })(url)).rejects.toThrow('not a public host');
  });
});
