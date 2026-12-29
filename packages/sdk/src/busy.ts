import type { ErrorBody } from '@game-api/contracts';
import { BUSY, WAKING, type Lang } from '@game-api/contracts/language';
import { SdkError } from './protocol.ts';

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 15_000;

/** waking は、眠っていたサーバーが起きるのを待っている。 */
export type BusyReason = 'crowded' | 'waking';

/**
 * 混み合っていると断られたら、間を空けて送り直す。断られた依頼は始まっていないので、二重にはならない。
 * pause は次までの間を待つ。本人がやめたら false を返し、例外は 'stopped' になる。空かなければ 'busy' になる。
 */
export async function sendWhenFree(
  send: () => Promise<Response>,
  {
    forMs,
    lang,
    pause = sleep,
  }: {
    forMs: number;
    lang: () => Lang;
    pause?: (ms: number, reason: BusyReason) => Promise<boolean>;
  },
): Promise<Response> {
  const deadline = Date.now() + forMs;
  for (let tries = 0; ; tries += 1) {
    const response = await send();
    const reason = await whyBusy(response);
    if (!reason) return response;
    const words = (reason === 'waking' ? WAKING : BUSY)[lang()];
    // 断られた人が、そろって同じときに戻ってこないようにする。
    const ms = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** tries) * (0.5 + Math.random() / 2);
    if (Date.now() + ms > deadline) throw new SdkError('busy', words);
    if (!(await pause(ms, reason))) throw new SdkError('stopped', words);
  }
}

/** 置き場所の側が、サーバーに渡す前に断ったときは、このサービスの形の答えではなく、理由の記号がない。 */
async function whyBusy(response: Response): Promise<BusyReason | null> {
  if (response.status !== 503 && response.status !== 429) return null;
  const answer = (await response
    .clone()
    .json()
    .catch(() => null)) as (Partial<ErrorBody> & { code?: string }) | null;
  const code = answer?.error?.code ?? answer?.code;
  if (code !== undefined && code !== 'busy') return null;
  const details = answer?.error?.details as { waking?: boolean } | undefined;
  return details?.waking ? 'waking' : 'crowded';
}

const sleep = (ms: number) => new Promise<boolean>((done) => setTimeout(done, ms, true));
