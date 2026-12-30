/** 登録されたページを、危険なサイトの一覧と照らす。一覧は、どれも偽物。 */
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { PracticeSiteList, type SiteThreat } from '@game-api/checks';
import { defaultLimits } from '@game-api/core';
import { schema, type OperatorAlert } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { by, GAME_ORIGIN, temporaryHarness } from './support/harness.ts';

const HOME = `${GAME_ORIGIN}/my-game/`;
const OTHER = 'https://other.example/play/';
const notForSale = { code: 'not_for_sale' };
const DAY = 24 * 60 * 60_000;

/** 載せるページと、照らせないページを、途中で変えられる一覧。 */
async function setup() {
  const listed = new Map<string, SiteThreat>();
  const broken = new Set<string>();
  const asked: string[] = [];
  const alerts: OperatorAlert[] = [];
  /** 一覧が答える前にすること。 */
  const before: { answer?: () => Promise<unknown> } = {};
  const t = await temporaryHarness({
    operatorEmail: 'ops@pay.test',
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    siteList: {
      find: async (url) => {
        asked.push(url);
        await before.answer?.();
        return broken.has(url) || broken.has('*')
          ? Promise.reject(new Error('つながらない'))
          : Promise.resolve(listed.get(url) ?? null);
      },
    },
  });
  const gameOf = async (gameId: string) =>
    t.db.query.games.findFirst({ where: eq(schema.games.id, gameId) });
  /** 前に照らした時刻を、昔にずらす。 */
  const age = (gameId: string, ms = DAY) =>
    t.db
      .update(schema.games)
      .set({ sitesCheckedAt: new Date(Date.now() - ms) })
      .where(eq(schema.games.id, gameId));
  // データベースは、このファイルのほかのテストと分け合っている。
  await t.db.delete(schema.operatorAlerts);
  await t.db.delete(schema.mails);
  await t.db.update(schema.games).set({ sitesCheckedAt: new Date() });
  const { developer, game } = await t.newGame();
  asked.length = 0;
  return { ...t, listed, broken, asked, before, alerts, gameOf, age, developer, game };
}

test('TC-51-01: 登録したページが載っていれば販売が止まり、運営と開発者に知らせる', async () => {
  const t = await setup();
  const player = await t.newPlayer(t.game.id);
  await t.order(player, 'stage2');
  t.listed.set(OTHER, 'phishing');
  const saved = await t.core.putSites(t.developer, t.game.id, { sites: [HOME, OTHER] });
  expect(saved.sites).toHaveLength(2);
  // 載っていないほうのサイトからも買えない。
  await expect(t.order(player, 'stage2')).rejects.toMatchObject(notForSale);
  const reason = expect.stringContaining(`詐欺の疑い）: ${OTHER}`) as string;
  expect(t.alerts).toEqual([{ kind: 'sales_stopped', gameId: t.game.id, reason }]);
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
  const [own] = await t.core.listGames(t.developer.developerId);
  expect(own?.salesStopped).toBe('unsafe_site');
  await t.core.deliverMails();
  expect(t.sent.map(({ text }) => text).join('\n')).toContain('疑いがあるサイトの一覧に載っている');
  // もう一度送っても、知らせは増えない。
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME, OTHER] });
  expect(t.alerts).toHaveLength(1);
});

test('TC-51-02: 一覧用のページも照らす', async () => {
  const t = await setup();
  t.listed.set(OTHER, 'malware');
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME], listingUrl: OTHER });
  expect(t.alerts).toMatchObject([{ kind: 'sales_stopped' }]);
});

test('TC-51-03: 登録のあとで載ったページも、1日1回の見回りで見つけて止める', async () => {
  const t = await setup();
  const player = await t.newPlayer(t.game.id);
  expect((await t.core.listConnections(player.userId))[0]?.game.urls).toEqual([HOME]);
  t.listed.set(HOME, 'malware');
  // 照らしたばかりのゲームは、まだ見ない。
  await t.core.checkSites();
  expect(t.asked).toEqual([]);
  await t.age(t.game.id);
  await t.core.checkSites();
  expect(t.asked).toEqual([HOME]);
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
  await expect(t.order(await t.newPlayer(t.game.id), 'stage2')).rejects.toMatchObject(notForSale);
  expect(t.alerts).toMatchObject([{ kind: 'sales_stopped' }]);
  // 買った人を、載っているページへ案内しない。
  expect((await t.core.listConnections(player.userId))[0]?.game.urls).toEqual([]);
  // 止めたあとも照らすが、同じことは知らせない。
  await t.age(t.game.id);
  await t.core.checkSites();
  expect(t.asked).toEqual([HOME, HOME]);
  expect(t.alerts).toHaveLength(1);
  // 一覧から外れたら案内を戻し、販売は、運営が再開するまで止めておく。
  t.listed.clear();
  await t.age(t.game.id);
  await t.core.checkSites();
  expect((await t.core.listConnections(player.userId))[0]?.game.urls).toEqual([HOME]);
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
  expect((await t.core.findGames(t.game.id))[0]?.salesStoppedReason).toContain(
    'いまは一覧に載っていません',
  );
});

test('TC-51-04: 載っている間と照らせない間は、運営も再開できず、外れると再開できる', async () => {
  const t = await setup();
  t.listed.set(HOME, 'phishing');
  await t.age(t.game.id);
  await t.core.checkSites();
  const resume = () => t.core.resumeSales(t.game.id, by('開発者がページを直した'));
  await expect(resume()).rejects.toMatchObject({
    code: 'conflict',
    message: expect.stringContaining(`${HOME} が、危険なサイトの一覧に載っています`) as string,
  });
  t.listed.clear();
  t.broken.add(HOME);
  await expect(resume()).rejects.toThrow('照合できませんでした');
  t.broken.clear();
  await resume();
  expect((await t.order(await t.newPlayer(t.game.id), 'stage2')).status).toBe('created');
});

test('TC-51-05: 照らせなくても販売を止めず、運営に1日1回だけ知らせ、次の回にやり直す', async () => {
  const t = await setup();
  t.broken.add('*');
  // 登録のときに照らせなければ、次の回にすぐ照らす。
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME, OTHER] });
  expect((await t.gameOf(t.game.id))?.sitesCheckedAt).toBeNull();
  await t.core.checkSites();
  await t.core.checkSites();
  expect(t.alerts).toEqual([{ kind: 'sites_unchecked', count: 1 }]);
  await t.order(await t.newPlayer(t.game.id), 'stage2');
  // 片方しか照らせないときも、照らし終えたことにしない。載っているほうを見つけたら止める。
  t.broken.delete('*');
  t.broken.add(HOME);
  await t.core.checkSites();
  expect((await t.gameOf(t.game.id))?.sitesCheckedAt).toBeNull();
  t.listed.set(OTHER, 'unwanted');
  await t.core.checkSites();
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
});

test('TC-51-06: 1回だけつながらなかったときは、すぐにもう一度試す', async () => {
  const t = await setup();
  await t.age(t.game.id);
  t.broken.add(HOME);
  t.before.answer = () => Promise.resolve(t.asked.length === 2 && t.broken.clear());
  await t.core.checkSites();
  expect(t.asked).toEqual([HOME, HOME]);
  expect(t.alerts).toEqual([]);
});

test('TC-51-07: 相手が止まっていれば、続けて3本で切り上げ、残りの数を知らせる', async () => {
  const t = await setup();
  await t.age(t.game.id);
  for (let more = 0; more < 4; more += 1) await t.age((await t.newGame()).game.id);
  t.broken.add('*');
  t.asked.length = 0;
  await t.core.checkSites();
  expect(t.asked).toHaveLength(3 * 2);
  expect(t.alerts).toEqual([{ kind: 'sites_unchecked', count: 5 }]);
  t.broken.clear();
  await t.core.checkSites();
  await t.core.checkSites();
  expect(t.asked).toHaveLength(3 * 2 + 5);
});

test('TC-51-08: 照らしている間に登録が替わったら、外れたページでは止めず、新しいページを次の回に見る', async () => {
  const t = await setup();
  await t.age(t.game.id);
  t.listed.set(HOME, 'phishing');
  t.broken.add(OTHER);
  t.before.answer = async () => {
    delete t.before.answer;
    await t.core.putSites(t.developer, t.game.id, { sites: [OTHER] });
  };
  await t.core.checkSites();
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: null, sitesCheckedAt: null });
  t.broken.clear();
  t.asked.length = 0;
  await t.core.checkSites();
  expect(t.asked).toEqual([OTHER]);
});

test('TC-51-09: 回数の上限で開かずに受けた登録では、照らしたことにしない', async () => {
  const limits = { ...defaultLimits, pagesPerDeveloper: [{ max: 3, seconds: 600 }] };
  const t = await temporaryHarness({ siteList: new PracticeSiteList(), limits });
  const { developer, game } = await t.newGame();
  const old = new Date(Date.now() - DAY);
  const mine = eq(schema.games.id, game.id);
  await t.core.putSites(developer, game.id, { sites: [HOME, OTHER] });
  await t.db.update(schema.games).set({ sitesCheckedAt: old }).where(mine);
  await t.core.putSites(developer, game.id, { sites: [HOME] });
  expect((await t.db.query.games.findFirst({ where: mine }))?.sitesCheckedAt).toEqual(old);
});

test('TC-51-10: 本物のお金を動かすときは、一覧がなければ始まらない', async () => {
  const real = Object.assign(new FakePaymentProvider({ secret: 'test-secret' }), { isTest: false });
  await expect(
    temporaryHarness({ providers: [real], operatorEmail: 'ops@pay.test' }),
  ).rejects.toThrow('危険なサイトの一覧');
});

test('TC-51-11: 同じサイトのページを2つ登録しても、大文字で書いても、載っていれば止まる', async () => {
  const t = await setup();
  const bad = `${GAME_ORIGIN}/bad/`;
  t.listed.set(bad, 'phishing');
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME, bad] });
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
  const resume = () => t.core.resumeSales(t.game.id, by('確かめた'));
  await expect(resume()).rejects.toThrow('一覧に載っています');
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME] });
  await resume();
  const shouted = bad.replace('https', 'HTTPS').replace('dev.example', 'DEV.example');
  await t.core.putSites(t.developer, t.game.id, { sites: [shouted] });
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
});

test('TC-51-12: 再開の前に照らしている間に登録が替わったら、再開しない', async () => {
  const t = await setup();
  await t.core.stopSales(t.game.id, by('確かめる'));
  t.listed.set(OTHER, 'malware');
  t.before.answer = async () => {
    delete t.before.answer;
    await t.core.putSites(t.developer, t.game.id, { sites: [OTHER] });
  };
  await expect(t.core.resumeSales(t.game.id, by('確かめた'))).rejects.toThrow(
    '照合の結果が変わりました',
  );
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'operator' });
});

test('TC-51-13: いつも照らせないページが3本あっても、ほかのゲームは何回かのうちに照らされる', async () => {
  const t = await setup();
  const { developer, game } = await t.newGame();
  await t.core.putSites(developer, game.id, { sites: [OTHER] });
  t.listed.set(OTHER, 'phishing');
  t.broken.add(HOME);
  for (let more = 0; more < 2; more += 1) await t.age((await t.newGame()).game.id, 9 * DAY);
  await t.age(t.game.id, 9 * DAY);
  await t.age(game.id);
  for (let times = 0; times < 40; times += 1) await t.core.checkSites();
  expect(await t.gameOf(game.id)).toMatchObject({ salesStoppedBy: 'unsafe_site' });
});

/** 運営と開発者に、いくつ届いたか。 */
const told = async (t: Awaited<ReturnType<typeof setup>>) => {
  await t.core.deliverMails();
  return {
    operator: t.alerts.length,
    developer: t.sent.filter(({ text }) => text.includes('疑いがあるサイトの一覧に載っ')).length,
  };
};

test('TC-51-14: 販売が止まっているゲームも照らし、載っている間だけ、買った人への案内を隠す', async () => {
  const t = await setup();
  const { userId } = await t.newPlayer(t.game.id);
  const urls = async () => (await t.core.listConnections(userId))[0]?.game.urls;
  await t.core.stopSales(t.game.id, by('申し立てを調べる'));
  expect(await urls()).toEqual([HOME]);
  t.listed.set(HOME, 'phishing');
  await t.age(t.game.id);
  await t.core.checkSites();
  expect(await urls()).toEqual([]);
  expect(t.alerts).toMatchObject([{ kind: 'site_listed', gameId: t.game.id }]);
  expect(await told(t)).toEqual({ operator: 1, developer: 1 });
  // 先に止めた理由は、そのまま残す。
  expect(await t.gameOf(t.game.id)).toMatchObject({
    ...{ salesStoppedBy: 'operator', salesStoppedReason: '申し立てを調べる' },
  });
  const [found] = await t.core.findGames(t.game.id);
  expect(found?.salesStoppedReason).toContain('申し立てを調べる');
  expect(found?.salesStoppedReason).toContain(`詐欺の疑い）: ${HOME}`);
  const [own] = await t.core.listGames(t.developer.developerId);
  expect(own?.salesStopped).toBe('unsafe_site');

  // 載っている間は、照らしても、もう知らせない。照らせなかったときは、隠したままにする。
  await t.age(t.game.id);
  await t.core.checkSites();
  t.broken.add(HOME);
  await t.age(t.game.id);
  await t.core.checkSites();
  expect(await urls()).toEqual([]);
  expect(await told(t)).toMatchObject({ developer: 1 });
  expect(t.alerts.filter(({ kind }) => kind === 'site_listed')).toHaveLength(1);

  // 外れたら案内を戻す。販売は、運営が再開するまで止めておく。
  t.broken.clear();
  t.listed.clear();
  await t.core.checkSites();
  expect(await urls()).toEqual([HOME]);
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'operator' });
  expect((await t.core.listGames(t.developer.developerId))[0]?.salesStopped).toBe('operator');
});

test('TC-51-15: 販売が止まっているゲームのサイトを登録し直したときも、照らして知らせる', async () => {
  const t = await setup();
  const { userId } = await t.newPlayer(t.game.id);
  const urls = async () => (await t.core.listConnections(userId))[0]?.game.urls;
  await t.core.stopSales(t.game.id, by('調べる'));
  t.listed.set(OTHER, 'malware');
  const save = (sites: string[]) => t.core.putSites(t.developer, t.game.id, { sites });
  await save([HOME, OTHER]);
  await save([HOME, OTHER]);
  expect(t.alerts).toMatchObject([{ kind: 'site_listed' }]);
  expect(await told(t)).toEqual({ operator: 1, developer: 1 });
  expect(await urls()).toEqual([]);
  // 載っているページの登録を外すと、案内を戻す。
  await save([HOME]);
  expect(await urls()).toEqual([HOME]);
});

test('TC-51-16: 公開を止めたゲームと、販売をやめた開発者のゲームも照らす', async () => {
  const t = await setup();
  await t.core.setGameStatus(t.game.id, 'suspended', by('調べる'));
  const closed = await t.newGame();
  const { userId } = await t.newPlayer(closed.game.id);
  await t.core.setClosed(closed.developer, true);
  t.listed.set(HOME, 'phishing');
  for (const id of [t.game.id, closed.game.id]) await t.age(id);
  await t.core.checkSites();
  expect(new Set(t.alerts.map((alert) => 'gameId' in alert && alert.gameId))).toEqual(
    new Set([t.game.id, closed.game.id]),
  );
  expect((await t.core.listConnections(userId))[0]?.game.urls).toEqual([]);
  await t.core.setGameStatus(t.game.id, 'active', by('終わった'));
  expect((await t.gameOf(t.game.id))?.salesStoppedBy).toBe('unsafe_site');
});

test('TC-51-17: 照らしている間にほかの処理が結果を残したら、古い答えでは、案内も販売も戻さない', async () => {
  const t = await setup();
  const { userId } = await t.newPlayer(t.game.id);
  const urls = async () => (await t.core.listConnections(userId))[0]?.game.urls;
  await t.core.stopSales(t.game.id, by('調べる'));
  /** 載っていないと答える直前に載り、別の処理が先に見つける。 */
  const beaten = (find: () => Promise<unknown>) => {
    t.before.answer = async () => {
      delete t.before.answer;
      t.listed.set(HOME, 'phishing');
      await find();
      t.listed.clear();
    };
  };
  const save = () => t.core.putSites(t.developer, t.game.id, { sites: [HOME] });
  const look = async () => {
    await t.age(t.game.id);
    await t.core.checkSites();
  };
  const tries = [
    [look, save],
    [save, look],
    [
      () => expect(t.core.resumeSales(t.game.id, by('済んだ'))).rejects.toThrow('変わりました'),
      look,
    ],
  ] as const;
  for (const [slow, quick] of tries) {
    beaten(quick);
    await slow();
    expect(await urls()).toEqual([]);
    expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: 'operator' });
    // 次の回に外れたと分かれば、戻す。
    await look();
    expect(await urls()).toEqual([HOME]);
  }
  // 照らしている間に登録されたページは、まだ見ていない。
  t.listed.set(OTHER, 'malware');
  await t.core.putSites(t.developer, t.game.id, { sites: [HOME, OTHER] });
  t.listed.clear();
  await t.age(t.game.id);
  t.before.answer = async () => {
    delete t.before.answer;
    await t.db.insert(schema.gameOrigins).values({
      ...{ gameId: t.game.id, origin: 'https://new.example', url: 'https://new.example/' },
    });
  };
  await t.core.checkSites();
  expect(await urls()).toEqual([]);
  expect((await t.gameOf(t.game.id))?.sitesCheckedAt).toBeNull();
});

test('TC-51-18: 再開すると、印も消える。止まっているゲームを照らせなくても、運営には知らせない', async () => {
  const t = await setup();
  t.listed.set(HOME, 'phishing');
  await t.age(t.game.id);
  await t.core.checkSites();
  t.listed.clear();
  await t.core.resumeSales(t.game.id, by('直った'));
  expect(await t.gameOf(t.game.id)).toMatchObject({ salesStoppedBy: null, listedSite: null });
  await t.core.stopSales(t.game.id, by('調べる'));
  t.alerts.length = 0;
  t.broken.add('*');
  await t.age(t.game.id);
  await t.core.checkSites();
  expect(t.alerts).toEqual([]);
});

test('TC-51-19: 回数の上限で開けなくても、載っていたページを外したら、次の回にすぐ照らす', async () => {
  const listed = new Set([OTHER]);
  const t = await temporaryHarness({
    limits: { ...defaultLimits, pagesPerDeveloper: [{ max: 3, seconds: 600 }] },
    siteList: { find: (url) => Promise.resolve(listed.has(url) ? 'phishing' : null) },
  });
  const { developer, game } = await t.newGame();
  const { userId } = await t.newPlayer(game.id);
  const urls = async () => (await t.core.listConnections(userId))[0]?.game.urls;
  await t.core.putSites(developer, game.id, { sites: [HOME, OTHER] });
  await t.core.putSites(developer, game.id, { sites: [HOME] });
  expect(await urls()).toEqual([]);
  await t.core.checkSites();
  expect(await urls()).toEqual([HOME]);
});
