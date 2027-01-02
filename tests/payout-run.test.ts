/** 振込のプログラムの1回分。返金、照合、振込、知らせの順番と、途中で落ちたときの続き方を見る。 */
import { describe, expect, test, vi } from 'vitest';
import { requestKey, type ApprovedPayout } from '@game-api/core';
import { BalanceShortError, BankGoneError, TransferMismatchError } from '@game-api/payments';
import { openBook, type BookStore } from '@game-api/payouts';
import { overpaid } from './support/payout-loss.ts';
import type { SentRecord } from '../packages/payouts/src/book.ts';
import { DAY, LIMITS, payoutWorld } from './support/payout-world.ts';

const DEV = '00000000-0000-4000-8000-00000000000d';
const OTHER = '00000000-0000-4000-8000-00000000000e';
/** 日本の時刻で、2月28日の12時12分。1月に売れた分を振り込める。 */
const TODAY = new Date('2027-02-28T03:12:00Z');
const LAST_MONTH = new Date('2027-01-10T00:00:00Z');

/** 5,000円の売上が2件あり、8,000円の振込が承認してある。口座へは、前にも振り込んでいる。 */
async function world({ isKnown = true } = {}) {
  const w = payoutWorld(TODAY);
  const [o1, o2, other] = [w.newId(), w.newId(), w.newId()];
  for (const order of [o1, o2, other]) w.company.pay(order, { developer: DEV, paidAt: LAST_MONTH });
  const payout: ApprovedPayout = {
    ...{ id: w.newId(), developerId: DEV, attempt: 1, amount: 8_000, fee: 0, signed: null },
  };
  w.work.payouts.push(payout);
  w.work.rows.push(...[o1, o2].map((order) => w.row(order, 'sale', 5_000, payout.id)));
  w.work.rows.push(w.row(other, 'sale', 5_000, null));
  const account = `acct_${DEV}`;
  const payee = { account, bankId: 'ba_1', mail: w.company.mail(account), amount: 0 };
  if (isKnown) await w.book.payee.put(DEV, payee);
  w.sign(payout, { orders: 2 });
  const subjects = () => w.mails.splice(0).map(({ subject }) => subject);
  return { ...w, o1, o2, other, payout, subjects };
}

type World = Awaited<ReturnType<typeof world>>;

/** もう送った、ほかの振込の記録。 */
const sentAs = (id: string): SentRecord => ({
  ...{ state: 'sent', attempt: 1, amount: 1, previous: 0, account: `acct_${DEV}`, bankId: 'ba_1' },
  ...{ at: TODAY.getTime(), before: [], loss: { unsigned: 0, all: 0 }, orders: 1, token: id },
  transfers: {},
});

describe('振込のプログラムの1回分', () => {
  test('TC-161-11: 承認を確かめて送り、運営に一覧を知らせる。もう一度動いても、二重には送らない', async () => {
    const w = await world();
    expect(await w.run()).toMatchObject({ stopped: [], sent: [w.payout.id], refunded: [] });
    expect(w.company.transfers).toMatchObject([{ payoutId: w.payout.id, amount: 8_000 }]);
    expect(w.subjects()).toEqual(['今日の振込（1件）']);
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [], held: [{ why: 'もう送った' }] });
    expect(w.company.transfers).toHaveLength(1);
  });

  test('TC-161-12: 初めての口座には、運営と開発者に知らせてから、次の日に送る', async () => {
    const w = await world({ isKnown: false });
    expect(await w.run()).toMatchObject({ sent: [], held: [{ why: '知らせて1日待つ' }] });
    expect(w.mails.map(({ to }) => to)).toEqual(['ops@pay.test', `acct_${DEV}@example.com`]);
    expect(w.news.payouts).toMatchObject([{ note: 'wait' }]);
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
  });

  test('TC-161-13: 返金を先に頼み、頼んだあとの記録で振込を決める。足りない分は、承認のない損に数える', async () => {
    const w = await world();
    w.work.refunds.push(w.ask(w.o1), w.ask(w.other));
    const names = ['listMoney', 'refund', 'send'] as const;
    const calls = names.map((name) => ({ name, spy: vi.spyOn(w.company, name) }));
    expect(await w.run()).toMatchObject({ refunded: [w.o1, w.other], sent: [w.payout.id] });
    const order = calls
      .flatMap(({ name, spy }) => spy.mock.invocationCallOrder.map((at) => ({ name, at })))
      .toSorted((a, b) => a.at - b.at)
      .map(({ name }) => name);
    expect(order).toEqual(['listMoney', 'refund', 'refund', 'listMoney', 'send']);
    expect(w.news.refunds).toMatchObject([{ type: 'sent' }, { type: 'sent' }]);
    const since = new Date(TODAY.getTime() - DAY);
    // 5,000円の8割は、振り込んだあとに返ってこない。手数料は、返した2件分。
    expect(await w.book.loss.since(since, TODAY)).toMatchObject([{ unsigned: 4_000, all: 4_000 }]);
    expect(await w.book.refund.since(since, TODAY)).toMatchObject([
      { order: w.o1, amount: 5_000, unsigned: 0, all: 180 },
      { order: w.other, unsigned: 0, all: 180 },
    ]);
  });

  test('TC-161-14: 振り込んだあとの返金は、損に数え、次の振込の不足額に出る', async () => {
    const w = await world();
    const big = w.newId();
    w.company.pay(big, { developer: DEV, captured: 10_000, paidAt: LAST_MONTH });
    await w.run();
    w.nextDay();
    w.subjects();
    w.work.refunds.push(w.ask(w.o1));
    expect(await w.run()).toMatchObject({ refunded: [w.o1] });
    expect(w.mails[0]?.text).toContain('開発者に振り込んだあとの注文1件');
    expect(w.mails[0]?.text).toContain('4,000円がサービスの損になります');
    const [record] = await w.book.refund.since(TODAY, new Date(w.company.now));
    expect(record).toMatchObject({ unsigned: 4_000, all: 4_180 });

    // 次の振込では、返金の行を外して出しても、不足額として運営に見える。
    const next = { ...w.payout, id: w.newId(), signed: null };
    w.work.refunds = [];
    w.work.payouts = [next];
    w.work.rows.push(w.row(big, 'sale', 10_000, next.id));
    w.work.rows.push(w.row(w.o1, 'refund', -5_000, null));
    expect(await w.run()).toMatchObject({ sent: [] });
    expect(w.news.payouts).toMatchObject([
      { note: 'approval', fails: true, expected: { previous: 8_000, orders: 1, shortage: 4_000 } },
    ]);
  });

  test('TC-262-04: 一部の返金は、依頼が続けて届いても、返事の前に落ちても、合計の分だけを返す。残りの売上は振り込める', async () => {
    const w = await world();
    const ask = (total: number) => (w.work.refunds = [w.ask(w.o1, true, total)]);
    ask(300);
    const refund = w.company.refund.bind(w.company);
    const asked = vi.spyOn(w.company, 'refund').mockImplementationOnce(async (payment) => {
      await refund(payment);
      throw new Error('crash');
    });
    await expect(w.run()).rejects.toThrow('crash');
    w.work.payouts = [];
    for (let day = 0; day < 2; day += 1) {
      w.nextDay();
      await w.run();
    }
    expect(w.company.refunds).toEqual([{ order: w.o1, amount: 300 }]);
    expect(w.mails.map(({ text }) => text).join()).not.toContain('頼んだのに済まなかった');
    ask(500);
    await w.run();
    expect(w.company.refunds).toEqual([300, 200].map((amount) => ({ order: w.o1, amount })));
    expect(asked).toHaveBeenLastCalledWith(expect.objectContaining({ total: 500, amount: 200 }));

    // 返した分を引いた額で振り込む。引かなければ、次の日から待たせる。
    const payout = { ...w.payout, amount: 7_600, signed: null };
    w.work.refunds = [];
    w.sign(payout, { orders: 2 });
    w.work.payouts = [payout];
    w.nextDay();
    w.nextDay();
    await w.run();
    expect(w.news.payouts).toMatchObject([{ note: 'refund' }]);
    w.work.rows.push(w.row(w.o1, 'refund', -500, payout.id));
    for (let day = 0; day < 2; day += 1) {
      w.nextDay();
      await w.run();
    }
    expect(w.company.transfers).toMatchObject([{ amount: 7_600 }]);
    expect(await w.book.stop.get()).toBeNull();
  });

  test('TC-262-08: 続きの返金が済まずに残っていても、同じ支払いの前の返金は、1日の上限に数えたままにする', async () => {
    const w = await world();
    const [big, next] = [w.newId(), w.newId()];
    w.company.pay(big, { developer: DEV, captured: 11_500, paidAt: LAST_MONTH });
    w.company.pay(next, { developer: DEV, captured: 11_000, paidAt: LAST_MONTH });
    w.work.payouts = [];
    w.work.rows = [];
    w.work.refunds = [w.ask(big, true, 11_000)];
    await w.run();
    w.company.short = 'pending';
    w.work.refunds = [w.ask(big, true, 11_500)];
    await w.run();
    w.work.refunds = [w.ask(next)];
    await w.run();
    expect(w.news.refunds).toMatchObject([{ order: next, wait: { why: 'next_day' } }]);
  });

  test('TC-161-15: 記録が合わなければ、だれにも送らず、運営に知らせて、止めたままにする。承認のある返金だけは送る', async () => {
    const w = await world();
    const fake = w.newId();
    w.work.rows.push(w.row(fake, 'sale', 5_000, w.payout.id));
    w.work.refunds.push(w.ask(w.o1), w.ask(w.other));
    expect(await w.run()).toMatchObject({ stopped: [expect.stringContaining(fake)], sent: [] });
    expect(w.company.refunds).toEqual([]);
    expect(w.news.refunds).toMatchObject([
      { type: 'wait', wait: { why: 'signature' } },
      { type: 'wait', wait: { why: 'signature' } },
    ]);
    expect(w.subjects()[0]).toContain('すべての振込を止めました');

    // 台帳が元に戻っても、止めたまま。同じ知らせは重ねない。
    w.work.rows.pop();
    w.nextDay();
    w.signRefunds([{ order: w.o1, refunded: 0, amount: 5_000, loss: 0 }]);
    expect(await w.run()).toMatchObject({ stopped: [expect.any(String)], refunded: [w.o1] });
    expect(w.subjects()).toEqual([expect.stringContaining('今日の返金（1件')]);
    expect(w.company.transfers).toEqual([]);
  });

  test('TC-161-16: 返金を頼んでいる間に記録が合わなくなっても、振込を止める', async () => {
    const w = await world();
    w.work.refunds.push(w.ask(w.other));
    const refund = w.company.refund.bind(w.company);
    vi.spyOn(w.company, 'refund').mockImplementation(async (payment) => {
      const returns = await refund(payment);
      w.company.move(-1, {
        ...{ type: 'transfer', transferId: 'tr_x', payoutId: null, key: null, account: 'acct_x' },
      });
      return returns;
    });
    expect(await w.run()).toMatchObject({ refunded: [w.other], sent: [] });
    expect((await w.book.stop.get())?.why).toEqual(['記録にない送金: tr_x']);
  });

  test('TC-161-17: 知らせのメールを送れなければ、返金も振込もしない。止めたことは残り、知らせは次の回に送り直す', async () => {
    const w = await world();
    w.work.refunds.push(w.ask(w.other));
    const down = { mailer: { send: () => Promise.reject(new Error('down')) } };
    await expect(w.run(down)).rejects.toThrow('down');
    expect(w.company).toMatchObject({ refunds: [], transfers: [] });
    w.work.refunds = [];
    await expect(w.run(down)).rejects.toThrow('down');
    expect(w.company.transfers).toEqual([]);

    w.work.rows.push(w.row(w.newId(), 'sale', 5_000, w.payout.id));
    await expect(w.run(down)).rejects.toThrow('down');
    expect(await w.book.stop.get()).toMatchObject({ isTold: false });
    await w.run();
    expect(w.subjects()).toEqual([expect.stringContaining('止めました')]);
  });

  test('TC-161-18: 会社が受け付けない返金は、人に回して知らせ、上限には数えない', async () => {
    const w = await world();
    w.company.refusing.add(w.other);
    w.work.refunds.push(w.ask(w.other), w.ask(w.o2));
    expect(await w.run()).toMatchObject({ refunded: [w.o2] });
    expect(new Map(w.news.refunds.map(({ order, type }) => [order, type]))).toEqual(
      new Map([
        [w.o2, 'sent'],
        [w.other, 'refused'],
      ]),
    );
    expect(w.subjects().join()).toContain('受け付けなかった返金');
    const records = await w.book.refund.since(new Date(TODAY.getTime() - DAY), TODAY);
    expect(records.find(({ order }) => order === w.other)).toMatchObject({ amount: 0, all: 0 });
  });

  test('TC-161-19: 終わりの合図が来たら、新しい返金も振込も始めない', async () => {
    const w = await world();
    w.work.refunds.push(w.ask(w.other));
    expect(await w.run({ signal: AbortSignal.abort() })).toMatchObject({ refunded: [], sent: [] });
    expect(w.company).toMatchObject({ refunds: [], transfers: [] });
  });
});

describe('途中で落ちたとき', () => {
  /** n 回目の書き込みの前に落ちる控え。 */
  const failing = (store: BookStore, n: number): BookStore => {
    let left = n;
    return {
      ...store,
      put: (...entries) => {
        left -= 1;
        return left < 0 ? Promise.reject(new Error('crash')) : store.put(...entries);
      },
    };
  };

  test('TC-161-20: どの書き込みや、会社の返事の前で落ちても、次の回に続けられ、1回だけ送る。損は少なく数えない', async () => {
    const crash = () => Promise.reject(new Error('crash'));
    /** 頼みは届いたが、返事を受け取る前に落ちる。 */
    const unanswered = (name: 'refund' | 'send' | 'listMoney') => (w: World) => {
      const work = w.company[name].bind(w.company) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(w.company, name).mockImplementationOnce(async (...args: unknown[]) => {
        await work(...args);
        return crash();
      });
      return {};
    };
    const ways: ((w: World) => Parameters<World['run']>[0])[] = [
      ...Array.from({ length: 20 }, (_, n) => (w: World) => ({
        book: openBook(failing(w.store, n)),
      })),
      ...[unanswered('refund'), unanswered('send'), unanswered('listMoney')],
      ...[() => ({ writeRun: crash }), () => ({ writeRefunds: crash })],
    ];
    let crashes = 0;
    for (const [n, way] of ways.entries()) {
      const w = await world();
      w.work.refunds.push(w.ask(w.o1));
      const isCrashed = await w.run(way(w)).then(
        () => false,
        () => true,
      );
      crashes += Number(isCrashed);
      if (w.company.of(w.o1).refunded > 0) w.work.refunds = [];
      for (let day = 0; day < 2; day += 1) {
        w.nextDay();
        await w.run();
      }
      expect(w.company.refunds, `${n}`).toEqual([{ order: w.o1, amount: 5_000 }]);
      expect(w.company.transfers, `${n}`).toHaveLength(1);
      const at = [new Date(TODAY.getTime() - DAY), new Date(w.company.now)] as const;
      const lost = [...(await w.book.refund.since(...at)), ...(await w.book.loss.since(...at))];
      const all = lost.reduce((sum, one) => sum + one.all, 0);
      expect(all, `${n}`).toBeGreaterThanOrEqual(4_180);
    }
    expect(crashes).toBeGreaterThan(12);
    expect(crashes).toBeLessThan(ways.length);
  });

  test('TC-161-21: 書きかけのまま中身が変わった振込は、書き直してから送る。書きかけの分は数えない', async () => {
    const w = await world();
    // 注文の記録だけを書いて、「途中」と書く前に落ちる。
    const halfway: BookStore = {
      ...w.store,
      put: (...entries) =>
        entries.some(([group]) => group === 'sent')
          ? Promise.reject(new Error('crash'))
          : w.store.put(...entries),
    };
    await expect(w.run({ book: openBook(halfway) })).rejects.toThrow('crash');
    expect(w.company.transfers).toEqual([]);

    w.work.rows = w.work.rows.map((one) =>
      one.order === w.o2
        ? { ...one, payoutId: null }
        : one.order === w.other
          ? { ...one, payoutId: w.payout.id }
          : one,
    );
    w.sign(w.payout, { orders: 2 });
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    const token = (await w.book.sent.get(w.payout.id))?.token;
    const counted: string[] = [];
    for (const order of [w.o1, w.o2, w.other]) {
      const parts = (await w.book.payment.get(`pi_${order}`))?.parts ?? {};
      if (parts[w.payout.id]?.token === token) counted.push(order);
    }
    expect(counted).toEqual([w.o1, w.other]);
  });

  test('TC-161-22: 銀行に断られたら、お金を戻し、承認し直したあとで、別の依頼として送る', async () => {
    const w = await world();
    await w.run();
    w.company.results.set(`payout-${w.payout.id}-1`, 'failed');
    w.nextDay();
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2 });
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(w.company.transfers.map(({ isTakenBack }) => isTakenBack)).toEqual([true, false]);

    // 2回目が届いたなら、1回目が断られていたことを理由に、もう一度は送らない。
    w.company.results.set(`payout-${w.payout.id}-2`, 'paid');
    w.nextDay();
    w.payout.attempt = 3;
    w.sign(w.payout, { orders: 2 });
    const why = '前の振込のお金が、まだ戻っていない';
    expect(await w.run()).toMatchObject({ sent: [], held: [{ why }] });
    expect(w.company.transfers).toHaveLength(2);
    // 2回目も断られていれば、送る。
    w.company.results.set(`payout-${w.payout.id}-2`, 'failed');
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(w.company.transfers.filter(({ isTakenBack }) => !isTakenBack)).toHaveLength(1);
  });

  test('TC-161-23: 送る直前に口座が使えなくなったら、移したお金を戻して、失敗にする', async () => {
    const w = await world();
    const send = w.company.send.bind(w.company);
    vi.spyOn(w.company, 'send').mockImplementationOnce(async (input) => {
      await send(input);
      throw new BankGoneError();
    });
    expect(await w.run()).toMatchObject({ sent: [], held: [{ why: '振込先の口座が使えない' }] });
    expect(w.company.transfers).toMatchObject([{ isTakenBack: true }]);
    expect(w.news.payouts).toMatchObject([{ note: 'bank', fails: true }]);
  });

  test('TC-161-24: 前の送金と中身が違うと会社が答えたら、すべて止める', async () => {
    const w = await world();
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new TransferMismatchError());
    expect(await w.run()).toMatchObject({ sent: [], stopped: [expect.any(String)] });
    expect(await w.book.stop.get()).toMatchObject({ isTold: true });
  });
});

describe('会社の口座の動き', () => {
  test('TC-161-43: 同じ注文の番号の支払いが2つあるか、形の違う支払いがあれば、売上に入れずに止める', async () => {
    const w = await world();
    const sale = { type: 'sale' as const, order: w.o1, developer: DEV, fee: 0 };
    w.company.move(90_000, { ...sale, paymentId: 'pi_again' });
    w.company.move(1, { type: 'odd', why: '形の違う支払い: pi_odd', paymentId: 'pi_odd' });
    const why = ['同じ注文の支払いが2つある: pi_again', '形の違う支払い: pi_odd'];
    expect(await w.run()).toMatchObject({ sent: [], stopped: why });
    expect((await w.book.payment.get('pi_again'))?.sale).toBeUndefined();
    expect((await w.book.bad.list()).size).toBe(2);
    expect(await w.book.payment.idOf(w.o1)).toBe(`pi_${w.o1}`);
    // 調べ終えて停止を消したあと、同じ支払いでは、もう止めない。
    await w.store.put(['state', 'stop', null]);
    expect(await w.run()).toMatchObject({ sent: [w.payout.id], stopped: [] });
  });

  test('TC-161-44: 返金した注文を、同じ回の振込に入れても、返したものとして数える。一覧に出るのが遅れても同じ', async () => {
    for (const lag of [0, DAY / 2]) {
      const w = await world();
      w.company.lag = lag;
      // 承認のない損が、あと3,999円で上限になる。
      const loss = { at: TODAY.getTime() - DAY, unsigned: 16_001, all: 16_001 };
      await w.store.put(['loss:2027-02', 'before', loss]);
      w.work.refunds.push(w.ask(w.o1));
      expect(await w.run()).toMatchObject({ refunded: [w.o1], sent: [] });
      expect(w.news.payouts).toMatchObject([{ note: 'shortage' }]);
    }
  });

  test('TC-161-45: 控えにある依頼と、番号、相手、額のどれかが違う送金か、同じ依頼の2つ目の送金があれば止める', async () => {
    const key = (w: { payout: { id: string } }) => `payout-${w.payout.id}-1`;
    const account = `acct_${DEV}`;
    type Moved = { amount?: number; account?: string; key?: string | null };
    for (const more of [{}, { amount: -7_999 }, { account: 'acct_x' }, { key: null }] as Moved[]) {
      const w = await world();
      await w.run();
      const { amount = -8_000, ...rest } = more;
      const transfer = { type: 'transfer' as const, transferId: 'tr_x', payoutId: w.payout.id };
      w.company.move(amount, { ...transfer, key: key(w), account, ...rest });
      expect((await w.run()).stopped).toEqual(['記録にない送金: tr_x']);
    }
  });

  test('TC-161-46: 会社にはあるのに台帳にない売上、新しい申し立て、ほかの出金は、止めずに1回だけ知らせる', async () => {
    const w = await world();
    const forgotten = w.newId();
    w.company.pay(forgotten, { developer: DEV, paidAt: LAST_MONTH });
    w.company.change(w.other, { dispute: 'open' });
    w.company.move(-10_000, { type: 'other', name: 'payout' });
    expect(await w.run()).toMatchObject({ stopped: [], sent: [w.payout.id] });
    const letter = w.mails.find(({ subject }) => subject.includes('見てほしいもの'))?.text;
    expect(letter).toContain(`会社にはあるのに、台帳にない支払い: 注文 ${forgotten}`);
    expect(letter).toContain(`新しい申し立て: 注文 ${w.other}`);
    expect(letter).toContain('そのほかのお金の動き: payout 1件');
    w.subjects();
    w.nextDay();
    await w.run();
    expect(w.subjects()).toEqual([]);
  });
});

describe('1件ごとのつまずき', () => {
  /** もう1人の開発者への振込を足す。 */
  const withOther = async (w: Awaited<ReturnType<typeof world>>) => {
    const developerId = OTHER;
    const [order, id] = [w.newId(), w.newId()];
    w.company.pay(order, { developer: developerId, captured: 10_000, paidAt: LAST_MONTH });
    const payout = { id, developerId, attempt: 1, amount: 8_000, fee: 0, signed: null };
    w.work.rows.push(w.row(order, 'sale', 10_000, id));
    w.work.payouts.push(payout);
    const account = `acct_${developerId}`;
    const payee = { account, bankId: 'ba_1', mail: w.company.mail(account), amount: 0 };
    await w.book.payee.put(developerId, payee);
    w.sign(payout);
    return payout;
  };

  test('TC-161-47: 1人への振込でつまずいても、ほかの人へは送る', async () => {
    const w = await world();
    const other = await withOther(w);
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    expect(await w.run()).toMatchObject({ sent: [other.id], held: [{ payoutId: w.payout.id }] });
  });

  test('TC-161-48: 送りかけのまま送れなくなった振込は、移したお金を戻し、承認し直せば送れる', async () => {
    const w = await world();
    const send = w.company.send.bind(w.company);
    vi.spyOn(w.company, 'send').mockImplementationOnce(async (input) => {
      await send(input);
      throw new Error('返事がない');
    });
    vi.spyOn(w.company, 'resultOf').mockResolvedValueOnce(null);
    await expect(w.run()).rejects.toThrow('返事がない');
    // 途中でつまずいても、照合した結果は画面に出る。
    expect(w.news.payouts).toEqual([]);
    // 次の日までに、開発者が口座を替えた。
    w.company.getPayee = (account) =>
      Promise.resolve({
        ...{ bank: { id: 'ba_2', holder: account, last4: '1234' }, email: w.company.mail(account) },
      });
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [] });
    expect(w.news.payouts).toMatchObject([{ note: 'bank', fails: true }]);
    expect(w.company.transfers).toMatchObject([{ isTakenBack: true }]);
    // 承認し直すと、知らせて1日待ってから、別の依頼として送る。
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2, bankId: 'ba_2' });
    for (let day = 0; day < 2; day += 1) {
      w.nextDay();
      await w.run();
    }
    expect(w.company.transfers.map(({ isTakenBack }) => isTakenBack)).toEqual([true, false]);
  });

  test('TC-161-49: お金を戻したあと、結果を書く前に落ちても、もう一度承認すれば送れる', async () => {
    const w = await world();
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    const writeRun = () => Promise.reject(new Error('crash'));
    await expect(w.run({ writeRun })).rejects.toThrow('crash');
    w.nextDay();
    await w.run();
    expect(w.news.payouts).toMatchObject([{ note: 'bank', fails: true }]);
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2 });
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
  });

  test('TC-161-50: 残高が足りなければ、残りの返金も振込も、次の日に回す', async () => {
    for (const short of ['refused', 'pending'] as const) {
      const w = await world();
      w.company.short = short;
      w.work.refunds.push(w.ask(w.other), w.ask(w.o2));
      const refunded = short === 'pending' ? [w.other] : [];
      expect(await w.run()).toMatchObject({ refunded, sent: [], stopped: [] });
      expect(w.company.transfers).toEqual([]);
      expect(w.subjects().join()).toContain('残高が足りず、返金を');
      // 残高が戻れば、続きから動く。1つの注文を2回は返さない。
      w.company.short = null;
      if (short === 'pending') w.company.change(w.other, { refunded: 5_000 });
      w.nextDay();
      expect(await w.run()).toMatchObject({ refunded: expect.arrayContaining([w.o2]) as string[] });
      expect(w.company.refunds.map(({ order }) => order).toSorted()).toEqual(
        [w.other, w.o2].toSorted(),
      );
    }
    const w = await world();
    w.company.short = 'refused';
    expect(await w.run()).toMatchObject({ sent: [], held: [{ why: '会社の残高が足りない' }] });
    w.company.short = null;
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
  });

  test('TC-161-51: 知らせ先が替わったら、前の知らせ先にも送ってから1日待つ', async () => {
    const w = await world();
    w.company.mail = () => 'new@example.com';
    expect(await w.run()).toMatchObject({ sent: [] });
    const old = `acct_${DEV}@example.com`;
    expect(w.mails.map(({ to }) => to)).toEqual(['ops@pay.test', old, 'new@example.com']);
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(await w.book.payee.get(DEV)).toMatchObject({ mail: 'new@example.com' });
  });

  /** 1件1万円の注文を9つまとめた、7万2,000円の振込。全額が返金されているので、送れば全部が損になる。 */
  const lossy = async (w: World, developer: string) => {
    const orders = Array.from({ length: 9 }, () => w.newId());
    for (const order of orders) {
      w.company.pay(order, { developer, captured: 10_000, paidAt: LAST_MONTH });
      w.company.change(order, { refunded: 10_000 });
    }
    const payout = { ...w.payout, id: w.newId(), developerId: developer, amount: 72_000 };
    w.work.payouts.push(payout);
    for (const order of orders)
      w.work.rows.push(
        w.row(order, 'sale', 10_000, payout.id),
        w.row(order, 'refund', -10_000, null),
      );
    w.sign(payout, { orders: 9, shortage: 72_000 });
    const account = `acct_${developer}`;
    const payee = { account, bankId: 'ba_1', mail: w.company.mail(account), amount: 0 };
    await w.book.payee.put(developer, payee);
    return payout;
  };
  /** まだ戻していない送金の合計。 */
  const paidOut = ({ company }: World) =>
    company.transfers.reduce((all, one) => all + (one.isTakenBack ? 0 : one.amount), 0);
  const alone = async () => {
    const w = await world();
    w.work.payouts.splice(0);
    w.work.rows.splice(0);
    return w;
  };

  test('TC-161-59: 銀行に断られた振込を送り直すときも、増える損を全部数える', async () => {
    const w = await alone();
    const [payout, other] = [await lossy(w, DEV), await lossy(w, OTHER)];
    w.work.payouts = [payout];
    expect(await w.run()).toMatchObject({ sent: [payout.id] });
    w.company.results.set(requestKey(payout), 'failed');
    w.nextDay();
    // 次の日の回で、お金を戻す。前の回の損も、30日たつまでは残して数える。
    payout.attempt = 2;
    w.sign(payout, { orders: 9, shortage: 72_000 });
    w.work.payouts.push(other);
    expect(await w.run()).toMatchObject({ sent: [], stopped: [] });
    expect(paidOut(w)).toBe(0);
    // 前の回の損を数えなくなっても、送り直す分は、初めて送るときと同じに数える。
    w.company.now += 40 * DAY;
    expect((await w.run()).sent).toHaveLength(1);
    expect(paidOut(w)).toBe(72_000);
  });

  test('TC-161-60: 送りかけのまま30日を過ぎても、続きを送るときに損を数え直す', async () => {
    const w = await alone();
    const [payout, other] = [await lossy(w, DEV), await lossy(w, OTHER)];
    w.work.payouts = [payout];
    w.company.short = 'refused';
    expect(await w.run()).toMatchObject({ sent: [] });
    w.company.short = null;
    w.company.now += 40 * DAY;
    w.work.payouts.push(other);
    expect(await w.run()).toMatchObject({ sent: [payout.id], held: [{ payoutId: other.id }] });
    // ちょうど30日後の回では、まだ前の損を数える。
    w.company.now += 30 * DAY;
    expect(await w.run()).toMatchObject({ sent: [] });
    w.company.now += 2 * DAY;
    expect(await w.run()).toMatchObject({ sent: [other.id] });
  });

  test('TC-161-61: 送りかけのお金を戻すときに食い違いが見つかれば、その回から、だれにも送らない', async () => {
    const w = await world();
    await withOther(w);
    const payouts = w.work.payouts.splice(1);
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new Error('返事がない'));
    await expect(w.run()).rejects.toThrow('返事がない');
    w.nextDay();
    w.payout.signed = null;
    w.work.payouts.push(...payouts);
    vi.spyOn(w.company, 'takeBack').mockRejectedValue(new TransferMismatchError());
    const { stopped, sent } = await w.run();
    expect(stopped).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(w.subjects()).toContain('【至急】すべての振込を止めました');
  });

  test('TC-161-62: 1人のアカウントを見られなくなっても、ほかの人への返金と振込は進む', async () => {
    const w = await world();
    const other = await withOther(w);
    w.work.payouts = [w.payout];
    await w.run();
    w.work.payouts.push(other);
    w.work.refunds.push(w.ask(w.other));
    const resultOf = vi.spyOn(w.company, 'resultOf').mockRejectedValue(new BankGoneError());
    w.nextDay();
    w.subjects();
    expect(await w.run()).toMatchObject({ sent: [other.id], refunded: [w.other] });
    expect(w.mails.map(({ text }) => text).join()).toContain('銀行での結果が分からない');
    // 送りかけなら、分かるまでは、続きも送らず、戻しもしない。
    resultOf.mockRestore();
    const v = await world();
    v.company.short = 'refused';
    await v.run();
    v.company.short = null;
    vi.spyOn(v.company, 'resultOf').mockRejectedValueOnce(new BankGoneError());
    const takeBack = vi.spyOn(v.company, 'takeBack');
    v.nextDay();
    expect(await v.run()).toMatchObject({ sent: [], held: [{ why: '銀行での結果が分からない' }] });
    expect(takeBack).not.toHaveBeenCalled();
    v.nextDay();
    expect(await v.run()).toMatchObject({ sent: [v.payout.id] });
  });

  test('TC-161-63: 断られたお金を戻せない日が何日続いても、戻し終えるまで試し、それまでは送り直さない', async () => {
    const w = await world();
    await w.run();
    w.company.results.set(requestKey(w.payout), 'failed');
    const takeBack = vi.spyOn(w.company, 'takeBack').mockRejectedValue(new Error('残高がない'));
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2 });
    for (let day = 0; day < 40; day += 1) {
      w.nextDay();
      expect(await w.run()).toMatchObject({ sent: [], stopped: [] });
    }
    expect(takeBack).toHaveBeenCalledTimes(40);
    expect(w.news.payouts).toMatchObject([{ note: 'returning' }]);
    takeBack.mockRestore();
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(paidOut(w)).toBe(8_000);
  });

  test('TC-161-64: 残高が足りず済んでいない返金が1つでもあれば、依頼が取り下げられても、だれにも振り込まない', async () => {
    const w = await alone();
    const [payout, other] = [await lossy(w, DEV), await lossy(w, OTHER)];
    const asked = w.newId();
    w.company.pay(asked, { developer: DEV, captured: 10_000, paidAt: LAST_MONTH });
    w.work.rows.push(w.row(asked, 'sale', 10_000, null));
    w.work.payouts = [];
    w.company.short = 'pending';
    w.work.refunds = [w.ask(asked)];
    expect(await w.run()).toMatchObject({ refunded: [asked] });
    w.company.short = null;
    w.work.payouts = [payout, other];
    w.subjects();
    for (const refunds of [w.work.refunds, []]) {
      w.work.refunds = refunds;
      w.nextDay();
      const why = 'まだ済んでいない返金がある';
      expect(await w.run()).toMatchObject({ refunded: [], sent: [], held: [{ why }, { why }] });
      expect(w.subjects()).toEqual(['振込の確認で、見てほしいもの']);
    }
    // 何日たっても、その損を数え続ける。
    w.company.now += 40 * DAY;
    await w.run();
    expect(await w.book.asked.get()).toMatchObject({ [`pi_${asked}`]: { all: 360 } });
    // お金が動けば、損をその日から数え直して、振込を続ける。
    w.company.change(asked, { refunded: 10_000 });
    expect((await w.run()).sent).toHaveLength(1);
    expect(await w.book.asked.get()).toEqual({});
    const since = (days: number) =>
      w.book.refund.since(new Date(w.company.now - days * DAY), new Date(w.company.now));
    expect(await since(1)).toMatchObject([{ order: asked, all: 360 }]);
  });

  test('TC-161-72: 頼んだ返金が失敗したか、頼む前に落ちていれば、もう一度頼めて、振込も続く', async () => {
    const w = await world();
    w.company.short = 'pending';
    w.work.refunds = [w.ask(w.other)];
    await w.run();
    w.company.short = null;
    // 会社の側で、返金が失敗した。
    w.company.pending.clear();
    w.nextDay();
    vi.spyOn(w.company, 'refund').mockRejectedValueOnce(new Error('返事がない'));
    await expect(w.run()).rejects.toThrow('返事がない');
    expect(w.mails.map(({ text }) => text).join()).toContain('頼んだのに済まなかった返金');
    w.nextDay();
    expect(await w.run()).toMatchObject({ refunded: [w.other], sent: [w.payout.id] });
    expect(w.company.of(w.other).refunded).toBe(5_000);
  });

  test('TC-161-65: 待っても進まない振込は、毎回メールで知らせる', async () => {
    const w = await world();
    w.payout.amount = 8_001;
    w.sign(w.payout, { orders: 2 });
    for (let day = 0; day < 2; day += 1) {
      expect(await w.run()).toMatchObject({ sent: [] });
      expect(w.news.payouts).toMatchObject([{ note: 'amount' }]);
      expect(
        w.mails
          .splice(0)
          .map(({ text }) => text)
          .join(),
      ).toContain('待っても進まない振込');
      w.nextDay();
    }
    // 上限に届いて待つだけの振込は、いずれ進むので知らせない。1つだけで上限を超える振込は、進まない。
    const v = await alone();
    const [payout, later] = [await lossy(v, DEV), await lossy(v, OTHER)];
    const limits = { ...LIMITS, loss: 71_999 };
    await v.run();
    expect(v.news.payouts).toMatchObject([{ payoutId: later.id, note: 'limit' }, {}]);
    expect(
      v.mails
        .splice(0)
        .map(({ text }) => text)
        .join(),
    ).not.toContain('待っても');
    v.nextDay();
    v.work.payouts = [later];
    await v.run({ limits });
    expect(v.subjects()).toEqual(['振込の確認で、見てほしいもの']);
    expect(payout.id).not.toBe(later.id);
  });

  test('TC-161-66: 直せない行が台帳に残っても、AWS の管理者がその注文を外せば、ほかの振込を再開できる', async () => {
    const w = await world();
    w.work.rows.push(w.row(w.other, 'sale', 1, null));
    expect((await w.run()).stopped).toEqual([`会社の記録と合わない売上: 注文 ${w.other}`]);
    await w.store.put(['skip', w.other, { why: 'にせの行', at: '2027-02-28' }]);
    // 停止の記録は、管理者が消す。プログラムからは消せないので、ここでは新しい控えに写す。
    const store = {
      ...w.store,
      get: (group: string, id: string) =>
        group === 'state' && id === 'stop' ? Promise.resolve(null) : w.store.get(group, id),
    };
    w.nextDay();
    w.subjects();
    expect(await w.run({ book: openBook(store) })).toMatchObject({
      stopped: [],
      sent: [w.payout.id],
    });
    expect(w.mails.map(({ text }) => text).join()).toContain(
      `照合から外してある注文: 注文 ${w.other}`,
    );
  });

  test('TC-161-67: 止めるわけがどれだけ多くても、停止の記録を残せる', async () => {
    const w = await world();
    for (let i = 0; i < 6_000; i += 1) w.work.rows.push(w.row(w.newId(), 'sale', 1, w.payout.id));
    await w.run();
    const stop = await w.book.stop.get();
    expect(stop?.why).toHaveLength(2_001);
    expect(stop?.why.at(-1)).toBe('ほか4000件');
  });

  /** 振込 b が払った注文を、あとの振込 c が差し引く。c には、ほかの売上も入っている。 */
  const offset = async () => {
    const w = await alone();
    const make = (count: number) =>
      Array.from({ length: count }, () => {
        const order = w.newId();
        w.company.pay(order, { developer: DEV, paidAt: LAST_MONTH });
        return order;
      });
    const [paid, more] = [make(12), make(14)];
    const b = { ...w.payout, id: w.newId(), amount: 48_000 };
    const c = { ...w.payout, id: w.newId(), amount: 8_000 };
    w.work.rows.push(
      ...paid.map((order) => w.row(order, 'sale', 5_000, b.id)),
      ...more.map((order) => w.row(order, 'sale', 5_000, c.id)),
      ...paid.map((order) => w.row(order, 'refund', -5_000, c.id)),
    );
    w.sign(b, { orders: 12 });
    w.sign(c, { orders: 14, previous: 48_000 });
    w.work.payouts = [b];
    expect(await w.run()).toMatchObject({ sent: [b.id] });
    w.nextDay();
    w.work.payouts = [c];
    return { ...w, paid, b, c };
  };

  test('TC-161-73: 前の返金を差し引いた振込があっても、差し引いていないものとして、増える損を数える', async () => {
    for (const how of ['断られて戻った', '送金を断られた', '送りかけ', '届いた'] as const) {
      const { paid, c, ...w } = await offset();
      const send = vi.spyOn(w.company, 'send');
      if (how === '送りかけ') send.mockRejectedValue(new BalanceShortError());
      if (how === '送金を断られた') send.mockRejectedValue(new BankGoneError());
      const isSent = how === '断られて戻った' || how === '届いた';
      expect((await w.run()).sent).toEqual(isSent ? [c.id] : []);
      if (how === '断られて戻った') w.company.results.set(requestKey(c), 'failed');
      w.nextDay();
      w.work.refunds = paid.slice(0, 2).map((order) => w.ask(order));
      await w.run();
      const records = await w.book.refund.since(
        new Date(w.company.now - 1),
        new Date(w.company.now),
      );
      // 届いていても、その振込に入れた売上が返金されることもあるので、数える。
      expect(records, how).toMatchObject([{ unsigned: 4_000 }, { unsigned: 4_000 }]);
    }
  });

  test('TC-161-74: 差し引いた振込が戻ったあとでは、差し引かれた側を送り直すときも、増える損を数える', async () => {
    const { paid, b, c, ...w } = await offset();
    await w.run();
    w.company.results.set(requestKey(c), 'failed');
    w.company.results.set(requestKey(b), 'failed');
    w.nextDay();
    w.work.payouts = [];
    await w.run();
    for (const order of paid) w.company.change(order, { refunded: 5_000 });
    w.company.now += 40 * DAY;
    b.attempt = 2;
    w.work.payouts = [b];
    w.sign(b, { orders: 12 });
    // 足りない額が、署名する文に出る。
    await w.run();
    expect(w.news.payouts).toMatchObject([{ note: 'shortage', expected: { shortage: 48_000 } }]);
    w.sign(b, { orders: 12, shortage: 48_000 });
    expect(await w.run()).toMatchObject({ sent: [b.id] });
    const [loss] = await w.book.loss.since(new Date(w.company.now - 1), new Date(w.company.now));
    expect(loss).toMatchObject({ all: 48_000 });
  });

  test('TC-161-75: 送金が戻った動きを読んでから、送り直す。一部だけの戻りや、控えにない送金の戻りは止める', async () => {
    const w = await world();
    await w.run();
    w.company.results.set(requestKey(w.payout), 'failed');
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2 });
    // 戻すように頼んだが、まだ一覧に出ない。
    const listMoney = w.company.listMoney;
    w.company.listMoney = async (since) =>
      (await listMoney(since)).filter(({ type }) => type !== 'back');
    w.nextDay();
    expect(await w.run()).toMatchObject({
      sent: [],
      held: [{ why: '前の振込のお金が、まだ戻っていない' }],
    });
    w.company.listMoney = listMoney;
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id], stopped: [] });

    const [sent] = w.company.transfers.slice(-1);
    const back = (amount: number, transferId = sent?.id ?? '') =>
      w.company.move(amount, { type: 'back', transferId });
    w.nextDay();
    back(1);
    expect((await w.run()).stopped).toEqual([`一部だけ戻った送金: ${sent?.id ?? ''}`]);
    const v = await world();
    v.company.move(5_000, { type: 'back', transferId: 'tr_x' });
    expect((await v.run()).stopped).toEqual(['記録にない送金が戻った: tr_x']);
  });

  test('TC-161-76: 送っていないと確かめたあとで送金が見つかれば、すべての振込を止めて、そのお金を戻す', async () => {
    const w = await world();
    w.company.change(w.o1, { refunded: 5_000 });
    w.work.rows.push(w.row(w.o1, 'refund', -5_000, null));
    w.sign(w.payout, { orders: 2, shortage: 4_000 });
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    await w.run();
    expect(await w.book.sent.get(w.payout.id)).toMatchObject({ state: 'returned' });
    const losses = async () =>
      (await w.book.loss.since(new Date(0), new Date(w.company.now))).at(-1)?.all;
    expect(await losses()).toBe(0);
    // 断られたはずの送金が、あとから出てきた。
    const { id: payoutId, amount } = w.payout;
    const key = requestKey(w.payout);
    const account = `acct_${DEV}`;
    const late = { key, payoutId, account, bankId: 'ba_1', amount, currency: 'JPY' as const };
    w.nextDay();
    await w.company.send(late);
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2, shortage: 4_000 });
    // 止めたことを書くところで落ちても、次の回に、もう一度気づく。
    const store = {
      ...w.store,
      put: (...entries: Parameters<BookStore['put']>) =>
        entries.some(([, name]) => name === 'stop')
          ? Promise.reject(new Error('crash'))
          : w.store.put(...entries),
    };
    await expect(w.run({ book: openBook(store) })).rejects.toThrow('crash');
    expect(await w.run()).toMatchObject({ sent: [], stopped: [`記録にない送金: tr_${key}`] });
    w.nextDay();
    // なかったことにした損も、見つけた日から数え直す。
    expect(await losses()).toBe(4_000);
    expect(await w.run()).toMatchObject({ sent: [] });
    expect(paidOut(w)).toBe(0);
    expect(await w.book.sent.get(payoutId)).toMatchObject({ state: 'returned' });
    expect(await losses()).toBe(4_000);

    // 回、額、口座のどれかが控えと違えば、止めるだけで、戻さない。
    for (const more of [{ amount: 7_999 }, { account: 'acct_x' }, { key: `${key}9` }]) {
      const v = await world();
      vi.spyOn(v.company, 'send').mockRejectedValueOnce(new BankGoneError());
      await v.run();
      v.nextDay();
      const other = { ...late, key: requestKey(v.payout), payoutId: v.payout.id, ...more };
      await v.company.send(other);
      expect((await v.run()).stopped).toEqual([`記録にない送金: tr_${other.key}`]);
      v.nextDay();
      await v.run();
      expect(v.company.transfers).toMatchObject([{ isTakenBack: false }]);
    }
  });

  /** 開発者の、1月の売上。 */
  const sales = (w: Awaited<ReturnType<typeof alone>>, developer: string, count: number) =>
    Array.from({ length: count }, () => {
      const order = w.newId();
      w.company.pay(order, { developer, captured: 5_000, paidAt: LAST_MONTH });
      return order;
    });
  /** 売上と、差し引く注文から、1つの振込を頼む。 */
  const request = (
    w: Awaited<ReturnType<typeof alone>>,
    developerId: string,
    paid: string[],
    less: string[] = [],
  ): ApprovedPayout => {
    const amount = (paid.length - less.length) * 4_000;
    const one = { ...{ id: w.newId(), developerId, attempt: 1, amount }, fee: 0, signed: null };
    w.work.rows.push(
      ...paid.map((order) => w.row(order, 'sale', 5_000, one.id)),
      ...less.map((order) => w.row(order, 'refund', -5_000, one.id)),
    );
    return one;
  };
  /** 画面に出た数のとおりに、何にでも署名して、送れるまで動かす。 */
  const sendAll = async (w: Awaited<ReturnType<typeof alone>>, payouts: ApprovedPayout[]) => {
    w.work.payouts = [...payouts];
    for (const payout of payouts) w.sign(payout);
    for (let i = 0; i < 3 && w.work.payouts.length > 0; i += 1) {
      const { sent } = await w.run();
      w.work.payouts = w.work.payouts.filter(({ id }) => !sent.includes(id));
      for (const payout of w.work.payouts) {
        const news = w.news.payouts.find(({ payoutId }) => payoutId === payout.id);
        if (news?.expected) w.sign(payout, news.expected);
      }
    }
    const rest = w.work.payouts.splice(0).map(({ id }) => id);
    return payouts.filter(({ id }) => !rest.includes(id));
  };

  test('TC-161-77: ほかの振込で差し引いた注文があっても、払いすぎは、どの30日でも上限より多く増えない', async () => {
    // 返金が続いたとき。
    const w = await alone();
    const [paid, more] = [sales(w, DEV, 12), sales(w, DEV, 14)];
    const [b, c] = [request(w, DEV, paid), request(w, DEV, more, paid)];
    expect(await sendAll(w, [b])).toEqual([b]);
    w.nextDay();
    expect(await sendAll(w, [c])).toEqual([c]);
    const lost = [overpaid(w, DEV)];
    for (const list of [more, paid]) {
      w.work.refunds = list.map((order) => w.ask(order));
      for (let day = 0; day < 150 && w.work.refunds.length > 0; day += 1) {
        w.nextDay();
        const { refunded } = await w.run();
        w.work.refunds = w.work.refunds.filter(({ order }) => !refunded.includes(order));
        w.work.rows.push(...refunded.map((order) => w.row(order, 'refund', -5_000, null)));
        lost.push(overpaid(w, DEV));
      }
      expect(w.work.refunds).toEqual([]);
    }
    const grown = lost.map((one, i) => one - Math.min(...lost.slice(Math.max(0, i - 30), i + 1)));
    expect(Math.max(...lost)).toBeGreaterThan(LIMITS.unsignedLoss);
    expect(Math.max(...grown)).toBeLessThanOrEqual(LIMITS.unsignedLoss);

    // 送り直しが重なったとき。
    const v = await alone();
    const [first, second, theirs] = [sales(v, DEV, 18), sales(v, DEV, 20), sales(v, OTHER, 18)];
    const account = `acct_${OTHER}`;
    const known = { account, bankId: 'ba_1', mail: v.company.mail(account), amount: 0 };
    await v.book.payee.put(OTHER, known);
    const back = request(v, DEV, first);
    await sendAll(v, [back]);
    v.company.results.set(requestKey(back), 'failed');
    v.nextDay();
    await v.run();
    for (const order of first) v.company.change(order, { refunded: 5_000 });
    v.company.now += 40 * DAY;
    const less = request(v, DEV, second, first);
    expect(await sendAll(v, [less])).toEqual([less]);
    for (const order of [...second.slice(2), ...theirs])
      v.company.change(order, { refunded: 5_000 });
    v.work.rows.push(
      ...[...second.slice(2), ...theirs].map((order) => v.row(order, 'refund', -5_000, null)),
    );
    v.company.now += 40 * DAY;
    const total = () => overpaid(v, DEV) + overpaid(v, OTHER);
    const before = total();
    back.attempt = 2;
    expect(await sendAll(v, [request(v, OTHER, theirs), back])).toHaveLength(1);
    expect(total() - before).toBeLessThanOrEqual(LIMITS.loss);
  });

  test('TC-161-78: 戻った動きを読むまでは送り直さず、返金が1つでも済んでいなければ振り込まない', async () => {
    const w = await world();
    for (let day = 0; day < 3; day += 1, w.nextDay()) await w.run();
    // 送金の動きを読み終えたあとで、銀行に断られた。戻った動きは、まだ一覧に出ない。
    w.company.results.set(requestKey(w.payout), 'failed');
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2 });
    const { listMoney } = w.company;
    w.company.listMoney = async (since) =>
      (await listMoney(since)).filter(({ type }) => type !== 'back');
    expect(await w.run()).toMatchObject({ sent: [], stopped: [] });
    w.company.listMoney = listMoney;
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });

    // 済んでいない返金が残る日に、別の返金だけが済んだ。
    const v = await world();
    v.work.refunds = [v.ask(v.o2)];
    v.company.short = 'pending';
    await v.run();
    v.company.short = null;
    v.work.refunds = [v.ask(v.other)];
    v.nextDay();
    expect(await v.run()).toMatchObject({ refunded: [v.other], sent: [] });
  });

  test('TC-161-79: 送らなかった依頼の損は消し、済んでいない返金の損は、何日たっても数える', async () => {
    const w = await world();
    w.company.change(w.o1, { refunded: 5_000 });
    w.work.rows.push(w.row(w.o1, 'refund', -5_000, null));
    w.sign(w.payout, { orders: 2, shortage: 4_000 });
    const span = () => [new Date(w.company.now - 1), new Date(w.company.now)] as const;
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    await w.run();
    expect(await w.book.loss.since(...span())).toMatchObject([{ unsigned: 0, all: 0 }]);
    w.payout.attempt = 2;
    w.sign(w.payout, { orders: 2, shortage: 4_000 });
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(await w.book.loss.since(...span())).toMatchObject([{ all: 4_000 }]);

    const v = await world();
    await v.run();
    v.work.payouts = [];
    v.company.short = 'pending';
    v.work.refunds = [v.ask(v.o1)];
    v.nextDay();
    await v.run();
    v.company.now += 40 * DAY;
    v.work.refunds = [v.ask(v.o2)];
    // 1件の損は、取り分の4,000円と、手数料の180円。
    expect(await v.run({ limits: { ...LIMITS, loss: 8_359 } })).toMatchObject({ refunded: [] });
    expect(v.news.refunds).toMatchObject([{ type: 'wait', wait: { why: 'by_hand' } }]);
  });

  test('TC-161-80: 済んでいない返金があっても、止めたときは、送りかけのお金を開発者の残高に残さない', async () => {
    const w = await world();
    // 残高へ移したあと、銀行への振込を頼む前に落ちた。
    const send = w.company.send.bind(w.company);
    vi.spyOn(w.company, 'send').mockImplementationOnce(async (input) => {
      await send(input);
      throw new Error('crash');
    });
    vi.spyOn(w.company, 'resultOf').mockResolvedValue(null);
    await expect(w.run()).rejects.toThrow('crash');
    w.company.short = 'pending';
    w.work.refunds = [w.ask(w.other)];
    w.nextDay();
    await w.run();
    // 返金を待つだけなら、続きから送れるように残す。
    expect(paidOut(w)).toBe(8_000);
    w.work.rows.push(w.row(w.newId(), 'sale', 5_000, w.payout.id));
    w.nextDay();
    expect((await w.run()).stopped).toHaveLength(1);
    expect(paidOut(w)).toBe(0);
  });

  test('TC-161-81: 待っていた返金が動いたら、その支払いに別の失敗した返金があっても、損をその日から数える', async () => {
    const w = await world();
    await w.run();
    w.work.payouts = [];
    w.company.short = 'pending';
    w.work.refunds = [w.ask(w.o1)];
    w.nextDay();
    await w.run();
    // 待っていた分は動いたが、一部は、ほかの返金の失敗で戻ってきた。
    w.company.short = null;
    w.company.pending.clear();
    w.company.change(w.o1, { refunded: 4_000 });
    w.work.refunds = [];
    w.company.now += 40 * DAY;
    await w.run();
    const found = await w.book.refund.since(new Date(w.company.now - 1), new Date(w.company.now));
    expect(found).toMatchObject([{ order: w.o1, unsigned: 4_000 }]);
  });

  test('TC-161-84: 残高へ移したあとの再開では、もう見つけた送金を、会社に伝える', async () => {
    const w = await world();
    const send = w.company.send.bind(w.company);
    const spy = vi.spyOn(w.company, 'send').mockImplementationOnce(async (input) => {
      await send(input);
      throw new Error('crash');
    });
    vi.spyOn(w.company, 'resultOf').mockResolvedValue(null);
    await expect(w.run()).rejects.toThrow('crash');
    w.nextDay();
    expect(await w.run()).toMatchObject({ sent: [w.payout.id] });
    expect(spy.mock.calls.map(([{ isMoved }]) => isMoved)).toEqual([false, true]);
  });

  test('TC-161-85: 引く分の振込と、間違いで戻す分の振込を一緒に承認しても、順に送れる', async () => {
    const w = await alone();
    const [old, second, third] = [sales(w, DEV, 2), sales(w, DEV, 3), sales(w, DEV, 1)];
    const [order = ''] = old;
    expect(await sendAll(w, [request(w, DEV, old)])).toHaveLength(1);
    w.company.change(order, { refunded: 5_000 });
    // 返金で戻らない手数料も、引いてから返す。
    const less = { ...request(w, DEV, second, [order]), amount: 7_820 };
    const back = { ...request(w, DEV, third), amount: 8_180 };
    for (const row of w.work.rows)
      if (row.payoutId === less.id && row.order === order) row.fee = 180;
    w.work.rows.push(w.row(order, 'restore', 5_000, back.id, -180));
    w.work.payouts = [back, less];
    const sent: string[] = [];
    for (let day = 0; day < 6; day += 1) {
      for (const payout of w.work.payouts) {
        const news = w.news.payouts.find(({ payoutId }) => payoutId === payout.id);
        w.sign(payout, news?.expected);
      }
      w.nextDay();
      w.subjects();
      w.mails.length = 0;
      const result = await w.run();
      expect(result.stopped).toEqual([]);
      if (sent.length === 0 && result.held.length > 0) {
        const texts = w.mails.map(({ text }) => text).join();
        expect(texts).toContain(`振込 ${back.id}。先に送るのは、振込 ${less.id}`);
        expect(w.news.payouts).toContainEqual(
          expect.objectContaining({ payoutId: back.id, note: 'earlier', after: [less.id] }),
        );
      }
      sent.push(...result.sent);
      w.work.payouts = w.work.payouts.filter(({ id }) => !sent.includes(id));
    }
    expect(sent).toEqual([less.id, back.id]);
    expect(overpaid(w, DEV)).toBe(4_000);
  });

  test('TC-161-87: 同じ注文の行が3つの振込に分かれ、最後の分だけを先に承認しても、古い順に全部送れる', async () => {
    const w = await alone();
    const [first, second, third] = [sales(w, DEV, 3), sales(w, DEV, 4), sales(w, DEV, 1)];
    const [o1 = '', o2 = ''] = first;
    w.company.change(o2, { refunded: 5_000 });
    // o1 の返金は、引いたあとで、買った人に届かず売上に戻った。
    const p1 = request(w, DEV, first);
    const p2 = request(w, DEV, second, [o1, o2]);
    const p3 = { ...request(w, DEV, third), amount: 8_000 };
    w.work.rows.push(w.row(o1, 'undo', 5_000, p3.id));
    w.work.payouts = [p3];
    w.sign(p3, { orders: 2 });
    expect(await w.run()).toMatchObject({ sent: [], stopped: [] });
    expect(w.mails.map(({ text }) => text).join()).toContain(
      `振込 ${p1.id}（まだ承認されていません。先に承認してください）`,
    );
    const sent: string[] = [];
    w.work.payouts = [p3, p2, p1];
    for (let day = 0; day < 9; day += 1, w.nextDay()) {
      for (const payout of w.work.payouts)
        w.sign(payout, w.news.payouts.find(({ payoutId }) => payoutId === payout.id)?.expected);
      const result = await w.run();
      expect(result.stopped).toEqual([]);
      sent.push(...result.sent);
      w.work.payouts = w.work.payouts.filter(({ id }) => !sent.includes(id));
    }
    expect(sent).toEqual([p1.id, p2.id, p3.id]);
  });

  test('TC-161-88: まだ始まっていない振込の行を足しても合わない注文や、ほかの開発者の行では、すべてを止める', async () => {
    for (const how of ['合わない', 'ほかの開発者', '番号がない', '始まっている'] as const) {
      const w = await world();
      const next = w.newId();
      w.work.rows.push(w.row(w.o1, 'undo', how === '合わない' ? 15_000 : 5_000, w.payout.id));
      const less = w.row(w.o1, 'undo', -5_000, how === '番号がない' ? null : next);
      w.work.rows.push(how === 'ほかの開発者' ? { ...less, developer: OTHER } : less);
      if (how === '始まっている') {
        await w.run({ readWork: () => Promise.resolve({ ...w.work, payouts: [], rows: [] }) });
        const payment = await w.book.payment.get(`pi_${w.o1}`);
        if (!payment) throw new Error('控えに支払いがない');
        const parts = { [next]: { counted: 0, fee: 0, restored: 0, token: 't' } };
        await w.book.payment.put([{ ...payment, parts }]);
        const sent = { ...sentAs(next), token: 't' };
        await w.book.sent.put(next, sent);
      }
      expect((await w.run()).stopped.length, how).toBeGreaterThan(0);
      expect(w.company.transfers).toEqual([]);
    }
  });

  test('TC-161-89: 見つかった送金を戻せない日が続いても、承認した返金は続け、毎日知らせてもう一度頼み、1回だけ戻す', async () => {
    const w = await world();
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    await w.run();
    const [key, account] = [requestKey(w.payout), `acct_${DEV}`];
    w.nextDay();
    await w.company.send({
      ...{ key, payoutId: w.payout.id, account, bankId: 'ba_1', amount: 8_000, currency: 'JPY' },
    });
    const takeBack = vi.spyOn(w.company, 'takeBack').mockRejectedValue(new Error('残高が足りない'));
    for (const order of [w.o1, w.o2, w.other]) {
      w.mails.length = 0;
      w.work.refunds = [w.ask(order)];
      await w.run();
      const [news] = w.news.refunds;
      if (news?.type === 'wait') {
        const { refunded, amount, loss } = news.wait;
        w.signRefunds([{ order, refunded, amount, loss }]);
      }
      expect(await w.run()).toMatchObject({ refunded: [order], sent: [] });
      expect(w.mails.map(({ text }) => text).join()).toContain(
        `お金を戻せていない: 振込 ${w.payout.id}`,
      );
      expect(await w.book.sent.get(w.payout.id)).toMatchObject({ state: 'returning' });
      w.nextDay();
    }
    // 停止の記録を消しても、戻せない間は、もう一度止まる。
    const cleared = openBook({
      ...w.store,
      get: (group, id) =>
        group === 'state' && id === 'stop' ? Promise.resolve(null) : w.store.get(group, id),
    });
    w.work.refunds = [];
    expect(await w.run({ book: cleared })).toMatchObject({
      sent: [],
      stopped: [`見つかった送金を戻せていない: 振込 ${w.payout.id}`],
    });
    // 戻ったのに返事がなかった日のあとも、2回は戻さない。
    takeBack.mockRestore();
    const real = w.company.takeBack.bind(w.company);
    vi.spyOn(w.company, 'takeBack').mockImplementationOnce(async (input) => {
      await real(input);
      throw new Error('返事がない');
    });
    w.nextDay();
    expect((await w.run({ book: cleared })).stopped).toHaveLength(1);
    w.nextDay();
    for (let day = 0; day < 3; day += 1, w.nextDay()) await w.run();
    expect(w.company.moves.filter(({ type }) => type === 'back')).toHaveLength(1);
    expect(await w.book.sent.get(w.payout.id)).toMatchObject({ state: 'returned' });
    expect((await w.book.stop.get())?.why).toHaveLength(1);
  });

  test('TC-161-90: 見つかった送金が、もう会社の側で戻してあれば、何日あとに読んでも、送り直せる', async () => {
    const w = await world();
    vi.spyOn(w.company, 'send').mockRejectedValueOnce(new BankGoneError());
    await w.run();
    const key = requestKey(w.payout);
    const to = { payoutId: w.payout.id, account: `acct_${DEV}` };
    await w.company.send({ ...to, key, bankId: 'ba_1', amount: 8_000, currency: 'JPY' });
    await w.company.takeBack({ key });
    w.company.now += 3 * DAY;
    expect((await w.run()).stopped).not.toEqual([]);
    expect(await w.book.sent.get(w.payout.id)).toMatchObject({ state: 'returned' });
    expect(w.company.moves.filter(({ type }) => type === 'back')).toHaveLength(1);

    // 同じ依頼の送金が2つあり、あとの分だけが戻っていても、戻すように頼む。
    const v = await world();
    vi.spyOn(v.company, 'send').mockRejectedValueOnce(new BankGoneError());
    await v.run();
    const mine = { ...to, payoutId: v.payout.id, key: requestKey(v.payout) };
    for (const transferId of ['tr_1', 'tr_2'])
      v.company.move(-8_000, { ...mine, type: 'transfer', transferId });
    v.company.move(8_000, { type: 'back', transferId: 'tr_2' });
    // 同じ回に見つかった、もう戻してある別の振込は、済んだことにする。
    const done = v.newId();
    await v.book.sent.put(done, { ...sentAs(done), state: 'returned', amount: 8_000 });
    const theirs = { ...mine, payoutId: done, key: requestKey({ id: done, attempt: 1 }) };
    v.company.move(-8_000, { ...theirs, type: 'transfer', transferId: 'tr_3' });
    v.company.move(8_000, { type: 'back', transferId: 'tr_3' });
    const takeBack = vi.spyOn(v.company, 'takeBack').mockResolvedValue(true);
    v.nextDay();
    expect((await v.run()).stopped).not.toEqual([]);
    expect(takeBack.mock.calls.map(([{ key }]) => key)).toEqual([mine.key]);
    expect(await v.book.sent.get(v.payout.id)).toMatchObject({ state: 'returning' });
    expect(await v.book.sent.get(done)).toMatchObject({ state: 'returned' });
  });
});
