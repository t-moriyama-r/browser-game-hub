import { and, eq, inArray } from 'drizzle-orm';
import type { ReportAnswer } from '@game-api/contracts';
import type { CheckOptions, Core, CoreOptions, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { complaint, scriptedChecks } from './checks.ts';
import { temporaryHarness } from './harness.ts';

const { fileWatches, gameChecks, itemReports, productChecks, products, sampleRuns } = schema;

/** 確認の仕組みを代わりに差し替えたサービスと、販売を始めたゲーム1本。 */
export async function checkedGame(
  rules: Partial<CheckOptions> = {},
  options: Partial<CoreOptions> = {},
) {
  const script = scriptedChecks(rules);
  const alerts: OperatorAlert[] = [];
  const h = await temporaryHarness({
    checks: script.checks,
    ...options,
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  // ほかのテストのゲームが、このテストの仕事に混ざらないようにする。
  await h.db.update(products).set({ active: false });
  await h.db.update(gameChecks).set({ status: 'done' });
  await h.db.delete(sampleRuns);
  await h.db.update(productChecks).set({ reviewSince: null, reviewCause: null, reviewBy: null });
  await h.db.update(fileWatches).set({ stoppedAt: null, nextLookAt: null });
  // 1日の上限はサービス全体で数えるので、ほかのテストの返金も消しておく。
  await h.db.update(itemReports).set({ automatic: false, cause: null, answeredAt: null });
  await h.db
    .update(itemReports)
    .set({ status: 'closed', settledAt: new Date() })
    .where(inArray(itemReports.status, ['checking', 'person']));
  await h.core.deliverMails();
  h.sent.length = 0;
  const { developer, game } = await h.newGame();
  const { developerId } = developer;
  const owner = await h.db.query.developers.findFirst({
    where: eq(schema.developers.id, developerId),
  });
  if (!owner) throw new Error('developer was not created');
  /** 開発者が、自分のサイトで買ってみる。 */
  const tryOut = async (...ids: string[]) => {
    const me = await h.newPlayer(game.id, owner.userId);
    for (const id of ids) await h.buy(me, id);
  };
  const stateOf = async (id = 'stage2') => (await h.core.viewChecks(game.id))?.[id];
  const buyAs = async (id = 'stage2') => {
    const player = await h.newPlayer(game.id);
    return { player, order: await h.buy(player, id) };
  };
  const productId = async (key = 'stage2') => {
    const rows = await h.db.query.products.findMany({ where: eq(products.gameId, game.id) });
    return rows.find((row) => row.key === key)?.id ?? '';
  };
  const subjects = async () => {
    await h.core.deliverMails();
    return h.sent.map(({ subject }) => subject.replace(/^【.*】/, ''));
  };
  const todos = async () => {
    const rows = await h.db.query.products.findMany({ where: eq(products.gameId, game.id) });
    const own = new Set(rows.map(({ id }) => id));
    return (await h.core.listTodos()).filter(({ id }) => own.has(id));
  };
  /** 別の人が買って「使えない」と知らせる。 */
  const report = async (count = 1, id = 'stage2') => {
    const made = [];
    for (let i = 0; i < count; i += 1) {
      const { player, order } = await buyAs(id);
      await h.core.reportOrder(player.userId, order.id, complaint);
      made.push({ player, order });
    }
    return made;
  };
  /** 運営が、人に回ってきた分をすべて見て決める。 */
  const settleAll = async (
    productId: string,
    answer: ReportAnswer,
    by: Parameters<Core['settleReports']>[2],
  ) => {
    const rows = await h.db.query.itemReports.findMany({
      where: and(eq(itemReports.productId, productId), eq(itemReports.status, 'person')),
    });
    const seen = rows.map(({ orderId }) => orderId);
    await h.core.settleReports(productId, { answer, seen }, by);
  };
  /** 買った人の購入履歴に出る、知らせの状態。 */
  const reportState = async (
    made: { player: { userId: string }; order: { id: string } } | undefined,
  ) => {
    const { orders } = await h.core.listHistory(made?.player.userId ?? '');
    return orders.find(({ id }) => id === made?.order.id)?.report;
  };
  const passed = async () => {
    await tryOut('stage2');
    await h.core.runChecks();
    script.reviewed.length = 0;
  };
  return {
    ...{ ...h, ...script, alerts, developer, owner, game, tryOut, stateOf, buyAs, productId },
    ...{ settleAll, subjects, todos, report, reportState, passed },
  };
}
