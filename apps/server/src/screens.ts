import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { Hono, type MiddlewareHandler } from 'hono';
import { createApp, type AppOptions } from '@game-api/api';
import { CODE_MINUTES, createMemberAuth, type MemberAuthOptions } from '@game-api/auth';
import { createOperatorAuth } from '@game-api/auth/operators';
import { openedOrigin } from '@game-api/contracts';
import { accountPages, consolePages } from '@game-api/console';
import { writeLoginCode, type Core, type Mailer } from '@game-api/core';
import type { Database } from '@game-api/db';
import { operatorPages } from '@game-api/ops';
import { SERVICE_NAME, SERVICE_NAMES } from '@game-api/sdk/service';
import { windowPages, type WindowConfig } from '@game-api/window';

const root = new URL('../../../', import.meta.url);

async function bundle(entry: string): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [new URL(entry, root).pathname],
    ...{ bundle: true, write: false, minify: true, format: 'iife', target: 'es2022' },
  });
  const [file] = outputFiles;
  if (!file) throw new Error(`${entry} をまとめられませんでした`);
  return file.text;
}

export interface ServiceOptions {
  db: Database;
  core: Core;
  serviceOrigin: string;
  /** 前に使っていた住所。 */
  formerOrigins?: string[];
  authSecret: string;
  sendCode: MemberAuthOptions['sendCode'];
  google?: MemberAuthOptions['google'] | null;
  links: WindowConfig['links'];
  /** いま出している規約の版。 */
  termsVersion: string;
  clientIp?: AppOptions['clientIp'];
  countryOf: AppOptions['countryOf'];
  onError: (error: unknown) => void;
}

/** ログインの番号を、メールで送る。送る予定には入れず、その場で送って、送れなければ画面に出す。 */
export const codeSender =
  (mailer: Mailer, contact: string): MemberAuthOptions['sendCode'] =>
  ({ email, code, lang }) => {
    const sender = { serviceName: SERVICE_NAMES, contact };
    const mail = writeLoginCode({ code, minutes: CODE_MINUTES }, sender, lang);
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

/** 購入画面、マイページ、管理画面、運営の画面と、API を、1つにまとめる。 */
export async function createService(options: ServiceOptions) {
  const {
    db,
    core,
    serviceOrigin,
    formerOrigins = [],
    links,
    clientIp,
    countryOf,
    onError,
  } = options;
  const [sdk, windowScript, consoleScript, accountScript, opsScript] = await Promise.all([
    bundle('packages/sdk/src/browser.ts'),
    bundle('apps/window/src/browser.ts'),
    bundle('apps/console/src/browser.ts'),
    bundle('apps/console/src/account-browser.ts'),
    bundle('apps/ops/src/browser.ts'),
  ]);
  const known = clientIp ? { clientIp } : {};
  const auth = createMemberAuth({
    ...{
      db,
      serviceOrigin,
      formerOrigins,
      secret: options.authSecret,
      termsVersion: options.termsVersion,
      sendCode: options.sendCode,
      onError,
    },
    ...{ ...(options.google ? { google: options.google } : {}), ...known },
  });
  const operatorAuth = createOperatorAuth({
    ...{ db, serviceOrigin, serviceName: SERVICE_NAME, ...known },
  });
  const config = { serviceName: SERVICE_NAMES, google: Boolean(options.google), links };
  const app = new Hono();
  app.use(toCurrentOrigin(serviceOrigin, formerOrigins));
  app.route('/', windowPages({ sdk, script: windowScript, config }));
  app.route('/', consolePages({ script: consoleScript, config }));
  app.route('/', accountPages({ script: accountScript, config }));
  app.route(
    '/',
    operatorPages({
      ...{
        core,
        auth: operatorAuth,
        serviceOrigin,
        serviceName: SERVICE_NAME,
        script: opsScript,
        onError,
      },
    }),
  );
  app.route(
    '/',
    createApp({ ...{ core, auth, serviceOrigin, formerOrigins, countryOf, onError }, ...known }),
  );
  return { app, operatorAuth };
}
