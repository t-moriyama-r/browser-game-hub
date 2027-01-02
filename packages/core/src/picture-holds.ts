import { and, eq, exists, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { schema } from '@game-api/db';
import type { CoreContext, StepOptions } from './context.ts';
import { isPartlyReturned } from './order-state.ts';

const { checkRuns, orders, productChecks, productVersions, providerEvents } = schema;

const DAY = 24 * 60 * 60_000;
/** 終わってから、写真を残しておく長さ。 */
const AFTER_END = 30 * DAY;
/** 置き場所が写真を消すまでの長さ。入れ物の期限と合わせる。 */
export const KEPT_FOR = 180 * DAY;
/** 期限で消えるように戻すのを、試し続ける長さ。 */
const RELEASE_FOR = 3 * DAY;
/** 期限のこれだけ前から、消さない印を付ける。見回りが何日か止まっても、間に合う長さ。 */
const AHEAD = 10 * DAY;

/** カードの申し立てか、開発者の異議などへの運営の確認が続いている間、使えなかった品の写真を消さずに置く。 */
export function pictureHoldService({ db, checks }: CoreContext) {
  /** 返金したあとに届き、運営がまだ見ていない申し立て。注文は、返金したときのままになる。 */
  const isLateDispute = exists(
    db
      .select({ id: providerEvents.eventId })
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.paymentId, orders.paymentId)],
          ...[eq(providerEvents.provider, orders.provider)],
          ...[eq(providerEvents.type, 'payment.disputed')],
          ...[eq(providerEvents.status, 'needs_review'), isNull(providerEvents.reviewedAt)],
        ),
      ),
  );

  /** 一部だけに負けたあとも、別の申し立てが続いている注文。全部の注文と比べるので、注文ごとではなく、まとめて1回だけ探す。 */
  const isStillDisputed = sql`(orders.provider, orders.payment_id) in (
    select d.provider, d.payment_id from provider_events d
    where d.type in ('payment.disputed', 'payment.dispute_won', 'payment.dispute_lost')
    group by d.provider, d.payment_id, d.dispute_id
    having bool_and(d.type = 'payment.disputed'))`;

  /**
   * 申し立てか、運営の確認が、いま続いている商品。
   * 異議だけを見ると、待っている間に確認のわけが替わったときに見失う。運営を待っている商品は、どれも残す。
   */
  const isOpen = or(
    exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .where(
          and(
            eq(productVersions.productId, checkRuns.productId),
            or(
              ...[eq(orders.status, 'disputed'), isLateDispute],
              and(isPartlyReturned, isStillDisputed),
            ),
          ),
        ),
    ),
    exists(
      db
        .select({ id: productChecks.productId })
        .from(productChecks)
        .where(
          and(
            eq(productChecks.productId, checkRuns.productId),
            isNotNull(productChecks.reviewSince),
          ),
        ),
    ),
  );
  /** 途中で保存に失敗した回にも、先に保存できた写真が残っている。 */
  const hasPictures = and(
    inArray(checkRuns.pictures, ['kept', 'failed']),
    sql`jsonb_array_length(${checkRuns.shots}) > 0`,
  );

  /**
   * 見回りのたびに、続いている分の期限を先へ延ばす。終わった時刻を別に控えなくても、終わってから30日まで残る。
   * 印を付けるのは、消える日が近い分だけ。何度付けても同じなので、続いている間は見回りのたびに付け直す。
   */
  async function holdPictures({
    now = new Date(),
    signal,
    onStep,
  }: StepOptions & { now?: Date } = {}): Promise<void> {
    const store = checks?.holds;
    if (!store) return;
    const at = (ms: number) => new Date(now.getTime() + ms);
    await db
      .update(checkRuns)
      .set({ holdUntil: at(AFTER_END) })
      .where(and(hasPictures, isOpen));
    const due = await db
      .select({
        ...{ id: checkRuns.id, pictures: checkRuns.pictures, shots: checkRuns.shots },
        holdUntil: checkRuns.holdUntil,
      })
      .from(checkRuns)
      .where(
        or(
          eq(checkRuns.isHeld, true),
          and(
            ...[hasPictures, gt(checkRuns.holdUntil, now)],
            ...[gt(checkRuns.startedAt, at(-KEPT_FOR))],
            lte(checkRuns.startedAt, at(AHEAD - KEPT_FOR)),
          ),
        ),
      );
    const errors: unknown[] = [];
    for (const { id, pictures, shots, holdUntil } of due) {
      if (signal?.aborted) break;
      const isHeld = holdUntil !== null && holdUntil > now;
      const isLate = holdUntil === null || holdUntil <= at(-RELEASE_FOR);
      const mark = () => db.update(checkRuns).set({ isHeld }).where(eq(checkRuns.id, id));
      // 先に書くので、一部にしか付けられなくても、あとで必ず外しに行く。
      if (isHeld) await mark();
      const kept = shots.filter(({ key }) => key.startsWith('kept/'));
      const tried = await Promise.allSettled(kept.map(({ key }) => store.hold(key, isHeld)));
      const failed = tried.flatMap((one, i) =>
        one.status === 'rejected' ? [{ error: one.reason as unknown, i }] : [],
      );
      // 保存が途中で止まった回の最後の1枚は、置き場所にないことがあるので、知らせない。
      const isMissing = (i: number) => pictures === 'failed' && i === kept.length - 1;
      errors.push(...failed.filter(({ i }) => !isMissing(i)).map(({ error }) => error));
      // 戻せた分から先に消えていくので、いつまでも全部はそろわない。何日か試したら、あとは2年の期限に任せる。
      if (!isHeld && (failed.length === 0 || isLate)) await mark();
      onStep?.();
    }
    if (errors.length > 0) throw new AggregateError(errors, '写真の期限を変えられませんでした');
  }

  return { holdPictures };
}
