import type { CodeFile } from './files.ts';
import type { CheckedProduct } from './reviewer.ts';

/** 動いていても、決まりで売れない品のわけ。疑わしければ止め、売ってよいかは人が決める。 */
export const FORBIDDEN_REASONS = [
  /** お金や、お金の代わりになるものと取り替えられる。 */
  'cashable',
  /** ゲームの中だけのお金。使うと減り、残りを預かることになる。 */
  'own_coin',
  /** ガチャの品をそろえると、別の品や特典が付く。 */
  'complete_set',
] as const;
export type ForbiddenReason = (typeof FORBIDDEN_REASONS)[number];

/** 見つけた所。found は、品の名前か、ゲームのページにあった文。 */
export interface Risk {
  reason: ForbiddenReason;
  found: string;
}

const CASHABLE = [
  /換金|現金(化|に|と|が|プレゼント|を(もら|受け|獲得))|商品券|ギフト(券|カード|コード)|アマギフ|amazon ?ギフト|電子マネー/u,
  /ビットコイン|仮想通貨|暗号(資産|通貨)|paypay|line ?pay/u,
  /\b(gift ?cards?|bitcoins?|btc|ethereum|usdt|nfts?|rmt|cash ?(out|prizes?|back)|real money)\b/u,
];
/** 「換金所」のような場面もあるので、ページでは、取り替えられると読める文だけを見る。 */
const CASHABLE_ON_PAGE = [
  /(現金|アマギフ|ギフト(券|カード|コード)|商品券|電子マネー|仮想通貨|ビットコイン)(に|と)(換金|交換|引き?換|取り?替|変え|でき)/u,
  /\b(exchange|redeem|trade|convert|cash)\b[^.]{0,30}\b(for|to|into) (real money|cash|gift ?cards?|bitcoins?)\b/u,
];

const COIN =
  'コイン|ジェム|クレジット|ゴールド|通貨|ダイヤ(?!モンド)|ポイント|クリスタル|ルビー|魔石';
/** 「100 gold swords」のように、別の品の色や形を言っているときは数えない。 */
const COIN_EN =
  '((gold |silver )?(coins?|gems?|credits?|tokens?|crystals?|rubies)|(gold|diamonds|points)(?! [a-z]))';
const NUMBER = String.raw`\d[\d,]*`;
/** 2倍になる、のような品は、お金そのものではない。 */
const NOT_TIMES = String.raw`(?![\d,.]*(倍|%|パーセント|アップ))`;
/** コインの絵の帽子は売ってよいので、名前にあるだけでは止めない。いくつ分や、まとめ売りの書き方だけを見る。 */
const OWN_COIN = [
  new RegExp(`${NUMBER} ?(枚|個|k|万|千)?の? ?(${COIN})(?!目|以上|アップ)`, 'u'),
  new RegExp(`(${COIN})[ x×・+]*${NUMBER}${NOT_TIMES}`, 'u'),
  new RegExp(`(${COIN})の?(パック|セット|袋|箱|チャージ|購入|補充|追加)`, 'u'),
  new RegExp(`${NUMBER}k? ?${COIN_EN}\\b`, 'u'),
  new RegExp(`\\b${COIN_EN} ?(packs?|bundles?|x ?${NUMBER}|bags?|top ?up)\\b`, 'u'),
];

const COLLECT = 'そろえ|揃え|そろう|揃う|集め|コンプ(リート)?(する|し|で)';
const REWARD =
  '特典|報酬|ボーナス|限定|もらえ|貰え|手に入|プレゼント|ゲット|解放|開放|進呈|付いて|付きます';
/** そろえることと、付くものが、同じ文に並ぶ。 */
const COMPLETE = [
  /コンプ(リート)?(ガチャ|特典|報酬|ボーナス|賞)/u,
  new RegExp(`コンプ(リート)?(する|し|で).{0,20}(${REWARD})`, 'u'),
  new RegExp(
    `(全種|全部|全て|すべて|ぜんぶ|[2-9]種|\\d{2,}種|シリーズ)[^。]{0,12}(${COLLECT}).{0,30}(${REWARD})`,
    'u',
  ),
  /\b(complete|collect) (the|all|every)\b.{0,40}\b(to (get|unlock|receive|win|earn)|bonus|rewards?|and (get|unlock|receive|win|earn))\b/u,
];
/** 星やかけらを集める遊びは、ガチャとは関係がない。集めるものが、ガチャの品と読める文だけを見る。 */
const PRIZE =
  /ガチャ|アイテム|品|キャラ|カード|衣装|服|スキン|ぼうし|帽子|図鑑|種|シリーズ|コンプ|\b(gacha|items?|cards?|skins?|characters?|set)\b/u;

/** 1つの文の長さの上限。長いものは、文ではなくコードや絵。 */
const MAX_SENTENCE = 300;

const flat = (text: string) => text.normalize('NFKC').toLowerCase();
const has = (patterns: RegExp[], text: string) => patterns.some((pattern) => pattern.test(text));

/** ゲームのページから、人が読む文らしいところを取り出す。 */
function sentencesIn(code: CodeFile[]): Set<string> {
  const found = new Set<string>();
  for (const file of code) {
    for (const part of flat(file.code).split(/[\n。"'`<>]+|\\n/)) {
      const sentence = part.trim();
      if (sentence.length > 1 && sentence.length <= MAX_SENTENCE) found.add(sentence);
    }
  }
  return found;
}

/** ゲームのページに書いてある、疑わしい文。商品の数だけ読み直さないように、先に1回だけ見る。 */
export function risksOnPage(code: CodeFile[]): Risk[] {
  const risks: Risk[] = [];
  for (const found of sentencesIn(code)) {
    if (has(CASHABLE_ON_PAGE, found)) risks.push({ reason: 'cashable', found });
    if (PRIZE.test(found) && has(COMPLETE, found)) risks.push({ reason: 'complete_set', found });
  }
  return risks;
}

/**
 * 名前と、ゲームのページに書いてある文から、売れないかもしれない品を見つける。
 * 言い回しを変えれば抜けられるので、AI の判断と、遊ぶ人からの通報に重ねて使う。
 */
export function risksOf(
  { name, kind, items }: Pick<CheckedProduct, 'name' | 'kind' | 'items'>,
  page: Risk[],
): Risk[] {
  const risks: Risk[] = [];
  const names = [
    name,
    ...items.map((item) => (item.count > 1 ? `${item.name} x${item.count}` : item.name)),
  ];
  for (const found of new Set(names)) {
    const text = flat(found);
    if (has(CASHABLE, text)) risks.push({ reason: 'cashable', found });
    if (has(OWN_COIN, text)) risks.push({ reason: 'own_coin', found });
    if (has(COMPLETE, text)) risks.push({ reason: 'complete_set', found });
  }
  // そろえる特典は、ガチャでなければ売ってよい。
  return [...risks, ...page.filter(({ reason }) => kind === 'gacha' || reason !== 'complete_set')];
}
