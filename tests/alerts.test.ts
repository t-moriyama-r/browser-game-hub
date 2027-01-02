/** 運営への知らせのメール。 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schema } from '@game-api/db';
import { writePayoutRun, type Mailer } from '@game-api/core';
import { checkedGame } from './support/checked-game.ts';
import { by, SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';
import { forceName } from './support/rename.ts';

const { games, operatorAlerts, products } = schema;
const OPERATOR = 'ops@pay.test';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
type Mail = Parameters<Mailer['send']>[0];

const later = (ms: number) => vi.useFakeTimers({ now: Date.now() + ms, toFake: ['Date'] });
afterEach(() => void vi.useRealTimers());

/** 運営のアドレスに届いた分だけを sent に入れる。down の間は、運営のアドレスにだけ送れない。 */
function office(operatorEmail: string | null = OPERATOR) {
  const sent: Mail[] = [];
  const tried: Mail[] = [];
  const state = { down: false };
  const mailer: Mailer = {
    send: (mail) => {
      if (mail.to !== OPERATOR) return Promise.resolve();
      tried.push(mail);
      if (state.down) return Promise.reject(new Error('timeout'));
      sent.push(mail);
      return Promise.resolve();
    },
  };
  return { sent, tried, state, options: { operatorEmail, mailer } };
}

/** 2件の申し立てで、販売が自動で止まったゲーム。 */
async function stoppedGame(operatorEmail?: string | null, name?: string) {
  const { options, ...post } = office(operatorEmail);
  const t = await temporaryHarness(options);
  await t.db.delete(operatorAlerts);
  const stop = async () => {
    const { game } = await t.newGame();
    if (name) await t.db.update(games).set({ name }).where(eq(games.id, game.id));
    for (let i = 0; i < 2; i += 1) {
      const order = await t.buy(await t.newPlayer(game.id), 'stage2');
      await t.risk('payment.disputed', order.id);
    }
    // 申し立てそのものの知らせは TC-39-04 で見る。
    await t.db.delete(operatorAlerts).where(sql`${operatorAlerts.alert}->>'kind' = 'disputed'`);
    return game;
  };
  return { ...t, ...post, stop, game: await stop() };
}

describe('運営への知らせのメール', () => {
  test('TC-ALT-01: 続けて起きたことを1通にまとめて、決めたアドレスに1回だけ送る', async () => {
    const t = await stoppedGame();
    await t.stop();
    // すぐには送らず、少し待ってまとめる。
    await t.core.deliverMails();
    expect(t.sent).toEqual([]);
    later(MINUTE + 1_000);
    await Promise.all([t.core.deliverMails(), t.core.deliverMails()]);
    await t.core.deliverMails();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({
      to: OPERATOR,
      subject: '【テスト 運営】知らせが2件あります',
    });
    // 同じ名前のゲームが2本止まったことも、分かるようにする。
    expect(t.sent[0]?.text).toMatch(/の販売を、自動で止めました。.*（2件）/);
    expect(t.sent[0]?.text).toContain(`${SERVICE_URL}/ops`);
  });

  test('TC-31-01: 4つの処理を同時に動かしても、待ち合いで止まらず、どの知らせも1回だけ送る', async () => {
    const t = await stoppedGame();
    const [sample] = await t.db.select().from(operatorAlerts);
    if (!sample) throw new Error('知らせがありません');
    await t.db.delete(operatorAlerts);
    for (let round = 0; round < 30; round += 1) {
      const nextAttemptAt = new Date(Date.now() - MINUTE);
      const rows = Array.from({ length: 6 }, () => ({ alert: sample.alert, nextAttemptAt }));
      await t.db.insert(operatorAlerts).values(rows);
      await Promise.all(Array.from({ length: 4 }, () => t.core.deliverMails()));
    }
    expect(t.sent).toHaveLength(30);
    const left = await t.db.query.operatorAlerts.findMany();
    expect(left.filter(({ status }) => status === 'waiting')).toEqual([]);
  });

  test('TC-39-04: 1件目の申し立てで、反論の期限と注文の番号を、急ぎの知らせで送る', async () => {
    const { options, sent } = office();
    const t = await temporaryHarness(options);
    await t.db.delete(operatorAlerts);
    const { game } = await t.newGame();
    const [known, unknown] = [
      await t.buy(await t.newPlayer(game.id), 'stage2'),
      await t.buy(await t.newPlayer(game.id), 'stage2'),
    ];
    // 日本の時刻では、翌日の朝8時30分。
    await t.risk('payment.disputed', known.id, { respondBy: new Date('2031-03-04T23:30:00Z') });
    await t.risk('payment.disputed', unknown.id);
    await t.db
      .delete(operatorAlerts)
      .where(sql`${operatorAlerts.alert}->>'kind' = 'sales_stopped'`);
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(sent[0]?.subject).toBe('【テスト 運営】急ぎの知らせが2件あります');
    expect(sent[0]?.fromName).toBe('テスト');
    const [first, second] = sent[0]?.text.split('\n') ?? [];
    expect(first).toContain('2031/03/05 8:30までに、決済会社の画面で反論を提出してください');
    expect(first).toContain(known.id);
    expect(second).toContain('反論の期限を、決済会社の画面で確認してください');
    expect(second).toContain(unknown.id);
  });

  test('TC-260-11: 申し立てが続いて購入を止めたことを、何を止めたかと件数を書いて、急ぎで知らせる', async () => {
    const { options, sent } = office();
    const t = await temporaryHarness(options);
    await t.db.delete(operatorAlerts);
    const stopped = (target: 'newcomers' | 'purchases', reports: number) => ({
      ...{ id: randomUUID(), alert: { kind: 'service_stopped' as const, target, reports } },
    });
    await t.db.insert(operatorAlerts).values([stopped('newcomers', 2), stopped('purchases', 4)]);
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(sent[0]?.subject).toBe('【テスト 運営】急ぎの知らせが2件あります');
    expect(sent[0]?.text).toContain('今月2件になったため、初めて買う人の購入を止めています');
    expect(sent[0]?.text).toContain('今月4件になったため、すべての購入を止めています');
  });

  test('TC-103-05: 銀行から戻された振込は、急ぎで知らせる。知らせを書けなければ、届け直しで片付ける', async () => {
    const { options, sent } = office();
    const t = await temporaryHarness(options);
    const { developer, game } = await t.newGame({
      products: { big: { name: '城', price: 10_000 } },
    });
    const { developerId } = developer;
    const order = await t.buy(await t.newPlayer(game.id), 'big');
    await t.db
      .update(schema.orders)
      .set({ paidAt: new Date('2026-01-10T03:00:00Z') })
      .where(eq(schema.orders.id, order.id));
    const [payout] = await t.core.settlePayouts(new Date('2026-02-28T03:00:00Z'));
    if (!payout) throw new Error('payout was not created');
    await t.approve(payout.id, by('確認した'));
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout.id });
    await t.db.delete(operatorAlerts);

    const returned = { id: randomUUID(), type: 'payout.failed', payoutId: payout.id } as const;
    await t.ownerDb.execute(
      'alter table operator_alerts add constraint broken check (false) not valid',
    );
    try {
      await expect(t.payoutEvent(returned)).rejects.toThrow();
    } finally {
      await t.ownerDb.execute('alter table operator_alerts drop constraint broken');
    }
    // 知らせを書けなかったら、台帳も状態もそのまま。届け直されたときに、まとめて片付ける。
    const status = async () => (await t.core.listPayouts(developerId))[0]?.status;
    expect(await status()).toBe('paid');
    expect(await t.payoutEvent(returned)).toBe(true);
    expect(await status()).toBe('failed');
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe('【テスト 運営】急ぎの知らせが1件あります');
    expect(sent[0]?.text).toContain('への完了した振込8,000円が、銀行から戻されました');
  });

  test('TC-39-07: 知らせを書けなければ通知ごと失敗し、送り直されると、1回だけ知らせる', async () => {
    const { options } = office();
    const t = await temporaryHarness(options);
    await t.db.delete(operatorAlerts);
    const { game } = await t.newGame();
    const { id } = await t.buy(await t.newPlayer(game.id), 'stage2');
    const { headers, body } = t.provider.signedRiskEvent('payment.disputed', id);
    const send = () => notify(t.core, 'fake', { headers: new Headers(headers), rawBody: body });
    await t.ownerDb.execute(
      'alter table operator_alerts add constraint broken check (false) not valid',
    );
    try {
      await expect(send()).rejects.toThrow();
    } finally {
      await t.ownerDb.execute('alter table operator_alerts drop constraint broken');
    }
    const order = () => t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
    expect((await order())?.status).toBe('paid');

    // 逆に、知らせを書いたあとで記録のほうが失敗したら、知らせも残らない。
    await t.ownerDb.execute(`create function fail_late() returns trigger language plpgsql as
      $$ begin raise exception 'late'; end $$`);
    await t.ownerDb.execute(`create constraint trigger fail_late after insert on provider_events
      deferrable initially deferred for each row execute function fail_late()`);
    try {
      await expect(send()).rejects.toThrow();
    } finally {
      await t.ownerDb.execute('drop function fail_late cascade');
    }
    // 通知に失敗したことだけが知らされる。
    const kinds = async () =>
      (await t.db.select().from(operatorAlerts)).map(({ alert }) => alert.kind).sort();
    expect(await kinds()).toEqual(['webhook_failed']);
    expect(await send()).toEqual({ status: 'applied' });
    expect(await send()).toEqual({ status: 'duplicate' });
    expect((await order())?.status).toBe('disputed');
    expect(await kinds()).toEqual(['disputed', 'webhook_failed']);
  });

  test('TC-39-15: 通知が遅れ、期限を過ぎてから届いたら、出すようにとは書かない', async () => {
    const { options, sent } = office();
    const t = await temporaryHarness(options);
    await t.db.delete(operatorAlerts);
    const { game } = await t.newGame();
    const { id } = await t.buy(await t.newPlayer(game.id), 'stage2');
    await t.risk('payment.disputed', id, { respondBy: new Date(Date.now() - MINUTE) });
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(sent[0]?.text).toContain('反論の期限を過ぎています');
    expect(sent[0]?.text).not.toContain('反論を提出してください');
  });

  test('TC-ALT-02: アドレスを決めていなければ送らず、「要対応」には出る', async () => {
    const t = await stoppedGame(null);
    later(HOUR);
    await t.core.deliverMails();
    expect(t.tried).toEqual([]);
    expect(await t.db.query.operatorAlerts.findMany()).toEqual([]);
    expect(await t.core.listTodos()).toContainEqual(
      expect.objectContaining({ kind: 'sales_stopped', id: t.game.id }),
    );
  });

  test('TC-161-83: 振込の処理が1日を過ぎても動いていなければ、「要対応」に出す', async () => {
    const t = await temporaryHarness({});
    const late = async () => (await t.core.listTodos()).filter(({ kind }) => kind === 'late_run');
    const ran = (hoursAgo: number) => {
      const checkedAt = new Date(Date.now() - hoursAgo * HOUR);
      return writePayoutRun(t.db, { checkedAt, isStopped: false, news: [] });
    };
    // まだ1度も動かしていない環境では、「精算と振込」にそう出る。
    expect(await late()).toEqual([]);
    await ran(25);
    expect(await late()).toEqual([]);
    await ran(27);
    expect(await late()).toHaveLength(1);
  });

  test('TC-ALT-03: 送れなければ同じ中身で送り直し、3回だめなら「要対応」に出す。届くと消える', async () => {
    const t = await stoppedGame();
    t.state.down = true;
    const stuck = async () => (await t.core.listTodos()).filter(({ kind }) => kind === 'alerts');
    for (const wait of [2, 2, 6]) {
      expect(await stuck()).toEqual([]);
      later(wait * MINUTE);
      await t.core.deliverMails();
    }
    expect(t.tried).toHaveLength(3);
    expect(await stuck()).toMatchObject([{ kind: 'alerts', count: 1 }]);
    // 送り直しの途中に増えた分は、別の1通にする。届いたか分からない1通目の中身を変えないため。
    await t.stop();
    t.state.down = false;
    later(3 * HOUR);
    await t.core.deliverMails();
    expect(t.sent).toHaveLength(2);
    expect(new Set(t.tried.map(({ id }) => id)).size).toBe(2);
    expect(await stuck()).toEqual([]);
  });

  test('TC-ALT-10: 送り直しが何度重なっても、1回ずつしか試さない', async () => {
    const t = await stoppedGame();
    t.state.down = true;
    for (let round = 1; round <= 6; round += 1) {
      later(3 * HOUR);
      await Promise.all(Array.from({ length: 6 }, () => t.core.deliverMails()));
      expect(t.tried).toHaveLength(round);
    }
  });

  test('TC-ALT-04: 何日送れなくてもあきらめない', async () => {
    const t = await stoppedGame();
    t.state.down = true;
    for (let i = 0; i < 12; i += 1) {
      later(3 * HOUR);
      await t.core.deliverMails();
    }
    expect(t.tried).toHaveLength(12);
    t.state.down = false;
    later(3 * HOUR);
    await t.core.deliverMails();
    expect(t.sent).toHaveLength(1);
  });

  test('TC-ALT-05: 開発者が付けた名前に、リンクや偽の行を混ぜられない', async () => {
    const t = await stoppedGame(OPERATOR, 'https://evil.example/ops');
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(t.sent[0]?.text).not.toContain('https://evil.example');
    expect(t.sent[0]?.text.match(/https?:\/\//g)).toHaveLength(1);
  });

  test('TC-ALT-11: 急ぎの件を先に書き、多すぎる分は件数だけにする。品の名前にもリンクを混ぜられない', async () => {
    const t = await stoppedGame();
    const { developer, game } = await t.newGame();
    const stage2 = await t.db.query.products.findFirst({
      where: and(eq(products.gameId, game.id), eq(products.key, 'stage2')),
    });
    await forceName(t.db, game.id, 'https://evil.example/');
    const calm = { kind: 'sales_near_limit' as const, sold: 900, limit: 1_000 };
    const urgent = { kind: 'check_due' as const, gameId: game.id, productId: stage2?.id ?? '' };
    await t.db.insert(operatorAlerts).values([
      ...Array.from({ length: 33 }, () => ({
        alert: { ...calm, developerId: developer.developerId },
      })),
      { alert: { ...urgent, until: new Date().toISOString() } },
    ]);
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(t.sent[0]?.subject).toBe('【テスト 運営】急ぎの知らせが35件あります');
    const lines = t.sent[0]?.text.split('\n') ?? [];
    expect(lines[0]).toContain('期限が近づいています');
    expect(lines).toContain('- ほか5件');
    expect(t.sent[0]?.text.match(/https?:\/\//g)).toHaveLength(1);
  });

  test('TC-161-69: 置き替えの前の版が書いた知らせも、読める文で送る', async () => {
    const t = await stoppedGame();
    await t.db.execute(
      sql`update operator_alerts set alert = '{"kind":"refund_failed","orderId":"x"}'::jsonb`,
    );
    later(2 * MINUTE);
    await t.core.deliverMails();
    expect(t.sent[0]?.text).toContain('- 別の版が書いた知らせがあります');
    expect(t.sent[0]?.text).not.toContain('undefined');
  });

  test('TC-ALT-06: 送れなかったメールのことは、メールで知らせない', async () => {
    const t = await temporaryHarness({
      operatorEmail: OPERATOR,
      mailer: { send: () => Promise.reject(new Error('timeout')) },
    });
    await t.db.delete(operatorAlerts);
    const { game } = await t.newGame();
    await t.buy(await t.newPlayer(game.id), 'stage2');
    for (let i = 0; i < 6; i += 1) {
      later(13 * HOUR);
      await t.core.deliverMails();
    }
    expect((await t.core.listTodos()).map(({ kind }) => kind)).toContain('mail');
    expect(await t.db.query.operatorAlerts.findMany()).toEqual([]);
  });

  test('TC-ALT-07: アドレスを決めずに、本物のお金を動かし始めることはできない', async () => {
    const t = await temporaryHarness({});
    const real = Object.assign(Object.create(t.provider) as typeof t.provider, { isTest: false });
    await expect(temporaryHarness({ providers: [real] })).rejects.toThrow('アドレスを入れて');
  });

  test('TC-ALT-08: 問い合わせ先が空のまま、本物のお金を動かし始めることはできない', async () => {
    const t = await temporaryHarness({});
    const real = Object.assign(Object.create(t.provider) as typeof t.provider, { isTest: false });
    const support = {
      serviceName: { ja: '', en: '' },
      contact: ' ',
      consoleUrl: '',
      accountUrl: '',
      opsUrl: '',
    };
    await expect(
      temporaryHarness({ providers: [real], operatorEmail: OPERATOR, support }),
    ).rejects.toThrow('問い合わせ先を入れて');
  });
});

describe('期限のある品', () => {
  /** 期限付きで人に回った品を1つ用意する。期限は within 時間後。 */
  async function urgentItem(within: number) {
    const { options, sent } = office();
    const t = await checkedGame({ reviewWithin: { changed: within * HOUR } }, options);
    await t.db.delete(operatorAlerts);
    await t.passed();
    Object.assign(t.state, { page: 'x'.repeat(4_000_000) });
    later(25 * HOUR);
    await t.core.watchPages();
    await t.core.runChecks();
    return { ...t, sent };
  }

  test('TC-ALT-12: 急ぎの件は、品の名前と期限を書いて送り、期限の6時間前にもう一度だけ送る', async () => {
    const t = await urgentItem(24);
    const mail = async () => {
      later(2 * MINUTE);
      await t.core.runChecks();
      later(2 * MINUTE);
      await t.core.deliverMails();
      return t.sent.splice(0);
    };
    const [first] = await mail();
    expect(first?.subject).toBe('【テスト 運営】急ぎの知らせが1件あります');
    expect(first?.text).toMatch(
      /「ステージ2」を確認してください。\d{4}\/\d\d\/\d\d .*自動で販売を止めます/,
    );
    later(17 * HOUR);
    expect(await mail()).toEqual([]);
    later(HOUR);
    expect((await mail()).map(({ text }) => text)).toEqual([
      expect.stringContaining('期限が近づいています'),
    ]);
    later(HOUR);
    expect(await mail()).toEqual([]);

    // 見たあとで中身が変わり、また期限が付いたら、その期限の前にも知らせる。
    await t.core.decideCheck(await t.productId(), true, by('遊んで確かめた'));
    t.state.page = 'y'.repeat(4_000_000);
    later(25 * HOUR);
    await t.core.watchPages();
    expect((await mail())[0]?.text).toContain('を確認してください');
    later(19 * HOUR);
    expect((await mail())[0]?.text).toContain('期限が近づいています');
  });

  test('TC-ALT-09: 運営が見た品と、期限が短い品には、重ねて知らせない', async () => {
    const seen = await urgentItem(24);
    await seen.core.decideCheck(await seen.productId(), true, by('遊んで確かめた'));
    seen.alerts.length = 0;
    later(19 * HOUR);
    await seen.core.runChecks();
    expect(seen.alerts).toEqual([]);

    const short = await urgentItem(5);
    short.alerts.length = 0;
    later(HOUR);
    await short.core.runChecks();
    expect(short.alerts).toEqual([]);
  });
});
