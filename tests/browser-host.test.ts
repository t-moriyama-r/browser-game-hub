/** 品を確かめるブラウザの貸し方。本物の Chromium を通すのは、CI の scripts/check-image.ts。 */
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { ChromiumRunner } from '@game-api/checks/chromium';
import { createBrowserHost, type LaunchBrowser } from '@game-api/checks/browser-host';
import { createSingleUseHost } from '@game-api/checks/single-use-host';
import { runCommand } from '@game-api/server';
import type { Browser } from 'playwright-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { random } from './support/trial.ts';

const servers: Server[] = [];
const sockets: Duplex[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function open(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** ブラウザの代わり。つながったら、届いたものをそのまま返す。 */
function standIn({ broken = false } = {}) {
  const seen: IncomingMessage[] = [];
  const killed: number[] = [];
  let count = 0;
  const launch: LaunchBrowser = async () => {
    const id = (count += 1);
    if (broken) throw new Error('閉じ込められません');
    const server = createServer();
    server.on('upgrade', (message: IncomingMessage, socket: Duplex) => {
      seen.push(message);
      socket.on('error', () => socket.destroy());
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
      );
      socket.pipe(socket);
    });
    const port = await open(server);
    return {
      address: `ws://127.0.0.1:${port}/browser-${id}`,
      kill: () => {
        killed.push(id);
        return Promise.resolve();
      },
    };
  };
  return { launch, seen, killed, launched: () => count };
}

/** つないでみる。通れば 101 と、つながった口。 */
async function dial(port: number, secret?: string): Promise<{ status: number; socket?: Duplex }> {
  const asked = request({
    ...{ port, host: '127.0.0.1', path: '/' },
    headers: {
      ...{ connection: 'Upgrade', upgrade: 'websocket' },
      ...(secret === undefined ? {} : { 'x-browser-secret': secret }),
    },
  });
  asked.end();
  return new Promise((resolve, reject) => {
    asked.on('error', reject);
    asked.on('response', ({ statusCode = 0 }) => resolve({ status: statusCode }));
    asked.on('upgrade', (_, socket) => {
      sockets.push(socket);
      socket.on('error', () => socket.destroy());
      resolve({ status: 101, socket });
    });
  });
}

const echoed = async (socket: Duplex | undefined, text: string) => {
  if (!socket) throw new Error('つながっていません');
  socket.write(text);
  const [chunk] = (await once(socket, 'data')) as [Buffer];
  return chunk.toString();
};

describe('1回だけ貸して捨てる置き方', () => {
  const start = async (browser = standIn()) => {
    const onError = vi.fn();
    const host = createSingleUseHost({ executablePath: '', launch: browser.launch, onError });
    const [port, hooks] = [await open(host.browser), await open(host.hooks)];
    const signal = async (name: string, body = '', method = 'POST') =>
      (
        await fetch(`http://127.0.0.1:${hooks}/aws/lambda-microvms/runtime/v1/${name}`, {
          ...{ method, ...(method === 'POST' ? { body } : {}) },
        })
      ).status;
    const run = (runHookPayload: unknown) =>
      signal('run', JSON.stringify({ microvmId: 'microvm-1', runHookPayload }));
    return { ...{ port, hooks, signal, run, onError }, ...browser };
  };

  test('TC-114-01 合言葉は、始まったときに1回だけ受け取り、それを知る相手だけを通す', async () => {
    const { port, signal, run, launched } = await start();
    const [mine, theirs] = [random(), random()];
    // 写しを取るときには、合言葉も、立ち上げたブラウザも入れない。
    expect(await signal('ready')).toBe(200);
    expect(launched()).toBe(0);
    for (const guess of [undefined, '', 'null', mine])
      expect((await dial(port, guess)).status, guess ?? 'なし').toBe(403);

    for (const wrong of [undefined, null, '', 'short', 7, { mine }])
      expect(await run(wrong)).toBe(400);
    expect(await signal('run', '{')).toBe(400);
    expect(await run(mine)).toBe(200);
    // あとから来た相手に、機械を渡さない。
    expect(await run(theirs)).toBe(409);
    expect((await dial(port, theirs)).status).toBe(403);
    const { status, socket } = await dial(port, mine);
    expect(status).toBe(101);
    expect(await echoed(socket, 'こんにちは')).toBe('こんにちは');
  });

  test('TC-114-02 1回貸したら、同じ合言葉でも、もう貸さない', async () => {
    const { port, run, killed, launched, seen } = await start();
    const secret = random();
    await run(secret);
    const { socket } = await dial(port, secret);
    // 使っている間も、2人目は通さない。
    expect((await dial(port, secret)).status).toBe(503);
    socket?.destroy();
    await vi.waitFor(() => expect(killed).toEqual([1]));
    expect((await dial(port, secret)).status).toBe(503);
    expect(launched()).toBe(1);
    // 他人のゲームを動かすブラウザに、合言葉は渡さない。
    expect(JSON.stringify(seen.map(({ headers }) => headers))).not.toContain(secret);
  });

  test('TC-114-03 立ち上げにつまずいた機械も、使い回さない', async () => {
    const { port, run, onError, launched } = await start(standIn({ broken: true }));
    const secret = random();
    await run(secret);
    expect((await dial(port, secret)).status).toBe(503);
    expect((await dial(port, secret)).status).toBe(503);
    expect(launched()).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('TC-114-04 閉じ込めたブラウザを動かせない置き場所では、写しが不合格になる', async () => {
    const good = await start();
    expect(await good.signal('validate')).toBe(200);
    expect(good.killed).toEqual([1]);
    // 試した分は、貸した数に入れない。
    const secret = random();
    await good.run(secret);
    expect((await dial(good.port, secret)).status).toBe(101);

    const bad = await start(standIn({ broken: true }));
    expect(await bad.signal('validate')).toBe(500);
  });

  test('TC-114-05 合図の口は、決まった合図のほかには答えない', async () => {
    const { port, hooks, signal } = await start();
    expect(await signal('run', '', 'GET')).toBe(404);
    for (const name of ['', 'constructor', 'suspend']) expect(await signal(name), name).toBe(404);
    expect((await fetch(`http://127.0.0.1:${hooks}/run`, { method: 'POST' })).status).toBe(404);
    expect(await signal('run', JSON.stringify({ runHookPayload: 'a'.repeat(20_000) }))).toBe(500);
    // ブラウザの口からは、合図を送れない。
    const path = '/aws/lambda-microvms/runtime/v1/run';
    expect((await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST' })).status).toBe(404);
  });
});

test('TC-114-06 動かしたままにする置き方では、いままで通り、つながるたびに新しいブラウザを貸す', async () => {
  const browser = standIn();
  const secret = random();
  const port = await open(
    createBrowserHost({ executablePath: '', secret, launch: browser.launch, onError: vi.fn() }),
  );
  const lent = await Promise.all(Array.from({ length: 4 }, () => dial(port, secret)));
  expect(lent.map(({ status }) => status)).toEqual([101, 101, 101, 101]);
  expect((await dial(port, secret)).status).toBe(503);
  for (const { socket } of lent) socket?.destroy();
  await vi.waitFor(() => expect(browser.killed).toHaveLength(4));
  await vi.waitFor(async () => expect((await dial(port, secret)).status).toBe(101));
});

const NOTHING_TO_TRY = {
  ...{ url: 'https://game.example.com/', sdkUrls: [], trials: [] },
  fetchFile: () => Promise.resolve(null),
  openFile: () => Promise.resolve(null),
};

test('TC-114-07 つなげなかったときも、借りた機械を必ず捨てる', async () => {
  const discard = vi.fn(() => Promise.resolve());
  const borrow = vi.fn(async () => {
    const port = await open(createServer((_, response) => response.writeHead(503).end()));
    return { endpoint: `ws://127.0.0.1:${port}/`, headers: {}, discard };
  });
  const runner = new ChromiumRunner({
    globalName: 'shop',
    browser: { borrow, onError: vi.fn() },
  });
  await expect(runner.run(NOTHING_TO_TRY)).rejects.toThrow('503');
  expect(borrow).toHaveBeenCalledTimes(1);
  expect(discard).toHaveBeenCalledTimes(1);
  // 次の確認では、別の機械を借りる。
  await expect(runner.probe()).rejects.toThrow();
  expect(borrow).toHaveBeenCalledTimes(2);
  expect(discard).toHaveBeenCalledTimes(2);
});

test('TC-114-08 1回だけ貸す置き方に、分け合う合言葉や、同じポートを渡すと起動しない', async () => {
  const start = (env: Record<string, string>) => runCommand(['browser'], env);
  await expect(start({ BROWSER_HOOKS_PORT: '9000', BROWSER_SECRET: random() })).rejects.toThrow(
    'BROWSER_SECRET: BROWSER_HOOKS_PORT を入れたときは、消してください',
  );
  for (const wrong of ['8787', '0', 'abc', '70000'])
    await expect(start({ BROWSER_HOOKS_PORT: wrong, PORT: '8787' })).rejects.toThrow(
      'BROWSER_HOOKS_PORT: ',
    );
  await expect(start({ BROWSER_HOOKS_PORT: '9000', CHROMIUM_NO_SANDBOX: '1' })).rejects.toThrow(
    'CHROMIUM_NO_SANDBOX: BROWSER_HOOKS_PORT を入れたときは、消してください',
  );
  await expect(start({ BROWSER_HOOKS_PORT: '9000', STRIPE_SECRET_KEY: 'x' })).rejects.toThrow(
    'STRIPE_SECRET_KEY: ブラウザの入れ物には渡さないでください',
  );
});

test('TC-114-09 確認が終わったら捨てる。捨てそこねても、結果ともとの誤りは残す', async () => {
  const { chromium } = await import('playwright-core');
  const connect = vi.spyOn(chromium, 'connect');
  const close = vi.fn(() => Promise.resolve());
  const [discard, onError] = [vi.fn(() => Promise.resolve()), vi.fn()];
  const borrow = () =>
    Promise.resolve({ endpoint: 'ws://browser.example.com', headers: { a: 'b' }, discard });
  const runner = new ChromiumRunner({ globalName: 'shop', browser: { borrow, onError } });
  try {
    connect.mockResolvedValue({ close } as unknown as Browser);
    expect(await runner.run(NOTHING_TO_TRY)).toEqual([]);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(
      discard.mock.invocationCallOrder[0] ?? 0,
    );
    expect(discard).toHaveBeenCalledTimes(1);

    const stuck = new Error('機械を捨てられません');
    discard.mockRejectedValue(stuck);
    expect(await runner.run(NOTHING_TO_TRY)).toEqual([]);
    connect.mockRejectedValue(new Error('つなげません'));
    await expect(runner.run(NOTHING_TO_TRY)).rejects.toThrow('つなげません');
    expect(onError.mock.calls).toEqual([[stuck], [stuck]]);
  } finally {
    connect.mockRestore();
  }
});
