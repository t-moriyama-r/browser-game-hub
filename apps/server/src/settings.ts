import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';
import type { SignInKeys } from '@game-api/auth';
import { readApprovers, type Approver } from '@game-api/auth/approvals';
import { SIGN_IN_NAMES, signInProviders, type SignInProvider } from '@game-api/contracts';
import {
  defaultItemDataLimits,
  readFormerGames,
  type ItemDataLimits,
  type LossRule,
} from '@game-api/core';
import { readSmtpSettings, type SmtpSettings } from '@game-api/mail';
import type { StripeKeys, StripePayoutOptions } from '@game-api/payments';
import type { WindowConfig } from '@game-api/window';
import { PROXY_SECRET_HEADER } from './proxy.ts';
import { practiceRules, publicValues, rulesSchema, type ServiceRules } from './rules.ts';

/** SSO の鍵を入れる設定の名前。 */
export const SIGN_IN_SETTINGS: Record<
  SignInProvider,
  { label: string; id: string; secret: string }
> = {
  google: { label: SIGN_IN_NAMES.google, id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' },
  line: { label: SIGN_IN_NAMES.line, id: 'LINE_CLIENT_ID', secret: 'LINE_CLIENT_SECRET' },
  github: { label: SIGN_IN_NAMES.github, id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET' },
};

/** そろった鍵だけを使えるようにする。片方しかない設定と、どちらもない設定も返す。 */
export function signInKeys(read: (name: string) => string | undefined) {
  const keys: SignInKeys = {};
  const [half, missing]: [SignInProvider[], SignInProvider[]] = [[], []];
  for (const provider of signInProviders) {
    const { id, secret } = SIGN_IN_SETTINGS[provider];
    const [clientId, clientSecret] = [read(id), read(secret)];
    if (clientId && clientSecret) keys[provider] = { clientId, clientSecret };
    else (clientId || clientSecret ? half : missing).push(provider);
  }
  return { keys, half, missing };
}

/** trial は、お金の動かない試しの環境。production は、本物のお金が動く。 */
export type Mode = 'trial' | 'production';

export interface Settings {
  mode: Mode;
  /** サービスの URL。ここだけで画面を開ける。 */
  origin: string;
  /** 運営が振込を承認する画面の住所。サーバーからは、中身を変えられない所に置く。 */
  approveOrigin: string;
  /** 前に使っていた住所。ゲームに組み込んだ1行が、そこを指している。 */
  formerOrigins: string[];
  databaseUrl: string;
  /** データベースにつながるのを待つ長さ(秒)。 */
  databaseWait: number;
  /** AWS の部品のうち、使うもの。使わなければ、列も印もデータベースに置き、databaseUrl の合言葉で入る。 */
  aws: {
    /** データベースに、15分だけ使える鍵で入る。 */
    login: boolean;
    /** 仕事の列。failedArn は、あきらめた分が入る列の番号(ARN)。 */
    queue: { jobs: string; checks: string; failedArn: string } | null;
    /** 持ち物が変わった印を置く、DynamoDB の表の名前。 */
    marksTable: string | null;
    /** 使えなかった品の画面の写真を置く、S3 の入れ物の名前。商品を確かめる関数と、運営の画面を出す関数にだけ渡す。 */
    picturesBucket: string | null;
    /** AI に渡す説明を置く S3 の入れ物と、いまのプログラムの版。 */
    guides: { bucket: string; revision: string } | null;
  };
  /** プレイヤーのトークンに署名する鍵。 */
  signingKey: KeyObject;
  proofKey: KeyObject;
  otherProofKeys: KeyObject[];
  proofDays: number;
  itemSecret: string;
  formerItemSecrets: string[];
  /** 前の ITEM_SECRET を失くしたときに、`recover` が出したゲームの目印。 */
  formerGames: ReadonlySet<string>;
  itemDataLimits: ItemDataLimits;
  /** ログインの Cookie と番号を守る鍵。 */
  authSecret: string;
  /** SSO の鍵。試しの環境では、入れたものだけが使える。 */
  providers: SignInKeys;
  stripe: StripePayoutOptions;
  smtp: SmtpSettings;
  supportEmail: string;
  operatorEmail: string;
  /**
   * 前に置いたプロキシ。接続元と国は、このプロキシが書いたヘッダーだけを信じる。
   * hostHeader は、開かれた住所(Host)を変えずに渡せないプロキシで、住所を書くヘッダー。null なら Host を使う。
   */
  proxy: { secret: string; ipHeader: string; countryHeader: string; hostHeader: string | null };
  links: WindowConfig['links'];
  /** 規約と個人情報のページの版。同意した記録に残す。 */
  termsVersion: string;
  rules: ServiceRules;
  /** 品を確かめる AI。いまは練習用しかない。 */
  reviewer: 'practice';
  siteList: 'practice';
  /** 品を確かめるブラウザを動かしている、別の入れ物。 */
  /**
   * 品を確かめるブラウザ。image は、確認のたびに AWS から機械ごと借りるときの写しと、外へ出る道。
   * null は、Lambda の、ブラウザを使わない役。
   */
  browser: { url: string; secret: string } | { image: string; egress: string } | null;
  port: number;
  /** `build` で作っておいた、画面の部品の置き場所。null なら、起動のたびに組み立てる。 */
  builtDir: string | null;
}

export type Env = Record<string, string | undefined>;

/** 起動できないわけ。値は秘密かもしれないので、出すのは名前と、直し方だけ。 */
export class SettingsError extends Error {
  override readonly name = 'SettingsError';
  readonly problems: string[];

  constructor(problems: string[], title = '設定を直してください') {
    super(`${title}\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
    this.problems = problems;
  }
}

const EMAIL = /^[^\s@<>()",:;]+@[^\s@<>()",:;]+$/;
const MADE_KEY = '`keys` で作った鍵を入れてください';
const KEYLESS_HINT =
  'DATABASE_LOGIN が aws のときは、名前だけを入れて合言葉は入れず、?sslmode=verify-full を付けてください';
const HEADER = /^[a-z][a-z0-9-]*$/;
const MICROVM_IMAGE = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:microvm-image:[\w-]+$/;
const CONNECTOR = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:network-connector:[\w:-]+$/;

/** 表の持ち主としての接続先。表の形を合わせるときだけ使う。 */
const OWNER_URL = 'DATABASE_OWNER_URL';

/** 表の持ち主の接続先を抜いた残り。1回で終わる仕事は、持ち主としては動かさない。 */
export const withoutOwner = (env: Env): Env => ({ ...env, [OWNER_URL]: undefined });

/**
 * 表の持ち主の接続先と、サーバーの利用者の名前。分けていなければ null。
 * 本番で分けていなければ、表の形を合わせずに止まる。
 */
export function readOwner(
  env: Env,
  { mode, databaseUrl, aws }: Settings,
): { databaseUrl: string; serverRole: string } | null {
  const value = env[OWNER_URL]?.trim() ?? '';
  if (!value && mode === 'trial') return null;
  const fail = (hint: string): never => {
    throw new SettingsError([`${OWNER_URL}: ${hint}`]);
  };
  if (!value) return fail('入っていません。本番では、表の持ち主とサーバーの利用者を分けます');
  if (!/^postgres(ql)?:\/\/./.test(value) || !URL.canParse(value))
    return fail('postgres:// で始まる接続先を入れてください');
  const [owner, server] = [new URL(value), new URL(databaseUrl)];
  if (aws.login && !isKeyless(owner)) return fail(KEYLESS_HINT);
  const place = ({ hostname, port, pathname }: URL) => [hostname, port || '5432', pathname].join();
  if (place(owner) !== place(server)) return fail('DATABASE_URL と同じデータベースにしてください');
  if (!server.username || owner.username === server.username)
    return fail('DATABASE_URL とは別の利用者にしてください');
  return { databaseUrl: value, serverRole: decodeURIComponent(server.username) };
}

/** 送金に使う鍵。振込のプログラムだけに渡す。 */
const RULES = 'SERVICE_RULES';
const PAYOUT_KEY = 'STRIPE_PAYOUT_KEY';
const APPROVERS = 'PAYOUT_APPROVERS';
/** 上限(円)。承認なしで1日に返金する合計と、30日に増えてよい損の、承認のない分と全部。 */
const REFUND_LIMITS = ['REFUND_DAY_LIMIT', 'LOSS_UNSIGNED_LIMIT', 'LOSS_LIMIT'];
/** 申し立てで失うおそれのある額の合計の上限(円)。購入を断るサーバーの上限とは別に持ち、サーバーの守りが外れたら振込を止める。 */
const OPEN_LOSS_LIMIT = 'OPEN_LOSS_LIMIT';
/** 振込の控えの置き場所。DynamoDB の表の名前か、ファイルの場所。 */
const BOOK_TABLE = 'PAYOUT_TABLE';
const BOOK_FILE = 'PAYOUT_BOOK';

/** 送金に使う鍵を抜いた残り。 */
export const withoutPayoutKey = (env: Env): Env => ({ ...env, [PAYOUT_KEY]: undefined });

export interface PayoutSettings {
  stripe: StripeKeys;
  approvers: Approver[];
  limits: { refundsPerDay: number; unsignedLoss: number; loss: number };
  openLoss: LossRule & { limit: number };
  book: { table: string } | { file: string };
}

/** 振込のプログラムだけが使う設定。env には、サーバーの設定と、送金の鍵、承認する人、控えの置き場所を入れて渡す。 */
export function readPayoutSettings(
  env: Env,
  { mode, stripe, rules }: Pick<Settings, 'mode' | 'stripe' | 'rules'>,
): PayoutSettings {
  const problems: string[] = [];
  const [secretKey = '', lines = ''] = [PAYOUT_KEY, APPROVERS].map((n) => env[n]?.trim() ?? '');
  const kind = mode === 'production' ? 'live' : 'test';
  if (!secretKey) problems.push(`${PAYOUT_KEY}: 入っていません`);
  else if (!keyShape(mode).test(secretKey))
    problems.push(`${PAYOUT_KEY}: 送金の権限を付けた、制限付きの鍵(rk_${kind}_…)を入れてください`);
  else if (secretKey === stripe.secretKey)
    problems.push(`${PAYOUT_KEY}: STRIPE_SECRET_KEY とは別の鍵を入れてください`);
  const approvers = readApprovers(lines);
  if (!approvers)
    problems.push(
      `${APPROVERS}: 運営のパスキーを登録したときに出た1行を、承認する人の分だけ、コンマで区切って入れてください`,
    );
  const { openLoss, ...limits } = readPayoutLimits(env, problems);
  const [table = '', file = ''] = [BOOK_TABLE, BOOK_FILE].map((name) => env[name]?.trim() ?? '');
  // 同じ機械のファイルでは、サーバーに入り込んだ人が控えを書き換えられる。
  if (mode === 'production' && (!table || file))
    problems.push(
      `${BOOK_TABLE}: 本番では、振込のプログラムだけが使える DynamoDB の表の名前だけを入れてください`,
    );
  else if (Boolean(table) === Boolean(file))
    problems.push(`${BOOK_TABLE}、${BOOK_FILE}: 控えの置き場所を、どちらか1つに入れてください`);
  if (problems.length > 0 || !approvers) throw new SettingsError(problems);
  return {
    ...{ stripe: { secretKey, publishableKey: stripe.publishableKey }, approvers },
    limits,
    openLoss: { ...rules.lossRule, limit: openLoss },
    book: table ? { table } : { file },
  };
}

/** 返金と損の上限を読む。足りないものと、つじつまの合わないものを problems に足す。 */
export function readPayoutLimits(
  env: Env,
  problems: string[],
): PayoutSettings['limits'] & { openLoss: number } {
  const read = (name: string) => {
    const value = env[name]?.trim() ?? '';
    if (/^[1-9]\d{0,8}$/.test(value)) return Number(value);
    problems.push(`${name}: 返金か損の上限を、1以上の円の整数で入れてください`);
    return 0;
  };
  const [refundsPerDay = 0, unsignedLoss = 0, loss = 0] = REFUND_LIMITS.map(read);
  const openLoss = read(OPEN_LOSS_LIMIT);
  if (unsignedLoss > loss)
    problems.push(`${REFUND_LIMITS[1]}: 承認のない損の上限は、全部の上限より大きくできません`);
  // サーバーのほうが大きいと、正しい売上で振込が止まる。
  if (openLoss > 0 && openLoss < lossTotalIn(env))
    problems.push(
      `${OPEN_LOSS_LIMIT}: ${RULES}.lossRule.total 以上にしてください。上げるときは ${OPEN_LOSS_LIMIT} を先に、下げるときは合計が下がってから最後に替えます`,
    );
  return { refundsPerDay, unsignedLoss, loss, openLoss };
}

/** サーバーが購入を断る上限。形が違うことは readSettings が知らせるので、ここでは読めなければ 0。 */
function lossTotalIn(env: Env): number {
  const text = env[RULES]?.trim() ?? '';
  if (text === 'practice') return practiceRules.lossRule.total;
  try {
    return rulesSchema.safeParse(JSON.parse(text)).data?.lossRule.total ?? 0;
  } catch {
    return 0;
  }
}

/** 本番では、できることを絞った鍵(rk_)だけを受ける。何でもできる鍵を置くと、送金もできてしまう。 */
const keyShape = (mode: Mode) => (mode === 'production' ? /^rk_live_/ : /^(sk|rk)_test_/);

/**
 * 環境変数から設定を読む。足りないもの、形の違うもの、本番に練習用が混ざったものを、まとめて知らせて止まる。
 * 1つずつ止まると、直すたびに起動し直すことになる。
 */
export function readSettings(env: Env): Settings {
  const problems: string[] = [];
  const optional = (name: string) => env[name]?.trim() ?? '';
  const read = (name: string, isValid: (value: string) => boolean, hint: string) => {
    const value = optional(name);
    if (!value) problems.push(`${name}: 入っていません`);
    else if (!isValid(value)) problems.push(`${name}: ${hint}`);
    return value;
  };
  /** 読めなければ、わけを書いて null。もとのエラーの文には値が入るので、使わない。 */
  const attempt = <T>(name: string, hint: string, parse: (value: string) => T): T | null => {
    const value = read(name, () => true, hint);
    if (!value) return null;
    try {
      return parse(value);
    } catch {
      problems.push(`${name}: ${hint}`);
      return null;
    }
  };

  const modeName = read(
    'SERVICE_MODE',
    (value) => value === 'trial' || value === 'production',
    'trial か production を入れてください',
  );
  // 書き間違いを、ゆるいほうに倒さない。
  const mode: Mode = modeName === 'trial' ? 'trial' : 'production';
  const isProduction = mode === 'production';

  const origin = read(
    'SERVICE_ORIGIN',
    isPublicOrigin,
    'https:// で始まり、/ で終わらない、公開の住所を入れてください',
  );
  const approveOrigin = read(
    'APPROVE_ORIGIN',
    isPublicOrigin,
    'https:// で始まり、/ で終わらない、公開の住所を入れてください',
  );
  const formerOrigins = optional('FORMER_ORIGINS')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (![origin, ...formerOrigins].every((value, i, all) => all.indexOf(value) === i)) {
    problems.push('FORMER_ORIGINS: 同じ住所が2つあります');
  }
  if (!formerOrigins.every(isPublicOrigin)) {
    problems.push(
      'FORMER_ORIGINS: https:// で始まり、/ で終わらない、公開の住所を、コンマで区切って入れてください',
    );
  }
  // 同じ住所だと、サーバーが作る画面で、承認の署名をさせられる。
  if (approveOrigin && [origin, ...formerOrigins].includes(approveOrigin))
    problems.push('APPROVE_ORIGIN: サービスの住所とは別の住所にしてください');
  const databaseUrl = read(
    'DATABASE_URL',
    (value) => /^postgres(ql)?:\/\/./.test(value) && URL.canParse(value),
    'postgres:// で始まる接続先を入れてください',
  );
  // 画面や裏の仕事が乗っ取られても、台帳を守る仕組みを外せないようにする。
  if (optional(OWNER_URL))
    problems.push(`${OWNER_URL}: migrate にだけ渡してください。ほかの役には渡しません`);
  if (optional(PAYOUT_KEY))
    problems.push(`${PAYOUT_KEY}: payout にだけ渡してください。ほかの役には渡しません`);
  const databaseWait = Number(optional('DATABASE_WAIT_SECONDS') || 40);
  if (!Number.isInteger(databaseWait) || databaseWait < 5 || databaseWait > 120) {
    problems.push('DATABASE_WAIT_SECONDS: 5 から 120 までの数を入れてください');
  }
  const login = optional('DATABASE_LOGIN');
  if (login && login !== 'aws') problems.push('DATABASE_LOGIN: aws か、空にしてください');
  if (login === 'aws' && URL.canParse(databaseUrl) && !isKeyless(new URL(databaseUrl))) {
    problems.push(`DATABASE_URL: ${KEYLESS_HINT}`);
  }
  const queueNames = ['QUEUE_URL', 'CHECKS_QUEUE_URL', 'FAILED_QUEUE_ARN'];
  const [jobs = '', checksUrl = '', failedArn = ''] = queueNames.map(optional);
  const queue = jobs || checksUrl || failedArn ? { jobs, checks: checksUrl, failedArn } : null;
  if (queue) {
    if (![jobs, checksUrl].every(isPageUrl) || !failedArn.startsWith('arn:') || jobs === checksUrl)
      problems.push(
        `${queueNames.join('、')}: 3つとも入れてください。初めの2つは別々の SQS の列の URL、最後はあきらめた分の列の ARN です`,
      );
  }
  const signingKey = attempt('SIGNING_KEY', MADE_KEY, readSigningKey);
  const proofKey = attempt('PROOF_KEY', MADE_KEY, readProofKey);
  let otherProofKeys: KeyObject[] = [];
  try {
    otherProofKeys = optional('OTHER_PROOF_KEYS')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(readPublicProofKey);
  } catch {
    problems.push(
      'OTHER_PROOF_KEYS: `public-key` が出した値を、コンマで区切って入れてください。秘密の鍵は入れません',
    );
  }
  const proofDays = Number(optional('PROOF_DAYS') || 7);
  if (!Number.isInteger(proofDays) || proofDays < 1 || proofDays > 30) {
    problems.push('PROOF_DAYS: 1 から 30 までの数を入れてください');
  }
  const rented = { image: optional('BROWSER_IMAGE'), egress: optional('BROWSER_EGRESS') };
  const isRented = rented.image !== '' || rented.egress !== '';
  const hasBrowserHost = optional('BROWSER_URL') !== '' || optional('BROWSER_SECRET') !== '';
  if (isRented) {
    const hint = '`cdk deploy` で作った部品の、arn: で始まる番号を入れてください';
    read('BROWSER_IMAGE', (value) => MICROVM_IMAGE.test(value), hint);
    read('BROWSER_EGRESS', (value) => CONNECTOR.test(value), hint);
    if (hasBrowserHost)
      problems.push('BROWSER_URL、BROWSER_SECRET: BROWSER_IMAGE を入れたときは、消してください');
  }
  // Lambda では、列の仕事をする関数にだけ渡す。残りの関数は、ブラウザを使わない。
  const usesHost = !isRented && (hasBrowserHost || queue === null);
  const secretNames = [
    ...['AUTH_SECRET', 'PROXY_SECRET', 'ITEM_SECRET'],
    ...(usesHost ? ['BROWSER_SECRET'] : []),
  ];
  const secrets = secretNames.map((name) =>
    read(name, isRandom, '`keys` で作った、長い乱数を入れてください'),
  );
  // ブラウザの入れ物やプロキシに、ログインの鍵が渡ってしまう。
  secrets.forEach((value, i) => {
    if (value && secrets.indexOf(value) < i) {
      problems.push(`${secretNames[i] ?? ''}: ほかの鍵とは別の値を入れてください`);
    }
  });
  const [authSecret = '', proxySecret = '', itemSecret = '', browserSecret = ''] = secrets;
  const formerItemSecrets = optional('FORMER_ITEM_SECRETS')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (!formerItemSecrets.every((value) => isRandom(value) && value !== itemSecret)) {
    problems.push(
      'FORMER_ITEM_SECRETS: 前に使っていた ITEM_SECRET を、コンマで区切って入れてください',
    );
  }
  const formerGames = readFormerGames(optional('FORMER_GAMES'));
  if (!formerGames)
    problems.push('FORMER_GAMES: `recover` が出した値を、途中で切らずに入れてください');

  const [item = 0, game = 0, ...others] = optional('ITEM_DATA_BYTES')
    ? optional('ITEM_DATA_BYTES').split(',').map(Number)
    : [defaultItemDataLimits.item, defaultItemDataLimits.game];
  if (
    others.length > 0 ||
    ![item, game].every((v) => Number.isInteger(v) && v > 0) ||
    item > game
  ) {
    problems.push(
      'ITEM_DATA_BYTES: 1つの品と、ゲーム全体の上限を、バイトで 1024,102400 のように入れてください',
    );
  }

  const kind = isProduction ? 'live' : 'test';
  const keyHint = isProduction
    ? '本番用(live)の、権限を絞った鍵(rk_live_…)を入れてください。練習用の鍵と、何でもできる鍵(sk_live_…)では、本番として起動しません'
    : 'テスト用(test)の鍵を入れてください。試しの環境では、お金を動かしません';
  const stripe: StripePayoutOptions = {
    secretKey: read('STRIPE_SECRET_KEY', (v) => keyShape(mode).test(v), keyHint),
    publishableKey: read('STRIPE_PUBLISHABLE_KEY', (v) => v.startsWith(`pk_${kind}_`), keyHint),
    webhookSecret: read('STRIPE_WEBHOOK_SECRET', isWebhookSecret, WEBHOOK_HINT),
    accountWebhookSecret: read('STRIPE_ACCOUNT_WEBHOOK_SECRET', isWebhookSecret, WEBHOOK_HINT),
  };

  const { keys: providers, half, missing } = signInKeys(optional);
  for (const { id, secret } of half.map((provider) => SIGN_IN_SETTINGS[provider])) {
    problems.push(`${id}、${secret}: 片方だけ入っています`);
  }
  // 入れ忘れると、ボタンが消えたまま動き出してしまう。
  if (isProduction)
    for (const { label, id, secret } of missing.map((provider) => SIGN_IN_SETTINGS[provider])) {
      problems.push(
        `${id}、${secret}: 入っていません。本番では、${label} でのログインを省けません`,
      );
    }

  let smtp: SmtpSettings | null = null;
  try {
    smtp = readSmtpSettings(env);
    // 番号のメールが届かないと、誰もログインできない。
    if (!smtp)
      problems.push('SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASSWORD、MAIL_FROM: 入っていません');
  } catch (error) {
    problems.push((error as Error).message);
  }
  const isEmail = (value: string) => EMAIL.test(value);
  const [supportEmail = '', operatorEmail = ''] = ['SUPPORT_EMAIL', 'OPERATOR_EMAIL'].map((name) =>
    read(name, isEmail, 'メールアドレスだけを入れてください'),
  );

  const [ipHeader = '', countryHeader = ''] = ['CLIENT_IP_HEADER', 'COUNTRY_HEADER'].map((name) =>
    read(name, (value) => HEADER.test(value.toLowerCase()), 'ヘッダーの名前を入れてください'),
  );
  const hostHeader = optional('OPENED_HOST_HEADER').toLowerCase();
  if (hostHeader && !HEADER.test(hostHeader))
    problems.push('OPENED_HOST_HEADER: ヘッダーの名前を入れてください');
  const taken = [PROXY_SECRET_HEADER, ipHeader, countryHeader].map((n) => n.toLowerCase());
  if (hostHeader && taken.includes(hostHeader))
    problems.push('OPENED_HOST_HEADER: 合言葉、接続元、国とは別のヘッダーにしてください');
  const [terms = '', privacy = '', seller = ''] = ['TERMS_URL', 'PRIVACY_URL', 'SELLER_URL'].map(
    (name) => read(name, isPageUrl, 'https:// で始まるページの住所を入れてください'),
  );

  const termsVersion = read(
    'TERMS_VERSION',
    isDay,
    '規約のページを最後に変えた日を、2027-01-31 の形で入れてください',
  );

  const rules = readRules();
  function readRules(): ServiceRules | null {
    const name = RULES;
    // 試しの環境では、公開している練習用の値で足りる。本番では、その1語を値として読まない。
    if (!isProduction && optional(name) === 'practice') return practiceRules;
    const input = attempt(
      name,
      'JSON の形になっていません',
      (value) => JSON.parse(value) as unknown,
    );
    if (input === null) return null;
    const parsed = rulesSchema.safeParse(input);
    if (!parsed.success) {
      const paths = parsed.error.issues.map(({ path }) => [name, ...path].join('.'));
      problems.push(...[...new Set(paths)].map((path) => `${path}: 足りないか、形が違います`));
      return null;
    }
    if (isProduction) {
      for (const path of publicValues(parsed.data)) {
        problems.push(`${name}.${path}: 公開している練習用の値のままです`);
      }
      if (parsed.data.checks.refunds) {
        problems.push(
          `${name}.checks.refunds: 自動の返金は、まだ試しの環境だけです。null にしてください`,
        );
      }
    }
    return parsed.data;
  }

  read('REVIEWER', (value) => value === 'practice', '使える名前は practice だけです');
  if (isProduction && optional('REVIEWER') === 'practice') {
    problems.push('REVIEWER: 練習用の AI では、本番として起動しません');
  }
  read('SITE_LIST', (value) => value === 'practice', '使える名前は practice だけです');
  if (isProduction && optional('SITE_LIST') === 'practice') {
    problems.push('SITE_LIST: 練習用の一覧では、本番として起動しません');
  }
  const readHost = () => ({
    url: read(
      'BROWSER_URL',
      isBrowserUrl,
      'ws:// か wss:// で始まり、/ で終わらない住所を入れてください',
    ),
    secret: browserSecret,
  });
  const browser = isRented ? rented : usesHost ? readHost() : null;
  const port = readPort(env);
  if (!port) problems.push(PORT_HINT);

  const guidesBucket = optional('GUIDES_BUCKET');
  const guides = guidesBucket
    ? { bucket: guidesBucket, revision: read('GUIDES_REVISION', () => true, '') }
    : null;

  if (problems.length > 0 || !signingKey || !proofKey || !smtp || !rules)
    throw new SettingsError(problems);
  return {
    ...{
      mode,
      origin,
      approveOrigin,
      formerOrigins,
      databaseUrl,
      databaseWait,
      signingKey,
      proofKey,
      otherProofKeys,
      proofDays,
      itemSecret,
      ...{ formerItemSecrets, formerGames: formerGames ?? new Set<string>() },
      itemDataLimits: { item, game },
      authSecret,
      stripe,
      smtp,
      rules,
      browser,
      port,
    },
    providers,
    ...{ supportEmail, operatorEmail, reviewer: 'practice', siteList: 'practice' },
    proxy: {
      ...{ secret: proxySecret, ipHeader: ipHeader.toLowerCase() },
      countryHeader: countryHeader.toLowerCase(),
      hostHeader: hostHeader || null,
    },
    aws: {
      ...{ login: login === 'aws', queue, marksTable: optional('MARKS_TABLE') || null },
      picturesBucket: optional('PICTURES_BUCKET') || null,
      guides,
    },
    links: { terms, privacy, seller },
    builtDir: optional('BUILT_DIR') || null,
    termsVersion,
  };
}

export const PORT_HINT = 'PORT: 1から65535までの数字を入れてください';
/** 使えない番号なら 0。 */
export function readPort(env: Env): number {
  const port = Number(env.PORT?.trim() || 8787);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : 0;
}

const WEBHOOK_HINT = 'Stripe の通知の受け口ごとに出る、whsec_ で始まる鍵を入れてください';
const isWebhookSecret = (value: string) => value.startsWith('whsec_');

/** 手元の住所や、ページの場所まで入ったものを断る。 */
function isPublicOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname, origin } = new URL(value);
  const isName = hostname.includes('.') && !isIP(hostname) && !hostname.endsWith('.localhost');
  return protocol === 'https:' && isName && origin === value;
}

/** 合言葉を書かず、相手を確かめてつなぐ書き方か。 */
const isKeyless = ({ username, password, searchParams }: URL) =>
  username !== '' && password === '' && searchParams.get('sslmode') === 'verify-full';

function isBrowserUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, host } = new URL(value);
  return ['ws:', 'wss:'].includes(protocol) && value === `${protocol}//${host}`;
}

function isPageUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'https:';
}

/** 2027-02-30 のような、ない日付は断る。 */
function isDay(value: string): boolean {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/** 見本を写しただけの値や、短い合言葉を断る。 */
export const isRandom = (value: string) => value.length >= 32 && new Set(value).size >= 12;

function readProofKey(value: string): KeyObject {
  const key = createPrivateKey({
    ...{ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' },
  });
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('P-256 ではありません');
  return key;
}

/** 証明の鍵だけを読む。 */
export function proofKeyFrom({ PROOF_KEY = '' }: Env): KeyObject {
  try {
    return readProofKey(PROOF_KEY.trim());
  } catch {
    throw new SettingsError([`PROOF_KEY: ${MADE_KEY}`]);
  }
}

function readPublicProofKey(value: string): KeyObject {
  const key = createPublicKey({
    ...{ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' },
  });
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new Error('P-256 ではありません');
  return key;
}

function readSigningKey(value: string): KeyObject {
  const key = createPrivateKey({
    ...{ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' },
  });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('ed25519 ではありません');
  return key;
}
