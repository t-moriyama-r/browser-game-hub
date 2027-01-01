import type { ProductView, TrialView } from '@game-api/contracts';
import type { Words } from '@game-api/contracts/language';
import {
  freshProblem,
  PLAN_ID,
  PLAN_PROBLEMS,
  planView,
  readPlan,
  type PlanProblem,
} from '@game-api/contracts/plan';
import { sendWhenFree } from './busy.ts';
import { SdkError } from './protocol.ts';
import type { GameSdk, GameWindow } from './index.ts';
import type { ItemWithData } from './wallet.ts';

/** ゲームを開くアドレスの最後に付ける、お試しの合い鍵の名前。 */
export const TRIAL_PARAM = 'tameshi';
const SHAPE = /^[0-9A-Za-z]{22}$/;

export type TrialOutcome = 'buy' | 'cancel' | 'fail';

/** お試しで、商品ごとに見届けたこと。 */
interface Seen {
  bought: boolean;
  canceled: boolean;
  failed: boolean;
  /** 買ったあとにページを開き直しても、items() で戻った。 */
  shownAfterReload: boolean;
}
export interface TrialReport {
  /** 全部の商品で、全部を見届けた。 */
  done: boolean;
  products: Record<string, Seen>;
  restoreCalled: boolean;
  /** 買うときと戻すときに、いつも、押された処理の中で呼ばれた。 */
  calledOnClick: boolean;
  /** 全部を見届けたあとに返金し、ページを開き直して、持ち物が空になったのを取りに来た。 */
  goneAfterRefund: boolean;
  /** 次にすること。全部済んでいれば null。 */
  next: string | null;
}

/** お試しのときだけある、組み込む AI が使う呼び出し。 */
export interface TrialControl {
  /** 次の購入で、画面を出さずに、この結果にする。 */
  next(outcome: TrialOutcome): void;
  /** 持ち物をすべて、返金されたことにする。 */
  refund(): void;
  /** 持ち物と、見届けたことを、始めに戻す。 */
  reset(): void;
  report(): TrialReport;
}

interface Saved {
  /** ページを開いた回数。 */
  visits: number;
  items: { id: string; name: string; count: number; visit: number }[];
  products: Record<string, Seen>;
  restoreCalled: boolean;
  calledOffClick: boolean;
  /** ほかを全部見届けたあとで返金したときの、visits。返金の続きを見ていなければ null。 */
  refundedAt: number | null;
  goneAfterRefund: boolean;
}

const blank = (): Saved => ({
  ...{ visits: 0, items: [], products: {}, restoreCalled: false, calledOffClick: false },
  ...{ refundedAt: null, goneAfterRefund: false },
});
const unseen = (): Seen => ({
  ...{ bought: false, canceled: false, failed: false, shownAfterReload: false },
});

const TEXT = {
  banner: { ja: 'お試し・お金は動きません', en: 'Trial. No money moves' },
  refund: { ja: '返金されたことにする', en: 'Pretend it was refunded' },
  reset: { ja: 'はじめから', en: 'Start over' },
  buy: { ja: '買う', en: 'Buy' },
  cancel: { ja: 'やめる', en: 'Cancel' },
  fail: { ja: '失敗させる', en: 'Make it fail' },
  bought: { ja: '買えました', en: 'Purchased' },
  back: { ja: 'ゲームに戻る', en: 'Back to the game' },
  failed: { ja: 'お試しで失敗させました', en: 'Failed on purpose, in the trial' },
  open: { ja: '別の購入の確認中です', en: 'Another purchase is already open' },
  locked: {
    ja: 'お試しでは、守ったファイルの中身は出ません。本物のテスト購入で確かめてください',
    en: 'Locked files do not open in the trial. Check them with a real test purchase',
  },
} satisfies Record<string, Words>;

/** アドレスに付いた合い鍵。形が違えば、通信もしない。 */
export function trialKeyOf({ location }: Pick<GameWindow, 'location'>): string | null {
  const key = new URLSearchParams(location.search).get(TRIAL_PARAM) ?? '';
  return SHAPE.test(key) ? key : null;
}

export interface TrialContent extends TrialView {
  /** ページに書いた「売る内容」を使えないわけ。 */
  problem?: PlanProblem;
}

/** お試しにしてよいときだけ、中身を返す。まだ登録していない商品は、ページの「売る内容」から足す。 */
export async function loadTrial(
  key: string,
  {
    serviceOrigin,
    gameId,
    window,
    fetch,
    waiting,
  }: TrialPlace & { serviceOrigin: string; waiting: Parameters<typeof sendWhenFree>[1] },
): Promise<TrialContent | null> {
  const send = () => fetch(`${serviceOrigin}/ai/t/${key}.json`);
  const response = await sendWhenFree(() => send().catch(send), waiting);
  if (!response.ok) return null;
  const view = (await response.json()) as TrialView;
  const isPublished = view.sites.includes(window.location.origin);
  if (view.game !== gameId || isPublished) return null;
  return { ...view, ...withPlan(view, await planText(window.document)) };
}

/** 売る内容は sdk.js の行の下に書くので、途中までの文を読まないように、ページが読み込まれるまで待つ。 */
async function planText(document: Document): Promise<string | null> {
  while (document.readyState === 'loading')
    await new Promise((done) =>
      document.addEventListener('readystatechange', done, { once: true }),
    );
  return document.getElementById(PLAN_ID)?.textContent ?? null;
}

function withPlan(
  { products, stopped }: TrialView,
  text: string | null,
): Pick<TrialContent, 'products' | 'problem'> {
  const failed = (problem: PlanProblem) => ({ products, problem });
  if (text === null) return products.length > 0 ? { products } : failed({ code: 'no_plan' });
  const plan = readPlan(text);
  if ('problem' in plan) return failed(plan.problem);
  const known = new Set([...products.map(({ id }) => id), ...stopped]);
  const fresh = plan.products.filter(({ id }) => !known.has(id));
  const problem = freshProblem(fresh, products.flatMap(itemIdsOf));
  if (problem) return failed(problem);
  const all = [...products, ...fresh.map(planView)];
  if (all.length > 0) return { products: all };
  return failed({ code: plan.products.length > 0 ? 'stopped' : 'no_plan' });
}

interface TrialPlace {
  gameId: string;
  window: GameWindow;
  fetch: typeof fetch;
}

/** 購入画面を開かない、お試しの SDK。持ち物は、このブラウザの中にだけ残す。 */
export function createTrial(
  { products, consumables, problem }: TrialContent,
  {
    gameId,
    window,
    say,
  }: Pick<TrialPlace, 'gameId' | 'window'> & { say: (words: Words) => string },
): GameSdk & { trial: TrialControl; calledOffClick: () => void } {
  const store = storeOf(window, `${TRIAL_PARAM}:${gameId}`);
  let saved = store.read();
  saved.visits += 1;
  store.write(saved);
  const screen = createScreen(window.document, say);
  let queued: TrialOutcome | undefined;
  let isOpen = false;

  const change = (work: (now: Saved) => void) => {
    work(saved);
    store.write(saved);
  };
  const seenOf = (now: Saved, id: string) => (now.products[id] ??= unseen());
  const owned = (): ItemWithData[] =>
    saved.items.map(({ id, name, count }) => ({
      ...{ id, name, count, consumable: consumables.includes(id) },
    }));
  const has = (id: string) => saved.items.some((item) => item.id === id);
  /** 持っている買い切りは、画面を出さずに済むので、やめることも失敗することもできない。 */
  const isBlocked = (product: ProductView) =>
    product.kind === 'grant' &&
    product.grants.every(({ id }) => has(id) && !consumables.includes(id));
  const isOwned = (id: string) => products.some((one) => one.id === id && itemIdsOf(one).some(has));

  function find<K extends ProductView['kind']>(kind: K, id: string) {
    const product = products.find((one) => one.id === id && one.kind === kind);
    if (product) return product as Extract<ProductView, { kind: K }>;
    const known = products.filter((one) => one.kind === kind).map((one) => one.id);
    throw new SdkError(
      'not_found',
      say({
        ja: `商品「${id}」が見つかりません。${kind === 'grant' ? 'buy' : 'gacha'} で使えるのは ${known.join('、') || 'まだありません'}`,
        en: `There is no product "${id}". ${kind === 'grant' ? 'buy' : 'gacha'} accepts: ${known.join(', ') || 'none yet'}`,
      }),
    );
  }

  /** 結果を決めてもらう。買わなかったら false。 */
  async function ask(product: ProductView): Promise<boolean> {
    if (isOpen) throw new SdkError('conflict', say(TEXT.open));
    isOpen = true;
    try {
      const chosen = queued;
      queued = undefined;
      const outcome = chosen ?? (await screen.ask(product.name, priceOf(product, say)));
      if (outcome === 'buy') return true;
      change((now) => {
        seenOf(now, product.id)[outcome === 'fail' ? 'failed' : 'canceled'] = true;
      });
      if (outcome === 'cancel') return false;
      throw new SdkError('internal', say(TEXT.failed));
    } finally {
      isOpen = false;
    }
  }

  const give = (product: ProductView, gives: { id: string; name: string; count: number }[]) => {
    change((now) => {
      const seen = seenOf(now, product.id);
      // 初めて買う商品は、返金のあとをまだ見ていない。
      if (!seen.bought) now.goneAfterRefund = false;
      seen.bought = true;
      now.refundedAt = null;
      for (const { id, name, count } of gives) {
        const same = now.items.find((item) => item.id === id);
        if (same) same.count += count;
        else now.items.push({ id, name, count, visit: now.visits });
      }
    });
  };

  const items = () => {
    // 開き直したあとに、前に買ったものを取りに来た。
    const back = saved.items.filter(({ visit }) => visit < saved.visits).map(({ id }) => id);
    const returned = products.filter(
      (one) => saved.products[one.id]?.bought && itemIdsOf(one).some((id) => back.includes(id)),
    );
    if (returned.some((one) => !saved.products[one.id]?.shownAfterReload))
      change((now) => {
        for (const one of returned) seenOf(now, one.id).shownAfterReload = true;
      });
    const { refundedAt } = saved;
    if (refundedAt !== null && refundedAt < saved.visits)
      change((now) => {
        now.refundedAt = null;
        now.goneAfterRefund = true;
      });
    return Promise.resolve(owned());
  };

  const report = (): TrialReport => {
    const seen = Object.fromEntries(
      products.map(({ id }) => [id, { ...(saved.products[id] ?? unseen()) }]),
    );
    const { restoreCalled, calledOffClick, goneAfterRefund } = saved;
    const next =
      nextStep({
        ...{ products: seen, restoreCalled, calledOnClick: !calledOffClick },
        ...{ isOwned, problem },
        cannotBuy: (id) => products.some((one) => one.id === id && isBlocked(one)),
      }) ?? (goneAfterRefund ? null : refundStep());
    return {
      ...{ done: next === null, products: seen, restoreCalled, goneAfterRefund },
      ...{ calledOnClick: !calledOffClick, next: next && say(next) },
    };
  };
  /** 返金されたものが、開き直したあとに使えなくなるかは、ほかを見届けてから確かめる。 */
  const refundStep = (): Words => {
    if (saved.refundedAt !== null) return GONE.reload;
    const [first] = products;
    return saved.items.length === 0 && first ? AGAIN.buy(first.id) : GONE.refund;
  };

  const control: TrialControl = {
    next(outcome) {
      queued = outcome;
    },
    refund() {
      const isLast = report().next === say(GONE.refund);
      change((now) => {
        now.items = [];
        if (isLast) now.refundedAt = now.visits;
      });
    },
    reset() {
      saved = { ...blank(), visits: saved.visits };
      queued = undefined;
      store.write(saved);
    },
    report,
  };
  screen.banner([
    [TEXT.refund, () => control.refund()],
    [TEXT.reset, () => control.reset()],
  ]);

  return {
    trial: control,
    calledOffClick: () => change((now) => (now.calledOffClick = true)),
    async buy(id) {
      const product = find('grant', id);
      if (isBlocked(product)) {
        // 指定した結果を、次の別の商品に持ち越さない。
        queued = undefined;
        return true;
      }
      if (!(await ask(product))) return false;
      give(product, product.grants);
      return true;
    },
    async gacha(id) {
      const product = find('gacha', id);
      if (!(await ask(product))) return [];
      const draws = product.options[0]?.draws ?? 1;
      const got = Array.from({ length: draws }, () => draw(product.odds));
      give(
        product,
        got.map((item) => ({ ...item, count: 1 })),
      );
      return got;
    },
    items,
    restore() {
      change((now) => (now.restoreCalled = true));
      // 開き直しても残るかは、items() で取りに来たときだけ、見届けたことにする。
      return Promise.resolve(owned());
    },
    open() {
      console.warn(say(TEXT.locked));
      return Promise.resolve(null);
    },
  };
}

const itemIdsOf = (product: ProductView) =>
  (product.kind === 'grant' ? product.grants : product.odds).map(({ id }) => id);

/** 割合のとおりに、1つ引く。 */
function draw(odds: { id: string; name: string; percent: number }[]): { id: string; name: string } {
  let left = Math.random() * odds.reduce((sum, { percent }) => sum + percent, 0);
  const found = odds.find(({ percent }) => (left -= percent) < 0) ?? odds.at(-1);
  if (!found) throw new Error('the gacha has no items');
  return { id: found.id, name: found.name };
}

const priceOf = (product: ProductView, say: (words: Words) => string): string => {
  if (product.kind === 'grant') return say({ ja: `${product.price}円`, en: `¥${product.price}` });
  const [first] = product.options;
  return first
    ? say({
        ja: `${first.draws}回 ${first.price}円`,
        en: `${first.draws} draws for ¥${first.price}`,
      })
    : '';
};

const STEPS: { key: keyof Seen; say: (id: string) => Words }[] = [
  {
    key: 'canceled',
    say: (id) => ({
      ja: `trial.next('cancel') のあとに「${id}」の買うボタンを押し、何も渡らず、ボタンがまた押せることを確かめてください`,
      en: `Call trial.next('cancel'), press the buy button of "${id}", and check that nothing is given and the button works again`,
    }),
  },
  {
    key: 'failed',
    say: (id) => ({
      ja: `trial.next('fail') のあとに「${id}」の買うボタンを押し、短い知らせが出て、ボタンがまた押せることを確かめてください`,
      en: `Call trial.next('fail'), press the buy button of "${id}", and check that a short message appears and the button works again`,
    }),
  },
  {
    key: 'bought',
    say: (id) => ({
      ja: `trial.next('buy') のあとに「${id}」の買うボタンを押し、すぐに使えることを確かめてください`,
      en: `Call trial.next('buy'), press the buy button of "${id}", and check that it can be used at once`,
    }),
  },
  {
    key: 'shownAfterReload',
    say: (id) => ({
      ja: `ページを読み込み直し、起動したときに items() が呼ばれて「${id}」がまだ使えることを確かめてください`,
      en: `Reload the page, and check that items() is called at start-up and "${id}" still works`,
    }),
  },
];

/** いまの持ち物のままでは、次に進めないとき。 */
const AGAIN = {
  refund: (id: string): Words => ({
    ja: `「${id}」の品をもう持っているので、買うボタンを押しても購入が始まりません。trial.refund() を呼び、ページを読み込み直してから、もう一度 report() を見てください`,
    en: `"${id}" gives nothing new, so its buy button does not start a purchase. Call trial.refund(), reload the page, and look at report() again`,
  }),
  buy: (id: string): Words => ({
    ja: `「${id}」は返金されています。trial.next('buy') のあとに買うボタンを押し、もう一度 report() を見てください`,
    en: `"${id}" was refunded. Call trial.next('buy'), press its buy button, and look at report() again`,
  }),
};

/** 最後に、返金のあとを見るとき。 */
const GONE = {
  refund: {
    ja: 'trial.refund() を呼んでからページを読み込み直し、有料のものがどれも使えなくなることを、画面を見て確かめてください',
    en: 'Call trial.refund(), reload the page, and look at the screen to check that nothing paid can be used any more',
  },
  reload: {
    ja: 'ページを読み込み直し、起動したときに items() が呼ばれて、有料のものがどれも使えなくなることを、画面を見て確かめてください',
    en: 'Reload the page, and look at the screen to check that items() is called at start-up and nothing paid can be used any more',
  },
} satisfies Record<string, Words>;

/** AI が、そのまま次の作業にできる文。 */
function nextStep({
  products,
  restoreCalled,
  calledOnClick,
  isOwned,
  cannotBuy,
  problem,
}: Pick<TrialReport, 'products' | 'restoreCalled' | 'calledOnClick'> & {
  isOwned: (id: string) => boolean;
  cannotBuy: (id: string) => boolean;
  problem: PlanProblem | undefined;
}): Words | null {
  if (problem) {
    const { ja, en } = PLAN_PROBLEMS[problem.code];
    const id = problem.id === undefined ? '' : ` (${problem.id})`;
    return { ja: `${ja}${id}`, en: `${en}${id}` };
  }
  if (!calledOnClick)
    return {
      ja: '押された処理の外から、買う関数か restore() が呼ばれました。クリックの処理の中で、ほかの await より先に呼ぶように直し、trial.reset() からやり直してください',
      en: 'A purchase or restore() was called outside a click. Call it first in the click handler, before any other await, then start again from trial.reset()',
    };
  // 読み込み直しが1回で済むように、商品ごとではなく、することごとに進める。
  for (const { key, say } of STEPS) {
    const id = Object.keys(products).find((one) => !products[one]?.[key]);
    if (id === undefined) continue;
    if (key !== 'shownAfterReload' && cannotBuy(id)) return AGAIN.refund(id);
    if (key === 'shownAfterReload' && !isOwned(id)) return AGAIN.buy(id);
    return say(id);
  }
  return restoreCalled
    ? null
    : {
        ja: '「買ったものを戻す」ボタンを押して、restore() が呼ばれるようにしてください',
        en: 'Press the "Restore purchases" button, and make sure it calls restore()',
      };
}

/** 保存を止めたブラウザでは、このページの間だけ覚える。触るだけで例外になることもある。 */
function storeOf(window: Pick<GameWindow, 'localStorage'>, key: string) {
  return {
    read(): Saved {
      try {
        const kept = JSON.parse(
          window.localStorage.getItem(key) ?? 'null',
        ) as Partial<Saved> | null;
        return { ...blank(), ...kept };
      } catch {
        return blank();
      }
    },
    write(saved: Saved): void {
      try {
        window.localStorage.setItem(key, JSON.stringify(saved));
      } catch {
        // 覚えておけなくても、お試しは続けられる。
      }
    },
  };
}

const ABOVE = 'position:fixed;z-index:2147483647;font:16px/1.6 system-ui,sans-serif;color:#222;';
const BUTTON =
  'font:inherit;padding:10px 16px;border:1px solid #888;border-radius:8px;background:#fff;color:#222;cursor:pointer;';

/** ゲームの見た目に混ざらないように、囲いの中に描く。 */
function createScreen(document: Document, say: (words: Words) => string) {
  const make = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    css: string,
    ...children: (Node | string)[]
  ): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    node.style.cssText = css;
    node.append(...children);
    return node;
  };
  const button = (label: string, onclick: () => void, css = '') => {
    const node = make('button', BUTTON + css, label);
    node.type = 'button';
    node.onclick = onclick;
    return node;
  };
  const show = (css: string, ...children: Node[]) => {
    const host = make('div', ABOVE + css);
    host.attachShadow({ mode: 'open' }).append(...children);
    const add = () => document.body.append(host);
    if (document.body) add();
    else document.addEventListener('DOMContentLoaded', add, { once: true });
    return host;
  };
  const COVER =
    'inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5);';
  const CARD =
    'display:grid;gap:12px;padding:24px;border-radius:12px;background:#fff;text-align:center;';

  return {
    banner(buttons: [Words, () => void][]): void {
      const reload = (work: () => void) => () => {
        work();
        document.defaultView?.location.reload();
      };
      show(
        'left:8px;bottom:8px;',
        make(
          'div',
          'display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px 12px;border-radius:8px;background:#fff3c4;',
          make('b', '', say(TEXT.banner)),
          ...buttons.map(([label, work]) => button(say(label), reload(work), 'padding:4px 10px;')),
        ),
      );
    },
    /** 人に押してもらう。買ったら、大きな丸を見せてから返す。 */
    ask: (name: string, price: string) =>
      new Promise<TrialOutcome>((resolve) => {
        const end = (outcome: TrialOutcome) => {
          host.remove();
          resolve(outcome);
        };
        const bought = () =>
          card.replaceChildren(
            make('div', 'font-size:96px;line-height:1;color:#1a7f37;', '◯'),
            make('b', 'font-size:20px;', say(TEXT.bought)),
            button(say(TEXT.back), () => end('buy')),
          );
        const card = make(
          'div',
          CARD,
          make('b', '', say(TEXT.banner)),
          make('div', 'font-size:20px;', `${name} ${price}`),
          button(say(TEXT.buy), bought, 'background:#1a7f37;color:#fff;'),
          button(say(TEXT.cancel), () => end('cancel')),
          button(say(TEXT.fail), () => end('fail')),
        );
        card.setAttribute('role', 'dialog');
        const host = show(COVER, card);
      }),
  };
}
