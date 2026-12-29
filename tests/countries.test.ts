/** どの国に、何を売るか。 */
import { randomUUID } from 'node:crypto';
import { eq, ne } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createApp } from '@game-api/api';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import {
  by,
  createHarness,
  GAME_ORIGIN,
  sdkTag,
  SERVICE_URL,
  temporaryHarness,
} from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const refused = (message: string) => ({
  code: 'not_for_sale',
  message: expect.stringContaining(message) as string,
});

/** データベースはこのファイルのテストで分け合うので、前のテストが開けた国を閉じておく。 */
const onlyJapan = ({ db }: Pick<Awaited<ReturnType<typeof createHarness>>, 'db'>) =>
  db.delete(schema.saleCountries).where(ne(schema.saleCountries.code, 'JP'));

async function shop() {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  await onlyJapan(t);
  const { game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const open = (code: string, sells: boolean, sellsGacha: boolean) =>
    t.core.setSaleCountry(code, { sells, sellsGacha, conditions: '' }, by());
  /** その国から、注文して支払いの画面を開くところまで。 */
  const start = async (product: string, country: string | null) => {
    const order = await t.order(player, product, { country });
    await t.core.startCheckout(player.userId, order.id, { country });
    return order;
  };
  const rowOf = (id: string) => t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
  return { ...t, alerts, game, player, open, start, rowOf };
}

describe('売る国', () => {
  test('TC-41-01: 初めは日本だけで売り、注文に国を残す', async () => {
    const s = await shop();
    expect(await s.core.listSaleCountries()).toMatchObject([
      { code: 'JP', name: '日本', sells: true, sellsGacha: true },
    ]);
    expect((await s.rowOf((await s.start('stage2', 'JP')).id))?.country).toBe('JP');
    await s.start('gacha', 'JP');
    for (const product of ['stage2', 'gacha']) {
      await expect(s.start(product, 'US')).rejects.toMatchObject(
        refused('アメリカ合衆国では、まだ購入できません'),
      );
    }
  });

  test('TC-41-02: 国が分からなければ売らない。テスト購入は、どの国でもできる', async () => {
    const s = await shop();
    for (const country of [null, 'jp', '']) {
      await expect(s.start('stage2', country)).rejects.toMatchObject({ code: 'not_for_sale' });
    }
    const local = await s.newPlayer(s.game.id, undefined, 'http://localhost:3000');
    const order = await s.order(local, 'stage2', { country: null });
    await s.core.startCheckout(local.userId, order.id, { country: null });
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'paid', country: null });
  });

  test('TC-41-03: 品だけを開けた国では品だけが、両方を開けた国ではガチャも買える', async () => {
    const s = await shop();
    await s.open('US', true, false);
    await s.start('stage2', 'US');
    await expect(s.start('gacha', 'US')).rejects.toMatchObject(
      refused('ガチャはまだ購入できません'),
    );
    await s.open('US', true, true);
    await s.start('gacha', 'US');
    // ほかの国は、開かない。
    await expect(s.start('stage2', 'FR')).rejects.toMatchObject(refused('フランス'));
  });

  test('TC-41-04: 注文したあとで別の国に移ると、いまいる国で決める', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await expect(
      s.core.startCheckout(s.player.userId, order.id, { country: 'US' }),
    ).rejects.toMatchObject(refused('アメリカ合衆国'));
    await s.core.startCheckout(s.player.userId, order.id, { country: 'JP' });
  });

  test('TC-41-09: 別の国で作った注文を使い回しても、支払いを始めた国で決める', async () => {
    const s = await shop();
    await s.open('US', true, true);
    // アメリカで注文だけをして、日本に戻ってから払う。
    const order = await s.order(s.player, 'stage2', { country: 'US' });
    await s.open('US', false, false);
    expect((await s.start('stage2', 'JP')).id).toBe(order.id);
    await s.core.closeStoppedCheckouts();
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'created', country: 'JP' });
    await s.pay(order.id, order.amount);
    expect(s.alerts).toEqual([]);

    // 日本で注文し、アメリカで払い始めたら、アメリカを閉じると画面も閉じる。
    await s.open('US', true, true);
    const moved = await s.order(s.player, 'potions');
    await s.core.startCheckout(s.player.userId, moved.id, { country: 'US' });
    await s.open('US', false, false);
    await s.core.closeStoppedCheckouts();
    expect(await s.rowOf(moved.id)).toMatchObject({ status: 'canceled', country: 'US' });
  });

  test('TC-41-10: 注文を作るところでも、支払いを始めるところでも断る。国は接続元から決まる', async () => {
    const s = await shop();
    await expect(s.order(s.player, 'stage2', { country: 'US' })).rejects.toMatchObject(
      refused('アメリカ合衆国'),
    );
    let country = 'US';
    const app = createApp({
      ...{ core: s.core, serviceOrigin: SERVICE_URL, countryOf: () => country },
      auth: { authenticate: () => s.player.userId },
    });
    const post = async (path: string, body: unknown = {}) => {
      const headers = {
        ...{ origin: SERVICE_URL, 'content-type': 'application/json' },
        'idempotency-key': randomUUID(),
      };
      const response = await app.request(path, {
        ...{ method: 'POST', headers, body: JSON.stringify(body) },
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const input = { gameId: s.game.id, origin: GAME_ORIGIN, product: 'stage2' };
    const denied = { status: 403, body: { error: { code: 'not_for_sale' } } };
    expect(await post('/app/orders', input)).toMatchObject(denied);
    // 本文に国は書けない。
    expect((await post('/app/orders', { ...input, country: 'JP' })).status).toBe(400);
    country = 'JP';
    const made = await post('/app/orders', input);
    expect(made.status).toBe(201);
    country = 'US';
    const checkout = `/app/orders/${String(made.body.id)}/checkout`;
    expect(await post(checkout)).toMatchObject(denied);
    country = 'JP';
    expect((await post(checkout)).status).toBe(200);
  });

  test('TC-41-05: 閉じると、買った品は使えるまま、開いている支払いの画面は閉じる', async () => {
    const s = await shop();
    await s.open('US', true, true);
    const bought = await s.start('stage2', 'US');
    await s.pay(bought.id, bought.amount);
    const [us, gacha, jp] = [
      await s.start('potions', 'US'),
      await s.start('gacha', 'US'),
      await s.start('potions', 'JP'),
    ];
    const statusOf = async ({ id }: { id: string }) => (await s.rowOf(id))?.status;
    await s.open('US', true, false);
    await s.core.closeStoppedCheckouts();
    expect(await Promise.all([us, gacha, jp].map(statusOf))).toEqual([
      ...['created', 'canceled', 'created'],
    ]);
    await s.open('US', false, false);
    // 見回りの前に払われた分は、渡したうえで運営に知らせる。
    await s.pay(us.id, us.amount);
    expect(s.alerts).toMatchObject([{ kind: 'payment_review', reason: 'paid_after_stop' }]);
    await s.core.closeStoppedCheckouts();
    expect(await Promise.all([us, jp].map(statusOf))).toEqual(['paid', 'created']);
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1, potion: 5 });
  });
});

/** 運営の端末1台と、サービスのすべて。 */
async function office() {
  const h = await createHarness();
  onTestFinished(h.close);
  await onlyJapan(h);
  const service = createService(h);
  const { game } = await h.newGame();
  const invite = await service.operatorAuth.invite({ name: '佐藤' });
  const page = await service.device().openOps(new Passkey(), `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  return { ...h, ...service, game, page };
}

describe('開け閉めする画面', () => {
  test('TC-41-06: 運営が画面から国を足して閉じると、理由と一緒に記録に残る', async () => {
    const { core, page } = await office();
    const send = () =>
      page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
    await page.press('販売する国');
    expect(await page.see('ここにない国では販売しません')).toContain('日本');
    await page.press('国を追加');
    await page.type('code', 'us');
    await page.choose('商品を販売する');
    await page.type('conditions', '割合を見せる');
    await page.type('reason', '税を確かめた');
    send();
    await page.see('アメリカ合衆国');
    expect(await core.listSaleCountries()).toMatchObject([
      { code: 'JP' },
      { code: 'US', sells: true, sellsGacha: false, conditions: '割合を見せる' },
    ]);

    // 一覧の並びは記号の順なので、2つ目の「変更する」がアメリカ。
    const change = [...page.document.querySelectorAll<HTMLElement>('main button')].filter(
      ({ textContent }) => textContent === '変更する',
    );
    change[1]?.click();
    await page.choose('商品を販売する');
    await page.type('reason', '決まりが変わった');
    send();
    await page.wait(async () =>
      expect((await core.listSaleCountries())[1]).toMatchObject({ sells: false }),
    );
    await page.press('操作の記録');
    const logs = await page.see('決まりが変わった');
    expect(logs).toContain('販売する国を変えた');
    expect(logs).toContain('国: US / 商品: 販売する / ガチャ: 販売しない / 守ること: 割合を見せる');
    expect(logs).toContain('理由: 税を確かめた');
  });

  test.for([
    ['理由がない', 'US', { sells: true, sellsGacha: false, reason: '' }],
    ['ガチャだけを開ける', 'US', { sells: false, sellsGacha: true, reason: '確かめた' }],
    ['島の別名', 'IC', { sells: true, sellsGacha: false, reason: '確かめた' }],
    ['国ではない記号', 'ZZ', { sells: true, sellsGacha: false, reason: '確かめた' }],
    ['イギリスの別名', 'UK', { sells: true, sellsGacha: false, reason: '確かめた' }],
    ['小文字の記号', 'us', { sells: true, sellsGacha: false, reason: '確かめた' }],
    ['長い文字', 'JAPAN', { sells: true, sellsGacha: false, reason: '確かめた' }],
  ] satisfies [string, string, Record<string, unknown>][])(
    'TC-41-07: %sなら断り、何も変えない',
    async ([, country, input]) => {
      const { app, operatorAuth, core } = await office();
      const key = new Passkey();
      const cookies: string[] = [];
      const call = async (path: string, body: unknown) => {
        const response = await app.request(`${SERVICE_URL}/ops/${path}`, {
          ...{ method: 'POST', body: JSON.stringify(body) },
          headers: {
            ...{ origin: SERVICE_URL, 'content-type': 'application/json' },
            cookie: cookies.join('; '),
          },
        });
        cookies.push(...response.headers.getSetCookie().map((line) => line.split(';')[0] ?? ''));
        return response;
      };
      const invite = await operatorAuth.invite({ name: '運営' });
      const { options } = (await (await call('auth/register/options', { invite })).json()) as {
        options: Parameters<Passkey['create']>[0];
      };
      const response = Passkey.toJSON(key.create(options, SERVICE_URL));
      expect((await call('auth/register', { invite, response })).status).toBe(200);
      const answer = await call(`api/countries/${country}`, { conditions: '', ...input });
      expect(answer.status).toBe(400);
      expect(await core.listSaleCountries()).toHaveLength(1);
    },
  );

  test('TC-41-08: 売らない国の人には、会員登録の前に、買えないわけを出す', async () => {
    const { device, game, place } = await office();
    place.country = 'US';
    const html = `${sdkTag(game.id)}<button id="buy" onclick="gameShop.buy('stage2')">買う</button>`;
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#buy');
    // サーバーに聞くのは、メールアドレスを入れ始めたとき。
    await page.type('email', 'a');
    const shown = await page.see('アメリカ合衆国では、まだ購入できません');
    expect(shown).toContain('すでに買ったものは、そのまま使えます');
    expect(shown).not.toContain('続ける');
  });
});
