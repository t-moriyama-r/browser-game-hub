import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { BUSY, WAKING } from '@game-api/contracts/language';
import { ServiceError } from '@game-api/core';

/**
 * サーバー1つが答えの途中で抱えている依頼が、これより多ければ、新しく受けない。
 * 余裕があるうちは、毎秒1,600件を受けても、抱えるのは数件にしかならない。増えるのは、さばききれずにたまったとき。
 */
export interface CrowdLimits {
  /** これから始まる購入とログイン。先に待ってもらう。 */
  purchases: number;
  /** ゲームの持ち物の読み込み。これも待たせるのは、たまりすぎて、だれにも答えられなくなる前だけ。 */
  reads: number;
}

export const defaultCrowd: CrowdLimits = { purchases: 100, reads: 500 };

/** これより長く抱えているのは、メールサーバーなどの返事を待っている依頼とみなす。 */
const WAITING_OUTSIDE_MS = 10_000;

/**
 * 本文が最後まで届いたか。届くのをゆっくりにして、ほかの人の購入を止められないようにする。Node.js のほかでは分からない。
 * 読み取りの依頼は、本文を待たずに処理が始まるので、いつも届いたことにする。
 */
function receiptOf(c: Context): () => boolean {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return () => true;
  const { incoming } = (c.env ?? {}) as { incoming?: { complete?: boolean } };
  return () => incoming?.complete !== false;
}

/** 起きるのを、つないだまま待ってもらう長さ。前に置いた配信網が、待ちきれずに切るより短くする。 */
const WAKING_MS = 5_000;

/** 眠っていたデータベースが起きるまで、もう一度送ってもらう。 */
export const requireAwake =
  (isAwake: (withinMs: number) => Promise<boolean>) => async (): Promise<void> => {
    if (!(await isAwake(WAKING_MS))) throw new ServiceError('busy', WAKING, { waking: true });
  };

/**
 * データベースが起きるまで、何も始めない。途中で止まる依頼がないので、送り直しても、二重にはならない。
 * refuse は、データベースに聞くまでもなく断れるものを、起こす前に断る。
 * except の住所は、起こさずに済むことがあるので、要ると分かってから自分で待つ。
 */
export const whenAwake =
  (
    awake: () => Promise<void>,
    { except, refuse }: { except: string[]; refuse: (c: Context) => Promise<void> },
  ): MiddlewareHandler =>
  async (c, next) => {
    // ない住所を見て回る機械のためにも、起こさない。
    const isKnown = matchedRoutes(c).some(({ path }) => !path.endsWith('/*'));
    if (isKnown && !except.includes(c.req.path)) {
      await refuse(c);
      await awake();
    }
    await next();
  };

/**
 * 混みすぎたときに、始まる前の依頼だけを断る。断るのは何も書かないうちなので、同じ依頼をもう一度送ってよい。
 * 始まった購入の続きと、決済会社の通知は、数には入れるが断らない。
 */
export function crowdControl(limits: CrowdLimits) {
  const held = new Set<{ isReceived: () => boolean; since: number }>();
  const count: MiddlewareHandler = async (c, next) => {
    const request = { isReceived: receiptOf(c), since: performance.now() };
    held.add(request);
    try {
      await next();
    } finally {
      held.delete(request);
    }
  };
  /**
   * 送り終わらない依頼と、外の会社の返事を長く待っている依頼は、サーバーの混み具合とは関係がないので、数えない。
   * ただし、長く待つものがたまりすぎたら、データベースが詰まっているとみて、すべて待ってもらう。
   */
  const isFull = (limit: number) => {
    const recent = performance.now() - WAITING_OUTSIDE_MS;
    const received = [...held].filter(({ isReceived }) => isReceived());
    return (
      received.filter(({ since }) => since > recent).length > limit ||
      received.length > limits.reads
    );
  };
  const admit =
    (kind: keyof CrowdLimits): MiddlewareHandler =>
    async (_c, next) => {
      if (isFull(limits[kind])) throw new ServiceError('busy', BUSY);
      await next();
    };
  return { count, admit };
}
