import type { MiddlewareHandler } from 'hono';
import { BUSY } from '@game-api/contracts/language';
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

/**
 * 混みすぎたときに、始まる前の依頼だけを断る。断るのは何も書かないうちなので、同じ依頼をもう一度送ってよい。
 * 始まった購入の続きと、決済会社の通知は、数には入れるが断らない。
 */
export function crowdControl(limits: CrowdLimits) {
  let inFlight = 0;
  const count: MiddlewareHandler = async (_c, next) => {
    inFlight += 1;
    try {
      await next();
    } finally {
      inFlight -= 1;
    }
  };
  const admit =
    (kind: keyof CrowdLimits): MiddlewareHandler =>
    async (_c, next) => {
      if (inFlight > limits[kind]) throw new ServiceError('busy', BUSY);
      await next();
    };
  return { count, admit };
}
