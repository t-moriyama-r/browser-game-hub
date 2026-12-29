import { isForbidden, whyBroken } from '@game-api/contracts';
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
 * 品の名前と、売れないと読んだ開発者自身の文のほかは、こちらで書いたもの。確かめた AI の文も、買った人の一言も混ぜない。
 */
export function fixRequest(
  { id, name, kind, items }: BrokenProduct,
  reason: string,
  item: string | null,
  {
    advice = null,
    isDoubt = false,
    byPerson = false,
  }: {
    /** 運営が書いた、直すところ。 */
    advice?: string | null;
    /** 返金したあとも使えるかもしれないだけで、言い切れない。 */
    isDoubt?: boolean;
    /** 自動ではなく、運営が決めた。 */
    byPerson?: boolean;
  } = {},
): string {
  if (isForbidden(reason)) return changeRequest({ id, name }, reason, item, { advice, byPerson });
  const call = kind === 'gacha' ? `${HUB}.gacha('${id}')` : `${HUB}.buy('${id}')`;
  const load = `ページを開いたときに ${HUB}.items() を呼び、一覧に入っているアイテムの効果を付ける`;
  const fixes: Record<string, string | undefined> = {
    not_called: `「${name}」を買うボタンを押したら、${call} が呼ばれるようにする。ID の書き間違いがないかも確認する`,
    no_effect: `${call} の結果を受け取ったら、「${name}」の効果をすぐに付ける。${load}`,
    lost_on_reload: `${load}。コードの中のアイテムの ID が、${HUB}.items() の id と1文字も違わないかを確認する`,
    prize_missing: `${item ? `「${item}」` : '出たアイテム'}を持っているときに、ゲームに出るようにする。コードの中のアイテムの ID が、${HUB}.items() の id と1文字も違わないかを確認する`,
    differs_from_name: `「${name}」という名前から期待するとおりの効果にする`,
    hidden_condition: `「${name}」を持っていれば、ほかの条件がなくても、すぐに効果が出るようにする`,
    kept_after_refund: `持っているかどうかは、${HUB}.items() の答えだけで決める。「持っている」「開放した」を localStorage、セーブデータ、クッキーなどに保存している所と、それを読んで使えるようにしている所をなくす。一覧に入っていないアイテムは、使えない状態に戻す。ゲームの進み具合の保存は、そのままでよい。ただし、有料のステージや服の続きから始めるなら、持っているかどうかを ${HUB}.items() で確認してから使えるようにする`,
    script_error: `「${name}」を買ったあとと、持っている状態でページを開いたときに、コンソールに出るエラーをなくす`,
  };
  const isKept = reason === 'kept_after_refund';
  const intro = isDoubt
    ? 'は、返金したあとも使えてしまう可能性があります。コードを確認し、そうなっていたら直してください。なっていなければ、何も変えないでください。'
    : isKept
      ? 'が、返金したあとも使えてしまいます。直してください。'
      : 'が、買っても正しく動いていません。直してください。';
  return [
    `ゲームで売っている「${name}」(ID: ${id})${intro}`,
    '',
    ...(isDoubt ? [] : [`起きていること: ${whyBroken(reason, item)}`]),
    `修正すること: ${advice ?? fixes[reason] ?? load}`,
    '',
    `正しい ID は次のとおりです。コードの中の ID を、これと1文字も違わないようにしてください。アイテムは、名前ではなく ID で見分けてください。`,
    `- 商品「${name}」: ${id}`,
    ...items.map(
      (one) =>
        `- ${kind === 'gacha' ? '出るアイテム' : '買うと付くアイテム'}「${one.name}」: ${one.id}`,
    ),
    '',
    '直したら、次の4つを確認してください。',
    '1. 買う前と買った直後で、ゲームの動きか見た目が変わる',
    '2. ページを開き直しても、「買ったものを戻す」を押さずに、効果が残っている',
    `3. 効果が「${name}」という名前のとおりになっている`,
    `4. 一度買ったあとでも、${HUB}.items() の答えに入っていなければ使えない`,
    '',
    '買ったことを localStorage やセーブデータに保存して直さないでください。返金したあとも使えてしまいます。',
    'ほかの部分は変えないでください。確認の結果をごまかすコードや文を書かないでください。',
  ].join('\n');
}

/** 動いていても、決まりで売れない品の直し方。品の ID は変えないので、買った人の持ち物はそのまま残る。 */
function changeRequest(
  { id, name }: Pick<BrokenProduct, 'id' | 'name'>,
  reason: string,
  found: string | null,
  { advice, byPerson }: { advice: string | null; byPerson: boolean },
): string {
  const changes: Record<string, string | undefined> = {
    cashable:
      'お金、ギフト券、電子マネー、仮想通貨など、お金の代わりになるものと交換できる仕組みと、そう読める文をなくす。ゲームの中だけで使える商品にする',
    own_coin:
      'ゲームの中のお金やポイントを売るのをやめる。それで手に入れていたもの（服、ステージ、機能など）を、1つずつ直接売る形に変える',
    complete_set:
      'ガチャの景品をそろえると、別の景品や特典が付く仕組みと、そう読める文をなくす。出た景品だけで楽しめるようにする',
  };
  return [
    `ゲームで売っている「${name}」(ID: ${id})が、${byPerson ? '販売できない商品と判断されたため' : '販売できない商品の可能性があるため'}、販売が止まっています。直してください。`,
    '',
    `理由: ${whyBroken(reason, found)}`,
    `修正すること: ${advice ?? changes[reason] ?? ''}`,
    '',
    '商品やガチャの名前と中身は、コードではなく管理画面で直します。変えるものがあれば、どれを何に変えるかを、最後に一覧で教えてください。',
    '仕組みを残したまま、言い方だけを変えないでください。ほかの部分は変えないでください。',
  ].join('\n');
}
