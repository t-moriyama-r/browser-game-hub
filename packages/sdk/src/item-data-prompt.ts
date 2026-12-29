import type { ItemData } from '@game-api/contracts';
import { oneLine } from './guide-parts.ts';

/** 攻撃力などの性能を、ゲームのコードから書き出してもらうために AI に貼る文。答えは、管理画面に貼り戻す。 */
export const itemDataPrompt = (
  items: { id: string; name: string; data?: ItemData | undefined }[],
): string => `# 有料のアイテムの性能を書き出す

このゲームのコードを読み、下のアイテムの性能（攻撃力、速さ、増える量など、ゲームが使う値）を JSON で書き出してください。いまは、ゲームのファイルを1つも変えないでください。

${items.map(({ id, name, data }) => `- \`${id}\`: ${oneLine(name)}${data ? `。登録済み \`${JSON.stringify(data).replaceAll('`', '')}\`` : ''}`).join('\n')}

- 答えは、次の形の JSON を1つだけ、コードブロックで返す。前後に説明を付けてもよい。いちばん外側はアイテムの ID、その中が性能の名前と値。

\`\`\`json
{ "${items[0]?.id ?? 'item'}": { "attack": 30, "speed": 1.5 } }
\`\`\`
${items.some(({ data }) => data) ? '\n- 「登録済み」のあるアイテムは、前に値を書き出してある。コードに値がなければ、登録済みの値をそのまま返し、仮の値に替えない。この文の終わりに変え方が書いてあれば、それに従う。' : ''}
- 性能の名前は、コードの中で使っている名前のままにする。使えるのは文字と数字と \`_\` だけで、数字からは始められない。\`max-hp\` のような名前は \`max_hp\` に替える。表示する名前や絵は、性能に入れない。
- 値は、コードに書いてあるものを写す。式で決めているなら、計算した結果を書く。
- 画像や音声、長い文章は入れない。数値と短い言葉だけにする。
- 見た目が変わるだけのアイテムや、ステージを開けるだけのアイテムは、入れない。1つもなければ \`{}\` とだけ返す。
- 強さや効き目のあるアイテムなのに、まだゲームに値がなければ、ほかのアイテムと釣り合う値を仮で決めて入れ、JSON のあとに「仮で決めた値」として ID を挙げる。
`;

/** AI の答えから、品ごとの性能を取り出す。前後に文が付いていてもよい。読めなければ null。 */
export function readItemData(answer: string): Record<string, ItemData> | null {
  const [from, to] = [answer.indexOf('{'), answer.lastIndexOf('}')];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(answer)?.[1];
  for (const text of [fenced, answer.slice(from, to + 1)]) {
    if (!text) continue;
    try {
      const found = JSON.parse(text) as unknown;
      if (isRecord(found) && Object.values(found).every(isRecord))
        return found as Record<string, ItemData>;
    } catch {
      // 次の読み方を試す。
    }
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
