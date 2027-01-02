import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { html } from 'hono/html';
import {
  answerErrors,
  body,
  parse,
  protectScreen,
  serveParts,
  uuidParam,
  versionedPart,
} from '@game-api/api';
import { signLink, signRefundsLink } from '@game-api/approve/links';
import { isForStatement } from '@game-api/auth/approvals';
import type { OperatorAuth } from '@game-api/auth/operators';
import {
  approvePayoutInputSchema,
  approveRefundsInputSchema,
  bankAnswerInputSchema,
  checkDecisionInputSchema,
  otherRefundInputSchema,
  reasonInputSchema,
  flagAnswerInputSchema,
  holdAnswerInputSchema,
  reportAnswerInputSchema,
  saleCountryInputSchema,
  payoutStatementInputSchema,
  salesLimitInputSchema,
  stopTargetSchema,
  switchInputSchema,
  type SignedStatement,
} from '@game-api/contracts';
import { ServiceError, statementChallenge, type Core } from '@game-api/core';

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const stylesheet = readFileSync(
  fileURLToPath(import.meta.resolve('@game-api/console/style.css')),
  'utf8',
);

/** 運営の画面が読み込むファイル。 */
export const operatorParts = (script: string) => ({
  script: versionedPart('ops', 'ops.js', script),
  style: versionedPart('ops', 'style.css', stylesheet),
});

export interface OperatorPagesOptions {
  core: Core;
  auth: Pick<OperatorAuth, 'authenticate' | 'handle'>;
  /** 振込の承認の画面の住所。 */
  approveOrigin: string;
  serviceOrigin: string;
  serviceName: string;
  /** browser.ts をまとめたもの。 */
  script: string;
  onError?: (error: unknown) => void;
}

/**
 * 運営の画面と、その API。会員のログインでは入れない。
 * ほかの部品とは別の入れ物なので、開ける場所を社内だけに絞るときは、これだけを別に出せばよい。
 */
export function operatorPages(options: OperatorPagesOptions) {
  const {
    core,
    auth,
    approveOrigin,
    serviceOrigin,
    serviceName,
    script,
    onError = console.error,
  } = options;
  const parts = operatorParts(script);
  const pages = new Hono();
  const app = new Hono().basePath('/ops');
  answerErrors(app, onError);
  app.use(protectScreen);

  app.get('/', (c) => {
    c.header('content-security-policy', POLICY);
    c.header('cache-control', 'no-store');
    return c.html(
      html`<!doctype html>
        <html lang="ja">
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width" />
            <meta name="robots" content="noindex" />
            <title>${serviceName}の運営</title>
            <link rel="stylesheet" href="${parts.style.path}" />
          </head>
          <body>
            <main></main>
            <script src="${parts.script.path}"></script>
          </body>
        </html>`,
    );
  });
  app.post('/auth/*', (c) => auth.handle(c.req.raw));

  /** 入口を足したときに付け忘れないように、API の下はすべてここを通す。 */
  const operator = new WeakMap<Request, { operatorId: string; name: string }>();
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.header('origin') !== serviceOrigin) {
      throw new ServiceError('forbidden', {
        ja: '運営の画面からだけ操作できます',
        en: 'This can only be done from the operator screen',
      });
    }
    const who = await auth.authenticate(c.req.raw);
    if (!who)
      throw new ServiceError('unauthorized', { ja: 'ログインしてください', en: 'Please sign in' });
    operator.set(c.req.raw, who);
    await next();
    c.header('cache-control', 'no-store');
  });
  const me = (c: Context) => {
    const who = operator.get(c.req.raw);
    if (!who)
      throw new ServiceError('unauthorized', { ja: 'ログインしてください', en: 'Please sign in' });
    return who;
  };
  /** 誰が、なぜするか。理由が空なら、ここで断る。 */
  const because = async (c: Context) => ({
    ...{ operatorId: me(c).operatorId, reason: (await body(c, reasonInputSchema)).reason },
  });
  const query = (c: Context) => (c.req.query('q') ?? '').trim();

  app.get('/api/me', (c) => c.json({ name: me(c).name }));
  app.get('/api/todos', async (c) => c.json({ todos: await core.listTodos() }));
  app.get('/api/orders', async (c) => c.json({ orders: await core.findOrders(query(c)) }));
  app.get('/api/games', async (c) => c.json({ games: await core.findGames(query(c)) }));
  app.get('/api/members', async (c) => c.json({ member: await core.findMember(query(c)) }));
  app.get('/api/payouts', async (c) =>
    c.json({
      ...{ payouts: await core.listAllPayouts(), run: await core.lastPayoutRun() },
      registerUrl: approveOrigin,
    }),
  );
  app.get('/api/countries', async (c) => c.json({ countries: await core.listSaleCountries() }));
  app.get('/api/stops', async (c) => c.json({ stops: await core.listServiceStops() }));
  app.get('/api/losses', async (c) => c.json({ losses: await core.viewLosses() }));
  app.get('/api/logs', async (c) => c.json({ logs: await core.listAllLogs() }));

  app.post('/api/payments/:provider/:event/reviewed', async (c) => {
    await core.markReviewed(c.req.param('provider'), c.req.param('event'), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/orders/:id/refund', async (c) => {
    await core.requestRefund(uuidParam(c, 'id'), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/orders/:id/refunded', async (c) => {
    // 返し方が理由になる。口座の番号などを書けないように、文は受け取らない。
    const { method } = await body(c, otherRefundInputSchema);
    await core.recordOtherRefund(uuidParam(c, 'id'), method, me(c));
    return c.body(null, 204);
  });
  app.post('/api/orders/:id/reviewed', async (c) => {
    await core.markOrderReviewed(uuidParam(c, 'id'), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/orders/:id/restore', async (c) => {
    await core.restoreRefundedShare(uuidParam(c, 'id'), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/orders/:id/card', async (c) => {
    await core.allowStoppedCard(uuidParam(c, 'id'), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/mails/:id/retry', async (c) => {
    await core.settleMail(uuidParam(c, 'id'), 'mail.retried', await because(c));
    return c.body(null, 204);
  });
  app.post('/api/mails/:id/reviewed', async (c) => {
    await core.settleMail(uuidParam(c, 'id'), 'mail.reviewed', await because(c));
    return c.body(null, 204);
  });
  // 承認は、中身を書いた文に、別の住所の画面で署名してもらって残す。送るのは、別に動く振込のプログラム。
  app.post('/api/payouts/:id/statement', async (c) => {
    const shown = await body(c, payoutStatementInputSchema);
    const statement = await core.preparePayout(uuidParam(c, 'id'), shown);
    return c.json({ url: signLink(approveOrigin, statement) });
  });
  /** だれの署名かは、ここでは分からない。別の画面や別の文の署名を取り違えたときだけ、早く知らせる。 */
  const requireSigned = (signed: SignedStatement) => {
    if (isForStatement(approveOrigin, statementChallenge(signed.statement), signed)) return;
    throw new ServiceError('invalid_request', {
      ja: '承認の画面の署名ではありません。もう一度承認してください',
      en: 'This was not signed on the approval page. Please approve it again',
    });
  };
  app.get('/api/refunds', async (c) => {
    const refunds = await core.listWaitingRefunds();
    const list = refunds.map(({ order, refunded, amount, loss }) => ({
      order,
      refunded,
      amount,
      loss,
    }));
    return c.json({ refunds, url: list.length > 0 ? signRefundsLink(approveOrigin, list) : null });
  });
  app.post('/api/refunds/approve', async (c) => {
    const { reason, signed } = await body(c, approveRefundsInputSchema);
    requireSigned(signed);
    await core.approveRefunds({ operatorId: me(c).operatorId, reason }, signed);
    return c.body(null, 204);
  });
  app.post('/api/payouts/:id/approve', async (c) => {
    const { reason, bankChangedAt, signed } = await body(c, approvePayoutInputSchema);
    requireSigned(signed);
    const by = { operatorId: me(c).operatorId, reason };
    await core.approvePayout(uuidParam(c, 'id'), by, { bankChangedAt }, signed);
    return c.body(null, 204);
  });
  app.post('/api/games/:id/sales', async (c) => {
    const { on, reason } = await body(c, switchInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    const id = uuidParam(c, 'id');
    await (on ? core.resumeSales(id, by) : core.stopSales(id, by));
    return c.body(null, 204);
  });
  app.post('/api/games/:id/holds', async (c) => {
    const { answer, reason, ...seen } = await body(c, holdAnswerInputSchema);
    const until = new Date(seen.until);
    const stoppedAt = seen.stoppedAt === null ? null : new Date(seen.stoppedAt);
    const by = { operatorId: me(c).operatorId, reason };
    await core.settleHolds(uuidParam(c, 'id'), { answer, until, stoppedAt }, by);
    return c.body(null, 204);
  });
  app.post('/api/games/:id/flags', async (c) => {
    const { answer, until, reason } = await body(c, flagAnswerInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.settleFlags(uuidParam(c, 'id'), { answer, until: new Date(until) }, by);
    return c.body(null, 204);
  });
  app.post('/api/stops/:target', async (c) => {
    const target = parse(stopTargetSchema, c.req.param('target'), {
      ...{ ja: '止めるものの名前が違います', en: 'Unknown thing to stop' },
    });
    const { on, reason } = await body(c, switchInputSchema);
    await core.switchService(target, on, { operatorId: me(c).operatorId, reason });
    return c.body(null, 204);
  });
  app.post('/api/countries/:code', async (c) => {
    const { reason, ...input } = await body(c, saleCountryInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.setSaleCountry(c.req.param('code'), input, by);
    return c.body(null, 204);
  });
  app.post('/api/products/:id/check', async (c) => {
    const { on, restore, seen, reason, ...note } = await body(c, checkDecisionInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.decideCheck(uuidParam(c, 'id'), on, by, { restore, note, seen });
    return c.body(null, 204);
  });
  app.post('/api/products/:id/check/repeat', async (c) => {
    await core.repeatCheck(uuidParam(c, 'id'), await because(c));
    return c.body(null, 204);
  });
  app.get('/api/products/:id/runs', async (c) =>
    c.json(await core.listCheckRuns(uuidParam(c, 'id'))),
  );
  app.post('/api/runs/:id/view', async (c) => {
    await core.openPictures(uuidParam(c, 'id'), me(c));
    return c.body(null, 204);
  });
  const pictureOf = (c: Context) => ({
    ...{ runId: uuidParam(c, 'id'), pictureId: uuidParam(c, 'picture') },
  });
  // 置き場所へのリンクは渡さず、ログインしている運営の人にだけ、ここから中身を返す。
  app.get('/api/runs/:id/pictures/:picture', async (c) => {
    const jpeg = await core.readPicture(pictureOf(c), me(c));
    return c.body(new Uint8Array(jpeg), 200, {
      ...{ 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff' },
      'content-security-policy': "default-src 'none'; sandbox",
    });
  });
  app.post('/api/runs/:id/pictures/:picture/remove', async (c) => {
    await core.removePicture(pictureOf(c), await because(c));
    return c.body(null, 204);
  });
  app.post('/api/products/:id/reports', async (c) => {
    const { answer, seen, reason, ...note } = await body(c, reportAnswerInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.settleReports(uuidParam(c, 'id'), { answer, seen }, by, note);
    return c.body(null, 204);
  });
  app.post('/api/developers/:id/limit', async (c) => {
    const { limit, reason } = await body(c, salesLimitInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.setMonthlySalesLimit(uuidParam(c, 'id'), limit, by);
    return c.body(null, 204);
  });
  app.post('/api/developers/:id/bank', async (c) => {
    const { answer, at, reason } = await body(c, bankAnswerInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.answerBankChange(uuidParam(c, 'id'), { answer, at }, by);
    return c.body(null, 204);
  });
  app.post('/api/members/:id/purchases', async (c) => {
    const { on, reason } = await body(c, switchInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.setPurchasesBlocked(uuidParam(c, 'id'), !on, by);
    return c.body(null, 204);
  });
  app.post('/api/members/:id/status', async (c) => {
    const { on, reason } = await body(c, switchInputSchema);
    const by = { operatorId: me(c).operatorId, reason };
    await core.setMemberStatus(uuidParam(c, 'id'), on ? 'active' : 'suspended', by);
    return c.body(null, 204);
  });
  app.post('/api/members/:id/email', async (c) =>
    c.json({ email: await core.revealEmail(uuidParam(c, 'id'), await because(c)) }),
  );
  serveParts(pages, Object.values(parts));
  pages.route('/', app);
  return pages;
}
