/** 商品が1つもないゲームに渡す章。売るものと値段を AI が決め、開発者は最後に画面で見て決める。 */
import { EFFECT_LENGTH, NEW_PRODUCTS, PLAN_DRAWS, PLAN_ID } from '@game-api/contracts/plan';
import { TITLE_LENGTH } from '@game-api/contracts/names';
import { exampleOf, type Chapter } from './guide.ts';
import { SDK_GLOBAL } from './service.ts';

/** 新しく遊べるものの値段。 */
const PLAY_PRICE = 100;

/** 呼び出すコードの見本。ガチャは、違う所だけを書く。 */
export const sampleCalls = [
  exampleOf(
    {
      ...{ kind: 'grant', id: 'night-sky', name: '', currency: 'JPY', price: 0, payable: true },
      grants: [],
    },
    '買い切りを買うボタン。持っている間は「購入済み」にして押せなくする。ほかの商品にも、ID を替えて同じ形で付ける',
  ),
  `// ガチャを引くボタンでは、上の buy の行を、次に替える。「購入済み」にはしない
//   const got = await ${SDK_GLOBAL}.gacha('rocket-colors');
//   for (const { id, name } of got) { /* 引いたアイテムを、演出で見せる */ }`,
];

interface Money {
  minimumAmount: number;
}
/** ガチャ1回の値段。いちばん少ない回数でも、1回の支払いの最低額に届くようにする。 */
const drawPrice = ({ minimumAmount }: Money) => Math.ceil(minimumAmount / PLAN_DRAWS[0]);

/** 値段と、売ってはいけないもの。もう書いてある売る内容を直すだけのときにも渡す。 */
const limits = (money: Money) => {
  const { minimumAmount } = money;
  const single = drawPrice(money);
  const draws = PLAN_DRAWS.map((count) => `${count}回${count * single}円`).join('、');
  return {
    prices: `### 値段

- 買い切りは、見た目を変えるものなら${minimumAmount}円、新しく遊べるものなら${Math.max(PLAY_PRICE, minimumAmount)}円。ほかの値段は付けない。
- ガチャは、1回${single}円。引く回数は、${draws}に決まっている。
- 頼んだ人が値段を決めていたら、それを使う。`,
    banned: `### 売ってはいけないもの

- いま無料でできること。前からあるステージや機能、セーブに鍵をかけない。
- 対戦、順位、記録、協力に影響するもの。強さ、速さ、得点、時間、復活がこれに当たる。
- 難しくしたり、待ち時間や広告を足したりして、買わないと困るようにして売るもの。
- コインや石、使うと減るもの、現金やギフト券と取り替えられるもの、届ける品物。
- 賭けごとや、大人向けのもの。
- ほかの人のキャラクター、名前、絵、音楽を使ったもの。`,
  };
};

export const limitChapter = (money: Money): Chapter => {
  const { prices, banned } = limits(money);
  return { title: '売るものの決まり', body: `${prices}\n\n${banned}` };
};

export const decideChapter = (money: Money): Chapter => {
  const { prices, banned } = limits(money);
  return {
    title: '売るものを決める',
    body: `頼んだ人には聞かず、あなたが決めてください。前に書いた \`${PLAN_ID}\` がゲームにあれば、新しく考えず、そのまま使ってください。

### 決め方

1. ゲームを読み、いま無料でできることをすべて書き出す。
2. 新しく足すものを1つ選ぶ。見た目を変えるもの(キャラクターの色や服、背景、効果、音)、1人で遊ぶ新しいステージやモードの順に考える。
3. 2つ目は、ゲームにはっきり合うものがあるときだけ足す。全部で${NEW_PRODUCTS}つまで。
4. 中身を先に作り、買うと本当に使えるようにする。見た目を変えるものには、元の見た目に戻すボタンも付け、敵や文字の見やすさは変えない。

${prices}

### ガチャにしてよいとき

次の3つがそろうときに、1つだけ。

- キャラクターやカードなど、集めて楽しむものがある。
- 新しい景品を5種類から10種類作れる。どれも見た目だけで、強さは変えない。
- 同じものが2回出ても、持っている数が増えて見える。

割合は、どれも5%以上にし、合計をちょうど100%にする。「はずれ」は入れない。全部そろえた人に特別なものを渡すことは、法律で禁止されている。

${banned}

ゲームが、ほかの人の作品を使っているように見えたら、課金を付けずに、「ほかの人の作品が使われているようなので、売るものを付けていません。自分で考えた名前と絵に替えてから、もう一度コピーして貼ってください」とだけ伝えてください。

### 名前と説明の書き方

- ゲームの画面と同じ言葉で書く。
- 名前は、「夜空の背景」のように、手に入るものが分かる言葉にする。
- 「買うとどうなるか」には、作った中身だけを書く。すぐ見えなければ、見る場所も書く。
- 「今だけ」のように急がせる言葉、割引、前の値段は書かない。`,
  };
};

/** 売る内容の見本。 */
const sampleOf = (money: Money) => ({
  v: 1,
  products: [
    {
      ...{ id: 'night-sky', kind: 'grant', name: '夜空の背景', price: money.minimumAmount },
      effect: '背景が夜空に変わる',
    },
    {
      ...{ id: 'rocket-colors', kind: 'gacha', name: 'ロケットの色ガチャ' },
      price: drawPrice(money),
      effect: 'ロケットの新しい色が1つもらえる',
      prizes: [
        { id: 'gold', name: '金色', percent: 20 },
        { id: 'sky', name: '空色', percent: 80 },
      ],
    },
  ],
});

export const planSample = (
  money: Money,
): string => `<script type="application/json" id="${PLAN_ID}">
${JSON.stringify(sampleOf(money))}
</script>`;

/** 売る内容の書き方の決まり。 */
export const planLimits = `- \`id\` は、英小文字、数字、\`-\`、\`_\` で、どれも違うものにする。
- \`price\` は円で、整数。ガチャは1回の値段。
- \`name\` は${TITLE_LENGTH}文字、\`effect\`(買うとどうなるか)は${EFFECT_LENGTH}文字まで。アドレスや、「.」でつないだ英字は入れない。\`<\` は \`\\u003c\` と書く。`;

export const planChapter = (money: Money): Chapter => ({
  title: '売る内容を書く',
  body: `決めた内容を、\`sdk.js\` の行のすぐ下に、次の形で1つだけ入れます。確認の画面と「お試し」が、ここを読みます。値段と割合を書いてよいのは、ゲームの中でここだけです。ボタンには出さないでください。購入画面に出ます。

\`\`\`html
${planSample(money)}
\`\`\`

- 形の見本なので、決めた内容に書き替える。ガチャがなければ、2つ目は消す。
- 売り始めたら、\`id\` は変えない。下のコードの ID も、これに合わせる。
- 買い切りを買うと、商品と同じ ID のアイテムが付く。ガチャでは、\`prizes\` のものが出る。
${planLimits}
- コードで後から足さず、HTML のファイルそのもの(組み立てる道具を使うなら、元の HTML)に書く。`,
});
