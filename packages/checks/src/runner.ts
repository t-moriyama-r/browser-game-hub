import type { FetchFile } from './files.ts';
import type { Labeled, Step } from './reviewer.ts';

export type Owned = Labeled & { count: number };

/** ゲームを1回、まっさらな状態から開いて動かす。 */
export interface Trial {
  /** はじめから持っている品。 */
  owned: Owned[];
  /** 買ってみる商品と、買うと付くもの。null なら買わない。 */
  buys: { product: string; gives: Owned[] } | null;
  open: Step[];
  use: Step[];
  /** 乱数のもとと、開いたことにする時刻。同じなら、同じ動きになる。 */
  seed: number;
  now: number;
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
  /** 使ってみる間に見えたもの。最初は、操作の前。 */
  moments: Moment[];
  errors: string[];
  /** 最後の画面。撮れなければ null。 */
  screen: string | null;
}

export interface RunRequest {
  /** ゲームのページ。 */
  url: string;
  /** ゲームが読み込む SDK の住所。ここだけは、テスト用の代役に差し替える。 */
  sdkUrl: string;
  trials: Trial[];
  fetchFile: FetchFile;
}

/**
 * ゲームを動かす場所の差し替え口。
 * 動かすのは他人のコードなので、鍵もデータベースもない所で、毎回使い捨てにする。
 */
export interface Runner {
  readonly name: string;
  run(request: RunRequest): Promise<Trace[]>;
}
