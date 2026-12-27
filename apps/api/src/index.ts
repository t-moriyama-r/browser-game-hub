import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  consumeInputSchema,
  createGameInputSchema,
  createOrderInputSchema,
  createSessionInputSchema,
  idempotencyKeySchema,
  type CatalogInput,
  type ErrorBody,
  type ErrorCode,
} from '@hub/contracts';
import { HubError, type Core } from '@hub/core';

export interface AppOptions {
  core: Core;
  /** ハブにログインしている人の番号を返す。ログインの方式は未定なので、外から渡す。 */
  authenticateHubUser: (request: Request) => string | null | Promise<string | null>;
  /** ハブの画面のオリジン。/hub への書き込みは、ここからだけ受ける。 */
  hubOrigin: string;
  onError?: (error: unknown) => void;
}

const statusOf: Record<ErrorCode, ContentfulStatusCode> = {
  invalid_request: 400,
  invalid_signature: 400,
  unauthorized: 401,
  forbidden: 403,
  game_suspended: 403,
  purchase_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  already_owned: 409,
  insufficient_items: 409,
  not_consumable: 409,
  internal: 500,
};

/**
 * 課金 API。標準の Request / Response だけで動くので、Node.js でも Next.js の中でも使える。
 *
 * - /v1        ゲーム(プレイヤーのトークン)と、開発者のサーバー(秘密鍵)が呼ぶ
 * - /hub       ハブの画面だけが呼ぶ。注文と支払いの開始ができるのはここだけ
 * - /webhooks  決済会社が呼ぶ
 */
export function createApp({
  core,
  authenticateHubUser,
  hubOrigin,
  onError = console.error,
}: AppOptions) {
  const app = new Hono();

  app.use(bodyLimit({ maxSize: 1024 * 1024 }));
  app.onError((error, c) => {
    if (error instanceof HubError) return errorResponse(c, error);
    if ('getResponse' in error) return error.getResponse();
    onError(error);
    return errorResponse(c, new HubError('internal', 'サーバーで問題が起きました'));
  });
  app.notFound((c) => errorResponse(c, new HubError('not_found', 'この URL はありません')));

  app.get('/up', (c) => c.text('ok'));
  app.get('/.well-known/jwks.json', async (c) => c.json(await core.jwks()));

  // ゲームは別ドメインの iframe で動く。Cookie は使わないので、どのオリジンからでも呼べてよい。
  app.use(
    '/v1/*',
    cors({ origin: '*', allowHeaders: ['authorization', 'content-type', 'idempotency-key'] }),
  );

  const player = (c: Context) => core.verifySession(bearer(c));
  const developer = async (c: Context) => (await core.authenticateSecretKey(bearer(c))).developerId;

  // 公開の情報。確率は、買う前の人にも、遊んでいない人にも見せる。
  app.get('/v1/games/:gameId/products', async (c) =>
    c.json({ products: await core.listProducts(uuidParam(c, 'gameId')) }),
  );

  // ゲームから呼ぶもの。
  app.get('/v1/me/items', async (c) => {
    const { playerId } = await player(c);
    return c.json({ items: await core.listItems(playerId) });
  });
  app.post('/v1/me/items/:item/consume', async (c) => {
    const { playerId } = await player(c);
    const input = await body(c, consumeInputSchema);
    return c.json(await core.consumeItem(playerId, c.req.param('item'), input, idempotencyKey(c)));
  });
  app.get('/v1/orders/:orderId', async (c) => {
    const viewer = bearer(c).startsWith('hubsk_')
      ? { developerId: await developer(c) }
      : { playerId: (await player(c)).playerId };
    return c.json(await core.getOrder(uuidParam(c, 'orderId'), viewer));
  });

  // 開発者のサーバーや、設定を送るコマンドから呼ぶもの。
  app.post('/v1/games', async (c) => {
    const developerId = await developer(c);
    return c.json(await core.createGame(developerId, await body(c, createGameInputSchema)), 201);
  });
  app.put('/v1/games/:gameId/catalog', async (c) => {
    const developerId = await developer(c);
    // 中身の検査は core がする。
    const input = (await json(c)) as CatalogInput;
    const products = await core.putCatalog(developerId, uuidParam(c, 'gameId'), input);
    return c.json({ products });
  });
  app.get('/v1/players/:playerId/items', async (c) => {
    const developerId = await developer(c);
    const items = await core.listItemsForDeveloper(developerId, uuidParam(c, 'playerId'));
    return c.json({ items });
  });

  // ハブの画面から呼ぶもの。
  app.use('/hub/*', async (c, next) => {
    // ログインに Cookie を使っても、ゲームやほかのサイトから操作されないようにする。
    if (c.req.method !== 'GET' && c.req.header('origin') !== hubOrigin) {
      throw new HubError('forbidden', 'ハブの画面からだけ操作できます');
    }
    await next();
  });
  const hubUser = async (c: Context) => {
    const userId = await authenticateHubUser(c.req.raw);
    if (!userId) throw new HubError('unauthorized', 'ログインしてください');
    return userId;
  };
  app.post('/hub/sessions', async (c) => {
    const userId = await hubUser(c);
    const { gameId } = await body(c, createSessionInputSchema);
    return c.json(await core.createSession(userId, gameId), 201);
  });
  app.get('/hub/games/:gameId/products/:product', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    return c.json(await core.getProduct(await hubUser(c), gameId, c.req.param('product')));
  });
  app.post('/hub/orders', async (c) => {
    const userId = await hubUser(c);
    const input = await body(c, createOrderInputSchema);
    return c.json(await core.createOrder(userId, input, idempotencyKey(c)), 201);
  });
  app.get('/hub/orders/:orderId', async (c) =>
    c.json(await core.getOrder(uuidParam(c, 'orderId'), { userId: await hubUser(c) })),
  );
  app.post('/hub/orders/:orderId/checkout', async (c) =>
    c.json(await core.startCheckout(await hubUser(c), uuidParam(c, 'orderId'))),
  );
  app.post('/hub/orders/:orderId/cancel', async (c) =>
    c.json(await core.cancelOrder(await hubUser(c), uuidParam(c, 'orderId'))),
  );

  // 決済会社から呼ばれるもの。重複や確認待ちも受け取れているので 200 を返し、送り直しを止める。
  app.post('/webhooks/payments/:provider', async (c) => {
    const rawBody = await c.req.text();
    const headers = c.req.raw.headers;
    return c.json(await core.handleWebhook(c.req.param('provider'), { headers, rawBody }));
  });

  return app;
}

function errorResponse(c: Context, { code, message, details }: HubError) {
  const error = { code, message, ...(details === undefined ? {} : { details }) };
  return c.json({ error } satisfies ErrorBody, statusOf[code]);
}

function bearer(c: Context): string {
  const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!token) throw new HubError('unauthorized', 'Authorization ヘッダーがありません');
  return token;
}

async function json(c: Context): Promise<unknown> {
  try {
    return await c.req.json<unknown>();
  } catch (error) {
    if (error instanceof SyntaxError) throw new HubError('invalid_request', 'JSON が読めません');
    throw error;
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown, message: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new HubError('invalid_request', message, result.error.issues);
  return result.data;
}

const body = async <T extends z.ZodType>(c: Context, schema: T) =>
  parse(schema, await json(c), '入力に誤りがあります');

const idempotencyKey = (c: Context) =>
  parse(
    idempotencyKeySchema,
    c.req.header('idempotency-key'),
    'Idempotency-Key ヘッダー(8〜200文字)が必要です',
  );

function uuidParam(c: Context, name: string): string {
  const result = z.uuid().safeParse(c.req.param(name));
  if (!result.success) throw new HubError('not_found', '見つかりません');
  return result.data;
}
