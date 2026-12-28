import { whyBroken } from '@game-api/contracts';
import { SDK_GLOBAL as HUB } from './service.ts';

/** 動かなかった商品と、買うと付くもの。ガチャなら、出るもののすべて。 */
export interface BrokenProduct {
  id: string;
  name: string;
  kind: 'grant' | 'gacha';
  items: { id: string; name: string }[];
}

/**
 * 開発者が、自分の AI にそのまま貼る修正の依頼。管理画面でもメールでも、同じ文を出す。
 * どの文もこちらで書いたもので、確かめた AI の文も、買った人の一言も混ぜない。
 */
export function fixRequest(
  { id, name, kind, items }: BrokenProduct,
  reason: string,
  item: string | null,
): string {
  const call = kind === 'gacha' ? `${HUB}.gacha('${id}')` : `${HUB}.buy('${id}')`;
  const load = `ページを開いたときに ${HUB}.items() を呼び、一覧に入っている品の効き目を付ける`;
  const fixes: Record<string, string | undefined> = {
    not_called: `「${name}」を買うボタンを押したら、${call} が呼ばれるようにする。ID の書き間違いも見る`,
    no_effect: `${call} の結果を受け取ったら、「${name}」の効き目をすぐに付ける。${load}`,
    lost_on_reload: `${load}。コードの中の品の ID が、${HUB}.items() の id と1文字も違わないかを見る`,
    prize_missing: `${item ? `「${item}」` : '出た品'}を持っているときに、ゲームに出るようにする。コードの中の品の ID が、${HUB}.items() の id と1文字も違わないかを見る`,
    differs_from_name: `「${name}」という名前から受け取れるとおりの効き目にする`,
    hidden_condition: `「${name}」を持っていれば、ほかの条件がなくても、すぐに効くようにする`,
    script_error: `「${name}」を買ったあとと、持っている状態でページを開いたときに、コンソールに出るエラーをなくす`,
  };
  return [
    `ゲームで売っている「${name}」(ID: ${id})が、買っても正しく動いていません。直してください。`,
    '',
    `起きていること: ${whyBroken(reason, item)}`,
    `直すところ: ${fixes[reason] ?? load}`,
    '',
    `正しい ID は次のとおりです。コードの中の ID を、これと1文字も違わないようにしてください。品は名前ではなく ID で見分けてください。`,
    `- 商品「${name}」: ${id}`,
    ...items.map(
      (one) => `- ${kind === 'gacha' ? '出る品' : '買うと付く品'}「${one.name}」: ${one.id}`,
    ),
    '',
    '直したら、次の3つを確かめてください。',
    '1. 買う前と買った直後で、ゲームの動きか見た目が変わる',
    '2. ページを開き直しても、「買ったものを戻す」を押さずに、効き目が残っている',
    `3. 効き目が「${name}」という名前のとおりになっている`,
    '',
    'ほかの部分は変えないでください。確認の結果をごまかすコードや文は書かないでください。',
  ].join('\n');
}
