import type { Shot } from './runner.ts';

/** ゲームを開いた場面。買う前、買った直後、持ったまま開き直したあと、返金したあと。 */
export const SCENES = ['before', 'bought', 'reopened', 'returned'] as const;
export type Scene = (typeof SCENES)[number];

/** 確かめている間に見えた画面。item は、ガチャなら出した景品の ID で、買う前の画面では null。 */
export interface Picture extends Shot {
  product: string;
  item: string | null;
  scene: Scene;
}

/** 撮れた画面を、撮れた順に受け取る。途中で落ちても、そこまでの分は届いている。 */
export type Camera = (picture: Picture) => void;

/** 1枚の大きさの上限。画面の大きさの写真なら、どれもこれより小さい。 */
export const MAX_JPEG = 500_000;

/** 受け取ったものが写真か。確かめる側の機械が壊れていても、ほかのものを残さない。 */
export const isJpeg = (body: Uint8Array): boolean =>
  body.byteLength <= MAX_JPEG && [0xff, 0xd8, 0xff].every((byte, i) => body[i] === byte);

/** 1つの場面で持っておく枚数と、全部で持っておく大きさ。景品の多いガチャでも、メモリーを使い切らないため。 */
const PER_SCENE = 5;
const MAX_HELD = 48_000_000;

const sceneOf = ({ product, item, scene }: Picture) => JSON.stringify([product, item, scene]);

/** 届いた写真を、あとで選ぶまで持っておく。多すぎる分は、最初、最後、押せなかった操作より先に捨てる。 */
export function collectPictures() {
  const scenes = new Map<string, Picture[]>();
  let held = 0;
  let limit = PER_SCENE;
  const trim = (own: Picture[]) => {
    while (own.length > limit) {
      const middle = own.slice(1, -1);
      const extra = middle.findLast(({ isMissed }) => !isMissed) ?? middle.at(-1);
      if (!extra) return;
      own.splice(own.indexOf(extra), 1);
      held -= extra.jpeg.byteLength;
    }
  };
  return {
    add: (picture: Picture): void => {
      if (!isJpeg(picture.jpeg)) return;
      const own = scenes.get(sceneOf(picture)) ?? [];
      scenes.set(sceneOf(picture), own);
      own.push(picture);
      held += picture.jpeg.byteLength;
      trim(own);
      if (held <= MAX_HELD || limit === 2) return;
      limit = 2;
      for (const some of scenes.values()) trim(some);
    },
    all: (): Picture[] => [...scenes.values()].flat(),
  };
}

/**
 * 残す画面を max 枚まで選び、見る順に並べる。
 * 各場面の最初、最後、押せなかった操作の順に先に取る。first の品の画面を、ほかの品より先に残す。
 */
export function choosePictures(
  pictures: Picture[],
  { max, first = [] }: { max: number; first?: string[] },
): Picture[] {
  const scenes = new Map<string, Picture[]>();
  for (const one of pictures) {
    const key = sceneOf(one);
    scenes.set(key, [...(scenes.get(key) ?? []), one]);
  }
  const rank = (one: Picture): number => {
    const own = scenes.get(sceneOf(one)) ?? [];
    if (one === own[0]) return 0;
    if (one === own.at(-1)) return 1;
    return one.isMissed ? 2 : 3;
  };
  // まとめて開ける商品の画面には、開ける品ではなく商品の ID が付く。そのときは、どれも同じに扱う。
  const isPicked = pictures.some(({ item }) => item !== null && first.includes(item));
  const isOther = ({ item }: Picture) => item !== null && isPicked && !first.includes(item);
  const chosen = new Set(
    pictures
      .map((picture) => ({ picture, rank: rank(picture), isOther: isOther(picture) }))
      .sort((a, b) => Number(a.isOther) - Number(b.isOther) || a.rank - b.rank)
      .slice(0, max)
      .map(({ picture }) => picture),
  );
  const order = ({ item, scene, step }: Picture) =>
    [item === null ? 0 : 1, SCENES.indexOf(scene), step] as const;
  return [...chosen].sort((a, b) => {
    const [one, other] = [order(a), order(b)];
    return (
      one[0] - other[0] ||
      (a.item ?? '').localeCompare(b.item ?? '') ||
      one[1] - other[1] ||
      one[2] - other[2]
    );
  });
}
