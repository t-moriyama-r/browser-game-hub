/**
 * 負荷の試験。1台の機械に web、worker、データベースを載せたつもりで、少しずつ増やし、遅くなる所を探す。
 * かける相手は、ここで立ち上げたサーバーだけ。住所を渡す口は作らない。
 *
 *   node scripts/load/main.ts <guest|member|purchase|surge> [1秒あたりの回数をコンマで]
 *
 *   guest     ログインしていない人が、ゲームを開く
 *   member    買ったことのある人が、7日ごとの再確認の日にゲームを開く
 *   purchase  買う
 *   surge     いつもの人がゲームを開いている所へ、買う人が押し寄せる
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { cpus } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { deviceKeySchema, holderMessage, SDK_PATH } from '@game-api/contracts';
import { generateProofKey, generateSigningKey } from '@game-api/core';
import { connect, migrateDatabase } from '@game-api/db';
import { startPostgres, type TemporaryPostgres } from '../postgres.ts';
import { GAME_ORIGIN, type Prepared, type ServerSettings, type SignedEvent } from './shared.ts';

/** 受ける側に使わせる CPU。2 vCPU の機械のつもりで、残りをかける側が使う。 */
const SERVER_CPUS = '0,1';
const STEP_MS = Number(process.env.LOAD_STEP_MS ?? 5_000);
/** 遅いほうの5%がこれより遅くなったら、そこでやめる。買うときは、決済会社を待つ0.7秒も入る。 */
const SLOW_MS = 2_000;
const GIVE_UP_MS = 30_000;
/** 支払いが済んだかを、画面が見に行く間。 */
const POLL_MS = 500;
/** surge の間、いつも通りにゲームを開き続ける人の数(1秒あたり)。 */
const STEADY = 100;
const DEFAULT_RATES = {
  guest: [400, 800, 1_600, 2_400],
  member: [100, 200, 400, 600],
  purchase: [5, 10, 15, 20, 25],
  surge: [20, 80],
};
type Scenario = keyof typeof DEFAULT_RATES;

const scenario = (process.argv[2] ?? '') as Scenario;
if (!(scenario in DEFAULT_RATES)) {
  console.error('guest、member、purchase、surge から選んでください');
  process.exit(1);
}
const rates = process.argv[3]?.split(',').map(Number) ?? DEFAULT_RATES[scenario];
if (!rates.every((rate) => rate > 0)) {
  console.error('1秒あたりの人数を、20,40 のように数で並べてください');
  process.exit(1);
}

const freePort = async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
};

if (process.env.DATABASE_URL) {
  console.error('DATABASE_URL を外してください。ここで作るデータベースにだけ、負荷をかけます');
  process.exit(1);
}
/** 途中で止めても、用意の途中で失敗しても、立ち上げたものを残さない。 */
const children: ChildProcess[] = [];
let postgres: TemporaryPostgres | null = null;
const cleanUp = () => {
  for (const child of children.splice(0)) child.kill();
  const running = postgres;
  postgres = null;
  running?.stop();
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(signal, () => {
    cleanUp();
    process.exit(1);
  });
}

const port = await freePort();
const [signingKey = '', proofKey = ''] = [await generateSigningKey(), await generateProofKey()].map(
  (key) => key.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
);
// 遊んでいる端末の鍵。端末の数は速さに関わらないので、1つで済ませる。
const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
  'sign',
]);
const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', device.publicKey);
const deviceKey = deviceKeySchema.parse({ kty, crv, x, y });
const start = async (settings: Pick<ServerSettings, 'role' | 'members'>) => {
  const databaseUrl = postgres?.url ?? '';
  const input: ServerSettings = {
    databaseUrl,
    signingKey,
    proofKey,
    device: deviceKey,
    port,
    ...settings,
  };
  const child = spawn(
    'taskset',
    [
      ...['-c', SERVER_CPUS, process.execPath],
      ...[fileURLToPath(new URL('server.ts', import.meta.url)), JSON.stringify(input)],
    ],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
  );
  children.push(child);
  const died = once(child, 'exit').then(([code]) => {
    throw new Error(`${settings.role} が立ち上がらずに終わりました(${String(code)})`);
  });
  const [message] = (await Promise.race([once(child, 'message'), died])) as [
    { prepared?: Prepared },
  ];
  // 立ち上がったあとに終わるのは、片付けのとき。
  died.catch(() => undefined);
  return { child, prepared: message.prepared };
};

const agent = new Agent({ keepAlive: true, maxSockets: 2_000 });
interface Answer {
  status: number;
  text: string;
}
const call = (
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const sent = request(
      { host: '127.0.0.1', port, method, path, headers, agent, timeout: GIVE_UP_MS },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
        response.on('error', reject);
      },
    );
    sent.on('timeout', () => sent.destroy(new Error('timeout')));
    sent.on('error', reject);
    sent.end(body);
  });

/** 混んでいるので、始める前に断られた。画面では、待って送り直す。 */
class Refused extends Error {}
/** 済んだ依頼の数。断られた分は入れない。 */
let requests = 0;
const ask = async (...input: Parameters<typeof call>): Promise<string> => {
  const answer = await call(...input);
  if (answer.status === 503 && answer.text.includes('"busy"')) throw new Refused();
  if (answer.status >= 400) throw new Error(`${answer.status} ${input[0]} ${generalize(input[1])}`);
  requests += 1;
  return answer.text;
};
/** 始まった購入の続きと、決済会社の通知は、混んでいても断られないはず。断られたら、失敗に数える。 */
const mustPass = async (...input: Parameters<typeof call>): Promise<string> => {
  try {
    return await ask(...input);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Error(`混雑で断られた ${input[0]} ${generalize(input[1])}`, { cause: error });
  }
};
const generalize = (path: string) =>
  (path.split('?')[0] ?? '').replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id');

const game = { origin: GAME_ORIGIN };
const preflight = (path: string, method: string, headers: string) =>
  ask('OPTIONS', path, {
    ...{ ...game, 'access-control-request-method': method },
    'access-control-request-headers': headers,
  });

async function openAsGuest({ gameId }: Prepared) {
  await ask('GET', SDK_PATH);
  await ask('GET', `/v1/games/${gameId}/checkout-mode?${new URLSearchParams(game).toString()}`);
}

const inGame = { ...game, 'content-type': 'application/json' };
/** 端末の鍵で署名する。 */
const signed = async (message: string) => {
  const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
  const signature = await crypto.subtle.sign(
    algorithm,
    device.privateKey,
    holderMessage(message, deviceKey),
  );
  return {
    key: deviceKey,
    boxKey: deviceKey,
    signature: Buffer.from(signature).toString('base64url'),
  };
};
/** 買ったときに受け取ったトークンを、購入の証明に替える。 */
async function receiveProof(token: string): Promise<string> {
  const headers = { ...inGame, authorization: `Bearer ${token}` };
  await preflight('/v1/me/proof', 'POST', 'authorization,content-type');
  const answer = await ask('POST', '/v1/me/proof', headers, JSON.stringify(await signed(token)));
  return (JSON.parse(answer) as { proof: string }).proof;
}

/** 買ったことのある人が、再確認の日に開く。ほかの日は、ログインしていない人と同じ依頼しか届かない。 */
async function openAsMember(prepared: Prepared, body: string) {
  await Promise.all([
    openAsGuest(prepared),
    preflight('/v1/me/proof/renew', 'POST', 'content-type').then(() =>
      ask('POST', '/v1/me/proof/renew', inGame, body),
    ),
  ]);
}

/** 決済会社の通知に答えるまでの時間。 */
let webhooks: number[] = [];

/** 前に買ったことのある人が、もう一度買う。購入画面のスクリプトと同じ順に呼ぶ。 */
async function buy(prepared: Prepared, n: number, web: ChildProcess) {
  const { gameId } = prepared;
  const { cookie } = pick(prepared, n);
  const own = {
    ...{ cookie, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
    'idempotency-key': `load-${process.pid}-${n}`,
  };
  const query = new URLSearchParams(game).toString();
  const visit = JSON.stringify({ gameId, ...game, key: deviceKey });
  const page = await ask('GET', '/pay');
  const parts = [...page.matchAll(/(?:src|href)="(\/pay\/[^"]+)"/g)];
  await Promise.all(parts.map(([, path = '']) => ask('GET', path)));
  await ask('GET', `/app/games/${gameId}?${query}&product=gacha`, own);
  await ask('GET', '/app/me', own);
  await ask('GET', `/app/games/${gameId}/products/gacha?${query}`, own);
  await ask('GET', `/app/games/${gameId}/products/gacha/undelivered?${query}`, own);
  await ask('GET', `/app/games/${gameId}/products/gacha/undelivered?${query}`, own);
  const connected = await ask('POST', '/app/connections', own, visit);
  const { token } = JSON.parse(connected) as { token: string };
  const order = JSON.stringify({ gameId, ...game, product: 'gacha', draws: 5 });
  const { id: orderId, amount } = JSON.parse(await ask('POST', '/app/orders', own, order)) as {
    id: string;
    amount: number;
  };
  await mustPass('POST', `/app/orders/${orderId}/checkout`, own);
  const events = await sign(web, { orderId, amount, key: n });
  for (const { headers, body } of events) {
    const from = performance.now();
    await mustPass('POST', '/webhooks/payments/fake', headers, body);
    webhooks.push(performance.now() - from);
  }
  await mustPass('POST', `/app/orders/${orderId}/submitted`, own);
  // 品は、ワーカーが通知を列から取り出したあとに付く。画面と同じように、少しずつ見に行く。
  for (const until = performance.now() + GIVE_UP_MS; ; await sleep(POLL_MS)) {
    const { status } = JSON.parse(await mustPass('GET', `/app/orders/${orderId}`, own)) as {
      status: string;
    };
    if (status === 'paid') break;
    if (performance.now() > until) throw new Error(`払ったのに ${status}`);
  }
  const mine = { ...game, authorization: `Bearer ${token}` };
  await preflight(`/v1/orders/${orderId}`, 'GET', 'authorization');
  await mustPass('GET', `/v1/orders/${orderId}`, mine);
  // 証明の受け取りは、混みすぎると断ってよい。ここまで来た人は、もう払い終えている。
  await receiveProof(token).catch((error: unknown) => {
    if (!(error instanceof Refused)) throw error;
  });
}

/** 決済会社の代わり。署名の鍵は受ける側にあるので、そこで作ってもらう。 */
const waiting = new Map<number, (events: SignedEvent[]) => void>();
const sign = (web: ChildProcess, input: { orderId: string; amount: number; key: number }) =>
  new Promise<SignedEvent[]>((resolve) => {
    waiting.set(input.key, resolve);
    web.send({ sign: input });
  });

const pick = ({ players }: Prepared, n: number) => {
  const player = players[n % players.length];
  if (!player) throw new Error('会員がいません');
  return player;
};

interface Usage {
  cpu: number;
  memory: number;
}
/** プロセスと、その子が使った CPU の秒数と、メモリ。共有している分は、使っている数で割ってある。 */
function usageOf(pid: number): Usage {
  const total = { cpu: 0, memory: 0 };
  const parents = new Map<number, number>();
  for (const name of readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    const stat = read(`/proc/${name}/stat`);
    parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
  }
  for (const id of parents.keys()) {
    let up: number | undefined = id;
    while (up !== undefined && up > 1 && up !== pid) up = parents.get(up);
    if (up !== pid) continue;
    const fields = read(`/proc/${id}/stat`).split(') ')[1]?.split(' ') ?? [];
    // 終わった子の分は、親の側に足されている。
    total.cpu += fields.slice(11, 15).reduce((sum, ticks) => sum + Number(ticks), 0) / 100;
    total.memory +=
      Number(/^Pss:\s+(\d+)/m.exec(read(`/proc/${id}/smaps_rollup`))?.[1] ?? 0) / 1024;
  }
  return total;
}
function read(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // 見ている間に終わったプロセス。
    return '';
  }
}

const percentile = (times: number[], p: number) => {
  const sorted = times.toSorted((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);
};

interface Flow {
  name: string;
  /** 1秒あたりに来る人の数。 */
  rate: number;
  run: (n: number) => Promise<void>;
}

let count = 0;
/** 返事を待たずに、決めた間隔で来続ける。遅くなっても、来る人は減らない。 */
async function arrive({ name, rate, run }: Flow) {
  const times: number[] = [];
  const failures = new Map<string, number>();
  let refused = 0;
  const running: Promise<void>[] = [];
  const startedAt = performance.now();
  for (let sent = 0; sent < (rate * STEP_MS) / 1000;) {
    const due = Math.floor(((performance.now() - startedAt) * rate) / 1000) + 1;
    for (; sent < due; sent += 1) {
      const from = performance.now();
      running.push(
        run((count += 1)).then(
          () => void times.push(performance.now() - from),
          (error: Error) => {
            if (error instanceof Refused) refused += 1;
            else failures.set(error.message, (failures.get(error.message) ?? 0) + 1);
          },
        ),
      );
    }
    await new Promise((done) => setTimeout(done, 2));
  }
  return async () => {
    await Promise.all(running);
    for (const [reason, n] of failures) console.log(`  失敗 ${n}件: ${reason}`);
    const failed = [...failures.values()].reduce((sum, n) => sum + n, 0);
    return {
      ...{ すること: name, 毎秒: rate, 済んだ: times.length, 待たせた: refused, 失敗: failed },
      ...{ 真ん中ms: percentile(times, 0.5), 遅い5分ms: percentile(times, 0.95) },
    };
  };
}

async function step(flows: Flow[], pids: Record<string, number>) {
  const before = Object.entries(pids).map(([name, pid]) => ({ name, pid, was: usageOf(pid) }));
  requests = 0;
  webhooks = [];
  const startedAt = performance.now();
  const ends = await Promise.all(flows.map(arrive));
  const seconds = (performance.now() - startedAt) / 1000;
  const served = requests;
  const used = before.map(({ name, pid, was }) => {
    const now = usageOf(pid);
    return { name, cpu: Math.round(((now.cpu - was.cpu) / seconds) * 100), memory: now.memory };
  });
  const rows = await Promise.all(ends.map((end) => end()));
  const machine = {
    済んだ依頼毎秒: Math.round(served / seconds),
    ...Object.fromEntries(used.map(({ name, cpu }) => [`${name}のCPU%`, cpu])),
    メモリMB: Math.round(used.reduce((sum, { memory }) => sum + memory, 0)),
    ...(webhooks.length > 0
      ? { 受け取った通知: webhooks.length, 通知の遅い5分ms: percentile(webhooks, 0.95) }
      : {}),
  };
  for (const row of rows) console.log(JSON.stringify(row));
  if (rows.some((row) => row.失敗 > 0)) process.exitCode = 1;
  console.log(`  ${JSON.stringify(machine)}`);
  return rows.some((row) => row.失敗 > 0 || row.遅い5分ms > SLOW_MS);
}

const pin = (cores: string) =>
  execFileSync('taskset', ['-a', '-p', '-c', cores, String(process.pid)], { stdio: 'ignore' });

try {
  // 立ち上げた子には、割り当てが引き継がれる。データベースのあとで、かける側だけを残りの CPU に移す。
  pin(SERVER_CPUS);
  postgres = await startPostgres({ durable: true });
  if (cpus().length > 2) pin(`2-${cpus().length - 1}`);
  const { db, close } = connect(postgres.url);
  await migrateDatabase(db);
  await close();
  const web = await start({ role: 'web', members: 200 });
  const worker = await start({ role: 'worker', members: 0 });
  const { prepared } = web;
  if (!prepared) throw new Error('用意ができませんでした');
  web.child.on('message', ({ key, events }: { key: number; events: SignedEvent[] }) => {
    waiting.get(key)?.(events);
    waiting.delete(key);
  });
  const renewals: string[] = [];
  for (const { token } of prepared.players) {
    const proof = await receiveProof(token);
    renewals.push(JSON.stringify({ proof, ...(await signed(proof)) }));
  }
  const guest = { name: 'ログイン前に開く', run: () => openAsGuest(prepared) };
  const member = {
    name: '再確認の日に開く',
    run: (n: number) => openAsMember(prepared, renewals[n % renewals.length] ?? ''),
  };
  const purchase = { name: '買う', run: (n: number) => buy(prepared, n, web.child) };
  const flowsAt = (rate: number): Flow[] =>
    ({
      ...{ guest: [{ ...guest, rate }], member: [{ ...member, rate }] },
      purchase: [{ ...purchase, rate }],
      surge: [
        { ...member, rate: STEADY },
        { ...purchase, rate },
      ],
    })[scenario];
  const pids = {
    ...{ web: web.child.pid ?? 0, worker: worker.child.pid ?? 0 },
    DB: postgres.pid ?? 0,
  };
  // 立ち上がったばかりの遅さを、数に入れない。
  for (let n = 0; n < 5; n += 1) {
    await Promise.all(
      flowsAt(1).flatMap(({ run }) => Array.from({ length: 6 }, () => run((count += 1)))),
    );
  }
  for (const rate of rates) {
    const isSlow = await step(flowsAt(rate), pids);
    // surge は、さばききれないときの待たせ方を見る。
    if (isSlow && scenario !== 'surge') break;
  }
} finally {
  agent.destroy();
  cleanUp();
}
