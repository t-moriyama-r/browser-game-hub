import type { ErrorCode, Words } from '@game-api/contracts';

/**
 * 呼び出し側に伝えてよい失敗。これ以外の例外は、API では 500 にして中身を出さない。
 * 文はすべての言葉で書き、どれを返すかは API が決める。message は、記録に残る日本語。
 */
export class ServiceError extends Error {
  override readonly name = 'ServiceError';
  readonly code: ErrorCode;
  readonly words: Words;
  readonly details: unknown;
  /** 元の失敗。呼び出し側には出さず、サーバーの記録にだけ残す。 */
  readonly causes: unknown[];

  constructor(code: ErrorCode, words: Words, details?: unknown, causes: unknown[] = []) {
    super(words.ja);
    this.code = code;
    this.words = words;
    this.details = details;
    this.causes = causes;
  }
}

const THINGS = {
  ゲーム: 'The game',
  商品: 'The product',
  注文: 'The order',
  アイテム: 'The item',
  プレイヤー: 'The player',
  会員: 'The member',
  会員のメールアドレス: 'The email address of the member',
  連携中のゲーム: 'The connected game',
  ログイン方法: 'The sign-in method',
  保存したカード: 'The saved card',
  '「使えない」の連絡': 'The problem report',
  開発者: 'The developer',
  開発者のメールアドレス: 'The email address of the developer',
  秘密鍵: 'The secret key',
  止めた商品: 'The stopped product',
  確認待ちの商品: 'The item waiting for review',
  確認の記録: 'The check record',
  写真: 'The picture',
  確認待ちの支払い: 'The payment waiting for review',
  確認待ちの注文: 'The order waiting for review',
  取り分を引いた返金: 'The refund that was taken from the share',
  送れなかったメール: 'The unsent mail',
  振込: 'The payout',
  振込先: 'The bank account',
  振込の会社: 'The payout company',
  決済手段: 'The payment method',
} as const;

export const notFound = (what: keyof typeof THINGS) =>
  new ServiceError('not_found', {
    ja: `${what}が見つかりません`,
    en: `${THINGS[what]} was not found`,
  });

/** RETURNING や必ずある行の取り出しに使う。無ければこちらの不具合。 */
export function one<T>(rows: T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error('expected at least one row');
  return row;
}
