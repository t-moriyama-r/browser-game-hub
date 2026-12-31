import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { shareOnlyMarked } from '@game-api/api';
import type { Core, Mailer } from '@game-api/core';
import type { Connection } from '@game-api/db';
import { clientIpFrom, countryFrom, requireProxy, restoreHost } from './proxy.ts';
import { report } from './report.ts';
import { readScripts } from './scripts.ts';
import { codeSender, createService } from './screens.ts';
import type { Settings } from './settings.ts';

/** 画面と API。前に置いたプロキシを通った依頼だけを受ける。 */
export async function createWeb({
  settings,
  connection: { db, isAwake },
  core,
  mailer,
  hasReady = true,
}: {
  settings: Settings;
  connection: Pick<Connection, 'db' | 'isAwake'>;
  core: Core;
  mailer: Mailer;
  /** データベースまで見る `/ready` を置くか。見に来る人がいない置き場所では、他人がデータベースを起こせるだけになる。 */
  hasReady?: boolean;
}): Promise<Hono> {
  const {
    proxy,
    origin,
    approveOrigin,
    formerOrigins,
    authSecret,
    providers,
    links,
    supportEmail,
  } = settings;
  const { builtDir } = settings;
  const { app } = await createService({
    ...(builtDir ? { scripts: await readScripts(builtDir) } : {}),
    ...{
      db,
      core,
      isAwake,
      serviceOrigin: origin,
      approveOrigin,
      formerOrigins,
      authSecret,
      providers,
      links,
      termsVersion: settings.termsVersion,
      onError: report,
    },
    sendCode: codeSender(mailer, supportEmail),
    codeLimits: settings.rules.codes,
    ...{ clientIp: clientIpFrom(proxy), countryOf: countryFrom(proxy) },
  });
  const web = new Hono();
  web.use(shareOnlyMarked);
  // 置き場所の側が、プロキシを通らずに見に来る。どちらも、中の事情は返さない。
  web.get('/up', (c) => c.text('ok'));
  if (hasReady)
    web.get('/ready', async (c) => {
      try {
        await db.execute(sql`select 1`);
        return c.text('ok');
      } catch (error) {
        report(error);
        return c.text('unavailable', 503);
      }
    });
  web.use(requireProxy(proxy));
  // 合言葉を確かめる前の住所は、誰でも書ける。
  web.use(restoreHost(proxy));
  web.route('/', app);
  return web;
}
