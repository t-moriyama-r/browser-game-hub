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
}

/** くわしく書く数。残りは、どの商品かだけを伝える。説明が長いと、読む AI が途中で切ることがある。 */
const SHOWN = 2;
/** 出てこなかった品を書く数。 */
const MAX_ITEMS = 5;

const CALL = `${HUB}.buy('商品の ID') か ${HUB}.gacha('商品の ID')`;
const RECHECK = '「もう一度確認する」を押してください';

/** AI には直せず、頼んだ人にしてもらうこと。見つかったことと、そのまま伝える文。 */
const ASKS: Record<string, [string, string] | undefined> = {
  needs_hint: [
    '自動の確認では、買うと何が変わるのかが分かりませんでした',
    '管理画面の「商品」にある「確認方法」に、次の文を貼ってください。(どこを見れば効果が分かるかを、ゲームに合わせて1行で書く。例: 設定を開くと、背景の一覧に夜空が増えます。買う前はありません)',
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
    `ゲームのページが開くかを確かめ、開かなければ公開し直してから、管理画面の「商品」の${RECHECK}`,
  ],
  unreviewed: ['運営の確認が済むまで、販売を止めています', '運営の確認が済むまで、お待ちください'],
};

const steps = (items: string[]) =>
  repairSteps({
    ...{ label: 'この商品', call: CALL },
    item:
      items.length === 0
        ? null
        : `${items
            .slice(0, MAX_ITEMS)
            .map((id) => `\`${id}\``)
            .join('、')} `,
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

/** 頼んだ人にしてもらうことか。 */
export const isAsk = ({ reason }: Pick<Repair, 'reason'>) => ASKS[reason] !== undefined;

/** ここに書くのは、決まった文、ID、運営が書いた文だけ。ゲームから読んだ文は入れない。 */
function textOf({ reason, items, advice }: Omit<Repair, 'product'>): string {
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

/** 同じわけの商品は、1つにまとめる。 */
export function repairList(repairs: Repair[]): string {
  const groups = new Map<string, { ids: string[]; text: string }>();
  for (const { product, ...why } of [...repairs].sort((a, b) => rank(a) - rank(b))) {
    const key = JSON.stringify(why);
    const group = groups.get(key) ?? { ids: [], text: textOf(why) };
    group.ids.push(`\`${product}\``);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const rest = [...new Set(all.slice(SHOWN).flatMap(({ ids }) => ids))];
  return [
    ...all.slice(0, SHOWN).map(({ ids, text }) => `- ${ids.join('、')}: ${text}`),
    ...(rest.length > 0 ? [`- ${rest.join('、')}: 上のあとで、コピーし直すと出ます。`] : []),
  ].join('\n');
}
