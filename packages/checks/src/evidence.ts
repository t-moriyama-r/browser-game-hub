import type { Moment, Trace } from './runner.ts';

export interface Difference {
  lines: string[];
  /** 絵が変わったところの広さ(0〜1)。 */
  area: number;
  /** 何もしなくても動いていて、比べられなかったところの広さ(0〜1)。 */
  restless: number;
}

/** 同じことを、乱数と時刻だけを変えて2回した記録。 */
export type Pair = readonly [Trace, Trace];

const MAX_LINES = 10;
const MAX_LENGTH = 120;
/** 升目の色が、これより離れていれば変わったとみなす(0〜255)。 */
const TOLERANCE = 6;
/** 動き続ける升のうち、違うものとして偶然そろう割合の上限。升の半分が毎回変わる絵で0.05% ほどなので、余裕を見て決めた。 */
const CHANCE = 0.01;

/** 「残り 37 秒」のように、数だけが動く行を同じものとみなす。 */
const shape = (line: string) => line.replace(/\d+([.,:]\d+)*/g, '#');

/**
 * 品がないときと比べて、品があるときだけに見えるもの。
 * 時計、乱数、動く絵は、何もしなくても変わる。そこで、どちらの側も2回ずつ動かし、
 * ない側どうし、ある側どうしではそろっていて、ないとあるの間だけで違うものを数える。
 */
export function difference(without: Pair, having: Pair): Difference {
  const lines = new Set<string>();
  let [area, restless] = [0, 0];
  having[0].moments.forEach((moment, index) => {
    const at = (trace: Trace) => trace.moments[index] ?? EMPTY;
    const [a, b, d] = [at(without[0]), at(without[1]), at(having[1])];
    for (const line of changedLines([a, b], [moment, d])) lines.add(line);
    const cells = changedCells([a.cells, b.cells], [moment.cells, d.cells]);
    area = Math.max(area, cells.area);
    restless = Math.max(restless, cells.restless);
  });
  return {
    lines: [...lines].slice(0, MAX_LINES).map((line) => line.slice(0, MAX_LENGTH)),
    ...{ area, restless },
  };
}

const EMPTY: Moment = { lines: [], cells: [] };

function changedLines([a, b]: [Moment, Moment], [c, d]: [Moment, Moment]): string[] {
  const inBoth = (one: Moment, other: Moment) => one.lines.filter((l) => other.lines.includes(l));
  const inEither = (one: Moment, other: Moment) => new Set([...one.lines, ...other.lines]);
  // 同じ側の2回で違う行は、品と関係なく動いている。
  const restless = new Set(
    [
      [a, b],
      [c, d],
    ].flatMap(([one = EMPTY, other = EMPTY]) => {
      const both = inBoth(one, other);
      return [...inEither(one, other)].filter((line) => !both.includes(line)).map(shape);
    }),
  );
  const [before, after] = [inEither(a, b), inEither(c, d)];
  const isStill = (line: string) => !restless.has(shape(line));
  return [
    ...inBoth(c, d).filter((line) => !before.has(line) && isStill(line)),
    ...inBoth(a, b)
      .filter((line) => !after.has(line) && isStill(line))
      .map((line) => `(消えた) ${line}`),
  ];
}

type Cells = Moment['cells'];

function changedCells([a, b]: [Cells, Cells], [c, d]: [Cells, Cells]) {
  const total = c.length;
  if (total === 0 || [a, b, d].some((cells) => cells.length !== total)) {
    return { area: 0, restless: 0 };
  }
  let [changed, restless] = [0, 0];
  for (let i = 0; i < total; i += 1) {
    const [w, x, y, z] = [a[i] ?? null, b[i] ?? null, c[i] ?? null, d[i] ?? null];
    if (w === null || x === null || y === null || z === null || isApart(w, x) || isApart(y, z)) {
      restless += 1;
    } else if ([w, x].every((before) => [y, z].every((after) => isApart(before, after)))) {
      changed += 1;
    }
  }
  // 動く所が広いと、偶然そろう升も少しだけ出る。それより広く変わったときだけ、違いとみなす。
  const isMoreThanChance = changed > restless * CHANCE;
  return { area: isMoreThanChance ? changed / total : 0, restless: restless / total };
}

const isApart = (a: number, b: number) => Math.abs(a - b) > TOLERANCE;

/** 続けて撮った何枚かを1つにまとめる。間に変わった升は、比べるのに使えない。 */
export const stillCells = (frames: number[][]): Cells =>
  (frames[0] ?? []).map((first, i) =>
    frames.every((frame) => !isApart(first, frame[i] ?? Infinity)) ? first : null,
  );

export const isChanged = ({ lines, area }: Pick<Difference, 'lines' | 'area'>) =>
  lines.length > 0 || area > 0;
