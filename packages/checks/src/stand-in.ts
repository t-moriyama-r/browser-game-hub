import type { OpenFile } from './locked.ts';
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
      // 鍵は渡さない。いま持っている品の ID を添えて頼み、開いた中身をサーバーから受け取る。
      open: async (file: string) => {
        if (own.length === 0) return null;
        const url = new URL(file, document.baseURI);
        url.hash = '';
        url.search += `${url.search ? '&' : '?'}${log}=${own.map(({ id }) => id).join()}`;
        const response = await fetch(url.href);
        if (response.status === 204) return null;
        if (response.ok) return response;
        const code = response.status === 422 ? 'locked_file' : 'not_found';
        throw Object.assign(new Error(`${file} could not be opened: ${code}`), { code });
      },
      // 戻すボタンを押さなくても、開き直せば使えるかを見たい。画面を開いたまま、戻らないことにする。
      restore: () => new Promise(() => {}),
    },
  });
}

/**
 * 代役の open が頼んできた通信なら、元の住所と、持っている品の ID。log は、standInScript に渡したもの。
 * ID はゲームが書き換えられるので、trial で持てる品だけに絞る。
 */
export function openingIn(
  asked: string,
  log: string,
  { owned, buys }: Pick<Trial, 'owned' | 'buys'>,
): { url: string; owned: string[] } | null {
  const mark = `${log}=`;
  const at = asked.lastIndexOf(mark);
  if (at < 1) return null;
  const mine = [...owned, ...(buys?.gives ?? [])].map(({ id }) => id);
  const named = asked.slice(at + mark.length).split(',');
  return { url: asked.slice(0, at - 1), owned: named.filter((id) => mine.includes(id)) };
}

/** 代役の open への返事。番号の意味は、代役が決めている。 */
export const openedReply = (opened: Awaited<ReturnType<OpenFile>>) => {
  if (opened === null) return { status: 404 };
  if (opened === 'not_owned') return { status: 204 };
  return opened === 'broken' ? { status: 422 } : { status: 200, file: opened };
};

/** log は、呼ばれた商品を書いておく変数の名前。ゲームが先回りして書けないように、毎回変える。 */
export const standInScript = (
  name: string,
  log: string,
  { owned, buys }: Pick<Trial, 'owned' | 'buys'>,
): string =>
  `(${standIn.toString()})(${[name, log, { owned, buys }].map((v) => JSON.stringify(v)).join(',')});`;
