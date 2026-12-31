/** マイページから、持ち物を見る、連携を外す、すべての端末でログアウトする、退会する。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { schema } from '@game-api/db';
import { by, createHarness, GAME_ORIGIN } from './support/harness.ts';
import { createService } from './support/service.ts';

async function setup() {
  const h = await createHarness();
  onTestFinished(h.close);
  const s = createService(h);
  type Page = Awaited<ReturnType<ReturnType<typeof s.device>['openAccount']>>;
  const logIn = async (page: Page, email: string) => {
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', s.codes.get(email) ?? '');
    await page.press('ログイン');
  };
  /** 名前の違うゲームを作る。 */
  const newGame = async (name: string) => {
    const { game, developer } = await h.newGame();
    await h.db.update(schema.games).set({ name }).where(eq(schema.games.id, game.id));
    return { ...game, developer };
  };
  const email = `${randomUUID()}@example.com`;
  const userId = await h.newUser({ email });
  /** 別の端末でマイページを開く。 */
  const open = async (as = email) => {
    const browser = s.device();
    const page = await browser.openAccount();
    await logIn(page, as);
    await page.see('連携中のゲームと持ち物');
    return { ...page, reopen: () => browser.openAccount() };
  };
  /** 退会の欄を開いてから、番号を受け取って、入れるまで。 */
  const leave = async (page: Awaited<ReturnType<typeof open>>) => {
    await page.press('確認コードを送る');
    await page.see(`${email} に届いた6桁の番号`);
    await page.type('recheck-code', s.recheckCodes.get(email) ?? '');
    await page.press('この内容で退会する');
  };
  const find = () => h.db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  const player = (gameId: string) => h.newPlayer(gameId, userId);
  return {
    ...h,
    app: s.app,
    outage: s.outage,
    recheckCodes: s.recheckCodes,
    newGame,
    open,
    leave,
    email,
    userId,
    find,
    player,
  };
}

describe('マイページでの、連携と退会', () => {
  test('TC-38-01: つないだゲームと持ち物が出て、連携を外すとゲームからの呼び出しが止まる', async () => {
    const t = await setup();
    const [castle, sea] = [await t.newGame('城への道'), await t.newGame('海の底')];
    const player = await t.player(castle.id);
    await t.buy(player, 'stage2');
    await t.buy(player, 'gacha', { draws: 5 });
    await t.player(sea.id);
    const page = await t.open();
    const shown = await page.see('海の底');
    expect(shown).toMatch(/城への道.*に連携/);
    expect(shown).toContain('ステージ2 ×1');
    expect(shown).toContain('使える持ち物はありません');

    // 1回押しただけでは外れない。何が起きるかを見せ、やめることもできる。
    const own = [...page.document.querySelectorAll('article')].find((one) =>
      one.textContent.includes('城への道'),
    );
    const press = (label: string) =>
      [...(own?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label)?.click();
    press('連携を解除');
    await page.see('「城への道」で、あなたの持ち物を使えなくなります');
    press('やめておく');
    await page.wait(() => expect(own?.textContent).not.toContain('使えなくなります'));
    expect(await t.core.listItems(player.id)).not.toEqual([]);
    press('連携を解除');
    await page.see('この連携を解除する');
    press('この連携を解除する');
    // 外したあとも、持ち物が残っていることが分かる。
    expect(await page.see('連携を解除しています')).toContain('ステージ2 ×1');
    const call = await t.app.request(`/v1/orders/${randomUUID()}`, {
      headers: { authorization: `Bearer ${player.token}`, origin: player.origin },
    });
    expect(call.status).toBe(401);
    // 端末に残る証明を、開いた場で消せる。この端末で遊んでいたかは分からないので、選んでもらう。
    const [link] = page.document.querySelectorAll<HTMLAnchorElement>('a[target="_blank"]');
    expect(link?.textContent).toBe('「城への道」を開いて記録を消す');
    expect(link?.href).toBe(`${GAME_ORIGIN}/my-game/#purchase=%22recheck%22`);
    // 運営が止めたゲームのページには、案内しない。
    expect((await t.core.listConnections(t.userId))[1]?.game.urls).toHaveLength(1);
    await t.core.setGameStatus(castle.id, 'suspended', by('確認'));
    const shownGames = await t.core.listConnections(t.userId);
    expect(shownGames.find(({ game }) => game.id === castle.id)?.game.urls).toEqual([]);
  });

  test('TC-38-02: すべての端末でログアウトすると、ほかの端末とゲームも切れ、終わったと分かる', async () => {
    const t = await setup();
    const player = await t.player((await t.newGame('城への道')).id);
    await t.buy(player, 'stage2');
    const [page, other] = [await t.open(), await t.open()];
    await page.press('すべての端末でログアウト');
    await page.see('この端末を含むすべての端末で');
    await page.press('すべてログアウトする');
    await page.see('すべての端末でログアウトしました');
    for (const one of [page, other]) {
      await (await one.reopen()).see('メールアドレス');
    }
    await page.press('ログインの画面へ');
    await page.see('メールアドレス');
    expect(await t.db.$count(schema.userSessions, eq(schema.userSessions.userId, t.userId))).toBe(
      0,
    );
    // 持ち物は、そのまま。
    expect((await t.open()).document.body.textContent).toContain('ステージ2 ×1');
  });

  test('TC-38-03: 退会の前に、使えなくなる品がすべて出て、退会すると入れなくなる', async () => {
    const t = await setup();
    const [castle, sea] = [await t.newGame('城への道'), await t.newGame('海の底')];
    await t.buy(await t.player(castle.id), 'stage2');
    await t.buy(await t.player(sea.id), 'stage2');
    // 連携を外したゲームの持ち物も、退会するとなくなる。
    await t.core.disconnect(t.userId, sea.id);
    const page = await t.open();
    await page.press('退会する');
    const asked = await page.see('次の持ち物がすべて使えなくなります');
    const lost = [...page.document.querySelectorAll('.confirm li')].map((li) => li.textContent);
    expect(lost.sort()).toEqual(['城への道: ステージ2 ×1', '海の底: ステージ2 ×1'].sort());
    expect(asked).toContain('登録し直しても、戻りません');
    expect(asked).not.toContain('開発者として登録しているので');
    await page.press('やめておく');
    expect(await t.find()).toMatchObject({ deletedAt: null });

    await page.press('退会する');
    await t.leave(page);
    await page.see('退会しました');
    const links = [...page.document.querySelectorAll('a[target="_blank"]')];
    expect(links.map(({ textContent }) => textContent).sort()).toEqual([
      '「城への道」を開いて記録を消す',
      '「海の底」を開いて記録を消す',
    ]);
    expect(await t.find()).toMatchObject({ email: null, birthDate: null });
    expect((await t.find())?.deletedAt).not.toBeNull();
    await (await page.reopen()).see('メールアドレス');
  });

  test('TC-38-04: 開発者には販売も止まると知らせ、試しに買った品は数えない', async () => {
    const t = await setup();
    const game = await t.newGame('城への道');
    await t.db
      .update(schema.developers)
      .set({ userId: t.userId })
      .where(eq(schema.developers.id, game.developer.developerId));
    const tester = await t.newPlayer(game.id, t.userId, 'http://localhost:5173');
    await t.buy(tester, 'stage2');
    const page = await t.open();
    expect(await page.see('城への道')).toContain('使える持ち物はありません');
    await page.press('退会する');
    expect(await page.see('開発者として登録しているので')).toContain(
      '使えなくなる持ち物はありません',
    );
    await t.leave(page);
    await page.see('退会しました');
    const owner = await t.db.query.developers.findFirst({
      where: eq(schema.developers.id, game.developer.developerId),
    });
    expect(owner?.closedAt).not.toBeNull();
  });

  test('TC-38-05: 確かめられなかったら退会のボタンを出さず、わけを出す。済んでいたら、済んだと出す', async () => {
    const t = await setup();
    const page = await t.open();
    const alerts = () =>
      [...page.document.querySelectorAll('.confirm [role=alert]')].map((one) => one.textContent);
    await t.core.setMemberStatus(t.userId, 'suspended', by('確認'));
    await page.press('退会する');
    await page.wait(() => expect(alerts().join('')).not.toBe(''));
    expect(page.document.body.textContent).not.toContain('確認コードを送る');
    expect(await t.find()).toMatchObject({ deletedAt: null });

    await t.core.setMemberStatus(t.userId, 'active', by('確認'));
    const again = await t.open();
    await again.press('退会する');
    await again.see('使えなくなる持ち物はありません');
    // 返事が届かなかったときや、ほかの端末で先に退会したときも、終わったと分かる。
    await t.core.deleteMe(t.userId);
    await again.press('確認コードを送る');
    await again.see('すでにログアウトしているか、退会しています');
  });

  test('TC-202-07: 番号を送れなかったときと、間違えたときは、わけを出し、もう一度送れる', async () => {
    const t = await setup();
    const page = await t.open();
    await page.press('退会する');
    t.outage.mail = true;
    await page.press('確認コードを送る');
    await page.see('確認コードを送信できませんでした');
    await page.see('前に届いた確認コードがあっても、もう使えません');
    t.outage.mail = false;
    await page.press('確認コードを送る');
    await page.see(`${t.email} に届いた6桁の番号`);
    await page.type('recheck-code', '00000x');
    await page.press('この内容で退会する');
    expect(await t.find()).toMatchObject({ deletedAt: null });
    await page.press('もう一度送る');
    await page.see('新しい確認コードを送りました');
    const code = t.recheckCodes.get(t.email) ?? '';
    t.outage.mail = true;
    await page.press('もう一度送る');
    await page.see('前に届いた確認コードがあっても、もう使えません');
    expect(page.document.activeElement).toBe(page.document.querySelector('[name=recheck-code]'));
    await page.type('recheck-code', code);
    await page.press('この内容で退会する');
    await page.see('確認コードが違います');
    t.outage.mail = false;
    await page.press('もう一度送る');
    await page.see('新しい確認コードを送りました');
    // 欄を閉じても、届いた番号は、送り直さずに入れられる。
    await page.press('やめておく');
    expect(page.document.body.textContent).not.toContain('に届いた6桁の番号');
    await page.press('退会する');
    await page.press('届いた確認コードを入力する');
    await page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    await page.press('この内容で退会する');
    await page.see('退会しました');
  });

  test('TC-38-07: 開いたあとに買った品も、退会の前に出る', async () => {
    const t = await setup();
    const player = await t.player((await t.newGame('城への道')).id);
    const page = await t.open();
    expect(page.document.body.textContent).toContain('使える持ち物はありません');
    await t.buy(player, 'stage2');
    await page.press('退会する');
    await page.see('城への道: ステージ2 ×1');
    // 説明から読めるように、開いた欄へ移る。
    expect(page.document.activeElement?.textContent).toContain('次の持ち物が');
  });

  test('TC-38-08: 出る数は、本人の、いま使える分だけ', async () => {
    const t = await setup();
    const { id } = await t.newGame('城への道');
    const player = await t.player(id);
    const other = await t.newPlayer(id);
    for (const one of [player, other]) await t.buy(one, 'gacha', { draws: 5 });
    await t.buy(other, 'stage2');
    const refunded = await t.buy(player, 'stage2');
    await t.refund(refunded.id, 300);
    const held = await t.buy(player, 'gacha', { draws: 5 });
    await t.risk('payment.disputed', held.id);
    const [used] = await t.core.listItems(player.id);
    if (used?.consumable) await t.core.consumeItem(player.id, used.id, { count: 1 }, randomUUID());

    const [shown] = await t.core.listConnections(t.userId);
    const own = await t.core.listItems(player.id);
    expect(shown?.items).toEqual(own.map(({ name, count }) => ({ name, count })));
    expect(own.reduce((sum, { count }) => sum + count, 0)).toBeLessThanOrEqual(5);
    expect(own.map(({ id: item }) => item)).not.toContain('stage2');
  });

  test('TC-38-09: 持ち物のないゲームや、ほかで先に外したゲームでも、外し終わったと分かる', async () => {
    const t = await setup();
    const game = await t.newGame('海の底');
    await t.player(game.id);
    const page = await t.open();
    expect(page.document.querySelector('article button')?.ariaLabel).toBe('「海の底」の連携を解除');
    await page.press('連携を解除');
    await t.core.disconnect(t.userId, game.id);
    await page.press('この連携を解除する');
    await page.see('連携中のゲームはありません');
    expect(page.document.querySelector('[role=status]')?.textContent).toBe(
      '「海の底」との連携を解除しました',
    );
  });
});
