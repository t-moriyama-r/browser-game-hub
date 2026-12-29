import type { ErrorBody } from '@game-api/contracts';
import { BUSY, type Lang } from '@game-api/contracts/language';
import { SdkError } from './protocol.ts';

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 15_000;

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
  }: { forMs: number; lang: () => Lang; pause?: (ms: number) => Promise<boolean> },
): Promise<Response> {
  const deadline = Date.now() + forMs;
  for (let tries = 0; ; tries += 1) {
    const response = await send();
    if (!(await isBusy(response))) return response;
    // 断られた人が、そろって同じときに戻ってこないようにする。
    const ms = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** tries) * (0.5 + Math.random() / 2);
    if (Date.now() + ms > deadline) throw new SdkError('busy', BUSY[lang()]);
    if (!(await pause(ms))) throw new SdkError('stopped', BUSY[lang()]);
  }
}

/** 置き場所の側が、サーバーに渡す前に断ったときは、このサービスの形の答えではなく、理由の記号がない。 */
async function isBusy(response: Response): Promise<boolean> {
  if (response.status !== 503 && response.status !== 429) return false;
  const answer = (await response
    .clone()
    .json()
    .catch(() => null)) as (Partial<ErrorBody> & { code?: string }) | null;
  const code = answer?.error?.code ?? answer?.code;
  return code === undefined || code === 'busy';
}

const sleep = (ms: number) => new Promise<boolean>((done) => setTimeout(done, ms, true));
