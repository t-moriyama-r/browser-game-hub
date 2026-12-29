import type { Owned, Trial } from './runner.ts';

/**
 * ゲームのページの中で動く、SDK の代役。購入の画面を開かず、買うとすぐに手に入る。
 * 外の変数は使えない。文字にして、本物の SDK の代わりに読み込ませる。
 */
function standIn(name: string, log: string, trial: Pick<Trial, 'owned' | 'buys'>) {
  // 本物と同じように、渡すたびに新しい写しにする。
  const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  const own = copy(trial.owned);
  const called: string[] = [];
  const list = () => Promise.resolve(copy(own));
  const give = (gives: Owned[]) => {
    for (const { id, name: label, count, data } of copy(gives)) {
      const same = own.find((item) => item.id === id);
      if (same) same.count += count;
      else own.push({ id, name: label, count, ...(data && { data }) });
    }
  };
  const purchase = (product: unknown) => {
    called.push(String(product));
    const { buys } = trial;
    if (!buys || buys.product !== product) return [];
    give(buys.gives);
    return buys.gives;
  };
  Object.defineProperty(globalThis, log, { value: called });
  Object.assign(globalThis, {
    [name]: {
      buy: (product: unknown) => Promise.resolve(purchase(product).length > 0),
      gacha: (product: unknown) =>
        Promise.resolve(
          copy(purchase(product)).map(({ id, name: label, data }) => ({
            ...{ id, name: label },
            ...(data && { data }),
          })),
        ),
      items: list,
      // 戻すボタンを押さなくても、開き直せば使えるかを見たい。画面を開いたまま、戻らないことにする。
      restore: () => new Promise(() => {}),
    },
  });
}

/** log は、呼ばれた商品を書いておく変数の名前。ゲームが先回りして書けないように、毎回変える。 */
export const standInScript = (
  name: string,
  log: string,
  { owned, buys }: Pick<Trial, 'owned' | 'buys'>,
): string =>
  `(${standIn.toString()})(${[name, log, { owned, buys }].map((v) => JSON.stringify(v)).join(',')});`;
