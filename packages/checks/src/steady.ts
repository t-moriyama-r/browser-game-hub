/**
 * 乱数と、開いた時刻をそろえる。同じ seed で開いた2つの違いは、品のあるなしだけになる。
 * ゲームのページの中で、ほかのどのスクリプトよりも先に動かす。外の変数は使えない。
 */
function steady(seed: number, now: number) {
  let state = seed;
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const Real = Date;
  const gap = now - Real.now();
  const shifted = () => Real.now() + gap;
  globalThis.Date = new Proxy(Real, {
    apply: () => new Real(shifted()).toString(),
    construct: (_, args: [], target) =>
      Reflect.construct(Real, args.length === 0 ? [shifted()] : args, target) as Date,
    get: (real, key, receiver) =>
      key === 'now' ? shifted : (Reflect.get(real, key, receiver) as unknown),
  });
}

export const steadyScript = (seed: number, now: number): string =>
  `(${steady.toString()})(${seed},${now});`;
