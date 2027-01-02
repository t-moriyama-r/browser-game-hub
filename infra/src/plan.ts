import {
  readApprovers,
  readPayoutLimits,
  SettingsError,
  SIGN_IN_SETTINGS,
  type Env,
} from '@game-api/server';

const SIGN_IN = Object.values(SIGN_IN_SETTINGS);

/** 費用の上限。どれも最初の値で、設定で変えられるのは、混みぐあいを見て変えるものだけ。 */
export interface Limits {
  /** 画面と API を同時に動かす数。0 にすると、受け付けをすべて止める。 */
  api: number;
  /** 列の仕事を同時に動かす数。SQS の決まりで、列ごとに2より小さくできない。 */
  jobs: { mail: number; checks: number };
  /** データベースの大きさの上限(ACU)。使わない間は 0 になる。 */
  database: number;
  /** データベースを、何日前まで戻せるようにするか。35 が AWS の上限。 */
  backupDays: number;
  /** 1つの接続元から、5分間に受ける依頼の数。null なら、数えて断る部品(AWS WAF)を置かない。 */
  perAddress: number | null;
  /** 配信網に1分間に届く依頼が、この数を超えたら知らせる。 */
  requestsPerMinute: number;
  /** 1時間に、確認コードの間違いがこの数以上なら知らせる。 */
  wrongCodesPerHour: number;
  /** 1か月の請求が、この額(ドル)を超えたら知らせる。 */
  bill: number[];
}

export interface Plan {
  /** 開く住所。先頭が、いまの住所。残りは、前に使っていた住所。 */
  hosts: [string, ...string[]];
  /** 運営が振込を承認する画面の住所。 */
  approveHost: string;
  /** 振込の関数だけに渡す設定。まだ登録していないときに書く none なら null で、関数は動かさない。 */
  payout: Record<PayoutSetting, string> | null;
  /** メールの差出人のドメイン。Amazon SES から送らないなら null。 */
  mailDomain: string | null;
  /** 警報の届け先。 */
  alarmEmail: string;
  limits: Limits;
  /** 秘密の中身を替えた回数。増やすと、関数と CloudFront が置き直され、新しい値を読む。 */
  revision: string;
  /** ブラウザの写しを作り直した回数。秘密を急いで替えるときに、写しの作り直しを待たないように分ける。 */
  browserRevision: string;
  /** 関数の環境変数に、そのまま渡すもの。秘密は入らない。 */
  settings: Record<string, string>;
}

/** 承認する人のパスキーと、返金と損の上限。 */
const PAYOUT_SETTINGS = [
  ...(['PAYOUT_APPROVERS', 'REFUND_DAY_LIMIT'] as const),
  ...(['LOSS_UNSIGNED_LIMIT', 'LOSS_LIMIT', 'OPEN_LOSS_LIMIT'] as const),
] as const;
type PayoutSetting = (typeof PAYOUT_SETTINGS)[number];

/** 秘密。関数の環境変数にも、組み立てた設定にも書かず、Secrets Manager に入れてもらう。 */
export const SECRET_NAMES = [
  'SIGNING_KEY',
  'PROOF_KEY',
  'AUTH_SECRET',
  'PROXY_SECRET',
  'ITEM_SECRET',
  'FORMER_ITEM_SECRETS',
  // 秘密ではないが、関数の環境変数には長すぎて入らない。
  'FORMER_GAMES',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_ACCOUNT_WEBHOOK_SECRET',
  // 送る人の鍵は、部品を作ったあとに決まる。
  'SMTP_USER',
  'SMTP_PASSWORD',
  ...SIGN_IN.map(({ secret }) => secret),
  // 不正を防ぐ上限の値。公開しない。
  'SERVICE_RULES',
];

/** 送金の鍵を入れる、Parameter Store の名前。読めるのは、振込の関数だけ。 */
export const PAYOUT_KEY_PARAMETER = '/hub/stripe-payout-key';

/** 組み立てた部品の番号などから、こちらで決めるもの。 */
export const DECIDED_NAMES = [
  'DATABASE_URL',
  'DATABASE_OWNER_URL',
  'DATABASE_LOGIN',
  'QUEUE_URL',
  'CHECKS_QUEUE_URL',
  'FAILED_QUEUE_ARN',
  'MARKS_TABLE',
  'PICTURES_BUCKET',
  'GUIDES_BUCKET',
  'GUIDES_REVISION',
  'PAYOUT_TABLE',
  'PAYOUT_BOOK',
  'PAYOUT_KEY_PARAMETER',
  'SETTINGS_SECRET',
  'CLIENT_IP_HEADER',
  'COUNTRY_HEADER',
  'OPENED_HOST_HEADER',
  'BROWSER_IMAGE',
  'BROWSER_EGRESS',
  // 動かしたままの入れ物は、AWS では使わない。
  'BROWSER_URL',
  'BROWSER_SECRET',
];

const REQUIRED = [
  'SERVICE_MODE',
  'SERVICE_ORIGIN',
  'APPROVE_ORIGIN',
  'STRIPE_PUBLISHABLE_KEY',
  'MAIL_FROM',
  'SUPPORT_EMAIL',
  'OPERATOR_EMAIL',
  'TERMS_URL',
  'PRIVACY_URL',
  'SELLER_URL',
  'TERMS_VERSION',
  'REVIEWER',
  'SITE_LIST',
];

const OPTIONAL = [
  'FORMER_ORIGINS',
  'DATABASE_WAIT_SECONDS',
  'ITEM_DATA_BYTES',
  'PROOF_DAYS',
  'OTHER_PROOF_KEYS',
  'SMTP_HOST',
  'SMTP_PORT',
  ...SIGN_IN.map(({ id }) => id),
];

const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

export const REGION = 'ap-northeast-1';
const SES_HOST = `email-smtp.${REGION}.amazonaws.com`;

/** 置き場所を組み立てるのに要る設定を読む。足りないものは、まとめて知らせて止まる。 */
export function readPlan(env: Env): Plan {
  const problems: string[] = [];
  const value = (name: string) => env[name]?.trim() ?? '';
  const count = (name: string, first: number, [least, most]: [number, number]) => {
    const number = value(name) ? Number(value(name)) : first;
    if (!Number.isInteger(number) || number < least || number > most)
      problems.push(`${name}: ${least} から ${most} までの整数を入れてください`);
    return number;
  };

  for (const name of SECRET_NAMES)
    if (value(name))
      problems.push(`${name}: ここには書かず、Secrets Manager の秘密に入れてください`);
  if (value('STRIPE_PAYOUT_KEY'))
    problems.push(
      `STRIPE_PAYOUT_KEY: ここにも秘密にも書かず、Parameter Store の ${PAYOUT_KEY_PARAMETER} に入れてください`,
    );
  for (const name of DECIDED_NAMES)
    if (value(name)) problems.push(`${name}: 組み立てるときに決まるので、消してください`);

  // 置いたあとで起動しないと分かるより、置く前に止める。対になる秘密の値は、Secrets Manager に入れてもらう。
  if (value('SERVICE_MODE') === 'production')
    for (const { label, id, secret } of SIGN_IN)
      if (!value(id))
        problems.push(
          `${id}: 入っていません。本番では、${label} でのログインを省けません。${secret} も、秘密に入れてください`,
        );

  const smtpHost = value('SMTP_HOST') || SES_HOST;
  const settings: Record<string, string> = {};
  for (const name of [...REQUIRED, ...OPTIONAL]) if (value(name)) settings[name] = value(name);
  Object.assign(settings, { SMTP_HOST: smtpHost, SMTP_PORT: value('SMTP_PORT') || '587' });
  for (const name of [...REQUIRED, 'ALARM_EMAIL'])
    if (!value(name)) problems.push(`${name}: 入っていません`);

  const origins = [value('SERVICE_ORIGIN'), ...value('FORMER_ORIGINS').split(/[\s,]+/)].filter(
    Boolean,
  );
  const hosts = origins.map((origin) => origin.replace(/^https:\/\//, ''));
  if (!origins.every((origin, i) => origin.startsWith('https://') && HOST.test(hosts[i] ?? '')))
    problems.push('SERVICE_ORIGIN、FORMER_ORIGINS: https://hub.example.com の形で入れてください');

  const approveOrigin = value('APPROVE_ORIGIN');
  const approveHost = approveOrigin.replace(/^https:\/\//, '');
  if (approveOrigin && !(approveOrigin.startsWith('https://') && HOST.test(approveHost)))
    problems.push('APPROVE_ORIGIN: https://approve.example.com の形で入れてください');
  if (hosts.includes(approveHost))
    problems.push('APPROVE_ORIGIN: サービスの住所とは別の住所にしてください');
  const approvers = value('PAYOUT_APPROVERS');
  const payout = Object.fromEntries(PAYOUT_SETTINGS.map((name) => [name, value(name)])) as Record<
    PayoutSetting,
    string
  >;
  // 書き忘れたまま置くと、返金も振込も黙って止まるので、まだ登録していないなら none と書いてもらう。
  const isPaying = approvers !== 'none';
  if (isPaying) readPayoutLimits(env, problems);
  if (isPaying && !readApprovers(approvers))
    problems.push(
      'PAYOUT_APPROVERS: 承認の画面でパスキーを登録したときに出た1行を、コンマで区切って入れてください。まだ登録していなければ none を入れてください。その間は、返金も振込も動きません',
    );

  const mailDomain = value('MAIL_FROM').split('@')[1] ?? '';
  if (value('MAIL_FROM') && !HOST.test(mailDomain))
    problems.push('MAIL_FROM: メールアドレスだけを入れてください');

  if (smtpHost.endsWith('.amazonaws.com') && smtpHost !== SES_HOST)
    problems.push(`SMTP_HOST: Amazon SES から送るなら、省くか ${SES_HOST} にしてください`);

  // 費用がかかるかどうかの分かれ目なので、書き忘れを、どちらかに決めつけない。
  const isFiltered = value('REQUESTS_PER_ADDRESS') !== 'none';
  if (!value('REQUESTS_PER_ADDRESS'))
    problems.push(
      'REQUESTS_PER_ADDRESS: 1つの接続元から5分間に受ける依頼の数か、数えないなら none を入れてください',
    );
  // 公開しているコードに、初めの値を置かない。
  if (!value('ALARM_WRONG_CODES_PER_HOUR'))
    problems.push('ALARM_WRONG_CODES_PER_HOUR: 知らせる数を、1以上の整数で入れてください');
  const limits: Limits = {
    api: count('API_CONCURRENCY', 50, [0, 1000]),
    jobs: { mail: 3, checks: 2 },
    database: count('DATABASE_MAX_ACU', 4, [1, 64]),
    backupDays: count('DATABASE_BACKUP_DAYS', 35, [1, 35]),
    perAddress: isFiltered ? count('REQUESTS_PER_ADDRESS', 2000, [10, 2_000_000_000]) : null,
    requestsPerMinute: count('ALARM_REQUESTS_PER_MINUTE', 10_000, [1, 100_000_000]),
    wrongCodesPerHour: count('ALARM_WRONG_CODES_PER_HOUR', 1, [1, 1_000_000]),
    bill: [10, 50, 100],
  };

  const revision = count('SETTINGS_REVISION', 1, [1, 1_000_000]);
  const browserRevision = count('BROWSER_REVISION', 1, [1, 1_000_000]);

  const [host = '', ...formerHosts] = hosts;
  if (problems.length > 0) throw new SettingsError(problems);
  return {
    hosts: [host, ...formerHosts],
    ...{ approveHost, payout: isPaying ? payout : null },
    mailDomain: smtpHost === SES_HOST ? mailDomain : null,
    alarmEmail: value('ALARM_EMAIL'),
    limits,
    ...{ revision: String(revision), browserRevision: String(browserRevision) },
    settings,
  };
}
