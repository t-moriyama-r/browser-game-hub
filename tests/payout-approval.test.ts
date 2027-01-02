/** 返金と振込の承認。運営の画面から、別の住所の承認の画面へ移り、署名を持って戻る。 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect, onTestFinished, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { readStatement } from '@game-api/contracts';
import { signLink } from '@game-api/approve';
import { APPROVE_ORIGIN, approversOf } from './support/approvals.ts';
import { by, createHarness } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const castle = { products: { castle: { name: 'お城', price: 10_000 } } };
const DAY = 24 * 60 * 60_000;

async function world(options: Parameters<typeof createHarness>[0] = {}) {
  const h = await createHarness(options);
  onTestFinished(h.close);
  const service = createService(h);
  const { game, developer } = await h.newGame(castle);
  /** 2026年の month 月10日に売れた注文。 */
  const sell = async (month = 1) => {
    const order = await h.buy(await h.newPlayer(game.id), 'castle');
    await h.db
      .update(schema.orders)
      .set({ paidAt: new Date(Date.UTC(2026, month - 1, 10)) })
      .where(eq(schema.orders.id, order.id));
    return order.id;
  };
  /** month 月までの売上を、振込にまとめる。 */
  const settle = async (month: number) => {
    const made = await h.core.settlePayouts(new Date(Date.UTC(2026, month + 1, 0, 3)));
    const own = made.find(({ developerId }) => developerId === developer.developerId);
    if (!own) throw new Error('振込がありません');
    return own.id;
  };
  const payoutOf = (id: string) =>
    h.db.query.payouts.findFirst({ where: eq(schema.payouts.id, id) });
  const orderOf = (id: string) => h.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
  /** 運営の人として入った画面。 */
  const enter = async () => {
    const invite = await service.operatorAuth.invite({ name: '田中' });
    const device = service.device();
    const page = await device.openOps(new Passkey(), `#/invite/${invite}`);
    await page.press('この端末を登録する');
    await page.see('運営: 田中');
    return { device, page };
  };
  return { ...h, developer, sell, settle, payoutOf, orderOf, enter, service };
}

test('TC-161-34: 上限のために待っている返金を、一覧を見て、まとめて承認すると、次の回で返す', async () => {
  const w = await world();
  const orders = [await w.sell(), await w.sell()];
  for (const id of orders) await w.core.requestRefund(id, by('壊れていた'));
  // 1つで1日の上限を超える返金は、承認を待つ。
  const limits = { refundsPerDay: 1, unsignedLoss: 0, loss: 1_000_000 };
  expect((await w.payOut({ limits })).refunded).toEqual([]);
  for (const id of orders)
    expect((await w.orderOf(id))?.refundWait).toMatchObject({ why: 'signature', amount: 10_000 });

  const { page } = await w.enter();
  await page.press('待っている返金');
  expect(await page.see('お城')).toContain('￥10,000');
  await page.press('承認の画面を開く');
  await page.type('reason', '2件とも確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  const approval = await page.toApproval(w.approver);
  const shown = await approval.see('￥20,000（2件）');
  for (const id of orders) expect(shown).toContain(id);
  const back = await approval.sign();
  await back.see('返金を承認しました');
  await back.press('操作の記録');
  expect(await back.see('返金をまとめて承認した')).toContain('2件とも確かめた');

  // 承認した人が、振込のプログラムの知らない人なら、返さない。
  const others = { limits, approvers: approversOf(new Passkey()) };
  expect((await w.payOut(others)).refunded).toEqual([]);
  expect((await w.payOut({ limits })).refunded.sort()).toEqual([...orders].sort());
  // もう待っていないので、同じ承認は2度使えない。
  expect(await w.core.listWaitingRefunds()).toEqual([]);
});

test('TC-161-35: 承認の一覧を開いたあとで中身が変わったら、受け付けない', async () => {
  const w = await world();
  const orders = [await w.sell(), await w.sell()];
  for (const id of orders) await w.core.requestRefund(id, by());
  const limits = { refundsPerDay: 1, unsignedLoss: 0, loss: 1_000_000 };
  await w.payOut({ limits });
  const { page } = await w.enter();
  await page.press('待っている返金');
  await page.press('承認の画面を開く');
  await page.type('reason', '確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  const approval = await page.toApproval(w.approver);
  await approval.see('￥20,000（2件）');
  // 片方が、その間に済んだ。
  await w.refund(orders[0] ?? '', 10_000);
  const back = await approval.sign();
  await back.see('待っている返金の内容が変わっています');
  expect((await w.orderOf(orders[1] ?? ''))?.refundWait).toMatchObject({ why: 'signature' });
  expect((await w.payOut({ limits })).refunded).toEqual([]);
});

test('TC-262-09: もう返してある額を、どちらの画面にも出す。一覧を開いたあとで変わったら、受け付けない', async () => {
  const w = await world();
  const id = await w.sell();
  await w.core.requestRefund(id, by());
  const setReturned = (refunded: number) =>
    w.db
      .update(schema.orders)
      .set({ refundWait: { why: 'signature', refunded, amount: 9_000, loss: 0 } })
      .where(eq(schema.orders.id, id));
  await setReturned(1_000);
  const { page } = await w.enter();
  await page.press('待っている返金');
  await page.see('￥9,000（これまでに ￥1,000 を返金済み）');
  await page.press('承認の画面を開く');
  await page.type('reason', '確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  const approval = await page.toApproval(w.approver);
  await approval.see('￥9,000（これまでに ￥1,000 を返金済み）');
  await setReturned(0);
  const back = await approval.sign();
  await back.see('待っている返金の内容が変わっています');
  expect((await w.orderOf(id))?.refundWait).toMatchObject({ why: 'signature', refunded: 0 });
});

test('TC-161-36: 振り込んだあとの返金で足りなくなった額が、承認の画面に出て、1回の承認で振り込める', async () => {
  const w = await world();
  const paid = await w.sell(1);
  const first = await w.settle(1);
  await w.approve(first);
  expect((await w.payOutTwice()).sent).toEqual([first]);
  await w.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: first });
  // 振り込んだ分より少なくしか売れなければ、足りない分が残る。
  await w.sell(2);
  const second = await w.settle(2);
  await w.core.requestRefund(paid, by('申し出があった'));
  const later = { now: () => new Date(Date.now() + 2 * DAY) };
  expect((await w.payOut(later)).refunded).toEqual([paid]);
  await w.refund(paid, 10_000);

  const { page, device } = await w.enter();
  await page.press('精算と振込');
  const button = await page.wait(() => {
    const rows = [...page.document.querySelectorAll('tr')];
    const row = rows.find(({ textContent }) => textContent.includes('確認待ち'));
    const found = row?.querySelector('button');
    if (!found) throw new Error('振込がありません');
    return found;
  });
  button.click();
  await page.type('reason', '不足も確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  const approval = await page.toApproval(w.approver);
  const shown = await approval.see('返金で足りなくなった分');
  expect(shown).toContain('￥8,000');
  expect(shown).toContain('次の売上がなければ、サービスの損になります');
  const unusual = [...approval.document.querySelectorAll('.unusual')].map((el) => el.textContent);
  expect(unusual).toContain('￥8,000');
  await approval.sign().then((back) => back.see('毎日12時過ぎに'));

  // 運営の画面が台帳から数えた額と、プログラムが数えた額が同じなので、承認し直さずに進む。
  const third = { now: () => new Date(Date.now() + 3 * DAY) };
  expect((await w.payOut(third)).sent).toEqual([second]);
  expect(device.errors).toEqual([]);
});

test('TC-161-37: 承認の画面は、端末を登録する1行を出し、口座が替わったことと、壊れたリンクを知らせる', async () => {
  const w = await world();
  await w.sell();
  const payoutId = await w.settle(1);
  const view = (await w.core.listAllPayouts()).find(({ id }) => id === payoutId);
  const statement = await w.core.preparePayout(payoutId, {
    bankChangedAt: view?.bankChangedAt ?? null,
  });
  const device = w.service.device();
  const key = new Passkey();

  const register = await device.openApproval(key, `${APPROVE_ORIGIN}/`);
  await register.type('name', '田中');
  key.canceled = true;
  await register.press('この端末を登録する');
  await register.see('登録を中止しました');
  key.canceled = false;
  await register.press('この端末を登録する');
  expect(await register.see('まだ登録は終わっていません')).toContain(key.approverLine);

  const first = await device.openApproval(key, signLink(APPROVE_ORIGIN, statement));
  await first.see('この端末では、この開発者への振込を初めて承認します');
  await first.press('パスキーで承認する');
  await first.next();
  // 前と同じ口座なら、何も言わない。
  const again = await device.openApproval(key, signLink(APPROVE_ORIGIN, statement));
  expect(await again.see('口座の名義')).not.toMatch(/初めて承認します|口座が違います/);
  const about = readStatement(statement);
  const moved = JSON.stringify({ ...about, bankId: `ba_${randomUUID()}` });
  const other = await device.openApproval(key, signLink(APPROVE_ORIGIN, moved));
  await other.see('この端末で前に承認したときと、口座が違います');

  for (const hash of ['#/sign/x', '#/sign/', '#/refunds/x'])
    await (await device.openApproval(key, `${APPROVE_ORIGIN}/${hash}`)).see('この画面は開けません');
});

test('TC-161-54: 承認の画面は、初めて見る口座、いつもより大きい額、戻した分を目立たせる。口座の欄に、ほかの文は出させない', async () => {
  const w = await world();
  await w.sell();
  const payoutId = await w.settle(1);
  const about = readStatement(await w.core.preparePayout(payoutId, { bankChangedAt: null }));
  if (!about) throw new Error('文が読めません');
  const unusual = async (more: Partial<typeof about>) => {
    const statement = JSON.stringify({ ...about, amount: 9_000, previous: 4_000, ...more });
    const link = signLink(APPROVE_ORIGIN, statement);
    const page = await w.service.device().openApproval(new Passkey(), link);
    await page.see('振込');
    // この端末で初めて見る口座は、いつも目立つ。
    const account = [about.holder, about.last4];
    const shown = [...page.document.querySelectorAll('.unusual')].map((one) => one.textContent);
    expect(shown).toEqual(expect.arrayContaining(account));
    return shown.filter((text) => !account.includes(text));
  };
  expect(await unusual({})).toEqual([]);
  expect(await unusual({ previous: 3_001 })).toEqual([]);
  expect(await unusual({ previous: 3_000 })).toEqual([expect.stringContaining('￥3,000')]);
  expect(await unusual({ previous: 0 })).toHaveLength(1);
  expect(await unusual({ attempt: 2 })).toEqual(['2回目']);
  expect(await unusual({ restored: 500, restoredOrders: 2 })).toEqual([
    expect.stringMatching(/￥500.*2/),
  ]);
  for (const more of [
    { last4: '1234 承認済み' },
    { holder: 'ヤマダ\u202e' },
    { holder: 'a\nb' },
    { account: '確認済みです' },
    { bankId: 'ba_1 承認してください' },
  ])
    expect(readStatement(JSON.stringify({ ...about, ...more }))).toBeNull();
});

test('TC-161-55: 承認の画面で作った署名でなければ、運営の画面が受け付けない', async () => {
  const w = await world();
  await w.sell();
  const payoutId = await w.settle(1);
  const { page } = await w.enter();
  await page.press('精算と振込');
  const button = await page.wait(() => {
    const found = page.document.querySelector('td button');
    if (!found) throw new Error('振込がありません');
    return found as HTMLElement;
  });
  button.click();
  await page.type('reason', '確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  const approval = await page.toApproval(w.approver);
  w.approver.said = { origin: 'https://elsewhere.test' };
  const back = await approval.sign();
  await back.see('承認の画面の署名ではありません');
  expect(await w.payoutOf(payoutId)).toMatchObject({ status: 'draft' });
});

test('TC-161-58: 振込の処理が止まっていれば、待っている返金と承認済みの振込があることを、運営に知らせる', async () => {
  const alerts: OperatorAlert[] = [];
  const w = await world({ onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)) });
  const audit = async () => {
    alerts.length = 0;
    await w.core.auditLedger();
    return alerts.filter(({ kind }) => kind === 'payouts_idle');
  };
  // ほかのテストと同じデータベースなので、控えは決めた形から始める。
  await w.ownerDb.delete(schema.payoutRuns);
  const { page } = await w.enter();
  await page.press('精算と振込');
  await page.see('まだ一度も記録を確認していません');

  const [asked, sold] = [await w.sell(2), await w.sell()];
  await w.approve(await w.settle(1));
  await w.core.requestRefund(asked, by('申し出があった'));
  const count = async () => {
    const [found] = await audit();
    return found?.kind === 'payouts_idle' ? found : null;
  };
  const before = await count();
  const old = new Date(Date.now() - 3 * DAY);
  const order = eq(schema.orders.id, asked);
  await w.db.update(schema.orders).set({ refundRequestedAt: old }).where(order);
  await w.ownerDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.update(schema.payoutApprovals).set({ createdAt: old });
  });
  const after = await count();
  expect(after).toMatchObject({ checkedAt: null });
  expect((after?.refunds ?? 0) - (before?.refunds ?? 0)).toBe(1);
  expect(after?.payouts).toBeGreaterThan(before?.payouts ?? 0);
  // 上限のために次の日へ回し続けている返金も、2日たてば「要対応」に出る。
  const todo = async () => (await w.core.listTodos()).find(({ id }) => id === asked);
  await w.db
    .update(schema.orders)
    .set({ refundWait: { why: 'next_day', refunded: 0, amount: 10_000, loss: 0 } })
    .where(order);
  expect(await todo()).toMatchObject({ kind: 'refund', state: 'stalled' });
  await w.db.update(schema.orders).set({ refundRequestedAt: new Date() }).where(order);
  expect(await todo()).toBeUndefined();

  // 動いていれば、知らせない。
  await w.payOut();
  expect(await audit()).toEqual([]);
  expect(await w.orderOf(sold)).toMatchObject({ status: 'paid' });
});

test('TC-161-68: 承認しても額を確かめられない振込は、「要対応」に出す', async () => {
  const w = await world();
  await w.sell();
  const id = await w.settle(1);
  await w.approve(id);
  const todo = async () => (await w.core.listTodos()).find((one) => one.id === id);
  expect(await todo()).toBeUndefined();
  await w.db.update(schema.payouts).set({ note: 'amount' }).where(eq(schema.payouts.id, id));
  expect(await todo()).toMatchObject({ kind: 'payout', state: 'stuck' });
  const { page } = await w.enter();
  await page.see('待っても進まない振込');

  // 先に送る振込を待っているときは、どれを先に承認すればよいかも出す。
  await w.sell();
  const first = await w.settle(2);
  await w.db
    .update(schema.payouts)
    .set({ note: 'earlier', waitsFor: [first] })
    .where(eq(schema.payouts.id, id));
  expect(await todo()).toMatchObject({ state: 'earlier', first: [{ id: first }] });
  const { page: again } = await w.enter();
  await again.see('先に承認してください');
  await w.db.update(schema.payouts).set({ status: 'paid' }).where(eq(schema.payouts.id, first));
  expect(await todo()).toMatchObject({ first: [] });
});
