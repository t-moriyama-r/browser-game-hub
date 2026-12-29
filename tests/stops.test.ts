/** すべての購入と、開発者の新しい登録を、別々に止める。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createApp } from '@game-api/api';
import type { StopTarget } from '@game-api/contracts';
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
import { claimsOf, newDevice } from './support/device.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const LOCAL = 'http://localhost:3000';
const refused = {
  code: 'not_for_sale',
  message: expect.stringContaining('すべての購入を止めています') as string,
};

/** 止めたことはデータベースに残るので、終わったら、ほかのテストのために動かしておく。 */
async function shop() {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  onTestFinished(async () => {
    await t.db.delete(schema.serviceStops);
  });
  const { game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const set = (target: StopTarget, on: boolean) => t.core.switchService(target, on, by());
  const start = async (product: string) => {
    const order = await t.order(player, product);
    await t.core.startCheckout(player.userId, order.id);
    return order;
  };
  const statusOf = async ({ id }: { id: string }) =>
    (await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) }))?.status;
  return { ...t, alerts, game, player, set, start, statusOf };
}

describe('止める', () => {
  test('TC-36-01: 購入を止めると、注文も支払いも始められず、動かすと戻る', async () => {
    const s = await shop();
    const waiting = await s.order(s.player, 'potions');
    await s.set('purchases', false);
    await expect(s.order(s.player, 'stage2')).rejects.toMatchObject(refused);
    await expect(s.core.startCheckout(s.player.userId, waiting.id)).rejects.toMatchObject(refused);
    await s.set('purchases', true);
    await s.core.startCheckout(s.player.userId, waiting.id);
    await s.start('stage2');
  });

  test('TC-36-02: 止めても、買った品は使え、返金もテスト購入もできる', async () => {
    const s = await shop();
    const bought = await s.buy(s.player, 'potions');
    await s.set('purchases', false);
    const used = await s.core.consumeItem(s.player.id, 'potion', { count: 1 }, randomUUID());
    expect(used.count).toBe(4);
    expect(await s.quantities(s.player.id)).toEqual({ potion: 4 });
    await s.core.requestRefund(bought.id, by());
    const row = await s.db.query.orders.findFirst({ where: eq(schema.orders.id, bought.id) });
    expect(row?.refundRequestedAt).toBeInstanceOf(Date);
    await s.buy(await s.newPlayer(s.game.id, undefined, LOCAL), 'stage2');
  });

  test('TC-36-08: 止めている間も、別の端末の「買ったものを戻す」で、品が戻る', async () => {
    const s = await shop();
    await s.buy(s.player, 'stage2');
    await s.set('purchases', false);
    const app = createApp({
      ...{ core: s.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
      auth: { authenticate: () => s.player.userId },
    });
    // 戻すものを見せ、ゲームに渡すトークンを作り、ゲームがそれを購入の証明に替える。
    const device = await newDevice();
    const own = await app.request(
      `/app/games/${s.game.id}/items?origin=${encodeURIComponent(GAME_ORIGIN)}`,
    );
    expect([own.status, await own.text()]).toEqual([200, expect.stringContaining('ステージ2')]);
    const session = await app.request('/app/connections', {
      method: 'POST',
      headers: { origin: SERVICE_URL, 'content-type': 'application/json' },
      body: JSON.stringify({ gameId: s.game.id, origin: GAME_ORIGIN, key: device.key }),
    });
    const { token } = (await session.json()) as { token: string };
    const answer = await app.request('/v1/me/proof', {
      method: 'POST',
      headers: {
        ...{ origin: GAME_ORIGIN, authorization: `Bearer ${token}` },
        'content-type': 'application/json',
      },
      body: JSON.stringify(await device.claim(token)),
    });
    const { proof } = (await answer.json()) as { proof: string };
    expect([answer.status, claimsOf(proof).items]).toMatchObject([200, [{ id: 'stage2' }]]);
  });

  test('TC-36-03: 開いている支払いの画面は閉じ、その前に払われた分は、渡して知らせる', async () => {
    const s = await shop();
    const [paid, open] = [await s.start('potions'), await s.start('stage2')];
    await s.set('purchases', false);
    await s.pay(paid.id, paid.amount);
    expect(s.alerts).toMatchObject([{ kind: 'payment_review', reason: 'paid_after_stop' }]);
    await s.core.closeStoppedCheckouts();
    expect(await Promise.all([paid, open].map(s.statusOf))).toEqual(['paid', 'canceled']);
    expect(await s.quantities(s.player.id)).toEqual({ potion: 5 });
  });

  test('TC-36-04: 登録を止めると、新しい人だけが断られ、販売は続く', async () => {
    const s = await shop();
    const [known, fresh] = [await s.newUser(), await s.newUser()];
    const { id } = await s.core.registerDeveloper(known, '前からの人');
    await s.set('signups', false);
    await expect(s.core.registerDeveloper(fresh, '新しい人')).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('新しい登録を止めています') as string,
    });
    expect((await s.core.registerDeveloper(known, '前からの人')).id).toBe(id);
    await s.start('stage2');
    await s.set('signups', true);
    await s.core.registerDeveloper(fresh, '新しい人');
  });

  test('TC-36-05: 同時に何度止めても1回分で、誰がなぜしたかが残る', async () => {
    const s = await shop();
    const actions = async () =>
      (await s.core.listAllLogs())
        .filter(({ action }) => action.startsWith('service.'))
        .map(({ action, detail }) => [action, detail.target]);
    const before = (await actions()).length;
    await Promise.all([1, 2, 3].map(() => s.set('purchases', false)));
    await s.set('signups', true);
    await s.set('purchases', true);
    expect((await actions()).slice(0, -before || undefined)).toEqual([
      ['service.resumed', 'purchases'],
      ['service.stopped', 'purchases'],
    ]);
  });
});

/** 運営の端末1台と、サービスのすべて。 */
async function office() {
  const h = await createHarness();
  onTestFinished(async () => {
    await h.db.delete(schema.serviceStops);
    await h.close();
  });
  const service = createService(h);
  const { game } = await h.newGame();
  const passkey = new Passkey();
  const invite = await service.operatorAuth.invite({ name: '佐藤' });
  const page = await service.device().openOps(passkey, `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  return { ...h, ...service, game, page };
}

describe('画面', () => {
  test('TC-36-06: 運営が画面から止めると、買う人にわけが出て、記録と最初の画面にも出る', async () => {
    const { page, device, game } = await office();
    const send = () =>
      page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
    await page.press('全体の停止');
    expect(await page.see('すべての購入')).not.toContain('から止めている');
    // 初めの「止める」が、すべての購入。
    await page.press('止める');
    await page.type('reason', '抽選の割合を調べる');
    send();
    await page.see('から止めている');

    const buyer = await device().openGame(
      `${sdkTag(game.id)}<button id="buy" onclick="tsuketasu.buy('stage2')">買う</button>`,
      `${GAME_ORIGIN}/my-game/`,
    );
    buyer.click('#buy');
    await buyer.type('email', 'a');
    const shown = await buyer.see('いま、すべての購入を止めています');
    expect(shown).toContain('前に買ったものは、そのまま使えます');
    expect(shown).not.toContain('抽選');

    await page.press('要対応');
    await page.see('止めています: すべての購入');
    await page.press('操作の記録');
    const logs = await page.see('抽選の割合を調べる');
    expect(logs).toContain('サービス全体で止めた');
    expect(logs).toContain('止めるもの: すべての購入');
    expect(logs).toContain('運営 佐藤');
    await page.press('全体の停止');
    await page.press('再開する');
    await page.type('reason', '直った');
    send();
    await page.wait(() =>
      expect(page.document.querySelector('main')?.textContent).not.toContain('から止めている'),
    );
  });

  test('TC-36-07: ログインしていなければ止められず、知らない名前や、理由なしは断る', async () => {
    const { app, core, page } = await office();
    const headers = { origin: SERVICE_URL, 'content-type': 'application/json' };
    const send = (path: string, input: unknown) =>
      page.document.defaultView!.fetch(`/ops/api/stops/${path}`, {
        ...{ method: 'POST', headers, body: JSON.stringify(input) },
      });
    const stop = { on: false, reason: '試す' };
    const open = await app.request(`${SERVICE_URL}/ops/api/stops/purchases`, {
      ...{ method: 'POST', headers, body: JSON.stringify(stop) },
    });
    expect(open.status).toBe(401);
    expect((await send('everything', stop)).status).toBe(400);
    expect((await send('purchases', { on: false, reason: '' })).status).toBe(400);
    expect((await core.listServiceStops()).map(({ since }) => since)).toEqual([null, null]);
    expect((await send('purchases', stop)).status).toBe(204);
  });
});
