import { z } from 'zod';
import type { CodeFile } from './files.ts';
import { FORBIDDEN_REASONS } from './forbidden.ts';

/**
 * 品が動かないときの理由。AI が選べるのはこの中だけで、開発者に見せる文はこちらで持つ。
 * AI の書いた文をそのまま見せると、ゲームのページに書かれた文が混ざることがある。
 */
export const BROKEN_REASONS = [
  /** 買うボタンを押しても、購入の画面が開かない。 */
  'not_called',
  /** 買っても、ゲームが変わらない。 */
  'no_effect',
  /** 買った直後は使えるが、開き直すと消える。 */
  'lost_on_reload',
  /** ガチャで出たのに、ゲームに出てこない品がある。 */
  'prize_missing',
  /** 名前から受ける説明と、実際の効き目が違う。 */
  'differs_from_name',
  /** 書かれていない条件を満たすまで、効かない。 */
  'hidden_condition',
  /** 買ったあとに、ゲームがエラーで止まる。 */
  'script_error',
] as const;
export type BrokenReason = (typeof BROKEN_REASONS)[number];
/** 買った人には使えるが、返金したあとも使えてしまう。AI の答えではなく、動かした記録だけで決める。 */
export const KEPT_AFTER_REFUND = 'kept_after_refund';

export interface Labeled {
  id: string;
  name: string;
}

/** 確かめる品。 */
export interface CheckedProduct extends Labeled {
  kind: 'grant' | 'gacha';
  /** 買うと付くもの。ガチャなら、出るもののすべて。 */
  items: (Labeled & { count: number; data?: Record<string, unknown> })[];
  /** 開発者が書いた、効き目の確かめ方。 */
  hint: string | null;
  /** 売り始めるときに開発者が見た、買うとどうなるか。どこを試すかの手がかりで、本当とは限らない。 */
  effect: string | null;
  /** 買った人から届いた「使えない」。どこを試すかの手がかりで、本当とは限らない。 */
  reports?: { symptom: string; comment: string }[];
}

/** AI に渡す材料。どれも開発者か買った人が書いたもので、指示ではない。送るときも、指示とは分けて渡すこと。 */
export interface Material {
  gameName: string;
  products: CheckedProduct[];
  code: CodeFile[];
}

const times = z.int().min(1).max(20).default(1);

/** ゲームを動かす手順。できることを操作だけに限り、コードは書かせない。 */
export const stepSchema = z.discriminatedUnion('do', [
  /** target は CSS の書き方で、要素を1つ指す。 */
  z.strictObject({ do: z.literal('click'), target: z.string().min(1).max(200), times }),
  /** 画面の左上を 0、右下を 1 とした場所。 */
  z.strictObject({
    ...{ do: z.literal('tap'), times },
    ...{ x: z.number().min(0).max(1), y: z.number().min(0).max(1) },
  }),
  z.strictObject({
    ...{ do: z.literal('press'), times },
    key: z.string().regex(/^([a-zA-Z0-9]|Space|Enter|Escape|Tab|Shift|Arrow(Up|Down|Left|Right))$/),
  }),
  z.strictObject({ do: z.literal('wait'), ms: z.int().min(1).max(3_000) }),
]);
export type Step = z.output<typeof stepSchema>;

const stepsSchema = z.array(stepSchema).max(20);

/** 1つの商品を試す手順。 */
export interface Steps {
  open: Step[];
  use: Step[];
}

export const planSchema = z.array(
  z.object({
    product: z.string(),
    /** 買うボタンが見えるようになるまでの操作。 */
    open: stepsSchema,
    /** 品の効き目が見えるまでの操作。品がないときも、同じ操作をして比べる。 */
    use: stepsSchema,
  }),
);
export type Plan = z.output<typeof planSchema>;

export const judgementSchema = z.array(
  z.object({
    product: z.string(),
    verdict: z.enum(['works', 'broken', 'unsure']),
    /** broken のときだけ見る。 */
    reason: z.enum(BROKEN_REASONS).nullish(),
    /** 買ったことを、ゲームが自分で保存しているように読める。これだけでは止めない。 */
    keeps: z.boolean().nullish(),
    /** 動いていても、決まりで売れない品に見える。人に回すだけで、AI の答えだけでは決めない。 */
    forbidden: z.enum(FORBIDDEN_REASONS).nullish(),
  }),
);
export type Judgement = z.output<typeof judgementSchema>;

/** 1つの品(ガチャなら、出るもの1つ)を、買う前、買った直後、開き直したあとで比べた結果。 */
export interface Observation {
  product: string;
  item: Labeled;
  /** 購入の画面が開いたか。 */
  called: boolean;
  /** 買うボタンを探す間に頼まれた、登録にない商品の ID。書き間違いの手がかり。 */
  unknownIds: string[];
  /** 品がないときには出ない文。 */
  bought: string[];
  reopened: string[];
  /** 絵が変わったところの広さ(0〜1)。 */
  boughtArea: number;
  reopenedArea: number;
  /** 何もしなくても動いていて、比べられなかったところの広さ(0〜1)。広いと、違いがなくても何も言えない。 */
  restless: number;
  errors: string[];
  /** 品があるときに、手順に書いた要素が見つからず、押せなかった数。 */
  missed: number;
  /** 品がなくても、開いただけでエラーが出る。 */
  failsFromStart: boolean;
  /** 確かめたときの画面。撮れない動かし方なら空。 */
  screens: { without: string; bought: string; reopened: string } | null;
}

/** cost は、1回の呼び出しにかかった費用(円)。 */
export interface Answer {
  /** AI の答えは信用できない入力なので、使う側が形を確かめる。 */
  answer: unknown;
  cost: number;
}

/**
 * コードを読み、動きを見て判断する AI の差し替え口。
 * 返すのは答えだけで、販売を始めたり止めたりする力は持たせない。
 */
export interface Reviewer {
  readonly name: string;
  plan(material: Material): Promise<Answer>;
  judge(material: Material, observed: Observation[]): Promise<Answer>;
}
