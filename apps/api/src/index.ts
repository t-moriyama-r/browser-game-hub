import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import {
  bankHolderInputSchema,
  checkHintInputSchema,
  closingInputSchema,
  connectInputSchema,
  consumeInputSchema,
  createGameInputSchema,
  createOrderInputSchema,
  createProofInputSchema,
  renewProofInputSchema,
  gameSitesInputSchema,
  itemKeysInputSchema,
  idempotencyKeySchema,
  languageOf,
  openedOrigin,
  registerDeveloperInputSchema,
  flagInputSchema,
  reportInputSchema,
  saleLinkSchema,
  saveProductInputSchema,
  startSaleSchema,
  startSellingInputSchema,
  leaveWithInputSchema,
  recheckInputSchema,
  startCheckoutInputSchema,
  unlinkInputSchema,
  updateMeInputSchema,
  type CatalogInput,
  type DeveloperView,
  type OwnCatalogView,
  type OwnedGameView,
  type GameNameView,
  type TrialView,
  type ItemDataVersionView,
  type ScreenGameView,
  changeEmailInputSchema,
  changeEmailToSchema,
  isEmail,
  type RecheckKind,
  type SignInProvider,
  MAILS_CROWDED,
} from '@game-api/contracts';
import { SECRET_KEY_PREFIX, ServiceError, type Core } from '@game-api/core';
import { BY_CODE } from '@game-api/db';
import type { Connection, Transaction } from '@game-api/db';
import { SHARED_FOREVER, sharedFor, sharedLonger, shareOnlyMarked } from './caching.ts';
import { crowdControl, defaultCrowd, requireAwake, whenAwake, type CrowdLimits } from './crowd.ts';
import { answerErrors, asUuid, body, json, parse, uuidParam } from './request.ts';
import { oddsPage } from './odds.ts';
import { protectScreen } from './screen.ts';

export { SHARED_FOREVER, sharedFor, shareOnlyMarked } from './caching.ts';
export { defaultCrowd, type CrowdLimits } from './crowd.ts';
export { FILE_TYPES, serveParts, versionedPart, type Part } from './parts.ts';
export { answerErrors, body, parse, uuidParam } from './request.ts';
export { protectScreen } from './screen.ts';

export interface AppOptions {
  core: Core;
  /** ログインの方法。差し替えられるように、外から渡す。 */
  auth: {
    /** ログインしている会員の番号。 */
    authenticate: (request: Request) => string | null | Promise<string | null>;
    /** ログインの Cookie に署名があるか。省くと、いつも authenticate で調べる。 */
    hasSignedCookie?: (request: Request) => boolean;
    /** /auth の下への依頼。 */
    handle?: (request: Request) => Promise<Response>;
    /** 端末をすべて忘れさせた本人のブラウザだけを、覚えたままにする Cookie。hasCode は、届いた番号で確かめた人。 */
    remember?: (
      request: Request,
      userId: string,
      forget: () => Promise<void>,
      options: { hasCode: boolean },
    ) => Promise<string | null>;
    /** 取り消せない操作の前に、番号を送る。省くと、その操作は断る。 */
    sendRecheck?: (
      request: Request,
      kind: RecheckKind,
    ) => Promise<'sent' | 'crowded' | 'too_many' | 'not_sent' | 'signed_out'>;
    /** その番号を、操作と同じ処理の中で確かめる。合えば null を返す。 */
    recheck?: (
      request: Request,
      kind: RecheckKind,
      given: string,
    ) => Promise<(tx: Transaction, email: string | null) => Promise<string | null>>;
    /** アドレスを変えるための番号を、いまのアドレスと、変えた先に送る。省くと、変えられない。 */
    sendChange?: (
      request: Request,
      to: string,
    ) => Promise<'sent' | 'crowded' | 'too_many' | 'not_sent' | 'signed_out' | 'same'>;
    /** その2つを、変えるのと同じ処理の中で確かめる。両方が合えば、変えた先のアドレスを返す。 */
    recheckChange?: (
      request: Request,
      given: { current: string; next: string },
    ) => Promise<
      (
        tx: Transaction,
        email: string | null,
      ) => Promise<{ to: string } | { refused: string; which: 'current' | 'next' }>
    >;
    /** いまのログイン。省くと、外したときに、このログインも切る。 */
    sessionOf?: (request: Request) => Promise<{ id: string; openedBy: string | null } | null>;
    /** 退会の前に、つないだ SSO で入り直してもらう画面の住所と、続きに使う Cookie。使えない SSO なら null。 */
    startLeaving?: (
      request: Request,
      provider: SignInProvider,
    ) => Promise<{ url: string; cookie: string } | null>;
    /** handle が答える入口。`POST /auth/sign-out` のように書く。ほかの方法や住所は、データベースを起こさずに断る。 */
    entries?: string[];
  };
  /** 開発者のパスキー。振込先を替えるときに、本人ともう一度確かめる。省くと、運営に頼む方法だけになる。 */
  passkeys?: {
    handle: (request: Request, developerId: string, step: string) => Promise<Response>;
    canAdd: (request: Request, developerId: string) => Promise<boolean>;
    isConfirmed: (request: Request, developerId: string) => Promise<boolean>;
    /** 初めて口座を入れるブラウザに渡す Cookie を作る。 */
    startSetup: (request: Request, developerId: string) => Promise<string>;
  };
  /** 購入画面のオリジン。/app への書き込みは、ここからだけ受ける。 */
  serviceOrigin: string;
  /** 前に使っていた住所。購入画面が、いまもそこで動いている。 */
  formerOrigins?: string[];
  /**
   * 接続元。回数の上限を数えるのに使い、省くと会員とゲームだけで数える。
   * 前にプロキシを置くときは、そのプロキシが書いた値だけを返すこと。利用者が送った値を信じると、いくらでも変えられる。
   */
  clientIp?: (request: Request) => string | null;
  /**
   * 接続元の国の2文字の記号。売ってよい国かを決める。分からなければ null を返し、売らない。
   * clientIp と同じく、前に置いたプロキシか、IP アドレスから自分で調べた値だけを返すこと。
   */
  countryOf: (request: Request) => string | null;
  /** 混みすぎたときに、どこから待ってもらうか。 */
  crowd?: CrowdLimits;
  /** データベースが起きているか。省くと、いつも起きているとみなす。 */
  isAwake?: Connection['isAwake'];
  onError?: (error: unknown) => void;
}

const gameNotFound = () =>
  new ServiceError('not_found', { ja: 'ゲームが見つかりません', en: 'The game was not found' });

const guideNotFound = () =>
  new ServiceError('not_found', {
    ja: 'この説明は見つかりません。管理画面でもう一度コピーしてください',
    en: 'This guide was not found. Copy it again in the console',
  });
/** 書き方を変えただけの住所(%31 など)は、別の控えになるので受けない。 */
const guideToken = ({ req }: Context) =>
  /^\/ai\/(?:(\w+)\.txt|t\/(\w+)\.json)$/.exec(new URL(req.url).pathname)?.slice(1).find(Boolean) ??
  '';

/** 残したカードを使ってよいブラウザを見分ける Cookie。 */
const CARD_BROWSER_COOKIE = 'card-browser';

/** 何も変わっていない人の分は、データベースを使わずに答える。 */
const RENEW_PROOF = '/v1/me/proof/renew';
/** データベースを起こさずに済むことがある住所。要ると分かってから、自分で待つ。 */
const WAITS_LATER = /^\/v1\/(me\/proof\/renew|games\/[^/]+\/item-data\/version)$/;

/**
 * 課金 API。標準の Request / Response だけで動くので、Node.js でも Next.js の中でも使える。
 *
 * - /v1        ゲーム(プレイヤーのトークン)と、開発者のサーバー(秘密鍵)が呼ぶ
 * - /app       購入画面とマイページだけが呼ぶ。注文と支払いの開始ができるのはここだけ
 * - /games     誰でも開ける、提供割合のページ
 * - /ai        開発者が AI に渡す説明。URL を知っている人だけが開ける
 * - /auth      購入画面とマイページだけが呼ぶ。ログインとログアウト
 * - /webhooks  決済会社が呼ぶ
 */
export function createApp({
  core,
  auth,
  passkeys,
  serviceOrigin,
  formerOrigins = [],
  clientIp = () => null,
  countryOf,
  crowd = defaultCrowd,
  isAwake = () => Promise.resolve(true),
  onError = console.error,
}: AppOptions) {
  const app = new Hono();

  const { count, admit } = crowdControl(crowd);

  app.use(shareOnlyMarked);
  app.use(count);
  app.use(bodyLimit({ maxSize: 1024 * 1024 }));
  answerErrors(app, onError);

  app.get('/up', (c) => c.text('ok'));
  app.get('/.well-known/jwks.json', async (c) => c.json(await core.jwks()));
  app.get('/.well-known/purchase-proof-keys.json', async (c) => c.json(await core.proofKeys()));

  // お試しは、ゲームを作っている所で動く。断る返事も読めないと、SDK が空くのを待てない。
  app.use('/ai/t/*', cors({ origin: '*' }));
  // ゲームは開発者のサイトで動く。Cookie は使わないので、応答はどのサイトにも読ませてよい。
  // どのサイトのゲームかは、トークンに入れたオリジンと Origin ヘッダーを比べて確かめる。
  app.use(
    '/v1/*',
    cors({
      origin: '*',
      allowHeaders: ['authorization', 'content-type', 'idempotency-key'],
      // ゲームを開くたびに、同じことを確かめ直させない。長く書いても、2時間で切るブラウザがある。
      maxAge: 2 * 60 * 60,
    }),
  );

  // 購入画面、マイページ、管理画面から呼ぶもの。
  const ownScreenOnly: MiddlewareHandler = async (c, next) => {
    // Cookie でログインしているので、ゲームやほかのサイトから操作されないようにする。
    // 前の住所の画面からも、いまの住所は操作できない。受けるのは、開かれた住所と同じ住所の画面だけ。
    const opened = openedOrigin(c.req.url, { serviceOrigin, formerOrigins });
    if (c.req.method !== 'GET' && c.req.header('origin') !== opened) {
      throw new ServiceError('forbidden', {
        ja: '購入画面からだけ操作できます',
        en: 'This can only be done from the purchase window',
      });
    }
    await next();
  };
  app.use('/app/*', protectScreen);
  app.use('/auth/*', protectScreen);
  app.use('/app/*', ownScreenOnly);
  app.use('/auth/*', ownScreenOnly);

  // 決済会社の通知は断らない。つながるまで待ち、だめなら、向こうが送り直す。
  const awake = requireAwake(isAwake);
  // 秘密鍵がブラウザから届くのは、ゲームに書いてしまったときだけ。どの呼び出しでも、直し方を返す。
  app.use('/v1/*', async (c, next) => {
    const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (token?.startsWith(SECRET_KEY_PREFIX) && c.req.header('origin') !== undefined) {
      // 形の違う鍵と、こちらで作っていない鍵は、データベースで探さずに断る。
      if (core.isSecretKey(token)) await awake();
      await core.rejectExposedKey(token);
    }
    await next();
  });

  /** こちらで作っていない番号のゲームは、データベースに聞くまでもない。 */
  const refuseUnknownGame = (path: string) => {
    const id = /\/games\/([^/]+)/.exec(path)?.[1];
    if (id !== undefined && !core.isGameId(id)) throw gameNotFound();
  };
  /** 使えるかどうかを決めるのは、いつも、このあとのデータベース。ここでは、署名や形の違うものだけを断る。 */
  const refuse = async (c: Context) => {
    const { path, method } = c.req;
    // 購入画面が最初に開く、ゲームの案内だけは、ログインの前でも見られる。
    const isPublic = /^(GET|HEAD)$/.test(method) && /^\/app\/games\/[^/]+$/.test(path);
    if (path.startsWith('/app/') && !isPublic && auth.hasSignedCookie?.(c.req.raw) === false)
      throw notSignedIn();
    refuseUnknownGame(path);
    if (path.startsWith('/ai/') && !core.isGuideToken(guideToken(c))) throw guideNotFound();
    // 開発者のサーバーだけが呼ぶもの。商品の一覧などの公開の入口では、何が付いていても断らない。
    const isForServer =
      /^\/v1\/players\//.test(path) || (path.startsWith('/v1/') && method === 'PUT');
    const isForBoth = path.startsWith('/v1/orders/');
    if (!isForServer && !isForBoth && !path.startsWith('/v1/me/')) return;
    const token = bearer(c);
    if (isForServer || (isForBoth && token.startsWith(SECRET_KEY_PREFIX))) {
      if (!core.isSecretKey(token)) await core.authenticateSecretKey(token);
    } else {
      await core.refuseWrongToken(token, c.req.header('origin'));
    }
  };
  const waits = whenAwake(awake, { except: WAITS_LATER, refuse });
  for (const path of ['/v1/*', '/app/*', '/auth/*', '/ai/*']) app.use(path, waits);
  app.use('/games/*', async (c, next) => {
    refuseUnknownGame(c.req.path);
    await next();
  });

  const client = (c: Context) => ({
    ...{ ip: clientIp(c.req.raw), country: countryOf(c.req.raw) },
    lang: languageOf(c.req.header('accept-language')),
  });
  const player = (c: Context) => core.verifySession(bearer(c), c.req.header('origin'));
  /** 開発者のサーバー。鍵のゲームのほかは、あるかどうかも教えない。 */
  const server = async (c: Context) => {
    const key = await core.authenticateSecretKey(bearer(c));
    const gameId = c.req.param('gameId');
    if (gameId !== undefined && gameId !== key.gameId) {
      throw gameNotFound();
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

  // 開発者が URL だけを AI に渡して、読ませる説明。文章として開かせ、検索には載せない。
  app.get('/ai/:file', admit('reads'), async (c) => {
    const guide = await core.readGuide(guideToken(c));
    if (guide === null) throw guideNotFound();
    return c.body(guide, 200, {
      'content-type': 'text/plain; charset=utf-8',
      // 直したあとに、前の説明を読ませない。サーバーが止まっていても、古いものは出さない。
      'cache-control': 'public, max-age=60, stale-if-error=0',
      'x-robots-tag': 'noindex',
      'x-content-type-options': 'nosniff',
    });
  });

  // お試しの合い鍵で、ゲームのページの中の SDK が読む。
  app.get('/ai/t/:file', admit('reads'), async (c) => {
    const trial = await core.readTrial(guideToken(c));
    if (trial === null) throw guideNotFound();
    c.header('cache-control', 'public, max-age=60, stale-if-error=0');
    c.header('x-robots-tag', 'noindex');
    return c.json(trial satisfies TrialView);
  });

  // 初めての人のログインの画面に出す。だれが聞いても同じなので、配信網が控えれば、データベースは眠ったままでいられる。
  app.get('/v1/games/:gameId/name', async (c) => {
    const { name } = await core.getGame(uuidParam(c, 'gameId'));
    c.header('cache-control', sharedLonger({ browser: 300, cdn: 86_400 }));
    return c.json({ name } satisfies GameNameView);
  });

  // 攻撃力などの性能。買った人のゲームだけが聞く。中身は、買った人の鍵がないと読めない。
  app.get('/v1/games/:gameId/item-data/version', admit('reads'), async (c) => {
    refuseUnknownGame(c.req.path);
    const version = await core.itemDataVersion(uuidParam(c, 'gameId'), awake);
    // 変えた性能が、次にゲームを開いた人に届くように、短く控えさせる。
    c.header('cache-control', sharedLonger({ browser: 60, cdn: 300 }));
    return c.json({ version } satisfies ItemDataVersionView);
  });
  app.get('/v1/games/:gameId/item-data', admit('reads'), async (c) => {
    const { version, key, file } = await core.itemDataFile(uuidParam(c, 'gameId'));
    const asked = Number(c.req.query('version'));
    // 番号と署名の鍵ごとに住所が変わる。前の番号で聞かれたら、いまのものを返し、長くは控えさせない。
    // これから使う番号や鍵で聞かれたときは、控えさせない。使い始めたあとに、古いものが出てきてしまう。
    if (c.req.query('key') === key && asked <= version)
      c.header('cache-control', asked === version ? SHARED_FOREVER : sharedFor(300));
    return c.body(file, 200, { 'content-type': 'application/jwt' });
  });

  // SDK が読み込まれたときに聞く。購入画面を小窓で開いてよいサイトか。
  app.get('/v1/games/:gameId/checkout-mode', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const asked = c.req.query('origin');
    const mode = await core.getCheckoutMode(gameId, asked ?? c.req.header('origin'));
    // サイトが住所に入っていれば、同じ住所には、だれが聞いても同じ答えになる。
    // 前の sdk.js は、ヘッダーで聞いてくる。サイトの違う答えが混ざるので、控えさせない。
    if (asked !== undefined) c.header('cache-control', sharedFor(300));
    return c.json({ mode });
  });

  // ゲームから呼ぶもの。
  app.post('/v1/me/proof', admit('reads'), async (c) =>
    c.json(
      await core.createProof(await player(c), bearer(c), await body(c, createProofInputSchema)),
    ),
  );
  // トークンは要らない。証明と、端末の鍵の署名で、本人の端末と確かめる。
  app.post(RENEW_PROOF, admit('reads'), async (c) => {
    const input = await body(c, renewProofInputSchema);
    return c.json(await core.renewProof(input, c.req.header('origin'), awake));
  });
  app.post('/v1/me/items/:item/consume', async (c) => {
    const { playerId } = await player(c);
    const input = await body(c, consumeInputSchema);
    return c.json(await core.consumeItem(playerId, c.req.param('item'), input, idempotencyKey(c)));
  });
  app.get('/v1/orders/:orderId', async (c) => {
    const orderId = uuidParam(c, 'orderId');
    if (bearer(c).startsWith(SECRET_KEY_PREFIX)) {
      return c.json(await core.getOrder(orderId, { gameId: (await server(c)).gameId }));
    }
    return c.json(await core.receiveOrder((await player(c)).playerId, orderId));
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
  // 番号を受け取った人は、期限があるので、続きを通す。
  app.post('/auth/email-otp/send-verification-otp', admit('purchases'));
  app.post('/auth/link/code', admit('purchases'));
  app.post('/auth/sign-in/social', admit('purchases'));
  const { handle } = auth;
  if (handle)
    for (const entry of auth.entries ?? []) {
      const [method = '', path = ''] = entry.split(' ');
      app.on(method, path, (c) => handle(c.req.raw));
    }

  const signedInUser = async (c: Context) => {
    const userId = await auth.authenticate(c.req.raw);
    if (!userId) throw notSignedIn();
    // ログインの部品が見落としても、停止や退会をした会員には何もさせない。
    await core.requireMember(userId);
    return userId;
  };
  app.get('/app/me', async (c) => c.json(await core.getMe(await signedInUser(c))));
  app.patch('/app/me', async (c) => {
    const userId = await signedInUser(c);
    return c.json(await core.updateMe(userId, await body(c, updateMeInputSchema)));
  });
  /** 残したカードと、続けて買える枠を使うブラウザの印。どちらもなければ、いつも null。 */
  const cardBrowserOf = (c: Context) =>
    core.marksBrowsers ? (getCookie(c, CARD_BROWSER_COOKIE) ?? null) : null;
  /** 印がなければ、ここで作って渡す。画面のスクリプトからは読めない。 */
  const cardBrowser = (c: Context) => {
    const known = cardBrowserOf(c);
    if (known !== null || !core.marksBrowsers) return known;
    const made = core.newBrowserToken();
    setCookie(c, CARD_BROWSER_COOKIE, made, {
      ...{ path: '/app', httpOnly: true, sameSite: 'Strict', maxAge: 400 * 24 * 60 * 60 },
      secure: c.req.url.startsWith('https:') || serviceOrigin.startsWith('https:'),
    });
    return made;
  };
  const sentAnswer = (
    c: Context,
    sent: 'sent' | 'crowded' | 'too_many' | 'not_sent' | 'signed_out' | undefined,
  ) => {
    if (sent === 'signed_out') throw notSignedIn();
    if (sent === 'crowded') throw new ServiceError('mails_crowded', MAILS_CROWDED);
    if (sent !== 'sent') throw codeNotSent(sent);
    return c.body(null, 204);
  };
  const sendRecheck = (kind: RecheckKind) => async (c: Context) => {
    await signedInUser(c);
    return sentAnswer(c, await auth.sendRecheck?.(c.req.raw, kind));
  };
  /** 番号が合わなければ、断るわけを返す関数。操作と同じ処理の中で呼ぶ。 */
  const recheckWith = async (c: Context, kind: RecheckKind, code: string) => {
    const recheck = await auth.recheck?.(c.req.raw, kind, code);
    return async (tx: Transaction, email: string | null) => {
      const reason = recheck ? await recheck(tx, email) : 'OTP_EXPIRED';
      return reason === null ? null : codeRefused(reason);
    };
  };
  /** forget で端末をすべて忘れさせ、押したブラウザだけは覚えたままにする。 */
  const forgetOthers = async (
    c: Context,
    userId: string,
    options: { hasCode: boolean },
    forget: () => Promise<void>,
  ) => {
    const cookie = auth.remember
      ? await auth.remember(c.req.raw, userId, forget, options)
      : await forget().then(() => null);
    if (cookie) c.header('set-cookie', cookie, { append: true });
    return c.body(null, 204);
  };
  app.post('/app/me/unlink/code', sendRecheck('unlinking'));
  app.post('/app/me/unlink', async (c) => {
    const userId = await signedInUser(c);
    const { link, code } = await body(c, unlinkInputSchema);
    const recheck = await recheckWith(c, 'unlinking', code);
    const session = (await auth.sessionOf?.(c.req.raw))?.id ?? null;
    return forgetOthers(c, userId, { hasCode: true }, () =>
      core.unlink(userId, { link, session, browser: cardBrowserOf(c) }, recheck),
    );
  });
  app.post('/app/me/email/code', async (c) => {
    await signedInUser(c);
    // ログインの部品と同じく、前後の空白と大文字小文字を区別しない。
    const to = (await body(c, changeEmailToSchema)).email.trim().toLowerCase();
    if (!isEmail(to))
      throw new ServiceError('invalid_request', {
        ja: 'メールアドレスの形式が正しくありません',
        en: 'That does not look like an email address',
      });
    const sent = await auth.sendChange?.(c.req.raw, to);
    if (sent === 'same')
      throw new ServiceError('invalid_request', {
        ja: 'いまと同じアドレスです。新しいアドレスを入れてください',
        en: 'That is your current address. Please enter a new one',
      });
    return sentAnswer(c, sent);
  });
  app.post('/app/me/email', async (c) => {
    const userId = await signedInUser(c);
    const { code, newCode } = await body(c, changeEmailInputSchema);
    const recheck = await auth.recheckChange?.(c.req.raw, { current: code, next: newCode });
    const session = (await auth.sessionOf?.(c.req.raw))?.id ?? null;
    return forgetOthers(c, userId, { hasCode: true }, () =>
      core.changeEmail(userId, session, async (tx, email) => {
        const found = recheck
          ? await recheck(tx, email)
          : ({ refused: 'OTP_EXPIRED', which: 'current' } as const);
        return 'to' in found ? found : { refused: codeRefused(found.refused, found.which) };
      }),
    );
  });
  app.post('/app/me/leave/code', sendRecheck('leaving'));
  app.post('/app/me/leave/sso', async (c) => {
    await signedInUser(c);
    const { provider } = await body(c, leaveWithInputSchema);
    const started = await auth.startLeaving?.(c.req.raw, provider);
    if (!started)
      throw new ServiceError('not_found', {
        ja: 'この方法は使えません',
        en: 'This way is not available',
      });
    c.header('set-cookie', started.cookie, { append: true });
    return c.json({ url: started.url });
  });
  app.post('/app/me/leave', async (c) => {
    const userId = await signedInUser(c);
    const { code } = await body(c, recheckInputSchema);
    await core.deleteMe(userId, await recheckWith(c, 'leaving', code));
    return c.body(null, 204);
  });
  app.post('/app/me/sign-out-everywhere', async (c) => {
    const userId = await signedInUser(c);
    const by = auth.sessionOf ? await auth.sessionOf(c.req.raw) : undefined;
    if (by === null) throw notSignedIn();
    const hasCode = by?.openedBy === BY_CODE;
    return forgetOthers(c, userId, { hasCode }, () =>
      core.signOutEverywhere(userId, by, cardBrowserOf(c)),
    );
  });
  app.get('/app/me/card', async (c) => c.json(await core.viewSavedCard(await signedInUser(c))));
  // 買う前の画面に、どのカードで払うかを出す。
  app.get('/app/me/card/choice', async (c) =>
    c.json(await core.viewCardChoice(await signedInUser(c), cardBrowserOf(c))),
  );
  app.delete('/app/me/card', async (c) => {
    await core.removeSavedCard(await signedInUser(c));
    return c.body(null, 204);
  });
  app.post('/app/me/card/code', sendRecheck('card'));
  // 届いた確認コードだけで確かめる。SSO で入り直しても、カードは使えるようにしない。
  app.post('/app/me/card/use', async (c) => {
    const userId = await signedInUser(c);
    const { code } = await body(c, recheckInputSchema);
    const browser = cardBrowser(c);
    if (browser === null || !core.savesCards)
      throw new ServiceError('not_found', {
        ja: '保存したカードは使えません',
        en: 'Saved cards are not available',
      });
    await core.allowCardBrowser(userId, browser, await recheckWith(c, 'card', code));
    return c.body(null, 204);
  });
  app.get('/app/connections', async (c) =>
    c.json({ connections: await core.listConnections(await signedInUser(c)) }),
  );
  app.post('/app/connections', async (c) => {
    const userId = await signedInUser(c);
    const { gameId, origin, key } = await body(c, connectInputSchema);
    await core.connect(userId, gameId, origin);
    // 端末の鍵を結びつけるのは、本人が購入画面で押した、この入口だけ。
    return c.json(await core.createSession(userId, gameId, origin, key), 201);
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
  // ログインの前に、どのゲームの依頼かを画面に出すために使う。
  // 購入画面が、最初に呼ぶ。
  app.get('/app/games/:gameId', admit('purchases'), async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await auth.authenticate(c.req.raw);
    const { origin = '', product } = c.req.query();
    const site = await core.requireSite(gameId, origin, userId, {
      ...{ product, country: countryOf(c.req.raw) },
    });
    const { id, name } = await core.getGame(gameId);
    return c.json({ id, name, ...site } satisfies ScreenGameView);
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
  // もう一度払う前に、まだゲームに届いていない購入がないかを見る。
  app.get('/app/games/:gameId/products/:product/undelivered', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await signedInUser(c);
    const origin = c.req.query('origin') ?? '';
    return c.json({
      orders: await core.listUndelivered(userId, gameId, c.req.param('product'), origin),
    });
  });
  app.get('/app/games/:gameId/card-hold', async (c) => {
    const gameId = uuidParam(c, 'gameId');
    const userId = await signedInUser(c);
    const origin = c.req.query('origin') ?? '';
    return c.json(await core.viewCardHold(userId, gameId, origin, cardBrowserOf(c)));
  });
  app.post('/app/games/:gameId/flags', async (c) => {
    const userId = await signedInUser(c);
    const input = await body(c, flagInputSchema);
    await core.flagGame(userId, uuidParam(c, 'gameId'), input, client(c));
    return c.body(null, 204);
  });
  app.post('/app/orders/:orderId/submitted', async (c) => {
    await core.markSubmitted(await signedInUser(c), uuidParam(c, 'orderId'));
    return c.body(null, 204);
  });
  app.post('/app/orders', admit('purchases'), async (c) => {
    const userId = await signedInUser(c);
    const input = await body(c, createOrderInputSchema);
    return c.json(
      // 何も言わない前の購入画面には、残したカードを出さない。
      await core.createOrder(userId, { otherCard: true, ...input }, idempotencyKey(c), {
        ...client(c),
        browser: cardBrowserOf(c),
      }),
      201,
    );
  });
  app.get('/app/orders/:orderId', async (c) =>
    c.json(await core.getOrder(uuidParam(c, 'orderId'), { userId: await signedInUser(c) })),
  );
  app.post('/app/orders/:orderId/checkout', async (c) => {
    const userId = await signedInUser(c);
    // 前の購入画面は、中身を付けずに送ってくる。残したカードを出せる作りではないので、番号を入れてもらう。
    const hasBody = (await c.req.text()) !== '';
    const input = hasBody ? await body(c, startCheckoutInputSchema) : { otherCard: true };
    const browser = cardBrowser(c);
    const orderId = uuidParam(c, 'orderId');
    return c.json(await core.startCheckout(userId, orderId, { ...client(c), browser }, input));
  });
  app.post('/app/orders/:orderId/report', async (c) => {
    const userId = await signedInUser(c);
    const input = await body(c, reportInputSchema);
    await core.reportOrder(userId, uuidParam(c, 'orderId'), input);
    return c.body(null, 204);
  });
  app.post('/app/orders/:orderId/report/again', async (c) => {
    await core.reportAgain(await signedInUser(c), uuidParam(c, 'orderId'));
    return c.body(null, 204);
  });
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
    const { contact } = core;
    const { registered, change, passkeys: count } = await core.viewBank(developerId);
    const canAddPasskey = (await passkeys?.canAdd(c.req.raw, developerId)) ?? false;
    const bank = { registered, change, passkeys: count, canAddPasskey };
    return c.json({ name, minimumAmount, seller, bank, contact } satisfies DeveloperView);
  });
  app.get('/app/developer/sales', async (c) => {
    const { developerId } = await developer(c);
    return c.json(await core.viewSales(developerId));
  });
  app.get('/app/developer/payouts', async (c) => {
    const { developerId } = await developer(c);
    return c.json({ payouts: await core.listPayouts(developerId) });
  });
  app.post('/app/developer/closing', async (c) => {
    const actor = await developer(c);
    const { closed } = await body(c, closingInputSchema);
    return c.json(await core.setClosed(actor, closed));
  });
  app.post('/app/developer/selling', async (c) => {
    const actor = await developer(c);
    const { country } = await body(c, startSellingInputSchema);
    const started = await core.startSelling(actor, country);
    if (passkeys && started.isFirstBank)
      c.header('set-cookie', await passkeys.startSetup(c.req.raw, actor.developerId), {
        append: true,
      });
    return c.json(started);
  });
  app.post('/app/developer/bank', async (c) => {
    const actor = await developer(c);
    const isConfirmed = (await passkeys?.isConfirmed(c.req.raw, actor.developerId)) ?? false;
    return c.json({ action: await core.startBankChange(actor, { isConfirmed }) });
  });
  app.post('/app/developer/bank/check', async (c) => {
    await core.checkBankChange(await developer(c));
    return c.body(null, 204);
  });
  app.post('/app/developer/bank/request', async (c) => {
    const actor = await developer(c);
    const { holder } = await body(c, bankHolderInputSchema);
    await core.requestBankChange(actor, holder);
    return c.body(null, 204);
  });
  app.delete('/app/developer/bank/request', async (c) => {
    await core.cancelBankChange(await developer(c));
    return c.body(null, 204);
  });
  app.post('/app/developer/passkeys/:step{.+}', async (c) => {
    const { developerId } = await developer(c);
    return passkeys?.handle(c.req.raw, developerId, c.req.param('step')) ?? c.notFound();
  });
  app.get('/app/developer/games', async (c) => {
    const { developerId } = await developer(c);
    const games = await core.listGames(developerId);
    return c.json({
      games: await Promise.all(
        games.map(
          async (game) =>
            ({ ...game, testedAt: await core.testedAt(game.id) }) satisfies OwnedGameView,
        ),
      ),
    });
  });
  app.post('/app/developer/games', async (c) => {
    const actor = await developer(c);
    return c.json(await core.createGame(actor, await body(c, createGameInputSchema)), 201);
  });
  app.get('/app/developer/games/:gameId/guide', async (c) => {
    const { developerId } = await developer(c);
    return c.json(await core.viewGuide(developerId, uuidParam(c, 'gameId')));
  });
  app.post('/app/developer/games/:gameId/guide/renewal', async (c) => {
    const actor = await developer(c);
    return c.json(await core.renewGuide(actor, uuidParam(c, 'gameId')));
  });
  app.put('/app/developer/games/:gameId/sites', async (c) => {
    const actor = await developer(c);
    const input = await body(c, gameSitesInputSchema);
    return c.json(await core.putSites(actor, uuidParam(c, 'gameId'), input));
  });
  // 「この内容で売る」の画面。開いただけでは、何も登録しない。
  app.post('/app/developer/games/:gameId/sale/preview', async (c) => {
    const actor = await developer(c);
    const link = await body(c, saleLinkSchema);
    return c.json(await core.previewSale(actor, uuidParam(c, 'gameId'), link));
  });
  app.post('/app/developer/games/:gameId/sale', async (c) => {
    const actor = await developer(c);
    const input = await body(c, startSaleSchema);
    return c.json(await core.startSale(actor, uuidParam(c, 'gameId'), input));
  });
  app.put('/app/developer/games/:gameId/catalog', async (c) => {
    const actor = await developer(c);
    const input = (await json(c)) as CatalogInput;
    return c.json({ products: await core.putCatalog(actor, uuidParam(c, 'gameId'), input) });
  });
  app.get('/app/developer/games/:gameId/products', async (c) => {
    const { developerId } = await developer(c);
    const gameId = uuidParam(c, 'gameId');
    const products = await core.listOwnProducts(developerId, gameId);
    const checks = await core.viewChecks(gameId);
    return c.json({
      products: products.map((product) => ({ ...product, check: checks?.[product.id] ?? null })),
      items: await core.listGameItems(developerId, gameId),
    } satisfies OwnCatalogView);
  });
  app.post('/app/developer/games/:gameId/products/:product/check', async (c) => {
    const actor = await developer(c);
    await core.recheckProduct(actor, uuidParam(c, 'gameId'), c.req.param('product'));
    return c.body(null, 204);
  });
  app.put('/app/developer/games/:gameId/products/:product/check/hint', async (c) => {
    const actor = await developer(c);
    const { hint } = await body(c, checkHintInputSchema);
    await core.setCheckHint(actor, uuidParam(c, 'gameId'), c.req.param('product'), hint);
    return c.body(null, 204);
  });
  app.post('/app/developer/games/:gameId/products/:product/check/dismissal', async (c) => {
    const actor = await developer(c);
    await core.dismissKeepNotice(actor, uuidParam(c, 'gameId'), c.req.param('product'));
    return c.body(null, 204);
  });
  app.post('/app/developer/games/:gameId/products/:product/check/objection', async (c) => {
    const actor = await developer(c);
    await core.objectToCheck(actor, uuidParam(c, 'gameId'), c.req.param('product'));
    return c.body(null, 204);
  });
  app.post('/app/developer/games/:gameId/products/:product/resume', async (c) => {
    const actor = await developer(c);
    const products = await core.resumeProduct(
      actor,
      uuidParam(c, 'gameId'),
      c.req.param('product'),
    );
    return c.json({ products });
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
  // 開発者のブラウザの中で、品のファイルを守るときに使う。ファイルは、こちらには届かない。
  app.post('/app/developer/games/:gameId/item-keys', async (c) => {
    const actor = await developer(c);
    const { items } = await body(c, itemKeysInputSchema);
    return c.json(await core.takeItemKeys(actor, uuidParam(c, 'gameId'), items));
  });
  // 秘密鍵を作る入口は、まだ出さない。最初の版では、商品もサイトもこの管理画面から登録する。
  app.get('/app/developer/games/:gameId/logs', async (c) => {
    const { developerId } = await developer(c);
    return c.json({ logs: await core.listAuditLogs(developerId, uuidParam(c, 'gameId')) });
  });

  // 決済会社から呼ばれるもの。重複や確認待ちも受け取れているので 200 を返し、送り直しを止める。
  // 受け取って列に並べるだけで答える。片付けるのは、列から取り出した側。
  for (const from of ['payments', 'payouts'] as const) {
    app.post(`/webhooks/${from}/:provider`, async (c) => {
      const rawBody = await c.req.text();
      await core.acceptWebhook(from, c.req.param('provider'), {
        ...{ headers: c.req.raw.headers, rawBody },
      });
      return c.json({ received: true });
    });
  }
  return app;
}

const codeNotSent = (sent: 'too_many' | 'not_sent' | undefined) =>
  sent === 'too_many'
    ? new ServiceError('too_many_requests', {
        ja: '確認コードの送信回数が上限に達しました。ログアウトし、メールの確認コードでログインし直すと送れることがあります。それでも送れないときは、時間をおくか、明日もう一度お試しください',
        en: 'You have asked for too many codes. Signing out and signing in again with a code sent to your email may help. If it does not, please try again later or tomorrow',
      })
    : new ServiceError('mail_not_sent', {
        ja: '確認コードを送信できませんでした。少し待ってからもう一度お試しください',
        en: 'We could not send the code. Please wait a moment and try again',
      });

/** which は、番号を2つ入れてもらったときの、だめだったほう。 */
const codeRefused = (reason: string, which?: 'current' | 'next') => {
  const of = {
    ja: which ? { current: 'いまのアドレスに届いた', next: '新しいアドレスに届いた' }[which] : '',
    en: which ? ` sent to your ${which === 'next' ? 'new' : 'current'} address` : '',
  };
  return new ServiceError(
    'invalid_request',
    reason === 'INVALID_OTP'
      ? {
          ja: `${of.ja}確認コードが違います。メールをもう一度確認してください`,
          en: `${of.en ? 'The' : 'That'} code${of.en} is not right. Please check the email again`,
        }
      : reason === 'TOO_MANY_ATTEMPTS'
        ? {
            ja: `3回間違えたため、${of.ja || 'この'}確認コードは使えなくなりました。もう一度送ってください`,
            en: `The code${of.en} was wrong 3 times, so it no longer works. Please send a new one`,
          }
        : {
            ja: '確認コードの有効期限が切れました。もう一度送ってください',
            en: 'The code has expired. Please send a new one',
          },
  );
};

const notSignedIn = () =>
  new ServiceError('unauthorized', { ja: 'ログインしてください', en: 'Please sign in' });

function bearer(c: Context): string {
  const token = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!token)
    throw new ServiceError('unauthorized', {
      ja: 'Authorization ヘッダーがありません',
      en: 'The Authorization header is missing',
    });
  return token;
}

const idempotencyKey = (c: Context) =>
  parse(idempotencyKeySchema, c.req.header('idempotency-key'), {
    ja: 'Idempotency-Key ヘッダー(8〜200文字)が必要です',
    en: 'An Idempotency-Key header (8 to 200 characters) is required',
  });
