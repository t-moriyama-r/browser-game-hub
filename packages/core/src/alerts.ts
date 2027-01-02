import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import { flagReasons } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { latestVersion } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { plain } from './mail-text.ts';
import { askFor } from './errands.ts';

const { developers, games, operatorAlerts, operators } = schema;

/** 続けて出た知らせを1通にまとめるために、送るのを待つ時間。 */
const GATHER_MS = 60_000;
/** 送れなかったときに、次に試すまでの分。人が気づくまで、最後の間隔で試し続ける。 */
const RETRY_MINUTES = [1, 5, 30, 120];
/** これだけ続けて送れなければ、「要対応」に出す。 */
export const STUCK_AFTER = 3;
/** 1通に書く知らせの数。残りは「要対応」で見てもらう。 */
const MAX_LINES = 30;
/** 知らせをまとめる処理が、同時に動かないようにする番号。返金の番号とは別にする。 */
const ALERT_LOCK = 7_301_002;
const URGENT: OperatorAlert['kind'][] = [
  'check_due',
  'check_urgent',
  'disputed',
  'settlement_failed',
  'webhook_failed',
  'payout_webhook_failed',
  'payout_returned',
  'bank_change',
  'recovery_failed',
  'payment_stuck',
  'ledger_mismatch',
  'payouts_idle',
  'keys_replaced',
  'cards_unread',
  'sales_full',
  'service_stopped',
];

const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`;
const when = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', {
    ...{ timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' },
  });

/** メールのつまずきは、メールでは送らない。故障を何度も知らせることになり、混み合っているときは、さらに数を使う。 */
export const isMailed = ({ kind }: OperatorAlert) =>
  kind !== 'mail_failed' && kind !== 'mails_crowded';

/**
 * 運営への知らせを、設定したアドレスにメールで送る。
 * 中身は「何が起きたか」だけにし、決めるのは「要対応」の画面でしてもらう。
 */
export function alertService({ db, mailer, support, operatorEmail }: CoreContext) {
  /** ゲームと品の名前は開発者が付けたものなので、リンクや偽の行を混ぜられないようにする。 */
  async function describe(alert: OperatorAlert): Promise<string> {
    const nameOf = async (gameId: string) => {
      const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
      return `「${plain(game?.name ?? gameId)}」`;
    };
    const itemOf = async ({ gameId, productId }: { gameId: string; productId: string }) =>
      `${await nameOf(gameId)}の「${plain((await latestVersion(db, productId))?.name ?? productId)}」`;
    const ownerOf = async (developerId: string) => {
      const owner = await db.query.developers.findFirst({ where: eq(developers.id, developerId) });
      return plain(owner?.name ?? developerId);
    };
    switch (alert.kind) {
      case 'check_urgent':
        return `急ぎ: ${await itemOf(alert)}を確認してください。${when(alert.until)}までに決めなければ、自動で販売を止めます`;
      case 'check_due':
        return `期限が近づいています: ${await itemOf(alert)}の販売は、${when(alert.until)}に自動で止まります`;
      case 'check_held':
        return `${await itemOf(alert)}は販売できない商品の可能性があるため、販売を止めました。販売してよいかどうかを決めてください`;
      case 'check_failed':
        return `${await nameOf(alert.gameId)}の商品を、自動では確認できませんでした`;
      case 'checks_broken':
        return '急ぎ: 商品を確認する仕組みが壊れています。見本のゲームも動きませんでした。商品は止めず、返金もしていません。届いた「使えない」は6時間ごとに確かめ直し、2日たっても決まらなければ「要対応」に出します';
      case 'pictures_lost':
        return `${alert.gameId ? await nameOf(alert.gameId) : '見本のゲーム'}の確認で、画面の写真か結果の記録を残せませんでした。商品をどうするかは、もう決まっています。続くときは、データベースと写真の置き場所を確認してください`;
      case 'payment_review':
        return `返金が必要な可能性のある支払いがあります。${alert.orderId ? `注文番号: ${alert.orderId}` : 'こちらに注文の記録がありません'}`;
      case 'disputed': {
        const isPast = alert.respondBy !== null && new Date(alert.respondBy) <= new Date();
        const until =
          alert.respondBy && !isPast
            ? `${when(alert.respondBy)}までに、決済会社の画面で反論を提出してください`
            : isPast
              ? '通知が遅れ、反論の期限を過ぎています。決済会社の画面で確認してください'
              : '反論の期限を、決済会社の画面で確認してください';
        return `急ぎ: カード会社への申し立て（チャージバック）が届きました。${until}。${alert.orderId ? `注文番号: ${alert.orderId}` : 'こちらに注文の記録がありません'}`;
      }
      case 'refunds_stopped':
        return alert.scope === 'service'
          ? '自動の返金が、サービス全体の今日の上限に届きました。今日はもう自動では返金しません。残りはすべて、返金するかどうかを「要対応」で決めてください'
          : `${await nameOf(alert.gameId)}の自動の返金が、今日の上限に届きました。今日はもう自動では返金しません。残りは、返金するかどうかを「要対応」で決めてください`;
      case 'sales_stopped':
        return `${await nameOf(alert.gameId)}の販売を、自動で止めました。理由: ${plain(alert.reason)}`;
      case 'site_listed':
        return `${await nameOf(alert.gameId)}: ${plain(alert.reason)}。販売はすでに止まっています。買った人の画面には、サイトへのリンクを出しません`;
      case 'sites_unchecked':
        return `登録されたサイトを、危険なサイトの一覧と照合できませんでした。まだ照合していないゲーム: ${alert.count}本。販売は続けています。1時間ごとに自動でやり直します。続くときは、一覧の会社の状況と設定を確認してください`;
      case 'sales_near_limit': {
        const name = await ownerOf(alert.developerId);
        return `開発者「${name}」の今月の売上が、上限${yen(alert.limit)}のうち${yen(alert.sold)}になりました`;
      }
      case 'loss_near_limit': {
        const [whose, who] =
          alert.limit === 'total' ? ['全体の', 'だれも'] : ['初めて買う人の', '初めての人は'];
        return `カード会社への申し立てで失う可能性のある額が、${whose}上限${yen(alert.max)}のうち${yen(alert.sum)}になりました。上限に届くと、${who}新しく購入できなくなります`;
      }
      case 'service_stopped': {
        const what = alert.target === 'purchases' ? 'すべての購入' : '初めて買う人の購入';
        return `急ぎ: カード会社への申し立てと不正利用の警告が今月${alert.reports}件になったため、${what}を自動で止めました。買った商品は、そのまま使えます。中身を確かめてから、「全体の停止」で再開してください`;
      }
      case 'sales_full':
        return {
          total:
            '急ぎ: カード会社への申し立てで失う可能性のある額が、全体の上限に届き、上限を超える購入を断っています。買った商品は、そのまま使えます。決めた日数がたった支払いから順に外れ、また購入できるようになります',
          newcomers:
            '急ぎ: カード会社への申し立てで失う可能性のある額が、初めて買う人の上限に届き、初めての人の、上限を超える購入を断っています。前に買って問題のなかった人は購入できます',
          today:
            '急ぎ: 初めて買う人の今日の分が上限に届き、初めての人の、上限を超える購入を断っています。明日になると、また購入できます。前に買って問題のなかった人は購入できます',
        }[alert.limit];
      case 'settlement_failed': {
        const name = await ownerOf(alert.developerId);
        return `急ぎ: 開発者「${name}」の振込額を計算できませんでした（${plain(alert.reason)}）。ほかの開発者の分は続けています。原因を直してから、もう一度精算してください`;
      }
      case 'checks_near_budget':
        return `商品を確認するAIの今月の費用が、上限${yen(alert.budget)}のうち${yen(Math.round(alert.spent))}になりました`;
      case 'sales_held':
        return `${await nameOf(alert.gameId)}の商品が、短い間に集中して売れました。確認が終わるまで、振込を保留にします`;
      case 'game_flagged':
        return `${await nameOf(alert.gameId)}が通報されました。理由: ${flagReasons.ja[alert.reason]}`;
      case 'webhook_failed':
        return `急ぎ: 決済会社（${alert.provider}）の通知を処理できませんでした。自動の再試行で処理できることもあります。続くときは、サーバーの記録を確認してください`;
      case 'payout_webhook_failed':
        return `急ぎ: 振込の会社（${alert.provider}）の通知を処理できませんでした。3日ほど自動で再試行し、そのあとは止まります。続くときは、サーバーの記録を確認して原因を直し、requeue で列に戻してください`;
      case 'payout_returned': {
        const name = await ownerOf(alert.developerId);
        return `急ぎ: 開発者「${name}」への完了した振込${yen(alert.amount)}が、銀行から戻されました。台帳は振込前の状態に戻してあります。振込先が直ったら、「精算と振込」の画面でもう一度振り込んでください`;
      }
      case 'bank_change': {
        const name = await ownerOf(alert.developerId);
        const what = {
          requested: 'から、振込先の口座を変更したいという申し込みがありました',
          entered: 'の、承認した申し込みの新しい口座が登録されました',
          held: 'の振込先が、まだ確認していない口座に変わりました',
        }[alert.state];
        return `急ぎ: 開発者「${name}」${what}。本人に確認するまで、この人への振込は止まっています。「要対応」で決めてください`;
      }
      case 'events_recovered':
        return `決済会社（${alert.provider}）の通知のうち、まだ処理していなかった${alert.count}件を取得し直しました。続くときは、通知の受け取りの設定と、列にたまっていないかを確認してください`;
      case 'recovery_failed':
        return `急ぎ: 決済会社（${alert.provider}）から、届いていない通知を取得できませんでした。支払ったのに商品を受け取れていない人がいる可能性があります。サーバーの記録を確認してください`;
      case 'payment_stuck':
        return `急ぎ: カードの入力は済んでいますが、引き落としか商品の付与が終わっていません。決済会社の画面で確認してください。注文番号: ${alert.orderId}`;
      case 'ledger_mismatch': {
        const part = (name: string, { count, ids }: { count: number; ids: string[] }) =>
          count === 0 ? [] : [`${name}${count}件（番号: ${ids.join('、')}）`];
        const parts = [...part('注文', alert.orders), ...part('振込', alert.payouts)];
        return `急ぎ: 台帳と合わない記録があります。次の振込の前に確認してください。${parts.join('、')}`;
      }
      case 'payouts_idle': {
        const last = alert.checkedAt
          ? `最後に動いたのは${when(alert.checkedAt)}です`
          : 'まだ一度も動いていません';
        const parts = [
          ...(alert.refunds > 0 ? [`返金${alert.refunds}件`] : []),
          ...(alert.payouts > 0 ? [`振込${alert.payouts}件`] : []),
        ];
        return `急ぎ: 振込の処理が動いていないため、2日より前に決めた${parts.join('と')}が進んでいません。${last}。手順書の「返金と振込のプログラム」に沿って確認してください`;
      }
      case 'keys_replaced': {
        const who = await db.query.operators.findFirst({
          where: eq(operators.id, alert.operatorId),
        });
        const { games: made, itemKeys, restorable, products } = alert;
        return `急ぎ: 運営「${plain(who?.name ?? alert.operatorId)}」の名前で、鍵の立て直し（recover）が動きました。確かめられなかったゲーム: ${made}件、作り直した鍵: ${itemKeys - restorable}個、元に戻した鍵: ${restorable}個、販売を止めた商品: ${products}件。名前が本人のものかは確かめていません。心当たりがないときは、サーバーに入れる人を確認し、手順書の「ITEM_SECRET を控えごと失くしたとき」に沿って元に戻してください`;
      }
      case 'cards_unread':
        return `急ぎ: 申し立てを受けて止めたカードのうち${alert.count}枚を見分けられません。分かるまで、カードでの購入をすべて断ります。決済会社に自動で聞き直すので、すぐに再開していることもあります。続くときは、サーバーの記録と ITEM_SECRET の設定を確認してください。設定が正しくても続くなら、運営の画面で次の注文を探し、止めたままにするかを決めてください: ${alert.orderIds.join('、')}`;
      case 'cards_kept':
        return `退会した人や、カードを消した人のカードを、30日たっても決済会社から外せません。${alert.count}件。決済会社の鍵の権限を確認してください`;
      case 'mails_crowded':
        return alert.state === 'refusing'
          ? `確認コードを断っています。直近24時間に送った数: ${alert.count}通（上限${alert.max}通）。余裕があっても、1時間の分を使い切ると断ります。2時間たっても次の知らせが来なければ、もう断っていません`
          : `確認コードのメールが、1日に送れる${alert.max}通のうち${alert.count}通になりました`;
      case 'mail_failed':
        return '送信できなかったメールがあります';
      default:
        // 置き替えの途中では、別の版が書いた知らせも届く。
        return '別の版が書いた知らせがあります。「要対応」を確認してください';
    }
  }

  /** 何件もまとめて書き換えるので、1つずつ順番に動かす。別々の知らせから取り始めると、互いに待ち合って止まる。 */
  const inTurn = <T>(work: (tx: Transaction) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${ALERT_LOCK})`);
      return work(tx);
    });

  /** 送る分を1つ取る。途中で落ちて、もう一度送るときも、同じ組のままにする。 */
  const claim = () =>
    inTurn(async (tx) => {
      const due = and(
        eq(operatorAlerts.status, 'waiting'),
        lte(operatorAlerts.nextAttemptAt, new Date()),
      );
      const [first] = await tx
        .select()
        .from(operatorAlerts)
        .where(due)
        .orderBy(asc(operatorAlerts.nextAttemptAt), asc(operatorAlerts.id))
        .limit(1);
      if (!first) return null;
      const attempts = first.attempts + 1;
      const wait = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1] ?? 0;
      const batch = first.batch ?? randomUUID();
      // 組が決まっていなければ、待っている分をまとめる。まだ集めている途中の分も、一緒に送る。
      const mine = first.batch
        ? eq(operatorAlerts.batch, first.batch)
        : and(eq(operatorAlerts.status, 'waiting'), isNull(operatorAlerts.batch));
      const retryAt = new Date(Date.now() + wait * 60_000);
      const alerts = await tx
        .update(operatorAlerts)
        .set({ batch, attempts, nextAttemptAt: retryAt })
        .where(mine)
        .returning();
      return { batch, alerts, retryAt };
    });

  return {
    /**
     * 運営に知らせることを、送る予定に入れる。アドレスを決めていなければ、画面だけで知らせる。
     * tx を渡すと、もとの処理と一緒に書く。片方だけが残ることがない。
     */
    async postAlert(alert: OperatorAlert, tx: Database | Transaction = db): Promise<void> {
      if (!operatorEmail || !isMailed(alert)) return;
      const nextAttemptAt = new Date(Date.now() + GATHER_MS);
      await tx.insert(operatorAlerts).values({ alert, nextAttemptAt });
      askFor('mails', nextAttemptAt);
    },

    /** 送る時刻が来た知らせを、1通にまとめて送る。同時に動かしても、同じ知らせは2通にならない。 */
    async deliverAlerts(): Promise<void> {
      if (!operatorEmail) return;
      for (;;) {
        const claimed = await claim();
        if (!claimed) return;
        const { batch } = claimed;
        const rank = ({ kind }: OperatorAlert) => (URGENT.includes(kind) ? 0 : 1);
        const alerts = claimed.alerts
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map(({ alert }) => alert)
          .sort((a, b) => rank(a) - rank(b));
        const rest = alerts.length - MAX_LINES;
        const isUrgent = alerts.some((alert) => rank(alert) === 0);
        try {
          const lines = await Promise.all(alerts.slice(0, MAX_LINES).map(describe));
          const countOf = (line: string) => lines.filter((other) => other === line).length;
          await mailer.send({
            ...{ id: batch, to: operatorEmail, fromName: support.serviceName.ja },
            subject: `【${support.serviceName.ja} 運営】${isUrgent ? '急ぎの' : ''}知らせが${alerts.length}件あります`,
            text: [
              // 名前まで同じ知らせは1行にし、件数を付ける。
              ...[...new Set(lines)].map(
                (line) => `- ${line}${countOf(line) > 1 ? `（${countOf(line)}件）` : ''}`,
              ),
              ...(rest > 0 ? [`- ほか${rest}件`] : []),
              ...['', '対応は、運営の画面の「要対応」で決めてください。', support.opsUrl, ''],
            ].join('\n'),
          });
        } catch {
          // 次の時刻に、同じ組でもう一度送る。
          askFor('mails', claimed.retryAt);
          continue;
        }
        await inTurn((tx) =>
          tx
            .update(operatorAlerts)
            .set({ status: 'sent', sentAt: new Date() })
            .where(eq(operatorAlerts.batch, batch)),
        );
      }
    },
  };
}

/** 何度試しても送れていない知らせ。あれば「要対応」に出し、メールだけに頼っている人にも気づけるようにする。 */
export async function stuckAlerts(db: Database): Promise<{ total: number; since: Date } | null> {
  const stuck = and(
    eq(operatorAlerts.status, 'waiting'),
    gte(operatorAlerts.attempts, STUCK_AFTER),
  );
  const [first] = await db
    .select()
    .from(operatorAlerts)
    .where(stuck)
    .orderBy(asc(operatorAlerts.createdAt))
    .limit(1);
  if (!first) return null;
  const [row] = await db.select({ total: count() }).from(operatorAlerts).where(stuck);
  return { total: row?.total ?? 0, since: first.createdAt };
}
