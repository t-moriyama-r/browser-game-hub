import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, gte, inArray, ne } from 'drizzle-orm';
import {
  choosePictures,
  collectPictures,
  readable,
  type Camera,
  type Picture,
  type Seen,
} from '@game-api/checks';
import { schema, type KeptShot } from '@game-api/db';
import { dayStart } from './calendar.ts';
import type { CheckOptions, CoreContext } from './context.ts';

const { checkRuns } = schema;

/** 1つの品を1回確かめて残す写真の枚数と、1つのゲームで1日に写真を残す件数。 */
const MAX_PICTURES = 15;
const MAX_A_DAY = 20;
const TRIES = 3;
/** 1回の保存を待つ長さと、1度の確認で、置き場所を待つ長さの合計(WAIT の何倍か)。 */
const WAIT = 10_000;
const PATIENCE = 6;
/** 1日で消える場所の写真を、残す場所へ移せる間。消える少し前までにする。 */
const WAITING = 23 * 60 * 60_000;

type Kind = (typeof checkRuns.$inferSelect)['kind'];
type Result = 'works' | 'broken' | 'unsure';

/** 確かめる品。見本のゲームは、どの品でもないので productId が null。 */
export interface RunTarget {
  productId: string | null;
  /** ゲームの中での商品の ID。 */
  keys: string[];
  steps: unknown;
  /** ゲームを開く回数。 */
  opens?: number;
}

export interface RunOutcome {
  result: Result;
  /** 止めたわけか、決められなかったわけ。 */
  reason?: string | null;
  seen?: Seen[];
  lost?: string[];
  /** AI が決めた手順のように、動かしてから分かる手順。 */
  steps?: unknown;
  /** 動かした景品と、そのうち使えた分。書かなければ、商品をまるごと確かめた。 */
  tried?: string[];
  working?: string[];
  /** 使えなかった品。その画面を先に残す。 */
  items?: string[];
  /** 使えなかったと1回分かっただけで、もう1度動かして決める。 */
  isFirst?: boolean;
  /** 人も見ないので、写真を残さない。 */
  isPrivate?: boolean;
  isOurs?: boolean;
}

/** 動かしている1回分。camera で写真を受け取り、close で結果を書く。 */
export interface Album {
  camera?: Camera;
  /** 結果を書き、要る写真を残す。品をどうするかを決めたあとに呼ぶ。書けなくても、決めたことは変えず、失敗も投げない。 */
  close: (outcomeOf: (target: RunTarget) => RunOutcome | null) => Promise<void>;
}

/** 取れなかったファイルの名前は、ゲームが決める。長すぎるものと多すぎるものは、切って残す。 */
const shortened = (paths: string[]): string[] =>
  paths.slice(0, 20).map((path) => readable(path, 200));

/** 写真の置き場所に何かを頼み、できたかを返す。 */
type Save = (work: () => Promise<void>) => Promise<boolean>;

/** 何度か試す。1回も、全部でも、待つ長さを決める。置き場所が答えないせいで、ほかの品の確認を止めないため。 */
function saver(waitMs = WAIT): Save {
  let left = waitMs * PATIENCE;
  return async (work) => {
    for (let i = 0; i < TRIES && left > 0; i += 1) {
      const startedAt = Date.now();
      const stop = new AbortController();
      const late = sleep(Math.min(waitMs, left), 'late', { signal: stop.signal });
      late.catch(() => undefined);
      try {
        if ((await Promise.race([work(), late])) !== 'late') return true;
      } catch {
        // もう1度試す。だめなら、写真なしで進める。
      } finally {
        stop.abort();
        left -= Date.now() - startedAt;
      }
    }
    return false;
  };
}

/** 品を動かして確かめた結果と、使えなかったときの画面を残す。 */
export function checkRunService(context: CoreContext, settings: () => CheckOptions) {
  const { db, onOperatorAlert } = context;
  /** 知らせた日。控えの表に書けないときも、同じ日に何度も知らせない。 */
  let toldOn: number | null = null;

  /** 動かす前に控えを作る。結果が空のままなら、途中で落ちた回だと分かる。控えを作れなくても、確認は進める。 */
  async function open(
    { gameId, kind, hash }: { gameId: string | null; kind: Kind; hash: string },
    targets: RunTarget[],
  ): Promise<Album> {
    const startedAt = new Date();
    const rows = await db
      .insert(checkRuns)
      .values(
        targets.map(({ productId, opens = 0 }) => ({
          ...{ gameId, productId, kind, startedAt, opens },
          contentHash: hash,
        })),
      )
      .returning({ id: checkRuns.id })
      .catch(() => []);
    const store = settings().pictures;
    const taken = collectPictures();
    const save = saver(store?.waitMs);
    const closeOne = async (id: string, target: RunTarget, outcome: RunOutcome) => {
      const own = taken.all().filter(({ product }) => target.keys.includes(product));
      const place = { gameId, productId: target.productId, hash, kind };
      const failed: Kept & { isLost: boolean } = { pictures: 'failed', shots: [], isLost: true };
      const { isLost, ...kept } = await keep(place, own, outcome, save).catch(() => failed);
      const { result, reason = null, seen = [], lost = [], items = [], isOurs = false } = outcome;
      const write = (details: typeof checkRuns.$inferInsert.details) =>
        db
          .update(checkRuns)
          .set({ result, isOurs, finishedAt: new Date(), ...kept, details })
          .where(eq(checkRuns.id, id));
      const steps = outcome.steps ?? target.steps;
      // 文字の記録を書けなくても、結果だけは残す。
      const isWritten = await write({
        ...{ reason, steps, seen, lost: shortened(lost), items },
        left: items,
      }).then(
        () => true,
        () => false,
      );
      if (!isWritten) await write(null);
      return isLost || !isWritten;
    };
    return {
      ...(store && { camera: taken.add }),
      close: async (outcomeOf) => {
        let lostId: string | null | undefined = rows.length < targets.length ? null : undefined;
        for (const [index, target] of targets.entries()) {
          const id = rows[index]?.id;
          const outcome = outcomeOf(target);
          if (!id || !outcome) continue;
          if (await closeOne(id, target, outcome).catch(() => true)) lostId = id;
        }
        if (lostId !== undefined) await tell(gameId, lostId).catch(() => undefined);
      },
    };
  }

  /** 残せなかったことは、1日に1回だけ知らせる。 */
  async function tell(gameId: string | null, id: string | null): Promise<void> {
    const today = dayStart();
    if (toldOn === today.getTime()) return;
    const told = await db.$count(checkRuns, gte(checkRuns.lostToldAt, today)).catch(() => 0);
    if (told === 0) await onOperatorAlert({ kind: 'pictures_lost', gameId });
    toldOn = today.getTime();
    if (told > 0) return;
    if (!id) return;
    await db.update(checkRuns).set({ lostToldAt: new Date() }).where(eq(checkRuns.id, id));
  }

  type Kept = Pick<typeof checkRuns.$inferInsert, 'pictures' | 'shots'>;
  interface Place {
    gameId: string | null;
    productId: string | null;
    hash: string;
    kind: Kind;
  }

  /** 写真を残すかを決めて、残す。isLost は、残すはずの写真を残せなかったか。 */
  async function keep(
    place: Place,
    own: Picture[],
    outcome: RunOutcome,
    save: Save,
  ): Promise<Kept & { isLost: boolean }> {
    const { result, items = [], isFirst = false, isPrivate = false } = outcome;
    const store = settings().pictures;
    const isMoved = await settle(place, outcome, save);
    if (result === 'works' || isPrivate) {
      return { pictures: 'not_needed', shots: [], isLost: !isMoved };
    }
    const none = { shots: [], isLost: !isMoved };
    if (!store || own.length === 0) return { ...none, pictures: 'not_taken' };
    if (await isFull(place)) return { ...none, pictures: 'over_limit' };
    const chosen = choosePictures(own, { max: MAX_PICTURES, first: items });
    const shots: KeptShot[] = [];
    for (const { jpeg, item, scene, step, isMissed } of chosen) {
      const key = `${isFirst ? 'waiting' : 'kept'}/${randomUUID()}.jpg`;
      // 返事がなくても届いていることがある。あとで消せるように、だめだった分の名前も書いておく。
      shots.push({ key, item, scene, step, isMissed });
      if (!(await save(() => store.put(key, jpeg)))) {
        return { pictures: 'failed', shots, isLost: true };
      }
    }
    return { pictures: isFirst ? 'waiting' : 'kept', shots, isLost: !isMoved };
  }

  /**
   * 1日で消える場所に置いた、この品の同じ中身の写真をどうするか決める。
   * また使えなかったか、決められなかった景品が写っていれば残し、どれも使えるようになれば消えるのに任せる。
   * まだ動かし直していない景品が残っていれば、待たせておく。返すのは、残す分を全部移せたか。
   */
  async function settle(
    { hash, productId }: Place,
    { result, tried, working = [], items = [], isOurs = false, isFirst, isPrivate }: RunOutcome,
    save: Save,
  ): Promise<boolean> {
    if (!productId) return true;
    const rows = await db
      .select()
      .from(checkRuns)
      .where(
        and(
          ...[eq(checkRuns.productId, productId), eq(checkRuns.pictures, 'waiting')],
          eq(checkRuns.contentHash, hash),
        ),
      );
    // 数え直しになって、もう1度「1回目」になった分は、新しい写真のほうを待たせる。
    const good = [...working, ...(isFirst || isPrivate ? items : [])];
    const isAllGood = result === 'works' || isPrivate === true || isFirst === true;
    const [bad, over]: [Waiting, string[]] = [[], []];
    for (const row of rows) {
      const own = row.details?.left ?? [];
      // 商品をまるごと確かめた回か、どの景品の写真か分からない分は、その回の結果で決める。
      if (!tried || !row.details || own.length === 0) {
        if (isAllGood) over.push(row.id);
        else bad.push(row);
        continue;
      }
      const left = own.filter((id) => !good.includes(id));
      if (left.some((id) => tried.includes(id))) bad.push(row);
      else if (left.length === 0) over.push(row.id);
      else if (left.length < own.length) {
        const details = { ...row.details, left };
        await db.update(checkRuns).set({ details }).where(eq(checkRuns.id, row.id));
      }
    }
    if (over.length > 0) {
      await db
        .update(checkRuns)
        .set({ pictures: 'not_needed', shots: [] })
        .where(inArray(checkRuns.id, over));
    }
    return promote(bad, isOurs, save);
  }

  type Waiting = (typeof checkRuns.$inferSelect)[];

  /**
   * 写真を、残す場所へ移す。もう消えていれば、撮れなかったのと同じに扱う。
   * 2回目でこちらの故障と分かったら、1回目もそう書き直す。返すのは、全部移せたか。
   */
  async function promote(rows: Waiting, isOurs: boolean, save: Save): Promise<boolean> {
    const store = settings().pictures;
    if (!store) return true;
    let isMoved = true;
    for (const { id, startedAt, shots, details } of rows) {
      const isThere = Date.now() - startedAt.getTime() < WAITING;
      let pictures: Kept['pictures'] = isThere ? 'kept' : 'not_taken';
      const moved: KeptShot[] = [];
      for (const shot of isThere ? shots : []) {
        const key = shot.key.replace('waiting/', 'kept/');
        moved.push({ ...shot, key });
        if (await save(() => store.keep(shot.key, key))) continue;
        pictures = 'failed';
        isMoved = false;
        break;
      }
      await db
        .update(checkRuns)
        .set({
          ...{ pictures, shots: moved },
          ...(isOurs && {
            ...{ isOurs, result: 'unsure' as const },
            details: details && { ...details, reason: null },
          }),
        })
        .where(eq(checkRuns.id, id));
    }
    return isMoved;
  }

  /**
   * 1日に残す回数を超えたか。買った人の「使えない」で動かした分は、ほかの確認と別に数える。
   */
  const isFull = async ({ gameId, kind }: Place): Promise<boolean> =>
    gameId !== null &&
    (await db.$count(
      checkRuns,
      and(
        ...[eq(checkRuns.gameId, gameId), gte(checkRuns.startedAt, dayStart())],
        (kind === 'reports' ? eq : ne)(checkRuns.kind, 'reports'),
        inArray(checkRuns.pictures, ['kept', 'waiting']),
      ),
    )) >= MAX_A_DAY;

  return { open };
}
