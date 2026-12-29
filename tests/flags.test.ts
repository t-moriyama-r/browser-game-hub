/** 危ないゲームや品の通報。買う前の人の画面から、運営の「要対応」まで。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  flagInputSchema,
  type CatalogInput,
  type FlagAnswer,
  type FlagInput,
} from '@game-api/contracts';
import { defaultLimits, type OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { createHarness, GAME_ORIGIN, SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const SCAM: FlagInput = { reason: 'scam', comment: '別の所で払えと書いてある' };
const BY = { operatorId: randomUUID(), reason: '見て決めた' };

async function shop() {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  const { developer, game } = await t.newGame();
  const flag = async (input = SCAM, who?: string) =>
    t.core.flagGame(who ?? (await t.newUser()), game.id, input);
  const todo = async () =>
    (await t.core.listTodos()).flatMap((row) =>
      row.kind === 'flag' && row.id === game.id ? [row] : [],
    )[0];
  /** いま画面に出ている分までを片付ける。 */
  const settle = async (answer: FlagAnswer, until?: string) =>
    t.core.settleFlags(
      game.id,
      { answer, until: new Date(until ?? (await todo())?.seenUntil ?? 0) },
      BY,
    );
  return { ...t, alerts, developer, game, flag, todo, settle };
}

describe('通報', () => {
  test('TC-37-01: 買ったことのない人の通報が「要対応」に出て、運営にはわけごとに1回だけ知らせる', async () => {
    const s = await shop();
    const member = await s.newUser();
    await s.flag({ ...SCAM, product: 'stage2' }, member);
    await Promise.all([s.flag({ reason: 'cash', comment: '' }), s.flag()]);
    expect(await s.todo()).toMatchObject({
      ...{ gameName: 'テストゲーム', people: 3, selling: true },
      reasons: expect.arrayContaining([
        { reason: 'scam', people: 2 },
        { reason: 'cash', people: 1 },
      ]) as unknown,
    });
    expect(s.alerts).toEqual([
      { kind: 'game_flagged', gameId: s.game.id, reason: 'scam' },
      { kind: 'game_flagged', gameId: s.game.id, reason: 'cash' },
    ]);

    // 同じ人が送り直すと、1件のまま中身が替わり、いちばん上に出る。
    await s.flag({ reason: 'other', comment: '書き直した' }, member);
    const after = await s.todo();
    expect(after).toMatchObject({ people: 3 });
    expect(after?.notes[0]).toEqual({
      ...{ reason: 'other', comment: '書き直した', product: null, memberId: member },
    });
  });

  test('TC-37-02: 何人から届いても、運営が決めるまで販売は止まらない', async () => {
    const s = await shop();
    await Promise.all(Array.from({ length: 12 }, () => s.flag()));
    expect(s.alerts).toHaveLength(1);
    const player = await s.newPlayer(s.game.id);
    await s.buy(player, 'stage2');
    expect(await s.todo()).toMatchObject({ people: 12, selling: true });
  });

  test('TC-37-03: 運営は、販売を止めるか、問題なしにできる。次の通報は、また知らせる', async () => {
    const s = await shop();
    const member = await s.newUser();
    await s.flag(SCAM, member);
    await s.settle('fine');
    expect(await s.todo()).toBeUndefined();
    const player = await s.newPlayer(s.game.id);
    await s.order(player, 'stage2');

    await s.flag(SCAM, member);
    expect(s.alerts).toHaveLength(2);
    await s.settle('stop');
    expect(await s.todo()).toBeUndefined();
    await expect(s.order(player, 'gacha')).rejects.toMatchObject({ code: 'not_for_sale' });
    await expect(s.settle('fine')).rejects.toMatchObject({
      code: 'conflict',
    });
    // 通報があったことは、開発者には見せない。販売を止めたことは分かる。
    const seen = (await s.core.listAuditLogs(s.developer.developerId, s.game.id)).map(
      ({ action }) => action,
    );
    expect(seen).toContain('game.sales_stopped');
    expect(seen).not.toContain('game.flags_settled');
  });

  test('TC-37-04: 送りすぎと、ないゲームは断る', async () => {
    const s = await shop();
    const member = await s.newUser();
    await expect(s.core.flagGame(member, randomUUID(), SCAM)).rejects.toMatchObject({
      code: 'not_found',
    });
    for (let i = 0; i < 4; i += 1) await s.flag(SCAM, member);
    await expect(s.flag(SCAM, member)).rejects.toMatchObject({ code: 'too_many_requests' });
    await s.flag();

    // 会員を替えても、同じ接続元からは続けられない。
    const ip = '203.0.113.7';
    const limits = { ...defaultLimits, flagsPerIp: [{ max: 2, seconds: 600 }] };
    const strict = await temporaryHarness({ limits });
    const { game } = await strict.newGame();
    const from = async (ip: string) =>
      strict.core.flagGame(await strict.newUser(), game.id, SCAM, { ip });
    await from(ip);
    await from(ip);
    await expect(from(ip)).rejects.toMatchObject({ code: 'too_many_requests' });
    await from('203.0.113.8');
  });

  test('TC-37-05: わけは決まったものだけで、「そのほか」には一言が要る。改行などの制御文字は消す', () => {
    const ok = (input: unknown) => flagInputSchema.safeParse(input);
    expect(ok({ reason: 'made_up' }).success).toBe(false);
    for (const comment of ['', '  ', '\u200b', '\n']) {
      expect(ok({ reason: 'other', comment }).success).toBe(false);
    }
    expect(ok({ reason: 'scam', comment: 'あ'.repeat(201) }).success).toBe(false);
    expect(ok({ reason: 'scam', comment: 'a\n\u202eb\u200b' })).toMatchObject({
      data: { reason: 'scam', comment: 'a b' },
    });
  });
});

describe('通報の片付け', () => {
  test('TC-37-07: 片付くのは画面で見た分だけ。あとから届いた分と書き直された分は残り、もう一度知らせる', async () => {
    const s = await shop();
    const [early, rewriter] = [await s.newUser(), await s.newUser()];
    await s.flag({ reason: 'other', comment: '見た' }, early);
    await s.flag({ reason: 'other', comment: '書き直す前' }, rewriter);
    const seen = (await s.todo())?.seenUntil;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.flag({ reason: 'harmful', comment: '' });
    await s.flag({ reason: 'other', comment: '書き直した' }, rewriter);
    s.alerts.length = 0;
    await s.settle('fine', seen);
    expect(await s.todo()).toMatchObject({
      people: 2,
      notes: [{ comment: '書き直した' }, { reason: 'harmful' }],
    });
    expect(s.alerts.map((alert) => 'reason' in alert && alert.reason).sort()).toEqual([
      'harmful',
      'other',
    ]);
  });

  test('TC-37-10: 見たあとに通報が書き直されていても、販売は止まり、新しい中身は残る', async () => {
    const s = await shop();
    const member = await s.newUser();
    await s.flag(SCAM, member);
    const seen = (await s.todo())?.seenUntil;
    // 時計の遅れたサーバーに届いても、見た分とは区別する。
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 5000 });
    await s.flag({ reason: 'cash', comment: '' }, member);
    vi.useRealTimers();
    await expect(s.settle('fine', seen)).rejects.toMatchObject({ code: 'conflict' });
    await s.settle('stop', seen);
    expect(await s.todo()).toMatchObject({ selling: false, notes: [{ reason: 'cash' }] });
  });

  test('TC-37-08: 片付けと新しい通報が重なっても、知らせのない通報は残らない', async () => {
    const s = await shop();
    for (let i = 0; i < 15; i += 1) {
      await s.flag();
      s.alerts.length = 0;
      const until = (await s.todo())?.seenUntil;
      await Promise.all([s.settle('fine', until), s.flag()]);
      expect(await s.todo()).toMatchObject({ people: 1 });
      expect(s.alerts).toHaveLength(1);
      await s.settle('fine');
    }
  });

  test('TC-37-09: 軽いわけの通報が先にたくさん届いても、重いわけの通報は人数と知らせに出る', async () => {
    const s = await shop();
    await s.flag({ reason: 'harmful', comment: '埋もれる' });
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => s.flag({ reason: 'other', comment: `${i}` })),
    );
    const todo = await s.todo();
    expect(todo?.reasons).toContainEqual({ reason: 'harmful', people: 1 });
    expect(todo?.notes).toHaveLength(21);
    expect(todo?.notes.map(({ comment }) => comment)).toContain('埋もれる');
    expect(s.alerts.map((alert) => 'reason' in alert && alert.reason)).toEqual([
      'harmful',
      'other',
    ]);
  });
});

describe('通報の画面', { timeout: 20_000 }, () => {
  test('TC-37-06: 購入の確認の画面から送り、そのまま買う画面に戻る。運営は画面で片付ける', async () => {
    const h = await createHarness();
    onTestFinished(h.close);
    // 押すボタンを取り違えないように、ほかのテストの通報を消しておく。
    await h.db.delete(schema.gameFlags);
    const service = createService(h);
    const read = (name: string) =>
      readFile(new URL(`../examples/gacha-game/${name}`, import.meta.url), 'utf8');
    const { game } = await h.newGame(JSON.parse(await read('catalog.json')) as CatalogInput);
    const html = (await read('index.html'))
      .replace('YOUR_GAME_ID', game.id)
      .replace('http://localhost:8787', SERVICE_URL);
    const page = await service.device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    const email = `${randomUUID()}@example.com`;
    page.click('#stage2');
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
    await page.press('このゲームや商品を通報する');
    await page.press('送る');
    await page.see('当てはまるものを選んでください');
    await page.choose('そのほか');
    await page.press('送る');
    await page.see('内容を入力してください');
    await page.type('comment', '<b>あやしい</b>');
    await page.press('送る');
    await page.see('送りました');
    await page.press('戻る');
    await page.see('300円で買う');

    const invite = await service.operatorAuth.invite({ name: '確認係' });
    const ops = await service.device().openOps(new Passkey(), `#/invite/${invite}`);
    await ops.press('この端末を登録する');
    const shown = await ops.see('1人から通報がありました');
    expect(shown).toContain('[stage2] そのほか: <b>あやしい</b>');
    await ops.press('対応済みにする');
    await ops.type('reason', '問題なし');
    ops.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
    await ops.wait(() =>
      expect(ops.document.querySelector('main')?.textContent).not.toContain('通報: '),
    );
  });
});
