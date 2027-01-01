import { randomUUID } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import { createApp, type AppOptions } from '@game-api/api';
import {
  CODE_MINUTES,
  createMemberAuth,
  type CodeLimits,
  type MemberAuthOptions,
} from '@game-api/auth';
import { createDeveloperPasskeys } from '@game-api/auth/developers';
import { createOperatorAuth } from '@game-api/auth/operators';
import { openedOrigin, type SignInProvider } from '@game-api/contracts';
import { accountPages, consolePages } from '@game-api/console';
import { ServiceError, writeLoginCode, type Core, type Mailer } from '@game-api/core';
import type { Connection, Database } from '@game-api/db';
import { operatorPages } from '@game-api/ops';
import { fillSettings } from '@game-api/sdk/proof';
import { SERVICE_NAME, SERVICE_NAMES } from '@game-api/sdk/service';
import { windowPages, type WindowConfig } from '@game-api/window';
import { logCodeTrouble } from './report.ts';
import { bundleScripts, type Scripts } from './scripts.ts';

export interface ServiceOptions {
  db: Database;
  core: Core;
  serviceOrigin: string;
  /** 運営が振込を承認する画面の住所。 */
  approveOrigin: string;
  /** 前に使っていた住所。 */
  formerOrigins?: string[];
  authSecret: string;
  sendCode: MemberAuthOptions['sendCode'];
  /** 確認コードを送る回数。 */
  codeLimits: CodeLimits;
  providers?: MemberAuthOptions['providers'];
  links: WindowConfig['links'];
  /** いま出している規約の版。 */
  termsVersion: string;
  clientIp?: AppOptions['clientIp'];
  countryOf: AppOptions['countryOf'];
  isAwake?: Connection['isAwake'];
  onError: (error: unknown) => void;
  /** 作っておいたスクリプト。省くと、その場で組み立てる。 */
  scripts?: Scripts;
}

/** 確認コードを、メールで送る。送る予定には入れず、その場で送って、送れなければ画面に出す。 */
export const codeSender =
  (mailer: Mailer, contact: string): MemberAuthOptions['sendCode'] =>
  ({ email, code, lang, origin, linking, before }) => {
    const sender = { serviceName: SERVICE_NAMES, contact };
    const mail = writeLoginCode(
      { code, minutes: CODE_MINUTES, origin, linking, before },
      sender,
      lang,
    );
    return mailer.send({ id: randomUUID(), to: email, ...mail });
  };

/** 前の住所で動かすのは、ゲームに組み込んだものだけ。人が開くページは、いまの住所へ移す。 */
export const toCurrentOrigin = (
  serviceOrigin: string,
  formerOrigins: string[],
): MiddlewareHandler => {
  return async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    const isPage = ['/console', '/account', '/ops'].includes(pathname);
    const isFormer = openedOrigin(c.req.url, { serviceOrigin, formerOrigins }) !== serviceOrigin;
    if (isPage && c.req.method === 'GET' && isFormer) {
      return c.redirect(`${serviceOrigin}${pathname}${search}`);
    }
    await next();
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** 証明の公開鍵と、サーバーの今日の日付を入れた SDK。中身は1日に1回だけ変わるので、配信網もブラウザも控えられる。 */
export function sdkWith(core: Pick<Core, 'proofKeys'>, script: string): () => Promise<string> {
  const keys = core
    .proofKeys()
    .then((found) => found.keys.map(({ kid = '', x = '', y = '' }) => ({ kid, x, y })));
  let ready = { today: NaN, script: '' };
  return async () => {
    const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    if (ready.today !== today)
      ready = { today, script: fillSettings(script, { keys: await keys, today }) };
    return ready.script;
  };
}

/** SSO で確かめ直した会員を消す。確かめられなければ、何も消さずに false を返す。 */
export const leaveWith =
  (core: Pick<Core, 'deleteMe'>): NonNullable<MemberAuthOptions['onLeave']> =>
  async (userId, confirm) => {
    const refused = new ServiceError('unauthorized', {
      ja: '確かめられませんでした',
      en: 'We could not confirm it',
    });
    try {
      await core.deleteMe(userId, async (tx) => ((await confirm(tx)) ? null : refused));
      return true;
    } catch (error) {
      if (error instanceof ServiceError) return false;
      throw error;
    }
  };

/** 購入画面、マイページ、管理画面、運営の画面と、API を、1つにまとめる。 */
export async function createService(options: ServiceOptions) {
  const {
    db,
    core,
    serviceOrigin,
    formerOrigins = [],
    links,
    providers = {},
    clientIp,
    countryOf,
    onError,
    isAwake,
  } = options;
  const scripts = options.scripts ?? (await bundleScripts());
  const known = clientIp ? { clientIp } : {};
  const auth = createMemberAuth({
    ...{
      db,
      serviceOrigin,
      formerOrigins,
      secret: options.authSecret,
      termsVersion: options.termsVersion,
      sendCode: options.sendCode,
      onNewDevice: core.postNewLogin,
      onLinked: core.postLinked,
      onLeave: leaveWith(core),
      limits: options.codeLimits,
      mailShare: core.mailShare,
      onCodeTrouble: logCodeTrouble,
      hasBought: (userId, tx) => core.hasBought(userId, tx),
      onError,
    },
    ...{ providers, ...known },
  });
  const operatorAuth = createOperatorAuth({
    ...{ db, serviceOrigin, serviceName: SERVICE_NAME },
    ...(clientIp ? { visitor: { clientIp, secret: options.authSecret } } : {}),
  });
  const passkeys = createDeveloperPasskeys({
    ...{ db, serviceOrigin, serviceName: SERVICE_NAME, addPasskey: core.addPasskey },
  });
  const shown = (order: SignInProvider[]) => ({
    ...{ serviceName: SERVICE_NAMES, links },
    providers: order.filter((provider) => providers[provider]),
  });
  // 遊ぶ人は LINE、作る人は Google を持っていることが多い。
  const [forPlayers, forDevelopers] = [
    shown(['line', 'google', 'github']),
    shown(['google', 'github', 'line']),
  ];
  const app = new Hono();
  app.use(toCurrentOrigin(serviceOrigin, formerOrigins));
  app.route(
    '/',
    windowPages({ sdk: sdkWith(core, scripts.sdk), script: scripts.window, config: forPlayers }),
  );
  app.route('/', consolePages({ script: scripts.console, config: forDevelopers }));
  app.route('/', accountPages({ script: scripts.account, config: forPlayers }));
  app.route(
    '/',
    operatorPages({
      ...{
        core,
        auth: operatorAuth,
        approveOrigin: options.approveOrigin,
        serviceOrigin,
        serviceName: SERVICE_NAME,
        script: scripts.ops,
        onError,
      },
    }),
  );
  app.route(
    '/',
    createApp({
      ...{ core, auth, passkeys, serviceOrigin, formerOrigins, countryOf, onError },
      ...{ ...known, ...(isAwake ? { isAwake } : {}) },
    }),
  );
  return { app, operatorAuth };
}
