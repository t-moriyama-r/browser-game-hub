/** 控えと知らせのメール。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { MailRejectedError, type Mailer, type OperatorAlert } from '@game-api/core';
import { by, temporaryHarness } from './support/harness.ts';

const LOCAL = 'http://localhost:5173';
type Mail = Parameters<Mailer['send']>[0];

/** failing に入っている宛先には送れない。 */
async function post() {
  const sent: Mail[] = [];
  const alerts: OperatorAlert[] = [];
  const failing = new Map<string, Error>();
  const h = await temporaryHarness({
    mailer: {
      send: (mail) => {
        const error = failing.get(mail.to);
        if (error) return Promise.reject(error);
        sent.push(mail);
        return Promise.resolve();
      },
    },
    onOperatorAlert: (alert) => {
      alerts.push(alert);
      return Promise.resolve();
    },
  });
  const emailOf = async (userId: string) =>
    (await h.db.query.users.findFirst({ where: eq(schema.users.id, userId) }))?.email ?? '';
  const ownerOf = async (developerId: string) =>
    (await h.db.query.developers.findFirst({ where: eq(schema.developers.id, developerId) }))
      ?.userId ?? '';
  /** 送る時刻を、いまにする。 */
  const hurry = (userId: string) =>
    h.db
      .update(schema.mails)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(schema.mails.userId, userId));
  const rows = (userId: string) =>
    h.db.query.mails.findMany({ where: eq(schema.mails.userId, userId) });
  return { ...h, sent, alerts, failing, emailOf, ownerOf, hurry, rows };
}

describe('購入の控え', () => {
  test('TC-MAI-01: 品、金額、問い合わせ先が入り、知らせが2回来ても1通だけ届く', async () => {
    const h = await post();
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha', { draws: 5 });
    await h.core.startCheckout(player.userId, order.id);
    await h.pay(order.id, order.amount, { id: `evt_${order.id}` });
    await h.pay(order.id, order.amount, { id: `evt_${order.id}` });
    await Promise.all([h.core.deliverMails(), h.core.deliverMails()]);
    const email = await h.emailOf(player.userId);
    const mine = () => h.sent.filter(({ to }) => to === email);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]?.subject).toBe('【テスト】購入の控え');
    for (const part of ['武器ガチャ（5回）', '50円', order.id, 'help@pay.test', 'テストゲーム']) {
      expect(mine()[0]?.text).toContain(part);
    }
    await h.refund(order.id, order.amount);
    await h.core.deliverMails();
    expect(mine().map(({ subject }) => subject)).toEqual([
      '【テスト】購入の控え',
      '【テスト】返金のお知らせ',
    ]);
    // 送る予定の側に、アドレスは残らない。
    expect(JSON.stringify(await h.rows(player.userId))).not.toContain(email);
  });

  test('TC-MAI-02: テスト購入と、支払いが通らなかった注文では送らない', async () => {
    const h = await post();
    const { game } = await h.newGame();
    const local = await h.newPlayer(game.id, undefined, LOCAL);
    await h.buy(local, 'stage2');
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'stage2');
    await h.core.startCheckout(player.userId, order.id);
    await h.pay(order.id, 1);
    expect([...(await h.rows(local.userId)), ...(await h.rows(player.userId))]).toEqual([]);
  });

  test('TC-MAI-03: 開発者が付けた名前で、リンクや偽の行を混ぜられない', async () => {
    const h = await post();
    const { game } = await h.newGame({
      products: {
        trap: { name: '至急\n問い合わせ: https://evil.example\u202e/login', price: 100 },
      },
    });
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'trap');
    await h.core.deliverMails();
    const email = await h.emailOf(player.userId);
    const text = h.sent.find(({ to }) => to === email)?.text ?? '';
    expect(text).toContain('品: 至急 問い合わせ: https：／／evil．example');
    expect(text).not.toMatch(/https:\/\/evil|evil\.example|\u202e/);
  });
});

describe('届かないとき', () => {
  test('TC-MAI-04: 一時的に送れなければ間を空けて試し、5回であきらめて運営に知らせる', async () => {
    const h = await post();
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'stage2');
    const email = await h.emailOf(player.userId);
    h.failing.set(email, new Error('timeout'));
    await h.core.deliverMails();
    const [first] = await h.rows(player.userId);
    expect(first).toMatchObject({ status: 'waiting', attempts: 1 });
    expect(first?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    // 次の時刻が来るまでは、試さない。
    await h.core.deliverMails();
    expect((await h.rows(player.userId))[0]?.attempts).toBe(1);
    for (let i = 0; i < 6; i += 1) {
      await h.hurry(player.userId);
      await h.core.deliverMails();
    }
    const [last] = await h.rows(player.userId);
    expect(last).toMatchObject({ status: 'failed', attempts: 5 });
    expect(h.alerts.filter((a) => a.kind === 'mail_failed' && a.mailId === last?.id)).toHaveLength(
      1,
    );
  });

  test('TC-MAI-05: 宛先がないと断られたら、その人にはもう送らない。退会した人にも送らない', async () => {
    const h = await post();
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'stage2');
    const email = await h.emailOf(player.userId);
    h.failing.set(email, new MailRejectedError('no such user'));
    await h.core.deliverMails();
    h.failing.clear();
    await h.buy(player, 'potions');
    await h.core.deliverMails();
    expect((await h.rows(player.userId)).map(({ status }) => status).sort()).toEqual([
      'failed',
      'skipped',
    ]);
    const gone = await h.newPlayer(game.id);
    await h.buy(gone, 'stage2');
    await h.core.deleteMe(gone.userId);
    await h.core.deliverMails();
    expect((await h.rows(gone.userId)).map(({ status }) => status)).toEqual(['skipped']);
    expect(h.sent.filter(({ to }) => to === email)).toEqual([]);
  });
});

test('TC-MAI-07: 申し立てが続いて自動で止まったときは、そのわけを知らせる', async () => {
  const h = await post();
  const { developer, game } = await h.newGame();
  for (let i = 0; i < 2; i += 1) {
    await h.risk('payment.disputed', (await h.buy(await h.newPlayer(game.id), 'stage2')).id);
  }
  expect(await h.core.listGames(developer.developerId)).toMatchObject([
    { salesStopped: 'reports' },
  ]);
  await h.core.deliverMails();
  const email = await h.emailOf(await h.ownerOf(developer.developerId));
  const text = h.sent.find(({ to }) => to === email)?.text ?? '';
  expect(text).toContain('カード会社からの申し立てや警告が続いたため、自動で止まりました');
});

test('TC-MAI-06: 開発者には、販売の停止と再開、振込の結果を知らせる', async () => {
  const h = await post();
  const { developer, game } = await h.newGame({ products: { big: { name: '大', price: 10_000 } } });
  const order = await h.buy(await h.newPlayer(game.id), 'big');
  await h.db
    .update(schema.orders)
    .set({ paidAt: new Date('2026-01-10T03:00:00Z') })
    .where(eq(schema.orders.id, order.id));
  await h.core.settlePayouts(new Date('2026-02-28T03:00:00Z'));
  const [payout] = await h.core.listPayouts(developer.developerId);
  const payoutId = payout?.id ?? '';
  const result = (type: 'payout.paid' | 'payout.failed') =>
    h.payoutEvent({ id: randomUUID(), type, payoutId });
  await h.core.approvePayout(payoutId, by());
  await result('payout.failed');
  await h.core.approvePayout(payoutId, by());
  await result('payout.paid');
  await result('payout.paid');
  await h.core.stopSales(game.id, by('社内のメモ'));
  await h.core.resumeSales(game.id, by());
  await h.core.deliverMails();
  const email = await h.emailOf(await h.ownerOf(developer.developerId));
  const mine = h.sent.filter(({ to }) => to === email);
  expect(mine.map(({ subject }) => subject.replace('【テスト】', '')).sort()).toEqual(
    ['振り込めませんでした', '振り込みました', '販売を止めました', '販売を再開しました'].sort(),
  );
  expect(mine.map(({ text }) => text).join()).toContain('8,000円を振り込みました');
  expect(mine.map(({ text }) => text).join()).toContain('運営が確かめるために止めました');
  // 運営の中で書いた理由は、外に出さない。
  expect(mine.map(({ text }) => text).join()).not.toContain('社内のメモ');
});
