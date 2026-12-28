import type { Moment, Trace } from './runner.ts';

export interface Difference {
  lines: string[];
  /** 絵が変わったところの広さ(0〜1)。 */
  area: number;
}

const MAX_LINES = 10;
const MAX_LENGTH = 120;
/** 升目の色が、これより離れていれば変わったとみなす(0〜255)。 */
const TOLERANCE = 6;

/** 「残り 37 秒」のように、数だけが動く行を同じものとみなす。 */
const shape = (line: string) => line.replace(/\d+([.,:]\d+)*/g, '#');

/**
 * 品がないとき(2回ぶん)と比べて、品があるときだけに見えるもの。
 * 何もしなくても変わる所(時計、乱数、動く絵)は、2回の間で違うので、数えない。
 */
export function difference(without: readonly [Trace, Trace], trace: Trace): Difference {
  const lines = new Set<string>();
  let area = 0;
  trace.moments.forEach((moment, index) => {
    const [first, second] = without.map((base) => base.moments[index] ?? EMPTY) as [Moment, Moment];
    const known = new Set([...first.lines, ...second.lines]);
    const restless = new Set(
      [...known]
        .filter((line) => !(first.lines.includes(line) && second.lines.includes(line)))
        .map(shape),
    );
    const seen = new Set(moment.lines);
    const added = moment.lines.filter((line) => !known.has(line));
    const gone = first.lines.filter((line) => !seen.has(line));
    for (const line of added) if (!restless.has(shape(line))) lines.add(line);
    for (const line of gone) if (!restless.has(shape(line))) lines.add(`(消えた) ${line}`);
    area = Math.max(area, changedArea(first.cells, second.cells, moment.cells));
  });
  return { lines: [...lines].slice(0, MAX_LINES).map((line) => line.slice(0, MAX_LENGTH)), area };
}

const EMPTY: Moment = { lines: [], cells: [] };

function changedArea(first: number[], second: number[], cells: number[]): number {
  if (cells.length === 0 || first.length !== cells.length) return 0;
  const apart = (a = 0, b = 0) => Math.abs(a - b) > TOLERANCE;
  const changed = cells.filter(
    (cell, i) => !apart(first[i], second[i]) && apart(cell, first[i]) && apart(cell, second[i]),
  );
  return changed.length / cells.length;
}

export const isChanged = ({ lines, area }: Difference) => lines.length > 0 || area > 0;
