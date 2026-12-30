/**
 * 配っている sdk.js が、このコミットから作ったものと1文字も違わないかを、外から確かめる。
 * 配っているバージョンのコミットを取り出し、サーバーとは別の場所で動かす。
 * 使い方: node scripts/check-sdk.ts <サービスの URL> <証明の鍵の番号> [<証明の鍵の番号> ...]
 * 省くと、環境変数の SERVICE_URL と PROOF_KEY_IDS(空白で区切る)を読む。
 */
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SDK_PATH } from '@game-api/contracts';
import { fillSettings, readSettings, SETTINGS_PLACE } from '@game-api/sdk/proof';
import { bundleScripts } from '@game-api/server';

const DAY = 24 * 60 * 60 * 1000;

/** 鍵から決まる番号(RFC 7638)。 */
export const thumbprint = ({ x, y }: { x: string; y: string }): string =>
  createHash('sha256')
    .update(JSON.stringify({ crv: 'P-256', kty: 'EC', x, y }))
    .digest('base64url');

/** 違っている所。なければ null。own は、鍵と日付を入れる前の sdk.js。 */
export function whyDifferent(
  { own, served, keys }: { own: string; served: string; keys: string[] },
  now = Date.now(),
): string | null {
  const [head = '', next] = own.split(SETTINGS_PLACE);
  if (next === undefined) return 'このコミットの sdk.js に、鍵を入れる所がありません';
  const [settings = ''] = /^[A-Za-z0-9+/=]*/.exec(served.slice(head.length)) ?? [];
  if (served !== own.replaceAll(SETTINGS_PLACE, settings)) {
    return '配っている sdk.js が、このコミットから作ったものと違います';
  }
  const filled = readSettings(settings);
  // 知っている項目だけで組み立て直しても同じになるか。日付が抜けていたり、余分な項目があったりしたら断る。
  const { today } = filled;
  const plain = { keys: filled.keys.map(({ kid, x, y }) => ({ kid, x, y })), today };
  if (!Number.isInteger(today) || fillSettings(own, plain) !== served) {
    return '配っている sdk.js の鍵と日付が、決まった形ではありません';
  }
  for (const { kid, x, y } of filled.keys) {
    // 番号は鍵から決まる。番号だけを写した、別の鍵を見つける。
    const real = thumbprint({ x, y });
    if (kid !== real || !keys.includes(real)) return `知らない鍵が入っています: ${real}`;
  }
  if (filled.keys.length === 0) return '配っている sdk.js に、証明の鍵が入っていません';
  // 日付が古いままだと、端末が再確認を先に延ばせる。
  if (Math.abs(now - today) > 2 * DAY) return '配っている sdk.js の日付がずれています';
  return null;
}

/** 混んでいるだけのときに騒がないよう、間を空けて何度か試す。住所は、公開の記録に出さない。 */
export async function readServed(
  origin: string,
  waits = [10_000, 30_000, 60_000],
): Promise<string> {
  for (const wait of [...waits, null]) {
    const answer = await fetch(new URL(SDK_PATH, origin), {
      ...{ redirect: 'error', signal: AbortSignal.timeout(20_000) },
    })
      .then(async (response) => ({ status: response.status, text: await response.text() }))
      .catch(() => null);
    if (answer?.status === 200) return answer.text;
    if (wait === null)
      throw new Error(`sdk.js を取れません: ${answer?.status ?? 'つながりません'}`);
    await sleep(wait);
  }
  throw new Error('sdk.js を取れません');
}

/** 何と比べるか。1つでも欠けていれば、通ったことにせず止まる。 */
export function readTarget(
  args: string[],
  env: Record<string, string | undefined>,
): { origin: string; keys: string[] } {
  const [origin = '', ...keys] =
    args.length > 0
      ? args
      : [env.SERVICE_URL?.trim() ?? '', ...(env.PROOF_KEY_IDS ?? '').split(/\s+/).filter(Boolean)];
  // 読めない住所のまま進むと、エラーの文に住所が出る。
  if (!/^https?:\/\/[^\s/]+$/.test(origin) || !URL.canParse(origin) || keys.length === 0) {
    throw new Error('サービスの URL と、証明の鍵の番号が要ります');
  }
  return { origin, keys };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin, keys } = readTarget(process.argv.slice(2), process.env);
  const served = await readServed(origin);
  const { sdk: own } = await bundleScripts();
  const reason = whyDifferent({ own, served, keys });
  if (reason) {
    console.error(reason);
    process.exit(1);
  }
  console.log('✓ 配っている sdk.js は、このコミットから作ったものと同じです');
}
