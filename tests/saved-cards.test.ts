/** 買う人が残したカード。出してよい相手、引き落としてよい条件、消したあとの片付け。 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CheckoutView, SavedCardView } from '@game-api/contracts';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { rounds } from '@game-api/server';
import { GAME_ORIGIN, useHarness } from './support/harness.ts';
import { signInService } from './support/sign-in.ts';

const { cardRemovals, mails, orders, rateLimits, savedCardBrowsers, savedCards, users } = schema;
const [HOUR, DAY] = [60 * 60_000, 24 * 60 * 60_000];
const PER_DAY = 3;

const alerts: OperatorAlert[] = [];
const h = await useHarness({
  cardRule: { monthlyLimit: 1_000, stopDays: 90, savedPerDay: PER_DAY },
  onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
});
const s = signInService(h, []);
type Browser = ReturnType<typeof s.browser>;

beforeEach(async () => {
  alerts.length = 0;
  h.provider.customers.clear();
  await h.db.delete(rateLimits);
});
afterEach(() => void vi.useRealTimers());

const settle = () => h.core.settleSavedCards();
const cardOf = (userId: string) =>
  h.db.query.savedCards.findFirst({ where: eq(savedCards.userId, userId) });
const rowOf = (id: string) => h.db.query.orders.findFirst({ where: eq(orders.id, id) });
const lettersOf = async (userId: string) =>
  (await h.db.select().from(mails).where(eq(mails.userId, userId)))
    .map(({ letter }) => letter.kind)
    .filter((kind) => kind.startsWith('card_'));
const waiting = async (customer: string) =>
  (await h.db.$count(cardRemovals, eq(cardRemovals.customer, customer))) > 0;

/** ログインして、生年月日まで入れた会員。 */
async function member() {
  const email = `${randomUUID()}@example.com`;
  const browser = s.browser();
  await browser.login(email);
  const [user] = await h.db
    .update(users)
    .set({ birthDate: '1990-01-01' })
    .where(eq(users.email, email))
    .returning();
  if (!user) throw new Error('会員ができていません');
  const { game } = await h.newGame();
  await h.core.connect(user.id, game.id, GAME_ORIGIN);
  return { email, browser, userId: user.id, gameId: game.id };
}
type Member = Awaited<ReturnType<typeof member>>;

/** 支払いの画面を開く。 */
async function open(
  { userId, gameId }: Member,
  browser: Browser,
  { product = 'gacha', draws = 1, otherCard = false } = {},
) {
  const order = await h.core.createOrder(
    userId,
    { gameId, origin: GAME_ORIGIN, product, ...(product === 'gacha' ? { draws } : {}) },
    randomUUID(),
    { country: 'JP', browser: browser.cookies.get('card-browser') ?? null },
  );
  const path = `/app/orders/${order.id}/checkout`;
  const response = await browser.request('POST', path, otherCard ? { otherCard } : {});
  const view = (await response.json()) as CheckoutView;
  return { ...order, status: response.status, view, use: h.provider.cardUses.get(order.id) };
}
type Opened = Awaited<ReturnType<typeof open>>;

/** 開いた画面で払う。引き落としたら、その知らせまで届く。引き落とさなければ、わけを返す。 */
async function pay(
  { id, amount, use }: Opened,
  {
    isSaving = false,
    authentication = 'authenticated',
    country = 'JP',
    cardId = `card_${id}`,
    isSettled = true,
  } = {},
) {
  const customer =
    use?.kind === 'saved' ? use.customer : use ? h.provider.newCustomer(isSaving) : null;
  const result = await h.authorize(id, amount, country, cardId, { authentication, customer });
  if (h.provider.captured.includes(`pay_${id}`)) await h.pay(id, amount);
  if (isSettled) await settle();
  return 'reason' in result ? result.reason : result.status;
}
const payNow = async (who: Member, browser: Browser) => pay(await open(who, browser));

/** カードを1枚残した会員。 */
async function saver() {
  const who = await member();
  await pay(await open(who, who.browser), { isSaving: true });
  const customer = (await cardOf(who.userId))?.customer ?? '';
  expect(customer).not.toBe('');
  return { ...who, customer };
}
/** ほかの処理が、押さえた行を待ち始めるまで待つ。 */
const waitForLock = () =>
  vi.waitFor(async () => {
    const waiting = sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    expect((await h.db.execute(waiting)).rows).not.toHaveLength(0);
  });
/** 同じ会員で、別のブラウザに入る。 */
async function elsewhere({ email }: Member) {
  const browser = s.browser();
  await browser.login(email);
  return browser;
}
async function allow(browser: Browser) {
  await browser.request('POST', '/app/me/card/code');
  return browser.request('POST', '/app/me/card/use', { code: s.sent.at(-1)?.code });
}

describe('残す', () => {
  test('TC-215-01: 残すと選んで買うと、次の画面にそのカードが出る。選ばなければ残らず、会社の側のカードも外す', async () => {
    const who = await member();
    const first = await open(who, who.browser);
    expect(first.use).toMatchObject({ kind: 'offer' });
    expect(first.view.savedCard).toBeNull();
    await pay(first);
    expect(await cardOf(who.userId)).toBeUndefined();
    expect(h.provider.customers.size).toBe(0);

    await pay(await open(who, who.browser), { isSaving: true });
    const saved = await cardOf(who.userId);
    expect(saved).toMatchObject({ termsVersion: expect.any(String) as string });
    expect(await lettersOf(who.userId)).toEqual(['card_saved']);
    const next = await open(who, who.browser);
    expect(next.use).toEqual({ kind: 'saved', customer: saved?.customer });
    expect(next.view.savedCard).toBe('shown');
    expect(await pay(next)).toBe('applied');
    // 別のカードで払うと選べば、残したカードも、残すかを選ぶ欄も出さない。
    const other = await open(who, who.browser, { otherCard: true });
    expect([other.use, other.view.savedCard]).toEqual([undefined, null]);
    expect(await pay(other)).toBe('applied');
  });

  test('TC-215-02: 本人確認の済んでいない支払いでは、買えても、カードは残らない', async () => {
    const who = await member();
    for (const authentication of ['not_supported', 'attempt_acknowledged', 'processing_error']) {
      const opened = await open(who, who.browser);
      expect(await pay(opened, { isSaving: true, authentication })).toBe('applied');
      expect((await rowOf(opened.id))?.status).toBe('paid');
    }
    expect(await cardOf(who.userId)).toBeUndefined();
    expect(h.provider.customers.size).toBe(0);
  });

  test('TC-215-03: 断った支払いでは、カードは残らず、会社の側からも外す', async () => {
    const who = await member();
    const opened = await open(who, who.browser);
    expect(await pay(opened, { isSaving: true, country: 'US' })).toBe('card_country');
    expect(await cardOf(who.userId)).toBeUndefined();
    expect(h.provider.customers.size).toBe(0);
    expect((await rowOf(opened.id))?.newCustomer).toBeNull();
  });

  test('TC-215-23: カードの1か月の上限を超えた支払いと、止めたカードでの支払いでは、残すと選んでも残らない', async () => {
    const who = await member();
    const cardId = `card_${randomUUID()}`;
    const buy = async (isSaving: boolean, { browser, ...own } = who) => {
      const opened = await open({ browser, ...own }, browser, { draws: 30 });
      return { ...opened, result: await pay(opened, { isSaving, cardId }) };
    };
    const first = await buy(false);
    expect([(await buy(false)).result, (await buy(false)).result]).toEqual(['applied', 'applied']);
    expect((await buy(true)).result).toBe('card_limit');
    expect([await cardOf(who.userId), h.provider.customers.size]).toEqual([undefined, 0]);
    await h.risk('payment.disputed', first.id);
    const other = await member();
    expect((await buy(true, other)).result).toBe('card_stopped');
    expect([await cardOf(other.userId), h.provider.customers.size]).toEqual([undefined, 0]);
  });

  test('TC-215-24: 引き落とすと、見回りを待たずに、列の仕事でカードが残る', async () => {
    const who = await member();
    const work = () => h.core.workQueue({ once: true, kinds: ['saved_cards'] });
    while ((await work()) > 0);
    await pay(await open(who, who.browser), { isSaving: true, isSettled: false });
    expect(await cardOf(who.userId)).toBeUndefined();
    while ((await work()) > 0);
    expect(await cardOf(who.userId)).toBeDefined();
  });

  test('TC-215-25: 残すかが決まる前に退会すると、残らず、会社の側からも外す', async () => {
    const who = await member();
    await pay(await open(who, who.browser), { isSaving: true, isSettled: false });
    await h.core.deleteMe(who.userId);
    await settle();
    expect([await cardOf(who.userId), h.provider.customers.size]).toEqual([undefined, 0]);
  });

  test('TC-215-46: 見回りがもう外すことにした分は、あとから支払いの知らせが届いても残さない', async () => {
    const who = await member();
    await pay(await open(who, who.browser), { isSaving: true, isSettled: false });
    const [customer = ''] = h.provider.customers.keys();
    await h.db.insert(cardRemovals).values({ customer, provider: 'fake' });
    await settle();
    expect([await cardOf(who.userId), h.provider.customers.size]).toEqual([undefined, 0]);
  });

  test('TC-215-26: 引き落とした知らせが2日届かなければ、残さずに外す', async () => {
    const who = await member();
    const opened = await open(who, who.browser);
    const customer = h.provider.newCustomer(true);
    await h.authorize(opened.id, opened.amount, 'JP', undefined, {
      ...{ customer, authentication: 'authenticated' },
    });
    await settle();
    expect(h.provider.customers.has(customer)).toBe(true);
    const old = { submittedAt: new Date(Date.now() - 3 * DAY) };
    await h.db.update(orders).set(old).where(eq(orders.id, opened.id));
    await settle();
    expect(h.provider.customers.has(customer)).toBe(false);
    expect((await rowOf(opened.id))?.newCustomer).toBeNull();
  });

  test('TC-215-04: 2つのブラウザから同時に残しても、残るのは1枚で、もう1枚は会社の側からも外す', async () => {
    const who = await member();
    const second = await elsewhere(who);
    const both = [await open(who, who.browser), await open(who, second)];
    await Promise.all(both.map((opened) => pay(opened, { isSaving: true })));
    await settle();
    const saved = await cardOf(who.userId);
    expect([...h.provider.customers.keys()]).toEqual([saved?.customer]);
  });

  test('TC-215-05: 払っている間に「すべての端末でログアウト」を押すと、カードは残っても、確認コードを入れるまで使えない', async () => {
    const who = await member();
    const opened = await open(who, who.browser);
    const other = await elsewhere(who);
    await other.request('POST', '/app/me/sign-out-everywhere');
    await pay(opened, { isSaving: true });
    await who.browser.login(who.email);
    expect((await open(who, who.browser)).view.savedCard).toBe('new_browser');
  });
});

describe('使ってよいブラウザ', () => {
  test('TC-215-06: 別のブラウザには出さない。番号を入れれば買え、カード用の確認コードを入れると出る', async () => {
    const who = await saver();
    const browser = await elsewhere(who);
    const plain = await open(who, browser);
    expect([plain.use, plain.view.savedCard]).toEqual([undefined, 'new_browser']);
    expect(await pay(plain)).toBe('applied');
    expect((await allow(browser)).status).toBe(204);
    expect((await open(who, browser)).use).toEqual({ kind: 'saved', customer: who.customer });
    expect(await lettersOf(who.userId)).toEqual(['card_saved', 'card_browser']);
  });

  test('TC-215-07: ほかの用の確認コード、間違えたコード、2回目のコードでは、使えるようにならない', async () => {
    const who = await saver();
    const browser = await elsewhere(who);
    const use = async (code: string | undefined) =>
      (await browser.request('POST', '/app/me/card/use', { code })).status;
    const codes: (string | undefined)[] = [s.sent.at(-1)?.code];
    for (const path of ['unlink', 'leave']) {
      await browser.request('POST', `/app/me/${path}/code`);
      codes.push(s.sent.at(-1)?.code);
    }
    for (const code of codes) expect(await use(code)).toBe(400);
    expect((await open(who, browser)).view.savedCard).toBe('new_browser');

    expect((await allow(browser)).status).toBe(204);
    const third = await elsewhere(who);
    // ほかのブラウザで使ったコードも、そのブラウザだけのもの。
    const used = s.sent.findLast(({ before }) => before === 'card')?.code;
    expect((await third.request('POST', '/app/me/card/use', { code: used })).status).toBe(400);
  });

  test('TC-215-08: つないで10日の SSO で入り直しても、カードは使えるようにならない', async () => {
    const who = await saver();
    const person = { id: randomUUID() };
    const browser = s.browser();
    await browser.come('line', person);
    await browser.post('link/code', { email: who.email });
    await browser.post('link', { otp: s.sent.at(-1)?.code });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * DAY });
    const again = s.browser();
    await again.come('line', person);
    expect((await again.me())?.email).toBe(who.email);
    expect((await open(who, again)).view.savedCard).toBe('new_browser');
    const entry = await again.request('POST', '/app/me/card/sso', { provider: 'line' });
    expect(entry.status).toBe(404);
  });

  test('TC-215-09: 開いたままの画面の続きを、ほかのブラウザには渡さない', async () => {
    const who = await saver();
    const shown = await open(who, who.browser);
    const offered = await member();
    const offer = await open(offered, offered.browser);
    for (const [owner, opened] of [
      [who, shown],
      [offered, offer],
    ] as const) {
      const other = await elsewhere(owner);
      const path = `/app/orders/${opened.id}/checkout`;
      expect((await other.request('POST', path, {})).status).toBe(409);
      expect((await owner.browser.request('POST', path, {})).status).toBe(200);
    }
    // ずっと残る品は、開いたままの注文を使い回す。ほかのブラウザでは、新しく作る。
    const mine = await open(who, who.browser, { product: 'stage2' });
    expect((await open(who, who.browser, { product: 'stage2' })).id).toBe(mine.id);
    const other = await elsewhere(who);
    const theirs = await open(who, other, { product: 'stage2' });
    expect(theirs.id).not.toBe(mine.id);
    expect(theirs.use).toBeUndefined();
  });

  test('TC-215-10: 使えるブラウザは10台まで。増やすと、古いものから使えなくなる', async () => {
    const who = await saver();
    const old = { customer: who.customer, createdAt: new Date(Date.now() - HOUR) };
    const marks = Array.from({ length: 9 }, (_, i) => ({ ...old, mark: `old-${i}` }));
    await h.db.insert(savedCardBrowsers).values(marks);
    const first = eq(savedCardBrowsers.mark, 'old-0');
    await h.db
      .update(savedCardBrowsers)
      .set({ createdAt: new Date(0) })
      .where(and(first, eq(savedCardBrowsers.customer, who.customer)));
    await allow(await elsewhere(who));
    const left = await h.db
      .select()
      .from(savedCardBrowsers)
      .where(eq(savedCardBrowsers.customer, who.customer));
    expect(left).toHaveLength(10);
    expect(left.map(({ mark }) => mark)).not.toContain('old-0');
  });

  test('TC-215-11: 別のブラウザで残したカードは、ほかのブラウザに出ず、知らせが届く。消して残し直すと、残し直したブラウザにだけ出る', async () => {
    const who = await member();
    const other = await elsewhere(who);
    await pay(await open(who, other), { isSaving: true });
    expect(await lettersOf(who.userId)).toEqual(['card_saved']);
    expect((await open(who, who.browser)).use).toBeUndefined();
    expect((await who.browser.request('DELETE', '/app/me/card')).status).toBe(204);
    await pay(await open(who, who.browser), { isSaving: true });
    expect((await open(who, who.browser)).view.savedCard).toBe('shown');
    expect((await open(who, other)).view.savedCard).toBe('new_browser');
  });

  test('TC-215-12: ブラウザの印は、画面のスクリプトから読めず、サーバーには読めない形でだけ残る', async () => {
    const who = await saver();
    const token = who.browser.cookies.get('card-browser') ?? '';
    const [row] = await h.db
      .select()
      .from(savedCardBrowsers)
      .where(eq(savedCardBrowsers.customer, who.customer));
    expect(token.length).toBeGreaterThan(40);
    expect(row?.mark).not.toContain(token);
    const other = await elsewhere(who);
    const response = await other.request('POST', '/app/me/card/use', { code: '000000' });
    const line = response.headers.getSetCookie().find((one) => one.startsWith('card-browser='));
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/SameSite=Strict/i);
    expect(line).toMatch(/Path=\/app/i);
  });
});

describe('引き落とす直前', () => {
  test('TC-215-13: 本人確認が済んでいなければ、残したカードからは引き落とさず、枠を放す', async () => {
    const who = await saver();
    for (const authentication of ['attempt_acknowledged', 'not_supported', '']) {
      const opened = await open(who, who.browser);
      expect(await pay(opened, { authentication })).toBe('saved_card');
      expect(h.provider.released).toContain(`pay_${opened.id}`);
      const order = await who.browser.request('GET', `/app/orders/${opened.id}`);
      expect(await order.json()).toMatchObject({ status: 'canceled', refused: 'saved_card' });
    }
  });

  test.each([
    ['すべての端末でログアウト', (b: Browser) => b.request('POST', '/app/me/sign-out-everywhere')],
    ['カードの削除', (b: Browser) => b.request('DELETE', '/app/me/card')],
    [
      'ログイン方法を外す',
      async (b: Browser, { email }: Member) => {
        await b.come('line', { id: randomUUID() });
        await b.post('link/code', { email });
        await b.post('link', { otp: s.sent.at(-1)?.code });
        const me = (await (await b.request('GET', '/app/me')).json()) as {
          linked: { id: string }[];
        };
        await b.request('POST', '/app/me/unlink/code');
        const code = s.sent.at(-1)?.code;
        return b.request('POST', '/app/me/unlink', { link: me.linked[0]?.id, code });
      },
    ],
  ])(
    'TC-215-14: 開いたままの画面では、別の端末で%sを済ませたあとは、引き落とさない',
    async (_, act) => {
      const who = await saver();
      const opened = await open(who, who.browser);
      // 押した端末が、カードを使えるままでも同じ。
      const other = await elsewhere(who);
      expect((await allow(other)).status).toBe(204);
      expect((await act(other, who)).status).toBe(204);
      expect(await pay(opened)).toBe('saved_card');
      expect(h.provider.captured).not.toContain(`pay_${opened.id}`);
    },
  );

  test('TC-215-15: 「すべての端末でログアウト」を押したブラウザは使えるままで、ほかは使えなくなる。カードは残る', async () => {
    const who = await saver();
    const other = await elsewhere(who);
    await allow(other);
    await other.request('POST', '/app/me/sign-out-everywhere');
    await other.login(who.email);
    await who.browser.login(who.email);
    expect((await open(who, other)).view.savedCard).toBe('shown');
    expect((await open(who, who.browser)).view.savedCard).toBe('new_browser');
  });

  test('TC-215-16: 残したカードは、1日に決めた回数まで。同時に払っても超えず、超えたら番号を入れて買える', async () => {
    const who = await saver();
    expect(await payNow(who, who.browser)).toBe('applied');
    const many = [];
    for (let times = 0; times < PER_DAY + 1; times += 1) many.push(await open(who, who.browser));
    const results = await Promise.all(many.map((opened) => pay(opened)));
    expect(results.filter((one) => one === 'applied')).toHaveLength(PER_DAY - 1);
    expect(results.filter((one) => one === 'saved_card')).toHaveLength(2);
    const next = await open(who, who.browser);
    expect([next.use, next.view.savedCard]).toEqual([undefined, 'spent']);
    expect(await pay(next)).toBe('applied');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    expect((await open(who, who.browser)).view.savedCard).toBe('shown');
  });
});

describe('消す', () => {
  test('TC-215-29: 日付が変わる前に入力を済ませた分も、引き落とす途中なら回数に入れる', async () => {
    const who = await saver();
    // 日本で日付が変わる時刻。
    const midnight = (Math.floor(Date.now() / DAY) + 2) * DAY - 9 * HOUR;
    vi.useFakeTimers({ toFake: ['Date'], now: midnight - 2 * 60_000 });
    const many = [];
    for (let times = 0; times < PER_DAY + 2; times += 1) many.push(await open(who, who.browser));
    for (const { id } of many) await who.browser.request('POST', `/app/orders/${id}/submitted`);
    vi.setSystemTime(midnight + 3 * 60_000);
    const results = [];
    for (const { id, amount, use } of many) {
      const customer = use?.kind === 'saved' ? use.customer : null;
      const more = { authentication: 'authenticated', customer };
      results.push((await h.authorize(id, amount, 'JP', undefined, more)).status);
    }
    expect(results.filter((one) => one === 'applied')).toHaveLength(PER_DAY);
  });

  test('TC-264-29: 断った枠を放せたか分からない間は、注文を取り消しても、残したカードの回数に入れる', async () => {
    const who = await saver();
    const many = [];
    for (let times = 0; times < PER_DAY + 1; times += 1) many.push(await open(who, who.browser));
    const [last, ...refused] = many as [Opened, ...Opened[]];
    const release = h.provider.cancelAuthorization.bind(h.provider);
    h.provider.cancelAuthorization = () => Promise.reject(new Error('offline'));
    for (const { id, amount, use } of refused) {
      const customer = use?.kind === 'saved' ? use.customer : null;
      const more = { authentication: 'authenticated', customer } as const;
      await expect(h.authorize(id, amount, 'US', undefined, more)).rejects.toThrow('offline');
      await h.core.cancelOrder(who.userId, id);
    }
    h.provider.cancelAuthorization = release;
    expect(await pay(last)).toBe('saved_card');
  });

  test('TC-215-30: ずっと残る品でも、別のカードを選ぶと、開いたままの残したカードの画面には戻らない', async () => {
    const who = await saver();
    const shown = await open(who, who.browser, { product: 'stage2' });
    expect(shown.view.savedCard).toBe('shown');
    const path = `/app/orders/${shown.id}/checkout`;
    expect((await who.browser.request('POST', path, { otherCard: true })).status).toBe(409);
    const input = { gameId: who.gameId, origin: GAME_ORIGIN, product: 'stage2' };
    const other = await h.core.createOrder(
      ...([who.userId, { ...input, otherCard: true }, randomUUID()] as const),
      { country: 'JP', browser: who.browser.cookies.get('card-browser') ?? null },
    );
    expect(other.id).not.toBe(shown.id);
  });

  test('TC-215-17: 本人が消すと、その場で使えなくなり、会社の側からも外す。注文にも顧客の番号を残さない', async () => {
    const who = await saver();
    const paid = await open(who, who.browser);
    await pay(paid);
    const view = async () =>
      (await (await who.browser.request('GET', '/app/me/card')).json()) as SavedCardView;
    expect((await view()).saved?.card).toMatchObject({ last4: '4242' });
    await who.browser.request('DELETE', '/app/me/card');
    expect((await view()).saved).toBeNull();
    expect((await rowOf(paid.id))?.savedCustomer).toBeNull();
    await settle();
    expect(h.provider.customers.has(who.customer)).toBe(false);
    expect(await waiting(who.customer)).toBe(false);
    expect((await who.browser.request('DELETE', '/app/me/card')).status).toBe(404);
  });

  test('TC-217-04: 消す前に開いた支払いの画面で払い終えても、引き落とさず、もう一度会社の側を空にする', async () => {
    const who = await saver();
    const opened = await open(who, who.browser);
    expect(opened.use).toMatchObject({ kind: 'saved', customer: who.customer });
    await who.browser.request('DELETE', '/app/me/card');
    await settle();
    expect(await waiting(who.customer)).toBe(false);
    const forget = vi.spyOn(h.provider, 'forgetCards');
    await pay(opened);
    expect(await rowOf(opened.id)).toMatchObject({ refusedReason: 'saved_card' });
    expect(h.provider.captured).not.toContain(`pay_${opened.id}`);
    expect(forget.mock.calls).toEqual([[who.customer]]);
    expect(await waiting(who.customer)).toBe(false);
    forget.mockRestore();

    // 消していないカードで払ったときは、外さない。
    const other = await saver();
    await pay(await open(other, other.browser));
    expect(h.provider.customers.has(other.customer)).toBe(true);
  });

  test('TC-220-01: 会社の側を空にしている最中に払い終えた知らせが届いても、もう一度空にする', async () => {
    const who = await saver();
    const opened = await open(who, who.browser);
    await who.browser.request('DELETE', '/app/me/card');
    const forgetCards = h.provider.forgetCards.bind(h.provider);
    const forget = vi.spyOn(h.provider, 'forgetCards');
    forget.mockImplementationOnce(async (customer) => {
      await forgetCards(customer);
      await pay(opened, { isSettled: false });
    });
    const isThis = eq(cardRemovals.customer, who.customer);
    await h.db.update(cardRemovals).set({ toldAt: new Date() }).where(isThis);
    await settle();
    expect(await h.db.query.cardRemovals.findFirst({ where: isThis })).toMatchObject({
      toldAt: null,
    });
    await settle();
    expect(forget.mock.calls).toEqual([[who.customer], [who.customer]]);
    expect(await waiting(who.customer)).toBe(false);
    forget.mockRestore();
  });

  test('TC-220-02: 古い注文から顧客の番号を消したあとで知らせが届いても、いま使っているカードは外さない', async () => {
    const who = await saver();
    const opened = await open(who, who.browser);
    await h.db.update(orders).set({ savedCustomer: null }).where(eq(orders.id, opened.id));
    await pay(opened);
    await settle();
    expect(h.provider.customers.has(who.customer)).toBe(true);
    expect(await cardOf(who.userId)).toBeDefined();
  });

  test.each(['削除', '退会'])(
    'TC-215-27: %sが支払いの通知と重なっても、どちらも終わる',
    async (kind) => {
      const who = await saver();
      const { id } = await open(who, who.browser);
      let removing: Promise<unknown> = Promise.resolve();
      // 支払いの通知と同じ順に、注文、カードの順で押さえる。
      await h.db.transaction(async (tx) => {
        await tx.select().from(orders).where(eq(orders.id, id)).for('update');
        removing =
          kind === '削除' ? h.core.removeSavedCard(who.userId) : h.core.deleteMe(who.userId);
        await waitForLock();
        const isMine = eq(savedCards.userId, who.userId);
        await tx.select().from(savedCards).where(isMine).for('share');
      });
      await removing;
      expect(await cardOf(who.userId)).toBeUndefined();
    },
  );

  test.each(['削除', '退会'])(
    'TC-215-40: %sが、会員の行を待つほかの通知と重なっても、どちらも終わる',
    async (kind) => {
      const who = await saver();
      const paid = await open(who, who.browser);
      await pay(paid);
      let removing: Promise<unknown> = Promise.resolve();
      await h.db.transaction(async (tx) => {
        await tx.select().from(orders).where(eq(orders.id, paid.id)).for('update');
        removing =
          kind === '削除' ? h.core.removeSavedCard(who.userId) : h.core.deleteMe(who.userId);
        await waitForLock();
        // 申し立ての通知は、注文のあとで会員の行を変える。
        await tx.select().from(users).where(eq(users.id, who.userId)).for('no key update');
      });
      await removing;
      expect(await cardOf(who.userId)).toBeUndefined();
    },
  );

  test('TC-215-47: 支払いの画面を開くのと削除が重なっても、どちらも終わり、注文に顧客の番号は残らない', async () => {
    const who = await saver();
    const { id } = await open(who, who.browser);
    let removing: Promise<unknown> = Promise.resolve();
    // 支払いの画面を開くときは、会員を押さえ、カードを見て、注文に書く。
    await h.db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, who.userId)).for('no key update');
      removing = h.core.removeSavedCard(who.userId);
      await waitForLock();
      await tx.select().from(savedCards).where(eq(savedCards.userId, who.userId)).for('update');
      await tx.update(orders).set({ savedCustomer: who.customer }).where(eq(orders.id, id));
    });
    await removing;
    expect(await cardOf(who.userId)).toBeUndefined();
    expect((await rowOf(id))?.savedCustomer).toBeNull();
  });

  test.each(['削除', '退会'])(
    'TC-215-49: 残すカードを決めている途中に%sが重なっても、どちらも終わり、カードは残らない',
    async (kind) => {
      const who = await saver();
      const again = await open(who, who.browser, { otherCard: true });
      await pay(again);
      const customer = h.provider.newCustomer(true);
      await h.db.update(orders).set({ newCustomer: customer }).where(eq(orders.id, again.id));
      let both: Promise<unknown> = Promise.resolve();
      await h.db.transaction(async (tx) => {
        await tx.select().from(users).where(eq(users.id, who.userId)).for('no key update');
        const settling = settle();
        await waitForLock();
        const removing =
          kind === '削除' ? h.core.removeSavedCard(who.userId) : h.core.deleteMe(who.userId);
        both = Promise.all([settling, removing]);
        both.catch(() => undefined);
        await new Promise((done) => setTimeout(done, 200));
      });
      await both;
      await settle();
      expect(await cardOf(who.userId)).toBeUndefined();
      expect(h.provider.customers.size).toBe(0);
    },
  );

  test('TC-215-48: 退会の途中で作られた注文も、取り消す', async () => {
    const who = await member();
    const row = await rowOf((await open(who, who.browser)).id);
    const id = randomUUID();
    let leaving: Promise<unknown> = Promise.resolve();
    await h.db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, who.userId)).for('key share');
      leaving = h.core.deleteMe(who.userId);
      await waitForLock();
      if (row) await tx.insert(orders).values({ ...row, id, idempotencyKey: id });
    });
    await leaving;
    expect((await rowOf(id))?.status).toBe('canceled');
  });

  /** アドレスを変える。変えたあとのアドレスを返す。 */
  async function changeEmail({ email, browser }: Member) {
    const next = `${randomUUID()}@example.com`;
    expect((await browser.request('POST', '/app/me/email/code', { email: next })).status).toBe(204);
    const [code, newCode] = [email, next].map(
      (to) => s.sent.findLast((one) => one.email === to)?.code,
    );
    const answer = await browser.request('POST', '/app/me/email', { code, newCode });
    expect(answer.status).toBe(204);
    return next;
  }

  test('TC-254-21: アドレスを変えると、残したカードが消える。新しいアドレスの確認コードでも使えない', async () => {
    const who = await saver();
    const opened = await open(who, who.browser);
    const email = await changeEmail(who);
    expect(await cardOf(who.userId)).toBeUndefined();
    await settle();
    expect(h.provider.customers.size).toBe(0);
    expect((await allow(who.browser)).status).toBe(404);
    const other = await elsewhere({ ...who, email });
    expect((await allow(other)).status).toBe(404);
    expect((await open(who, other)).use).toMatchObject({ kind: 'offer' });
    // 変える前に開いた画面でも、引き落とさない。
    expect(await pay(opened)).not.toBe('applied');
    // 残し直せば、また使える。
    await pay(await open(who, who.browser), { isSaving: true });
    expect(await cardOf(who.userId)).toBeDefined();
  });

  test('TC-254-22: アドレスを変える前に開いた画面で払ったカードは、残すと選んでも残らない', async () => {
    const [before, during] = [await member(), await member()];
    // 払い終えて、残すかが決まる前に変える。
    await pay(await open(before, before.browser), { isSaving: true, isSettled: false });
    await changeEmail(before);
    await settle();
    // 開いた画面で、変えたあとに払う。
    const opened = await open(during, during.browser);
    await changeEmail(during);
    expect(await pay(opened, { isSaving: true })).toBe('applied');
    for (const { userId } of [before, during]) expect(await cardOf(userId)).toBeUndefined();
    expect(h.provider.customers.size).toBe(0);
  });

  test('TC-215-28: 中身のない頼み方をする前の購入画面には、残したカードを出さない', async () => {
    const who = await saver();
    const order = await h.core.createOrder(
      ...([who.userId, { gameId: who.gameId, origin: GAME_ORIGIN, product: 'stage2' }] as const),
      ...([randomUUID(), { country: 'JP' }] as const),
    );
    const response = await who.browser.request('POST', `/app/orders/${order.id}/checkout`);
    expect(((await response.json()) as CheckoutView).savedCard).toBeNull();
    expect(h.provider.cardUses.get(order.id)).toBeUndefined();
  });

  test('TC-215-18: 会社が応えなければ、カードは読めないと出すだけで、削除はできる', async () => {
    const who = await saver();
    const down = vi.spyOn(h.provider, 'savedCard').mockRejectedValue(new Error('応えない'));
    const response = await who.browser.request('GET', '/app/me/card');
    expect(((await response.json()) as SavedCardView).saved).toMatchObject({ card: null });
    down.mockRestore();
    expect((await who.browser.request('DELETE', '/app/me/card')).status).toBe(204);
  });

  test('TC-215-19: 退会のときに会社が応えなくても会員の情報は消え、外せるまで見回りがやり直す', async () => {
    const who = await saver();
    const unpaid = await open(who, who.browser);
    const down = vi.spyOn(h.provider, 'forgetCards').mockRejectedValue(new Error('応えない'));
    await who.browser.request('POST', '/app/me/leave/code');
    const code = s.sent.at(-1)?.code;
    expect((await who.browser.request('POST', '/app/me/leave', { code })).status).toBe(204);
    expect(await cardOf(who.userId)).toBeUndefined();
    expect(await rowOf(unpaid.id)).toMatchObject({ savedCustomer: null, browserMark: null });
    await expect(settle()).rejects.toThrow('片付けられません');
    expect(await waiting(who.customer)).toBe(true);
    down.mockRestore();
    await settle();
    expect(await waiting(who.customer)).toBe(false);
    expect(h.provider.customers.has(who.customer)).toBe(false);
  });

  test('TC-215-20: 30日たっても外せなければ、運営に1回だけ知らせる', async () => {
    const at = { createdAt: new Date(Date.now() - 31 * DAY), triedAt: new Date() };
    const customer = `cus_${randomUUID()}`;
    await h.db.insert(cardRemovals).values({ customer, provider: 'gone', ...at });
    await h.core.findLostCards();
    await h.core.findLostCards();
    expect(alerts).toEqual([{ kind: 'cards_kept', count: 1 }]);
    await h.db.delete(cardRemovals).where(eq(cardRemovals.customer, customer));
  });

  test('TC-215-21: 途中で止まって控えのない顧客が残っても、見回りが見つけて外す。残したカードには触らない', async () => {
    const who = await saver();
    const made = new Date(Date.now() - 2 * HOUR);
    const kept = h.provider.customers.get(who.customer);
    if (kept) kept.createdAt = made;
    await member().then((other) => open(other, other.browser));
    const lost = h.provider.newCustomer(true);
    const found = h.provider.customers.get(lost);
    if (found) found.createdAt = made;
    const sweep = rounds({ core: h.core, db: h.db, revoker: undefined });
    await sweep
      .find(({ name }) => name === 'saved-cards')
      ?.run({
        ...{ signal: new AbortController().signal, onStep: () => undefined },
      });
    expect(h.provider.customers.has(lost)).toBe(false);
    expect(h.provider.customers.has(who.customer)).toBe(true);
  });
});

test('TC-215-22: 回数を決めていなければ、カードを残すかを聞かず、印の Cookie も渡さない', async () => {
  const { temporaryHarness } = await import('./support/harness.ts');
  const off = await temporaryHarness({});
  const { game } = await off.newGame();
  const player = await off.newPlayer(game.id);
  const order = await off.order(player, 'stage2');
  const view = await off.core.startCheckout(player.userId, order.id, { browser: 'x' });
  expect(view.savedCard).toBeNull();
  expect(off.provider.cardUses.get(order.id)).toBeUndefined();
  expect(off.core.savesCards).toBe(false);
});
