import type { KeyObject } from 'node:crypto';
import type { FetchFile, Reviewer, Runner, SiteList } from '@game-api/checks';
import type { Database, OperatorAlert } from '@game-api/db';
import type { Words } from '@game-api/contracts';
import type { PaymentProvider, PayoutProvider } from '@game-api/payments';
import type { ItemDataLimits } from './item-data.ts';
import type { UsageLimits } from './limits.ts';
import type { Support } from './mail-text.ts';
import type { Mailer } from './mails.ts';
import type { GuideFiles } from './guide-files.ts';
import type { ChangeMarks } from './marks.ts';
import type { FetchPage } from './page-fetcher.ts';
import type { JobQueue } from './queue.ts';

export interface PurchaseAttempt {
  userId: string;
  gameId: string;
  orderId: string;
  amount: number;
  currency: 'JPY';
  kind: 'grant' | 'gacha';
}

/** 年齢、月の上限額、不正対策など、買ってよいかの規則。まだ決まっていないので外から渡す。 */
export type PurchaseGuard = (
  attempt: PurchaseAttempt,
) => PurchaseDecision | Promise<PurchaseDecision>;
export type PurchaseDecision = { allowed: true } | { allowed: false; reason: Words };

/** 誰でも登録できる分の守り。金額と件数は不正の手がかりになるので、本番の値は設定から渡す。 */
export interface SellerRules {
  /** 開発者が1か月に売れる上限(円)。小さい順に並べ、最初の額から始めて、問題のない振込が終わるたびに1つ上げる。空なら置かない。 */
  monthlySalesSteps: number[];
  /** 申し立てか不正利用の警告がこの件数になったゲームは、販売を自動で止める。 */
  stopSalesAfterReports: number;
  /** 上限がふさがって買えないとき、開いてからこれだけ(分)払われていない画面を閉じる。書かなければ10分。 */
  idleMinutes?: number;
  /** 1人の会員が、払わずに開いておける分。開発者の上限に対する割合(%)。書かなければ20。 */
  openPercent?: number;
}

/**
 * カード会社への申し立てで失うおそれのある額の上限。届いたら、新しい購入を受けない。買った品と、済んだ支払いには触らない。
 * 1件の支払いで失う額は、申し立ての手数料と、開発者に振り込む分と、戻らない決済の手数料を足したもの。
 * 本番の値は、リポジトリに置かず設定から渡す。
 */
export interface LossRule {
  /** サービス全体の上限(円)。 */
  total: number;
  /** 初めての人の支払いを合わせた上限(円)と、そのうち1日に増えてよい分。 */
  newcomers: number;
  newcomersPerDay: number;
  /** 引き落としからこの日数がたち、申し立ても警告もない支払いが1件でもあれば、初めての人として数えない。 */
  knownAfterDays: number;
  /** 引き落としから、この日数のあいだ数える。申し立てが届いた支払いは、届いた日から数え直す。 */
  days: number;
  /** 申し立て1件にかかる、決済会社の手数料(円)。 */
  disputeFee: number;
  /** 返金したあとの申し立てにも、手数料がかかるとみて数えるか。 */
  feeAfterRefund: boolean;
  /** 1か月(日本の暦)に届いた申し立てと不正利用の警告がこの件数になったら、初めての人の購入か、すべての購入を自動で止める。 */
  stopNewcomersAfter: number;
  stopAllAfter: number;
}

/** どれもミリ秒。 */
export interface FileWaits {
  /** ファイルが渡せないと分かってから、もう一度見るまで。差し替えの途中で止めないため。 */
  again: number;
  /** 止めてから、直ったかを見に行くまで。すべて過ぎたら、毎日の見回りで見る。 */
  stopped: number[];
  /** 止めたまま直らないとき、買った人に知らせるまで。 */
  notice: number;
  /** ページは開けるのにファイルが取れないとき、人に回すまで。 */
  unseen: number;
}

/** 「使えない」が届いた品を動かす間隔。どれもミリ秒。 */
export interface RunWaits {
  /** 知らせの前のこの時間のうちに動かしていれば、その結果で答える。 */
  fresh: number;
  /** 使えると分かった品を、次に動かすまで。その間に届いた知らせは待つ。 */
  every: number;
  /** 使えないと出てから、もう一度動かすまで。1回だけの失敗で止めないため。 */
  again: number;
}

/** 品が本当に動くかの確認。どの数も、費用と不正の手がかりになるので、本番の値は設定から渡す。 */
export interface CheckOptions {
  reviewer: Reviewer;
  runner: Runner;
  /** ゲームのファイルを取ってくる。既定では、公開されたインターネットの https だけにつなぐ。 */
  fetchFile?: FetchFile;
  /** 1つのゲームを、1日に AI で確かめる回数。 */
  perDay: number;
  /** 1つのゲームを、確認のために1日に開く回数。「使えない」で動かす分は、ほかと別に数える。見本のゲームを開く分は数えない。 */
  opensPerDay: number;
  /** 続けてテスト購入した品を1回にまとめるために、始める前に待つ時間(ミリ秒)。その日に確かめた回数ごとに、倍に延びる。書かなければ1分。 */
  gatherMs?: number;
  /** この日数のあいだ売れも確かめもしていない品は、ページが変わっても、次に売れるまで確かめない。 */
  idleDays: number;
  /** AI の費用の、1か月の上限(円)。8割を超えると急がない見直しから止める。null なら置かない。 */
  monthlyBudget: number | null;
  /** 人が通した品に、別のこの人数から「使えない」が届いたら、急ぎで人に見直してもらう。 */
  reporters: number;
  /** 動く品への「使えない」がこの回数続いた人の知らせは、自動で見直さずに人が見る。 */
  falseReports: number;
  /** 動かないと確かめた品を、人を待たずに返金する範囲。null なら、返金はすべて人が決める。 */
  refunds: AutoRefundRules | null;
  /**
   * 自動では決められない品を、人が見るまで売り続けてよい時間(ミリ秒)。過ぎたら止める。
   * changed は、売っている品の中身が変わったときと、ページを開けなくなったとき(書かなければ3日)。
   * reported は、そういう品に「使えない」が届いたときと、人が通した品に別の人たちから届いたとき(書かなければ1日)。
   */
  reviewWithin?: { changed?: number; reported?: number };
  /** 買った人に渡すファイルが、なくなったか替わったときの、待つ時間。書かなければ、仮の値を使う。 */
  fileWaits?: FileWaits;
  /**
   * 売れた品の確かめ方。everyMs は中身を見に行く間隔(ミリ秒)で、同じゲームはこの間に1回まで。書かなければ1分。
   * batch は、引き落とすかどうかを決めるときに、一度に読む購入の数。書かなければ500。
   */
  sales?: { everyMs?: number; batch?: number };
  /** 「使えない」が届いた品を動かす間隔。書かなければ、仮の値を使う。 */
  runWaits?: RunWaits;
  /** http://localhost のゲームも確かめるか。サービス自身を localhost で動かしているときだけ。 */
  includeLocalhost?: boolean;
  /** 使えなかった品の画面の写真を置く所。書かなければ、写真は残さない。 */
  pictures?: PictureStore;
  /** 残した写真を、運営の画面が見て、消すための口。 */
  archive?: PictureArchive;
  /** 申し立てや異議が続く間、写真を消さずに置く口。なければ、どの写真も期限どおりに消える。 */
  holds?: PictureHolds;
}

/** 写真の置き場所のうち、運営の画面だけが使う口。名前が kept/ で始まる分だけを扱う。 */
export interface PictureArchive {
  /** もう消えていれば null。 */
  get: (key: string) => Promise<Uint8Array | null>;
  remove: (key: string) => Promise<void>;
}

/**
 * 写真の置き場所のうち、確かめる側が使う口。見る口と消す口は、ここにはない。
 * 名前が waiting/ で始まる分は1日、kept/ で始まる分は決めた日数で、置き場所が自分で消す。
 */
export interface PictureStore {
  /** 1回の保存を待つ長さ。返事がなくても、商品を止めるのを待たせない。 */
  waitMs?: number;
  put: (key: string, jpeg: Uint8Array) => Promise<void>;
  /** waiting/ の写真を、kept/ に写す。 */
  keep: (from: string, to: string) => Promise<void>;
}

/** 残した写真を、期限が来ても消さないようにする口。中身は読めない。 */
export interface PictureHolds {
  /** isHeld なら消さない。そうでなければ、置き場所の期限で消えるように戻す。 */
  hold: (key: string, isHeld: boolean) => Promise<void>;
}

/**
 * 人を待たずに返金してよい範囲。超えた分は人が決める。確かめた結果がまとめて間違っていたときに、損を止める。
 * いまは、お金の動かない練習用の環境だけで使える。
 */
export interface AutoRefundRules {
  /** 1件の上限(円)。 */
  perOrder: number;
  /** 1人が、この日数のあいだに受けられる件数。 */
  perMember: { count: number; days: number };
  /** 1つのゲームで、1日に返す件数。 */
  perGame: number;
  /** サービス全体で、1日に返す額(円)。 */
  perDay: number;
}

/** 振込の条件。国によって、使う会社と費用が違う。 */
export interface PayoutTerms {
  /** 最低入金額。開発者の取り分がこの額(円)になるまで、振り込まずに繰り越す。 */
  minimum: number;
  /** 振込1回にかかる実費。固定の額(円)と、振り込む額に対する率(%)。最低入金額に届かないまま販売をやめる人の、最後の振込から引く。 */
  cost: { fixed: number; percent: number };
}

export interface PayoutRules {
  /** 売上のうち、サービスの取り分(%)。 */
  servicePercent: number;
  /** 支払い1件にかかる、決済の手数料(%)。返金しても戻らないので、品が動かずに返した分は、開発者の取り分から引く。 */
  paymentFeePercent: number;
  /** 振込先の口座がある国(ISO 3166-1 の2文字)ごとの条件。ない国は other を使う。 */
  terms: { other: PayoutTerms } & Partial<Record<string, PayoutTerms>>;
}

/**
 * 短い間に集中して売れた分の、振込を保留にする条件。minutes の間に、sales 件か amount 円に届いたら保留にする。
 * per が game ならゲームごと、member ならそのゲームでの1人ごとに数える。
 * 本番の値は、知られると避けられるので、リポジトリに置かず設定から渡す。
 */
export interface HoldRule {
  per: 'game' | 'member';
  minutes: number;
  sales: number;
  amount: number;
}

/** カードの枠の大きさと、締める時の決まり。どれも、買う人の画面に出る。 */
export interface HoldSizeRule {
  /** 買う人が選べる額(円)。小さい順に並べる。 */
  sizes: number[];
  /** カードの枠の期限の、何日前までに締めるか。short は、期限が10日以内のカードの分。 */
  spareDays: { long: number; short: number };
}

export interface CoreOptions {
  db: Database;
  /** いま出している規約の版。開発者として登録したときの同意を、この版で残す。 */
  termsVersion: string;
  /** 先頭が、新しい支払いに使う決済手段。残りは過去の注文の通知と返金のために置く。 */
  providers: [PaymentProvider, ...PaymentProvider[]];
  /** 開発者への振込に使う会社。国が合う最初のものを使う。 */
  payoutProviders: PayoutProvider[];
  sellerRules: SellerRules;
  /** null なら、上限を置かない。 */
  lossRule?: LossRule | null;
  payoutRules: PayoutRules;
  /** 空なら、集中して売れても保留にしない。販売を止めたゲームの分は、いつでも保留にする。 */
  payoutHolds: HoldRule[];
  /** null なら、品の動きを確かめずに売る。 */
  checks: CheckOptions | null;
  /** 登録されたページを照らす、危険なサイトの一覧。null なら照らさない。 */
  siteList?: SiteList | null;
  mailer: Mailer;
  /** 送信の会社に決められた、24時間に送れるメールの数。確認コードは、この一部だけを使う。 */
  mailsPerDay: number;
  support: Support;
  /** 運営に知らせることが起きるたびに呼ぶ。メールのほかに、別の所へも流したいときに使う。 */
  onOperatorAlert?: (alert: OperatorAlert) => Promise<void>;
  /** 運営への知らせを受け取るアドレス。null なら送らず、「要対応」の画面だけで知らせる。 */
  operatorEmail: string | null;
  /** トークンの発行者。サービスの URL。 */
  issuer: string;
  /** 前に使っていた住所。同じサーバーが、いまもそこで答えている。組み込み済みのゲームは、前の1行のまま動く。 */
  formerOrigins?: string[];
  signingKey: KeyObject;
  /** 購入の証明に署名する鍵(P-256)。 */
  proofKey: KeyObject;
  /** 署名には使わないが、正しいと認める鍵の、公開してよい半分。前に使っていた鍵と、次に使う鍵。 */
  otherProofKeys?: KeyObject[];
  /** 品の鍵を、データベースに残すときの合言葉。失くすと、守ったファイルを新しい人が開けなくなる。 */
  itemSecret: string;
  /** 品の性能の大きさの上限。 */
  itemDataLimits?: ItemDataLimits;
  /** 前に使っていた合言葉。それで残した鍵も読めるようにする。 */
  formerItemSecrets?: string[];
  /** 合言葉を失くす前に作ったゲームの目印。番号の印を確かめられなくても、これにあれば認める。 */
  formerGames?: ReadonlySet<string>;
  /**
   * 端末に渡した証明を、再確認する間隔(日)。返金した品は、買った端末でも、長くてこの日数で消える。
   * marks を渡したときは、外に写し終える前に再確認した人だけ、その次の再確認まで残る。
   */
  proofDays?: number;
  /** 持ち物が変わった印を写しておく、データベースの外の置き場所。null なら、再確認のたびにデータベースを見る。 */
  marks?: ChangeMarks | null;
  /**
   * AI に渡す説明を、ファイルとして置く所。null なら、開かれるたびにデータベースから作る。
   * revision は、いまのプログラムの版。変わったら、全部のゲームの分を書き直す。
   */
  guideFiles?: { files: GuideFiles; revision: string } | null;
  purchaseGuard: PurchaseGuard;
  /**
   * http://localhost からの購入を、本物と同じ決済に回すか。既定は false で、必ずテスト購入になる。
   * true にできるのは、このサービス自身を localhost で動かしているときだけ。
   */
  chargeOnLocalhost?: boolean;
  /** 登録されたページの HTML を取ってくる。既定では、公開されたインターネットの https だけにつなぐ。 */
  fetchPage?: FetchPage;
  /** プレイヤーのトークンの日数。延びない。ゲームは、受け取ったらすぐに購入の証明に替える。 */
  sessionDays?: number;
  /** 購入できる年齢。null なら確かめない。誕生日は日本の日付で数える。 */
  minimumAge: number | null;
  /** 1人が1か月(日本の暦)に払える上限(円)。null なら上限を置かない。 */
  monthlyLimit: number | null;
  /**
   * カードごとの決まり。monthlyLimit は、1枚のカードで1か月に払える上限(円)で、会員をまたいで数える。null なら上限を置かない。
   * stopDays は、申し立てに負けたカードを、その日から使えなくしておく日数。結果が出るまでは、日数によらず止める。
   * savedPerDay は、残したカードで1人が1日に払える回数。null なら、カードを残せるようにしない。
   */
  cardRule?: { monthlyLimit: number | null; stopDays: number; savedPerDay?: number | null };
  /** 1回の支払いで、選んだ額の枠を押さえ、その中で続けて買えるようにする決まり。null なら、品の額だけを押さえる。 */
  holdRule?: HoldSizeRule | null;
  limits?: UsageLimits;
  /** 1人が登録できるゲームの数。誰でも登録できるので、機械での大量の登録を止める。 */
  gamesPerDeveloper?: number;
  /** カードの不正利用の警告が届いたとき、この額(円)以下なら自動で全額を返金する。 */
  autoRefundMax?: number;
  /** 使うと減る品を登録できるか。前払式支払手段の扱いが決まるまで、本番では false にする。 */
  allowConsumables: boolean;
  /** 頼まれた仕事を並べる列。省くと、同じデータベースの表を使い、workQueue で片付ける。 */
  queue?: JobQueue | null;
  /** 0 以上 max 未満の整数を返す。既定は暗号用の乱数。 */
  random?: (max: number) => number;
}

/** 待っている分をすべて片付ける仕事に渡すもの。 */
export interface StepOptions {
  /** 止まったら、いまの1つを終えて戻る。 */
  signal?: AbortSignal;
  /** 1つ進むたびに呼ぶ。長くかかっているのか、固まっているのかを見分ける。 */
  onStep?: () => void;
}

export type CoreContext = Required<CoreOptions>;
