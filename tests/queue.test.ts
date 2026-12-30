/** 会社の通知を、受け取って列に並べ、あとで片付ける。 */
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, inArray, sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import type { JobQueue, OperatorAlert, QueuedJob } from '@game-api/core';
import { schema } from '@game-api/db';
import type { PayoutAccount, SettlementEvent } from '@game-api/payments';
import { SERVICE_URL, temporaryHarness } from './support/harness.ts';

const { providerEvents, queuedJobs, rateLimits } = schema;

const accountIn = (status: PayoutAccount['status']): PayoutAccount => ({
  ...{ status, name: null, bank: null },
});

/** 会社の通知だけを見る。メールなどの頼みは、errands.test.ts で確かめる。 */
const kinds = ['payment_event', 'payout_event'] as const;

async function start(queue?: JobQueue) {
  const alerts: OperatorAlert[] = [];
  const h = await temporaryHarness({
    ...(queue ? { queue } : {}),
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  // 同じデータベースを使うほかのテストの分を、残さない。
  await h.db.delete(queuedJobs);
  await h.db.delete(rateLimits);
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
    ...{ auth: { authenticate: () => null }, onError: () => undefined },
  });
  const { game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const open = async (product = 'potions') => {
    const order = await h.order(player, product);
    await h.core.startCheckout(player.userId, order.id);
    return order;
  };
  /** 決済会社から、本物と同じ受け口に届く。返した関数は、同じ通知をもう一度届ける。 */
  const arrive = (
    { id: orderId, amount }: { id: string; amount: number },
    type: SettlementEvent['type'] = 'payment.succeeded',
    extra: Partial<SettlementEvent> = {},
  ) => {
    const { headers, body } = h.provider.signedEvent({ type, orderId, amount, ...extra });
    return async () => app.request('/webhooks/payments/fake', { method: 'POST', headers, body });
  };
  const statusOf = async (id: string) =>
    (await h.db.query.orders.findFirst({ where: eq(schema.orders.id, id) }))?.status;
  const waiting = () =>
    h.db
      .select()
      .from(queuedJobs)
      .where(inArray(sql`${queuedJobs.job}->>'kind'`, [...kinds]));
  /** 待つはずの時間がたったことにする。 */
  const later = () => h.db.update(queuedJobs).set({ runAt: sql`now() - interval '1 second'` });
  const drain = () => h.core.workQueue({ kinds, once: true });
  /** stage2 の額の通知だけ、書き込めないようにする。 */
  const breaking = async <T>(work: () => Promise<T>): Promise<T> => {
    await h.ownerDb.execute(
      sql`alter table provider_events add constraint broken check (amount <> 300) not valid`,
    );
    try {
      return await work();
    } finally {
      await h.ownerDb.execute(sql`alter table provider_events drop constraint broken`);
    }
  };
  return { ...h, app, player, open, arrive, statusOf, waiting, later, drain, breaking, alerts };
}

test('TC-97-01: 通知は、列に入れて受け取ったと答え、取り出してから品を付ける', async () => {
  const t = await start();
  const order = await t.open();
  const response = await t.arrive(order)();
  expect([response.status, await response.json()]).toEqual([200, { received: true }]);
  expect(await t.statusOf(order.id)).toBe('created');
  expect(await t.waiting()).toHaveLength(1);

  expect(await t.drain()).toBe(1);
  expect(await t.statusOf(order.id)).toBe('paid');
  expect(await t.quantities(t.player.id)).toEqual({ potion: 5 });
  expect(await t.waiting()).toEqual([]);
});

test('TC-97-02: 列に入れられなければ、受け取ったと答えず、送り直された通知で品が付く', async () => {
  const t = await start();
  const order = await t.open();
  const send = t.arrive(order);
  await t.ownerDb.execute(
    sql`alter table queued_jobs add constraint broken check (false) not valid`,
  );
  try {
    expect((await send()).status).toBe(500);
  } finally {
    await t.ownerDb.execute(sql`alter table queued_jobs drop constraint broken`);
  }
  expect((await send()).status).toBe(200);
  await t.drain();
  expect(await t.statusOf(order.id)).toBe('paid');
});

test('TC-97-03: 署名の合わない通知と、知らない会社の通知は、列に入れない', async () => {
  const t = await start();
  const order = await t.open();
  const { headers, body } = t.provider.signedEvent({
    ...{ type: 'payment.succeeded', orderId: order.id, amount: order.amount },
  });
  const post = (path: string, rawBody: string) =>
    t.app.request(path, { method: 'POST', headers, body: rawBody });
  expect((await post('/webhooks/payments/fake', `${body} `)).status).toBe(400);
  expect((await post('/webhooks/payouts/fake', body)).status).toBe(400);
  expect((await post('/webhooks/payments/unknown', body)).status).toBe(404);
  expect(await t.waiting()).toEqual([]);
});

test('TC-97-04: 同じ通知が何度届き、いくつものワーカーが同時に取り出しても、品も台帳も1回分だけ', async () => {
  const t = await start();
  const order = await t.open();
  const send = t.arrive(order);
  for (const response of await Promise.all(Array.from({ length: 12 }, send))) {
    expect(response.status).toBe(200);
  }
  const done = await Promise.all(Array.from({ length: 3 }, t.drain));
  expect(done.reduce((sum, count) => sum + count, 0)).toBe(12);
  // 片付けたあとで、また届いた。
  await send();
  await t.drain();
  expect(await t.quantities(t.player.id)).toEqual({ potion: 5 });
  expect(await t.db.$count(providerEvents, eq(providerEvents.orderId, order.id))).toBe(1);
  expect(
    await t.db.$count(schema.ledgerTransactions, eq(schema.ledgerTransactions.orderId, order.id)),
  ).toBe(1);
});

test('TC-97-05: 処理の途中で落ちても失われず、時間がたつと、ほかのワーカーが取り出して片付ける', async () => {
  const t = await start();
  const order = await t.open();
  await t.arrive(order)();
  // 取り出したまま、答えを返さずに消えたワーカーと同じ形にする。
  const stuck = new Promise<never>(() => undefined);
  vi.spyOn(t.provider, 'capture').mockReturnValue(stuck);
  const held = await t.open();
  const { headers, body } = t.provider.signedAuthorization({
    ...{ orderId: held.id, amount: held.amount, cardCountry: 'JP' },
  });
  await t.app.request('/webhooks/payments/fake', { method: 'POST', headers, body });
  const working = new AbortController();
  void t.core.workQueue({ kinds, signal: working.signal });
  await vi.waitFor(async () => expect(await t.statusOf(order.id)).toBe('paid'));
  await sleep(100);
  working.abort();
  expect(await t.waiting()).toMatchObject([{ attempts: 1, failedAt: null }]);
  // すぐには、だれも取り直さない。
  expect(await t.drain()).toBe(0);

  vi.restoreAllMocks();
  await t.later();
  expect(await t.drain()).toBe(1);
  expect(await t.waiting()).toEqual([]);
});

test('TC-97-06: 1つが失敗し続けても、後ろは止まらない。運営に知らせ、間を空けてやり直し、あきらめた分も消さない', async () => {
  const t = await start();
  const [bad, good] = [await t.open('stage2'), await t.open('potions')];
  expect([bad.amount, good.amount]).toEqual([300, 100]);
  await t.arrive(bad)();
  await t.arrive(good)();
  const errors: unknown[] = [];
  await t.breaking(async () => {
    expect(await t.core.workQueue({ kinds, once: true, onError: (e) => errors.push(e) })).toBe(1);
    expect(await t.statusOf(good.id)).toBe('paid');
    expect(errors).toHaveLength(1);
    expect(t.alerts).toEqual([{ kind: 'webhook_failed', provider: 'fake' }]);
    const [first] = await t.waiting();
    const wait = (first?.runAt.getTime() ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(5_000);
    expect(wait).toBeLessThan(15_000);

    for (let n = 0; n < 12; n += 1) {
      await t.later();
      expect(await t.drain()).toBe(0);
    }
    const [last] = await t.waiting();
    expect(last?.attempts).toBe(10);
    expect(last?.failedAt).toBeInstanceOf(Date);
  });
  expect(await t.statusOf(bad.id)).toBe('created');
  // 直ってから、決済会社に取り直しに行けば、品が付く。
  await t.db.delete(schema.paymentSweeps);
  vi.spyOn(t.provider, 'listEvents').mockResolvedValue(
    (await t.waiting()).map(({ job }) => {
      const { event } = job as Extract<QueuedJob, { kind: 'payment_event' }>;
      return { id: event.id, createdAt: new Date(), read: () => event };
    }),
  );
  await t.core.recoverPayments();
  expect(await t.statusOf(bad.id)).toBe('paid');
  vi.restoreAllMocks();
});

test('TC-97-07: 列は差し替えられ、日時を文字にして運んでも、順番の入れ替わった返金を正しく片付ける', async () => {
  const carried: string[] = [];
  const t = await start({
    send: (job) => {
      if ('event' in job) carried.push(JSON.stringify(job));
      return Promise.resolve();
    },
  });
  const order = await t.open();
  const at = new Date('2026-12-01T00:00:00Z');
  const paid = t.arrive(order, 'payment.succeeded', { paymentId: 'p' });
  const refunded = t.arrive(order, 'payment.refunded', { paymentId: 'p', occurredAt: at });
  for (const send of [refunded, paid, refunded]) expect((await send()).status).toBe(200);
  expect(await t.waiting()).toEqual([]);
  expect(await t.drain()).toBe(0);

  const results = [];
  for (const job of carried) results.push(await t.core.runJob(JSON.parse(job) as QueuedJob));
  expect(results).toMatchObject([
    { status: 'deferred' },
    { status: 'applied' },
    { status: 'duplicate' },
  ]);
  expect(await t.statusOf(order.id)).toBe('refunded');
  const kept = await t.db.query.providerEvents.findFirst({
    where: eq(providerEvents.type, 'payment.refunded'),
    orderBy: (row, { desc }) => desc(row.receivedAt),
  });
  expect(kept?.occurredAt).toEqual(at);
});

test('TC-97-08: 振込の会社の知らせも、列に並べる。口座の知らせは、順番が入れ替わっても、いまの状態になる', async () => {
  const t = await start();
  const { developer } = await t.newGame();
  const ask = vi.spyOn(t.payoutProvider, 'getAccount');
  const arrive = async (id: string) => {
    const reference = `acct_${developer.developerId}`;
    const { headers, body } = t.payoutProvider.signedEvent({
      ...{ id, type: 'account.updated', reference },
    });
    const path = '/webhooks/payouts/fake';
    expect((await t.app.request(path, { method: 'POST', headers, body })).status).toBe(200);
  };
  const status = async () => (await t.core.viewSeller(developer.developerId)).status;
  t.payoutProvider.status = 'restricted';
  await arrive('evt_1');
  // 受け取るときには、振込の会社に何も聞かない。
  expect(ask).not.toHaveBeenCalled();
  t.payoutProvider.status = 'ready';
  await arrive('evt_2');
  expect(await status()).toBe('ready');
  await t.db.delete(queuedJobs).where(sql`${queuedJobs.job}->'event'->>'id' = 'evt_2'`);
  expect(await t.drain()).toBe(1);
  expect(await status()).toBe('ready');

  t.payoutProvider.status = 'restricted';
  await arrive('evt_3');
  expect(await t.drain()).toBe(1);
  expect(await status()).toBe('restricted');
  expect(ask).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
});

test('TC-97-09: ワーカーは、列に入ったものをすぐに片付け、止める合図のあとは、途中のものを終えてから戻る', async () => {
  const t = await start();
  const working = new AbortController();
  const steps: number[] = [];
  const work = t.core.workQueue({
    kinds,
    ...{ signal: working.signal, onStep: () => steps.push(Date.now()) },
  });
  const order = await t.open();
  await t.arrive(order)();
  await vi.waitFor(async () => expect(await t.statusOf(order.id)).toBe('paid'), { timeout: 2_000 });

  let release = () => {};
  const held = new Promise<boolean>((resolve) => (release = () => resolve(true)));
  const capture = vi.spyOn(t.provider, 'capture').mockReturnValue(held);
  const next = await t.open();
  const { headers, body } = t.provider.signedAuthorization({
    ...{ orderId: next.id, amount: next.amount, cardCountry: 'JP' },
  });
  await t.app.request('/webhooks/payments/fake', { method: 'POST', headers, body });
  await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce(), { timeout: 2_000 });
  working.abort();
  expect(await Promise.race([work, sleep(300, 'まだ')])).toBe('まだ');
  release();
  expect(await work).toBe(2);
  expect(await t.waiting()).toEqual([]);
  expect(steps.length).toBeGreaterThan(1);
  vi.restoreAllMocks();
});

test('TC-97-10: 口座の知らせの返事が14件滞っても、データベースの接続を使わず、支払いは進む', async () => {
  const t = await start();
  const { developer } = await t.newGame();
  let answer = () => {};
  const slow = new Promise<PayoutAccount>(
    (resolve) => (answer = () => resolve(accountIn('ready'))),
  );
  const ask = vi.spyOn(t.payoutProvider, 'getAccount').mockReturnValue(slow);
  const reference = `acct_${developer.developerId}`;
  for (let n = 0; n < 14; n += 1) {
    const { headers, body } = t.payoutProvider.signedEvent({
      ...{ id: `evt_${n}`, type: 'account.updated', reference },
    });
    await t.app.request('/webhooks/payouts/fake', { method: 'POST', headers, body });
  }
  const order = await t.open();
  await t.arrive(order)();
  const work = t.core.workQueue({ kinds, once: true });
  await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(14), { timeout: 2_000 });
  await vi.waitFor(async () => expect(await t.statusOf(order.id)).toBe('paid'), { timeout: 2_000 });
  answer();
  expect(await work).toBe(15);
  vi.restoreAllMocks();
});

test('TC-97-11: 口座の知らせを同時に片付け、先に聞いた返事があとから届いても、いまの状態で終わる', async () => {
  const t = await start();
  const { developer } = await t.newGame();
  const reference = `acct_${developer.developerId}`;
  let late = () => {};
  const first = new Promise<PayoutAccount>(
    (resolve) => (late = () => resolve(accountIn('restricted'))),
  );
  const ask = vi
    .spyOn(t.payoutProvider, 'getAccount')
    .mockReturnValueOnce(first)
    .mockResolvedValue(accountIn('ready'));
  const job = { kind: 'payout_event', provider: 'fake' } as const;
  const run = (id: string) =>
    t.core.runJob({ ...job, event: { id, type: 'account.updated', reference } });
  const slow = run('evt_1');
  await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce());
  expect(await run('evt_2')).toBe(true);
  late();
  expect(await slow).toBe(true);
  expect((await t.core.viewSeller(developer.developerId)).status).toBe('ready');
  expect(ask).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
});

test('TC-97-12: 取り直された仕事の失敗を、前に取り出した側が書き換えない', async () => {
  const t = await start();
  const order = await t.open();
  const { headers, body } = t.provider.signedAuthorization({
    ...{ orderId: order.id, amount: order.amount, cardCountry: 'JP' },
  });
  await t.app.request('/webhooks/payments/fake', { method: 'POST', headers, body });
  const fails: (() => void)[] = [];
  vi.spyOn(t.provider, 'capture').mockImplementation(
    () => new Promise((_resolve, reject) => fails.push(() => reject(new Error('届かない')))),
  );
  const [one, two] = [t.drain(), sleep(100).then(t.later).then(t.drain)];
  await vi.waitFor(() => expect(fails).toHaveLength(2));
  const before = await t.waiting();
  expect(before).toMatchObject([{ attempts: 2 }]);
  fails[0]?.();
  await one;
  // 2人目がまだ片付けている。その猶予を、縮めない。
  expect(await t.waiting()).toEqual(before);
  fails[1]?.();
  await two;
  expect((await t.waiting())[0]?.runAt.getTime()).toBeLessThan(
    before[0]?.runAt.getTime() ?? Infinity,
  );
  vi.restoreAllMocks();
});

test('TC-97-13: 振込の故障は、支払いの故障とは別に知らせる。あきらめた分は、列に戻してやり直せる', async () => {
  const t = await start();
  const { developer } = await t.newGame();
  const reference = `acct_${developer.developerId}`;
  const ask = vi.spyOn(t.payoutProvider, 'getAccount').mockRejectedValue(new Error('届かない'));
  const { headers, body } = t.payoutProvider.signedEvent({
    ...{ id: 'evt', type: 'account.updated', reference },
  });
  await t.app.request('/webhooks/payouts/fake', { method: 'POST', headers, body });
  await t.arrive(await t.open('stage2'))();
  await t.breaking(async () => {
    await t.drain();
    for (let n = 0; n < 9; n += 1) {
      await t.later();
      await t.drain();
    }
  });
  expect(t.alerts.map(({ kind }) => kind).sort()).toEqual([
    ...['payout_webhook_failed', 'webhook_failed'],
  ]);
  expect((await t.waiting()).every(({ failedAt }) => failedAt !== null)).toBe(true);
  // 新しいうちは、消さない。
  await t.core.forgetFailedJobs();
  ask.mockResolvedValue(accountIn('restricted'));
  expect(await t.core.retryFailedJobs()).toBe(2);
  expect(await t.drain()).toBe(2);
  expect((await t.core.viewSeller(developer.developerId)).status).toBe('restricted');

  await t.db.insert(queuedJobs).values({
    ...{ job: { kind: 'payout_event' }, failedAt: new Date(Date.now() - 91 * 24 * 60 * 60_000) },
  });
  await t.core.forgetFailedJobs();
  expect(await t.waiting()).toEqual([]);
  vi.restoreAllMocks();
});
