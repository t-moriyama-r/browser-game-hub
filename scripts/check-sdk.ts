/**
 * 配っている sdk.js が、このコミットから作ったものと1文字も違わないかを、外から確かめる。
 * 配っているバージョンのコミットを取り出し、サーバーとは別の場所で動かす。
 * 使い方: node scripts/check-sdk.ts <サービスの URL> <証明の鍵の番号> [<証明の鍵の番号> ...]
 */
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SDK_PATH } from '@game-api/contracts';
import { SETTINGS_PLACE, type ProofSettings } from '@game-api/sdk/proof';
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
  const [head = '', ...rest] = own.split(SETTINGS_PLACE);
  if (rest.length === 0) return 'このコミットの sdk.js に、鍵を入れる所がありません';
  const [settings = ''] = /^[A-Za-z0-9+/=]*/.exec(served.slice(head.length)) ?? [];
  if (served !== own.replaceAll(SETTINGS_PLACE, settings)) {
    return '配っている sdk.js が、このコミットから作ったものと違います';
  }
  let filled: ProofSettings;
  try {
    filled = JSON.parse(atob(settings)) as ProofSettings;
  } catch {
    return '配っている sdk.js に、証明の鍵が入っていません';
  }
  for (const { kid, x, y } of filled.keys) {
    // 番号は鍵から決まる。番号だけを写した、別の鍵を見つける。
    const real = thumbprint({ x, y });
    if (kid !== real || !keys.includes(real)) return `知らない鍵が入っています: ${real}`;
  }
  if (filled.keys.length === 0) return '配っている sdk.js に、証明の鍵が入っていません';
  // 日付が古いままだと、端末が再確認を先に延ばせる。
  if (Math.abs(now - filled.today) > 2 * DAY) return '配っている sdk.js の日付がずれています';
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [origin = '', ...keys] = process.argv.slice(2);
  if (!origin || keys.length === 0) throw new Error('サービスの URL と、証明の鍵の番号が要ります');
  const response = await fetch(new URL(SDK_PATH, origin), { redirect: 'error' });
  if (!response.ok) throw new Error(`sdk.js を取れません: ${response.status}`);
  const { sdk: own } = await bundleScripts();
  const reason = whyDifferent({ own, served: await response.text(), keys });
  if (reason) {
    console.error(reason);
    process.exit(1);
  }
  console.log('✓ 配っている sdk.js は、このコミットから作ったものと同じです');
}
