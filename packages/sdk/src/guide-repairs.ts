/** 自動の確認で見つかった直す所を、AI に渡す説明に書く。 */
import { checkReasons, isForbidden } from '@game-api/contracts';
import { repairSteps } from './fix.ts';
import { oneLine } from './guide-parts.ts';
import { SDK_GLOBAL as HUB } from './service.ts';

export interface Repair {
  /** 商品の ID。 */
  product: string;
  /** 売れないわけ。ほかに、売っている間でも伝えることとして、ASKS と ALSO のものがある。 */
  reason: string;
  /** ガチャで出てこなかった品の ID。 */
  items: string[];
  /** 運営が書いた、直すところ。 */
  advice: string | null;
  /** 運営も見ている。管理画面に、「動いている」と返すボタンが出ない。 */
  inReview: boolean;
}

/** くわしく書く数。残りは、どの商品かだけを伝える。説明が長いと、読む AI が途中で切ることがある。 */
export const SHOWN = 2;
/** 出てこなかった品を書く数。 */
const MAX_ITEMS = 5;

const CALL = `${HUB}.buy('商品の ID') か ${HUB}.gacha('商品の ID')`;
const RECHECK = '「もう一度確認する」を押してください';

/** AI には直せず、頼んだ人にしてもらうこと。見つかったことと、そのまま伝える文。 */
const ASKS: Record<string, [string, string] | undefined> = {
  needs_hint: [
    '自動の確認では、買うと何が変わるのかが分かりませんでした',
    '管理画面の「商品」にある「確認方法」に、次の文を貼ってください。(どこを見れば効果が分かるかを、ゲームに合わせて1行で書く。例: 設定を開くと、背景の一覧に夜空が増えます。買う前はありません) 貼ったら「この方法で確認する」を押してください。あとは自動で確かめるので、そのままお待ちください',
  ],
  unopened: [
    '暗号化した有料のファイルが、いまの鍵で開けません',
    `管理画面の「有料のファイルを暗号化する」で、元のファイルをもう一度変換し、できたファイルに差し替えて公開してから、「商品」の${RECHECK}`,
  ],
  keys_lost: [
    'ファイルを開く鍵が、運営の都合で使えなくなりました',
    `管理画面の「有料のファイルを暗号化する」で、元のファイルをもう一度変換し、できたファイルに差し替えて公開してから、「商品」の${RECHECK}`,
  ],
  page_unreachable: [
    '公開したゲームのページを開けませんでした',
    `ゲームのページが開くかを確かめ、開かなければ公開し直してから、管理画面の「商品」の${RECHECK}。ボタンがなければ、自動で確認し直すので、そのままお待ちください`,
  ],
  unreviewed: ['運営の確認が済むまで、販売を止めています', '運営の確認が済むまで、お待ちください'],
};

/** 出てこなかった品。多ければ、始めだけを書いて数を添える。 */
const named = (items: string[]) => {
  const ids = items.slice(0, MAX_ITEMS).map((id) => `\`${id}\``);
  return `${ids.join('、')}${items.length > MAX_ITEMS ? ` など${items.length}種類` : ' '}`;
};
const steps = (items: string[]) =>
  repairSteps({
    ...{ label: 'この商品', call: CALL },
    item: items.length === 0 ? null : named(items),
  });

/** 売っている間でも、直したほうがよいこと。 */
const ALSO: Record<string, [string, string] | undefined> = {
  left_open: [
    '暗号化した有料のファイルの、元のファイルも公開されたままです',
    `先に、コードが元のファイルを読んでいないかを探し、あれば、名前の終わりに \`.lock\` を付けて \`${HUB}.open(...)\` で読む形に替える。そのあと、元のファイルを公開する場所(\`dist\` や \`public\` の写しも)から外し、ゲームのフォルダの外へ移す。\`.lock\` のファイルは消さない`,
  ],
  may_keep: [
    '返金したあとも使えるかもしれません',
    `本当にそうなっているかを、先に確かめる。なっていなければ何も変えず、「管理画面の『商品』で『確認済みにする』を押してください」と伝える。なっていれば、${steps([]).kept_after_refund}`,
  ],
};

const isAsk = ({ reason }: Pick<Repair, 'reason'>) => ASKS[reason] !== undefined;

/** ここに書くのは、決まった文、ID、運営が書いた文だけ。ゲームから読んだ文は入れない。 */
function textOf({ reason, items, advice }: Pick<Repair, 'reason' | 'items' | 'advice'>): string {
  const ask = ASKS[reason];
  if (ask) return `${ask[0]}。\n  伝えること: ${ask[1]}`;
  const also = ALSO[reason];
  if (also) return `${also[0]}。\n  直し方: ${also[1]}。`;
  const all = steps(items);
  const found = checkReasons[reason] ?? checkReasons.operator;
  // 運営が直し方を書いていれば、それだけにする。
  if (advice) return `${found}。\n  直し方: ${oneLine(advice).replace(/。$/, '')}。`;
  const more = isForbidden(reason)
    ? '商品の名前や中身を変えるなら、管理画面で直すものとして報告に書く。'
    : reason === 'files_missing'
      ? '公開の設定や `.gitignore` で外れていないかも見る。`.lock` のファイルが手元になければ、作らずに「管理画面の『有料のファイルを暗号化する』で、元のファイルをもう一度変換してください」と伝える。'
      : '';
  return `${found}。\n  直し方: ${all[reason] ?? all.lost_on_reload}。${more}`;
}

/** 先に伝える順。売れないわけが先で、そうと言い切れないことはいちばんあと。 */
const rank = ({ reason }: Repair) =>
  reason === 'may_keep' ? 3 : isAsk({ reason }) ? 2 : ALSO[reason] ? 1 : 0;

/** 直したのに販売が始まらないときに押すボタン。運営が見ている間は出ないので、待ってもらう。 */
const buttonOf = ({ reason, inReview }: Repair): string | null =>
  inReview
    ? null
    : isForbidden(reason)
      ? '販売できる商品なので、再確認を依頼する'
      : '正しく動いている';

/** 直したのに販売が始まらないとき、頼んだ人がすること。商品ごとに違うときだけ、どの商品かを付ける。 */
function ifStopped(found: { ids: string; button: string | null }[]): string | null {
  const isSame = found.every(({ button }) => button === found[0]?.button);
  const of = (ids: string) => (isSame ? '' : `${ids} は`);
  const buttons = found.flatMap(({ ids, button }) => (button ? [`${of(ids)}『${button}』`] : []));
  const waits = found.flatMap(({ ids, button }) =>
    button ? [] : [`${of(ids)}運営の確認が済むまで、お待ちください`],
  );
  const press = `管理画面の『商品』で${[...new Set(buttons)].join('、')}を押してください`;
  return [...new Set(waits), ...(buttons.length > 0 ? [press] : [])].join('。') || null;
}

/** 直す所の一覧と、そのあとにしてもらうこと。中身は、一覧にくわしく書いた分だけで決める。 */
export function readRepairs(repairs: Repair[], most = SHOWN) {
  const groups = new Map<string, { first: Repair; ids: string[] }>();
  for (const one of [...repairs].sort((a, b) => rank(a) - rank(b))) {
    const { product, ...why } = one;
    const key = JSON.stringify(why);
    const group = groups.get(key) ?? { first: one, ids: [] };
    group.ids.push(`\`${product}\``);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const shown = all.slice(0, most);
  const rest = [...new Set(all.slice(most).flatMap(({ ids }) => ids))];
  const fixes = shown.map(({ first }) => first).filter((one) => !isAsk(one));
  return {
    list: [
      ...shown.map(({ ids, first }) => `- ${ids.join('、')}: ${textOf(first)}`),
      ...(rest.length > 0 ? [`- ${rest.join('、')}: 上のあとで、コピーし直すと出ます。`] : []),
    ].join('\n'),
    /** AI が直す所がある。 */
    hasFix: fixes.length > 0,
    /** 頼んだ人にしてもらうことがある。 */
    hasAsk: shown.some(({ first }) => isAsk(first)),
    /** 直っているかを、AI が自分で見て決める所だけ。 */
    isDoubt: fixes.every(({ reason }) => reason === 'may_keep'),
    /** 売っている間に見つかったことだけなら null。 */
    ifStopped: ifStopped(
      shown.flatMap(({ ids, first }) =>
        rank(first) === 0 ? [{ ids: ids.join('、'), button: buttonOf(first) }] : [],
      ),
    ),
  };
}
