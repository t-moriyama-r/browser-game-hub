import { isForbidden, whyBroken } from '@game-api/contracts';
import { shownPath } from './locked-guide.ts';
import { SDK_GLOBAL as HUB } from './service.ts';

/** 動かなかった商品と、買うと付くもの。ガチャなら、出るもののすべて。 */
export interface BrokenProduct {
  id: string;
  name: string;
  kind: 'grant' | 'gacha';
  items: { id: string; name: string }[];
}

/** 渡せなくなったファイルの戻し方。 */
const RESTORE = '前と同じファイルを、同じ名前で同じ場所に公開し直す';

/** 決まりで売れない品の直し方。 */
const FORBIDDEN_STEPS: Record<string, string | undefined> = {
  cashable:
    'お金、ギフト券、電子マネー、仮想通貨など、お金の代わりになるものと交換できる仕組みと、そう読める文をなくす。ゲームの中だけで使える商品にする',
  own_coin:
    'ゲームの中のお金やポイントを売るのをやめる。それで手に入れていたもの（服、ステージ、機能など）を、1つずつ直接売る形に変える',
  complete_set:
    'ガチャの景品をそろえると、別の景品や特典が付く仕組みと、そう読める文をなくす。景品1つだけでも楽しめるようにする',
};

/** わけごとの直し方。label は文の中での商品の呼び方、item は出てこなかった景品の呼び方。 */
export function repairSteps({
  label,
  call,
  item,
}: {
  label: string;
  call: string;
  item: string | null;
}) {
  const load = `ページを開いたときに ${HUB}.items() を呼び、一覧に入っているアイテムの効果を付ける`;
  const sameId = `コードの中のアイテムの ID が、${HUB}.items() の id と1文字も違わないかを確認する`;
  const steps: Record<string, string | undefined> & { lost_on_reload: string } = {
    not_called: `${label}を買うボタンを押したら、${call} が呼ばれるようにする。ID の書き間違いがないかも確認する`,
    no_effect: `${call} の結果を受け取ったら、${label}の効果をすぐに付ける。${load}`,
    lost_on_reload: `${load}。${sameId}`,
    prize_missing: `${item ?? '出た景品'}を持っているときに、ゲームに出るようにする。${sameId}`,
    differs_from_name: `${label}の名前から期待するとおりの効果にする`,
    hidden_condition: `${label}を持っていれば、ほかの条件がなくても、すぐに効果が出るようにする`,
    kept_after_refund: `持っているかどうかは、${HUB}.items() の答えだけで決める。「持っている」「開放した」を localStorage、セーブデータ、クッキーなどに保存している所と、それを読んで使えるようにしている所をなくす。一覧に入っていないアイテムは、使えない状態に戻す。ゲームの進み具合の保存は、そのままでよい。ただし、有料のステージや服の続きから始めるなら、持っているかどうかを ${HUB}.items() で確認してから使えるようにする`,
    script_error: `${label}を買ったあとと、持っている状態でページを開いたときに、コンソールに出るエラーをなくす`,
    files_missing: RESTORE,
    ...FORBIDDEN_STEPS,
  };
  return steps;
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
    files = [],
  }: {
    /** 運営が書いた、直すところ。 */
    advice?: string | null;
    /** 返金したあとも使えるかもしれないだけで、言い切れない。 */
    isDoubt?: boolean;
    /** 自動ではなく、運営が決めた。 */
    byPerson?: boolean;
    /** 渡せなくなったファイルの場所。 */
    files?: string[];
  } = {},
): string {
  if (isForbidden(reason)) return changeRequest({ id, name }, reason, item, { advice, byPerson });
  if (reason === 'files_missing') return restoreRequest({ id, name }, reason, { advice, files });
  const call = kind === 'gacha' ? `${HUB}.gacha('${id}')` : `${HUB}.buy('${id}')`;
  const steps = repairSteps({ label: `「${name}」`, call, item: item && `「${item}」` });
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
    `修正すること: ${advice ?? steps[reason] ?? steps.lost_on_reload}`,
    '',
    `正しい ID は次のとおりです。コードの中の ID を、これと1文字も違わないようにしてください。アイテムは、名前ではなく ID で見分けてください。`,
    `- 商品「${name}」: ${id}`,
    ...items.map(
      (one) =>
        `- ${kind === 'gacha' ? '出る景品' : '買うと付くアイテム'}「${one.name}」: ${one.id}`,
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

/** 買った人に渡すファイルを、もう一度公開してもらう。前と同じ中身に戻れば、ほかの確認をせずにまた売る。 */
function restoreRequest(
  { id, name }: Pick<BrokenProduct, 'id' | 'name'>,
  reason: string,
  { advice, files }: { advice: string | null; files: string[] },
): string {
  return [
    `ゲームで売っている「${name}」(ID: ${id})を買った人に、有料のファイルを渡せていません。直してください。`,
    '',
    `起きていること: ${whyBroken(reason, null)}`,
    ...(files.length > 0
      ? ['確認するファイル:', ...files.map((path) => `- \`${shownPath(path)}\``)]
      : []),
    `修正すること: ${advice ?? RESTORE}`,
    '',
    '次の順に確認してください。',
    '1. 手元のゲームのフォルダーに、このファイルがあるか。なければ、前に公開した分や控えから戻す',
    '2. 公開するときに、このファイルが外れていないか。`.gitignore` や、公開の設定を確認する',
    '3. 名前や置き場所を変えたのなら、コードの中の名前も同じになっているか。大文字と小文字も区別する。直したら「公開したあと、管理画面の『もう一度確認する』を押してください」と、私に伝える',
    '4. 名前の終わりが `.lock` のファイルは、暗号化してある。中身を書き換えたり、別の形に変換したりせずに、そのまま公開する',
    '',
    '`.lock` のファイルが手元にないときは、作り直さずに「管理画面の『有料のファイルを暗号化する』で、元のファイルをもう一度変換してください」と、私に伝えてください。',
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
  return [
    `ゲームで売っている「${name}」(ID: ${id})が、${byPerson ? '販売できない商品と判断されたため' : '販売できない商品の可能性があるため'}、販売が止まっています。直してください。`,
    '',
    `理由: ${whyBroken(reason, found)}`,
    `修正すること: ${advice ?? FORBIDDEN_STEPS[reason] ?? ''}`,
    '',
    '商品やガチャの名前と中身は、コードではなく管理画面で直します。変えるものがあれば、どれを何に変えるかを、最後に一覧で教えてください。',
    '仕組みを残したまま、言い方だけを変えないでください。ほかの部分は変えないでください。',
  ].join('\n');
}
