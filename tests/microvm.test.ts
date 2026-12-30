/** 確認のたびに、AWS から機械ごとブラウザを借りるところ。契約はせず、手元の代わりで依頼の形まで確かめる。 */
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { afterEach, expect, test, vi } from 'vitest';
import { startMicrovm } from '@game-api/aws';
import {
  BROWSER_PORTS,
  readSettings,
  rentBrowser,
  reportingRunner,
  type Env,
} from '@game-api/server';
import { random, trial } from './support/trial.ts';

const IMAGE = 'arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:Hub-browser';
const EGRESS = 'arn:aws:lambda:ap-northeast-1:123456789012:network-connector:nc-1';
const INGRESS =
  'arn:aws:lambda:ap-northeast-1:aws:network-connector:aws-network-connector:HTTP_INGRESS';
const HOST = 'mvm-1.lambda-microvm.ap-northeast-1.on.aws';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

type Reply = [status: number, body: Record<string, unknown>];
/** MicroVM の API の代わり。states は、見に行くたびに答える状態。 */
async function fakeMicrovms({
  states = ['PENDING', 'RUNNING'],
  endpoint = `https://${HOST}`,
  token = [200, { authToken: { 'X-aws-proxy-auth': 'token-1' } }] as Reply,
  end = [200, {}] as Reply,
} = {}) {
  const calls: { route: string; body: Record<string, unknown> }[] = [];
  const machine = () => ({
    ...{ microvmId: 'mvm-1', endpoint, imageArn: IMAGE, imageVersion: '1' },
    ...{ maximumDurationInSeconds: 900, startedAt: 1_767_225_600 },
    state: states.length > 1 ? states.shift() : states[0],
  });
  const server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const route = `${String(request.method)} ${String(request.url).replace(/^\/\d{4}-\d\d-\d\d/, '')}`;
      calls.push({ route, body: JSON.parse(body || '{}') as Record<string, unknown> });
      const [status, answer]: Reply = route.includes('auth-token')
        ? token
        : route.startsWith('DELETE') || route.includes('terminate')
          ? end
          : [200, machine()];
      const type = typeof answer.type === 'string' ? { 'x-amzn-errortype': answer.type } : {};
      response.writeHead(status, { 'content-type': 'application/json', ...type });
      response.end(JSON.stringify(answer));
    })();
  }).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const client = new LambdaMicrovmsClient({
    ...{ region: 'ap-northeast-1', maxAttempts: 1 },
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    credentials: { accessKeyId: 'example', secretAccessKey: 'example' },
  });
  const ended = () => calls.filter(({ route }) => /^DELETE|terminate/.test(route)).length;
  return { client, calls, ended };
}

const asked = (payload = random()) => ({
  ...{ image: IMAGE, egress: EGRESS, port: BROWSER_PORTS.browser, payload, minutes: 15 },
});

test('TC-114-10 機械は、外へ出る道も役も持たせずに始め、つなげるようになってから渡し、捨てる', async () => {
  const { client, calls, ended } = await fakeMicrovms();
  const payload = random();
  const { host, headers, discard } = await startMicrovm(asked(payload), client);
  expect(calls[0]?.body).toEqual({
    imageIdentifier: IMAGE,
    // 省くと、AWS はインターネットへ出られる道を付ける。
    ...{ ingressNetworkConnectors: [INGRESS], egressNetworkConnectors: [EGRESS] },
    ...{ runHookPayload: payload, maximumDurationInSeconds: 900 },
    logging: { disabled: {} },
    clientToken: expect.stringMatching(/^[\w-]{36}$/) as string,
  });
  expect(calls[0]?.body).not.toHaveProperty('executionRoleArn');
  // 合図の口のポートへは、この鍵では届かない。
  expect(calls.at(-1)?.body).toEqual({
    ...{ expirationInMinutes: 15, allowedPorts: [{ port: BROWSER_PORTS.browser }] },
  });
  expect(host).toBe(HOST);
  expect(headers).toEqual({ 'X-aws-proxy-auth': 'token-1', 'X-aws-proxy-port': '8080' });
  expect(ended()).toBe(0);
  await discard();
  expect(ended()).toBe(1);
});

test('TC-114-11 始まらなかったときや、鍵をもらえなかったときも、機械を捨てて、もとの誤りを知らせる', async () => {
  const stopped = await fakeMicrovms({ states: ['PENDING', 'TERMINATED'] });
  await expect(startMicrovm(asked(), stopped.client)).rejects.toThrow('TERMINATED');
  expect(stopped.ended()).toBe(1);

  const slow = await fakeMicrovms({ states: ['PENDING'] });
  await expect(startMicrovm({ ...asked(), startWithin: 100 }, slow.client)).rejects.toThrow(
    '待ちきれませんでした',
  );
  expect(slow.ended()).toBe(1);

  const refused = await fakeMicrovms({
    token: [403, { type: 'AccessDeniedException', message: '許されていません' }],
    // 捨てそこねても、もとの誤りを隠さない。
    end: [500, { type: 'InternalServerException', message: '別の誤り' }],
  });
  await expect(startMicrovm(asked(), refused.client)).rejects.toThrow('許されていません');
  expect(refused.ended()).toBe(1);

  // 時間切れで先に止まっていたら、捨てたのと同じ。
  const gone = await fakeMicrovms({
    ...{ states: ['RUNNING'], endpoint: HOST },
    end: [404, { type: 'ResourceNotFoundException', message: 'もうありません' }],
  });
  const machine = await startMicrovm(asked(), gone.client);
  expect(machine.host).toBe(HOST);
  await machine.discard();
});

test('TC-114-12 合言葉は確認のたびに作り、機械とつなぐときだけに渡す', async () => {
  const discard = vi.fn(() => Promise.resolve());
  const start = vi.fn<typeof startMicrovm>(() =>
    Promise.resolve({ host: HOST, headers: { 'X-aws-proxy-auth': 'token-1' }, discard }),
  );
  const borrow = rentBrowser({ image: IMAGE, egress: EGRESS }, start);
  const [first, second] = [await borrow(), await borrow()];
  const secrets = start.mock.calls.map(([{ payload }]) => payload);
  expect(new Set(secrets).size).toBe(2);
  expect(secrets[0]?.length).toBeGreaterThanOrEqual(32);
  expect(first).toEqual({
    // 住所に入れると、つなげなかったときの誤りの文に出てしまう。
    endpoint: `wss://${HOST}`,
    headers: { 'X-aws-proxy-auth': 'token-1', 'x-browser-secret': secrets[0] },
    discard,
  });
  expect(second.headers['x-browser-secret']).toBe(secrets[1]);
  // 機械の時間切れは、ゲームを動かす1回分の6分より長い。
  expect(start.mock.calls[0]?.[0]).toMatchObject({ port: 8080, minutes: 9 });
});

test('TC-114-13 借りる設定と、動かしたままの入れ物の設定は、どちらか片方だけを受け付ける', () => {
  const { BROWSER_URL, BROWSER_SECRET, ...rest } = trial();
  const queue: Env = {
    ...{ QUEUE_URL: 'https://sqs.example.com/a', CHECKS_QUEUE_URL: 'https://sqs.example.com/b' },
    FAILED_QUEUE_ARN: 'arn:aws:sqs:x',
  };
  const rented = { BROWSER_IMAGE: IMAGE, BROWSER_EGRESS: EGRESS };
  const browser = (more: Env) => readSettings({ ...rest, ...more }).browser;
  expect(browser({ BROWSER_URL, BROWSER_SECRET })).toEqual({
    ...{ url: BROWSER_URL, secret: BROWSER_SECRET },
  });
  expect(browser({ ...queue, ...rented })).toEqual({ image: IMAGE, egress: EGRESS });
  // Lambda の、ブラウザを使わない役には、渡さなくてよい。
  expect(browser(queue)).toBeNull();
  expect(() => browser({})).toThrow('BROWSER_URL: 入っていません');
  expect(() => browser({ ...queue, BROWSER_URL })).toThrow('BROWSER_SECRET: 入っていません');
  expect(() => browser({ ...rented, BROWSER_URL, BROWSER_SECRET })).toThrow(
    'BROWSER_IMAGE を入れたときは、消してください',
  );
  expect(() => browser({ BROWSER_IMAGE: IMAGE })).toThrow('BROWSER_EGRESS: 入っていません');
  // 外へ出られる道を、間違えて渡せない。
  const open = INGRESS.replace('HTTP_INGRESS', 'INTERNET_EGRESS');
  expect(() => browser({ ...rented, BROWSER_EGRESS: open })).toThrow('BROWSER_EGRESS: ');
});

test('TC-114-16 借りられなかったわけと、設定の書き忘れが、記録に残る', async () => {
  const onError = vi.fn();
  const request = {
    ...{ url: 'https://game.example.com/', sdkUrls: [], trials: [] },
    fetchFile: () => Promise.resolve(null),
    openFile: () => Promise.resolve(null),
  };
  await expect(reportingRunner(null, onError).run(request)).rejects.toThrow('BROWSER_IMAGE');
  const why = new Error('許されていません');
  const failing = { name: 'chromium', run: () => Promise.reject(why) };
  await expect(reportingRunner(failing, onError).run(request)).rejects.toBe(why);
  const said = () => onError.mock.calls.map(([error]) => (error as Error).message);
  expect(said()).toEqual([expect.stringContaining('BROWSER_IMAGE'), '許されていません']);
  // ゲームの作者が決めた文で、記録に偽の行を足したり、費用を増やしたりできない。
  const long = {
    ...failing,
    run: () => Promise.reject(new Error(`a\n[web] b${'c'.repeat(9_000)}`)),
  };
  await expect(reportingRunner(long, onError).run(request)).rejects.toThrow();
  expect(said()[2]).toMatch(/^a \[web\] bc+$/);
  expect(said()[2]).toHaveLength(1_000);
  const working = { name: 'chromium', run: () => Promise.resolve([]) };
  expect(await reportingRunner(working, onError).run(request)).toEqual([]);
  expect(onError).toHaveBeenCalledTimes(3);
});
