/**
 * 買った人の持ち物。ゲームを開くたびにはサーバーに聞かず、端末にある購入の証明を見る。
 * サーバーに聞くのは、証明を受け取るときと、7日に1回の再確認だけ。
 */
import type {
  DeviceKey,
  ItemData,
  OwnedItem,
  ProofClaims,
  ProofView,
  SessionView,
} from '@game-api/contracts';
import { openBox } from './box.ts';
import {
  claimWith,
  deviceStore,
  isPair,
  newBoxKeys,
  newKeys,
  publicKeyOf,
  thumbprintOf,
  type DeviceRecord,
} from './device.ts';
import { itemDataReader, type ItemDataOptions } from './item-data.ts';
import { isNewer, verifyProof, type ProofSettings } from './proof.ts';
import { SdkError } from './protocol.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 支払いを待つ注文があるときに、聞き直す間隔。待つ時間が長くなるほど、間を空ける。 */
const PENDING_MS = 2_000;
/** 失敗したあと、次に聞くまでの間隔。続けて失敗するたびに倍にする。ゲームが何度 items() を呼んでも、これより詰めない。 */
const RETRY_MS = 5_000;
/** ほかのタブで買った分を読み直す間隔。 */
const SYNC_MS = 1_000;
/** 再確認の返事を、ゲームに待たせる長さ。間に合わなければ、いまの証明で遊んでもらい、返事は次に使う。 */
const WAIT_MS = 3_000;

/** 新しい鍵の返事を、ファイルを開くときに待たせる長さ。間に合わないと開けないので、長めにする。 */
const KEY_WAIT_MS = 15_000;

const within = (work: Promise<void>, ms: number) =>
  Promise.race([work, new Promise((next) => setTimeout(next, ms))]);

export interface WalletOptions {
  window: Pick<Window, 'indexedDB' | 'location'>;
  gameId: string;
  settings: ProofSettings;
  /** サーバーへ送る。混み合っていれば、空くまで待つ。 */
  send: (
    path: '/me/proof' | '/me/proof/renew',
    init: { body: object; token?: string },
  ) => Promise<ProofView>;
  load: ItemDataOptions['load'];
}

/** 性能を登録していない品と、まだ受け取れていない品には、data が付かない。 */
export type ItemWithData = OwnedItem & { data?: ItemData };

export type Wallet = ReturnType<typeof createWallet>;

export function createWallet({ window, gameId, settings, send, load }: WalletOptions) {
  const store = deviceStore(window, gameId);
  let record: DeviceRecord | undefined;
  let claims: ProofClaims | null = null;
  /** 箱から出した、持っている品の鍵。 */
  let itemKeys: Record<string, string> = {};
  let isForced = false;
  let askingKeys: Promise<void> | undefined;
  /** 本人が押してログインし、受け取ったばかりのトークン。前の失敗や停止のために空けている間隔を待たない。 */
  let fresh: string | undefined;
  let askedAt = -Infinity;
  let pendingSince: number | undefined;
  let failures = 0;
  let failure: unknown;
  let syncedAt = -Infinity;
  let renewal: Promise<void> | undefined;
  let exchanging: Promise<void> | undefined;

  /** 端末にあるものを読み、証明を確かめる。写してきたものや、書き換えたものは、ないものとして扱う。 */
  const loaded = (async () => {
    const found = await store.load();
    if (found && (await isPair(found.keys).catch(() => false))) await adopt(found);
  })();
  /** 端末に書くのは、1つずつ順に。 */
  let writing: Promise<unknown> = loaded;

  async function adopt(next: DeviceRecord): Promise<void> {
    if (next.proof !== record?.proof) claims = await check(next);
    if (next.box !== record?.box || next.proof !== record?.proof) itemKeys = await unpack(next);
    record = next;
  }

  async function check({ keys, proof }: DeviceRecord): Promise<ProofClaims | null> {
    if (proof === undefined) return null;
    const jkt = await thumbprintOf(await publicKeyOf(keys));
    return verifyProof(proof, settings, { gameId, origin: window.location.origin, jkt });
  }

  /** 箱が壊れていても、持ち物は使えるままにする。 */
  async function unpack({ boxKeys, box }: DeviceRecord): Promise<Record<string, string>> {
    if (box === undefined || !claims) return {};
    const found = await openBox(box, boxKeys).catch(() => null);
    return found?.aud === gameId && found.sub === claims.sub ? found.keys : {};
  }

  const itemData = itemDataReader({
    ...{ gameId, settings, load },
    keep: (file) => change(() => ({ itemData: file })),
  });
  const holder = () => ({ claims, file: record?.itemData, keys: itemKeys });

  /** 残せたかを返す。edit には、ほかのタブが書いた分も含めた、いまの内容を渡す。 */
  function change(edit: (now: DeviceRecord) => Partial<DeviceRecord>): Promise<boolean> {
    const done = writing.then(async () => {
      // 初めての端末なら鍵を作る。同じゲームを2つのタブで開いていても、鍵は1つにする。
      const added = record?.boxKeys ? {} : { boxKeys: await newBoxKeys() };
      const spare = { ...added, ...(record ?? { keys: await newKeys() }) } as DeviceRecord;
      const found = await store.load();
      const isBroken = found !== undefined && !(await isPair(found.keys).catch(() => false));
      const { record: next, isKept } = await store.change((now) => {
        // 箱を開ける鍵ができる前に残した記録には、ここで足す。
        const base = { ...added, ...((isBroken ? undefined : now) ?? spare) };
        return { ...base, ...edit(base) };
      });
      await adopt(next);
      return isKept;
    });
    writing = done.catch(() => undefined);
    return done;
  }

  async function device(): Promise<DeviceRecord> {
    await loaded;
    if (!record?.boxKeys) await change(() => ({}));
    if (!record) throw new Error('鍵がありません');
    return record;
  }

  /** ほかのタブで買った分や、消した分を読む。 */
  async function sync(): Promise<void> {
    await loaded;
    const now = Date.now();
    // 読み直さないときも、受け取ったばかりのトークンを残し終えるまでは待つ。
    if (now - syncedAt < SYNC_MS && now >= syncedAt) return void (await writing);
    syncedAt = now;
    const read = writing.then(async () => {
      const found = await store.load();
      if (!found || (found.proof === record?.proof && found.box === record?.box)) return;
      if (await isPair(found.keys).catch(() => false)) await adopt(found);
    });
    writing = read.catch(() => undefined);
    await writing;
  }

  /**
   * 証明を受け取ってからの長さを、端末の時計で測る。時計がずれている端末でも、進み方は同じになる。
   * 時計を戻して先延ばしにできないように、sdk.js に入っている、サーバーの日付とも比べる。
   */
  function isPast(limit: number, issued: number): boolean {
    const receivedAt = record?.receivedAt ?? -Infinity;
    return settings.today >= limit || Date.now() - receivedAt >= limit - issued;
  }

  /** 最後に聞いてから、間を空けたか。時計が戻っていたら、空けたことにする。 */
  function hasRested(ms: number, from = askedAt): boolean {
    const now = Date.now();
    return now - from >= ms || now < from;
  }

  /** サーバーに聞いてよいか。失敗や停止のあとは、間を空ける。 */
  function mayAsk(): boolean {
    if (isForced) return true;
    if (record?.suspendedAt !== undefined && !hasRested(HOUR, record.suspendedAt)) return false;
    return failures === 0 || hasRested(Math.min(HOUR, RETRY_MS * 2 ** (failures - 1)));
  }

  function isDue(): boolean {
    if (!claims || !mayAsk()) return false;
    if (isForced || record?.suspendedAt !== undefined) return true;
    const now = Date.now();
    if (claims.pending) return hasRested(Math.max(PENDING_MS, (now - (pendingSince ?? now)) / 10));
    // 時計が大きく戻っている。どれだけたったのかが分からない。
    if (now < (record?.receivedAt ?? now) - DAY) return true;
    return isPast(claims.renew, claims.iat * 1000);
  }

  /** 聞いた結果を数え、次に聞くまでの間隔を決める。 */
  async function ask(work: () => Promise<void>): Promise<void> {
    isForced = false;
    askedAt = Date.now();
    try {
      await work();
      failures = 0;
      pendingSince = claims?.pending ? (pendingSince ?? Date.now()) : undefined;
    } catch (error) {
      failures += 1;
      failure = error;
      throw error;
    }
  }

  const renew = () =>
    (renewal ??= ask(async () => {
      const { proof = '', ...own } = await device();
      // 待っている間に、購入やほかのタブで新しい証明を受け取っていたら、そちらを残す。
      const unlessChanged = (changes: Partial<DeviceRecord>) =>
        change((now) => (now.proof === proof ? changes : {}));
      try {
        const body = { proof, ...(await claimWith(own, proof)) };
        // 持ち物が変わっていなければ、箱は付いてこない。前の箱を使い続ける。
        const next = await send('/me/proof/renew', { body });
        await unlessChanged({ ...next, receivedAt: Date.now(), suspendedAt: undefined });
      } catch (error) {
        const refusal = error instanceof SdkError ? error.proof : undefined;
        if (refusal === 'erase')
          await unlessChanged({ proof: undefined, box: undefined, receivedAt: undefined });
        else if (refusal === 'suspend') await unlessChanged({ suspendedAt: Date.now() });
        // 混み合いや通信切れでは、何も変えない。間を空けて、もう一度聞く。
        else throw error;
      }
    }).finally(() => (renewal = undefined)));

  const exchange = () =>
    (exchanging ??= ask(async () => {
      const { token, ...own } = await device();
      if (token === undefined) return;
      if (token === fresh) fresh = undefined;
      const used = (now: DeviceRecord) => (now.token === token ? { token: undefined } : {});
      try {
        const body = await claimWith(own, token);
        const { proof, box } = await send('/me/proof', { body, token });
        // 配っている公開鍵が古いと、新しい鍵の証明を確かめられない。次に開いたときに確かめる。
        await change((now) => ({
          ...used(now),
          // 待っている間に、ほかのタブで続きを買っていたら、そちらを残す。
          ...(isNewer(now.proof, proof)
            ? {}
            : { proof, box, receivedAt: Date.now(), suspendedAt: undefined }),
        }));
      } catch (error) {
        const code = error instanceof SdkError ? error.code : undefined;
        if (code === 'unauthorized') await change(used);
        else if (code === 'game_suspended' || code === 'origin_not_allowed')
          await change(() => ({ suspendedAt: Date.now() }));
        else throw error;
      }
    }).finally(() => (exchanging = undefined)));

  const recheck = async (): Promise<void> => {
    await loaded;
    isForced = claims !== null;
    if (isDue()) await renew().catch(() => undefined);
  };

  /**
   * 持っている鍵で開かなかったときに、新しい鍵がないかを聞く。鍵を作り直したゲームで、7日待たせないため。
   * ファイルのほうが壊れていることもあるので、ページを開くたびに1回だけにし、同時に頼まれた分も1つを待つ。
   */
  const askForKeys = async (): Promise<void> => {
    if (!askingKeys && !mayAsk()) return;
    const asking = (askingKeys ??= recheck());
    await asking;
    // 通信切れなどで聞けなかったら、間を空けて、もう一度聞く。
    if (failures > 0 && askingKeys === asking) askingKeys = undefined;
  };

  const usable = (): OwnedItem[] =>
    claims && record?.suspendedAt === undefined && !isExpired(claims) ? claims.items : [];
  const isExpired = ({ iat, exp }: ProofClaims) => isPast(exp * 1000, iat * 1000);

  const keyOf = (item: string): string | undefined =>
    usable().some(({ id }) => id === item) ? itemKeys[item] : undefined;

  return {
    /** 購入画面に渡す、端末の公開鍵。 */
    key: async (): Promise<DeviceKey> => publicKeyOf((await device()).keys),

    /** 購入画面から受け取ったトークンを残す。このページを閉じられても、次に開いたときに証明に替える。 */
    keep({ token }: SessionView): Promise<unknown> {
      fresh = token;
      return change(() => ({ token }));
    },

    /** 鍵を、次に開くページでも使えるように残せるか。 */
    canKeep: (): Promise<boolean> => change(() => ({})),

    /** 購入のあとに、トークンを証明に替える。購入の途中で替えてあれば、結果を聞き直す。 */
    async receive(): Promise<void> {
      await writing;
      if (record?.token !== undefined) await exchange();
      if (claims?.pending) await recheck();
    },

    /** 次に開くまで待たずに、すぐ再確認する。 */
    recheck,

    /** もう持っている品か。小窓は押された処理の中で開くので、待たずに答える。 */
    owns: (item: string): boolean => usable().some(({ id }) => id === item),

    /** 持っている品の、守ったファイルを開く鍵。items() のあとに聞く。 */
    keyOf,

    /** used で開かなかった品の、新しい鍵。変わっていなければ undefined。 */
    async newKeyOf(item: string, used: string): Promise<string | undefined> {
      let isAnswered = true;
      if (keyOf(item) === used) {
        isAnswered = false;
        await within(
          askForKeys().then(() => void (isAnswered = true)),
          KEY_WAIT_MS,
        );
      }
      const key = keyOf(item);
      if (key !== used) return key;
      // ファイルのせいではない。
      if (failures > 0) throw failure;
      if (!isAnswered) throw new Error('No answer about the new key yet');
      return undefined;
    },

    /** 呼ぶたびに新しい写しを返す。ゲームが書き換えても、次に呼んだときには戻っている。 */
    async items(): Promise<ItemWithData[]> {
      await sync();
      const until = Date.now() + WAIT_MS;
      // 買ったばかりで、まだ証明に替えられていない。
      if (record?.token !== undefined) {
        await exchanging?.catch(() => undefined);
        if (record.token !== undefined && (record.token === fresh || mayAsk()))
          await exchange().catch(() => undefined);
        if (record.token !== undefined && failures > 0 && !claims) throw failure;
      } else if (renewal || isDue()) {
        await within(
          renew().catch(() => undefined),
          until - Date.now(),
        );
      }
      const owned = usable();
      if (owned.length === 0) return [];
      await itemData.refresh(holder());
      let found = await itemData.read(holder());
      if (found.hasWrongKey) {
        await within(askForKeys(), until - Date.now());
        await itemData.refresh(holder());
        found = await itemData.read(holder());
      }
      return owned.map((item) => {
        const own = found.data.get(item.id);
        return { ...item, ...(own && { data: own }) };
      });
    },
  };
}
