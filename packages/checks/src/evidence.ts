import type { Moment, Trace } from './runner.ts';
import { readable } from './words.ts';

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
const NUMBER = /\d+([.,:]\d+)*/g;
const shape = (line: string) => line.replace(NUMBER, '#');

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
    lines: [...lines].slice(0, MAX_LINES).map((line) => readable(line, MAX_LENGTH)),
    ...{ area, restless },
  };
}

/**
 * 前に「動く」と確かめたときと、同じ文が出ているか。1行もそろわなければ、失敗の文かもしれない。
 * 前に文の違いがなければ、比べられないので true。
 */
export function isAsBefore(now: string[], before: string[]): boolean {
  const added = (lines: string[]) => lines.filter((line) => !line.startsWith(GONE)).map(shape);
  const known = added(before);
  return known.length === 0 || added(now).some((line) => known.includes(line));
}

type Moments = [Moment, Moment];
const EMPTY: Moment = { lines: [], cells: [] };
const NOTHING: Moments = [EMPTY, EMPTY];
/** 品があると消える行につける印。 */
const GONE = '(消えた) ';

function changedLines([a, b]: Moments, [c, d]: Moments): string[] {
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
      .map((line) => `${GONE}${line}`),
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

/** 絵の変わったところのうち、これだけ残っていれば、そのままとみなす。 */
const ALL = 0.9;
const SOME = 0.5;
/** 画面のこれだけより狭い絵の違いは、数字が変わっただけかもしれない。 */
const SMALL = 0.02;
/** そろわない増え方では、品があると、ないときのこれだけ倍になる数だけを見る。ばらつきや時計を、効き目と間違えない。 */
const CLEAR = 4;
/** 取り上げる前の増え方の、これだけより減っていたら、品は外れている。CLEAR 倍の中ほど。 */
const STEADY = 0.5;

type Seen = Record<'without' | 'having' | 'takenBack' | 'replayed', Pair>;

/**
 * 品があるときだけに見えたものが、取り上げたあとも見えるか。
 * all は、どの操作のあとでも、持っているときと同じに見えること。販売を止めるので、はっきりしたときだけにする。
 * some は、残っているが、遊んだ記録が残っているだけかもしれないこと。
 * replayed は、1度も買わずに同じ回数だけ開いて遊んだ記録。個数や最高点のように、そこでも変わるものは、
 * 数そのものではなく、1回の操作での増え方を比べる。
 */
export function remains(seen: Seen): 'none' | 'some' | 'all' {
  const grows = keepsGrowing(seen);
  const kept = keptFor(seen, grows === false);
  return kept === 'none' && grows ? 'some' : kept;
}

/** 同じ側の2回でそろった違いだけから決める。isBack は、数の増え方が、持っていたときから落ちていたか。 */
function keptFor(
  { without, having, takenBack, replayed }: Seen,
  isBack: boolean,
): 'none' | 'some' | 'all' {
  const momentsOf = ([one, other]: Pair) =>
    one.moments.map((_, i): Moments => [one.moments[i] ?? EMPTY, other.moments[i] ?? EMPTY]);
  const [before, owned, after, plain] = [
    momentsOf(without),
    momentsOf(having),
    momentsOf(takenBack),
    momentsOf(replayed),
  ];
  const isProgress = progressIn(before, plain);
  let moves = false;
  /** 数の増え方の違い。clocks は時計のずれかもしれず、残っていても、それだけでは止めない。 */
  const [clear, clocks] = [new Set<string>(), new Set<string>()];
  const steps = owned.map((own, i) => {
    const base = before[i] ?? NOTHING;
    const back = after[i] ?? NOTHING;
    const again = plain[i] ?? NOTHING;
    const had = changedLines(base, own);
    const gains = [...new Set(had.filter(isProgress).map((line) => shape(bare(line))))].flatMap(
      (form) => {
        const gainOf = (moments: Moments[]) => gainIn(form, moments[i - 1], moments[i]);
        const [normal, better] = [gainOf(before), gainOf(owned)];
        // 操作しなくても進む時計と間違えないように、品がなくても操作で増える数だけを見る。
        if (!normal || !better || better === normal || !/[1-9]/.test(normal)) return [];
        if (gainOf(plain) !== normal) return [];
        const line = `${form} ${better}`;
        (isLikeClock(normal, better) ? clocks : clear).add(line);
        return [{ line, isKept: gainOf(after) === better }];
      },
    );
    const cells = keptCells(base, own, back, again);
    moves ||= cells.moves;
    const isOther = (line: string) => !isProgress(line);
    return {
      had: [...had.filter(isOther), ...gains.map(({ line }) => line)],
      kept: [
        ...changedLines(base, back).filter(isOther),
        ...gains.filter(({ isKept }) => isKept).map(({ line }) => line),
      ],
      cells,
      total: own[0].cells.length,
    };
  });
  const everHad = new Set(steps.flatMap(({ had }) => had));
  const keptLines = new Set(steps.flatMap(({ kept }) => kept).filter((line) => everHad.has(line)));
  // 持っているときより先に見えるなら、いま使えるのではなく、前に使った記録が出ている。
  const isSame = steps.every(
    ({ had, kept }) =>
      had.every((line) => kept.includes(line)) &&
      kept.every((line) => !everHad.has(line) || had.includes(line)),
  );
  const sumOf = (key: 'changed' | 'kept' | 'progress') =>
    steps.reduce((sum, { cells }) => sum + cells[key], 0);
  const [changed, progress] = [sumOf('changed'), sumOf('progress')];
  const keptShare = changed > 0 ? sumOf('kept') / changed : 0;
  // 遊ぶだけで変わる数が混ざった絵は、たまたま同じ形の数字が残っただけかもしれない。
  const isSmall = steps.every(({ cells, total }) => cells.changed <= total * SMALL);
  const isBlurred = (moves && isSmall) || progress > (changed + progress) * (1 - ALL);
  const picture = keptShare >= ALL ? 'all' : keptShare >= SOME ? 'some' : 'none';
  if (everHad.size === 0) {
    if (!isBlurred) return picture;
    // 桁が増えて、数字のうしろの字が同じ場所に来ただけでも、狭い絵は残ったように見える。
    return picture === 'none' || (isBack && isSmall) ? 'none' : 'some';
  }
  const shown = [...keptLines].filter((line) => !line.startsWith(GONE));
  const isShown =
    shown.some((line) => clear.has(line) || !clocks.has(line)) ||
    (shown.length > 0 && picture === 'all' && !isBlurred);
  const agrees = changed === 0 || isBlurred || picture === 'all';
  if (isSame && isShown && agrees) return 'all';
  return keptLines.size > 0 || (picture !== 'none' && !isBlurred) ? 'some' : 'none';
}

const bare = (line: string) => (line.startsWith(GONE) ? line.slice(GONE.length) : line);

/**
 * 増え方がばらつく、段階で変わる、放っておいても増える数が、取り上げたあとも、品があるときのように増えるか。
 * 2回の記録がそろわないので、乱数の並びが同じ記録どうしを比べ、どの操作でも、2回とも残っているときだけにする。
 * 遊んだ分だけ段階が上がるゲームでは、正しくても、買ったことのない人より速く増える。
 * そこで、買わないときより多いだけでなく、取り上げる直前の回までの伸び方が続いているかも見る。
 * 品の効き目がはっきり出る数が1つもなければ、null。
 */
function keepsGrowing({ without, having, takenBack, replayed }: Seen): boolean | null {
  /** 行の形と、その中の何番目の数か。品の効き目がはっきり出た数だけを入れる。 */
  const kept = new Map<string, boolean>();
  having[0].moments.forEach((_, i) => {
    const growthsOf = (records: (Moment[] | undefined)[]) =>
      records.map((moments) => growthsIn(moments?.[i - 1], moments?.[i]));
    const movesOf = (pair: Pair) => growthsOf(pair.map(({ moments }) => moments));
    const [plain, again, owned] = [movesOf(without), movesOf(replayed), movesOf(having)];
    const [held, after] = [
      growthsOf(takenBack.map(({ previous }) => previous)),
      movesOf(takenBack),
    ];
    for (const [form, numbers] of owned[0] ?? []) {
      numbers.forEach((_, n) => {
        // 記録が欠けていれば NaN になり、どの比べ方でも「違う」になる。
        const at = (growths: typeof owned, side: number) => growths[side]?.get(form)?.[n] ?? NaN;
        const usual = [0, 1].map((side) => [at(plain, side), at(again, side)]);
        const isClear = usual.every(
          (gains, side) => Math.min(...gains) > 0 && at(owned, side) >= Math.max(...gains) * CLEAR,
        );
        if (!isClear) return;
        const most = Math.max(...usual.flat());
        const later = [0, 1].map((side) => at(after, side));
        const latest = [0, 1].map((side) => at(held, side));
        // 行が見えなくなっただけでは、増え方が戻ったとは言えない。
        if ([...later, ...latest].some(Number.isNaN)) return;
        // 持っている間に伸びたゲームなら、使えるままのときは、次もそれだけ伸びるはず。
        // 片方だけの伸びは、乱数のかたよりかもしれないので、小さいほうを使う。
        const growth = Math.max(1, Math.min(...latest.map((last, i) => last / at(owned, i))));
        const isKept = later.every(
          (now, side) => now > most && now >= (latest[side] ?? NaN) * growth * STEADY,
        );
        const key = `${form} ${n}`;
        kept.set(key, isKept && (kept.get(key) ?? true));
      });
    }
  });
  return kept.size === 0 ? null : [...kept.values()].includes(true);
}

/** 1つの操作で、行の中の数がいくつ増えたか。行は形で見分け、同じ形の行が2つあれば入れない。 */
function growthsIn(from: Moment | undefined, to: Moment | undefined): Map<string, number[]> {
  const numbersIn = (moment: Moment | undefined) => {
    const found = new Map<string, number[] | null>();
    for (const line of moment?.lines ?? []) {
      const numbers = [...line.matchAll(NUMBER)].map(([text]) => Number(text.replaceAll(',', '')));
      const form = shape(line);
      found.set(form, found.has(form) ? null : numbers);
    }
    return found;
  };
  const [starts, ends] = [numbersIn(from), numbersIn(to)];
  return new Map(
    [...ends].flatMap(([form, end]) => {
      const start = starts.get(form);
      return start && end ? [[form, end.map((value, i) => value - (start[i] ?? NaN))]] : [];
    }),
  );
}

/** 2回の記録でそろった増え方。そろわなければ null。 */
function gainIn(form: string, from: Moments | undefined, to: Moments | undefined): string | null {
  const [one, other] = ([0, 1] as const).map((side) =>
    growthsIn(from?.[side], to?.[side]).get(form)?.join(' '),
  );
  return one && one === other && !one.includes('NaN') ? `+${one}` : null;
}

/** 時計は、同じ操作の間でも、込み合い方で1だけ多く進むことがある。増え方の違いが、どの数でも1までか。 */
function isLikeClock(normal: string, better: string): boolean {
  const [one, other] = [normal, better].map((gain) => gain.slice(1).split(' ').map(Number));
  return (one ?? []).every((value, i) => Math.abs(value - (other?.[i] ?? NaN)) <= 1);
}

/** 買わずに遊び続けるだけで、出たり消えたりする行か。「きのこ 4本」のような数は、どの数でも同じとみなす。 */
function progressIn(before: Moments[], replayed: Moments[]): (line: string) => boolean {
  const shapes = (moments: Moments[]) =>
    moments.map((pair) => new Set(pair.flatMap(({ lines }) => lines)));
  const [first, later] = [shapes(before), shapes(replayed)];
  const moving = new Set(
    later.flatMap((lines, i) => {
      const seen = first[i] ?? new Set<string>();
      return [
        ...[...lines].filter((line) => !seen.has(line)),
        ...[...seen].filter((line) => !lines.has(line)),
      ].map(shape);
    }),
  );
  return (line) => moving.has(shape(bare(line)));
}

/** 品があると変わる升の数と、そのうち、取り上げたあとも同じに見える升の数。遊び続けるだけで変わる升は、progress に分ける。 */
function keptCells([a, b]: Moments, [c, d]: Moments, [e, f]: Moments, [g, h]: Moments) {
  const { area } = changedCells([a.cells, b.cells], [c.cells, d.cells]);
  let [changed, kept, progress] = [0, 0, 0];
  const moves = isMoving([a, b], [g, h]);
  if (area === 0) return { changed, kept, progress, moves };
  for (let i = 0; i < c.cells.length; i += 1) {
    const at = [a, b, c, d].map(({ cells }) => cells[i] ?? null);
    const [w = null, x = null, y = null, z = null] = at;
    if (w === null || x === null || y === null || z === null || isApart(w, x) || isApart(y, z)) {
      continue;
    }
    if (![w, x].every((before) => [y, z].every((after) => isApart(before, after)))) continue;
    const isProgress = [g, h].some(({ cells }) => {
      const now = cells[i] ?? null;
      return now === null || isApart(now, w) || isApart(now, x);
    });
    if (isProgress) {
      progress += 1;
      continue;
    }
    changed += 1;
    const isKept = [e, f].every(({ cells }) => {
      const now = cells[i] ?? null;
      return now !== null && !isApart(now, y) && !isApart(now, z);
    });
    if (isKept) kept += 1;
  }
  return { changed, kept, progress, moves };
}

/** 買わずに遊び続けるだけで、絵のどこかが変わるか。 */
const isMoving = ([a, b]: Moments, later: Moments) =>
  a.cells.some((cell, i) => {
    const other = b.cells[i] ?? null;
    if (cell === null || other === null || isApart(cell, other)) return false;
    return later.every(({ cells }) => isApart(cells[i] ?? cell, cell));
  });

/** 続けて撮った何枚かを1つにまとめる。間に変わった升は、比べるのに使えない。 */
export const stillCells = (frames: number[][]): Cells =>
  (frames[0] ?? []).map((first, i) =>
    frames.every((frame) => !isApart(first, frame[i] ?? Infinity)) ? first : null,
  );

export const isChanged = ({ lines, area }: Pick<Difference, 'lines' | 'area'>) =>
  lines.length > 0 || area > 0;
