/** 振込先の口座を替えるときの守り。ログインしただけでは替えられず、手続きにない替わり方をしたら振り込まない。 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  defaultLimits,
  type Core,
  type CoreOptions,
  type DeveloperActor,
  type OperatorAlert,
} from '@game-api/core';
import { schema } from '@game-api/db';
import { BankGoneError } from '@game-api/payments';
import type { TodoView } from '@game-api/contracts';
import { by, createHarness, GAME_ORIGIN, SERVICE_URL } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const { auditLogs, developerPasskeys, developers, developerTokens, payoutAccounts, users } = schema;
const PATH = '/app/developer';
const DAY = 24 * 60 * 60 * 1000;

async function start(options: Partial<CoreOptions> = {}) {
  const alerts: OperatorAlert[] = [];
  const h = await createHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  onTestFinished(h.close);
  return { ...h, alerts };
}

/** 振込先を登録し、前の月までの売上が、送るのを待っている開発者。 */
async function ready() {
  const t = await start();
  const products = { castle: { name: 'お城', price: 10_000 } };
  const { developer, game } = await t.newGame({ items: {}, products });
  const { developerId } = developer;
  const order = await t.buy(await t.newPlayer(game.id), 'castle');
  await t.db
    .update(schema.orders)
    .set({ paidAt: new Date('2026-01-10T03:00:00Z') })
    .where(eq(schema.orders.id, order.id));
  const payouts = await t.core.settlePayouts(new Date('2026-02-28T03:00:00Z'));
  const payoutId = payouts.find((payout) => payout.developerId === developerId)?.id ?? '';
  const reference = `acct_${developerId}`;
  /** 振込の会社の側で、口座が替わる。知らせは、notify で届く。 */
  const replace = (holder: string | null, id = `bank_${randomUUID()}`) =>
    t.payoutProvider.banks.set(reference, {
      ...{ id, holder, label: 'まる銀行 下4桁 2222', fingerprint: `fp-${id}` },
    });
  const notify = () => t.payoutAccountEvent(developerId, 'ready');
  const bank = () => t.core.viewBank(developerId);
  const send = () => t.core.approvePayout(payoutId, by('確認した'));
  const status = async () => (await t.core.listPayouts(developerId))[0]?.status;
  const todo = async () =>
    (await t.core.listTodos()).find(
      (one): one is Extract<TodoView, { kind: 'bank' }> =>
        one.kind === 'bank' && one.id === developerId,
    );
  const answer = async (value: 'allow' | 'deny' | 'release' | 'reopen', at?: string) =>
    t.core.answerBankChange(
      developerId,
      { answer: value, at: at ?? (await todo())?.at ?? '' },
      by(),
    );
  const actions = async () =>
    (
      await t.db.query.auditLogs.findMany({
        where: eq(auditLogs.developerId, developerId),
        orderBy: desc(auditLogs.createdAt),
      })
    ).map(({ action }) => action);
  const letters = async () => {
    await t.core.deliverMails();
    const owner = await t.db
      .select({ email: users.email })
      .from(developers)
      .innerJoin(users, eq(users.id, developers.userId))
      .where(eq(developers.id, developerId));
    return t.sent.filter(({ to }) => to === owner[0]?.email);
  };
  /** 手続きを始めた時刻を、昔にする。 */
  const age = (ms: number) =>
    t.db
      .update(payoutAccounts)
      .set({ bankChangeSince: new Date(Date.now() - ms) })
      .where(eq(payoutAccounts.developerId, developerId));
  return {
    ...{
      ...t,
      developer,
      gameId: game.id,
      payoutId,
      reference,
      replace,
      notify,
      bank,
      send,
      status,
      todo,
    },
    ...{ answer, actions, letters, age },
  };
}

const conflict = { code: 'conflict' };
const forbidden = { code: 'forbidden' };

describe('口座の替わり方と、振込', () => {
  test('TC-117-01: 口座が入ったあとは、登録の続きを開いても口座の欄が出ず、確かめずには替えられない', async () => {
    const t = await ready();
    const forms = () => t.payoutProvider.opened.map(({ form }) => form);
    expect(forms()).toEqual(['onboarding']);
    const again = await t.core.startSelling(t.developer, 'JP');
    expect(again).toMatchObject({ collectsBank: false, isFirstBank: false });
    await expect(t.core.startBankChange(t.developer, { isConfirmed: false })).rejects.toMatchObject(
      forbidden,
    );
    expect(forms()).toEqual(['onboarding', 'documents']);
    // 口座のない人には、替える手続きもない。
    const { developer } = await t.newGame(undefined, { selling: false });
    for (const work of [
      () => t.core.startBankChange(developer, { isConfirmed: true }),
      () => t.core.requestBankChange(developer, 'テスト'),
    ])
      await expect(work()).rejects.toMatchObject({ code: 'not_found' });
  });

  test('TC-117-02: パスキーで確かめて替えた口座には振り込める。本人に知らせ、運営には送る前に1回だけ見せる', async () => {
    const t = await ready();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ イチロウ');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: null });
    expect(t.alerts).toEqual([]);
    const [mail] = await t.letters();
    expect(mail).toMatchObject({
      subject: expect.stringContaining('振込先の口座が変更されました') as string,
    });
    expect(mail?.text).toContain('次の振込から');
    const shown = async () => (await t.core.listAllPayouts()).find(({ id }) => id === t.payoutId);
    expect(await shown()).toMatchObject({ bank: 'changed' });
    await t.send();
    expect(await t.status()).toBe('approved');
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: t.payoutId });
    expect(await shown()).toMatchObject({ status: 'paid', bank: null });
  });

  test('TC-117-03: 手続きにない口座に替わったら、運営が認めるまで振り込まない', async () => {
    const t = await ready();
    t.replace('ベツジン');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });
    expect(t.alerts).toEqual([
      { kind: 'bank_change', developerId: t.developer.developerId, state: 'held' },
    ]);
    expect((await t.letters())[0]?.text).toContain('振込を止めています');
    await expect(t.send()).rejects.toMatchObject(conflict);
    expect([await t.status(), t.payoutProvider.sent.size]).toEqual(['draft', 0]);
    expect(await t.todo()).toMatchObject({
      ...{ state: 'held', verified: 'テスト タロウ', asked: null, holder: 'ベツジン' },
      account: 'まる銀行 下4桁 2222',
    });
    // 見せたあとで、また別の口座に替わっていれば、認めたことにしない。
    const { at = '' } = (await t.todo()) ?? {};
    t.replace('モットベツジン');
    await t.notify();
    await expect(t.answer('release', at)).rejects.toMatchObject(conflict);
    await t.answer('release');
    expect(await t.actions()).toContain('developer.bank_change_released');
    await t.send();
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-04: 知らせが届いていなくても、送る前に聞いて気付く', async () => {
    const t = await ready();
    t.replace('ベツジン');
    await expect(t.send()).rejects.toMatchObject(conflict);
    await expect(t.send()).rejects.toMatchObject(conflict);
    expect([await t.status(), t.payoutProvider.sent.size]).toEqual(['draft', 0]);
    expect(await t.bank()).toMatchObject({ change: 'held' });
    // 会社に聞けないときも、送らない。
    await t.answer('release');
    const ask = vi.spyOn(t.payoutProvider, 'getAccount').mockRejectedValue(new Error('down'));
    await expect(t.send()).rejects.toThrow('down');
    ask.mockRestore();
    expect(await t.status()).toBe('draft');
    await t.send();
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-05: 確かめて替えた口座でも、知らせの前に送ろうとしたら、1回止めて見てもらう', async () => {
    const t = await ready();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ イチロウ');
    await expect(t.send()).rejects.toMatchObject({
      ...conflict,
      message: expect.stringContaining('変わっています') as string,
    });
    expect(await t.status()).toBe('draft');
    await t.send();
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-06: パスキーがない人は運営に頼む。認めたあとに入った口座も、運営がもう一度見るまで振り込まない', async () => {
    const t = await ready();
    const { developerId } = t.developer;
    await t.db
      .insert(developerPasskeys)
      .values({ id: 'lost', developerId, publicKey: '', counter: 0 });
    await t.core.requestBankChange(t.developer, 'スズキ イチロウ');
    expect(t.alerts).toMatchObject([{ kind: 'bank_change', state: 'requested' }]);
    await expect(t.send()).rejects.toMatchObject(conflict);
    await expect(t.core.startBankChange(t.developer, { isConfirmed: false })).rejects.toMatchObject(
      forbidden,
    );
    expect(await t.todo()).toMatchObject({ state: 'requested', asked: 'スズキ イチロウ' });
    expect(await t.bank()).toMatchObject({ passkeys: 1 });
    await t.answer('allow');
    // なくしたパスキーを拾った人が、使えないようにする。
    expect(await t.bank()).toMatchObject({ passkeys: 0 });
    expect(await t.todo()).toBeUndefined();
    await expect(t.send()).rejects.toMatchObject(conflict);
    await t.core.startBankChange(t.developer, { isConfirmed: false });
    expect(t.payoutProvider.opened.at(-1)?.form).toBe('bank');
    // 名義は入れた人が書くだけなので、同じでも本人の口座とは決めない。
    t.replace('スズキ イチロウ');
    await t.core.checkBankChange(t.developer);
    expect(t.alerts.at(-1)).toMatchObject({ state: 'entered' });
    expect(await t.todo()).toMatchObject({
      ...{ state: 'held', asked: 'スズキ イチロウ', account: 'まる銀行 下4桁 2222' },
    });
    await expect(t.send()).rejects.toMatchObject(conflict);
    await t.answer('release');
    const account = await t.db.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.developerId, developerId),
    });
    expect(account).toMatchObject({ bankHolder: null, bankChange: null });
    const subjects = (await t.letters()).map(({ subject }) => subject).join();
    for (const part of ['受け付けました', '変更できるようになりました', '口座が変更されました'])
      expect(subjects).toContain(part);
    await t.send();
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-07: 前の口座へ送った分があとから済んでも、口座が替わったことは、新しい口座に振り込むまで出す', async () => {
    const t = await ready();
    const player = await t.newPlayer(t.gameId);
    await t.send();
    const order = await t.buy(player, 'castle');
    await t.db
      .update(schema.orders)
      .set({ paidAt: new Date('2026-02-10T03:00:00Z') })
      .where(eq(schema.orders.id, order.id));
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ');
    await t.notify();
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: t.payoutId });
    const next = (await t.core.settlePayouts(new Date('2026-03-31T03:00:00Z'))).find(
      ({ developerId }) => developerId === t.developer.developerId,
    );
    const shown = async () => (await t.core.listAllPayouts()).find(({ id }) => id === next?.id);
    expect(await shown()).toMatchObject({ status: 'draft', bank: 'changed' });
    await t.core.approvePayout(next?.id ?? '', by());
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: next?.id ?? '' });
    expect(await shown()).toMatchObject({ status: 'paid', bank: null });
  });

  test('TC-117-19: 画面を開いたあとで口座が替わっていれば、知らせが先に片付いていても、送る前に止める', async () => {
    const t = await ready();
    const shown = async () => {
      const found = (await t.core.listAllPayouts()).find(({ id }) => id === t.payoutId);
      return { bankChangedAt: found?.bankChangedAt ?? null };
    };
    const before = await shown();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ');
    await t.notify();
    await expect(t.core.approvePayout(t.payoutId, by(), before)).rejects.toMatchObject(conflict);
    expect(await t.status()).toBe('draft');
    await t.core.approvePayout(t.payoutId, by(), await shown());
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-20: 登録の続きから口座の欄を開くと、前にパスキーで確かめた分は使えなくなる', async () => {
    const t = await ready();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    const ask = vi
      .spyOn(t.payoutProvider, 'getAccount')
      .mockResolvedValue({ status: 'ready', name: null, bank: null });
    expect(await t.core.startSelling(t.developer, 'JP')).toMatchObject({ collectsBank: true });
    ask.mockRestore();
    t.replace('ベツジン');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });
  });

  test('TC-117-21: 口座の番号をまだ控えていない人も、止まらずに振り込まれ、替える手続きを始められる', async () => {
    const forget = async () => {
      const t = await ready();
      await t.db
        .update(payoutAccounts)
        .set({ bankId: null, bankSince: null })
        .where(eq(payoutAccounts.developerId, t.developer.developerId));
      return t;
    };
    const paid = await forget();
    await paid.send();
    expect([await paid.status(), (await paid.bank()).change]).toEqual(['approved', null]);
    const asking = await forget();
    expect(await asking.bank()).toMatchObject({ registered: true });
    await asking.core.requestBankChange(asking.developer, 'スズキ');
    expect(await asking.bank()).toMatchObject({ change: 'requested' });
  });

  test('TC-117-22: 行き来させても、替わるたびに知らせる。申し込みには1日の回数の上限がある', async () => {
    const t = await ready();
    for (const id of ['bank_a', 'bank_b', 'bank_a', 'bank_b']) {
      t.replace('ベツジン', id);
      await t.notify();
    }
    const told = (await t.letters()).filter(({ subject }) => subject.includes('変更されました'));
    expect(told).toHaveLength(4);

    const other = await ready();
    for (let n = 0; n < 5; n += 1) {
      await other.core.requestBankChange(other.developer, 'スズキ');
      await other.core.cancelBankChange(other.developer);
    }
    await expect(other.core.requestBankChange(other.developer, 'スズキ')).rejects.toMatchObject({
      code: 'too_many_requests',
    });
  });

  test('TC-117-23: 退会すると申し込みは消えて残りが振り込まれ、知らない口座で止めた分は止まったままにする', async () => {
    for (const isHeld of [false, true]) {
      const t = await ready();
      if (isHeld) {
        t.replace('ベツジン');
        await t.notify();
      } else await t.core.requestBankChange(t.developer, 'スズキ');
      const owner = await t.db.query.developers.findFirst({
        where: eq(developers.id, t.developer.developerId),
      });
      await t.core.deleteMe(owner?.userId ?? '');
      expect(await t.bank()).toMatchObject({ change: isHeld ? 'held' : null });
      await (isHeld ? expect(t.send()).rejects.toMatchObject(conflict) : t.send());
    }
  });

  test('TC-117-08: 断るか取り消すと、前の口座のまま振込が続き、同じ申し込みには2回答えられない', async () => {
    const t = await ready();
    await t.core.requestBankChange(t.developer, 'スズキ');
    const { at = '' } = (await t.todo()) ?? {};
    await expect(t.answer('release')).rejects.toMatchObject(conflict);
    await t.answer('deny');
    await expect(t.answer('allow', at)).rejects.toMatchObject(conflict);
    await t.core.requestBankChange(t.developer, 'スズキ');
    await expect(t.core.requestBankChange(t.developer, 'スズキ')).rejects.toMatchObject(conflict);
    await t.core.cancelBankChange(t.developer);
    await expect(t.core.cancelBankChange(t.developer)).rejects.toMatchObject(conflict);
    await t.send();
    expect(await t.status()).toBe('approved');
    expect(await t.actions()).toEqual(
      expect.arrayContaining(['developer.bank_change_denied', 'developer.bank_change_canceled']),
    );
  });

  test('TC-117-09: 手続きには期限があり、過ぎてから替わった口座は止める。止めたものは、時間がたっても外れない', async () => {
    const t = await ready();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    await t.age(DAY + 1000);
    t.replace('スズキ');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });
    await t.age(30 * DAY);
    await expect(t.send()).rejects.toMatchObject(conflict);
    // 止めている間は、パスキーで確かめて替えても、運営が見るまで止めたままにする。
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('テスト タロウ');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });

    const other = await ready();
    await other.core.requestBankChange(other.developer, 'スズキ');
    await other.answer('allow');
    await other.age(7 * DAY + 1000);
    expect(await other.bank()).toMatchObject({ change: null });
    await expect(
      other.core.startBankChange(other.developer, { isConfirmed: false }),
    ).rejects.toMatchObject(forbidden);
    await other.send();
    expect(await other.status()).toBe('approved');
    const account = await other.db.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.developerId, other.developer.developerId),
    });
    expect(account).toMatchObject({ bankChange: null, bankHolder: null });
  });

  test('TC-117-10: 口座が消えたら、口座の欄をもう一度出す。入った口座は、運営が見るまで止める', async () => {
    const t = await ready();
    const ask = vi
      .spyOn(t.payoutProvider, 'getAccount')
      .mockResolvedValue({ status: 'incomplete', name: null, bank: null });
    expect(await t.core.startSelling(t.developer, 'JP')).toMatchObject({
      ...{ collectsBank: true, isFirstBank: false },
    });
    ask.mockRestore();
    t.replace('ベツジン');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });

    // パスキーで替えている途中で、前の口座が先に消えても、手続きは続く。
    const other = await ready();
    await other.core.startBankChange(other.developer, { isConfirmed: true });
    const gone = vi
      .spyOn(other.payoutProvider, 'getAccount')
      .mockResolvedValue({ status: 'ready', name: null, bank: null });
    await other.notify();
    gone.mockRestore();
    other.replace('スズキ');
    await other.notify();
    expect(await other.bank()).toMatchObject({ change: null });
  });

  test('TC-117-27: 頼み直しても、前に頼んだ口座へ送ったままにする。その口座がなくなっていれば、いまの口座へ送り直せる', async () => {
    const t = await ready();
    const sent = () => [...t.payoutProvider.sent.values()].map(({ bankId }) => bankId);
    await t.send();
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ', 'bank_2');
    await t.notify();
    await t.send();
    expect(sent()).toEqual(['bank_1']);
    const payout = () => t.db.query.payouts.findFirst({ where: eq(schema.payouts.id, t.payoutId) });
    expect(await payout()).toMatchObject({ bankId: 'bank_1' });

    const gone = vi.spyOn(t.payoutProvider, 'send').mockRejectedValue(new BankGoneError());
    await expect(t.send()).rejects.toMatchObject(conflict);
    gone.mockRestore();
    expect(await t.status()).toBe('failed');
    // 口座はもう替わっているので、本人にしてもらうことはない。
    expect((await t.letters()).map(({ subject }) => subject).join()).not.toContain(
      '振り込めませんでした',
    );
    await t.send();
    expect(sent()).toEqual(['bank_1', 'bank_2']);
    expect(await payout()).toMatchObject({ status: 'approved', bankId: 'bank_2' });
  });

  test('TC-117-33: 違う口座が入ったら、運営は入れ直してもらえる。入れ直すまでは、時間がたっても振り込まない', async () => {
    const t = await ready();
    await expect(t.answer('reopen', new Date().toISOString())).rejects.toMatchObject(conflict);
    await t.core.requestBankChange(t.developer, 'スズキ');
    await t.answer('allow');
    t.replace('ウチマチガイ');
    await t.notify();
    await expect(t.core.startBankChange(t.developer, { isConfirmed: false })).rejects.toMatchObject(
      forbidden,
    );
    await t.answer('reopen');
    expect(await t.bank()).toMatchObject({ change: 'reopened', passkeys: 0 });
    await t.age(30 * DAY);
    await expect(t.send()).rejects.toMatchObject(conflict);
    await expect(t.core.cancelBankChange(t.developer)).rejects.toMatchObject(conflict);
    await t.core.startBankChange(t.developer, { isConfirmed: false });
    t.replace('スズキ');
    await t.notify();
    expect(await t.todo()).toMatchObject({ state: 'held', asked: 'スズキ', holder: 'スズキ' });
    await expect(t.send()).rejects.toMatchObject(conflict);
    await t.answer('release');
    await t.send();
    expect(await t.status()).toBe('approved');
    expect((await t.letters()).map(({ subject }) => subject).join()).toContain('もう一度入力して');

    // 入れ直しを待つ間に、いまの口座でよいと分かれば、そのまま認められる。
    const other = await ready();
    other.replace('ベツジン');
    await other.notify();
    await other.answer('reopen');
    await other.answer('release');
    expect(await other.bank()).toMatchObject({ change: null });
  });

  test('TC-117-38: 口座が入っていない間は、認めることも、行き先を決めずに送ることもできない', async () => {
    const t = await ready();
    const none = () =>
      vi
        .spyOn(t.payoutProvider, 'getAccount')
        .mockResolvedValueOnce({ status: 'ready', name: null, bank: null });
    t.replace('ベツジン');
    await t.notify();
    await t.answer('reopen');
    const { at } = (await t.todo()) ?? {};
    none();
    await expect(t.answer('release', at)).rejects.toMatchObject(conflict);
    expect(await t.bank()).toMatchObject({ change: 'reopened' });

    const other = await ready();
    vi.spyOn(other.payoutProvider, 'getAccount').mockResolvedValue({
      ...{ status: 'ready', name: null, bank: null },
    });
    // 1回目は、口座がなくなったことに気付いて止まる。
    await expect(other.send()).rejects.toMatchObject(conflict);
    await expect(other.send()).rejects.toThrow('口座が登録されていません');
    expect(other.payoutProvider.sent.size).toBe(0);
    expect(await other.status()).toBe('draft');
  });

  test('TC-117-39: いまの口座が使えないときは、替えてもらうように、本人にも知らせる', async () => {
    const t = await ready();
    const gone = vi.spyOn(t.payoutProvider, 'send').mockRejectedValue(new BankGoneError());
    await expect(t.send()).rejects.toThrow('現在の口座には振り込めません');
    expect(await t.status()).toBe('failed');
    expect((await t.letters()).map(({ subject }) => subject).join()).toContain(
      '振り込めませんでした',
    );
    gone.mockRestore();
  });

  test('TC-153-01: 退会した人の口座が使えないときは、口座の変更を頼めないことを運営に伝え、本人には知らせない', async () => {
    const t = await ready();
    const owner = await t.db.query.developers.findFirst({
      where: eq(developers.id, t.developer.developerId),
    });
    await t.core.deleteMe(owner?.userId ?? '');
    const gone = vi.spyOn(t.payoutProvider, 'send').mockRejectedValue(new BankGoneError());
    await expect(t.send()).rejects.toThrow('退会した人なので、口座の変更は依頼できません');
    gone.mockRestore();
    expect(await t.status()).toBe('failed');
    const letters = await t.db.query.mails.findMany({
      where: eq(schema.mails.userId, owner?.userId ?? ''),
    });
    expect(letters.map(({ letter }) => letter.kind)).not.toContain('payout_failed');

    // 口座が会社の側で消えていたときも、登録を待つようには言わない。
    vi.spyOn(t.payoutProvider, 'getAccount').mockResolvedValue({
      ...{ status: 'ready', name: null, bank: null },
    });
    await expect(t.send()).rejects.toMatchObject(conflict);
    await expect(t.send()).rejects.toThrow('退会した人なので、口座の登録は依頼できません');
  });

  test('TC-117-40: 退会した人には、入れ直してもらうことを選べない。振込は止まったままにする', async () => {
    const t = await ready();
    t.replace('ベツジン');
    await t.notify();
    const owner = await t.db.query.developers.findFirst({
      where: eq(developers.id, t.developer.developerId),
    });
    expect(await t.todo()).toMatchObject({ hasLeft: false });
    await t.core.deleteMe(owner?.userId ?? '');
    expect(await t.todo()).toMatchObject({ state: 'held', hasLeft: true });
    await expect(t.answer('reopen')).rejects.toMatchObject(conflict);
    await expect(t.send()).rejects.toMatchObject(conflict);
    await t.answer('release');
    await t.send();
    expect(await t.status()).toBe('approved');
  });

  test('TC-117-41: 販売をやめた人の退会が、パスキーの登録と重なっても、パスキーを残さない', async () => {
    const t = await ready();
    const { developerId } = t.developer;
    const owner = await t.db.query.developers.findFirst({ where: eq(developers.id, developerId) });
    await t.core.setClosed(t.developer, true);
    let leaving: Promise<void> | undefined;
    await t.core.addPasskey(developerId, async (tx) => {
      leaving = t.core.deleteMe(owner?.userId ?? '');
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx
        .insert(developerPasskeys)
        .values({ id: randomUUID(), developerId, publicKey: 'key', counter: 0 });
    });
    await leaving;
    expect(
      await t.db.$count(developerPasskeys, eq(developerPasskeys.developerId, developerId)),
    ).toBe(0);
  });

  test('TC-117-34: 会社に口座を聞く操作には、回数の上限がある', async () => {
    for (const work of [
      (t: Core, actor: DeveloperActor) => t.checkBankChange(actor),
      (t: Core, actor: DeveloperActor) => t.startSelling(actor, 'JP'),
      (t: Core, actor: DeveloperActor) => t.startBankChange(actor, { isConfirmed: true }),
    ]) {
      const t = await start({
        limits: { ...defaultLimits, bankChecksPerDeveloper: [{ max: 2, seconds: 600 }] },
      });
      // 登録で1回数えている。
      const { developer } = await t.newGame();
      await work(t.core, developer);
      await expect(work(t.core, developer)).rejects.toMatchObject({ code: 'too_many_requests' });
    }
  });

  test('TC-117-35: 確かめたあとで替わっても、確かめた口座を名指しして送る', async () => {
    const t = await ready();
    const getAccount = t.payoutProvider.getAccount.bind(t.payoutProvider);
    const asked = vi.spyOn(t.payoutProvider, 'getAccount').mockImplementationOnce(async (ref) => {
      const seen = await getAccount(ref);
      // 承認の取引が振込の行を待つ間に、口座が替わる。
      const other = t.db.transaction(async (tx) => {
        await tx
          .select()
          .from(schema.payouts)
          .where(eq(schema.payouts.id, t.payoutId))
          .for('update');
        await new Promise((resolve) => setTimeout(resolve, 300));
        await tx
          .update(payoutAccounts)
          .set({ bankId: 'bank_2' })
          .where(eq(payoutAccounts.developerId, t.developer.developerId));
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      void other;
      return seen;
    });
    await t.send();
    asked.mockRestore();
    expect([...t.payoutProvider.sent.values()].map(({ bankId }) => bankId)).toEqual(['bank_1']);
  });

  test('TC-117-36: 退会が、口座の知らせやパスキーの登録と重なっても、どれも途中で倒れない', async () => {
    for (let n = 0; n < 6; n += 1) {
      const t = await ready();
      const owner = await t.db.query.developers.findFirst({
        where: eq(developers.id, t.developer.developerId),
      });
      t.replace('ベツジン');
      const results = await Promise.allSettled([
        t.core.deleteMe(owner?.userId ?? ''),
        t.notify(),
        t.core.addPasskey(t.developer.developerId, () => Promise.resolve()),
      ]);
      expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    }
  });

  test('TC-117-28: 運営に見せたあとで口座が替わっていれば、知らせの前でも、認めたことにしない', async () => {
    const t = await ready();
    t.replace('ベツジン');
    await t.notify();
    const { at = '' } = (await t.todo()) ?? {};
    t.replace('モットベツジン');
    await expect(t.answer('release', at)).rejects.toMatchObject(conflict);
    expect(await t.bank()).toMatchObject({ change: 'held' });
  });

  test('TC-117-29: 運営に申し込んだあとは、パスキーで確かめても、運営の確認を飛ばせない', async () => {
    const t = await ready();
    await t.core.requestBankChange(t.developer, 'スズキ');
    await expect(t.core.startBankChange(t.developer, { isConfirmed: true })).rejects.toMatchObject(
      conflict,
    );
    expect(await t.todo()).toMatchObject({ state: 'requested' });
    await t.answer('allow');
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ');
    await t.notify();
    expect(await t.bank()).toMatchObject({ change: 'held' });
  });
});

describe('開発者のパスキー', () => {
  /** 振込先を登録した開発者と、同じアカウントに入った2台の端末。 */
  async function people() {
    const t = await start();
    const service = createService(t);
    const email = `${randomUUID()}@example.com`;
    const enter = async (key = new Passkey(), address = email) => {
      const device = service.device();
      await device.logIn(address);
      const call = async (method: string, path: string, body?: unknown) => {
        const response = await device.request(`${PATH}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await response.text();
        return {
          status: response.status,
          body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
          cookies: response.headers.getSetCookie(),
        };
      };
      const ask = async (step: 'register' | 'confirm', origin = SERVICE_URL) => {
        const asked = await call('POST', `/passkeys/${step}/options`, {});
        if (asked.status !== 200) return asked;
        const answer =
          step === 'register'
            ? key.create(asked.body.options as Parameters<Passkey['create']>[0], origin)
            : key.get(asked.body.options as Parameters<Passkey['get']>[0], origin);
        return call('POST', `/passkeys/${step}`, { response: Passkey.toJSON(answer) });
      };
      const open = async () => (await call('POST', '/bank')).status;
      return { device, call, ask, open, key };
    };
    const owner = await enter();
    await owner.call('POST', '', { name: 'きのこ' });
    const sell = () => owner.call('POST', '/selling', { country: 'JP' });
    const [row] = await t.db
      .select({ developerId: developers.id })
      .from(developers)
      .innerJoin(users, eq(users.id, developers.userId))
      .where(eq(users.email, email));
    return { ...t, service, enter, owner, sell, email, developerId: row?.developerId ?? '' };
  }

  test('TC-117-11: ログインしただけの端末では、パスキーを足せず、口座も替えられない', async () => {
    const t = await people();
    const setup = (await t.sell()).cookies.find((line) => line.startsWith('developer_setup='));
    for (const part of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/app/developer'])
      expect(setup).toContain(part);
    const thief = await t.enter();
    // 登録の続きを開いても、足せるようにはならない。
    expect((await thief.call('POST', '/selling', { country: 'JP' })).cookies).toEqual([]);
    expect((await thief.ask('register')).status).toBe(403);
    expect(await thief.open()).toBe(403);
    const view = async (who: typeof thief) => (await who.call('GET', '')).body.bank;
    expect(await view(thief)).toMatchObject({ registered: true, canAddPasskey: false });

    expect(await view(t.owner)).toMatchObject({ passkeys: 0, canAddPasskey: true });
    expect((await t.owner.ask('register')).status).toBe(200);
    // 足しただけでは替えられず、いま確かめたときだけ替えられる。
    expect(await t.owner.open()).toBe(403);
    expect(await view(t.owner)).toMatchObject({ passkeys: 1, canAddPasskey: false });
    expect((await t.owner.ask('confirm')).status).toBe(200);
    expect(await t.owner.open()).toBe(200);
    expect(t.payoutProvider.opened.at(-1)?.form).toBe('bank');

    // 別の端末は、登録していないパスキーでは確かめられない。
    expect((await thief.ask('confirm')).status).toBe(403);
    expect((await thief.ask('register')).status).toBe(403);
    expect(await thief.open()).toBe(403);
    await t.core.deliverMails();
    const told = t.sent.filter(({ to }) => to === t.email).map(({ subject }) => subject);
    expect(told.filter((subject) => subject.includes('パスキーを登録しました'))).toHaveLength(1);
    const logs = await t.db.query.auditLogs.findMany({
      where: eq(auditLogs.developerId, t.developerId),
    });
    expect(logs.map(({ action }) => action)).toContain('developer.passkey_added');
  });

  test('TC-117-12: 確かめる答えは1回だけ使え、ほかの住所、ほかの人、本人確認のない答えは断る', async () => {
    const t = await people();
    await t.sell();
    await t.owner.ask('register');
    expect((await t.owner.ask('confirm', 'https://evil.example')).status).toBe(403);
    t.owner.key.verified = false;
    expect((await t.owner.ask('confirm')).status).toBe(403);
    t.owner.key.verified = true;

    const { body } = await t.owner.call('POST', '/passkeys/confirm/options', {});
    const options = body.options as Parameters<Passkey['get']>[0];
    const response = Passkey.toJSON(t.owner.key.get(options, SERVICE_URL));
    // 同じパスキーの答えでも、ほかの会員のログインでは使えない。
    const other = await t.enter(t.owner.key, `${randomUUID()}@example.com`);
    await other.call('POST', '', { name: 'ほか' });
    expect((await other.call('POST', '/passkeys/confirm', { response })).status).toBe(403);
    expect((await other.ask('confirm')).status).toBe(403);
    expect((await t.owner.call('POST', '/passkeys/confirm', { response })).status).toBe(200);
    expect((await t.owner.call('POST', '/passkeys/confirm', { response })).status).toBe(403);
    expect((await t.owner.call('POST', '/passkeys/unknown', {})).status).toBe(404);

    // 確かめてから時間がたてば、もう一度確かめる。
    await t.db
      .update(developerTokens)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(developerTokens.developerId, t.developerId));
    expect(await t.owner.open()).toBe(403);
    // ほかのサイトからは呼べない。
    const away = await t.service.app.request(`${SERVICE_URL}${PATH}/passkeys/confirm/options`, {
      ...{ method: 'POST', headers: { origin: GAME_ORIGIN } },
    });
    expect(away.status).toBe(403);
  });

  test('TC-117-13: 口座が入る前に2つのブラウザが欄を開いていれば、どちらからも1つ目のパスキーを足せない', async () => {
    const t = await people();
    const ask = vi
      .spyOn(t.payoutProvider, 'getAccount')
      .mockResolvedValue({ status: 'incomplete', name: null, bank: null });
    await t.sell();
    // 口座が入る前は、足せない。
    expect((await t.owner.ask('register')).status).toBe(403);
    const thief = await t.enter();
    await thief.call('POST', '/selling', { country: 'JP' });
    await t.sell();
    ask.mockRestore();
    await t.core.checkBankChange({ developerId: t.developerId });
    for (const who of [thief, t.owner]) {
      expect((await who.ask('register')).status).toBe(403);
      expect(await who.open()).toBe(403);
    }
    expect(await t.core.viewBank(t.developerId)).toMatchObject({ registered: true, passkeys: 0 });
  });

  test('TC-117-24: 1つ目は1日以内に1回だけ足せる。2つ目からは、登録ずみのパスキーで確かめてから足す', async () => {
    const late = await people();
    await late.sell();
    await late.db
      .update(payoutAccounts)
      .set({ bankSince: new Date(Date.now() - DAY - 1000) })
      .where(eq(payoutAccounts.developerId, late.developerId));
    expect((await late.owner.ask('register')).status).toBe(403);

    const t = await people();
    // 同じブラウザで何度開き直しても、足せる。
    await t.sell();
    await t.sell();
    const second = t.owner;
    expect((await second.ask('register')).status).toBe(200);
    expect((await second.ask('register')).status).toBe(403);

    // 同期されるパスキーで、別の端末でも確かめられる。
    const phone = await t.enter(second.key);
    second.key.counting = false;
    second.key.counter = 0;
    await t.db.update(developerPasskeys).set({ counter: 0 });
    expect((await phone.ask('confirm')).status).toBe(200);
    phone.key.verified = true;
    const spare = new Passkey();
    const asked = await phone.call('POST', '/passkeys/register/options', {});
    const options = asked.body.options as Parameters<Passkey['create']>[0];
    const response = Passkey.toJSON(spare.create(options, SERVICE_URL));
    expect((await phone.call('POST', '/passkeys/register', { response })).status).toBe(200);
    expect(await t.core.viewBank(t.developerId)).toMatchObject({ passkeys: 2 });

    // 退会すると、パスキーも合言葉も消える。
    const developer = await t.db.query.developers.findFirst({
      where: eq(developers.id, t.developerId),
    });
    await t.core.deleteMe(developer?.userId ?? '');
    for (const table of [developerPasskeys, developerTokens])
      expect(await t.db.$count(table, eq(table.developerId, t.developerId))).toBe(0);
  });

  test('TC-117-25: 自分のアカウントで確かめたブラウザで、ほかの人のアカウントに入っても、確かめたことにならない', async () => {
    const t = await people();
    await t.sell();
    await t.owner.ask('register');
    const thief = await t.enter(new Passkey(), `${randomUUID()}@example.com`);
    await thief.call('POST', '', { name: 'ほか' });
    await thief.call('POST', '/selling', { country: 'JP' });
    expect((await thief.ask('register')).status).toBe(200);
    expect((await thief.ask('confirm')).status).toBe(200);
    expect(await thief.open()).toBe(200);
    await thief.device.logIn(t.email);
    expect((await thief.call('GET', '')).body).toMatchObject({ name: 'きのこ' });
    expect(await thief.open()).toBe(403);
    expect((await thief.ask('register')).status).toBe(403);
  });

  test('TC-117-30: 登録の欄を開く依頼が遅れて終わっても、本人が登録したあとでは、1つ目として足せない', async () => {
    const t = await people();
    const startOnboarding = t.payoutProvider.startOnboarding.bind(t.payoutProvider);
    let go = () => {};
    const slow = new Promise<void>((resolve) => (go = resolve));
    const open = vi
      .spyOn(t.payoutProvider, 'startOnboarding')
      .mockImplementationOnce((input) => slow.then(() => startOnboarding(input)));
    const thief = await t.enter();
    const late = thief.call('POST', '/selling', { country: 'JP' });
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    await t.sell();
    expect((await t.owner.ask('register')).status).toBe(200);
    go();
    expect((await late).status).toBe(200);
    expect((await thief.ask('register')).status).toBe(403);
    expect(await thief.open()).toBe(403);
  });

  test('TC-117-37: 確かめている間に、運営がパスキーを消したら、確かめたことにしない', async () => {
    const t = await people();
    await t.sell();
    await t.owner.ask('register');
    await t.owner.ask('confirm');
    await t.core.requestBankChange({ developerId: t.developerId }, 'スズキ');
    const at = async () => {
      const found = await t.db.query.payoutAccounts.findFirst({
        where: eq(payoutAccounts.developerId, t.developerId),
      });
      return found?.bankChangeSince?.toISOString() ?? '';
    };
    const allow = async () =>
      t.core.answerBankChange(t.developerId, { answer: 'allow', at: await at() }, by());
    // 本人の確認が、パスキーの行を書き換えたところで止まっている間に、運営が消す。
    await t.ownerDb.execute(sql`create function pause() returns trigger language plpgsql
      as $$ begin perform pg_sleep(0.5); return new; end $$`);
    await t.ownerDb.execute(sql`create trigger pause after update on developer_passkeys
      for each row execute function pause()`);
    const confirming = t.owner.ask('confirm');
    await vi.waitFor(async () => {
      const paused = sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event = 'PgSleep'`;
      expect((await t.db.execute(paused)).rows).toHaveLength(1);
    });
    await allow();
    expect((await confirming).status).toBe(200);
    await t.ownerDb.execute(sql`drop function pause cascade`);
    for (const table of [developerPasskeys, developerTokens])
      expect(
        await t.db.$count(
          table,
          table === developerTokens
            ? and(
                eq(developerTokens.developerId, t.developerId),
                eq(developerTokens.kind, 'confirmed'),
              )
            : eq(developerPasskeys.developerId, t.developerId),
        ),
      ).toBe(0);
    expect((await t.owner.ask('register')).status).toBe(403);
  });

  test('TC-117-31: 同時に何件も登録しても、ほかの処理を待たせず、10個を超えない', async () => {
    const t = await people();
    await t.sell();
    await t.owner.ask('register');
    await t.owner.ask('confirm');
    const answers = [];
    for (let n = 0; n < 12; n += 1) {
      const { body } = await t.owner.call('POST', '/passkeys/register/options', {});
      const options = body.options as Parameters<Passkey['create']>[0];
      const response = Passkey.toJSON(new Passkey().create(options, SERVICE_URL));
      // Cookie は最後に渡された分で上書きされるので、1件ずつの分を付けて送る。
      answers.push({ response, cookie: t.owner.device.cookie() });
    }
    const all = Promise.all(
      answers.map(async ({ response, cookie }) =>
        t.service.app.request(`${SERVICE_URL}${PATH}/passkeys/register`, {
          method: 'POST',
          headers: { origin: SERVICE_URL, 'content-type': 'application/json', cookie },
          body: JSON.stringify({ response }),
        }),
      ),
    );
    const from = Date.now();
    await t.core.viewBank(t.developerId);
    const statuses = (await all).map(({ status }) => status);
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(statuses.filter((status) => status === 200)).toHaveLength(9);
    expect(statuses.filter((status) => status === 403)).toHaveLength(3);
    expect(await t.core.viewBank(t.developerId)).toMatchObject({ passkeys: 10 });
  });

  test('TC-117-15: 何度も試すと、しばらく断る', async () => {
    const t = await people();
    await t.sell();
    const answers = [];
    for (let n = 0; n < 31; n += 1)
      answers.push((await t.owner.call('POST', '/passkeys/confirm', {})).status);
    expect([answers[29], answers[30]]).toEqual([403, 429]);
  });
});

describe('画面', () => {
  test('TC-117-16: 管理画面で、パスキーの登録から、口座を替え終わるまで進める', async () => {
    const t = await start();
    const { device, codes } = createService(t);
    const key = new Passkey();
    const browser = device();
    const page = await browser.openConsole(key);
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    await page.press('販売と振込');
    expect(await page.see('振込先を登録する')).not.toContain('振込先の口座');
    await page.press('振込先を登録する');
    expect(await page.see('振込先の口座')).toContain('登録しなくても販売できます');
    key.canceled = true;
    await page.press('この端末のパスキーを登録する');
    await page.see('登録を中止しました');
    key.canceled = false;
    await page.press('この端末のパスキーを登録する');
    await page.see('登録したパスキー: 1個');

    const show = vi.spyOn(t.payoutProvider, 'startBankChange').mockResolvedValue({
      ...{ type: 'stripe', publishableKey: 'pk_test', clientSecret: 'secret' },
      component: 'account-management',
    });
    await page.press('パスキーで確認して口座を変更する');
    await page.see('account-management secret');
    const reference = String(show.mock.calls[0]?.[0]);
    t.payoutProvider.banks.set(reference, {
      fingerprint: null,
      ...{ id: 'bank_2', holder: 'スズキ', label: 'まる銀行 下4桁 2222' },
    });
    await page.press('入力を完了');
    await page.see('パスキーで確認して口座を変更する');
    await t.core.deliverMails();
    expect(t.sent.map(({ subject }) => subject).join()).toContain('振込先の口座が変更されました');

    // パスキーが使えないときは、運営に頼める。
    await page.type('holder', 'スズキ');
    await page.press('運営に申し込む');
    await page.see('確認が終わるまで、振込を止めています');
    await page.press('申し込みを取り消す');
    await page.see('運営に申し込む');

    // 運営に入れ直してほしいと言われたら、パスキーがなくても入れられる。
    await t.db
      .update(payoutAccounts)
      .set({ bankChange: 'reopened', bankChangeSince: new Date() })
      .where(eq(payoutAccounts.reference, reference));
    await page.press('ゲームの一覧');
    await page.press('販売と振込');
    await page.see('入力し直してください');
    await page.press('新しい口座を入力する');
    await page.see('account-management secret');
    expect(browser.errors).toEqual([]);
  });

  test('TC-117-17: 運営の画面で、名義を見比べて、認めるか断るかを決められる', async () => {
    const t = await ready();
    const { device, operatorAuth } = createService(t);
    // ほかのテストの分が、一覧に並ばないようにする。
    await t.db.update(payoutAccounts).set({ bankChange: null, bankChangeSince: null });
    await t.core.requestBankChange(t.developer, 'スズキ イチロウ');
    const key = new Passkey();
    const invite = await operatorAuth.invite({ name: '運営' });
    const page = await device().openOps(key, `#/invite/${invite}`);
    await page.press('この端末を登録する');
    await page.see('要対応');
    const decide = async (label: string) => {
      await page.press('精算と振込');
      await page.see('振り込めません');
      await page.press('要対応');
      await page.see('振込先の口座: テスト開発者');
      await page.press(label);
      await page.type('reason', '電話で確かめた');
      await page.press(label);
      // 片付いて、一覧から消えるまで待つ。
      await page.wait(() =>
        expect(page.document.querySelector('main')?.textContent).not.toContain('振込先の口座:'),
      );
    };
    const shown = await page.see('口座の変更の申し込みがありました');
    for (const part of ['本人確認の名前: テスト タロウ', '申し込みの名義: スズキ イチロウ'])
      expect(shown).toContain(part);
    await decide('変更を承認する');
    expect(await t.bank()).toMatchObject({ change: 'allowed' });
    t.replace('スズキ イチロウ');
    await t.notify();
    await page.press('精算と振込');
    await page.press('要対応');
    const entered = await page.see('承認した申し込みの、新しい口座が登録されました');
    expect(entered).toContain('現在の口座: まる銀行 下4桁 2222');
    await page.press('再入力を依頼する');
    await page.type('reason', '電話で確かめた');
    await page.press('再入力を依頼する');
    await page.see('口座の再入力を待っています');
    t.replace('スズキ イチロウ');
    await t.notify();
    await page.press('精算と振込');
    await page.press('要対応');
    await page.see('承認した申し込みの、新しい口座が登録されました');
    await decide('この口座に振り込んでよい');
    expect(await t.bank()).toMatchObject({ change: null });

    // 開いたままの画面から送ると、見せたあとで替わったことに気付いて止まる。
    const others = eq(schema.payouts.status, 'draft');
    await t.db
      .update(schema.payouts)
      .set({ status: 'failed' })
      .where(and(others, ne(schema.payouts.id, t.payoutId)));
    await page.press('精算と振込');
    await page.see('前回の振込の後に、口座が変わっています');
    await t.core.startBankChange(t.developer, { isConfirmed: true });
    t.replace('スズキ イチロウ');
    await t.notify();
    await page.press('確認して振り込む');
    await page.type('reason', '確認した');
    page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
    await page.see('振込先が変わっています');
    expect(await t.status()).toBe('draft');
    expect(await t.actions()).toEqual(
      expect.arrayContaining(['developer.bank_change_allowed', 'developer.bank_change_released']),
    );
  });

  test('TC-153-02: 退会した人の口座には、運営の画面でも「再入力を依頼する」を出さない', async () => {
    const t = await ready();
    const { device, operatorAuth } = createService(t);
    await t.db.update(payoutAccounts).set({ bankChange: null, bankChangeSince: null });
    t.replace('ベツジン');
    await t.notify();
    const invite = await operatorAuth.invite({ name: '運営' });
    const page = await device().openOps(new Passkey(), `#/invite/${invite}`);
    await page.press('この端末を登録する');
    await page.see('振込先の口座:');
    const buttons = () =>
      [...page.document.querySelectorAll('main button')].map(({ textContent }) => textContent);
    expect(buttons()).toContain('再入力を依頼する');
    const owner = await t.db.query.developers.findFirst({
      where: eq(developers.id, t.developer.developerId),
    });
    await t.core.deleteMe(owner?.userId ?? '');
    await page.press('精算と振込');
    await page.press('要対応');
    await page.see('退会した人です。');
    expect(buttons()).toContain('この口座に振り込んでよい');
    expect(buttons()).not.toContain('再入力を依頼する');

    // 再入力を待っている間に退会したときも、待っているとは出さない。
    await t.db
      .update(payoutAccounts)
      .set({ bankChange: 'reopened' })
      .where(eq(payoutAccounts.developerId, t.developer.developerId));
    await page.press('精算と振込');
    await page.press('要対応');
    const waited = await page.see('退会した人です。');
    expect(await t.todo()).toMatchObject({ state: 'reopened', hasLeft: true });
    expect(waited).toContain('まだ確認していない口座に変わりました');
    expect(waited).not.toContain('口座の再入力を待っています');
  });
});
