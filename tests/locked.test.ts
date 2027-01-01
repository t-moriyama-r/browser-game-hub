/** 買った人だけが開けるファイル。鍵は、買った人の端末だけが開けられる箱に入れて渡す。 */
import { createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { SDK_PATH } from '@game-api/contracts';
import { lockedItemOf, lockFile, openLocked } from '@game-api/contracts/locked';
import { generateProofKey } from '@game-api/core';
import { schema } from '@game-api/db';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { openPage, SERVICE, type PageOptions, type Storage } from './support/browser.ts';
import { newDevice } from './support/device.ts';
import { GAME_ORIGIN, temporaryHarness, useHarness } from './support/harness.ts';
import { createService } from './support/service.ts';

const { auditLogs, items } = schema;
const DAY = 24 * 60 * 60 * 1000;
const LOCAL = 'http://localhost:5173';
const h = await useHarness({ proofKey: await generateProofKey() });
const bytes = (text: string) => new Uint8Array(Buffer.from(text));
const textOf = (content: Uint8Array) => Buffer.from(content).toString();
const newKey = () => randomBytes(32).toString('base64url');
const appOf = ({ core }: Pick<typeof h, 'core'> = h) =>
  createApp({
    ...{ core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });

describe('ファイルの形', () => {
  test('TC-109-01: 小さいものも大きいものも元どおりに開き、増えるのは少しだけ', async () => {
    const key = newKey();
    for (const size of [0, 1, 65_518, 65_519, 65_520, 200_000]) {
      const content = new Uint8Array(randomBytes(size));
      const file = await lockFile(content, { itemId: 'stage2', key });
      expect(lockedItemOf(file)).toBe('stage2');
      expect(file.length - size).toBeLessThan(100 + size * 0.001);
      expect(Buffer.from(await openLocked(file, key)).equals(content), String(size)).toBe(true);
    }
  });

  test('TC-109-02: 1文字でも変える、途中で切る、つなげる、違う鍵で開く、のどれでも開かない', async () => {
    const key = newKey();
    const file = await lockFile(new Uint8Array(randomBytes(140_000)), { itemId: 'stage2', key });
    const head = 21 + 'stage2'.length;
    for (const at of [0, 17, head, head + 65_535, head + 65_536, file.length - 1]) {
      const changed = file.slice();
      changed[at] = (changed[at] ?? 0) ^ 1;
      await expect(openLocked(changed, key), `${at}`).rejects.toThrow('could not be opened');
    }
    // 区切りのちょうど境目で切っても、続きがないことに気付く。
    for (const end of [0, 10, head, head + 5, head + 65_536, head + 131_072, file.length - 1])
      await expect(openLocked(file.slice(0, end), key), `${end}`).rejects.toThrow();
    const swapped = file.slice();
    swapped.set(file.subarray(head + 65_536, head + 131_072), head);
    swapped.set(file.subarray(head, head + 65_536), head + 65_536);
    const longer = new Uint8Array(file.length + 65_536);
    longer.set(file);
    for (const wrong of [swapped, longer]) await expect(openLocked(wrong, key)).rejects.toThrow();
    await expect(openLocked(file, newKey())).rejects.toThrow('could not be opened');
  });

  test('TC-110-08: 細かく区切ったファイルは開かない。サーバーに、何十万回も開かせない', async () => {
    const file = await lockFile(new Uint8Array(200_000), { itemId: 'stage2', key: newKey() });
    const sized = (size: number) => {
      const changed = file.slice();
      new DataView(changed.buffer).setUint32(16, size);
      return lockedItemOf(changed);
    };
    expect([18, 4_095, 4_096, 65_536].map(sized)).toEqual([null, null, 'stage2', 'stage2']);
  });

  test('TC-109-03: 公開された標準の形(RFC 8188)で、ほかの部品でも開ける', async () => {
    const key = newKey();
    const file = Buffer.from(await lockFile(bytes('{"boss":1}'), { itemId: 'stage2', key }));
    const [salt, size, length] = [file.subarray(0, 16), file.readUInt32BE(16), file[20] ?? 0];
    expect([size, file.subarray(21, 21 + length).toString()]).toEqual([65_536, 'stage2']);
    const derive = (name: string, count: number) =>
      Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(key, 'base64url'),
          salt,
          `Content-Encoding: ${name}\0`,
          count,
        ),
      );
    const cipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
    const sealed = file.subarray(21 + length);
    cipher.setAuthTag(sealed.subarray(-16));
    const opened = Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]);
    expect(opened.toString()).toBe('{"boss":1}\u0002');
    // RFC 8188 の 3.1 の例。
    const example = Buffer.from(
      'I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg',
      'base64url',
    );
    const named = Buffer.concat([
      example.subarray(0, 20),
      Buffer.from('\u0001a'),
      example.subarray(21),
    ]);
    expect(textOf(await openLocked(new Uint8Array(named), 'yqdlZ-tYemfogSmv7Ws5PQ'))).toBe(
      'I am the walrus',
    );
  });
});

describe('品の鍵', () => {
  /** 購入画面でログインした人の端末。 */
  async function owner(own: Pick<typeof h, 'core' | 'newGame' | 'newPlayer' | 'buy'> = h) {
    const { developer, game } = await own.newGame();
    const player = await own.newPlayer(game.id);
    const device = await newDevice();
    const receive = async (origin = GAME_ORIGIN, userId = player.userId) => {
      const { token } = await own.core.createSession(userId, game.id, origin, device.key);
      const session = await own.core.verifySession(token, origin);
      return own.core.createProof(session, token, await device.claim(token));
    };
    const renew = async (proof: string) =>
      own.core.renewProof(await device.renewal(proof), GAME_ORIGIN);
    const keyOf = async (item: string) =>
      (await own.core.takeItemKeys(developer, game.id, [item])).keys[item] ?? '';
    return { developer, game, player, device, receive, renew, keyOf };
  }

  test('TC-109-04: 買った品と、ガチャで当たった景品の鍵だけを、その人の端末だけが開けられる箱で渡す', async () => {
    const t = await owner();
    const before = await t.receive();
    expect(t.device.openBox(before.box)).toEqual({
      ...{ aud: t.game.id, keys: {} },
      sub: expect.any(String) as string,
    });
    await h.buy(t.player, 'stage2');
    await h.buy(t.player, 'gacha', { draws: 5 });
    const { proof, box } = await t.receive();
    const owned = (await h.core.listItems(t.player.id)).map(({ id }) => id).sort();
    const { keys } = t.device.openBox(box);
    expect(Object.keys(keys).sort()).toEqual(owned);
    expect(keys.stage2).toBe(await t.keyOf('stage2'));
    expect(new Set(Object.values(keys)).size).toBe(owned.length);
    const other = await newDevice();
    expect(() => other.openBox(box)).toThrow();
    // 証明の中には、鍵を入れない。
    expect(Buffer.from(proof.split('.')[1] ?? '', 'base64url').toString()).not.toContain(
      keys.stage2,
    );
  });

  test('TC-109-05: 返金すると、次の再確認の箱から鍵が消える。変わっていなければ、箱は付いてこない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const t = await owner();
    const order = await h.buy(t.player, 'stage2');
    const { proof } = await t.receive();
    // 書いている途中の印と取り違えないほど、時間を空ける。
    vi.setSystemTime(Date.now() + DAY);
    await h.db.update(schema.entitlementChanges).set({ at: new Date(Date.now() - 2 * DAY) });
    const same = await t.renew(proof);
    expect(same.box).toBeUndefined();
    await h.refund(order.id, order.amount);
    const { box } = await t.renew(same.proof);
    expect(t.device.openBox(box).keys).toEqual({});
  });

  test('TC-109-06: テスト購入で鍵を受け取れるのは、ゲームの開発者本人だけ。公開したサイトでも、localhost でも同じ', async () => {
    const t = await owner();
    await t.keyOf('stage2');
    const developer = await h.db.query.developers.findFirst({
      where: eq(schema.developers.id, t.developer.developerId),
    });
    const mine = developer?.userId ?? '';
    const screen = (origin: string, userId: string) =>
      h.core.requireSite(t.game.id, origin, userId);
    for (const [origin, userId, opens] of [
      [LOCAL, t.player.userId, false],
      [LOCAL, mine, true],
      [GAME_ORIGIN, mine, true],
    ] as const) {
      const player = await h.newPlayer(t.game.id, userId, origin);
      // 開発者のテスト購入は、どちらのサイトでも同じ持ち物になる。
      if (!(await h.core.listItems(player.id)).length) await h.buy(player, 'stage2');
      const { box } = await t.receive(origin, userId);
      expect(Object.keys(t.device.openBox(box).keys)).toEqual(opens ? ['stage2'] : []);
      expect(await screen(origin, userId)).toMatchObject({ isTest: true, keepsLocked: !opens });
    }
    // 本物の購入の画面には、何も出さない。
    expect(await screen(GAME_ORIGIN, t.player.userId)).toMatchObject({ keepsLocked: false });
    // ファイルを守っていないゲームでも、出さない。
    const plain = await owner();
    expect(await h.core.requireSite(plain.game.id, LOCAL, plain.player.userId)).toMatchObject({
      isTest: true,
      keepsLocked: false,
    });
  });

  test('TC-109-15: 開発者ではない人のテスト購入では、再確認の箱にも鍵が入らない', async () => {
    const t = await owner();
    await t.keyOf('stage2');
    const player = await h.newPlayer(t.game.id, t.player.userId, LOCAL);
    const { proof } = await t.receive(LOCAL);
    await h.buy(player, 'stage2');
    const { box } = await h.core.renewProof(await t.device.renewal(proof), LOCAL);
    expect(box).toBeDefined();
    expect(t.device.openBox(box).keys).toEqual({});
  });

  test('TC-109-16: 合言葉を間違えたことに、買う人より先に気付ける', async () => {
    const own = await temporaryHarness({});
    expect(await own.core.checkItemSecret()).toBe(true);
    const t = await owner(own);
    await t.keyOf('stage2');
    expect(await own.core.checkItemSecret()).toBe(true);
    const wrong = await temporaryHarness({ db: own.db, itemSecret: 'another' });
    expect(await wrong.core.checkItemSecret()).toBe(false);
    const moved = await temporaryHarness({
      ...{ db: own.db, itemSecret: 'another', formerItemSecrets: ['item-secret'] },
    });
    expect(await moved.core.checkItemSecret()).toBe(true);
    // 替えたあとに前の値を外すと、新しい値で残した鍵は読めても、前の鍵が読めない。
    const later = await owner(moved);
    await later.keyOf('stage2');
    expect(await wrong.core.checkItemSecret()).toBe(false);
    expect(await own.core.checkItemSecret()).toBe(false);
    expect(await moved.core.checkItemSecret()).toBe(true);
  });

  test('TC-109-07: データベースには暗号にして残す。記録にも残らず、合言葉が違えば読めない', async () => {
    const t = await owner();
    const key = await t.keyOf('stage2');
    expect(await t.keyOf('stage2')).toBe(key);
    const rows = await h.db.query.items.findMany({ where: eq(items.gameId, t.game.id) });
    const kept = JSON.stringify(rows);
    expect(kept).not.toContain(key);
    expect(kept).not.toContain(Buffer.from(key, 'base64url').toString('hex'));
    const logs = await h.db.query.auditLogs.findMany({ where: eq(auditLogs.gameId, t.game.id) });
    expect(logs.filter(({ action }) => action === 'item.keys_taken')).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(key);
    // ほかの品の行に写しても、読めない。
    const sealed = rows.find(({ key: name }) => name === 'stage2')?.sealedKey ?? '';
    const [other] = rows.filter(({ key: name }) => name !== 'stage2');
    await h.db
      .update(items)
      .set({ sealedKey: sealed })
      .where(eq(items.id, other?.id ?? ''));
    await expect(t.keyOf(other?.key ?? '')).rejects.toThrow('品の鍵を読めません');

    const changed = await temporaryHarness({ db: h.db, itemSecret: 'another' });
    const take = (own: Pick<typeof h, 'core'>) =>
      own.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
    await expect(take(changed)).rejects.toThrow('品の鍵を読めません');
    const moved = await temporaryHarness({
      ...{ db: h.db, itemSecret: 'another', formerItemSecrets: ['item-secret'] },
    });
    expect((await take(moved)).keys).toEqual({ stage2: key });
  });

  test('TC-109-08: 鍵を受け取れるのは、ログインしたゲームの開発者だけ。同時に頼んでも、鍵は1つ', async () => {
    const t = await owner();
    const stranger = await owner();
    const app = appOf();
    const userOf = async (developerId: string) =>
      (await h.db.query.developers.findFirst({ where: eq(schema.developers.id, developerId) }))
        ?.userId ?? '';
    const ask = async (user: string, item = 'stage2') =>
      app.request(`/app/developer/games/${t.game.id}/item-keys`, {
        ...{ method: 'POST', body: JSON.stringify({ items: ['stage2', item] }) },
        headers: { 'x-user': user, origin: SERVICE, 'content-type': 'application/json' },
      });
    const mine = await userOf(t.developer.developerId);
    const answers = await Promise.all([1, 2, 3, 4].map(() => ask(mine)));
    const keys = await Promise.all(answers.map((one) => one.json() as Promise<{ keys: object }>));
    expect(new Set(keys.map((one) => JSON.stringify(one))).size).toBe(1);
    expect(answers[0]?.headers.get('cache-control')).toBe('no-store');
    expect((await ask(await userOf(stranger.developer.developerId))).status).toBe(404);
    expect((await ask(t.player.userId)).status).toBe(403);
    expect((await ask('')).status).toBe(401);
    expect((await ask(mine, 'nothing')).status).toBe(404);
  });
});

describe('ゲームのページ', () => {
  const FILE = 'stage2.json.lock';
  const content = '{"boss":"きのこ大王"}';
  /** stage2 のファイルを守ったゲームを、買った人が開いている。 */
  async function playing(url = `${GAME_ORIGIN}/my-game/`) {
    const { developer, game } = await h.newGame();
    const { keys } = await h.core.takeItemKeys(developer, game.id, ['stage2']);
    const key = keys.stage2 ?? '';
    const make = (text = content, itemId = 'stage2') => lockFile(bytes(text), { itemId, key });
    const user = { id: await h.newUser() };
    const screen: PurchaseScreen = async (product, { api }) => {
      const order = await api.createOrder(product.id);
      await api.startCheckout(order.id);
      await h.pay(order.id, order.amount);
      return { orderIds: [order.id] };
    };
    const page: PageOptions = {
      ...{ app: appOf(), url, user, screen },
      html: `<script src="${SERVICE}${SDK_PATH}" data-game="${game.id}"></script>`,
      files: { [`/my-game/${FILE}`]: await make() },
    };
    const open = async (options: Partial<PageOptions> = {}, file = FILE) => {
      const opened = await openPage({ ...page, ...options });
      const answer = await opened.sdk.open(file);
      return { ...opened, answer };
    };
    return { developer, game, user, page, make, open };
  }

  test('TC-109-09: 買った人は fetch と同じ形で中身を受け取る。買っていない人は null になり、取りにも行かない', async () => {
    const t = await playing();
    const guest = await t.open();
    expect(guest.answer).toBeNull();
    expect(guest.files).not.toContain(`/my-game/${FILE}`);
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    const answer = await first.sdk.open(FILE);
    expect(answer?.headers.get('content-type')).toBe('application/json');
    expect(await answer?.json()).toEqual({ boss: 'きのこ大王' });
    // 開き直しても、サーバーには何も届かない。
    const storage = first.storage();
    const again = await t.open({ storage });
    expect(await again.answer?.text()).toBe(content);
    expect(again.requests).toEqual([]);
    // 開発者がファイルを直しても、買った人は何もしなくてよい。
    const files = { [`/my-game/${FILE}`]: await t.make('{"boss":"新しいボス"}') };
    const updated = await t.open({ storage, files });
    expect(await updated.answer?.json()).toEqual({ boss: '新しいボス' });
    expect(updated.requests).toEqual([]);
    // 持っていない品のファイルは、読めても開かない。
    const sword = { [`/my-game/${FILE}`]: await t.make(content, 'sword') };
    expect((await t.open({ storage, files: sword })).answer).toBeNull();
  });

  test('TC-109-10: 証明と箱を写しても、ほかの端末では開かない。鍵は取り出せない', async () => {
    const t = await playing();
    const mine = await openPage(t.page);
    const theirs = await openPage(t.page);
    await mine.sdk.buy('stage2');
    await theirs.sdk.restore();
    const recordOf = (storage: Storage) =>
      [...storage.devices.values()][0] as { box: string; boxKeys: CryptoKeyPair };
    const [a, b] = [mine.storage(), theirs.storage()];
    expect(recordOf(a).boxKeys.privateKey.extractable).toBe(false);
    // 同じ人の別の端末なので、証明は届いている。箱だけを入れ替える。
    const swapped = {
      ...b,
      devices: new Map([[t.game.id, { ...recordOf(b), box: recordOf(a).box }]]),
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    expect((await t.open({ storage: b })).answer).not.toBeNull();
    expect((await t.open({ storage: swapped })).answer).toBeNull();
  });

  test('TC-109-11: ファイルがないか、壊れているか、守っていないものなら、わけを伝える', async () => {
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    const storage = first.storage();
    await expect(t.open({ storage }, 'none.json.lock')).rejects.toThrow('同じフォルダに置いて');
    const good = await t.make();
    const cut = good.slice(0, -3);
    // ないファイルの代わりに、200 でふつうのページを返す置き場所もある。
    const html = bytes(
      `<!doctype html><html lang="ja"><body>${'きのこ'.repeat(200)}</body></html>`,
    );
    const json = bytes(JSON.stringify({ boss: 'a'.repeat(900) }));
    // 区切りの大きさが正しくても、ID の形でなければ外す。
    const named = good.slice();
    named.set(bytes('<html>'), 21);
    for (const file of [cut, bytes(content), new Uint8Array(0), html, json, named])
      await expect(
        t.open({ storage, files: { [`/my-game/${FILE}`]: file } }),
      ).rejects.toMatchObject({ code: 'locked_file' });
  });

  test('TC-109-17: 7日後の再確認のあとも中身が開き、返金したあとの再確認で開かなくなる', async () => {
    onTestFinished(() => void vi.useRealTimers());
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    // 書いている途中の印と取り違えないほど、前に買ったことにする。
    await h.db.update(schema.entitlementChanges).set({ at: new Date(Date.now() - DAY) });
    let storage = first.storage();
    for (const days of [8, 8]) {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * DAY });
      const later = await openPage({ ...t.page, storage });
      expect(await later.sdk.items()).toHaveLength(1);
      expect(await (await later.sdk.open(FILE))?.text()).toBe(content);
      expect(later.requests.length).toBeGreaterThan(0);
      storage = later.storage();
    }
    const [order] = await h.db.query.orders.findMany({
      where: eq(schema.orders.userId, t.user.id),
    });
    await h.refund(order?.id ?? '', order?.amount ?? 0);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * DAY });
    const after = await openPage({ ...t.page, storage });
    await after.sdk.items();
    expect(await after.sdk.open(FILE)).toBeNull();
  });

  test('TC-109-18: 箱の鍵ができる前に残した端末の記録でも、「買ったものを戻す」で開けるようになる', async () => {
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    const old = first.storage();
    for (const record of old.devices.values())
      for (const name of ['boxKeys', 'box']) Reflect.deleteProperty(record as object, name);
    const again = await openPage({ ...t.page, storage: old });
    await again.sdk.restore();
    expect(await (await again.sdk.open(FILE))?.text()).toBe(content);
  });

  test('TC-109-12: 開発者ではない人のテスト購入では null になり、開発者の画面にわけが出る', async () => {
    const t = await playing(`${LOCAL}/my-game/`);
    const opened = await openPage(t.page);
    const warn = vi
      .spyOn((opened.window as unknown as { console: Console }).console, 'warn')
      .mockImplementation(() => undefined);
    await opened.sdk.buy('stage2');
    expect((await opened.sdk.items()).map(({ id }) => id)).toEqual(['stage2']);
    expect(await opened.sdk.open(FILE)).toBeNull();
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'このゲームの開発者がログインしているときだけ',
    );
    expect(SDK_GLOBAL in opened.window).toBe(true);
  });
});

describe('管理画面', () => {
  test('TC-109-13: ガチャは、名前が景品の ID と同じファイルを自動で組にし、残りだけを選んでもらう。フォルダの並びのまま、1つにまとめて出す', async () => {
    const service = createService(h);
    const page = await service.device().openConsole();
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.see('商品を追加');
    await page.type('name', 'きのこガチャ');
    for (const [n, [name, id]] of [
      ['赤いきのこ', 'kinoko-red'],
      ['青いきのこ', 'kinoko-blue'],
    ].entries()) {
      await page.type('content-name', name ?? '', n);
      await page.type('content-id', id ?? '', n);
    }
    await page.press('保存して、組み込み方を見る');
    await page.see('有料のファイルを暗号化する（必要な場合だけ）');

    const pick = (...files: [string, string][]) => {
      const node = page.document.querySelector<HTMLInputElement>('input[name=locked-folder]');
      const chosen = files.map(([path, text]) =>
        Object.assign(new File([text], path.split('/').at(-1) ?? ''), { webkitRelativePath: path }),
      );
      Object.defineProperty(node, 'files', { configurable: true, value: chosen });
      node?.dispatchEvent(new (node.ownerDocument.defaultView?.Event ?? Event)('change'));
    };
    const selects = () => [
      ...page.document.querySelectorAll<HTMLSelectElement>('select[name=locked-item]'),
    ];
    pick(['img/.DS_Store', 'x'], ['img/old.png.lock', 'x']);
    await page.see('変換できるファイルがありませんでした');
    pick(
      ['img/kinoko-red.png', '赤'],
      ['img/ao.png', '青'],
      ['img/button.png', '見本'],
      ['img/.DS_Store', 'x'],
      ['img/old.png.lock', 'x'],
      ['main.js', 'x'],
    );
    expect(await page.see('プログラムのファイルは暗号化できないため')).toContain('main.js');
    // 組にならなかったものが、上に並ぶ。
    expect(selects().map(({ ariaLabel, value }) => [ariaLabel, value])).toEqual([
      ['img/ao.png を開くのに必要な商品か景品', ''],
      ['img/button.png を開くのに必要な商品か景品', ''],
      ['img/kinoko-red.png を開くのに必要な商品か景品', 'kinoko-red'],
    ]);
    await page.press('買った人だけが開けるファイルに変換');
    await page.see('img/ao.png を開くのに必要な商品か景品を選んでください');
    expect(page.saved).toEqual([]);
    const [alone, button] = selects();
    if (alone) alone.value = 'kinoko-blue';
    // 景品ではない画像は、暗号化しないことを選べる。
    const leave = [...(button?.options ?? [])].find(({ text }) => text.startsWith('暗号化しない'));
    if (button) button.value = leave?.value ?? '';
    await page.press('買った人だけが開けるファイルに変換');
    const shown = await page.see('2個のファイルを変換しました');
    expect(shown).toContain('.lock.zip を保存');

    const game = await h.db.query.games.findFirst({ where: eq(schema.games.name, 'きのこ農園') });
    const developer = { developerId: game?.developerId ?? '' };
    const { keys } = await h.core.takeItemKeys(developer, game?.id ?? '', [
      ...['kinoko-red', 'kinoko-blue'],
    ]);
    const files = unzip(Buffer.from((await page.saved[0]?.arrayBuffer()) ?? new ArrayBuffer(0)));
    expect(Object.keys(files)).toEqual(['img/kinoko-red.png.lock', 'img/ao.png.lock']);
    for (const [path, item, text] of [
      ['img/kinoko-red.png.lock', 'kinoko-red', '赤'],
      ['img/ao.png.lock', 'kinoko-blue', '青'],
    ] as const) {
      const file = new Uint8Array(files[path] ?? []);
      expect(lockedItemOf(file)).toBe(item);
      expect(textOf(await openLocked(file, keys[item] ?? ''))).toBe(text);
    }
    // 画面にも、AI に渡す説明にも、鍵は出ない。
    await page.press('3. AIに渡す説明をコピー');
    await page.wait(() => expect(page.copied).toHaveLength(1));
    const said = `${page.document.documentElement.outerHTML}${page.copied[0] ?? ''}`;
    for (const key of Object.values(keys)) expect(said).not.toContain(key);
    expect(page.copied[0]).toContain('`img/ao.png.lock`: `kinoko-blue`（青いきのこ）');
  }, 20_000);
});

/** 縮めていない zip を、終わりの一覧から読む。 */
function unzip(zip: Buffer): Record<string, Buffer> {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const files: Record<string, Buffer> = {};
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n -= 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const [size, length] = [zip.readUInt32LE(at + 24), zip.readUInt16LE(at + 28)];
    const name = zip.subarray(at + 46, at + 46 + length).toString();
    const start = zip.readUInt32LE(at + 42);
    expect(zip.readUInt32LE(start)).toBe(0x04034b50);
    const from = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
    const content = zip.subarray(from, from + size);
    expect(crc32(content)).toBe(zip.readUInt32LE(at + 16));
    files[name] = content;
    at += 46 + length;
  }
  return files;
}
