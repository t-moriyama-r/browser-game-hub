/**
 * 負荷の試験を受ける側。本番と同じ組み立ての web か worker を1つ動かす。
 * 代わりを置くのは、決済会社、メール、ゲームのサイトだけ。お金は動かず、外へもつながない。
 */
import { randomBytes, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { SDK_PATH } from '@game-api/contracts';
import { createCore } from '@game-api/core';
import { connect } from '@game-api/db';
import { FakePaymentProvider, FakePayoutProvider, type Checkout } from '@game-api/payments';
import { SERVICE_NAMES } from '@game-api/sdk/service';
import { createService, practiceRules, queueJobs, rounds, startJobs } from '@game-api/server';
import { GAME_ORIGIN, type Prepared, type ServerSettings } from './shared.ts';

const { role, databaseUrl, signingKey, proofKey, device, port, members } = JSON.parse(
  process.argv[2] ?? '{}',
) as ServerSettings;
const serviceOrigin = `http://127.0.0.1:${port}`;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** 決済会社とのやり取りにかかる時間。その間も、依頼は待っている。 */
class SlowPayments extends FakePaymentProvider {
  override async createCheckout(
    input: Parameters<FakePaymentProvider['createCheckout']>[0],
  ): Promise<Checkout> {
    await pause(400);
    return super.createCheckout(input);
  }
  override async capture(paymentId: string): Promise<boolean> {
    await pause(300);
    return super.capture(paymentId);
  }
}

// 手で動かされても、よそのデータベースには書き込まない。
const { hostname, search } = new URL(databaseUrl);
if (hostname !== '127.0.0.1' || search) throw new Error('手元のデータベースだけで動きます');
const connection = connect(databaseUrl);
const { db } = connection;
const provider = new SlowPayments({ secret: 'load-only' });
const many = [{ max: 1_000_000_000, seconds: 600 }];
const { limits, sellerRules, ...rules } = practiceRules;
const keyFrom = (value: string) =>
  createPrivateKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' });
const core = createCore({
  ...{ db, issuer: serviceOrigin, termsVersion: 'load', providers: [provider] },
  ...{ signingKey: keyFrom(signingKey), proofKey: keyFrom(proofKey) },
  itemSecret: 'load-only',
  // どのゲームの行も入っているページ。
  fetchPage: async () => {
    const games = await db.query.games.findMany({ columns: { id: true } });
    const tag = (id: string) =>
      `<script src="${serviceOrigin}${SDK_PATH}" data-game="${id}"></script>`;
    return { html: games.map(({ id }) => tag(id)).join('\n'), openerPolicy: null };
  },
  payoutProviders: [new FakePayoutProvider({ secret: 'load-only' })],
  mailer: { send: () => pause(50) },
  support: {
    ...{ serviceName: SERVICE_NAMES, contact: 'load@example.com' },
    consoleUrl: `${serviceOrigin}/console`,
    accountUrl: `${serviceOrigin}/account`,
    opsUrl: `${serviceOrigin}/ops`,
  },
  operatorEmail: null,
  ...rules,
  // 少ない会員で何度も買うので、不正対策の上限に当たらないようにする。
  ...{ monthlyLimit: null, payoutHolds: [], lossRule: null },
  sellerRules: { ...sellerRules, newDeveloperMonthlySales: null },
  limits: {
    ...limits,
    ...{ ordersPerMember: many, ordersPerIp: many },
    ...{ checkoutsPerMember: many, checkoutsPerIp: many, checkoutsPerGame: many },
  },
  checks: null,
  purchaseGuard: () => ({ allowed: true }),
  allowConsumables: false,
});
const onError = (error: unknown) => console.error(error);

if (role === 'worker') {
  startJobs([...queueJobs(core, onError), ...rounds({ core, db, revoker: undefined })], onError);
  process.send?.({ ready: true });
} else {
  const codes = new Map<string, string>();
  const { app } = await createService({
    ...{ db, core, serviceOrigin, authSecret: randomBytes(32).toString('hex'), onError },
    sendCode: ({ email, code }) => Promise.resolve(void codes.set(email, code)),
    codeLimits: practiceRules.codes,
    ...{ termsVersion: 'load', approveOrigin: serviceOrigin },
    links: { terms: '/not-yet', privacy: '/not-yet', seller: '/not-yet' },
    countryOf: () => 'JP',
  });
  const prepared = await prepare(app.request.bind(app), codes);
  const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });
  await once(server, 'listening');
  process.send?.({ ready: true, prepared });
  process.on('message', ({ sign }: { sign: { orderId: string; amount: number; key: number } }) => {
    const { orderId, amount, key } = sign;
    process.send?.({
      key,
      events: [
        provider.signedAuthorization({ orderId, amount, cardCountry: 'JP' }),
        provider.signedEvent({ type: 'payment.succeeded', orderId, amount }),
      ],
    });
  });
}

/** 売っているゲームを1つと、それを買ったことのある会員を用意する。ログインも、本物の入口を通る。 */
async function prepare(
  request: (url: string, init: RequestInit) => Response | Promise<Response>,
  codes: Map<string, string>,
): Promise<Prepared> {
  const send = async (method: string, path: string, body: unknown, cookie = '') => {
    const response = await request(`${serviceOrigin}${path}`, {
      method,
      headers: {
        ...{ 'content-type': 'application/json', origin: serviceOrigin, cookie },
        'idempotency-key': randomBytes(12).toString('hex'),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`);
    return response;
  };
  const signUp = async (email: string) => {
    const asked = { email, type: 'sign-in' };
    const started = await send('POST', '/auth/email-otp/send-verification-otp', asked);
    const pending = started.headers.get('set-cookie')?.split(';')[0];
    const otp = codes.get(email);
    const response = await send('POST', '/auth/sign-in/email-otp', { email, otp }, pending);
    const cookie = response.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    await send('PATCH', '/app/me', { birthDate: '1990-01-01' }, cookie);
    return cookie;
  };
  const owner = await signUp('developer@example.com');
  await send('POST', '/app/developer', { name: '試験の開発者' }, owner);
  const created = await send('POST', '/app/developer/games', { name: '試験のゲーム' }, owner);
  const { id: gameId } = (await created.json()) as { id: string };
  const manage = (path: string, body: unknown) =>
    send('PUT', `/app/developer/games/${gameId}/${path}`, body, owner);
  await manage('sites', { sites: [`${GAME_ORIGIN}/`] });
  await manage('catalog', {
    items: { sword: { name: '剣' }, shield: { name: '盾' } },
    products: {
      stage2: { name: 'ステージ2', price: 300 },
      gacha: { name: '武器ガチャ', prices: { 5: 50 }, odds: { sword: 10, shield: 90 } },
    },
  });
  await send('POST', '/app/developer/selling', { country: 'JP' }, owner);

  const players: Prepared['players'] = [];
  for (let n = 0; n < members; n += 1) {
    const cookie = await signUp(`member${n}@example.com`);
    const visit = { gameId, origin: GAME_ORIGIN, key: device };
    const session = await send('POST', '/app/connections', visit, cookie);
    const { token } = (await session.json()) as { token: string };
    players.push({ cookie, token });
  }
  return { gameId, players };
}
