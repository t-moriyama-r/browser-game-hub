import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool, type ClientBase, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

export * as schema from './schema.ts';
export type {
  AuditAction,
  BrokenItem,
  CheckCause,
  ItemRun,
  WatchedFile,
  CheckEvidence,
  KeptShot,
  OutsideServers,
  ListedSite,
  MailLetter,
  FormerItemKey,
  OperatorAlert,
  PayoutNumbers,
  ProductDefinition,
  RefundWait,
} from './schema.ts';
/** user_sessions の openedBy の値。登録したアドレスに届いた番号で入った。 */
export const BY_CODE = 'code';
export { recordConsent } from './consents.ts';
export { withoutValues } from './errors.ts';
export { isDeadlock, isTaken, retryDeadlock } from './retry.ts';
export { prepareServerRole, ServerRoleError } from './server-role.ts';
export {
  deleteExpiredCodes,
  deleteExpiredLimits,
  hasMailRoom,
  mailHour,
  takeLimit,
  noteRefusal,
  takeMail,
  type Limit,
  type MailShare,
} from './limits.ts';

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface Connection {
  db: Database;
  close: () => Promise<void>;
  /**
   * データベースが起きているか。眠っていれば起こし、withinMs だけ待つ。
   * 間に合わなくても起こし続けるので、少しあとで、もう一度聞けばよい。
   */
  isAwake: (withinMs: number) => Promise<boolean>;
  /**
   * 空いている接続を捨てる。Lambda は、頼まれていない間は時計ごと止まり、その間に相手が切っても気づけない。
   * 止まっていたあとに、最初に呼ぶ。
   */
  dropIdle: () => Promise<void>;
}

export interface ConnectOptions {
  /** つながるのを待つ長さ(秒)。長く眠ったデータベースは、起きるまで30秒を超える。 */
  waitSeconds?: number;
  /** 使い終わった接続を切るまで(秒)。つないだままだと、データベースが眠れない。 */
  idleSeconds?: number;
  /** つなぐたびに作る合言葉。databaseUrl には合言葉を入れず、sslmode=verify-full を付けておく。 */
  password?: () => Promise<string>;
}

/**
 * こちらが止まっていて切れないときは、データベースの側で切ってもらう(秒)。
 * ふだんは idleSeconds が先に来るので、使っている間に切られることはない。
 */
const CUT_AFTER = 60;
/**
 * 書き込みの途中で相手が消えた接続も、切ってもらう。月末の精算など、いちばん長い処理より長くする。
 * それまでは、消えた相手のロックが残る。Lambda が途中で止まっただけなら、次の依頼で続きが動く。
 */
const CUT_UNFINISHED = '1h';

/** 答えが返ってから、これだけの間は、起きているとみなす。眠るまでの時間(短くて5分)より、短くしておく。 */
const AWAKE_MS = 60_000;

/**
 * 接続が切れるのは、データベースの入れ替えなどで普通に起きる。ここで受けないと、プロセスごと落ちる。
 * 使っていた処理には、次の問い合わせの失敗として伝わる。誤りには接続の中身が付いているので、番号だけを出す。
 */
const reportLost = (error: Error & { code?: string }) => {
  console.error(`データベースの接続が切れました: ${error.code ?? error.name}`);
};

export function connect(
  databaseUrl: string,
  { waitSeconds = 40, idleSeconds = 10, password }: ConnectOptions = {},
): Connection {
  // 接続が空くのを、いつまでも待たない。待ち合いが起きても、失敗して元に戻る。
  const cutAfter = `${idleSeconds + CUT_AFTER}s`;
  const hooks = {
    /** pg は、終わるまで新しい接続を使わない。型には、待つことが書かれていない。 */
    onConnect: async (client: ClientBase) => {
      await client.query(
        `select set_config('idle_session_timeout', $1, false),
                set_config('idle_in_transaction_session_timeout', $2, false)`,
        [cutAfter, CUT_UNFINISHED],
      );
    },
  };
  const pool = new Pool({
    ...(password ? { ...targetOf(databaseUrl), password } : { connectionString: databaseUrl }),
    ...{ connectionTimeoutMillis: waitSeconds * 1_000, idleTimeoutMillis: idleSeconds * 1_000 },
    ...hooks,
  });
  // 空いている間に切れた分は pool に、使っている間に切れた分は client に届く。
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', reportLost));
  /** つながっている接続。1つでもあれば、データベースは眠れない。混んで空きがないだけのときに、眠っていると取り違えない。 */
  const open = new Set<unknown>();
  pool.on('connect', (client) => open.add(client));
  pool.on('remove', (client) => open.delete(client));
  let answeredAt = -Infinity;
  let asking: Promise<boolean> | null = null;
  /** 同時に何人来ても、起こすのは1つの接続だけにする。 */
  const ask = () => {
    if (asking) return asking;
    const mine = pool
      .query('select 1')
      .then(() => {
        answeredAt = performance.now();
        return true;
      })
      .catch((error: Error) => {
        reportLost(error);
        return false;
      })
      .finally(() => {
        if (asking === mine) asking = null;
      });
    return (asking = mine);
  };
  return {
    isAwake: async (withinMs) => {
      if (open.size > 0 || performance.now() - answeredAt < AWAKE_MS) return true;
      return Promise.race([ask(), sleep(withinMs, false, { ref: false })]);
    },
    db: drizzle(pool, { schema, casing: 'snake_case' }),
    dropIdle: async () => {
      while (pool.idleCount > 0) (await pool.connect()).release(true);
      // 相手がもういない接続は、切り終わるのに時間がかかる。つながっているとは数えない。
      open.clear();
      asking = null;
      answeredAt = -Infinity;
    },
    close: () => pool.end(),
  };
}

/** 合言葉を別に渡すときの、つなぎ先。URL のまま渡すと、書いていない合言葉のほうが使われる。 */
function targetOf(databaseUrl: string): PoolConfig {
  const { hostname, port, username, pathname, searchParams } = new URL(databaseUrl);
  // 相手を確かめずに合言葉を送ると、間に入った者がそのまま使える。
  if (searchParams.get('sslmode') !== 'verify-full')
    throw new Error('合言葉を作ってつなぐときは、sslmode=verify-full が要ります');
  const root = searchParams.get('sslrootcert');
  return {
    ...{ host: hostname, port: Number(port || 5432), user: decodeURIComponent(username) },
    database: decodeURIComponent(pathname.slice(1)),
    ssl: { rejectUnauthorized: true, ...(root ? { ca: readFileSync(root, 'utf8') } : {}) },
  };
}

export async function migrateDatabase(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
}
