import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { createApp, type AppOptions } from '@game-api/api';
import { CODE_MINUTES, createMemberAuth, type MemberAuthOptions } from '@game-api/auth';
import { createOperatorAuth } from '@game-api/auth/operators';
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
  authSecret: string;
  sendCode: MemberAuthOptions['sendCode'];
  google?: MemberAuthOptions['google'] | null;
  links: WindowConfig['links'];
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

/** 購入画面、マイページ、管理画面、運営の画面と、API を、1つにまとめる。 */
export async function createService(options: ServiceOptions) {
  const { db, core, serviceOrigin, links, clientIp, countryOf, onError } = options;
  const [sdk, windowScript, consoleScript, accountScript, opsScript] = await Promise.all([
    bundle('packages/sdk/src/browser.ts'),
    bundle('apps/window/src/browser.ts'),
    bundle('apps/console/src/browser.ts'),
    bundle('apps/console/src/account-browser.ts'),
    bundle('apps/ops/src/browser.ts'),
  ]);
  const known = clientIp ? { clientIp } : {};
  const auth = createMemberAuth({
    ...{ db, serviceOrigin, secret: options.authSecret, sendCode: options.sendCode, onError },
    ...{ ...(options.google ? { google: options.google } : {}), ...known },
  });
  const operatorAuth = createOperatorAuth({
    ...{ db, serviceOrigin, serviceName: SERVICE_NAME, ...known },
  });
  const config = { serviceName: SERVICE_NAMES, google: Boolean(options.google), links };
  const app = new Hono();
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
  app.route('/', createApp({ ...{ core, auth, serviceOrigin, countryOf, onError }, ...known }));
  return { app, operatorAuth };
}
