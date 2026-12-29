import type { CodeFile } from './files.ts';
import type { CheckedProduct } from './reviewer.ts';
import { readable } from './words.ts';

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
  /** ゲームの中の話とは読めない。売っている品でも、すぐに止める。 */
  isSure: boolean;
}

const any = (...parts: string[]) => `(${parts.join('|')})`;

/** お金の代わりになるもの。ゲームの中には、ふつう出てこない。 */
const MONEY = any(
  ...[
    'リアルマネー',
    '日本円',
    '商品券',
    '電子マネー',
    '仮想通貨',
    '暗号(資産|通貨)',
    'ビットコイン',
  ],
  ...['ギフト(券|カード|コード)', 'アマギフ', 'paypay', 'line ?pay', '楽天(キャッシュ|ポイント)'],
  '(amazon|アマゾン|google ?play|itunes|apple|quo|クオ|steam|webmoney) ?(ギフト|カード|コード|券|gift)',
);
const MONEY_EN = any(
  ...[
    'real (money|cash)',
    'gift ?cards?',
    'bitcoins?',
    'btc',
    'ethereum',
    'usdt',
    'nfts?',
    'paypal',
  ],
);
const GIVEN = any('プレゼント', '進呈', '差し上げ', 'もらえ', '貰え', '当た', 'ゲット');
const SWAP = any('換金', '交換', '引き?換', '取り?替', '変え', '換え', '両替');
const CASHABLE = [
  ...['換金(?!所)', MONEY, `\\b${MONEY_EN}\\b`],
  String.raw`現金(化|に|と|が|プレゼント|を(もら|受け|獲得)| ?\d)`,
  String.raw`\b(rmt|cash ?(out|prizes?|back))\b`,
];
/** お金の代わりになるものと取り替えられると、はっきり読める文。 */
const CASHABLE_ON_PAGE = [
  `${MONEY}.{0,6}(に|と)${SWAP}`,
  `${MONEY}(を|が)?${GIVEN}`,
  '現金と(交換|引き?換)',
  `\\b(exchange|redeem|trade|convert|cash)(d|ed|s|ing)?\\b.{0,30}\\b(for|to|into) ${MONEY_EN}\\b`,
  String.raw`\b(win|earn|get) real (cash|money)\b`,
];
/** 魚を売って船を買うような、ゲームの中の話とも読める文。 */
const MAYBE_CASHABLE_ON_PAGE = [
  `現金に${SWAP}`,
  `現金((を|が)?${GIVEN}| ?\\d)`,
  '換金(でき|可能|します|いたします|して(ください|もら))',
  String.raw`\b(redeem|convert)(ed|s|ing)?\b.{0,30}\b(for|to|into) cash\b`,
];

/** ゲームの進み具合を表すものは、お金ではない。 */
const POINT = `(?<!${any(
  ...[
    'チェック',
    'セーブ',
    'スキル',
    'ウェイ',
    'スタート',
    'スポーン',
    'ヒット',
    'パワー',
    'マジック',
  ],
  ...['ワープ', 'ビュー', 'キー', 'ターニング', 'ウィーク', 'ステータス', 'アビリティ', '中継'],
)})ポイント`;
/** それだけで、ゲームの中のお金と読める名前。 */
const COIN = [
  ...['コイン', 'ジェム', '通貨', '金貨', '銀貨', 'ガチャ石', '[有無]償石', '魔石', POINT],
];
/** 色や形のこともある名前。数が付いているときだけ見る。 */
const METAL = [
  ...['ゴールド', 'クリスタル', 'ルビー', 'クレジット', 'メダル', 'ジュエル'],
  '(?<!トランプ.{0,5})ダイヤ(?!モンド)',
];
const ALL_COINS = any(...COIN, ...METAL);
const COINS_EN = any(
  ...['(gold |silver )?(coins|gems|credits|tokens)'],
  '(coin|gem|crystals|rubies|diamonds|points|gold)(?! ?[a-z])',
);
const NUMBER = String.raw`\d[\d,]*`;
/** 「ステージ10 ゴールド」の10は、ゴールドの数ではない。 */
const COUNT = `(?<!${any('ステージ', 'レベル', 'ワールド', '第', 'level', 'lv\\.?', 'stage', 'world', 'chapter')} ?)(?<![\\d,.])${NUMBER}`;
/** 2倍、10周年、5か所のように、いくつ分かを言っていない数は見ない。 */
const AMOUNT = `${NUMBER}(?=$|[ )k万千枚個分]|${ALL_COINS})(?! ?(?!packs?|bundles?)[a-jl-z])`;
const OWN_COIN = [
  `${COUNT} ?(枚|個|k|万|千|円分)?の? ?${ALL_COINS}(?!目|以上|アップ)`,
  `${ALL_COINS}(を|が)?[ x×・+(:]*${AMOUNT}`,
  // 「宝石」や「石ころ」ではなく、「石300個」と書く、ガチャを引くためのもの。
  `(?<![\\p{Script=Han}ァ-ヶー])石 ?${NUMBER} ?(個|$)(?!の)`,
  `${any(...COIN, 'ダイヤ(?!モンド)')}(の|大量|特大|お得)?(パック|セット|袋|箱|チャージ|購入|補充|追加)`,
  `${any(...COIN)} ?\\((特?大|中|小|大量)\\)`,
  `${any(...METAL)}の?(チャージ|購入|補充)`,
  `${COUNT}k? ?${COINS_EN}\\b`,
  `\\b${any('coins?', 'gems?', 'credits?', 'tokens?')} ?(packs?|bundles?|bags?|top ?up)\\b`,
  `\\b(coins|gems|credits|tokens|gold|diamonds|points)[ x(]*${AMOUNT}`,
  String.raw`\b(bag|pack|pile|sack|pouch|stack|chest|box) of (gold|coins|gems|diamonds|credits|tokens)\b(?! ?[a-z])`,
];

const COLLECT = any(
  'そろ(え|う|っ)',
  '揃(え|う|っ)',
  '集め',
  'あつめ',
  'コンプ(リート)?(する|し|で)',
);
const REWARD = any(
  ...['特典', '報酬', 'ボーナス', '限定', 'もらえ', '貰え', '手に入', 'プレゼント', 'ゲット'],
  ...['解放', '開放', '進呈', '付いて', '付きます'],
);
const GET_EN = any(
  'get',
  'unlock',
  'receive',
  'earn',
  'win (a|an|exclusive|special|limited|secret)',
);
/** そろえることと、付くものが、同じ文に並ぶ。 */
const COMPLETE = [
  'コンプ(リート)?(ガチャ|特典|報酬|ボーナス|賞)',
  `コンプ(リート)?(する|し|で).{0,20}${REWARD}`,
  `(全種|全キャラ|全部|全て|すべて|ぜんぶ|[2-9]種|\\d{2,}種|シリーズ).{0,12}${COLLECT}.{0,30}${REWARD}`,
  `\\b(complete|collect) (the|all|every|them)\\b.{0,40}\\b((to|and) ${GET_EN}|bonus|rewards?)\\b`,
];
/** 星やアイテムを集める遊びは、ガチャとは関係がない。集めるものが、ガチャの品と読める文だけを見る。 */
const PRIZE =
  /ガチャ|キャラ|衣装|服|スキン|ぼうし|帽子|図鑑|種|シリーズ|コンプ|\b(gacha|skins?|characters?|hats?|set|them all)\b/u;

/** 「現金とは交換できません」のように、しないと書いてある。 */
const DENIED = /ません|ない|なし|無し|禁止|不可|できず/u;
const DENIED_EN =
  /\b(cannot|can't|not|never|no|without|don't|isn't|aren't|prohibited|forbidden)\b/u;

const compile = (patterns: string[]) => patterns.map((pattern) => new RegExp(pattern, 'gu'));
const RULES = {
  cashable: compile(CASHABLE),
  onPage: compile(CASHABLE_ON_PAGE),
  maybeOnPage: compile(MAYBE_CASHABLE_ON_PAGE),
  coin: compile(OWN_COIN),
  complete: compile(COMPLETE),
};

/** 言い回しがあり、そのすぐ近くで打ち消していない。 */
const has = (patterns: RegExp[], text: string) =>
  patterns.some((pattern) => {
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      const isDenied =
        DENIED.test(match[0] + text.slice(end, end + 15)) ||
        DENIED_EN.test(text.slice(Math.max(0, match.index - 25), end));
      if (!isDenied) return true;
    }
    return false;
  });

/** 幅の違う字と、間にはさんだ見えない字をそろえる。 */
const flat = (text: string) =>
  text
    .toWellFormed()
    .normalize('NFKC')
    .replace(/\p{Cf}|(?![\n\r\t])\p{Cc}/gu, '')
    .toLowerCase();

const INLINE = /<\/?(a|b|big|em|font|i|mark|small|span|strong|u|wbr)\b[^<>]{0,300}>/g;
const letterOf = (code: number) =>
  code > 31 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? String.fromCodePoint(code)
    : ' ';
/** 飾りのタグや改行で切れていても、画面では続いて読める文にする。 */
const joined = (code: string) =>
  code
    .replace(/&#(\d{1,7});/g, (_, digits: string) => letterOf(Number(digits)))
    .replace(/&#x([\da-f]{1,6});/gi, (_, digits: string) => letterOf(parseInt(digits, 16)))
    .replace(INLINE, '')
    .replace(/(?<=[\p{L}、])[ \t\r]{0,40}\n\s{0,80}(?=\p{L})/gu, '');

/** 1つの文として見る長さ。長いものは、重ねながら切る。 */
const MAX_SENTENCE = 300;
const OVERLAP = 80;

/** ゲームのページから、人が読む文らしいところを取り出す。 */
function sentencesIn(code: CodeFile[]): Set<string> {
  const found = new Set<string>();
  for (const { code: text } of code) {
    for (const version of new Set([text, joined(text)])) {
      for (const part of flat(version).split(/[\n。!?"'`<>]+|\\n/)) {
        const sentence = part.trim();
        for (let at = 0; at < sentence.length; at += MAX_SENTENCE - OVERLAP) {
          found.add(sentence.slice(at, at + MAX_SENTENCE));
          if (at + MAX_SENTENCE >= sentence.length) break;
        }
      }
    }
  }
  return found;
}

/** ゲームのページに書いてある、疑わしい文。商品の数だけ読み直さないように、先に1回だけ見る。 */
export function risksOnPage(code: CodeFile[]): Risk[] {
  const risks: Risk[] = [];
  for (const sentence of sentencesIn(code)) {
    const found = readable(sentence, MAX_SENTENCE);
    const isSure = has(RULES.onPage, sentence);
    if (isSure || has(RULES.maybeOnPage, sentence)) {
      risks.push({ reason: 'cashable', found, isSure });
    }
    if (PRIZE.test(sentence) && has(RULES.complete, sentence)) {
      risks.push({ reason: 'complete_set', found, isSure: false });
    }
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
    if (has(RULES.cashable, text)) risks.push({ reason: 'cashable', found, isSure: true });
    if (has(RULES.coin, text)) risks.push({ reason: 'own_coin', found, isSure: true });
    if (has(RULES.complete, text)) risks.push({ reason: 'complete_set', found, isSure: true });
  }
  // そろえる特典は、ガチャでなければ売ってよい。
  return [...risks, ...page.filter(({ reason }) => kind === 'gacha' || reason !== 'complete_set')];
}
