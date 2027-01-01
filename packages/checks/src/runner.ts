import type { FetchFile } from './files.ts';
import type { OpenFile } from './locked.ts';
import type { Labeled, Step } from './reviewer.ts';

export type Owned = Labeled & { count: number; data?: Record<string, unknown> };

/** ゲームを1回、まっさらな状態から開いて動かす。 */
export interface Trial {
  /** はじめから持っている品。 */
  owned: Owned[];
  /** 買ってみる商品と、買うと付くもの。null なら買わない。 */
  buys: { product: string; gives: Owned[] } | null;
  /**
   * 買ったあと、持った状態で開き直し、それから品を取り上げて、もう一度開いた画面を見る。返金された人と同じになる。
   * 保存は、3回とも同じものを使い続ける。buys が null なら、1度も買わずに3回続けて開く。
   */
  takenBack?: boolean;
  open: Step[];
  use: Step[];
  /** 乱数のもとと、開いたことにする時刻。同じなら、同じ動きになる。 */
  seed: number;
  now: number;
}

/** 1回の Trial で、ゲームを順に開くときの状態。最後に開いた画面を記録する。 */
export function visitsOf(trial: Trial): Trial[] {
  if (!trial.takenBack) return [trial];
  const without: Trial = { ...trial, owned: [], buys: null };
  return trial.buys
    ? [trial, { ...trial, owned: trial.buys.gives, buys: null }, without]
    : [without, without, without];
}

/** 続けて開いた記録を1つにする。画面は最後のものと1つ前のもの、読ませなかったものは全部。 */
export function lastOf(traces: Trace[]): Trace {
  const last = traces.at(-1);
  if (!last) throw new Error('nothing was opened');
  const previous = traces.at(-2)?.moments;
  return {
    ...last,
    refused: traces.flatMap(({ refused }) => refused),
    asked: [...new Set(traces.flatMap(({ asked }) => asked))],
    ...(previous ? { previous } : {}),
  };
}

/** 1つの操作のあとに見えたもの。 */
export interface Moment {
  /** 画面に出ている文。1行ずつ。 */
  lines: string[];
  /** 画面を升目に分けた、それぞれの色。続けて撮る間に変わった升は null。絵を見られない動かし方なら空。 */
  cells: (number | null)[];
}

export interface Trace {
  /** 購入の画面を開こうとした商品。買うボタンを探している間に、頼まれたものも入れる。 */
  called: string[];
  /** 読ませなかった、よその部品や、サーバーへの通信。 */
  refused: string[];
  /** そのうち、1回の確認で取りに行ける数を超えたもの。よそのサーバーとは限らない。 */
  cut?: string[];
  /** ゲームのサイトに頼んだファイルの住所。なかったものも入る。守ったファイルを開く頼みは入れない。 */
  asked: string[];
  /** 使ってみる間に見えたもの。最初は、操作の前。 */
  moments: Moment[];
  /** 続けて開いたときの、1つ前の回に見えたもの。返金された人なら、まだ持っていたとき。 */
  previous?: Moment[];
  errors: string[];
  /** 手順に書いた要素が見つからず、押せなかった数。書かなければ0。 */
  missed?: number;
  /** 最後の画面。撮れなければ null。 */
  screen: string | null;
}

export interface RunRequest {
  /** ゲームのページ。 */
  url: string;
  /** ゲームが読み込む SDK の住所。前の住所も入る。ここだけは、テスト用の代役に差し替える。 */
  sdkUrls: string[];
  trials: Trial[];
  fetchFile: FetchFile;
  /** ゲームが SDK の open で頼んだ、守ったファイルを開く。 */
  openFile: OpenFile;
}

/**
 * ゲームを動かす場所の差し替え口。
 * 動かすのは他人のコードなので、鍵もデータベースもない所で、毎回使い捨てにする。
 */
export interface Runner {
  readonly name: string;
  run(request: RunRequest): Promise<Trace[]>;
}
