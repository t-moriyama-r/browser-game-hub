/** 裏の仕事を、頼まれたときだけ動かす。決まった間隔で見に行くことは、どのテストでもしない。 */
import { eq } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import type { CoreOptions, Mailer } from '@game-api/core';
import { schema } from '@game-api/db';
import { checkedGame } from './support/checked-game.ts';
import { complaint, refundRules } from './support/checks.ts';
import { by, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';

const { developers, mails, operatorAlerts, queuedJobs } = schema;
const MINUTE = 60_000;
const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** ほかのテストの分が混ざらないように、待っているものを片付けてから始める。 */
async function start(options: Partial<CoreOptions> = {}) {
  const q = memoryQueue();
  const sent: Parameters<Mailer['send']>[0][] = [];
  const failing = { now: false };
  const h = await temporaryHarness({
    queue: q.queue,
    mailer: {
      send: (mail) =>
        failing.now ? Promise.reject(new Error('届かない')) : Promise.resolve(void sent.push(mail)),
    },
    ...options,
  });
  await h.db.update(mails).set({ status: 'skipped' });
  await h.db.delete(operatorAlerts);
  const { developer, game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  await q.work(h.core);
  q.clear();
  sent.length = 0;
  return { ...h, q, sent, failing, developer, game, player, work: () => q.work(h.core) };
}

test('TC-98-01: 購入の控えは、頼まれてすぐに届く。何も頼まれていなければ、列には何も入らない', async () => {
  const t = await start();
  await t.core.listItems(t.player.id).catch(() => undefined);
  await t.core.listHistory(t.player.userId);
  expect(t.q.waits('mails')).toEqual([]);
  await t.buy(t.player, 'stage2');
  expect(t.q.waits('mails')).toEqual([0]);
  expect(t.sent).toEqual([]);
  expect(await t.work()).toEqual(['mails']);
  expect(t.sent.map(({ subject }) => subject)).toEqual(['【テスト】購入の控え']);
  expect(await t.work()).toEqual([]);
});

test('TC-98-02: 送れなかったメールは、次に試す時刻に、また頼まれて動く', async () => {
  const t = await start();
  t.failing.now = true;
  await t.buy(t.player, 'stage2');
  await t.work();
  const [wait = 0] = t.q.waits('mails');
  expect(wait).toBeGreaterThanOrEqual(MINUTE - 1_000);
  expect(wait).toBeLessThanOrEqual(2 * MINUTE);

  // 長く待てない列から早く渡されたら、残りの時間を頼み直すだけで、送ろうとしない。
  t.failing.now = false;
  t.q.ripen();
  await t.work();
  expect(t.sent).toEqual([]);
  const [left = 0] = t.q.waits('mails');
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThanOrEqual(wait);

  travel(wait);
  t.q.ripen();
  expect(await t.work()).toEqual(['mails']);
  expect(t.sent).toHaveLength(1);
});

test('TC-98-03: 列に入れそこねても、購入は済み、見回りで送られる', async () => {
  const t = await start();
  const order = await t.order(t.player, 'stage2');
  await t.core.startCheckout(t.player.userId, order.id);
  t.q.down(true);
  await t.pay(order.id, order.amount).catch(() => undefined);
  t.q.down(false);
  // 通知を列に入れられなければ、決済会社が送り直してくる。
  if ((await t.quantities(t.player.id)).stage2 === undefined) await t.pay(order.id, order.amount);
  t.q.clear();
  expect(await t.work()).toEqual([]);
  expect(t.sent).toEqual([]);

  await t.core.askErrands();
  expect((await t.work()).sort()).toEqual(['checkouts', 'checks', 'mails', 'marks']);
  expect(t.sent).toHaveLength(1);
  // 見回りそのものが頼めなければ、動かした側に分かる。
  t.q.down(true);
  await expect(t.core.askErrands()).rejects.toThrow('列に届かない');
});

test('TC-98-05: 運営への知らせは、まとめる時間がたったときに頼まれ、送れなければまた頼まれる', async () => {
  const t = await start({ operatorEmail: 'ops@pay.test' });
  const order = await t.buy(t.player, 'stage2');
  await t.work();
  t.sent.length = 0;
  await t.risk('payment.disputed', order.id);
  await t.work();
  const about = () => t.sent.filter(({ to }) => to === 'ops@pay.test');
  expect(about()).toEqual([]);
  expect(Math.max(...t.q.waits('mails'))).toBeGreaterThanOrEqual(MINUTE - 1_000);
  t.failing.now = true;
  travel(2 * MINUTE);
  t.q.ripen();
  await t.work();
  expect(t.q.waits('mails').length).toBeGreaterThan(0);
  t.failing.now = false;
  travel(2 * MINUTE);
  t.q.ripen();
  await t.work();
  expect(about()).toHaveLength(1);
});

test('TC-98-06: 品の確認は、試し買いのあとの待つ時間がたったら動く。頼めなかった返金も、また頼まれる', async () => {
  const q = memoryQueue();
  const t = await checkedGame({ gatherMs: 5 * MINUTE, refunds: refundRules }, { queue: q.queue });
  q.clear();
  await t.tryOut('stage2');
  await q.work(t.core);
  const [wait = 0] = q.waits('checks');
  expect(wait).toBeGreaterThan(4 * MINUTE);
  expect((await t.stateOf())?.state).toBe('waiting');
  travel(wait);
  q.ripen();
  await q.work(t.core);
  expect((await t.stateOf())?.state).toBe('passed');

  // 動かなくなった品の返金を、1回目は頼めない。
  const { player, order } = await t.buyAs();
  t.answers.stage2 = 'broken';
  t.seen.stage2 = false;
  const refundIds = () => t.provider.refundRequests.map(({ orderId }) => orderId);
  const refund = t.provider.refund.bind(t.provider);
  t.provider.refund = () => Promise.reject(new Error('down'));
  q.clear();
  await t.core.reportOrder(player.userId, order.id, complaint);
  await q.work(t.core);
  expect(refundIds()).toEqual([]);
  const later = Math.max(...q.waits('checks'));
  expect(later).toBeGreaterThan(0);
  t.provider.refund = refund;
  travel(later);
  q.ripen();
  await q.work(t.core);
  expect(refundIds()).toEqual([order.id]);
});

test('TC-98-07: 同じデータベースの列では、重なった頼みを1回にまとめる。長い確認の間も、ほかの種類は進む', async () => {
  const t = await start({ queue: null });
  await t.db.delete(queuedJobs);
  for (let i = 0; i < 5; i += 1) await t.buy(t.player, 'potions');
  const jobs = () => t.db.select().from(queuedJobs);
  expect((await jobs()).length).toBeGreaterThanOrEqual(5);
  expect(await t.core.workQueue({ once: true, kinds: ['checks'] })).toBe(0);
  expect(await t.core.workQueue({ once: true, kinds: ['mails'] })).toBe(1);
  expect(await jobs()).toEqual([]);
  expect(t.sent).toHaveLength(5);

  // まだ時刻の来ていない分は、残す。
  const at = new Date(Date.now() + 10 * MINUTE).toISOString();
  const now = { job: { kind: 'mails', at: new Date().toISOString() } };
  const later = { job: { kind: 'mails', at }, runAt: new Date(Date.now() + 10 * MINUTE) };
  await t.db.insert(queuedJobs).values([now, now]);
  await t.db.insert(queuedJobs).values(later);
  expect(await t.core.workQueue({ once: true })).toBe(1);
  expect((await jobs()).map(({ job }) => job)).toEqual([{ kind: 'mails', at }]);
});

test('TC-98-09: 途中で失敗した操作でも、もう書いた分は頼まれる。取り消した分だけなら、見に行くだけで終わる', async () => {
  const t = await start();
  await t.buy(t.player, 'stage2');
  t.q.clear();
  await t.db.update(mails).set({ status: 'failed' }).where(eq(mails.userId, t.player.userId));
  const [mail] = await t.db.select().from(mails).where(eq(mails.userId, t.player.userId));
  await t.core.settleMail(mail?.id ?? '', 'mail.retried', by());
  expect(await t.work()).toEqual(['mails']);
  expect(t.sent).toHaveLength(1);
  await expect(t.core.settleMail(mail?.id ?? '', 'mail.retried', by())).rejects.toThrow();
  expect(t.q.waits('mails')).toEqual([]);
});

test('TC-98-10: 何本も続けて確かめる間も、先に決まった分のメールは待たせない', async () => {
  const q = memoryQueue();
  const t = await checkedGame({ gatherMs: 0 }, { queue: q.queue });
  t.answers.stage2 = 'broken';
  t.seen.stage2 = false;
  await t.tryOut('stage2');
  const { developer, game } = await t.newGame();
  const owner = await t.db.query.developers.findFirst({
    where: eq(developers.id, developer.developerId),
  });
  await t.buy(await t.newPlayer(game.id, owner?.userId), 'stage2');
  q.clear();
  // 1本を終えるたびに、列に入っているメールの頼みを数える。
  const mailed: number[] = [];
  expect(await t.core.runChecks({ onStep: () => void mailed.push(q.waits('mails').length) })).toBe(
    2,
  );
  expect(mailed).toEqual([0, 1]);
  expect(q.waits('mails')).toHaveLength(2);
});

test('TC-98-13: 確かめられなかった品は、間をあけた時刻に、また頼まれて確かめる', async () => {
  const q = memoryQueue();
  const t = await checkedGame({ gatherMs: 0 }, { queue: q.queue });
  q.clear();
  t.state.runnable = false;
  await t.tryOut('stage2');
  await q.work(t.core);
  const [wait = 0] = q.waits('checks');
  expect(wait).toBeGreaterThan(9 * MINUTE);
  expect(wait).toBeLessThanOrEqual(11 * MINUTE);
  t.state.runnable = true;
  travel(wait);
  q.ripen();
  await q.work(t.core);
  expect((await t.stateOf())?.state).toBe('passed');
});

test('TC-98-14: 運営が品を決めたら、待っている「使えない」への答えも、すぐに頼まれる', async () => {
  const q = memoryQueue();
  const t = await checkedGame({ gatherMs: 0 }, { queue: q.queue });
  await t.passed();
  // 2回続けてページを開けず、人が見ることになる。
  t.state.reachable = false;
  for (let i = 0; i < 2; i += 1) {
    travel(24 * 60 * MINUTE);
    await t.core.watchPages();
  }
  const [made] = await t.report();
  q.clear();
  await t.core.decideCheck(await t.productId(), true, by());
  await q.work(t.core);
  expect(await t.reportState(made)).toBe('answered');
});

test('TC-98-15: 頼んだ側より時計が遅れていても、頼みだけを使い切らない', async () => {
  const t = await start();
  await t.buy(t.player, 'stage2');
  // 取り出した側の時計が、0.3秒遅れている。
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 300, shouldAdvanceTime: true });
  expect(await t.work()).toEqual(['mails']);
  expect(t.sent).toHaveLength(1);
});

test('TC-98-16: 途中で止められたら、残りはまた頼まれる', async () => {
  const t = await start({ queue: null });
  await t.db.delete(queuedJobs);
  for (let i = 0; i < 3; i += 1) await t.buy(t.player, 'potions');
  const stopping = new AbortController();
  await t.core.workQueue({
    ...{ kinds: ['mails'], signal: stopping.signal, idleMs: 1 },
    // 2通目に取りかかるまでに、止める合図が来る。
    onStep: () => void (t.sent.length > 0 && stopping.abort()),
  });
  expect(t.sent.length).toBeLessThan(3);
  expect((await t.db.select().from(queuedJobs)).map(({ job }) => job.kind)).toEqual(['mails']);
  await t.core.workQueue({ kinds: ['mails'], once: true });
  expect(t.sent).toHaveLength(3);
});

test('TC-98-18: まとめるときは、いちばん遅い時刻まで待つ。時計の大きく進んだ機械の分には、待たされない', async () => {
  const t = await start({ queue: null });
  const put = (ms: number) => {
    const job = { kind: 'mails', at: new Date(Date.now() + ms).toISOString() };
    const runAt = new Date(Date.now() - MINUTE + ms / 1_000);
    return t.db.insert(queuedJobs).values({ job, runAt });
  };
  await t.db.delete(queuedJobs);
  await put(0);
  await put(800);
  const began = Date.now();
  expect(await t.core.workQueue({ kinds: ['mails'], once: true })).toBe(1);
  expect(Date.now() - began).toBeGreaterThanOrEqual(700);

  await t.buy(t.player, 'stage2');
  await t.db.delete(queuedJobs);
  await put(0);
  await put(60 * MINUTE);
  await t.core.workQueue({ kinds: ['mails'], once: true });
  expect(t.sent).toHaveLength(1);
  expect(await t.db.select().from(queuedJobs)).toHaveLength(1);
});

test('TC-98-19: 返金が届かずに申し立ての途中へ戻った会員の画面も、頼まれて閉じる', async () => {
  const t = await start();
  const order = await t.buy(t.player, 'stage2');
  await t.refund(order.id, order.amount);
  const other = await t.order(t.player, 'potions');
  await t.core.startCheckout(t.player.userId, other.id);
  await t.risk('payment.disputed', order.id);
  await t.work();
  t.q.clear();
  await t.risk('payment.refund_failed', order.id, { amount: order.amount });
  expect(t.q.waits('checkouts')).toContain(0);
  await t.work();
  expect(t.provider.expired).toContain(`fake_${other.id}`);
});
