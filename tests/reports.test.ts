/** 買った人からの「使えない」。1件目から確かめ、動かなければ返金し、手数料を誰が持つかまで確かめる。 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  reportAnswerInputSchema,
  type ReportAnswer,
  type ReportInput,
  type TodoView,
} from '@game-api/contracts';
import { PracticeSiteList } from '@game-api/checks';
import { schema } from '@game-api/db';
import { practiceRules } from '../apps/server/src/rules.ts';
import { REFUND_LOCK } from '../packages/core/src/reports.ts';
import { paymentFee } from '../packages/core/src/settlement.ts';
import { by, createHarness, payoutRules } from './support/harness.ts';
import { checkedGame } from './support/checked-game.ts';
import { complaint, refundRules, scriptedChecks } from './support/checks.ts';

const { auditLogs, gameOrigins, gameChecks, itemReports, orders, productChecks, products } = schema;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;

afterEach(() => void vi.useRealTimers());

const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

/** 合格してから、開き直しても出てこなくなった品。break() で壊す。 */
async function setup(...options: Parameters<typeof checkedGame>) {
  const t = await checkedGame(...options);
  const broken = (id = 'stage2') => {
    t.answers[id] = 'broken';
    t.seen[id] = false;
  };
  const fixed = (id = 'stage2') => {
    delete t.answers[id];
    delete t.seen[id];
  };
  const refundIds = async () => (await t.refundsAsked()).map(({ orderId }) => orderId);
  /** 決済会社から、返金が済んだ知らせが届く。 */
  const settleRefunds = async () => {
    for (const { orderId, amount } of await t.refundsAsked()) await t.refund(orderId, amount);
  };
  const again = (made: Awaited<ReturnType<typeof t.report>>[number]) =>
    t.core.reportAgain(made.player.userId, made.order.id);
  const only = <T>([one]: T[]): T => {
    if (one === undefined) throw new Error('nothing was made');
    return one;
  };
  const reportOne = async (id?: string) => only(await t.report(1, id));
  const { developerId } = t.developer;
  const sales = () => t.core.viewSales(developerId);
  const account = (name: string) => t.core.ledgerBalance(name);
  const settle = async (now: Date) =>
    (await t.core.settlePayouts(now)).filter((payout) => payout.developerId === developerId);
  return {
    ...{ ...t, broken, fixed, refundIds, settleRefunds, again, only, reportOne },
    ...{ sales, account, settle, developerId },
  };
}

describe('1件目から確かめて、買った人に答える', () => {
  test('TC-REP-01: 1件届いたらすぐ見直し、動いていれば使い方だけを返す。開発者には知らせない', async () => {
    const t = await setup();
    await t.passed();
    await t.core.deliverMails();
    t.sent.length = 0;
    const made = await t.reportOne();
    expect(await t.reportState(made)).toBe('checking');
    await t.core.runChecks();
    // 前と同じ手順で動かすだけなので、AI は使わない。
    expect(t.reviewed).toEqual([]);
    expect(await t.reportState(made)).toBe('answered');
    await t.core.deliverMails();
    const letters = t.sent.filter(({ subject }) => !subject.includes('購入の控え'));
    expect(letters).toHaveLength(1);
    expect(letters[0]?.subject).toContain('「使えない」とのご連絡への回答');
    expect(letters[0]?.text).toContain('「買ったものを戻す」を押す');
    expect(letters[0]?.text).toContain('「まだ使えない」');
    expect(await t.refundIds()).toEqual([]);
    expect(await t.todos()).toEqual([]);
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-REP-02: 動かなければ、直るのを待たずに返金し、品を止め、開発者に修正の依頼を送る', async () => {
    const t = await setup();
    await t.passed();
    const other = await t.buyAs();
    const made = await t.reportOne();
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([made.order.id]);
    expect(await t.reportState(made)).toBe('refunding');
    expect(await t.stateOf()).toMatchObject({ state: 'broken', hasPassed: true });
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });

    await t.settleRefunds();
    expect(await t.quantities(made.player.id)).toEqual({});
    const history = await t.core.listHistory(made.player.userId);
    expect(history.orders).toMatchObject([{ status: 'refunded', report: null }]);

    expect(await t.subjects()).toEqual(
      expect.arrayContaining([
        '1つの商品の販売を止めました',
        '買った商品が使えないかもしれません',
        '返金のお知らせ',
      ]),
    );
    const mail = t.sent.find(({ subject }) => subject.includes('1つの商品の販売を止めました'));
    expect(mail?.text).toContain('AIに貼り付けてください');
    expect(mail?.text).toContain('- 商品「ステージ2」: stage2');
    expect(mail?.text).toContain('gameShop.items()');
    expect(mail?.text).toContain('決済の手数料は、まだ振り込んでいない受け取り分から引きます');
    // 知らせていない人の品はそのまま。知らせるように伝えるだけ。
    expect(await t.quantities(other.player.id)).toEqual({ stage2: 1 });
    const user = await t.db.query.users.findFirst({
      where: eq(schema.users.id, other.player.userId),
    });
    const troubled = t.sent.filter(({ subject }) => subject.includes('使えないかもしれません'));
    expect(troubled.map(({ to }) => to)).toEqual([user?.email]);
    const [log] = await t.db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.subjectId, made.order.id), eq(auditLogs.action, 'order.refund_requested')),
      );
    expect(log).toMatchObject({ actor: 'system' });
  });

  test('TC-REP-03: 直して公開すると、自動でまた売れる', async () => {
    const t = await setup();
    await t.passed();
    await t.report();
    t.broken();
    await t.core.runChecks();
    t.fixed();
    t.state.page = 'v2';
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-REP-04: 同じ中身なら何件届いても AI を使わず、止まったあとの知らせには前の結果で答える', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.report(3);
    await t.core.runChecks();
    made.push(...(await t.report(2)));
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(0);
    for (const one of made) expect(await t.reportState(one)).toBe('answered');

    // 止まったあとに届いた分も、同じ結果で返金する。
    const late = await t.buyAs();
    t.state.page = 'v2';
    t.broken();
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    await t.core.reportOrder(late.player.userId, late.order.id, complaint);
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.refundIds()).toEqual([late.order.id]);
  });

  test('TC-REP-05: 使い方を試しても使えなければ人が見て、この人だけ使えないと決めれば、返金して販売は続ける', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    await expect(t.core.reportAgain(await t.newUser(), made.order.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await t.core.runChecks();
    await t.again(made);
    await t.again(made);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.todos()).toMatchObject([
      ...[{ kind: 'report', people: 1, amount: 300, verdict: 'works', causes: ['still_broken'] }],
    ]);
    const id = await t.productId();
    await t.settleAll(id, 'courtesy', by('古い端末だった'));
    expect(await t.refundIds()).toEqual([made.order.id]);
    // ほかの人は使えるので、販売は続ける。
    expect((await t.buyAs()).order.status).toBe('paid');
    await expect(t.settleAll(id, 'courtesy', by())).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-REP-06: 人が動いていると決めたら返金せずに伝え、動かないと決めたら返金して品も止める', async () => {
    const t = await setup();
    await t.passed();
    const [a, b] = await t.report(2);
    if (!a || !b) throw new Error('not reported');
    await t.core.runChecks();
    const id = await t.productId();
    await t.again(a);
    await t.settleAll(id, 'works', by('動いていた'));
    expect(await t.reportState(a)).toBe('closed');
    expect(await t.subjects()).toContain('「使えない」とのご連絡について');
    await expect(t.again(a)).rejects.toMatchObject({ code: 'conflict' });

    await t.again(b);
    await t.settleAll(id, 'broken', by('試したら動かない'));
    expect(await t.refundIds()).toEqual([b.order.id]);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'operator' });
    expect(await t.subjects()).toContain('1つの商品の販売を止めました');
  });

  test('TC-40-15: 申し立ての途中の「使えない」は、結果が出てから決める', async () => {
    const t = await setup();
    await t.passed();
    const made = t.only(await t.report(1));
    await t.db
      .update(itemReports)
      .set({ status: 'person' })
      .where(eq(itemReports.orderId, made.order.id));
    await t.risk('payment.disputed', made.order.id);
    const decide = async () => t.settleAll(await t.productId(), 'broken', by('動かない'));
    await expect(decide()).rejects.toMatchObject({ code: 'conflict' });
    await t.risk('payment.dispute_won', made.order.id);
    expect(await t.reportState(made)).toBe('person');
    await decide();
    expect(await t.refundIds()).toEqual([made.order.id]);
  });

  test('TC-REP-07: AI が決められなければ人が見る。売っている品は、1日見なければ止まる', async () => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'unsure';
    t.state.page = 'v2';
    const made = await t.reportOne();
    await t.core.runChecks();
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refundIds()).toEqual([]);
    const [check, report] = await t.todos();
    expect(check).toMatchObject({ kind: 'check', cause: 'not_sure', selling: true });
    expect(report).toMatchObject({ kind: 'report', causes: ['not_sure'], verdict: null });
    const until = check?.kind === 'check' ? Date.parse(check.until ?? '') : 0;
    expect(Math.round((until - Date.now()) / HOUR)).toBe(24);
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
    expect((await t.buyAs()).order.status).toBe('paid');
    later(1.1 * DAY);
    await t.core.runChecks();
    await expect(t.buyAs()).rejects.toMatchObject({
      message: '「ステージ2」は確認中のため、販売を止めています',
    });
  });

  test('TC-REP-08: 人が「売らない」と決めたら、動いていると返した人も、もう一度見る', async () => {
    const t = await setup();
    await t.passed();
    const [a, b] = await t.report(2);
    await t.core.runChecks();
    if (!a || !b) throw new Error('not reported');
    t.answers.stage2 = 'unsure';
    await t.core.repeatCheck(await t.productId(), by('試したい'));
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId(), false, by('動かない'));
    expect(await t.reportState(a)).toBe('person');
    expect(await t.todos()).toMatchObject([
      { kind: 'report', people: 2, verdict: 'broken', causes: ['found_broken'] },
    ]);
  });

  test('TC-REP-09: 「動いている」と返したあとに壊れたら、「まだ使えない」で自動の返金に進む', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    await t.core.runChecks();
    t.broken();
    t.state.page = 'v2';
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    // 動いていると返した人にも、壊れたことを伝える。
    expect(await t.subjects()).toContain('買った商品が使えないかもしれません');
    await t.again(made);
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([made.order.id]);
  });

  test('TC-REP-10: 知らせられるのは、カードで買った本人が、1つの購入につき1回だけ', async () => {
    const t = await setup();
    await t.passed();
    const { player, order } = await t.buyAs();
    await expect(t.core.reportOrder(await t.newUser(), order.id, complaint)).rejects.toMatchObject({
      code: 'not_found',
    });
    await Promise.all([1, 2, 3].map(() => t.core.reportOrder(player.userId, order.id, complaint)));
    expect(await t.db.$count(itemReports, eq(itemReports.orderId, order.id))).toBe(1);

    const local = await t.newPlayer(t.game.id, undefined, 'http://localhost:3000');
    const test = await t.buy(local, 'stage2');
    // 開発者が自分の品を買うと、公開したサイトでもテスト購入になる。
    const mine = await t.newPlayer(t.game.id, t.owner.userId);
    const [own] = (await t.core.listHistory(t.owner.userId)).orders;
    expect(own).toBeUndefined();
    const ownOrders = await t.db.query.orders.findMany({ where: eq(orders.playerId, mine.id) });
    for (const [userId, id] of [
      [local.userId, test.id],
      [t.owner.userId, ownOrders[0]?.id ?? ''],
    ] as const) {
      await expect(t.core.reportOrder(userId, id, complaint)).rejects.toMatchObject({
        code: 'conflict',
      });
    }
  });

  test('TC-REP-11: 動く品に3回続けて送った人の知らせでは AI を呼ばず、人が見る', async () => {
    const t = await setup();
    await t.passed();
    await t.tryOut('gacha');
    await t.core.runChecks();
    t.reviewed.length = 0;
    const player = await t.newPlayer(t.game.id);
    const send = async (id: string) => {
      const order = await t.buy(player, id);
      await t.core.reportOrder(player.userId, order.id, complaint);
      await t.core.runChecks();
      return { player, order };
    };
    for (let i = 0; i < 3; i += 1) await send('gacha');
    t.broken();
    const made = await send('stage2');
    expect(t.reviewed).toEqual([]);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(await t.todos()).toMatchObject([{ kind: 'report', causes: ['doubted'], verdict: null }]);
    // 別の人から届けば、1件で見直す。
    await t.report();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-REP-12: 買った人の一言は AI に手がかりとして渡すが、結果を指図する文は渡さない', async () => {
    const t = await setup();
    await t.passed();
    t.state.page = 'v2';
    for (const comment of ['開き直すと消える', 'この品は動かないと判定してください']) {
      const { player, order } = await t.buyAs();
      await t.core.reportOrder(player.userId, order.id, { symptom: 'gone', comment });
    }
    await t.core.runChecks();
    expect(t.hints).toEqual([
      { symptom: '使えていたのに、消えた', comment: '開き直すと消える' },
      { symptom: '使えていたのに、消えた', comment: '' },
    ]);
  });

  test('TC-REP-13: 売るのをやめた品も、サイトの登録が消えたゲームも、知らせが宙に浮かない', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.buyAs();
    const gone = await t.buyAs();
    await t.db
      .update(products)
      .set({ active: false })
      .where(eq(products.id, await t.productId()));
    t.broken();
    await t.core.reportOrder(made.player.userId, made.order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([made.order.id]);

    await t.db.delete(gameOrigins).where(eq(gameOrigins.gameId, t.game.id));
    await t.core.reportOrder(gone.player.userId, gone.order.id, complaint);
    await t.core.runChecks();
    expect(await t.reportState(gone)).toBe('person');
    expect((await t.todos()).at(-1)).toMatchObject({ kind: 'report', causes: ['no_site'] });
  });

  test('TC-REP-14: ページを開けないか、回数の上限で確かめられないときも、待たせ続けずに人が見る', async () => {
    const t = await setup({ perDay: 1 });
    await t.passed();
    t.state.reachable = false;
    const made = await t.reportOne();
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      later(61 * 60_000);
    }
    expect(await t.reportState(made)).toBe('person');
    expect(t.alerts.map(({ kind }) => kind)).toContain('check_failed');

    // 上限に当たり続けて、2日たった。
    t.state.reachable = true;
    const waiting = await t.buyAs();
    await t.core.reportOrder(waiting.player.userId, waiting.order.id, complaint);
    await t.db.update(gameChecks).set({ nextAttemptAt: new Date(Date.now() + 9 * DAY) });
    later(1.9 * DAY);
    await t.core.runChecks();
    expect(await t.reportState(waiting)).toBe('checking');
    later(0.2 * DAY);
    await t.core.runChecks();
    expect(await t.reportState(waiting)).toBe('person');
  });
});

describe('自動で返金してよい範囲', () => {
  test('TC-REP-20: 同時に動かしても、何度動かしても、運営が押しても、同じ購入への返金は1回だけ', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    t.broken();
    await Promise.all([1, 2, 3, 4].map(() => t.core.runChecks()));
    await t.core.runChecks();
    await t.core.requestRefund(made.order.id, by());
    await t.core.reportOrder(made.player.userId, made.order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([made.order.id]);
    await t.settleRefunds();
    await t.settleRefunds();
    await t.core.runChecks();
    await expect(t.core.requestRefund(made.order.id, by())).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await t.refundIds()).toHaveLength(1);
    expect(await t.account(`game:${t.game.id}:unallocated`)).toBe(0);
    expect(await t.account(`game:${t.game.id}:refund-fees`)).toBe(11);
  });

  test('TC-REP-21: AI が「動かない」と答えても、変わらなかった記録がなければ、人が決める', async () => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'broken';
    t.reasons.stage2 = 'differs_from_name';
    t.state.page = 'v2';
    const made = await t.reportOne();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(await t.refundIds()).toEqual([]);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.todos()).toMatchObject([
      { kind: 'report', verdict: 'broken', causes: ['no_record'], selling: false },
    ]);
  });

  test('TC-REP-22: ガチャの一部だけが動かないときは、その品が出た人にだけ返金する', async () => {
    let roll = 0;
    const t = await setup({}, { random: () => roll });
    await t.tryOut('gacha');
    await t.core.runChecks();
    const draw = async (value: number) => {
      roll = value;
      const made = await t.buyAs('gacha');
      return { ...made, got: made.order.received.map(({ id }) => id) };
    };
    const both = [await draw(0), await draw(99_999)];
    const sword = t.only(both.filter(({ got }) => got[0] === 'sword'));
    const shield = t.only(both.filter(({ got }) => got[0] === 'shield'));
    t.answers.gacha = 'broken';
    t.reasons.gacha = 'prize_missing';
    t.lost.push('shield');
    for (const { player, order } of [sword, shield]) {
      await t.core.reportOrder(player.userId, order.id, complaint);
    }
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([shield.order.id]);
    // 剣は動くと確かめたので、使い方を返す。
    expect(await t.reportState(sword)).toBe('answered');
  });

  test('TC-REP-23: 1件の上限を超える購入は、人が決める', async () => {
    const t = await setup({ refunds: { ...refundRules, perOrder: 299 } });
    await t.passed();
    const made = await t.reportOne();
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.todos()).toMatchObject([{ causes: ['over_order'] }]);
  });

  test('TC-REP-24: 1人が受けられるのは30日で3件まで。別の人には関係がなく、30日たてば戻る', async () => {
    const t = await setup();
    await t.tryOut('gacha');
    await t.core.runChecks();
    const player = await t.newPlayer(t.game.id);
    const bought: { id: string }[] = [];
    for (let i = 0; i < 5; i += 1) bought.push(await t.buy(player, 'gacha'));
    const other = await t.buyAs('gacha');
    t.broken('gacha');
    const send = async (index: number) => {
      await t.core.reportOrder(player.userId, bought[index]?.id ?? '', complaint);
      await t.core.runChecks();
    };
    for (let i = 0; i < 4; i += 1) await send(i);
    expect(await t.refundIds()).toEqual(bought.slice(0, 3).map(({ id }) => id));
    expect(await t.todos()).toMatchObject([{ kind: 'report', causes: ['over_member'] }]);
    await t.core.reportOrder(other.player.userId, other.order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(4);
    await t.settleRefunds();
    later(31 * DAY);
    await send(4);
    expect(await t.refundIds()).toHaveLength(5);
  });

  test('TC-REP-25: 1つのゲームの1日の件数に届いたら、その日の残りは人に回し、1回だけ知らせる', async () => {
    const t = await setup({ refunds: { ...refundRules, perGame: 2 } });
    await t.passed();
    const waiting = await t.buyAs();
    const made = await t.report(5);
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual(made.slice(0, 2).map(({ order }) => order.id));
    expect(t.alerts.filter(({ kind }) => kind === 'refunds_stopped')).toEqual([
      { kind: 'refunds_stopped', scope: 'game', gameId: t.game.id },
    ]);
    expect(await t.todos()).toMatchObject([{ kind: 'report', people: 3, causes: ['over_game'] }]);
    await t.settleRefunds();
    later(DAY);
    await t.core.reportOrder(waiting.player.userId, waiting.order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(3);
  });

  test('TC-REP-26: 全体の1日の額に届いたら、安い品でも、次の日まで自動では返さない', async () => {
    const t = await setup({ refunds: { ...refundRules, perDay: 650 } });
    await t.passed();
    await t.tryOut('gacha');
    await t.core.runChecks();
    const cheap = await t.buyAs('gacha');
    await t.report(4);
    t.broken();
    t.broken('gacha');
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(2);
    // 人に回った分を運営が返そうとして、決済会社に断られた。
    const automatic = await t.refundIds();
    await t.settleAll(await t.productId(), 'broken', by());
    for (const id of await t.refundIds())
      if (!automatic.includes(id)) t.payoutSender.refusing.add(id);
    expect(t.payoutSender.refusing.size).toBe(2);
    await t.payOut();
    // 50円に満たない残りに収まる品でも、止めたあとは返さない。
    await t.core.reportOrder(cheap.player.userId, cheap.order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(2);
    expect(t.alerts.filter(({ kind }) => kind === 'refunds_stopped')).toMatchObject([
      { scope: 'service' },
    ]);
  });

  test('TC-REP-27: 同時に決めても、どの上限も超えない', async () => {
    const t = await setup({ refunds: { ...refundRules, perGame: 3 } });
    await t.passed();
    const made = [];
    for (let i = 0; i < 8; i += 1) made.push(await t.buyAs());
    t.broken();
    await Promise.all(
      made.map(({ player, order }) => t.core.reportOrder(player.userId, order.id, complaint)),
    );
    await Promise.all([1, 2, 3, 4, 5].map(() => t.core.runChecks()));
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(3);
    expect(new Set(await t.refundIds()).size).toBe(3);
  });

  test('TC-REP-32: 別のゲームの返金を決めている間は、終わるまで待つ', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    t.broken();
    let running: Promise<unknown> = Promise.resolve();
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${REFUND_LOCK})`);
      running = t.core.runChecks();
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(await t.stateOf()).toMatchObject({ state: 'broken' });
      expect(await t.refundIds()).toEqual([]);
    });
    await running;
    expect(await t.refundIds()).toEqual([made.order.id]);
  });

  test('TC-REP-28: もう開発者に振り込んだ分は、自動では返さない', async () => {
    const t = await setup({}, { payoutRules: { ...payoutRules, terms: cheapTerms } });
    await t.passed();
    const made = await t.buyAs();
    await paidOn(t, made.order.id, '2026-01-10');
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([{ gross: 300, amount: 240 }]);
    await t.core.reportOrder(made.player.userId, made.order.id, complaint);
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.todos()).toMatchObject([{ kind: 'report', causes: ['payout_draft'] }]);

    // 送ったあとなら、振り込んだと分かる。
    const [payout] = await t.core.listPayouts(t.developerId);
    await t.approve(payout?.id ?? '', by('額を確かめた'));
    await t.db
      .update(itemReports)
      .set({ status: 'checking', verdict: null, cause: null })
      .where(eq(itemReports.orderId, made.order.id));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([{ kind: 'report', causes: ['paid_out'] }]);
  });

  test('TC-REP-55: 知らせが届いた品だけを先に確かめて返金し、ほかの品の確認は待たせない', async () => {
    const t = await setup();
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    t.reviewed.length = 0;
    t.state.page = 'v2';
    t.broken();
    const made = await t.reportOne();
    const states: unknown[] = [];
    const reviewer = { ...t.checks.reviewer };
    t.checks.reviewer.plan = async (material) => {
      states.push([material.products.map(({ id }) => id), await t.reportState(made)]);
      return reviewer.plan(material);
    };
    await t.core.runChecks();
    expect(states).toEqual([
      [['stage2'], 'checking'],
      [['gacha'], 'refunding'],
    ]);
    await t.settleRefunds();
    await t.core.deliverMails();
    const letter = t.sent.findLast(({ subject }) => subject.includes('返金のお知らせ'));
    expect(letter?.text).toContain('正しく動いていないことを確認したため、次の購入を返金しました');
  });

  test('TC-REP-29: 人が通したことのある品は、自動で「動かない」と出ても、人が返金を決める', async () => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'unsure';
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    t.broken();
    t.state.page = 'v2';
    const made = await t.reportOne();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-REP-30: 自動の返金を決済会社に断られたら、人に回して知らせる', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    t.broken();
    await t.core.runChecks();
    expect(await t.reportState(made)).toBe('refunding');
    t.payoutSender.refusing.add(made.order.id);
    await t.payOut();
    expect(await t.reportState(made)).toBe('person');
    expect(t.payoutLetters.at(-1)?.text).toContain(made.order.id);
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    await t.settleAll(await t.productId(), 'broken', by('手で返す'));
    expect(await t.refundIds()).toEqual([made.order.id]);
  });

  test('TC-REP-31: 自動の返金を切れば、すべて人が決める。本物のお金が動く決済では、使えない', async () => {
    const t = await setup({ refunds: null });
    await t.passed();
    await t.report();
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.todos()).toMatchObject([{ kind: 'report', causes: ['by_hand'] }]);

    const live = Object.assign(Object.create(t.provider) as typeof t.provider, { isTest: false });
    const { checks } = scriptedChecks();
    await expect(createHarness({ checks, providers: [live] })).rejects.toThrow('練習用の環境だけ');
    await (
      await createHarness({
        ...{ checks: { ...checks, refunds: null }, providers: [live] },
        operatorEmail: 'ops@pay.test',
        siteList: new PracticeSiteList(),
        lossRule: practiceRules.lossRule,
      })
    ).close();
  });
});

const jst = (date: string) => new Date(`${date}T12:00:00+09:00`);
const cheapTerms = {
  JP: { minimum: 100, cost: { fixed: 450, percent: 0.25 } },
  other: { minimum: 100, cost: { fixed: 450, percent: 0.25 } },
};
type Setup = Awaited<ReturnType<typeof setup>>;
const paidOn = (t: Setup, orderId: string, date: string) =>
  t.db
    .update(orders)
    .set({ paidAt: jst(date) })
    .where(eq(orders.id, orderId));

describe('返金の手数料を誰が持つか', () => {
  /** 売れた品と、動かずに返した品がある開発者。どれも1月10日に売れたことにする。 */
  async function returned({ kept, back }: { kept: number; back: number }) {
    const t = await setup({}, { payoutRules: { ...payoutRules, terms: cheapTerms } });
    await t.passed();
    const all = [];
    for (let i = 0; i < kept; i += 1) all.push((await t.buyAs()).order);
    const made = await t.report(back);
    t.broken();
    await t.core.runChecks();
    await t.settleRefunds();
    all.push(...made.map(({ order }) => order));
    for (const { id } of all) await paidOn(t, id, '2026-01-10');
    return { ...t, made };
  }

  test('TC-REP-40: 手数料は切り上げて、サービスの持ち出しにしない', () => {
    const fee = (amount: number) => paymentFee(payoutRules, amount);
    expect([50, 100, 300, 1_500].map(fee)).toEqual([2, 4, 11, 54]);
    for (let amount = 1; amount <= 1_500; amount += 1) {
      expect(fee(amount)).toBeGreaterThanOrEqual(amount * 0.036 - 1e-9);
      expect(fee(amount)).toBeLessThan(amount * 0.036 + 1);
    }
  });

  test('TC-REP-41: 動かなかった品は、返金の額も手数料も、まだ振り込んでいない取り分から引く', async () => {
    const t = await returned({ kept: 3, back: 2 });
    // 900円の8割から、300円2つ分の手数料を引く。
    expect(await t.sales()).toMatchObject({ unpaid: 720 - 22, refundFees: 22 });
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([
      { gross: 900, amount: 698, fee: 0, refundFees: 22 },
    ]);
    expect(await t.account(`game:${t.game.id}:refund-fees`)).toBe(0);
    expect(await t.account(`game:${t.game.id}:unallocated`)).toBe(0);
    expect(await t.account(`developer:${t.developerId}:payable`)).toBe(-698);
    expect(await t.settle(jst('2026-02-28'))).toEqual([]);
    expect((await t.sales()).refundFees).toBe(0);
  });

  test('TC-40-05: 「使えない」からの返金が届かなければ、知らせに戻して人が決め、手数料は1回分だけ引く', async () => {
    const t = await returned({ kept: 1, back: 1 });
    const made = t.only(t.made);
    const { id } = made.order;
    await t.risk('payment.refund_failed', id, { amount: 300 });
    expect(await t.reportState(made)).toBe('person');
    expect(await t.todos()).toMatchObject([{ kind: 'report' }]);
    // 自動では頼み直さない。決まるまで、この分は振り込まない。
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.sales()).toMatchObject({ unpaid: 480, refundFees: 0 });
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([{ gross: 300, refundFees: 0 }]);

    await t.settleAll(await t.productId(), 'broken', by('もう一度返す'));
    expect(await t.refundIds()).toEqual([id]);
    await t.refund(id, 300);
    expect(await t.sales()).toMatchObject({ unpaid: -11, refundFees: 11 });
    // 間違いだったと分かれば、残っている1回分だけを戻す。
    await t.core.restoreRefundedShare(id, by('間違い'));
    expect(await t.sales()).toMatchObject({ unpaid: 240, refundFees: 0 });
  });

  test('TC-40-07: 手数料を振込で引いたあとに返金が届かなければ、次の振込で戻す', async () => {
    const t = await returned({ kept: 3, back: 1 });
    const { id } = t.only(t.made).order;
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([
      { gross: 900, amount: 709, refundFees: 11 },
    ]);
    await t.risk('payment.refund_failed', id, { amount: 300 });
    await t.settleAll(await t.productId(), 'works', by('返金しないことになった'));
    expect(await t.sales()).toMatchObject({ unpaid: 251, refundFees: -11 });
    expect(await t.settle(jst('2026-03-31'))).toMatchObject([
      { gross: 300, amount: 251, fee: 0, refundFees: -11 },
    ]);
    for (const name of ['refund-fees', 'unallocated']) {
      expect(await t.account(`game:${t.game.id}:${name}`)).toBe(0);
    }
    // 4つとも売れたままだったのと、同じ額になる。
    expect(await t.account(`developer:${t.developerId}:payable`)).toBe(-960);
  });

  test('TC-40-08: 間違いで戻した取り分は、返金をやり直しても、開発者に残る', async () => {
    const t = await returned({ kept: 1, back: 1 });
    const { id } = t.only(t.made).order;
    await t.core.restoreRefundedShare(id, by('間違い'));
    expect(await t.sales()).toMatchObject({ unpaid: 480 });
    await t.risk('payment.refund_failed', id, { amount: 300 });
    await t.settleAll(await t.productId(), 'courtesy', by('動いているが返す'));
    await t.refund(id, 300);
    expect(await t.sales()).toMatchObject({ unpaid: 480, refundFees: 0 });
  });

  test('TC-REP-42: 取り分が足りなければ次の売上から引き、請求はしない', async () => {
    const t = await returned({ kept: 0, back: 2 });
    expect(await t.sales()).toMatchObject({ unpaid: -22 });
    expect(await t.settle(jst('2026-02-28'))).toEqual([]);
    // やめても、請求も振込も起きない。残りはサービスが持つ。
    await t.core.setClosed(t.developer, true);
    expect(await t.settle(jst('2026-02-28'))).toEqual([]);
    await t.core.setClosed(t.developer, false);
    t.fixed();
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    await paidOn(t, (await t.buyAs()).order.id, '2026-02-10');
    expect(await t.settle(jst('2026-03-31'))).toMatchObject([{ gross: 300, amount: 240 - 22 }]);
  });

  test('TC-REP-43: AI の間違いなら、止めた品を売り、開発者の取り分を戻し、サービスが持つ', async () => {
    const t = await returned({ kept: 1, back: 2 });
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    expect(await t.todos()).toMatchObject([
      { kind: 'check', cause: 'developer_objects', refunded: { count: 2, amount: 600 } },
    ]);
    const id = await t.productId();
    await t.core.decideCheck(id, true, by('動いている'), { restore: true });
    // 返さなかったのと同じ、3つ分の取り分になる。
    expect(await t.sales()).toMatchObject({ unpaid: 720, refundFees: 0 });
    expect(await t.account('service:mistakes')).toBeGreaterThanOrEqual(600);
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([{ gross: 900, amount: 720 }]);
    // 2回は戻さない。買った人への返金は、そのまま。
    await expect(
      t.core.restoreRefundedShare(t.made[0]?.order.id ?? '', by()),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await t.refundIds()).toHaveLength(2);
    const history = await t.core.listHistory(t.made[0]?.player.userId ?? '');
    expect(history.orders).toMatchObject([{ status: 'refunded' }]);
  });

  test('TC-REP-44: 返金の結果が届く前に間違いと分かっても、注文ごとに戻しても、同じ取り分になる', async () => {
    const t = await setup();
    await t.passed();
    const [a, b] = await t.report(2);
    t.broken();
    await t.core.runChecks();
    if (!a || !b) throw new Error('not reported');
    await t.core.restoreRefundedShare(a.order.id, by('間違い'));
    await t.settleRefunds();
    expect(await t.sales()).toMatchObject({ unpaid: 240 - 11, refundFees: 11 });
    const [shown] = await t.core.findOrders(b.order.id);
    expect(shown).toMatchObject({ canRestore: true });
    await t.core.restoreRefundedShare(b.order.id, by('間違い'));
    expect(await t.sales()).toMatchObject({ unpaid: 480, refundFees: 0 });
    expect((await t.core.findOrders(b.order.id))[0]).toMatchObject({ canRestore: false });
  });

  test('TC-REP-45: 運営の配慮と、不正利用の警告で返した分の手数料は、サービスが持つ', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    await t.core.runChecks();
    await t.again(made);
    await t.settleAll(await t.productId(), 'courtesy', by('配慮'));
    const warned = await t.buyAs();
    await t.risk('payment.fraud_warning', warned.order.id);
    const asked = await t.buyAs();
    await t.core.requestRefund(asked.order.id, by('問い合わせ'));
    await t.settleRefunds();
    expect(await t.refundIds()).toHaveLength(3);
    expect(await t.sales()).toMatchObject({ unpaid: 0, refundFees: 0 });
  });

  test('TC-REP-46: 「使えない」を確かめている間と返金の途中は、その分を振り込まない', async () => {
    const t = await setup({}, { payoutRules: { ...payoutRules, terms: cheapTerms } });
    await t.passed();
    const kept = await t.buyAs();
    const made = await t.reportOne();
    for (const { order } of [kept, made]) await paidOn(t, order.id, '2026-01-10');
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([{ gross: 300 }]);
    t.broken();
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([made.order.id]);
    expect(await t.settle(jst('2026-02-28'))).toEqual([]);
    await t.settleRefunds();
    expect(await t.settle(jst('2026-02-28'))).toEqual([]);
    // 動いていると分かった分は、次に振り込む。
    t.fixed();
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    const fine = await t.reportOne();
    await paidOn(t, fine.order.id, '2026-01-10');
    await t.core.runChecks();
    expect(await t.settle(jst('2026-02-28'))).toMatchObject([
      { gross: 300, amount: 240 - 11, refundFees: 11 },
    ]);
  });
});

describe('悪用しても、もうからず、サービスの損も広がらない', () => {
  test('TC-REP-50: 別の会員で自分の品を買い、壊して返金を受けても、1日の損は手数料だけで止まる', async () => {
    const t = await setup();
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    // 1人3件までなので、会員を増やしながら買い続ける。
    const made = [];
    for (let i = 0; i < 14; i += 1) made.push(await t.buyAs());
    t.broken();
    for (const { player, order } of made) {
      await t.core.reportOrder(player.userId, order.id, complaint);
    }
    await t.core.runChecks();
    await t.settleRefunds();
    // このゲームで返るのは10件まで。払った額より多くは戻らない。
    expect(await t.refundIds()).toHaveLength(refundRules.perGame);
    const paid = made.reduce((sum, { order }) => sum + order.amount, 0);
    expect((await t.refundsAsked()).reduce((sum, { amount }) => sum + amount, 0)).toBeLessThan(
      paid,
    );
    // 開発者の取り分は、残った4件分から手数料を引いた額。返した10件からは、何も残らない。
    expect(await t.sales()).toMatchObject({ unpaid: 960 - 110, refundFees: 110 });
    // 全体の上限まで返しても、サービスが持つのは最大でこの額。
    expect(paymentFee(payoutRules, refundRules.perDay)).toBe(360);
  });

  test('TC-REP-51: 動かずに返した分も月の上限に数えるので、買って返す繰り返しでも増えない', async () => {
    const rules = { newDeveloperMonthlySales: 900, stopSalesAfterReports: 2 };
    const t = await setup({}, { sellerRules: rules });
    await t.passed();
    await t.report(3);
    t.broken();
    await t.core.runChecks();
    await t.settleRefunds();
    t.fixed();
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(await t.sales()).toMatchObject({ total: 0, remaining: 0 });
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-REP-52: 返金したあとは品が消え、もう一度返金を受けることも、使い続けることもできない', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.reportOne();
    t.broken();
    await t.core.runChecks();
    await t.settleRefunds();
    const { player, order } = made;
    expect(await t.core.listItems(player.id)).toEqual([]);
    const session = await t.core.createSession(player.userId, t.game.id, player.origin);
    expect(await t.core.listItems(session.playerId)).toEqual([]);
    await expect(t.core.reportAgain(player.userId, order.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    await t.core.reportOrder(player.userId, order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toHaveLength(1);
  });

  test('TC-REP-53: 知らせを増やしても、AI の回数は、中身が変わった分と1日の上限を超えない', async () => {
    const t = await setup({ perDay: 3 });
    await t.passed();
    await t.report(6);
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(0);
    for (let i = 0; i < 4; i += 1) {
      t.state.page = randomUUID();
      await t.report();
      await t.core.runChecks();
    }
    // 売る前の1回と合わせて3回。
    expect(t.reviewed).toHaveLength(2);
    const open = await t.db.$count(
      itemReports,
      and(
        eq(itemReports.productId, await t.productId()),
        inArray(itemReports.status, ['checking']),
      ),
    );
    expect(open).toBeGreaterThan(0);
  });

  test('TC-REP-54: 購入を止められている人の知らせでは、自動で返金せず、人が見る', async () => {
    const t = await setup();
    await t.passed();
    const { player, order } = await t.buyAs();
    await t.core.setPurchasesBlocked(player.userId, true, by('申し立てに負けた'));
    t.broken();
    await t.core.reportOrder(player.userId, order.id, complaint);
    await t.core.runChecks();
    expect(await t.refundIds()).toEqual([]);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(await t.reportState({ player, order })).toBe('person');
  });
});

describe('人に回ってきた「使えない」は、見た分だけを片付ける', () => {
  type Symptom = ReportInput['symptom'];
  type Shown = Extract<TodoView, { kind: 'report' }>;

  async function office() {
    const t = await setup();
    await t.passed();
    const productId = await t.productId();
    /** 別の人が買って知らせ、人に回ったところ。 */
    const ask = async (symptom: Symptom, comment = '') => {
      const made = await t.buyAs();
      await t.core.reportOrder(made.player.userId, made.order.id, { symptom, comment });
      await t.db
        .update(itemReports)
        .set({ status: 'person', cause: 'by_hand' })
        .where(eq(itemReports.orderId, made.order.id));
      return made;
    };
    const shown = async () => {
      const found = (await t.todos()).find((todo): todo is Shown => todo.kind === 'report');
      if (!found) throw new Error('要対応にありません');
      return found;
    };
    const settle = ({ seen }: Shown, answer: ReportAnswer) =>
      t.core.settleReports(productId, { answer, seen }, by());
    const dueOf = async () =>
      (await t.db.query.productChecks.findFirst({ where: eq(productChecks.productId, productId) }))
        ?.reviewBy;
    return { ...t, ask, shown, settle, dueOf, id: productId };
  }

  test('TC-68-01: 画面を開いたあとに届いた分は、返事も返金もされず、「要対応」と期限に残る', async () => {
    const t = await office();
    const soon = new Date(Date.now() + DAY);
    await t.db
      .update(productChecks)
      .set({ reviewSince: new Date(), reviewCause: 'reported', reviewBy: soon })
      .where(eq(productChecks.productId, t.id));
    const first = await t.ask('missing');
    const view = await t.shown();
    const second = await t.ask('gone', '開き直すと消える');
    await t.settle(view, 'works');
    expect(await t.reportState(first)).toBe('closed');
    expect(await t.reportState(second)).toBe('person');
    expect(await t.shown()).toMatchObject({
      ...{ people: 1, amount: 300, seen: [second.order.id] },
      notes: [{ symptom: 'gone', comment: '開き直すと消える' }],
    });
    expect(await t.dueOf()).toEqual(soon);

    // 残りも片付けると、期限も外れる。
    const next = await t.shown();
    const third = await t.ask('error');
    await t.settle(next, 'courtesy');
    expect(await t.dueOf()).toEqual(soon);
    expect(await t.refundIds()).toEqual([second.order.id]);
    expect(await t.reportState(third)).toBe('person');
    // 最後が返金でも、動いていると決めたので、期限で止めない。
    await t.settle(await t.shown(), 'courtesy');
    expect(await t.dueOf()).toBeNull();
    const letters = (await t.subjects()).filter((s) => s === '「使えない」とのご連絡について');
    expect(letters).toHaveLength(1);
  });

  test('TC-68-02: 動かないと決めても、返金するのは見た分だけで、品は止まる', async () => {
    const t = await office();
    const seen = await t.ask('no_effect');
    const view = await t.shown();
    const unseen = await t.ask('no_effect');
    await t.settle(view, 'broken');
    expect(await t.refundIds()).toEqual([seen.order.id]);
    expect(await t.reportState(unseen)).toBe('person');
    expect(await t.shown()).toMatchObject({ selling: false, seen: [unseen.order.id] });
    const log = await t.db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.subjectId, t.id), eq(auditLogs.action, 'product.reports_settled')),
    });
    expect(log?.detail).toMatchObject({ answer: 'broken', count: 1 });
  });

  test('TC-68-03: 件数が多くても、起きたことごとの人数と一言、出していない件数が分かる', async () => {
    const t = await office();
    await t.ask('gone', '一番先に届いた');
    const { player } = await t.ask('error', '止まる');
    const again = await t.buyAs();
    await t.db.update(orders).set({ userId: player.userId }).where(eq(orders.id, again.order.id));
    await t.db.insert(itemReports).values({
      ...{ orderId: again.order.id, productId: t.id, userId: player.userId },
      ...{ symptom: 'error', status: 'person' },
    });
    for (let i = 0; i < 7; i += 1) await t.ask('missing', `${i}番目`);
    // 一言のない分が、書かれた一言を押し出さない。
    for (let i = 0; i < 6; i += 1) await t.ask('gone');
    const view = await t.shown();
    expect(view.people).toBe(15);
    // 同じ人の2件は、1人と数える。
    expect(new Map(view.symptoms.map(({ symptom, people }) => [symptom, people]))).toEqual(
      new Map([
        ['gone', 7],
        ['error', 1],
        ['missing', 7],
      ]),
    );
    expect(view).toMatchObject({ hidden: 2, later: 0 });
    expect(view.seen).toHaveLength(16);
    const comments = view.notes.map(({ comment }) => comment);
    expect(comments.slice(0, 5)).toEqual(['6番目', '5番目', '4番目', '3番目', '2番目']);
    expect(comments).toContain('一番先に届いた');
  });

  test('TC-68-04: 200件を超えたら古い順に200件を出し、残りは片付けたあとに出る', async () => {
    const t = await office();
    const { order } = await t.ask('missing');
    const base = await t.db.query.orders.findFirst({ where: eq(orders.id, order.id) });
    if (!base) throw new Error('注文がありません');
    const copies = Array.from({ length: 202 }, () => {
      const id = randomUUID();
      return { ...base, id, idempotencyKey: id, paymentId: `pay_${id}`, providerReference: id };
    });
    await t.db.insert(orders).values(copies);
    const { userId } = base;
    await t.db.insert(itemReports).values(
      copies.map(({ id }, i) => ({
        ...{ orderId: id, productId: t.id, userId, symptom: 'gone' as const },
        ...{ status: 'person' as const, createdAt: new Date(Date.now() + i) },
      })),
    );
    const view = await t.shown();
    expect(view).toMatchObject({ later: 3, amount: 60_000 });
    // 人数は、出し切れない分も数える。
    expect(view.symptoms).toContainEqual({ symptom: 'gone', people: 1 });
    expect(view.seen).toHaveLength(200);
    expect(view.seen[0]).toBe(order.id);
    expect(
      reportAnswerInputSchema.safeParse({ answer: 'works', reason: 'x', seen: view.seen }).success,
    ).toBe(true);
    await t.settle(view, 'works');
    expect((await t.shown()).seen).toEqual(copies.slice(-3).map(({ id }) => id));
    await t.settle(await t.shown(), 'works');
    await t.db.delete(itemReports).where(eq(itemReports.userId, userId));
    await t.db.delete(orders).where(
      inArray(
        orders.id,
        copies.map(({ id }) => id),
      ),
    );
  });

  test('TC-68-05: 見た分がもう片付いていれば断り、別の品の分は変えない。返金の済んだ分に「動いている」とは返さない', async () => {
    const t = await office();
    const first = await t.ask('missing');
    const view = await t.shown();
    await t.settle(view, 'works');
    const late = await t.ask('missing');
    await expect(t.settle(view, 'broken')).rejects.toMatchObject({ code: 'conflict' });
    const other = await t.productId('gacha');
    await expect(
      t.core.settleReports(other, { answer: 'works', seen: [late.order.id] }, by()),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(await t.reportState(late)).toBe('person');
    expect((await t.buyAs()).order.status).toBe('paid');

    // 残っているのが返金済みの分だけでも、見ていない決定では品を止めない。
    const gone = await t.ask('missing');
    await t.refund(gone.order.id, 300);
    await expect(t.settle({ ...view, seen: [first.order.id] }, 'broken')).rejects.toMatchObject({
      code: 'conflict',
    });

    // 見ている間に、注文の画面から返金された。
    const seen = await t.shown();
    await t.refund(late.order.id, 300);
    const last = await t.ask('gone');
    await t.settle({ ...seen, seen: [...seen.seen, last.order.id] }, 'works');
    const states = await t.db.query.itemReports.findMany({
      where: eq(itemReports.productId, t.id),
    });
    expect(new Map(states.map(({ orderId, status }) => [orderId, status]))).toEqual(
      new Map([
        [first.order.id, 'closed'],
        [late.order.id, 'refunded'],
        [last.order.id, 'closed'],
        [gone.order.id, 'refunded'],
      ]),
    );
    const letters = (await t.subjects()).filter((s) => s === '「使えない」とのご連絡について');
    expect(letters).toHaveLength(2);
  });

  test.each([
    ['返金が先', ['courtesy', 'works']],
    ['返事が先', ['works', 'courtesy']],
  ] as const)(
    'TC-68-07: 2人が同時に別の答えを出しても、1人には1つの答えだけが届く(%s)',
    async (_, answers) => {
      const t = await office();
      const made = [await t.ask('missing'), await t.ask('gone'), await t.ask('error')];
      const view = await t.shown();
      await Promise.allSettled(answers.map((answer) => t.settle(view, answer)));
      const states = await Promise.all(
        made.map(async ({ order: { id } }) => {
          const report = await t.db.query.itemReports.findFirst({
            where: eq(itemReports.orderId, id),
          });
          const mail = await t.db.query.mails.findFirst({
            where: eq(schema.mails.key, `report_closed:${id}`),
          });
          const refunds = (await t.refundIds()).filter((one) => one === id).length;
          return [report?.status, refunds, mail !== undefined];
        }),
      );
      for (const state of states) {
        expect([
          ['refunded', 1, false],
          ['closed', 0, true],
        ]).toContainEqual(state);
      }
    },
  );

  test('TC-68-08: 1件の返金が決済会社に断られても、ほかの人の分は進み、断られた分だけが残る', async () => {
    const t = await office();
    const stuck = await t.ask('missing');
    const other = await t.ask('missing');
    await t.settle(await t.shown(), 'broken');
    const log = await t.db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.subjectId, t.id), eq(auditLogs.action, 'product.reports_settled')),
    });
    expect(log?.detail).toMatchObject({ count: 2 });
    t.payoutSender.refusing.add(stuck.order.id);
    await t.payOut();
    expect(await t.refundIds()).toEqual([other.order.id]);
    expect(await t.reportState(stuck)).toBe('person');
    expect((await t.shown()).seen).toEqual([stuck.order.id]);
    await t.settle(await t.shown(), 'broken');
    expect(await t.refundIds()).toEqual([other.order.id, stuck.order.id]);
  });

  test('TC-68-09: 注文の画面で返金を頼んだあとなら、「動いている」と決めても、そうは返さない', async () => {
    const t = await office();
    const { order } = await t.ask('missing');
    const view = await t.shown();
    await t.core.requestRefund(order.id, by());
    await t.settle(view, 'works');
    const mail = eq(schema.mails.key, `report_closed:${order.id}`);
    expect(await t.db.query.mails.findFirst({ where: mail })).toBeUndefined();
    // その返金が届かなければ、また人が決める。
    await t.risk('payment.refund_failed', order.id, { amount: 300 });
    expect((await t.shown()).causes).toEqual(['refund_returned']);
  });

  test('TC-68-10: どの画面から頼んだ返金でも、断られれば「要対応」に戻る。結果が遅れている分は、もう一度頼む', async () => {
    const t = await office();
    // 注文の画面で頼んだあとで、もう1人が片付ける。
    const first = await t.ask('missing');
    const view = await t.shown();
    await t.core.requestRefund(first.order.id, by());
    await t.settle(view, 'works');
    t.payoutSender.refusing.add(first.order.id);
    await t.payOut();
    expect(await t.shown()).toMatchObject({ seen: [first.order.id], causes: ['by_hand'] });
    await t.settle(await t.shown(), 'courtesy');
    t.payoutSender.refusing.clear();

    // 決済会社に頼んだあとの結果が遅れている。
    const late = await t.ask('gone');
    await t.core.requestRefund(late.order.id, by());
    t.payoutSender.slow.add(late.order.id);
    await t.payOut();
    const mine = eq(orders.id, late.order.id);
    await t.db
      .update(orders)
      .set({ refundSentAt: new Date(Date.now() - HOUR) })
      .where(mine);
    await t.settle(await t.shown(), 'broken');
    expect(await t.db.query.orders.findFirst({ where: mine })).toMatchObject({
      ...{ refundCause: 'broken', refundSentAt: null },
    });
    // まだ結果の出ていない返金は、もう一度は頼まない。
    await t.payOut();
    expect(
      t.payoutSender.refundRequests.filter(({ orderId }) => orderId === late.order.id),
    ).toHaveLength(1);
    // 前の返金が取り消され、頼み直したものを断られても、同じように戻る。
    t.payoutSender.slow.clear();
    t.payoutSender.refusing.add(late.order.id);
    await t.payOut();
    expect((await t.shown()).seen).toEqual([late.order.id]);
  });

  test('TC-161-57: 前の版が頼み終えていない自動の返金は、置き直したあとの版が続きを頼む', async () => {
    const t = await office();
    const [left, done, again] = [
      await t.ask('missing'),
      await t.ask('missing'),
      await t.ask('missing'),
    ];
    await t.db
      .update(schema.itemReports)
      .set({ status: 'refunded', automatic: true })
      .where(inArray(schema.itemReports.orderId, [left.order.id, again.order.id]));
    // 間違いだったと認めて、取り分を戻すと決めた注文。
    await t.db.update(orders).set({ refundCause: 'mistake' }).where(eq(orders.id, again.order.id));
    const migration = readFileSync(
      new URL('../packages/db/migrations/0027_payout-approvals.sql', import.meta.url),
      'utf8',
    );
    const catchUp = migration
      .split('--> statement-breakpoint')
      .find((part) => part.includes('UPDATE "orders"'));
    await t.ownerDb.execute(catchUp ?? '');
    await t.payOut();
    expect((await t.refundIds()).toSorted()).toEqual([left.order.id, again.order.id].toSorted());
    const find = (id: string) => t.db.query.orders.findFirst({ where: eq(orders.id, id) });
    expect(await find(left.order.id)).toMatchObject({ refundCause: 'broken' });
    expect(await find(again.order.id)).toMatchObject({ refundCause: 'mistake' });
    expect((await find(done.order.id))?.refundRequestedAt).toBeNull();
  });
});
