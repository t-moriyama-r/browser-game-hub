/** 自動の確認で見つかった直す所を、AI に渡す説明に書く。 */
import { checkReasons, isForbidden } from '@game-api/contracts';
import { repairSteps } from './fix.ts';
import { oneLine } from './guide-parts.ts';
import { SDK_GLOBAL as HUB } from './service.ts';

export interface Repair {
  /** 商品の ID。 */
  product: string;
  /** 売れないわけ。ほかに、needs_hint、may_keep、left_open がある。 */
  reason: string;
  /** ガチャで出てこなかった品の ID。 */
  item: string | null;
  /** 運営が書いた、直すところ。 */
  advice: string | null;
}

/** くわしく書く数。残りは、どの商品かだけを伝える。説明が長いと、読む AI が途中で切ることがある。 */
const SHOWN = 2;

const TELL = 'ゲームは変えず、上の文を頼んだ人に伝える';
const CALL = `${HUB}.buy('商品の ID') か ${HUB}.gacha('商品の ID')`;

/** 見つかったことと、直し方。ここに書くのは、決まった文、ID、運営が書いた文だけ。ゲームから読んだ文は入れない。 */
function textOf({ reason, item, advice }: Omit<Repair, 'product'>): [string, string] {
  const steps = repairSteps({ label: 'この商品', call: CALL, item: item && `\`${item}\` ` });
  const written = advice && oneLine(advice).replace(/。$/, '');
  switch (reason) {
    case 'needs_hint':
      return [
        '自動の確認では、買うと何が変わるのかが分かりませんでした',
        'ゲームは変えない。どこを見れば効果が分かるかを1行で書き、「管理画面の『商品』にある『確認方法』に、この文を貼ってください」と頼む。例:「設定を開くと、背景の一覧に夜空が増えます(買う前はありません)」',
      ];
    case 'may_keep':
      return [
        '返金したあとも使えるかもしれません',
        `本当にそうなっているかを、先に確かめる。なっていなければ、何も変えない。なっていれば、${steps.kept_after_refund}`,
      ];
    case 'left_open':
      return [
        '暗号化した有料のファイルの、元のファイルも公開されたままです',
        '名前の終わりが `.lock` ではない元のファイルだけを、公開する場所から外し、ゲームのフォルダの外へ移す。`.lock` のファイルは消さない',
      ];
    case 'page_unreachable':
      return [
        checkReasons.page_unreachable ?? '',
        'ゲームは変えない。公開しているページが開くかを確かめ、開かなければ、公開し直すように頼んだ人に伝える',
      ];
    default: {
      const found = checkReasons[reason] ?? checkReasons.operator;
      const step =
        written ?? steps[reason] ?? (reason === 'operator' ? steps.lost_on_reload : TELL);
      return [
        found,
        isForbidden(reason)
          ? `${step}。商品の名前や中身を変えるなら、管理画面で直すものとして報告に書く`
          : step,
      ];
    }
  }
}

/** 同じわけの商品は、1つにまとめる。 */
export function repairList(repairs: Repair[]): string {
  const groups = new Map<string, { ids: string[]; text: [string, string] }>();
  for (const { product, ...why } of repairs) {
    const key = JSON.stringify(why);
    const group = groups.get(key) ?? { ids: [], text: textOf(why) };
    group.ids.push(`\`${product}\``);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const rest = all.slice(SHOWN).flatMap(({ ids }) => ids);
  return [
    ...all
      .slice(0, SHOWN)
      .map(
        ({ ids, text: [found, step] }) => `- ${ids.join('、')}: ${found}。\n  直し方: ${step}。`,
      ),
    ...(rest.length > 0
      ? [`- ${rest.join('、')}: 上を直してから、もう一度コピーすると出ます。`]
      : []),
  ].join('\n');
}
