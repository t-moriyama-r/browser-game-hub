import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  connectInputSchema,
  consumeInputSchema,
  createCoinOrderInputSchema,
  createGameInputSchema,
  createOrderInputSchema,
  createSessionInputSchema,
  gameSitesInputSchema,
  idempotencyKeySchema,
  registerDeveloperInputSchema,
  saveProductInputSchema,
  startSellingInputSchema,
  updateMeInputSchema,
  type CatalogInput,
  type DeveloperView,
  type ErrorBody,
  type ErrorCode,
  type ScreenGameView,
} from '@game-api/contracts';
import { SECRET_KEY_PREFIX, ServiceError, type Core } from '@game-api/core';
import { integrationGuide } from '@game-api/sdk/guide';
import { oddsPage } from './odds.ts';
import { protectScreen } from './screen.ts';

export { protectScreen } from './screen.ts';

export interface AppOptions {
  core: Core;
  /** ログインの方法。差し替えられるように、外から渡す。 */
  auth: {
    /** ログインしている会員の番号。 */
    authenticate: (request: Request) => string | null | Promise<string | null>;
    /** /auth の下への依頼。 */
    handle?: (request: Request) => Promise<Response>;
  };
  /** 購入画面のオリジン。/app への書き込みは、ここからだけ受ける。 */
  serviceOrigin: string;
  /**
   * 接続元。回数の上限を数えるのに使い、省くと会員とゲームだけで数える。
   * 前にプロキシを置くときは、そのプロキシが書いた値だけを返すこと。利用者が送った値を信じると、いくらでも変えられる。
   */
  clientIp?: (request: Request) => string | null;
  onError?: (error: unknown) => void;
}

const statusOf: Record<ErrorCode, ContentfulStatusCode> = {
  invalid_request: 400,
  invalid_signature: 400,
  unauthorized: 401,
  forbidden: 403,
  game_suspended: 403,
  not_for_sale: 403,
  consent_required: 403,
  birth_date_required: 403,
  origin_not_allowed: 403,
  purchase_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  already_owned: 409,
  insufficient_items: 409,
  insufficient_coins: 409,
  coin_limit: 409,
  not_consumable: 409,
  secret_key_exposed: 403,
  too_many_requests: 429,
  internal: 500,
};

/**
 * 課金 API。標準の Request / Response だけで動くので、Node.js でも Next.js の中でも使える。
 *
 * - /v1        ゲーム(プレイヤーのトークン)と、開発者のサーバー(秘密鍵)が呼ぶ
 * - /app       購入画面とマイページだけが呼ぶ。注文と支払いの開始ができるのはここだけ
 * - /games     誰でも開ける、提供割合のページ
 * - /auth      購入画面とマイページだけが呼ぶ。ログインとログアウト
 * - /webhooks  決済会社が呼ぶ
 */
export function createApp({
  core,
  auth,
  serviceOrigin,
  clientIp = () => null,
  onError = console.error,
}: AppOptions) {
  const app = new Hono();

  app.use(bodyLimit({ maxSize: 1024 * 1024 }));
  app.onError((error, c) => {
    if (error instanceof ServiceError) return errorResponse(c, error);
    if ('getResponse' in error) return error.getResponse();
    onError(error);
    return errorResponse(c, new ServiceError('internal', 'サーバーで問題が起きました'));
  });
  app.notFound((c) => errorResponse(c, new ServiceError('not_found', 'この URL はありません')));

  app.get('/up', (c) => c.text('ok'));
  app.get('/.well-known/jwks.json', async (c) => c.json(await core.jwks()));

  // ゲームは開発者のサイトで動く。Cookie は使わないので、応答はどのサイトにも読ませてよい。
  // どのサイトのゲームかは、トークンに入れたオリジンと Origin ヘッダーを比べて確かめる。
  app.use(
    '/v1/*',
    cors({ origin: '*', allowHeaders: ['authorization', 'content-type', 'idempotency-key'] }),
  );

  // 秘密鍵がブラウザから届くのは、ゲームに書いてしまったときだけ。どの呼び出しでも、直し方を返す。
  app.use('/v1/*', async (c, next) => {
    const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (token?.startsWith(SECRET_KEY_PREFIX) && c.req.header('origin') !== undefined) {
      await core.rejectExposedKey(token);
    }
    await next();
  });

  const client = (c: Context) => ({ ip: clientIp(c.req.raw) });
  const player = (c: Context) => core.verifySession(bearer(c), c.req.header('origin'));
  /** 開発者のサーバー。鍵のゲームのほかは、あるかどうかも教えない。 */
  const server = async (c: Context) => {
    const key = await core.authenticateSecretKey(bearer(c));
    const gameId = c.req.param('gameId');
    if (gameId !== undefined && gameId !== key.gameId) {
      throw new ServiceError('not_found', 'ゲームが見つかりません');
    }
    return key;
  };

  // 公開の情報。確率は、買う前の人にも、遊んでいない人にも見せる。
  app.get('/v1/games/:gameId/products', async (c) =>
    c.json({ products: await core.listProducts(uuidParam(c, 'gameId')) }),
  );

  app.get('/games/:gameId/odds', async (c) => {
    const game = await core.getGame(uuidParam(c, 'gameId'));
    return oddsPage(c, game, await core.listProducts(game.id));
  });

  // 開発者が AI に貼る説明。秘密は入っていない。
  app.get('/v1/games/:gameId/guide.md', async (c) => {
    const game = await core.getGame(uuidParam(c, 'gameId'));
    const products = await core.listProducts(game.id);
    const guide = integrationGuide({ serviceOrigin, game, products });
    return c.body(guide, 200, { 'content-type': 'text/markdown; charset=utf-8' });
  });

  // SDK が読み込まれたときに聞く。購入画面を小窓で開いてよいサイトか。
  app.get('/v1/games/:gameId/checkout-mode', async (c) => {
    c.header('vary', 'origin');
    c.header('cache-control', 'private, max-age=300');
    const mode = await core.getCheckoutMode(uuidParam(c, 'gameId'), c.req.header('origin'));
    return c.json({ mode });
  });

  // ゲームから呼ぶもの。
  app.get('/v1/me/items', async (c) => {
    const { playerId } = await player(c);
    return c.json({ items: await core.listItems(playerId) });
  });
  app.post('/v1/me/session', async (c) => c.json(await core.renewSession(await player(c))));
  app.post('/v1/me/items/:item/consume', async (c) => {
    const { playerId } = await player(c);
    const input = await body(c, consumeInputSchema);
    return c.json(await core.consumeItem(playerId, c.req.param('item'), input, idempotencyKey(c)));
  });
  app.get('/v1/orders/:orderId', async (c) => {
    const viewer = bearer(c).startsWith(SECRET_KEY_PREFIX)
      ? { gameId: (await server(c)).gameId }
      : { playerId: (await player(c)).playerId };
    return c.json(await core.getOrder(uuidParam(c, 'orderId'), viewer));
  });

  // 開発者のサーバーや、設定を送るコマンドから呼ぶもの。
  app.put('/v1/games/:gameId/sites', async (c) => {
    const actor = await server(c);
    const input = await body(c, gameSitesInputSchema);
    return c.json(await core.putSites(actor, actor.gameId, input));
  });
  app.put('/v1/games/:gameId/catalog', async (c) => {
    const actor = await server(c);
    // 中身の検査は core がする。
    const input = (await json(c)) as CatalogInput;
    return c.json({ products: await core.putCatalog(actor, actor.gameId, input) });
  });
  app.get('/v1/players/:playerId/items', async (c) => {
    const { gameId } = await server(c);
    const items = await core.listItemsForGame(gameId, uuidParam(c, 'playerId'));
    return c.json({ items });
  });

  // 購入画面から呼ぶもの。
  const ownScreenOnly: MiddlewareHandler = async (c, next) => {
    // Cookie でログインしているので、ゲームやほかのサイトから操作されないようにする。
    if (c.req.method !== 'GET' && c.req.header('origin') !== serviceOrigin) {
      throw new ServiceError('forbidden', '購入画面からだけ操作できます');
    }
    await next();
    c.header('cache-control', 'no-store');
  };
  app.use('/app/*', protectScreen);
  app.use('/auth/*', protectScreen);
  app.use('/app/*', ownScreenOnly);
  app.use('/auth/*', ownScreenOnly);
  const { handle } = auth;
  if (handle) app.on(['GET', 'POST'], '/auth/*', (c) => handle(c.req.raw));

  const signedInUser = async (c: Context) => {
    const userId = await auth.authenticate(c.req.raw);
    if (!userId) throw new ServiceError('unauthorized', 'ログインしてください');
    // ログインの部品が見落としても、停止や退会をした会員には何もさせない。
    await core.requireMember(userId);
    return userId;
  };
  app.get('/app/me', async (c) => c.json(await core.getMe(await signedInUser(c))));
  app.patch('/app/me', async (c) => {
    const userId = await signedInUser(c);
    return c.json(await core.updateMe(userId, await body(c, updateMeInputSchema)));
  });
  app.delete('/app/me', async (c) => {
    await core.deleteMe(await signedInUser(c));
    return c.body(null, 204);
  });
  app.post('/app/me/sign-out-everywhere', async (c) => {
    await core.signOutEverywhere(await signedInUser(c));
    return c.body(null, 204);
  });
  app.get('/app/connections', async (c) =>
    c.json({ connections: await core.listConnections(await signedInUser(c)) }),
  );
  app.post('/app/connections', async (c) => {
    const userId = await signedInUser(c);
    const { gameId, origin } = await body(c, connectInputSchema);
    await core.connect(userId, gameId, origin);
    return c.body(null, 204);
  });
  app.delete('/app/connections/:gameId', async (c) => {
    await core.disconnect(await signedInUser(c), uuidParam(c, 'gameId'));
    return c.body(null, 204);
  });
  app.get('/app/orders', async (c) => {
    const before = c.req.query('before');
    const userId = await signedInUser(c);
    return c.json(await core.listHistory(userId, before === undefined ? before : asUuid(before)));
  });
  app.post('/app/sessions', async (c) => {
    const userId = await signedInUser(c);
    const { gameId, origin } = await body(c, createSessionInputSchema);
    return c.json(await core.createSession(userId, gameId, origin), 201);
  });
  // ログインの前に、どのゲームの依頼かを画面に出すために使う。
  app.get('/app/games/:gameId', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await auth.authenticate(c.req.raw);
    const { isTest } = await core.requireSite(gameId, c.req.query('origin') ?? '', userId);
    const { id, name } = await core.getGame(gameId);
    return c.json({ id, name, isTest } satisfies ScreenGameView);
  });
  app.get('/app/games/:gameId/items', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await signedInUser(c);
    return c.json({
      items: await core.listOwnItems(userId, gameId, c.req.query('origin') ?? ''),
    });
  });
  app.get('/app/games/:gameId/products/:product', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await signedInUser(c);
    const origin = c.req.query('origin') ?? '';
    return c.json(await core.getProduct(userId, gameId, c.req.param('product'), origin));
  });
  app.post('/app/orders', async (c) => {
    const userId = await signedInUser(c);
    const input = await body(c, createOrderInputSchema);
    return c.json(await core.createOrder(userId, input, idempotencyKey(c), client(c)), 201);
  });
  app.get('/app/coins', async (c) => {
    const gameId = c.req.query('gameId');
    const scope = gameId === undefined ? undefined : asUuid(gameId);
    return c.json(await core.getCoins(await signedInUser(c), scope, c.req.query('origin')));
  });
  app.post('/app/coins/orders', async (c) => {
    const userId = await signedInUser(c);
    const input = await body(c, createCoinOrderInputSchema);
    return c.json(await core.createCoinOrder(userId, input, idempotencyKey(c), client(c)), 201);
  });
  app.get('/app/orders/:orderId', async (c) =>
    c.json(await core.getOwnOrder(await signedInUser(c), uuidParam(c, 'orderId'))),
  );
  app.post('/app/orders/:orderId/checkout', async (c) =>
    c.json(await core.startCheckout(await signedInUser(c), uuidParam(c, 'orderId'), client(c))),
  );
  app.post('/app/orders/:orderId/cancel', async (c) =>
    c.json(await core.cancelOrder(await signedInUser(c), uuidParam(c, 'orderId'))),
  );

  // 開発者の管理画面から呼ぶもの。ログインした会員が、自分のゲームだけを扱う。
  const developer = async (c: Context) => core.requireDeveloper(await signedInUser(c));
  app.post('/app/developer', async (c) => {
    const userId = await signedInUser(c);
    const { name } = await body(c, registerDeveloperInputSchema);
    return c.json(await core.registerDeveloper(userId, name), 201);
  });
  app.get('/app/developer', async (c) => {
    const { developerId, name, minimumAmount } = await developer(c);
    const seller = await core.viewSeller(developerId);
    return c.json({ name, minimumAmount, seller } satisfies DeveloperView);
  });
  app.get('/app/developer/payouts', async (c) => {
    const { developerId } = await developer(c);
    return c.json({ payouts: await core.listPayouts(developerId) });
  });
  app.post('/app/developer/selling', async (c) => {
    const actor = await developer(c);
    const { country } = await body(c, startSellingInputSchema);
    return c.json(await core.startSelling(actor, country));
  });
  app.get('/app/developer/games', async (c) => {
    const { developerId } = await developer(c);
    const games = await core.listGames(developerId);
    return c.json({
      games: await Promise.all(
        games.map(async (game) => ({ ...game, testedAt: await core.testedAt(game.id) })),
      ),
    });
  });
  app.post('/app/developer/games', async (c) => {
    const actor = await developer(c);
    return c.json(await core.createGame(actor, await body(c, createGameInputSchema)), 201);
  });
  app.put('/app/developer/games/:gameId/sites', async (c) => {
    const actor = await developer(c);
    const input = await body(c, gameSitesInputSchema);
    return c.json(await core.putSites(actor, uuidParam(c, 'gameId'), input));
  });
  app.put('/app/developer/games/:gameId/catalog', async (c) => {
    const actor = await developer(c);
    const input = (await json(c)) as CatalogInput;
    return c.json({ products: await core.putCatalog(actor, uuidParam(c, 'gameId'), input) });
  });
  app.put('/app/developer/games/:gameId/products/:product', async (c) => {
    const actor = await developer(c);
    const input = await body(c, saveProductInputSchema);
    const products = await core.putProduct(
      ...([actor, uuidParam(c, 'gameId'), c.req.param('product'), input] as const),
    );
    return c.json({ products });
  });
  app.delete('/app/developer/games/:gameId/products/:product', async (c) => {
    const actor = await developer(c);
    const products = await core.stopProduct(actor, uuidParam(c, 'gameId'), c.req.param('product'));
    return c.json({ products });
  });
  // 秘密鍵を作る入口は、まだ出さない。最初の版では、商品もサイトもこの管理画面から登録する。
  app.get('/app/developer/games/:gameId/logs', async (c) => {
    const { developerId } = await developer(c);
    return c.json({ logs: await core.listAuditLogs(developerId, uuidParam(c, 'gameId')) });
  });

  // 決済会社から呼ばれるもの。重複や確認待ちも受け取れているので 200 を返し、送り直しを止める。
  app.post('/webhooks/payments/:provider', async (c) => {
    const rawBody = await c.req.text();
    const headers = c.req.raw.headers;
    return c.json(await core.handleWebhook(c.req.param('provider'), { headers, rawBody }));
  });

  app.post('/webhooks/payouts/:provider', async (c) => {
    const rawBody = await c.req.text();
    const headers = c.req.raw.headers;
    const applied = await core.handlePayoutWebhook(c.req.param('provider'), { headers, rawBody });
    return c.json({ applied });
  });

  return app;
}

function errorResponse(c: Context, { code, message, details }: ServiceError) {
  const error = { code, message, ...(details === undefined ? {} : { details }) };
  return c.json({ error } satisfies ErrorBody, statusOf[code]);
}

function bearer(c: Context): string {
  const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!token) throw new ServiceError('unauthorized', 'Authorization ヘッダーがありません');
  return token;
}

async function json(c: Context): Promise<unknown> {
  try {
    return await c.req.json<unknown>();
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new ServiceError('invalid_request', 'JSON が読めません');
    throw error;
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown, message: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ServiceError('invalid_request', message, result.error.issues);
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

const uuidParam = (c: Context, name: string) => asUuid(c.req.param(name));

function asUuid(value: string | undefined): string {
  const result = z.uuid().safeParse(value);
  if (!result.success) throw new ServiceError('not_found', '見つかりません');
  return result.data;
}
