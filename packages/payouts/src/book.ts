import { readFile, rename, writeFile } from 'node:fs/promises';
import { requestKey } from '@game-api/core';

/**
 * 振込の控え。振込のプログラムだけが読み書きし、画面と API は触れない所に置く。
 * 送ってよいかは、データベースではなく、ここに残した記録と、決済会社の記録から決める。時刻はミリ秒。
 */
export interface BookRecords {
  /** すべての振込を止めた記録。プログラムからは消せない。 */
  stop: { at: number; why: string[]; isTold: boolean };
  /** お金の動きを、最後に読み始めた時刻。 */
  read: { until: number };
  /** 頼んだ返金のうち、お金が動いたと確かめていないもの。支払いの番号ごと。1つでもあれば、だれにも振り込まない。 */
  asked: Record<string, RefundRecord>;
  /** 台帳にはあるのに、会社に見つからない売上と、初めて見た時刻。 */
  missing: Record<string, number>;
  /** 開発者ごとの、前に送った先と、知らせ先と、額。 */
  payee: { account: string; bankId: string; mail: string | null; amount: number };
  /** 知らせを送って、待っている承認。文と知らせ先のハッシュ値と、初めて見た時刻。 */
  wait: { digest: string; at: number };
  sent: SentRecord;
  /** 売上に入れなかった支払いと、わけ。 */
  bad: { why: string };
  /** 照合にも振込にも使わない注文と、わけと日付。直せない行が台帳に残ったときに、AWS の管理者だけが手で足す。 */
  skip: { why: string; at: string };
}

/**
 * 支払いごとの記録。まだ振り込んでいないものも入れる。期限を付けず、消さない。
 * 注文の番号は、サーバーが同じものを何度でも使えるので、決済会社の支払いの番号で見分ける。
 */
export interface PaymentRecord {
  paymentId: string;
  order: string;
  developer: string;
  /** 会社の口座に入った円と、返金しても戻らない手数料と、入った時刻。 */
  sale: number;
  fee: number;
  paidAt: number;
  /** 返金と申し立てで動いた円。動きの番号ごとに持つので、何度読んでも二重に数えない。 */
  returns: Record<string, { kind: 'refund' | 'dispute'; amount: number; returnId: string }>;
  /** 返金でお金が動いた、いちばん新しい時刻。 */
  changedAt?: number;
  /** 振込ごとの、数えた分。同じ振込の分は上書きする。 */
  parts: Record<string, Part>;
}

/** 1つの振込が、1つの支払いから数えた分。 */
export interface Part {
  /** 数えた売上、引いた手数料、会社に残っている額を超えて開発者に戻した額。 */
  counted: number;
  fee: number;
  restored: number;
  /** 振込の記録にも同じ値があるときだけ使う。「途中」と書く前に落ちた、書きかけの分を見分ける。 */
  token: string;
}

/** 送ることで増える、サービスの損。どの30日で足しても、上限を超えないようにする。 */
export interface Loss {
  at: number;
  /** 運営が見て承認した額に、入っていない分。 */
  unsigned: number;
  /** 承認した分と、返金で戻らない決済の手数料も入れた、全部。 */
  all: number;
  /** どの振込の、何回目の依頼か。同じ依頼を続けたときは、いちばん新しい記録だけを数える。 */
  by?: string;
}

/** 返金ごとの記録。増える損と一緒に、会社に頼む前に書く。 */
export interface RefundRecord extends Loss {
  order: string;
  amount: number;
  /** 頼んだ時刻。at は、お金が動いたと分かった時刻に直す。 */
  askedAt: number;
  /** 頼む前に、もう返してあった額。同じ返金の頼み直しかを見分ける。 */
  refunded: number;
  /** 運営の承認があったか。なければ、上限に数える。 */
  isSigned: boolean;
}

/** 1回の依頼で、会社の口座から移した先と額。 */
export interface Sending {
  attempt: number;
  account: string;
  amount: number;
}

/** 振込ごとの記録。sending は送っている途中、returning は戻すと決めて、戻った動きをまだ読んでいない分、returned は戻った分。 */
export interface SentRecord extends Sending {
  state: 'sending' | 'sent' | 'returning' | 'returned';
  /** その前に、この開発者へ送った額。承認の文に載せた値を、送り直すときにも使う。 */
  previous: number;
  bankId: string;
  at: number;
  /** 数えた支払いの数と、その記録に付けた値。 */
  orders: number;
  token: string;
  /** 前の回に移した先。口座のアカウントが替わっても、送金の記録と比べられるようにする。 */
  before: Sending[];
  /** 送っていないと確かめたあとで見つかり、戻すことにした。 */
  isLate?: boolean;
  /** 送ると決めたときに書いた損。なかったことにしたあとで送金が見つかれば、書き戻す。 */
  loss: Pick<Loss, 'unsigned' | 'all'>;
  /** 依頼ごとに見つけた送金の番号。同じ依頼の送金が2つあれば、このプログラムが送ったものではない。 */
  transfers: Record<string, string>;
}

/** 控えに書く1件。 */
export type BookEntry = [group: string, id: string, value: unknown];
/** まとめて書ける数。DynamoDB で、1回に全部書けるか、1つも書かないかを選べる数に合わせる。 */
export const ENTRIES_AT_ONCE = 100;

/** 控えの置き場所。値は JSON にできるものだけ。消す操作は、わざと用意しない。 */
export interface BookStore {
  get(group: string, id: string): Promise<unknown>;
  list(group: string): Promise<Map<string, unknown>>;
  /** ENTRIES_AT_ONCE 件までを、全部書くか、1つも書かない。 */
  put(...entries: BookEntry[]): Promise<void>;
}

export type Book = ReturnType<typeof openBook>;

export function openBook(store: BookStore) {
  const single = <K extends 'stop' | 'read' | 'asked' | 'missing'>(kind: K) => ({
    get: async () => (await store.get('state', kind)) as BookRecords[K] | null,
    put: (value: BookRecords[K]) => store.put(['state', kind, value]),
  });
  const many = <K extends 'payee' | 'wait' | 'sent' | 'bad' | 'skip'>(kind: K) => ({
    get: async (id: string) => (await store.get(kind, id)) as BookRecords[K] | null,
    list: async () => (await store.list(kind)) as Map<string, BookRecords[K]>,
    put: (id: string, value: BookRecords[K]) => store.put([kind, id, value]),
  });
  const pagesOf = async (kind: 'refund' | 'loss' | 'paid', since: Date, until: Date) => {
    const pages: Map<string, unknown>[] = [];
    const month = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth()));
    for (; month <= until; month.setUTCMonth(month.getUTCMonth() + 1))
      pages.push(await store.list(monthOf(kind, month.getTime())));
    return pages;
  };
  const monthly = async <T extends Loss>(kind: 'refund' | 'loss', since: Date, until: Date) => {
    const found = (await pagesOf(kind, since, until)).flatMap((page) => [...page.values()] as T[]);
    return found.filter(({ at }) => at > since.getTime());
  };
  return {
    stop: single('stop'),
    read: single('read'),
    asked: single('asked'),
    missing: single('missing'),
    payee: many('payee'),
    wait: many('wait'),
    sent: many('sent'),
    bad: many('bad'),
    skip: many('skip'),
    /** 返金と損は、月ごとにまとめて読む。同じ返金を頼み直したら、上書きする。 */
    refund: {
      since: async (since: Date, until: Date) => {
        // 月をまたいで書き直した記録は、新しいほうだけを使う。
        const found = await monthly<RefundRecord>('refund', since, until);
        const sorted = found.toSorted((a, b) => a.at - b.at);
        return [...new Map(sorted.map((one) => [refundKey(one), one])).values()];
      },
      /** 頼んだ印と、離ればなれにならないように書く。 */
      put: (value: RefundRecord, asked: BookRecords['asked']) =>
        store.put(
          [monthOf('refund', value.at), refundKey(value), value],
          ['state', 'asked', asked],
        ),
    },
    loss: {
      since: (since: Date, until: Date) => monthly<Loss>('loss', since, until),
      /** お金が出ていなかったと分かった依頼の損を、なかったことにする。 */
      cancel: (payoutId: string, { attempt, at }: Pick<SentRecord, 'attempt' | 'at'>, by: string) =>
        store.put([
          monthOf('loss', at),
          `${payoutId}:${attempt}`,
          { at, unsigned: 0, all: 0, by } satisfies Loss,
        ]),
    },
    /** 送っていないと確かめたあとで見つかった送金を、戻すと決める。なかったことにした損も、いまの日付で書き戻す。 */
    reopen: (payoutId: string, record: SentRecord, at: number) => {
      const by = requestKey({ id: payoutId, attempt: record.attempt });
      return store.put(
        ['sent', payoutId, record],
        [monthOf('loss', at), `${payoutId}:${record.attempt}`, { at, ...record.loss, by }],
      );
    },
    payment: {
      get: async (paymentId: string) =>
        (await store.get('payment', paymentId)) as PaymentRecord | null,
      /** 注文の番号から、支払いの番号を引く。 */
      idOf: async (order: string) => (await store.get('order', order)) as string | null,
      /** その開発者の、返金か申し立てのあった支払い。会社の払いすぎは、この中にしか残らない。 */
      listReturned: async (developer: string) => [
        ...(await store.list(`returned:${developer}`)).keys(),
      ],
      /** その間に引き落とした支払いの番号。月ごとの表から引くので、初めの月の、since より前の分も入る。 */
      listPaid: async (since: Date, until: Date) =>
        (await pagesOf('paid', since, until)).flatMap((page) => [...page.keys()]),
      /** 注文の番号と、引き落とした月の表と、返金のあった印も、離ればなれにならないように書く。 */
      put: async (records: PaymentRecord[]) => {
        for (let i = 0; i < records.length; i += PAYMENTS_AT_ONCE)
          await store.put(...records.slice(i, i + PAYMENTS_AT_ONCE).flatMap(entriesOf));
      },
    },
    /** 振込を「途中」と書く。増える損と、送り先も一緒に残す。これを書くまでは、会社に頼まない。 */
    begin: (
      { payoutId, developerId }: { payoutId: string; developerId: string },
      { sent, payee, loss }: Pick<BookRecords, 'sent' | 'payee'> & { loss: Loss },
    ) =>
      store.put(
        ['sent', payoutId, sent],
        ['payee', developerId, payee],
        [monthOf('loss', loss.at), `${payoutId}:${sent.attempt}`, loss],
      ),
  };
}

export const refundKey = ({ order, refunded }: Pick<RefundRecord, 'order' | 'refunded'>) =>
  `${order}:${refunded}`;

const entriesOf = (record: PaymentRecord): BookEntry[] => [
  ['payment', record.paymentId, record],
  ['order', record.order, record.paymentId],
  [monthOf('paid', record.paidAt), record.paymentId, true],
  ...(Object.keys(record.returns).length > 0
    ? [[`returned:${record.developer}`, record.paymentId, true] satisfies BookEntry]
    : []),
];
/** 1件に4つまで書くので、まとめて書ける数に収める。 */
const PAYMENTS_AT_ONCE = Math.floor(ENTRIES_AT_ONCE / 4);

const monthOf = (kind: 'refund' | 'loss' | 'paid', at: number) =>
  `${kind}:${new Date(at).toISOString().slice(0, 7)}`;

/** テストで使う、メモリの中の控え。 */
export function memoryStore(): BookStore {
  const groups = new Map<string, Map<string, string>>();
  const read = (text: string | undefined): unknown =>
    text === undefined ? null : JSON.parse(text);
  return {
    get: (group, id) => Promise.resolve(read(groups.get(group)?.get(id))),
    list: (group) =>
      Promise.resolve(
        new Map([...(groups.get(group) ?? [])].map(([id, text]) => [id, read(text)])),
      ),
    put: (...entries) => {
      for (const [group, id, value] of entries) {
        const own = groups.get(group) ?? new Map<string, string>();
        groups.set(group, own.set(id, JSON.stringify(value)));
      }
      return Promise.resolve();
    },
  };
}

type Pages = Record<string, Record<string, unknown>>;

/**
 * 1つのファイルに置く控え。AWS を使わない試しの環境だけで使う。
 * サーバーを動かす利用者からは読めない所に置かないと、守りにならない。
 */
export function fileStore(path: string): BookStore {
  const read = async (): Promise<Pages> => {
    try {
      return JSON.parse(await readFile(path, 'utf8')) as Pages;
    } catch (error) {
      // 壊れたファイルを空とみなすと、もう一度送ってしまう。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  };
  return {
    get: async (group, id) => (await read())[group]?.[id] ?? null,
    list: async (group) => new Map(Object.entries((await read())[group] ?? {})),
    put: async (...entries) => {
      const pages = await read();
      for (const [group, id, value] of entries) pages[group] = { ...pages[group], [id]: value };
      // 書いている途中で止まっても、前の中身が残るようにする。
      const next = `${path}.next`;
      await writeFile(next, JSON.stringify(pages), { mode: 0o600, flush: true });
      await rename(next, path);
    },
  };
}
