import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  json,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid().primaryKey().defaultRandom();
const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();

/**
 * 全ゲーム共通の会員。メールアドレスと生年月日は、この表だけに置く。
 * 退会すると、メールと生年月日を消して行だけを残す。注文と台帳は、この番号を指し続ける。
 */
export const users = pgTable(
  'users',
  {
    id: id(),
    email: text().unique(),
    emailVerified: boolean().notNull().default(false),
    birthDate: date({ mode: 'string' }),
    status: text({ enum: ['active', 'suspended'] })
      .notNull()
      .default('active'),
    /** 申し立てなどで、購入だけを止めた時刻。遊ぶことと持ち物はそのまま。 */
    purchasesBlockedAt: timestamp({ withTimezone: true }),
    /** 「すべての端末でログアウト」を押した時刻。これより前にログインしたブラウザも、初めて使うものとして扱う。 */
    devicesForgottenAt: timestamp({ withTimezone: true }),
    /** 宛先がないと断られた時刻。控えや知らせは、もう送らない。 */
    mailBlockedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: createdAt(),
    deletedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    check('users_status_check', sql`${t.status} in ('active', 'suspended')`),
    check(
      'users_deleted_check',
      sql`${t.deletedAt} is null or num_nonnulls(${t.email}, ${t.birthDate}) = 0`,
    ),
  ],
);

/**
 * 規約に同意した記録。いつ、どの版の決まりで約束したかを示すために残す。書き換えない。
 * 退会しても、だれのものか分からない番号だけで残る。
 */
export const consents = pgTable(
  'consents',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** member は、ログインして使い始めたとき。developer は、開発者として登録したとき。 */
    role: text({ enum: ['member', 'developer'] }).notNull(),
    /** 規約の版。設定から渡す。 */
    version: text().notNull(),
    agreedAt: createdAt(),
  },
  (t) => [
    unique().on(t.userId, t.role, t.version),
    check('consents_role_check', sql`${t.role} in ('member', 'developer')`),
  ],
);

/** ログインの方法。メールの番号だけで入る人には、行がない。 */
export const userAccounts = pgTable(
  'user_accounts',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    provider: text().notNull(),
    accountId: text().notNull(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [unique().on(t.provider, t.accountId), index().on(t.userId)],
);

/** ログイン中の端末。停止と退会ですべて消す。 */
export const userSessions = pgTable(
  'user_sessions',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    token: text().notNull().unique(),
    /** 入った方法。登録したアドレスに届いた番号なら 'code'、SSO だけなら、どの SSO のだれかを読めない形にした値。 */
    openedBy: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [index().on(t.userId)],
);

/** メールの番号と、Google から戻ったときの照合。番号は、元に戻せない形で持つ。 */
export const verifications = pgTable(
  'verifications',
  {
    id: id(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: createdAt(),
  },
  (t) => [index().on(t.identifier)],
);

/** LINE に頼む、権限の取り消し。頼み終えたら消す。トークンは読めない形で持つ。 */
export const lineRevocations = pgTable('line_revocations', {
  id: id(),
  sealed: text().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  /** この時刻までは頼まない。会員につなぐ途中の分は、つなげる時間が過ぎるまで待つ。 */
  dueAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  /** 会員につなぐ途中の LINE の番号を、元に戻せない形にしたもの。つながったら、行ごと捨てる。退会した人の分には書かない。 */
  holder: text(),
  /** 最後に頼んだ時刻。断られ続ける行が、ほかの行を待たせないようにする。 */
  triedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
});

/** 回数の上限の数え上げ。key のメールや接続元は、元に戻せない形にしたもの。 */
export const rateLimits = pgTable('rate_limits', {
  key: text().primaryKey(),
  count: integer().notNull(),
  resetAt: timestamp({ withTimezone: true }).notNull(),
});

/**
 * 確認コードと新しい端末の知らせを送った数。1時間ごとに1行。
 * 直近24時間を足して見るので、上の表のように、期限が来たら0に戻る数え方はできない。
 */
export const codeMails = pgTable('code_mails', {
  hour: timestamp({ withTimezone: true }).primaryKey(),
  count: integer().notNull(),
  /** この1時間に、初めて断った時刻。運営に知らせるのは、1時間に1回にするため。 */
  refusedAt: timestamp({ withTimezone: true }),
});

/** 1日や1か月に1回だけ動かす仕事の、済んだ回。period は、日付か、精算の区切りの日。 */
export const jobRuns = pgTable(
  'job_runs',
  {
    job: text().notNull(),
    period: date().notNull(),
    finishedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.job, t.period] })],
);

/**
 * 頼まれて、これからする仕事の列。済んだものは消す。
 * クラウドの列に差し替えたときは使わない。
 */
export const queuedJobs = pgTable(
  'queued_jobs',
  {
    id: id(),
    job: jsonb().$type<{ kind: string }>().notNull(),
    /** この時刻が来たら始める。始めた分は先に延ばしておき、途中で落ちても、また取り出せるようにする。 */
    runAt: createdAt(),
    attempts: integer().notNull().default(0),
    /** 何度やり直しても失敗し、あきらめた時刻。 */
    failedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index()
      .on(t.runAt)
      .where(sql`${t.failedAt} is null`),
  ],
);

export const developers = pgTable('developers', {
  id: id(),
  /** 管理画面を使う会員。 */
  userId: uuid()
    .notNull()
    .unique()
    .references(() => users.id),
  name: text().notNull(),
  /** 1か月に売れる上限(円)。問題のない振込が終わるたびに1段ずつ上げる。運営が外すと null。 */
  monthlySalesLimit: integer(),
  /** 上限を、運営が手で決めた。自動では変えない。 */
  isSalesLimitByHand: boolean().notNull().default(false),
  /** 販売をやめた時刻。残りは、最低入金額に届かなくても振り込む。 */
  closedAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
});

/** 振込先。口座番号と本人確認の書類は振込の会社が持ち、こちらは相手の番号だけを持つ。 */
export const payoutAccounts = pgTable(
  'payout_accounts',
  {
    developerId: uuid()
      .primaryKey()
      .references(() => developers.id),
    provider: text().notNull(),
    reference: text().notNull(),
    country: text().notNull(),
    status: text({ enum: ['incomplete', 'ready', 'restricted'] }).notNull(),
    updatedAt: createdAt(),
    /** 振込の会社の側で、口座に付いた番号。口座番号ではない。変わったら、口座が替わっている。 */
    bankId: text(),
    /** 初めて口座が入った時刻。このあとは、本人の確認なしでは口座の欄を開かない。 */
    bankSince: timestamp({ withTimezone: true }),
    bankChangedAt: timestamp({ withTimezone: true }),
    /**
     * 口座を替える手続き。confirmed はパスキーで確かめた、requested は運営の確認待ち、allowed は運営が認めた。
     * reopened は、違う口座が入ったので、入れ直しを待っている。
     * held は、手続きにない口座に替わったので、運営が見るまで振り込まない。
     */
    bankChange: text({ enum: ['confirmed', 'requested', 'allowed', 'held', 'reopened'] }),
    /** 運営に伝えた、新しい口座の名義。手続きが終わると消す。 */
    bankHolder: text(),
    bankChangeSince: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique().on(t.provider, t.reference),
    check(
      'payout_accounts_bank_change_check',
      sql`${t.bankChange} in ('confirmed', 'requested', 'allowed', 'held', 'reopened') and (${t.bankChange} is null) = (${t.bankChangeSince} is null)`,
    ),
    check(
      'payout_accounts_status_check',
      sql`${t.status} in ('incomplete', 'ready', 'restricted')`,
    ),
  ],
);

/**
 * 開発者が登録した口座。同じ口座を使う、ほかの開発者を見つける。
 * 替えてもその月の間は残し、替えるたびに上限が増えないようにする。消しただけなら、次の口座が入るまで残す。
 */
export const developerBanks = pgTable(
  'developer_banks',
  {
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    provider: text().notNull(),
    /** 振込の会社が、口座ごとに付けた番号。口座番号ではない。 */
    fingerprint: text().notNull(),
    /** 別の口座に替えた時刻。まだ替えていなければ空。 */
    leftAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.developerId, t.provider, t.fingerprint] }),
    index().on(t.provider, t.fingerprint),
  ],
);

/** 開発者のパスキー。振込先を替えるときに、ログインとは別に本人と確かめる。 */
export const developerPasskeys = pgTable(
  'developer_passkeys',
  {
    id: text().primaryKey(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    publicKey: text().notNull(),
    /** 使うたびに増える端末では、写しが使われたことに気付ける。 */
    counter: bigint({ mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.developerId)],
);

/**
 * パスキーの手続きの途中で渡す、合言葉。読めない形で持つ。
 * challenge は1回だけ使える。setup は初めて口座を入れたブラウザ、confirmed はパスキーで確かめたばかりのブラウザに渡す。
 */
export const developerTokens = pgTable(
  'developer_tokens',
  {
    hash: text().primaryKey(),
    kind: text({ enum: ['challenge', 'setup', 'confirmed'] }).notNull(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    challenge: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    index().on(t.expiresAt),
    check(
      'developer_tokens_kind_check',
      sql`${t.kind} in ('challenge', 'setup', 'confirmed') and (${t.kind} = 'challenge') = (${t.challenge} is not null)`,
    ),
  ],
);

/** 秘密鍵。ゲームごとに分けるので、漏れても、ほかのゲームには届かない。控えは持たず、ハッシュだけを残す。 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    secretHash: text().notNull().unique(),
    /** 一覧で見分けるための、最後の4文字。 */
    hint: text().notNull(),
    createdAt: createdAt(),
    /** ブラウザから送られてきた時刻。ゲームに書かれていて、誰でも読める状態を表す。 */
    exposedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.gameId)],
);

export const games = pgTable(
  'games',
  {
    id: id(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    name: text().notNull(),
    status: text({ enum: ['active', 'suspended'] })
      .notNull()
      .default('active'),
    /** 一覧に載せるときに埋め込むページ。載せなくても課金は使える。 */
    listingUrl: text(),
    /** 販売を止めた時刻と理由。止めても、買った品は使えるままにする。 */
    salesStoppedAt: timestamp({ withTimezone: true }),
    salesStoppedReason: text(),
    /**
     * reports は申し立てや警告が続いて自動で、unsafe_site は危険なサイトの一覧に載って自動で、operator は運営が止めた。
     * 開発者には、理由の代わりにこれを見せる。
     */
    salesStoppedBy: text({ enum: ['reports', 'operator', 'unsafe_site'] }),
    /** 運営が確かめて販売を再開した時刻。それより前の申し立ては、もう数えない。 */
    salesReviewedAt: timestamp({ withTimezone: true }),
    /** 登録したページのすべてを、危険なサイトの一覧と照らし終えた時刻。null なら、次の回にすぐ照らす。 */
    sitesCheckedAt: timestamp({ withTimezone: true }),
    /**
     * 登録したページのうち、危険なサイトの一覧に載っているもの。載っていなければ null。
     * 販売を止めた理由とは別に持つ。ほかの理由で先に止まっていても、買った人をそのページへ案内しないように。
     */
    listedSite: jsonb().$type<ListedSite>(),
    /** 品の性能を変えるたびに増える番号。0なら、まだ登録したことがない。 */
    itemDataVersion: integer().notNull().default(0),
    /** 最後に確認の画面を開いたときに、売る内容を使えなかったわけ。使えたら消す。AI に渡す説明に載せる。 */
    planProblem: jsonb().$type<{ code: string; id?: string }>(),
    createdAt: createdAt(),
  },
  (t) => [
    index().on(t.developerId),
    check('games_status_check', sql`${t.status} in ('active', 'suspended')`),
    check(
      'games_sales_stopped_check',
      sql`(${t.salesStoppedAt} is null) = (${t.salesStoppedBy} is null) and ${t.salesStoppedBy} in ('reports', 'operator', 'unsafe_site')`,
    ),
  ],
);

/** ゲームを公開しているサイト。課金の画面は、ここにあって、本人のサイトと確かめたオリジンからだけ開ける。 */
export const gameOrigins = pgTable(
  'game_origins',
  {
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    origin: text().notNull(),
    /** SDK を読み込む行を入れたページ。GitHub Pages のように、同じオリジンに何人ものゲームが並ぶことがある。 */
    url: text().notNull(),
    /** SDK を読み込む行を見つけて、本人のサイトと確かめた時刻。 */
    verifiedAt: timestamp({ withTimezone: true }),
    /** 購入画面の開き方。小窓との通信を切る設定のサイトでは、ページごと移動する。 */
    checkoutMode: text({ enum: ['popup', 'page'] })
      .notNull()
      .default('popup'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.gameId, t.origin] }),
    check('game_origins_checkout_mode_check', sql`${t.checkoutMode} in ('popup', 'page')`),
  ],
);

export interface FormerItemKey {
  sealed: string;
  lockedAt: string | null;
  remadeAt: string | null;
}

export const items = pgTable(
  'items',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    key: text().notNull(),
    name: text().notNull(),
    consumable: boolean().notNull(),
    /** 買った人のゲームに渡す性能。 */
    data: json().$type<Record<string, unknown>>(),
    /** 守ったファイルを開く鍵。設定の合言葉で暗号にしてある。使うときに作る。 */
    sealedKey: text(),
    /** 合言葉を失くして作り直す前の鍵と、その時の lockedAt と remadeAt。新しい順。間違えて作り直したときに、正しい合言葉で戻せるように残す。 */
    formerKeys: jsonb().$type<FormerItemKey[]>().notNull().default([]),
    /** 守ったファイルのある品の鍵を、作り直した時刻。ファイルがいまの鍵で開けると分かるまで、この品を売らない。 */
    remadeAt: timestamp({ withTimezone: true }),
    /** ファイルを守る鍵を、開発者に初めて渡した時刻。remadeAt があれば、そのあとに最後に渡した時刻。 */
    lockedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.key)],
);

export const products = pgTable(
  'products',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    key: text().notNull(),
    active: boolean().notNull().default(true),
    /** 買うとどうなるか。「この内容で売る」で決めた商品だけにある。 */
    effect: text(),
    /** 開発者が内容を見て「この内容で売る」を押した時刻。ここから、品の確認を始める。 */
    confirmedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.key)],
);

export type ProductDefinition = {
  /** 品の番号ごとの性能。変えると新しい版になり、品の確認をやり直す。 */
  data?: Record<string, Record<string, unknown>>;
} & (
  | { kind: 'grant'; amount: number; grants: { itemId: string; quantity: number }[] }
  | {
      kind: 'gacha';
      options: { draws: number; amount: number }[];
      /** rate は 10万分のいくつか。合計は必ず 10万。 */
      odds: { itemId: string; rate: number }[];
    }
);

/**
 * 名前、価格、中身、確率の組。変更は新しい版として足し、既存の行は書き換えない。
 * 注文が版を指すので、買う前に見せた確率と抽選に使う確率が必ず一致する。
 */
export const productVersions = pgTable(
  'product_versions',
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id),
    version: integer().notNull(),
    name: text().notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
    definition: jsonb().$type<ProductDefinition>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.productId, t.version)],
);

/**
 * ゲームごとに別の番号を割り当てる。開発者同士が同じ人を突き合わせられないようにするため。
 * 手元で試すとき(isTest)も別の番号にするので、試して手に入れた品は、公開したゲームには出ない。
 */
export const players = pgTable(
  'players',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    isTest: boolean().notNull().default(false),
    /** 本人が「ゲームとつなぐ」に同意した時刻。つなぎ直すと新しくなる。 */
    consentedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** 本人が連携を外した時刻。ある間は、ゲームのトークンを断る。持ち物は残る。 */
    disconnectedAt: timestamp({ withTimezone: true }),
    /** これより前にログインして作ったトークンを断る。 */
    tokensValidFrom: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.userId, t.isTest), index().on(t.userId)],
);

/** 売る国。税とガチャの決まりを確かめた国だけを、運営が開ける。ここにない国には売らない。 */
export const saleCountries = pgTable(
  'sale_countries',
  {
    /** 国の2文字の記号(ISO 3166-1)。 */
    code: text().primaryKey(),
    sells: boolean().notNull(),
    sellsGacha: boolean().notNull(),
    /** その国で守ること。運営の覚え書きで、処理には使わない。 */
    conditions: text().notNull().default(''),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('sale_countries_code_check', sql`${t.code} ~ '^[A-Z]{2}$'`),
    check('sale_countries_gacha_check', sql`${t.sells} or not ${t.sellsGacha}`),
  ],
);

/** 運営が、サービス全体で止めているもの。行がある間だけ止まる。わけと人は、操作の記録に残る。 */
export const serviceStops = pgTable(
  'service_stops',
  {
    /** purchases はすべての購入、newcomers は初めて買う人の購入、signups は開発者の新しい登録。 */
    target: text().$type<'purchases' | 'newcomers' | 'signups'>().primaryKey(),
    since: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('service_stops_target_check', sql`${t.target} in ('purchases', 'newcomers', 'signups')`),
  ],
);

/**
 * 押さえたカードの枠。1行が、決済会社での1件の支払いになる。
 * open は品を渡してある間、closing は締めて引き落とすか放すように頼んでいる間、captured は引き落とした知らせが届いたあと、
 * released は放したあと、expired は引き落とす前に期限が切れたあと。
 */
export const cardHolds = pgTable(
  'card_holds',
  {
    /** 決済会社に渡した番号。 */
    id: uuid().primaryKey(),
    provider: text().notNull(),
    paymentId: text().notNull(),
    status: text({ enum: ['open', 'closing', 'captured', 'released', 'expired'] })
      .notNull()
      .default('open'),
    /** 押さえた額。引き落とすのは、この額までの、使った分だけ。 */
    size: integer().notNull(),
    /** この時刻まで、枠の残りで続けて買える。1つの品だけの枠では null。 */
    usableUntil: timestamp({ withTimezone: true }),
    /** 枠を開いたブラウザの印。元に戻せない形にしてある。締めたら消す。 */
    browserMark: text(),
    /** 押さえたカードの印。先頭が、開いたときの合言葉の分で、残りは前の合言葉の分。締めたら消す。 */
    cardMarks: text().array(),
    /** 引き落とす額。締めるときに1回だけ書く。0 なら、引き落とさずに放す。 */
    amount: integer(),
    /** 額と一緒に書く。 */
    currency: text({ enum: ['JPY'] }),
    heldAt: timestamp({ withTimezone: true }).notNull(),
    /** 決済会社での期限。過ぎると、もう引き落とせない。 */
    holdUntil: timestamp({ withTimezone: true }).notNull(),
    /** この時刻までに締める。決済会社での期限より前にする。 */
    closeBy: timestamp({ withTimezone: true }).notNull(),
    closedAt: timestamp({ withTimezone: true }),
    /** 締めたのに終わらないことを、運営に知らせた時刻。 */
    toldAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique().on(t.provider, t.paymentId),
    index()
      .on(t.closeBy)
      .where(sql`${t.status} in ('open', 'closing')`),
    check(
      'card_holds_status_check',
      sql`${t.status} in ('open', 'closing', 'captured', 'released', 'expired')`,
    ),
    check(
      'card_holds_closed_check',
      sql`(${t.status} = 'open') = (${t.closedAt} is null)
        and (${t.closedAt} is null) = (${t.amount} is null)
        and (${t.amount} is null) = (${t.currency} is null) and ${t.amount} >= 0`,
    ),
    check('card_holds_size_check', sql`${t.size} > 0 and ${t.amount} <= ${t.size}`),
  ],
);

/** 注文。1行が、1つの商品を1回買うこと。 */
export const orders = pgTable(
  'orders',
  {
    id: id(),
    /** 手元で試した購入。お金は動かず、台帳にも決済会社にも出ない。 */
    isTest: boolean().notNull().default(false),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    productVersionId: uuid()
      .notNull()
      .references(() => productVersions.id),
    /** ガチャで引く回数。ガチャでなければ null。 */
    draws: integer(),
    amount: integer().notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
    /** checking は、カードの枠を押さえて品を渡し、引き落とした知らせを待つ間。お金はまだ動いていない。 */
    status: text({ enum: ['created', 'checking', 'paid', 'disputed', 'refunded', 'canceled'] })
      .notNull()
      .default('created'),
    idempotencyKey: text().notNull(),
    /** 支払いを始めたときの接続元の国。始めるまでは、注文したときの国。テスト購入では見ないので null。 */
    country: text(),
    /** カードを発行した国。支払いの画面でカードを入れるまでと、分からないカードでは null。 */
    cardCountry: text(),
    /** どのカードかの印。決済会社の番号を、鍵で読めない形に変えてある。翌月の終わりに消す。 */
    cardMark: text(),
    /** 支払いの画面でのカードの扱い。offer は残すかを選べる、saved は残したカードを出す。どちらでもなければ null。 */
    cardUse: text({ enum: ['offer', 'saved'] }),
    /** 支払いの画面に出した、残したカードの顧客。カードを消したら、ここからも消す。 */
    savedCustomer: text(),
    /** この支払いでできた顧客。カードを残すか外すかを決めたら消す。 */
    newCustomer: text(),
    /** 支払いを始めたブラウザの印。元に戻せない形にしてある。cardMark と同じときに消す。 */
    browserMark: text(),
    /** カード会社の本人確認の結果。 */
    authentication: text(),
    /**
     * 買う人の画面の言葉。控えや返金の知らせも、この言葉で書く。
     * 支払いの画面を頼み直すときも、同じ言葉で頼む。違う中身で頼み直すと、決済会社に断られる。
     */
    language: text({ enum: ['ja', 'en'] })
      .notNull()
      .default('ja'),
    /** 引き落とさずにやめたわけ。カードの枠を押さえたあとで決まるので、お金は動いていない。 */
    refusedReason: text({
      enum: [
        ...(['paid_after_cancel', 'already_owned', 'paid_after_stop', 'over_limit'] as const),
        ...(['card_country', 'card_unknown', 'card_limit', 'card_stopped'] as const),
        ...(['card_later', 'saved_card', 'expired', 'sales_full'] as const),
        // 品を渡したあとで、引き落とさずに取り消したわけ。
        ...(['unusable', 'warned', 'left', 'by_operator'] as const),
      ],
    }),
    provider: text(),
    providerReference: text(),
    checkoutAction: jsonb().$type<
      | { type: 'stripe'; publishableKey: string; clientSecret: string }
      | { type: 'redirect'; url: string }
      | { type: 'none' }
    >(),
    checkoutStartedAt: timestamp({ withTimezone: true }),
    checkoutExpiresAt: timestamp({ withTimezone: true }),
    paymentId: text(),
    /** 運営が目を通す理由。購入の処理は止めない。 */
    reviewReason: text({
      enum: [
        'paid_after_cancel',
        'already_owned',
        'paid_after_stop',
        'over_limit',
        // failed は返したのに届かなかった、refused は決済会社が受け付けなかった。
        ...(['refund_failed', 'refund_refused'] as const),
      ],
    }),
    /** 運営が、返金しなくてよいと確かめた時刻。 */
    reviewedAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
    paidAt: timestamp({ withTimezone: true }),
    /** 代金を引き落とすカードの枠。 */
    holdId: uuid().references(() => cardHolds.id),
    /** 枠を押さえて、品を渡した時刻。引き落としたあとも、取り消したあとも残す。 */
    heldAt: timestamp({ withTimezone: true }),
    /** 引き落とす前に、品が使えると確かめた時刻。 */
    provenAt: timestamp({ withTimezone: true }),
    /** この注文で押さえる枠の額。品の額より大きければ、残りで続けて買える。null なら、品の額だけを押さえる。 */
    holdSize: integer(),
    /** もう開いている枠の残りで買う。カードは入れない。 */
    isFromHold: boolean().notNull().default(false),
    /** 買う人の画面で、カードの入力が済んだ時刻。支払いの通知を待っていると分かるだけで、支払いの証拠にはしない。 */
    submittedAt: timestamp({ withTimezone: true }),
    /** 決済会社では払われていると、初めて分かった時刻。しばらく待っても品が付かなければ知らせる。 */
    paymentSeenAt: timestamp({ withTimezone: true }),
    /** 入力が済んだのに品が付かない注文を、確かめ終えた時刻。 */
    paymentCheckedAt: timestamp({ withTimezone: true }),
    /** 買ったものを、ゲームが受け取った時刻。まだなら、もう一度払う前に知らせる。 */
    deliveredAt: timestamp({ withTimezone: true }),
    /** 返金すると決めた時刻。返せないと分かるまで残し、同じ依頼を重ねない。決済会社に頼むのは、振込のプログラム。 */
    refundRequestedAt: timestamp({ withTimezone: true }),
    /** 振込のプログラムが、決済会社に返金を頼み終えた時刻。 */
    refundSentAt: timestamp({ withTimezone: true }),
    /** 振込のプログラムが、まだ頼んでいないわけ。画面に出すだけで、判定には使わない。 */
    refundWait: jsonb().$type<RefundWait>(),
    /**
     * 返金したわけ。決済の手数料は返金しても戻らないので、誰が持つかがこれで決まる。
     * broken は品が動かなかった(開発者が持つ)、operator は運営の判断、warning は不正利用の警告、
     * mistake は動かないと決めたのが間違いだった(どれもサービスが持つ)。
     */
    refundCause: text({ enum: ['broken', 'operator', 'warning', 'mistake'] }),
    /** 決済会社からの返金が届かず、ほかの方法で返したときの、返し方。決済会社には、受け取ったお金が残っている。 */
    refundMethod: text({ enum: ['bank_transfer', 'registered_mail', 'other'] }),
    refundedAt: timestamp({ withTimezone: true }),
    /** 一部だけへの申し立てに負けたとき、売上から引いた合計。何品か買った支払いでは、品を取り消しただけの 0 もある。残りは開発者の売上のまま。全額を返したか、返していなければ null。 */
    returnedAmount: bigint({ mode: 'number' }),
    /**
     * 振り込む前に人が確かめるわけ。many_sales は短い間にゲームの品が集中して売れた、one_member は1人が続けて買った、
     * stopped は販売を止めたゲームの売上。payoutReleasedAt が入ると、振り込んでよいと決めたあと。
     */
    payoutHold: text({ enum: ['many_sales', 'one_member', 'stopped'] }),
    payoutHeldAt: timestamp({ withTimezone: true }),
    payoutReleasedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique().on(t.userId, t.idempotencyKey),
    index().on(t.playerId),
    index().on(t.userId, t.createdAt),
    index().on(t.provider, t.paymentId),
    index().on(t.paidAt),
    index()
      .on(t.cardMark)
      .where(sql`${t.cardMark} is not null`),
    index()
      .on(t.savedCustomer)
      .where(sql`${t.savedCustomer} is not null`),
    index()
      .on(t.newCustomer)
      .where(sql`${t.newCustomer} is not null`),
    check('orders_card_use_check', sql`${t.cardUse} in ('offer', 'saved')`),
    check(
      'orders_status_check',
      sql`${t.status} in ('created', 'checking', 'paid', 'disputed', 'refunded', 'canceled')`,
    ),
    check(
      'orders_held_check',
      sql`(${t.holdId} is null) = (${t.heldAt} is null)
        and (${t.status} <> 'checking' or ${t.holdId} is not null)
        and (${t.holdId} is null or (${t.paymentId} is not null and not ${t.isTest}))`,
    ),
    index()
      .on(t.holdId)
      .where(sql`${t.holdId} is not null`),
    index()
      .on(t.heldAt)
      .where(sql`${t.status} = 'checking'`),
    check('orders_amount_check', sql`${t.amount} > 0`),
    check(
      'orders_hold_size_check',
      sql`${t.holdSize} is null or (${t.holdSize} >= ${t.amount} and not ${t.isFromHold} and not ${t.isTest})`,
    ),
    check(
      'orders_test_check',
      sql`not ${t.isTest} or num_nonnulls(${t.provider}, ${t.paymentId}) = 0`,
    ),
    check(
      'orders_paid_check',
      sql`(${t.status} in ('paid', 'disputed', 'refunded')) = (${t.paidAt} is not null)`,
    ),
    check(
      'orders_refund_cause_check',
      sql`${t.refundCause} in ('broken', 'operator', 'warning', 'mistake')`,
    ),
    index()
      .on(t.payoutHeldAt)
      .where(sql`${t.payoutHold} is not null and ${t.payoutReleasedAt} is null`),
    check(
      'orders_payout_hold_check',
      sql`(${t.payoutHold} is not null and ${t.payoutHeldAt} is not null
          and ${t.payoutHold} in ('many_sales', 'one_member', 'stopped'))
        or num_nonnulls(${t.payoutHold}, ${t.payoutHeldAt}, ${t.payoutReleasedAt}) = 0`,
    ),
    check(
      'orders_refund_method_check',
      sql`${t.refundMethod} in ('bank_transfer', 'registered_mail', 'other')`,
    ),
    check(
      'orders_other_refund_check',
      sql`${t.refundMethod} is null or (${t.status} = 'refunded' and not ${t.isTest})`,
    ),
    check(
      'orders_returned_amount_check',
      sql`${t.returnedAmount} is null or (${t.status} = 'refunded' and ${t.refundMethod} is null
        and ${t.returnedAmount} >= 0 and ${t.returnedAmount} < ${t.amount})`,
    ),
    check('orders_refunded_check', sql`(${t.status} = 'refunded') = (${t.refundedAt} is not null)`),
  ],
);

/** 申し立てを受けて、買い物に使えなくしたカード。会員が退会しても、決めた日数は残す。 */
export const stoppedCards = pgTable(
  'stopped_cards',
  {
    orderId: uuid()
      .primaryKey()
      .references(() => orders.id),
    /** 注文の cardMark と同じ印。null なら、どのカードだったかをこれから決済会社に聞く。 */
    mark: text(),
    /** 申し立てに負けた時刻。結果が出るまでは null で、その間は止めておく。 */
    lostAt: timestamp({ withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.mark)],
);

/** 買う人が残すと選んだカード。1人1枚。カードは決済会社にあり、ここには顧客の番号だけを置く。 */
export const savedCards = pgTable('saved_cards', {
  customer: text().primaryKey(),
  provider: text().notNull(),
  userId: uuid()
    .notNull()
    .unique()
    .references(() => users.id),
  /** 残すと選んだときの、規約の版。 */
  termsVersion: text().notNull(),
  createdAt: createdAt(),
});

/** 残したカードを使ってよいブラウザ。印は、元に戻せない形にしてある。 */
export const savedCardBrowsers = pgTable(
  'saved_card_browsers',
  {
    customer: text()
      .notNull()
      .references(() => savedCards.customer, { onDelete: 'cascade' }),
    mark: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.customer, t.mark] })],
);

/** 決済会社から、これからカードを外す顧客。外し終えたら消す。だれのものかは書かない。 */
export const cardRemovals = pgTable('card_removals', {
  customer: text().primaryKey(),
  provider: text().notNull(),
  createdAt: createdAt(),
  triedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  /** 長く外せないと、運営に知らせた時刻。 */
  toldAt: timestamp({ withTimezone: true }),
});

export type PaymentEventType =
  | 'payment.authorized'
  | 'payment.succeeded'
  | 'payment.failed'
  | 'payment.refunded'
  | 'payment.fraud_warning'
  | 'payment.disputed'
  | 'payment.dispute_won'
  | 'payment.dispute_lost'
  | 'payment.refund_failed';

/** 決済会社の出来事を、どこまで見終えたか。届かなかった通知を、この続きから取り直す。 */
export const paymentSweeps = pgTable('payment_sweeps', {
  provider: text().primaryKey(),
  sweptUntil: timestamp({ withTimezone: true }).notNull(),
});

/** 見本のゲームを最後に動かした結果。行は1つだけ。動かなければ、壊れているのはこちらの仕組み。 */
export const sampleRuns = pgTable('sample_runs', {
  name: text().primaryKey(),
  ranAt: timestamp({ withTimezone: true }).notNull(),
  works: boolean().notNull(),
  /** 動かないことを、運営に最後に知らせた時刻。 */
  toldAt: timestamp({ withTimezone: true }),
  /** 動かない間だけ、運営の期限を延ばした所までの時刻を入れる。動いていれば null。 */
  pausedAt: timestamp({ withTimezone: true }),
});

/** 受け取った通知の控え。主キーが、同じ通知の二重処理を防ぐ。 */
export const providerEvents = pgTable(
  'provider_events',
  {
    provider: text().notNull(),
    eventId: text().notNull(),
    type: text({
      enum: [
        ...['payment.authorized', 'payment.succeeded', 'payment.failed', 'payment.refunded'],
        ...['payment.fraud_warning', 'payment.disputed'],
        ...['payment.dispute_won', 'payment.dispute_lost', 'payment.refund_failed'],
      ] as [PaymentEventType, ...PaymentEventType[]],
    }).notNull(),
    /** 通知に書かれた番号のまま残す。存在しない注文を指すこともある。申し立ての通知には入っていない。 */
    orderId: text(),
    paymentId: text().notNull(),
    amount: bigint({ mode: 'number' }),
    currency: text(),
    status: text({ enum: ['applied', 'ignored', 'deferred', 'needs_review'] }).notNull(),
    reason: text(),
    /** 申し立ての番号。同じ申し立ての重なりと、別の申し立てを見分ける。 */
    disputeId: text(),
    /** 申し立てに反論できる期限。結果が出たら消す。 */
    respondBy: timestamp({ withTimezone: true }),
    /** 決済会社の側で起きた時刻。返金と、その失敗にだけ入る。 */
    occurredAt: timestamp({ withTimezone: true }),
    /** 確認待ちを、運営が確かめて済みにした時刻。 */
    reviewedAt: timestamp({ withTimezone: true }),
    receivedAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.eventId] }),
    index().on(t.orderId, t.status),
    index().on(t.paymentId, t.status),
    index()
      .on(t.receivedAt)
      .where(sql`${t.type} in ('payment.disputed', 'payment.fraud_warning')`),
  ],
);

/** 付与の記録。持ち数は、取り消されていない行の remaining の合計。 */
export const itemGrants = pgTable(
  'item_grants',
  {
    id: id(),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    orderId: uuid()
      .notNull()
      .references(() => orders.id),
    quantity: integer().notNull(),
    remaining: integer().notNull(),
    createdAt: createdAt(),
    revokedAt: timestamp({ withTimezone: true }),
    /** 申し立ての結果を待つ間、一時的に止めた時刻。 */
    suspendedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    // 1つの注文から同じアイテムが二重に付くことを、DB の側でも防ぐ。
    uniqueIndex().on(t.orderId, t.itemId),
    index().on(t.playerId, t.itemId),
    check('item_grants_remaining_check', sql`${t.remaining} between 0 and ${t.quantity}`),
    check('item_grants_quantity_check', sql`${t.quantity} > 0`),
  ],
);

export const itemConsumptions = pgTable(
  'item_consumptions',
  {
    id: id(),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    quantity: integer().notNull(),
    /** 使った直後の持ち数。同じ依頼が再び届いたら、この値を返す。 */
    quantityAfter: integer().notNull(),
    idempotencyKey: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.playerId, t.idempotencyKey)],
);

/**
 * 抽選の記録。追記だけ。
 * roll は 0 以上 10万 未満の乱数で、注文が指す版の odds に当てはめると itemId になる。
 */
export const gachaDraws = pgTable(
  'gacha_draws',
  {
    orderId: uuid()
      .notNull()
      .references(() => orders.id),
    drawIndex: integer().notNull(),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    roll: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.drawIndex] }),
    check('gacha_draws_roll_check', sql`${t.roll} between 0 and 99999`),
  ],
);

/** 複式の台帳。追記だけで、取引ごとの合計は必ず 0 になる。 */
/** 開発者への振込1回ぶん。金額は作ったときに決まり、変わらない。 */
export const payouts = pgTable(
  'payouts',
  {
    id: id(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    /** ここに入れた注文の売上と、開発者の取り分(円)。 */
    gross: bigint({ mode: 'number' }).notNull(),
    amount: bigint({ mode: 'number' }).notNull(),
    /** 最低入金額に届かないまま販売をやめた人から引いた、振込の実費。 */
    fee: bigint({ mode: 'number' }).notNull().default(0),
    /** 動かなかった品を返金した分の、戻らない決済の手数料。 */
    refundFees: bigint({ mode: 'number' }).notNull().default(0),
    currency: text({ enum: ['JPY'] }).notNull(),
    /** 運営が承認すると approved になり、振込のプログラムが確かめてから送る。 */
    status: text({ enum: ['draft', 'approved', 'paid', 'failed'] })
      .notNull()
      .default('draft'),
    provider: text(),
    reference: text(),
    /** 送ったときの口座に付いた番号。口座が替わってから、もう振り込んだかを見る。 */
    bankId: text(),
    /** 送ろうとした回数。やり直すたびに増やし、振込の会社に別の依頼だと伝える。 */
    attempt: integer().notNull().default(0),
    /** 振込のプログラムが、まだ送っていないか、送れなかったわけ。画面に出すだけで、判定には使わない。 */
    note: text().$type<PayoutNote>(),
    /** この振込が終わって月の上限を上げたとき、その前の上限(円)。銀行から戻されて下げたら、消す。 */
    raisedLimitFrom: integer(),
    /** 先に送る振込の番号。この振込は、それが済むまで待つ。 */
    waitsFor: jsonb().$type<string[]>(),
    /** 承認の文に載せる数のうち、振込のプログラムが数え直したもの。なければ、サーバーが台帳から数える。 */
    expected: jsonb().$type<PayoutNumbers>(),
    createdAt: createdAt(),
    paidAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.developerId, t.createdAt),
    check('payouts_status_check', sql`${t.status} in ('draft', 'approved', 'paid', 'failed')`),
    check(
      'payouts_amount_check',
      sql`${t.amount} > 0 and ${t.fee} >= 0 and greatest(${t.gross}, 0) >= ${t.amount} + ${t.fee} + ${t.refundFees}`,
    ),
  ],
);

/** 前に送った額、注文の数、開発者に戻した額と注文の数、返金で足りなくなった額。 */
export interface PayoutNumbers {
  previous: number;
  orders: number;
  restored: number;
  restoredOrders: number;
  shortage: number;
}

/**
 * 振込のプログラムが、まだ返金を頼んでいないわけ。next_day は1日の上限に届いた、signature は運営の承認が要る、
 * by_hand は損の上限を超えるので頼まない、dispute は申し立てで返るので頼まない。
 * amount は返すはずの額、refunded はその前にもう返してある額、loss は増える損。
 */
export interface RefundWait {
  why: 'next_day' | 'signature' | 'by_hand' | 'dispute';
  amount: number;
  refunded: number;
  loss: number;
}

/** 画面と API の側の PayoutNote と同じもの。 */
export type PayoutNote =
  | ('wait' | 'refund' | 'amount' | 'returning' | 'earlier' | 'limit' | 'too_big')
  | ('approval' | 'differs' | 'bank' | 'shortage');

/**
 * 運営の承認。振込の中身を書いた文に、パスキーで署名したもの。追記だけ。
 * 送ってよいかは、振込のプログラムがこの署名から決める。payouts の status からは決めない。
 */
export const payoutApprovals = pgTable(
  'payout_approvals',
  {
    id: id(),
    payoutId: uuid()
      .notNull()
      .references(() => payouts.id),
    attempt: integer().notNull(),
    operatorId: uuid()
      .notNull()
      .references(() => operators.id),
    /** 署名した文。 */
    statement: text().notNull(),
    /** 端末が返したもの。どれも base64url。 */
    passkeyId: text().notNull(),
    clientData: text().notNull(),
    authenticatorData: text().notNull(),
    signature: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.payoutId, t.attempt)],
);

/** 上限を超えて待っている返金への、運営の承認。署名した一覧ごとに1行で、書き足すだけ。 */
export const refundApprovals = pgTable('refund_approvals', {
  id: id(),
  operatorId: uuid()
    .notNull()
    .references(() => operators.id),
  /** 署名した文と、そのもとになった一覧。 */
  statement: text().notNull(),
  list: jsonb()
    .$type<{ order: string; refunded: number; amount: number; loss: number }[]>()
    .notNull(),
  /** 端末が返したもの。どれも base64url。 */
  passkeyId: text().notNull(),
  clientData: text().notNull(),
  authenticatorData: text().notNull(),
  signature: text().notNull(),
  createdAt: createdAt(),
});

/** 振込のプログラムが最後に動いたときの結果。画面に出すだけで、判定には使わない。 */
export const payoutRuns = pgTable(
  'payout_runs',
  {
    /** いつも1行だけ。 */
    id: integer().primaryKey().default(1),
    checkedAt: timestamp({ withTimezone: true }).notNull(),
    isStopped: boolean().notNull(),
  },
  (t) => [check('payout_runs_single_check', sql`${t.id} = 1`)],
);

export const ledgerTransactions = pgTable(
  'ledger_transactions',
  {
    id: id(),
    kind: text({
      enum: [
        ...(['sale', 'refund', 'refund_fee', 'refund_restore', 'refund_failed'] as const),
        ...(['settlement', 'payout', 'payout_returned'] as const),
      ],
    }).notNull(),
    /** 売上と返金のもとになった注文。 */
    orderId: uuid().references(() => orders.id),
    /** 取り分を分けたときと、振り込んだときの振込。 */
    payoutId: uuid().references(() => payouts.id),
    /** 振込を、何回目に送ろうとしたときの取引か。銀行から戻されて送り直すと、同じ振込でもう1組できる。 */
    attempt: integer().notNull().default(0),
    /** もとになった決済の通知。精算や振込のように、通知から始まらない取引では null。 */
    provider: text(),
    eventId: text(),
    createdAt: createdAt(),
  },
  (t) => [
    // 売上は注文に1回だけ。返金は、失敗すると何度か繰り返すので、通知ごとに1回とする。
    uniqueIndex('ledger_transactions_sale_unique')
      .on(t.orderId)
      .where(sql`kind = 'sale'`),
    unique().on(t.orderId, t.kind, t.eventId),
    uniqueIndex('ledger_transactions_settlement_unique')
      .on(t.payoutId)
      .where(sql`kind = 'settlement'`),
    unique().on(t.payoutId, t.kind, t.attempt),
    check(
      'ledger_transactions_source_check',
      sql`(${t.orderId} is null) <> (${t.payoutId} is null)`,
    ),
    foreignKey({
      columns: [t.provider, t.eventId],
      foreignColumns: [providerEvents.provider, providerEvents.eventId],
    }),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: id(),
    transactionId: uuid()
      .notNull()
      .references(() => ledgerTransactions.id),
    account: text().notNull(),
    /** 借方が正、貸方が負。 */
    amount: bigint({ mode: 'number' }).notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
  },
  (t) => [
    index().on(t.account),
    index().on(t.transactionId),
    check('ledger_entries_amount_check', sql`${t.amount} <> 0`),
  ],
);

/** どの売上と返金が、どの振込に入ったか。1つの行は、1つの振込にしか入らない。 */
export const payoutItems = pgTable(
  'payout_items',
  {
    entryId: uuid()
      .primaryKey()
      .references(() => ledgerEntries.id),
    payoutId: uuid()
      .notNull()
      .references(() => payouts.id),
  },
  (t) => [index().on(t.payoutId)],
);

/** 何がきっかけで確かめるか。page はページが変わったとき、reports は「使えない」が届いたとき。 */
export type CheckCause = 'sale' | 'developer' | 'page' | 'reports' | 'files';

/** 品が本当に動くかを確かめる仕事。1つのゲームの品を、まとめて見る。 */
export const gameChecks = pgTable(
  'game_checks',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    cause: text().$type<CheckCause>().notNull(),
    status: text({ enum: ['waiting', 'running', 'done', 'failed'] })
      .notNull()
      .default('waiting'),
    attempts: integer().notNull().default(0),
    /** 次に取りかかってよい時刻。動いている間は、途中で落ちたとみなす時刻。 */
    nextAttemptAt: createdAt(),
    /** AI に見せた回数と、最後の時刻と、かかった費用(円)。1日と1か月の上限を数えるのに使う。 */
    reviews: integer().notNull().default(0),
    reviewedAt: timestamp({ withTimezone: true }),
    cost: doublePrecision().notNull().default(0),
    createdAt: createdAt(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    // 待っている仕事は、ゲームごとに1つにまとめる。
    uniqueIndex()
      .on(t.gameId)
      .where(sql`status = 'waiting'`),
    index().on(t.status, t.nextAttemptAt),
    index().on(t.reviewedAt),
    check(
      'game_checks_cause_check',
      sql`${t.cause} in ('sale', 'developer', 'page', 'reports', 'files')`,
    ),
    check('game_checks_status_check', sql`${t.status} in ('waiting', 'running', 'done', 'failed')`),
  ],
);

/** 写真を1枚残した場所と、写っている場面。 */
export interface KeptShot {
  key: string;
  /** ガチャなら、出した景品の ID。買う前の画面では null。 */
  item: string | null;
  scene: 'before' | 'bought' | 'reopened' | 'returned';
  /** 何番目の操作のあとか。0 は操作の前。 */
  step: number;
  isMissed: boolean;
}

/** なぜそう決めたかを、あとから読むための記録。 */
export interface CheckRunDetails {
  /** 止めたわけか、決められなかったわけ。使えたときは null。 */
  reason: string | null;
  /** 動かした手順。 */
  steps: unknown;
  /** 品ごとに見えたこと。 */
  seen: unknown[];
  /** 使えなかった品の ID。left は、そのうち、もう1度動かして決めるのを待っている分。 */
  items: string[];
  left: string[];
  /** 取れなかったファイル。 */
  lost: string[];
}

/**
 * 品を1回動かして確かめた記録。使えた回も残す。
 * result が null なら、途中で落ちて終わっていない。写真がないことは、使えた証拠にならない。
 */
export const checkRuns = pgTable(
  'check_runs',
  {
    id: id(),
    /** 見本のゲームを動かした分は null。 */
    gameId: uuid().references(() => games.id),
    productId: uuid().references(() => products.id),
    /** review は AI の手順、files は変わったファイル、reports は「使えない」、rest は残りの景品、sample は見本。 */
    kind: text({ enum: ['review', 'files', 'reports', 'rest', 'sample'] }).notNull(),
    contentHash: text().notNull(),
    startedAt: timestamp({ withTimezone: true }).notNull(),
    /** この回に、ゲームを開く回数。途中で落ちても数えるので、始める前に書く。1日の上限に使う。 */
    opens: integer().notNull().default(0),
    finishedAt: timestamp({ withTimezone: true }),
    result: text({ enum: ['works', 'broken', 'unsure'] }),
    /** 見本も動かず、こちらの仕組みが壊れていた。 */
    isOurs: boolean().notNull().default(false),
    details: jsonb().$type<CheckRunDetails>(),
    /**
     * 写真をどうしたか。waiting は、もう1度動かして決めるまで、1日で消える場所に置いた分。
     * over_limit は1日に残す数を超えた分、failed は保存できなかった分。
     */
    pictures: text({
      enum: ['kept', 'waiting', 'not_needed', 'not_taken', 'failed', 'over_limit'],
    }),
    shots: jsonb().$type<KeptShot[]>().notNull().default([]),
    /** 写真か記録を残せなかったことを、運営に知らせた時刻。 */
    lostToldAt: timestamp({ withTimezone: true }),
    /** 申し立てか異議があったので、この時刻までは写真を消さない。続いている間は、見回りが先へ延ばす。 */
    holdUntil: timestamp({ withTimezone: true }),
    /** 期限が来ても消さない印を、置き場所の写真に付けた。 */
    isHeld: boolean().notNull().default(false),
  },
  (t) => [
    index().on(t.productId, t.startedAt),
    index()
      .on(t.holdUntil)
      .where(sql`${t.holdUntil} is not null`),
    index().on(t.gameId, t.startedAt),
    check('check_runs_finished_check', sql`(${t.result} is null) = (${t.finishedAt} is null)`),
  ],
);

export interface OutsideServers {
  /** そのときの、ゲームのファイル。 */
  hash: string;
  hosts: string[];
  /** 人が見て「動いている」と決めた時刻と、そのときのサーバー。 */
  passed?: { at: string; hosts: string[] };
  /** そのうち、品を持っているときだけ使うもの。 */
  paid?: string[];
}

/** 人が見て決めるときの手がかり。品がないときには出ない文。 */
export interface CheckEvidence {
  item: string;
  bought: string[];
  reopened: string[];
  /** 手順に書いた要素が見つからず、押せなかった数。 */
  missed?: number;
}

/** 品ごとの、確かめた結果。passed だけを本物のお金で売る。行がなければ、まだ確かめていない。 */
export const productChecks = pgTable(
  'product_checks',
  {
    productId: uuid()
      .primaryKey()
      .references(() => products.id),
    status: text({ enum: ['waiting', 'passed', 'stopped'] })
      .notNull()
      .default('waiting'),
    /** 止めた理由か、確かめ方を書いてもらうわけ。決まった言葉だけを入れる。 */
    reason: text(),
    /** ガチャで出てこなかった品の名前か、売れないと読んだ文。 */
    item: text(),
    /** 運営が止めたときに書いた、直すところ。 */
    advice: text(),
    /** いまの結果は、自動ではなく人が決めた。 */
    byPerson: boolean().notNull().default(false),
    /** 動くが、返金したあとも使えるかもしれない。止めずに、開発者に知らせる。 */
    mayKeep: boolean().notNull().default(false),
    /** その知らせを、開発者が「確かめた」と言って消した時刻。はっきり分かったときに止めるのは、変わらない。 */
    keepDismissedAt: timestamp({ withTimezone: true }),
    /** 動かして、何も変わらないか、開き直すと消えると記録できた品の ID。 */
    missing: jsonb().$type<string[]>().notNull().default([]),
    /** ガチャの景品のうち、使えないと分かってから、まだ使えると確かめていないものの ID。返金のわけには使わない。 */
    unproven: jsonb().$type<string[]>().notNull().default([]),
    /** 確かめたときにゲームが読んだ、守ったファイルの場所。開けなかったものも入る。守る前の名前で書く。 */
    lockedFiles: jsonb().$type<string[]>().notNull().default([]),
    /** そのうち、守る前のまま公開されているもの。販売は止めない。 */
    exposed: jsonb().$type<string[]>().notNull().default([]),
    /** そのうち、いまの鍵で開かないもの。販売は止めない。 */
    unopened: jsonb().$type<string[]>().notNull().default([]),
    /** 鍵を作り直したあとに見て、いまの鍵で開けなかったか、取れなかったファイル。 */
    oldFiles: jsonb().$type<string[]>().notNull().default([]),
    /** ゲームが使うサーバー。なければ null。 */
    outside: jsonb().$type<OutsideServers>(),
    /** 人が見て「販売してよい」と決めたサーバー。中身が変わっても聞き直さない。 */
    knownServers: jsonb().$type<string[]>().notNull().default([]),
    /** すぐに確かめられなかったわけ。決まった言葉だけを入れる。 */
    note: text(),
    evidence: jsonb().$type<CheckEvidence[]>().notNull().default([]),
    /** 確かめたときの、名前と中身と確かめ方。どれかが変わると、確かめ直す。 */
    promise: text(),
    /** 確かめたときの、ゲームのファイル。 */
    contentHash: text(),
    /** 「使えない」が届いて見直した中身。同じ中身なら、次に届いても前の結果を使う。 */
    reportedHash: text(),
    /** 開発者が書いた、効き目の確かめ方。 */
    hint: text(),
    checkedAt: timestamp({ withTimezone: true }),
    /** 最後に合格した時刻。あれば、止めたときに「売っていた品を止めた」と伝える。 */
    passedAt: timestamp({ withTimezone: true }),
    /** 開発者が「もう一度確かめる」を押して、まだ答えていない時刻。 */
    askedAt: timestamp({ withTimezone: true }),
    /** 人が「動いている」と決めて退けた、自動の判断。空でなければ、人が通した品として扱う。 */
    overruled: jsonb().$type<string[]>().notNull().default([]),
    /** いま、決まりで売れないと疑っている所。人が「売ってよい」と決めたら、cleared に移す。 */
    suspects: jsonb().$type<string[]>().notNull().default([]),
    /** 人が見て、売ってよいと決めた所。同じ所では、もう止めない。 */
    cleared: jsonb().$type<string[]>().notNull().default([]),
    /** 疑わしい所がないかを見た、内容とページ。どちらかが変わったら、また見る。 */
    screened: text(),
    /** 人が見るのを待っている時刻と、そのわけ。 */
    reviewSince: timestamp({ withTimezone: true }),
    reviewCause: text(),
    /** 人が見ないままこの時刻になったら、販売を止める。null なら止めない。 */
    reviewBy: timestamp({ withTimezone: true }),
    /** 期限が近いと運営に知らせた時刻。期限が変わったら消す。 */
    remindedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.reviewSince),
    check('product_checks_status_check', sql`${t.status} in ('waiting', 'passed', 'stopped')`),
    check(
      'product_checks_review_check',
      sql`(${t.reviewSince} is null) = (${t.reviewCause} is null)`,
    ),
  ],
);

/** 品を持っているときだけゲームが読むファイル。sum は中身から作った値で、守ったファイルは開いた中身から作る。 */
export interface WatchedFile {
  path: string;
  sum: string;
  item: string | null;
  /** 最後に見た時刻と、そのときの様子。まだ見ていなければない。 */
  last?: { at: string; state: 'same' | 'other' | 'gone' | 'unseen'; sum: string | null };
  /** 止めたあとで、直し方を見て足したファイル。前に買った人へ渡せるかは、これを除いて決める。 */
  isNew?: boolean;
}

/** 「使えない」が届いて動かした、最後の記録。 */
export interface ItemRun {
  /** 使えると分かった回の、動かし始めた時刻。 */
  at?: string;
  /** 使えないと出た時刻。もう一度動かして、同じなら止める。 */
  brokenAt?: string;
  /** 決められなかった回数と、最後の時刻。why があれば、もう動かさず、AI か人に任せる。 */
  missed?: { count: number; at: string; why?: 'not_sure' | 'check_failed' | 'text_changed' };
  /** この中身で、AI に見せることにした印。同じ中身では1回だけ。 */
  askedOn?: string;
  /** こちらの仕組みが壊れていたので、この時刻から1回目として動かし直す。 */
  waitUntil?: string;
  /** 中身が変わる前に、最後に動かした時刻。1日に動かせる分が足りないとき、古い景品から動かす。 */
  was?: string;
}

/** 商品ごとの、買った人に渡すファイルの見張り。動くと確かめたときに作る。 */
export const fileWatches = pgTable(
  'file_watches',
  {
    productId: uuid()
      .primaryKey()
      .references(() => products.id),
    /** 動くと確かめたときに読んだファイル。 */
    files: jsonb().$type<WatchedFile[]>().notNull().default([]),
    /** そのとき動かした手順。確かめ直すときに、同じ手順で動かす。 */
    steps: jsonb().$type<{ open: object[]; use: object[] }>(),
    /** そのときの、ゲームのページとスクリプト。人が見る前なら null。 */
    provenHash: text(),
    /** そのときの、商品の内容。 */
    promise: text(),
    /** 最後に見て、すべてそろっていた時刻。 */
    okAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** 渡せないファイルを見つけた時刻。もう一度見て同じなら、ゲームを動かして確かめる。 */
    goneAt: timestamp({ withTimezone: true }),
    /** ファイルが取れないか、変わったあと、まだ決められていない。そうなった時刻。 */
    pendingAt: timestamp({ withTimezone: true }),
    /** 最後に見た様子の印と、ゲームを動かして確かめ終えた様子の印。同じなら、もう動かさない。 */
    found: text(),
    tried: text(),
    /** 運営が売らないと決めたときの様子の印。これと違えば、開発者がファイルを直したとみなす。 */
    refused: text(),
    /** ゲームを動かして確かめるのを待っている。 */
    isWanted: boolean().notNull().default(false),
    /** ファイルのために販売を止めた時刻。また売れるようになったら消す。その間の売上は、振り込まずに待つ。 */
    stoppedAt: timestamp({ withTimezone: true }),
    /** 買った人に知らせるまでの時間を数え始めた時刻と、知らせた時刻。 */
    countedFrom: timestamp({ withTimezone: true }),
    toldAt: timestamp({ withTimezone: true }),
    /** 毎日の見回りを待たずに、次に見る時刻。 */
    nextLookAt: timestamp({ withTimezone: true }),
    /** 動かした記録。ガチャは出る品の ID ごと、ほかの商品は商品の ID に1つだけ。 */
    runs: jsonb().$type<Record<string, ItemRun>>().notNull().default({}),
    /** 届いた「使えない」のために、次に動かす時刻。 */
    nextRunAt: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.nextLookAt), index().on(t.nextRunAt)],
);

/** 毎日見に行った、ゲームのファイル。 */
export const gamePages = pgTable('game_pages', {
  gameId: uuid()
    .primaryKey()
    .references(() => games.id),
  /** まだ一度も開けていなければ空。 */
  hash: text().notNull(),
  seenAt: createdAt(),
  /** hash の中身を取りに行き始めた時刻。これより前に売れた分は、この中身で決められる。 */
  lookedAt: timestamp({ withTimezone: true }),
  /** 見に行って、開けなかった時刻。続けて開けないときは、時間をおいた回だけを数えて書き直す。開けたら消す。 */
  failedAt: timestamp({ withTimezone: true }),
  /** 最後に見に行った時刻。開けなかったときも書く。 */
  triedAt: timestamp({ withTimezone: true }),
});

/** 買った人が選ぶ、起きたこと。 */
export type ReportSymptom = 'missing' | 'no_effect' | 'gone' | 'error' | 'other';

/** 買った人からの「使えない」。1つの購入につき1回。 */
export const itemReports = pgTable(
  'item_reports',
  {
    orderId: uuid()
      .primaryKey()
      .references(() => orders.id),
    productId: uuid()
      .notNull()
      .references(() => products.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** 起きたことと、本人が書いた一言。確かめる AI と運営への手がかりで、信用はしない。 */
    symptom: text().$type<ReportSymptom>().notNull(),
    comment: text().notNull().default(''),
    /** 届いたあとで確かめた結果。まだなら null。 */
    verdict: text({ enum: ['works', 'broken', 'unsure'] }),
    /**
     * checking は確かめている間、answered は動いていたので使い方を返したあと、person は人が決めるのを待つ間。
     * refunded は返金を頼んだあと、closed は人が「動いている」と決めたあと。
     */
    status: text({ enum: ['checking', 'answered', 'person', 'refunded', 'closed'] })
      .notNull()
      .default('checking'),
    /** 人に回したわけ。決まった言葉だけを入れる。 */
    cause: text(),
    /** ゲームのサーバーのことで、人が答える期限。見直しでは消さず、延ばしもしない。なければ null。 */
    answerBy: timestamp({ withTimezone: true }),
    /** 確かめたときの、ゲームのファイル。 */
    contentHash: text(),
    /** 人を待たずに返金した。上限を数えるのに使う。 */
    automatic: boolean().notNull().default(false),
    /** 使っていない。入れ替えの途中では前の版も動いているので、列は次の版で消す。 */
    attempts: integer().notNull().default(0),
    createdAt: createdAt(),
    /** 自動で決めた時刻と、返金か返事で終わった時刻。 */
    answeredAt: timestamp({ withTimezone: true }),
    settledAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.productId, t.createdAt),
    index().on(t.userId, t.createdAt),
    index().on(t.status),
    index().on(t.answeredAt),
    check('item_reports_verdict_check', sql`${t.verdict} in ('works', 'broken', 'unsure')`),
    check(
      'item_reports_status_check',
      sql`${t.status} in ('checking', 'answered', 'person', 'refunded', 'closed')`,
    ),
  ],
);

export type FlagReason = 'scam' | 'cash' | 'rights' | 'harmful' | 'other';

/** ゲームや品の通報。買う前の人からも届く。書かれたことは、運営が見る手がかりで、信用はしない。 */
export const gameFlags = pgTable(
  'game_flags',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    /** 通報したときに開いていた品。 */
    productId: uuid().references(() => products.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    reason: text().$type<FlagReason>().notNull(),
    comment: text().notNull().default(''),
    createdAt: createdAt(),
    /** 届いたか、書き直された時刻。運営がどこまで見たかを、これで比べる。 */
    updatedAt: timestamp({ withTimezone: true }).notNull(),
    /** 運営が片付けた時刻。 */
    settledAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex()
      .on(t.gameId, t.userId)
      .where(sql`${t.settledAt} is null`),
  ],
);

export type AuditAction =
  | 'game.created'
  | 'game.sites_changed'
  | 'game.catalog_changed'
  | 'game.guide_renewed'
  | 'game.status_changed'
  | 'item.keys_taken'
  | 'key.created'
  | 'key.revoked'
  | 'key.exposed'
  | 'member.status_changed'
  | 'member.purchases_blocked'
  | 'order.refund_requested'
  | 'order.share_restored'
  | 'card.allowed'
  | 'order.refunded_otherwise'
  | 'game.sales_stopped'
  | 'game.site_listed'
  | 'game.sales_resumed'
  | 'game.payout_released'
  | 'game.held_sales_refunded'
  | 'game.flags_settled'
  | 'country.sales_changed'
  | 'service.stopped'
  | 'service.resumed'
  | 'service.keys_replaced'
  | 'developer.sales_limit_changed'
  | 'developer.payout_account_changed'
  | 'developer.bank_changed'
  | 'developer.bank_change_requested'
  | 'developer.bank_change_canceled'
  | 'developer.bank_change_allowed'
  | 'developer.bank_change_reopened'
  | 'developer.bank_change_denied'
  | 'developer.bank_change_released'
  | 'developer.passkey_added'
  | 'developer.closed'
  | 'developer.reopened'
  | 'refund.approved'
  | 'payout.approved'
  | 'payout.retried'
  | 'payment.reviewed'
  | 'order.reviewed'
  | 'mail.retried'
  | 'mail.reviewed'
  | 'member.email_viewed'
  | 'product.check_passed'
  | 'product.check_stopped'
  | 'product.check_objected'
  | 'product.check_repeated'
  | 'check_run.viewed'
  | 'check_run.picture_removed'
  | 'product.check_cleared'
  | 'product.reports_settled'
  | 'operator.signed_in'
  | 'operator.removed';

/** 開発者と運営の操作の記録。追記だけ。 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    /** 誰がしたか。developer:(番号)、key:(番号)、operator:(番号)、system のどれか。 */
    actor: text().notNull(),
    action: text().$type<AuditAction>().notNull(),
    developerId: uuid().references(() => developers.id),
    gameId: uuid().references(() => games.id),
    /** 会員か注文の番号。 */
    subjectId: uuid(),
    detail: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.gameId, t.createdAt), index().on(t.createdAt)],
);

/**
 * AI に渡す説明の住所。知っている人だけが開けるように、ゲームの番号とは別に作る。
 * 作り直しても行は消さない。前の住所を開いた人に、使えなくなったことを伝えるため。
 */
export const guideAddresses = pgTable(
  'guide_addresses',
  {
    token: text().primaryKey(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    /** guide は説明の住所、trial はお試しでゲームを開くための合い鍵、confirm は「この内容で売る」の画面を開くリンクの合い鍵。 */
    kind: text({ enum: ['guide', 'trial', 'confirm'] })
      .notNull()
      .default('guide'),
    createdAt: createdAt(),
    /** 作り直して、使えなくした時刻。 */
    retiredAt: timestamp({ withTimezone: true }),
    /** 外に置いたファイルを書いたときの、プログラムと設定の版。まだ置いていなければ null。 */
    revision: text(),
  },
  (t) => [
    index().on(t.gameId),
    // 使えるものは、ゲームと種類ごとに1つ。
    uniqueIndex()
      .on(t.gameId, t.kind)
      .where(sql`${t.retiredAt} is null`),
  ],
);

/** AI に渡す説明を、書き直すゲーム。書き終えたら消す。行は、トリガーが足す。 */
export const guideChanges = pgTable(
  'guide_changes',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    gameId: uuid().notNull(),
  },
  (t) => [index().on(t.gameId)],
);

/** 運営の人。会員とは別に持ち、招待でだけ増える。 */
export const operators = pgTable('operators', {
  id: id(),
  name: text().notNull(),
  /** 止めた時刻。止めると、ログインしている端末もすぐに使えなくなる。 */
  disabledAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
});

/** パスキー。秘密の側は本人の端末から出ないので、ここには公開鍵だけがある。 */
export const operatorPasskeys = pgTable(
  'operator_passkeys',
  {
    id: text().primaryKey(),
    operatorId: uuid()
      .notNull()
      .references(() => operators.id),
    publicKey: text().notNull(),
    /** 使うたびに増える端末では、写しが使われたことに気付ける。 */
    counter: bigint({ mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.operatorId)],
);

/** 運営に渡した、合言葉。招待と、パスキーを確かめる途中のものは1回だけ使える。読めない形で持つ。 */
export const operatorTokens = pgTable(
  'operator_tokens',
  {
    hash: text().primaryKey(),
    kind: text({ enum: ['invite', 'challenge', 'session'] }).notNull(),
    /** パスキーでログインする途中では、まだ誰か分からない。 */
    operatorId: uuid().references(() => operators.id),
    challenge: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    index().on(t.expiresAt),
    check('operator_tokens_kind_check', sql`${t.kind} in ('invite', 'challenge', 'session')`),
    check(
      'operator_tokens_operator_check',
      sql`${t.kind} = 'challenge' or ${t.operatorId} is not null`,
    ),
  ],
);

/** メールの中身。文にするのは送るとき。アドレスは入れない。 */
export type MailLetter =
  | {
      /** voided は、引き落とす前に取り消した。 */
      kind: 'receipt' | 'refund' | 'refund_accepted' | 'voided';
      lang?: 'ja' | 'en';
      orderId: string;
      name: string;
      gameName: string | null;
      draws: number | null;
      amount: number;
      at: string;
      /** 動かないと確かめて返した。 */
      isBroken?: boolean;
      /** 決済会社を通さずに返したときの、返し方。 */
      method?: 'bank_transfer' | 'registered_mail' | 'other' | null;
    }
  /** 済んだはずの返金が届かなかった。isUsable は、返すまでの間も品を使えるとき。 */
  | {
      kind: 'refund_failed';
      lang?: 'ja' | 'en';
      orderId: string;
      name: string;
      gameName: string | null;
      draws: number | null;
      amount: number;
      at: string;
      isUsable: boolean;
    }
  | { kind: 'sales_stopped'; gameName: string; by: 'reports' | 'operator' | 'unsafe_site' }
  | { kind: 'sales_resumed'; gameName: string }
  /** 販売がもう止まっているゲームのページが、危険なサイトの一覧に載った。 */
  | { kind: 'site_listed'; gameName: string; url: string }
  | { kind: 'key_exposed'; gameName: string; hint: string }
  /** 守ったのに、守る前のファイルが公開されたまま。files は、その場所。 */
  | { kind: 'file_exposed'; gameName: string; name: string; files: string[] }
  | { kind: 'catalog_changed'; gameName: string; products: string[] }
  /** 品の鍵と秘密鍵が使えなくなった。items はファイルを作り直してもらう品、hasKey は秘密鍵を持つゲーム。 */
  | { kind: 'keys_lost'; gameName: string; items: string[]; hasKey: boolean }
  /** 確かめたら動かなかった品。selling は、売っていた品を止めたとき。 */
  | {
      kind: 'item_broken';
      gameName: string;
      name: string;
      reason: string;
      /** 運営が書いた、直すところ。 */
      advice?: string | null;
      /** 自動ではなく、運営が決めた。 */
      byPerson?: boolean;
      selling: boolean;
      /** AI に貼る直し方の材料。コードでは直せないわけで止めたときは null。 */
      fix: BrokenItem | null;
      /** 渡せなくなったファイルの場所。 */
      files?: string[];
    }
  /**
   * 「使えない」と届いた品を確かめたら、動いていた。answered は自動の確認で、まだ使えなければ人に回せる。
   * closed は人が確かめたあと。
   */
  | {
      kind: 'report_answered' | 'report_closed';
      lang?: 'ja' | 'en';
      gameName: string;
      name: string;
      orderId: string;
    }
  /** 買った品が動かないと分かり、まだ知らせていない人へ。 */
  | { kind: 'item_trouble'; lang?: 'ja' | 'en'; gameName: string; name: string }
  | {
      /** returned は、一度は済んだ振込が、銀行から戻されたとき。 */
      kind: 'payout_paid' | 'payout_failed' | 'payout_returned';
      gross: number;
      amount: number;
      fee: number;
      refundFees: number;
    }
  /** 振込先の口座が替わった。held は、運営が確かめるまで振り込まないとき。 */
  | { kind: 'bank_changed'; held: boolean }
  /** 振込先を替える申し込みを受けたか、運営が答えた。 */
  | { kind: 'bank_change'; state: 'requested' | 'allowed' | 'reopened' | 'denied' | 'released' }
  /** 初めて使うブラウザでログインがあった。at は ISO 8601。 */
  | { kind: 'new_login'; at: string }
  /** SSO が会員につながったか、外れた。at は ISO 8601。 */
  | { kind: 'linked'; provider: 'google' | 'line' | 'github'; at: string }
  | { kind: 'unlinked'; provider: 'google' | 'line' | 'github'; at: string }
  /** メールアドレスが変わった。to は、前のアドレスと新しいアドレスのどちらに送る分か。at は ISO 8601。 */
  | { kind: 'email_changed'; to: 'old' | 'new'; at: string }
  /** カードが残った、または、残したカードを使えるブラウザが増えた。at は ISO 8601。 */
  | { kind: 'card_saved'; at: string }
  | { kind: 'card_browser'; at: string }
  /** 振込先を守るパスキーが増えた。 */
  | { kind: 'passkey_added' };

/** 動かなかった品と、正しい ID。 */
export interface BrokenItem {
  id: string;
  kind: 'grant' | 'gacha';
  items: { id: string; name: string }[];
  /** ガチャで出てこなかった品の名前。 */
  item: string | null;
}

/** 危険なサイトの一覧に載っているページと、一覧に書かれた危険の種類。 */
export interface ListedSite {
  url: string;
  threat: 'phishing' | 'malware' | 'unwanted';
}

/** 運営に知らせること。時刻は ISO 8601。 */
export type OperatorAlert =
  | { kind: 'sales_stopped'; gameId: string; reason: string }
  /** 販売がもう止まっているゲームのページが、危険なサイトの一覧に載った。 */
  | { kind: 'site_listed'; gameId: string; reason: string }
  /** 鍵の立て直しが動いた。operatorId は、コマンドに入れられた名前の人で、本人とは限らない。 */
  | {
      kind: 'keys_replaced';
      operatorId: string;
      games: number;
      itemKeys: number;
      restorable: number;
      products: number;
    }
  /** 止めてあるカードを見分けられず、カードの購入をすべて断っている。 */
  | { kind: 'cards_unread'; count: number; orderIds: string[] }
  /** 危険なサイトの一覧と照らせなかった。count は、1日より長く照らせていないゲームの数。 */
  | { kind: 'sites_unchecked'; count: number }
  | { kind: 'sales_near_limit'; developerId: string; sold: number; limit: number }
  /** 申し立てで失うおそれのある額が、上限に近づいた。newcomers は、初めての人の分だけの上限。 */
  | { kind: 'loss_near_limit'; limit: 'total' | 'newcomers'; sum: number; max: number }
  /** 申し立てと不正利用の警告が今月この件数になり、サービス全体の購入か、初めて買う人の購入を自動で止めた。 */
  | { kind: 'service_stopped'; target: 'purchases' | 'newcomers'; reports: number }
  /** その上限に届いて、新しい購入を断っている。today は、初めての人の1日の分。 */
  | { kind: 'sales_full'; limit: 'total' | 'newcomers' | 'today' }
  /** 品を確かめる AI の費用が、月の上限に近づいた。 */
  | { kind: 'checks_near_budget'; spent: number; budget: number }
  /** 何度か試しても、品を確かめられなかった。 */
  | { kind: 'check_failed'; gameId: string; reason: string }
  /** 見本のゲームも動かない。こちらの仕組みが壊れているので、どの商品も止めずに待つ。 */
  | { kind: 'checks_broken' }
  /** 使えなかった品の画面の写真を、保存できなかった。判定は済んでいる。 */
  | { kind: 'pictures_lost'; gameId: string | null }
  /** 売っている品を、自動では決められなくなった。until までに見なければ、販売が止まる。check_due は、その期限が近い。 */
  | { kind: 'check_urgent' | 'check_due'; gameId: string; productId: string; until: string }
  /** 売っている品を、決まりで売れないかもしれないので止めた。 */
  | { kind: 'check_held'; gameId: string; productId: string }
  /** 自動の返金が、今日の上限に届いた。game ならそのゲームだけ、service なら全部を、明日まで人に回す。 */
  | { kind: 'refunds_stopped'; scope: 'game' | 'service'; gameId: string }
  /** 自動では決められなかった支払いと、返金が要りそうな注文。 */
  | { kind: 'payment_review'; reason: string; orderId: string | null }
  /** カードの申し立てが届いた。respondBy は、反論できる期限。 */
  | { kind: 'disputed'; orderId: string | null; respondBy: string | null }
  /** この開発者の精算ができなかった。ほかの人の分は続ける。reason は、決まりの名前かエラーの種類。 */
  | { kind: 'settlement_failed'; developerId: string; reason: string }
  /** 短い間に集中して売れたので、振込を保留にした。決めるまでの間は、最初の1回だけを知らせる。 */
  | { kind: 'sales_held'; gameId: string }
  /** ゲームか品が通報された。片付けるまでの間は、最初の1件だけを知らせる。 */
  | { kind: 'game_flagged'; gameId: string; reason: FlagReason }
  /** 決済会社の通知を処理できなかった。送り直しと、こちらからの取り直しを待っている。 */
  | { kind: 'webhook_failed'; provider: string }
  /** 振込の会社の通知を処理できない。決済会社と同じ会社のこともあるので、分けて知らせる。 */
  | { kind: 'payout_webhook_failed'; provider: string }
  /** 振込先を替える申し込みが来たか、認めた申し込みの口座が入ったか、手続きにない口座に替わった。決めるまで、その人への振込は止まる。 */
  | { kind: 'bank_change'; developerId: string; state: 'requested' | 'entered' | 'held' }
  /** 済んだはずの振込が、銀行から戻された。 */
  | { kind: 'payout_returned'; payoutId: string; developerId: string; amount: number }
  /** 届いていなかった通知を、こちらから取り直した。 */
  | { kind: 'events_recovered'; provider: string; count: number }
  /** 通知を取り直せなかったか、支払いを確かめられなかった。 */
  | { kind: 'recovery_failed'; provider: string }
  /** 決済会社では払われているのに、取り直しても品が付かない。 */
  | { kind: 'payment_stuck'; orderId: string }
  /** 台帳と、注文か振込の控えが合わない。ids は、そのうちのいくつかの番号。 */
  | {
      kind: 'ledger_mismatch';
      orders: { count: number; ids: string[] };
      payouts: { count: number; ids: string[] };
    }
  /** 返金か振込が2日より長く待っているのに、振込のプログラムが動いていない。checkedAt は、最後に動いた時刻。 */
  | { kind: 'payouts_idle'; refunds: number; payouts: number; checkedAt: string | null }
  /** 30日たっても、決済会社から外せないカード。 */
  | { kind: 'cards_kept'; count: number }
  /** 確認コードのメールが増えすぎた。half は1日の分の半分を超えたとき、refusing は送れずに断っているとき。 */
  | { kind: 'mails_crowded'; state: 'half' | 'refusing'; count: number; max: number }
  | { kind: 'mail_failed'; mailId: string; letter: MailLetter['kind'] };

/** 運営のアドレスに送る知らせ。続けて出たものは、同じ batch の1通にまとめる。 */
export const operatorAlerts = pgTable(
  'operator_alerts',
  {
    id: id(),
    alert: jsonb().$type<OperatorAlert>().notNull(),
    batch: uuid(),
    status: text({ enum: ['waiting', 'sent'] })
      .notNull()
      .default('waiting'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: createdAt(),
    createdAt: createdAt(),
    sentAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.status, t.nextAttemptAt),
    index().on(t.batch),
    check('operator_alerts_status_check', sql`${t.status} in ('waiting', 'sent')`),
  ],
);

/** 送るメール。もとの処理と一緒に書き、送るのは別のワーカーがする。 */
export const mails = pgTable(
  'mails',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    letter: jsonb().$type<MailLetter>().notNull(),
    /** 会員のいまのアドレスではない宛先。変える前のアドレスへの知らせにだけ書き、送り終えるか、退会したら消す。 */
    sendTo: text(),
    /** 何についてのメールか。同じことを2通は送らない。 */
    key: text().notNull().unique(),
    /** skipped は、退会したか、宛先がもう使えない人の分。 */
    status: text({ enum: ['waiting', 'sent', 'failed', 'skipped'] })
      .notNull()
      .default('waiting'),
    attempts: integer().notNull().default(0),
    nextAttemptAt: createdAt(),
    createdAt: createdAt(),
    finishedAt: timestamp({ withTimezone: true }),
    /** 送れなかったことを、運営が確かめた時刻。 */
    reviewedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index().on(t.status, t.nextAttemptAt),
    check('mails_status_check', sql`${t.status} in ('waiting', 'sent', 'failed', 'skipped')`),
  ],
);

/**
 * 端末に渡した「購入の証明」を、読み直させる印。持ち物や連携が変わったときに、データベースのトリガーが1行足す。
 * 変えたものと同じ取引の中で書くので、変わったのに印がない、ということがない。
 */
export const entitlementChanges = pgTable(
  'entitlement_changes',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** 遊ぶ人の番号、ゲームの番号、「ゲームの番号 サイト」のどれか。ゲームとサイトなら、そこで遊ぶ全員が読み直す。 */
    subject: text().notNull(),
    at: timestamp({ withTimezone: true }).notNull(),
    /** ゲームの公開か、サイトの登録が止まっている。再開すると、止まっていない印を新しく書く。 */
    stopped: boolean().notNull().default(false),
    /** ゲームの印なら、攻撃力などの性能の番号。 */
    data: integer(),
    /** 外の置き場所に写した。 */
    copied: boolean().notNull().default(false),
  },
  (t) => [
    index().on(t.subject, t.id),
    index().on(t.at),
    index()
      .on(t.id)
      .where(sql`not ${t.copied}`),
  ],
);
