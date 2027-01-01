import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, lt } from 'drizzle-orm';
import { choosePictures, isJpeg, type Camera, type Picture, type Seen } from '@game-api/checks';
import { schema, type KeptShot } from '@game-api/db';
import { dayStart } from './calendar.ts';
import type { CheckOptions, CoreContext } from './context.ts';

const { checkRuns } = schema;

/** 1つの品を1回確かめて残す写真の枚数と、1つのゲームで1日に写真を残す件数。 */
const MAX_PICTURES = 15;
const MAX_A_DAY = 20;
const TRIES = 3;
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
}

export interface RunOutcome {
  result: Result;
  /** 止めたわけか、決められなかったわけ。 */
  reason?: string | null;
  seen?: Seen[];
  lost?: string[];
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
  /** 結果を書き、要る写真を残す。品をどうするかを決めたあとに呼ぶ。書けなくても、決めたことは変えない。 */
  close: (outcomeOf: (target: RunTarget) => RunOutcome | null) => Promise<void>;
}

/** 品を動かして確かめた結果と、使えなかったときの画面を残す。 */
export function checkRunService(context: CoreContext, settings: () => CheckOptions) {
  const { db, onOperatorAlert } = context;

  /** 動かす前に控えを作る。結果が空のままなら、途中で落ちた回だと分かる。 */
  async function open(
    { gameId, kind, hash }: { gameId: string | null; kind: Kind; hash: string },
    targets: RunTarget[],
  ): Promise<Album> {
    const startedAt = new Date();
    const rows = await db
      .insert(checkRuns)
      .values(
        targets.map(({ productId }) => ({
          ...{ gameId, productId, kind, startedAt },
          contentHash: hash,
        })),
      )
      .returning({ id: checkRuns.id });
    const store = settings().pictures;
    const taken: Picture[] = [];
    const camera: Camera = (picture) => void (isJpeg(picture.jpeg) && taken.push(picture));
    return {
      ...(store && { camera }),
      close: async (outcomeOf) => {
        let isLost = false;
        for (const [index, target] of targets.entries()) {
          const id = rows[index]?.id;
          const outcome = outcomeOf(target);
          if (!id || !outcome) continue;
          const own = taken.filter(({ product }) => target.keys.includes(product));
          const kept = await keep({ gameId, productId: target.productId, hash }, own, outcome);
          isLost ||= kept.pictures === 'failed';
          const { result, reason = null, seen = [], lost = [], isOurs = false } = outcome;
          await db
            .update(checkRuns)
            .set({
              ...{ result, isOurs, finishedAt: new Date(), ...kept },
              details: { reason, steps: target.steps, seen, lost },
            })
            .where(eq(checkRuns.id, id));
        }
        if (isLost && !(await hasLostToday(startedAt))) {
          await onOperatorAlert({ kind: 'pictures_lost', gameId });
        }
      },
    };
  }

  type Kept = Pick<typeof checkRuns.$inferInsert, 'pictures' | 'shots'>;
  interface Place {
    gameId: string | null;
    productId: string | null;
    hash: string;
  }

  /** 写真を残すかを決めて、残す。 */
  async function keep(place: Place, own: Picture[], outcome: RunOutcome): Promise<Kept> {
    const { result, items = [], isFirst = false, isPrivate = false } = outcome;
    const store = settings().pictures;
    // 前の回で使えなかった分。続けて2回使えなかったと分かれば残し、そうでなければ消えるのに任せる。
    const before = place.productId ? await waitingOf(place, place.productId) : [];
    if (result === 'works' || isPrivate) {
      await forget(before);
      return { pictures: 'not_needed', shots: [] };
    }
    if (!store || own.length === 0) return { pictures: 'not_taken', shots: [] };
    if (!isFirst) await promote(before);
    else await forget(before);
    if (await isFull(place.gameId)) return { pictures: 'over_limit', shots: [] };
    const chosen = choosePictures(own, { max: MAX_PICTURES, first: items });
    const shots: KeptShot[] = [];
    for (const { jpeg, item, scene, step, isMissed } of chosen) {
      const key = `${isFirst ? 'waiting' : 'kept'}/${randomUUID()}.jpg`;
      if (!(await persist(() => store.put(key, jpeg)))) return { pictures: 'failed', shots: [] };
      shots.push({ key, item, scene, step, isMissed });
    }
    return { pictures: isFirst ? 'waiting' : 'kept', shots };
  }

  /** 1日で消える場所に置いた、この品の同じ中身の写真。 */
  const waitingOf = ({ hash }: Place, productId: string) =>
    db
      .select()
      .from(checkRuns)
      .where(
        and(
          ...[eq(checkRuns.productId, productId), eq(checkRuns.pictures, 'waiting')],
          eq(checkRuns.contentHash, hash),
        ),
      )
      .orderBy(desc(checkRuns.startedAt));

  type Waiting = Awaited<ReturnType<typeof waitingOf>>;

  const forget = async (rows: Waiting) => {
    if (rows.length === 0) return;
    await db
      .update(checkRuns)
      .set({ pictures: 'not_needed', shots: [] })
      .where(
        inArray(
          checkRuns.id,
          rows.map(({ id }) => id),
        ),
      );
  };

  /** いちばん新しい回の写真を、残す場所へ移す。もう消えていれば、撮れなかったのと同じに扱う。 */
  async function promote([last, ...older]: Waiting): Promise<void> {
    await forget(older);
    const store = settings().pictures;
    if (!last || !store) return;
    const shots = last.shots.map((shot) => ({
      ...shot,
      key: shot.key.replace('waiting/', 'kept/'),
    }));
    const isThere = Date.now() - last.startedAt.getTime() < WAITING;
    let pictures: Kept['pictures'] = isThere ? 'kept' : 'not_taken';
    for (const [index, { key }] of last.shots.entries()) {
      const to = shots[index]?.key;
      if (!to || pictures !== 'kept') break;
      if (!(await persist(() => store.keep(key, to)))) pictures = 'failed';
    }
    await db
      .update(checkRuns)
      .set({ pictures, shots: pictures === 'kept' ? shots : [] })
      .where(eq(checkRuns.id, last.id));
  }

  /** 何度か試して、できたかを返す。 */
  async function persist(work: () => Promise<void>): Promise<boolean> {
    for (let i = 0; i < TRIES; i += 1) {
      try {
        await work();
        return true;
      } catch {
        // もう1度試す。だめなら、写真なしで進める。
      }
    }
    return false;
  }

  /** わざと使えない品を作り続けても、置き場所を使い切れないようにする。 */
  const isFull = async (gameId: string | null): Promise<boolean> =>
    gameId !== null &&
    (await db.$count(
      checkRuns,
      and(
        ...[eq(checkRuns.gameId, gameId), gte(checkRuns.startedAt, dayStart())],
        inArray(checkRuns.pictures, ['kept', 'waiting']),
      ),
    )) >= MAX_A_DAY;

  /** 保存できなかったことは、1日に1回だけ知らせる。 */
  const hasLostToday = async (before: Date): Promise<boolean> =>
    (await db.$count(
      checkRuns,
      and(
        ...[eq(checkRuns.pictures, 'failed'), gte(checkRuns.startedAt, dayStart())],
        lt(checkRuns.startedAt, before),
      ),
    )) > 0;

  return { open };
}
