/** 購入の証明。買った人の端末だけが受け取って延ばせ、変わったことがあれば、必ず読み直す。 */
import { createPublicKey, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { renewProofInputSchema, TITLE_LENGTH } from '@game-api/contracts';
import { generateProofKey, type ChangeMarks, type Mark } from '@game-api/core';
import { connect, schema } from '@game-api/db';
import { copyMarks, markGame } from '../packages/core/src/marks.ts';
import { claimsOf, headerOf, isSignedBy, newDevice, signAs } from './support/device.ts';
import { by, GAME_ORIGIN, SERVICE_URL, temporaryHarness, useHarness } from './support/harness.ts';

const DAY = 24 * 60 * 60 * 1000;
const proofKey = await generateProofKey();

/** データベースの外の置き場所の代わり。 */
function outsideMarks() {
  const kept = new Map<string, Mark>();
  const state = { down: false };
  const marks: ChangeMarks = {
    put: (changes) => {
      if (state.down) return Promise.reject(new Error('置き場所につながらない'));
      for (const mark of changes) {
        const known = kept.get(mark.subject);
        if (!known || known.at <= mark.at) kept.set(mark.subject, mark);
      }
      return Promise.resolve();
    },
    latest: (subjects) => Promise.resolve(subjects.flatMap((subject) => kept.get(subject) ?? [])),
  };
  return { kept, state, marks };
}

const outside = outsideMarks();
const h = await useHarness({ proofKey, marks: outside.marks });

type Harness = Pick<typeof h, 'core' | 'newPlayer' | 'newGame'>;
/** 購入画面でログインして、証明を受け取った端末。 */
async function holder(own: Harness = h) {
  const { developer, game } = await own.newGame();
  const player = await own.newPlayer(game.id);
  const device = await newDevice();
  const receive = async () => {
    const { token } = await own.core.createSession(player.userId, game.id, GAME_ORIGIN, device.key);
    const session = await own.core.verifySession(token, GAME_ORIGIN);
    return own.core.createProof(session, token, await device.claim(token));
  };
  const renew = async (proof: string, beforeDatabase?: () => Promise<void>) =>
    own.core.renewProof(await device.renewal(proof), GAME_ORIGIN, beforeDatabase);
  return { developer, game, player, device, receive, renew };
}

/** 印を外に写し終えるまで、列にある仕事を動かす。 */
const settle = () => h.core.workQueue({ once: true });
/** 印の時刻を、書いている途中と取り違えないほど前にする。 */
function moveMarksBack() {
  for (const [subject, mark] of outside.kept)
    outside.kept.set(subject, { ...mark, at: new Date(mark.at.getTime() - DAY) });
}
const itemsOf = (proof: string) =>
  Object.fromEntries(claimsOf(proof).items.map(({ id, count }) => [id, count]));

test('TC-107-01: 購入画面で押した人の端末にだけ渡し、だれの物かが分かることは入れない', async () => {
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });
  const { game } = await h.newGame();
  const email = `${randomUUID()}@example.com`;
  const userId = await h.newUser({ email });
  const device = await newDevice();
  const post = async (path: string, body: object, headers: Record<string, string>) => {
    const response = await app.request(path, {
      ...{ method: 'POST', body: JSON.stringify(body) },
      headers: { 'content-type': 'application/json', ...headers },
    });
    return { status: response.status, body: (await response.json()) as Record<string, string> };
  };
  const screen = { origin: SERVICE_URL, 'x-user': userId };
  const site = { gameId: game.id, origin: GAME_ORIGIN };
  const ask = async (token: string, by = device) =>
    post('/v1/me/proof', await by.claim(token), {
      ...{ origin: GAME_ORIGIN, authorization: `Bearer ${token}` },
    });

  const pressed = await post('/app/connections', { ...site, key: device.key }, screen);
  expect(pressed.status).toBe(201);
  // 鍵を付けずに作ったトークンでは、証明を受け取れない。
  const quiet = await post('/app/connections', site, screen);
  expect((await ask(quiet.body.token ?? '')).status).toBe(401);
  // 秘密の半分が付いていれば、受け取らない。
  const withSecret = { ...site, key: { ...device.key, d: 'secret' } };
  expect((await post('/app/connections', withSecret, screen)).status).toBe(400);

  await h.buy({ id: pressed.body.playerId ?? '', userId, gameId: game.id }, 'stage2');
  // トークンだけを盗んでも、受け取れない。
  expect((await ask(pressed.body.token ?? '', await newDevice())).status).toBe(401);
  const { status, body } = await ask(pressed.body.token ?? '');
  expect(status).toBe(200);
  const proof = body.proof ?? '';
  const claims = claimsOf(proof);
  expect(claims).toMatchObject({
    ...{ iss: SERVICE_URL, aud: game.id, sub: pressed.body.playerId, origin: GAME_ORIGIN },
    ...{ v: 1, test: false, items: [{ id: 'stage2', count: 1 }] },
  });
  expect(claims.renew - Date.now()).toBeGreaterThan(6.9 * DAY);
  expect(claims.renew - Date.now()).toBeLessThanOrEqual(7 * DAY);
  expect(claims.exp * 1000 - Date.now()).toBeGreaterThan(364 * DAY);
  expect(JSON.stringify(claims)).not.toContain(email);
  expect(JSON.stringify(claims)).not.toContain(userId);
  const { alg, kid, typ } = headerOf(proof);
  expect({ alg, typ }).toEqual({ alg: 'ES256', typ: 'purchase-proof+jwt' });

  // 公開鍵は、だれでも取りに来られる。
  const published = await app.request('/.well-known/purchase-proof-keys.json');
  const { keys } = (await published.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const key = keys.find((one) => one.kid === kid);
  expect(isSignedBy(proof, key ?? {})).toBe(true);
  expect(JSON.stringify(keys)).not.toContain('"d"');
  // 開発者のサーバーがトークンに使う鍵とは分ける。証明が、ログインの代わりに通ることがない。
  const forTokens = await (await app.request('/.well-known/jwks.json')).text();
  expect(forTokens).not.toContain(kid);
});

test('TC-107-02: 端末の鍵の署名がなければ延ばせない。書き換えたもの、期限の切れたものも断り、消すように伝える', async () => {
  const { device, receive, renew } = await holder();
  const { proof } = await receive();
  const thief = await newDevice();
  const erase = { code: 'unauthorized', details: { proof: 'erase' } };
  const good = await device.renewal(proof);
  await expect(renew(proof)).resolves.toBeTruthy();

  const [head = '', , tail = ''] = proof.split('.');
  const richer = { ...claimsOf(proof), items: [{ id: 'stage2', name: 'x', count: 9 }] };
  const forged = `${head}.${Buffer.from(JSON.stringify(richer)).toString('base64url')}.${tail}`;
  const past = { ...claimsOf(proof), exp: Math.floor(Date.now() / 1000) - 1 };
  const stranger = signAs(proof, claimsOf(proof), await generateProofKey());
  const cases = {
    別の端末の鍵: await thief.renewal(proof),
    鍵だけ本人のもの: { ...good, signature: (await thief.claim(proof)).signature },
    箱の宛て先を差し替えたもの: { ...good, boxKey: thief.boxKey },
    別の証明への署名: { ...good, signature: (await device.claim(`${proof}x`)).signature },
    中身の書き換え: await device.renewal(forged),
    よその鍵で署名した証明: await device.renewal(stranger),
    期限切れ: await device.renewal(signAs(proof, past, proofKey)),
    証明でない文字: await device.renewal('x'),
  };
  for (const [name, input] of Object.entries(cases))
    await expect(h.core.renewProof(input, GAME_ORIGIN), name).rejects.toMatchObject(erase);
  await expect(h.core.renewProof(good, 'https://other.example')).rejects.toMatchObject(erase);
  await expect(h.core.renewProof(good, undefined)).rejects.toMatchObject(erase);

  // ゲームに渡すトークンを、証明の代わりにはできない。
  const player = await h.newPlayer((await h.newGame()).game.id);
  await expect(
    h.core.renewProof(await device.renewal(player.token), GAME_ORIGIN),
  ).rejects.toMatchObject(erase);
  // 証明も、トークンの代わりにはならない。
  await expect(h.core.verifySession(proof, GAME_ORIGIN)).rejects.toMatchObject({
    code: 'unauthorized',
  });
});

test('TC-107-03: 変わっていない人の再確認は、データベースに聞かずに、日付だけを新しくする', async () => {
  const { player, receive, renew, device } = await holder();
  await h.buy(player, 'stage2');
  await settle();
  const old = (await receive()).proof;
  // 書いている途中だったかもしれない間は、念のため読み直す。
  const asked = vi.fn(() => Promise.resolve());
  await renew(old, asked);
  expect(asked).toHaveBeenCalled();

  const clock = vi.spyOn(Date, 'now');
  onTestFinished(() => clock.mockRestore());
  clock.mockReturnValue(Date.now() + 11 * 60_000);
  const shift = vi.spyOn(outside.marks, 'latest');
  onTestFinished(() => shift.mockRestore());
  shift.mockImplementation((subjects) =>
    Promise.resolve(
      subjects.flatMap((subject) => {
        const mark = outside.kept.get(subject);
        return mark ? [{ ...mark, at: new Date(mark.at.getTime() - 11 * 60_000) }] : [];
      }),
    ),
  );
  // つながらないデータベースでも済む。
  const dead = connect('postgres://nobody@127.0.0.1:1/none');
  onTestFinished(dead.close);
  const cold = await temporaryHarness({ db: dead.db, proofKey, marks: outside.marks });
  const asleep = vi.fn(() => Promise.reject(new Error('眠っている')));
  const { proof } = await cold.core.renewProof(await device.renewal(old), GAME_ORIGIN, asleep);
  expect(asleep).not.toHaveBeenCalled();
  const [before, after] = [claimsOf(old), claimsOf(proof)];
  expect(after).toMatchObject({ items: before.items, asOf: before.asOf, cnf: before.cnf });
  expect(after.renew).toBeGreaterThan(before.renew);

  // 外に置き場所がなければ、起きてから聞く。
  const inside = await temporaryHarness({ db: dead.db, proofKey });
  await expect(
    inside.core.renewProof(await device.renewal(old), GAME_ORIGIN, asleep),
  ).rejects.toThrow('眠っている');
});

test('TC-107-10: データベースが眠っていても、変わっていない人には、起こさずに答える', async () => {
  const { player, receive, device, developer, game } = await holder();
  await h.buy(player, 'stage2');
  const { proof } = await receive();
  await settle();
  const isAwake = vi.fn(() => Promise.resolve(false));
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP', isAwake },
    auth: { authenticate: () => null },
  });
  const renew = async (input: object, more: Record<string, string> = {}) => {
    const response = await app.request('/v1/me/proof/renew', {
      ...{ method: 'POST', body: JSON.stringify(input) },
      headers: { 'content-type': 'application/json', origin: GAME_ORIGIN, ...more },
    });
    return { status: response.status, body: (await response.json()) as { error?: object } };
  };
  const input = await device.renewal(proof);
  // 買ったばかりなので、読み直す。端末は、消さずに、あとで出直す。
  const asleep = await renew(input);
  expect(asleep).toMatchObject({
    status: 503,
    body: { error: { code: 'busy', details: { waking: true } } },
  });
  expect(isAwake).toHaveBeenCalledOnce();

  isAwake.mockClear();
  moveMarksBack();
  expect((await renew(input)).status).toBe(200);
  const { signature } = await (await newDevice()).claim(proof);
  expect(await renew({ ...input, signature })).toMatchObject({
    status: 401,
    body: { error: { details: { proof: 'erase' } } },
  });
  expect(isAwake).not.toHaveBeenCalled();
  // 秘密鍵をゲームに書いてしまった人の分は、データベースで調べるので、起きるのを待ってもらう。
  const { secretKey } = await h.core.createSecretKey(developer, game.id);
  const exposed = { authorization: `Bearer ${secretKey}` };
  expect((await renew(input, exposed)).status).toBe(503);
});

test('TC-248-01: 性能の番号は、データベースが眠っていても、変えてから5分で替わる。止めても、名前を替えても、番号は変わらない', async () => {
  const { developer, game } = await h.newGame();
  const save = (attack: number, name = 'ステージ2') =>
    h.core.putProduct(developer, game.id, 'stage2', {
      items: { stage2: { name, data: { attack } } },
      product: { name: 'ステージ2', price: 300 },
    });
  const copy = () => copyMarks(h.db, outside.marks);
  const isAwake = vi.fn(() => Promise.resolve(false));
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP', isAwake },
    auth: { authenticate: () => null },
  });
  const ask = async (id: string = game.id) => {
    const response = await app.request(`/v1/games/${id}/item-data/version`);
    const cache = response.headers.get('cache-control') ?? '';
    const kept = [/max-age=(\d+)/, /s-maxage=(\d+)/].map((age) =>
      Number(age.exec(cache)?.[1] ?? 0),
    );
    return { status: response.status, body: (await response.json()) as object, kept };
  };
  const answer = (version: number) => ({ status: 200, body: { version }, kept: [60, 300] });

  // 性能を一度も登録していないゲームは、印がない。起きてから、もとの番号を見る。
  expect((await ask()).status).toBe(503);
  expect(isAwake).toHaveBeenCalledOnce();
  isAwake.mockClear();

  await save(30);
  await copy();
  expect(await ask()).toEqual(answer(1));
  await save(50);
  await copy();
  expect(await ask(game.id.toUpperCase())).toEqual(answer(2));
  await save(50, '2面');
  await copy();
  expect(await ask()).toEqual(answer(2));
  await h.db.update(schema.games).set({ status: 'suspended' }).where(eq(schema.games.id, game.id));
  await copy();
  expect(await ask()).toEqual(answer(2));
  await h.db.transaction((tx) => markGame(tx, game.id));
  await copy();
  expect(await ask()).toEqual(answer(2));
  // 作っていない番号には、印も見ずに答える。
  expect((await ask(randomUUID())).status).toBe(404);
  expect(isAwake).not.toHaveBeenCalled();
});

describe('変わったあとの再確認', () => {
  type Holder = Awaited<ReturnType<typeof holder>> & { orderId: string; amount: number };
  const erase = { details: { proof: 'erase' } };
  const suspend = { details: { proof: 'suspend' } };
  const sites = (urls: string[]) => (t: Holder) =>
    h.core.putSites(t.developer, t.game.id, { sites: urls });

  /** 変わったことだけで読み直すのを見る。 */
  async function boughtLongAgo(): Promise<Holder & { proof: string }> {
    const t = await holder();
    const { id: orderId, amount } = await h.buy(t.player, 'stage2');
    const { proof } = await t.receive();
    await settle();
    moveMarksBack();
    return { ...t, orderId, amount, proof };
  }

  test.each<[string, (t: Holder) => Promise<unknown>, Record<string, number>]>([
    ['買い足し', (t) => h.buy(t.player, 'gacha', { draws: 30 }), { stage2: 1 }],
    ['返金', (t) => h.refund(t.orderId, t.amount), {}],
    ['申し立て', (t) => h.risk('payment.disputed', t.orderId), {}],
  ])('TC-107-04: %sは、持ち物を読み直す', async (_, change, expected) => {
    const t = await boughtLongAgo();
    const asked = vi.fn(() => Promise.resolve());
    await t.renew(t.proof, asked);
    expect(asked).not.toHaveBeenCalled();
    await change(t);
    await settle();
    const items = itemsOf((await t.renew(t.proof, asked)).proof);
    expect(asked).toHaveBeenCalled();
    expect(items).toMatchObject(expected);
    expect(Object.keys(items).length > 0).toBe('stage2' in expected);
    if ('stage2' in expected) expect(Object.keys(items).length).toBeGreaterThan(1);
  });

  test.each<[string, (t: Holder) => Promise<unknown>, object, ((t: Holder) => Promise<unknown>)?]>([
    ['連携の解除', (t) => h.core.disconnect(t.player.userId, t.game.id), erase],
    ['すべての端末でのログアウト', (t) => h.core.signOutEverywhere(t.player.userId), erase],
    ['退会', (t) => h.core.deleteMe(t.player.userId), erase],
    [
      '会員の停止',
      (t) => h.core.setMemberStatus(t.player.userId, 'suspended', by()),
      erase,
      (t) => h.core.setMemberStatus(t.player.userId, 'active', by()),
    ],
    [
      'ゲームの停止',
      (t) => h.core.setGameStatus(t.game.id, 'suspended', by()),
      suspend,
      (t) => h.core.setGameStatus(t.game.id, 'active', by()),
    ],
    [
      'サイトの登録外し',
      sites(['https://next.example/']),
      suspend,
      sites([`${GAME_ORIGIN}/my-game/`]),
    ],
  ])(
    'TC-107-05: %sのあとは断り、端末から消すか、止めるだけかを伝える',
    async (name, stop, refusal, resume) => {
      const t = await boughtLongAgo();
      await stop(t);
      await settle();
      const asked = vi.fn(() => Promise.resolve());
      await expect(t.renew(t.proof, asked)).rejects.toMatchObject(refusal);
      // 止まっている間は何度も聞きに来るので、データベースを使わない。
      if (refusal === suspend) expect(asked).not.toHaveBeenCalled();
      // ログアウトだけは、ログインし直せばまた受け取れる。
      if (name === 'すべての端末でのログアウト') await expect(t.receive()).resolves.toBeTruthy();
      else await expect(t.receive()).rejects.toThrow();
      if (!resume) return;
      await resume(t);
      await settle();
      expect(itemsOf((await t.renew(t.proof)).proof)).toEqual({ stage2: 1 });
    },
  );

  test('TC-107-06: 印を外に写せなくても、つながったときに残らず写す。失敗した変更には印を付けない', async () => {
    const t = await boughtLongAgo();
    outside.state.down = true;
    onTestFinished(() => void (outside.state.down = false));
    await h.refund(t.orderId, t.amount);
    await settle().catch(() => undefined);
    expect(itemsOf((await t.renew(t.proof)).proof)).toEqual({ stage2: 1 });
    outside.state.down = false;
    await h.core.askErrands();
    await settle();
    expect(itemsOf((await t.renew(t.proof)).proof)).toEqual({});

    const marksOf = (subject: string) =>
      h.db.$count(schema.entitlementChanges, eq(schema.entitlementChanges.subject, subject));
    const before = await marksOf(t.player.id);
    await h.db
      .transaction(async (tx) => {
        await tx
          .update(schema.itemGrants)
          .set({ remaining: 0 })
          .where(eq(schema.itemGrants.playerId, t.player.id));
        throw new Error('途中で失敗');
      })
      .catch(() => undefined);
    expect(await marksOf(t.player.id)).toBe(before);
  });

  test('TC-107-12: 印の時刻は、長くかかった取引でも、確定の直前になる', async () => {
    const t = await boughtLongAgo();
    const late = await h.db.transaction(async (tx) => {
      const mine = eq(schema.itemGrants.playerId, t.player.id);
      await tx.update(schema.itemGrants).set({ remaining: 0 }).where(mine);
      await new Promise((done) => setTimeout(done, 30));
      return Date.now();
    });
    const last = await h.db.query.entitlementChanges.findFirst({
      where: eq(schema.entitlementChanges.subject, t.player.id),
      orderBy: (mark, { desc }) => desc(mark.id),
    });
    expect(last?.at.getTime()).toBeGreaterThanOrEqual(late - 5);
    const { rows } = await h.db.execute<{ name: string; late: boolean }>(
      sql`select tgname as name, tgdeferrable and tginitdeferred as late from pg_trigger
          where not tgisinternal and tgname like '%\_mark' order by 1`,
    );
    const names = ['game_origins', 'games', 'item_grants', 'items', 'players', 'users'];
    expect(rows).toEqual(names.map((name) => ({ name: `${name}_mark`, late: true })));
  });

  test('TC-107-07: サイトを登録し直しても、使えるままなら、遊ぶ全員に読み直させない', async () => {
    const t = await boughtLongAgo();
    await sites([`${GAME_ORIGIN}/my-game/`, 'https://second.example/'])(t);
    await sites([`${GAME_ORIGIN}/my-game/`])(t);
    await settle();
    const asked = vi.fn(() => Promise.resolve());
    await t.renew(t.proof, asked);
    expect(asked).not.toHaveBeenCalled();

    // 前の印を片付けたあとの登録し直しでも、外に残った「止めている」が消える。
    await sites(['https://second.example/'])(t);
    await settle();
    await expect(t.renew(t.proof)).rejects.toMatchObject(suspend);
    const mark = `${t.game.id} ${GAME_ORIGIN}`;
    await h.db.delete(schema.entitlementChanges).where(eq(schema.entitlementChanges.subject, mark));
    await sites([`${GAME_ORIGIN}/my-game/`])(t);
    await settle();
    await expect(t.renew(t.proof)).resolves.toBeTruthy();
  });
});

test('TC-107-08: 注文は、証明を渡したときに届いたことになる。支払いを待つ注文があれば、次に遊ぶときに読み直す', async () => {
  const { player, receive, renew } = await holder();
  const { id } = await h.buy(player, 'stage2');
  const waiting = await h.order(player, 'gacha');
  const deliveredAt = async () =>
    (await h.db.query.orders.findFirst({ where: eq(schema.orders.id, id) }))?.deliveredAt ?? null;
  expect(await deliveredAt()).toBeNull();
  const { proof } = await receive();
  expect(await deliveredAt()).not.toBeNull();
  expect(claimsOf(proof)).toMatchObject({ pending: true });
  expect(claimsOf(proof).renew).toBeLessThanOrEqual(Date.now());

  // 途中で画面を閉じて、そのままになった注文は、支払いの期限が過ぎたら待たない。
  await h.core.startCheckout(player.userId, waiting.id);
  const expire = (minutes: number) =>
    h.db
      .update(schema.orders)
      .set({ checkoutExpiresAt: new Date(Date.now() - minutes * 60_000) })
      .where(eq(schema.orders.id, waiting.id));
  await expire(5);
  expect(claimsOf((await renew(proof)).proof)).toMatchObject({ pending: true });
  await expire(11);
  expect(claimsOf((await renew(proof)).proof)).toMatchObject({ pending: false });
  await expire(-5);

  // 取り消しでは印が付かないので、印だけを見ていると、毎回聞きに来続ける。
  await settle();
  moveMarksBack();
  await h.core.cancelOrder(player.userId, waiting.id);
  const settled = claimsOf((await renew(proof)).proof);
  expect(settled).toMatchObject({ pending: false });
  expect(settled.renew - Date.now()).toBeGreaterThan(6 * DAY);
});

test('TC-107-09: 再確認の間隔は設定で変えられ、鍵を入れ替えても、前の鍵の証明を新しい鍵で延ばせる', async () => {
  const firstKey = await generateProofKey();
  const first = await temporaryHarness({ proofKey: firstKey, proofDays: 1 });
  const t = await holder(first);
  const { proof } = await t.receive();
  expect(claimsOf(proof).renew - Date.now()).toBeLessThanOrEqual(DAY);

  const input = await t.device.renewal(proof);
  const otherProofKeys = [createPublicKey(firstKey)];
  const next = await temporaryHarness({ proofKey, otherProofKeys });
  const renewed = await next.core.renewProof(input, GAME_ORIGIN);
  expect(headerOf(renewed.proof).kid).not.toBe(headerOf(proof).kid);
  expect(claimsOf(renewed.proof).renew - Date.now()).toBeGreaterThan(6 * DAY);
  const { keys } = await next.core.proofKeys();
  expect(keys.map(({ kid }) => kid)).toEqual(
    expect.arrayContaining([proof, renewed.proof].map((one) => headerOf(one).kid)),
  );
  // 漏れた鍵は、外せばすぐに使えなくなる。
  const without = await temporaryHarness({ proofKey });
  await expect(without.core.renewProof(input, GAME_ORIGIN)).rejects.toMatchObject({
    code: 'unauthorized',
  });
});

test('TC-107-13: 品を1,000種類持っていても、証明を延ばせる', async () => {
  const names = Array.from({ length: 1_000 }, (_, i) => `item-${String(i)}`);
  const items = Object.fromEntries(
    names.map((id) => [id, { name: `${'伝'.repeat(40)}${id}`.slice(0, TITLE_LENGTH) }]),
  );
  const grants = Object.fromEntries(names.map((id) => [id, 1]));
  const { game } = await h.newGame({
    items,
    products: { all: { name: '全部', price: 500, grants } },
  });
  const player = await h.newPlayer(game.id);
  await h.buy(player, 'all');
  const device = await newDevice();
  const { token } = await h.core.createSession(player.userId, game.id, GAME_ORIGIN, device.key);
  const session = await h.core.verifySession(token, GAME_ORIGIN);
  const { proof } = await h.core.createProof(session, token, await device.claim(token));
  const input = await device.renewal(proof);
  expect(renewProofInputSchema.safeParse(input).success).toBe(true);
  // 本文の上限(1MB)にも収まる。
  expect(JSON.stringify(input).length).toBeLessThan(1024 * 1024);
});
