import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { shareOnlyMarked } from '@game-api/api';
import type { Core, Mailer } from '@game-api/core';
import type { Database } from '@game-api/db';
import { clientIpFrom, countryFrom, requireProxy } from './proxy.ts';
import { report } from './report.ts';
import { readScripts } from './scripts.ts';
import { codeSender, createService } from './screens.ts';
import type { Settings } from './settings.ts';

/** 画面と API。前に置いたプロキシを通った依頼だけを受ける。 */
export async function createWeb({
  settings,
  db,
  core,
  mailer,
}: {
  settings: Settings;
  db: Database;
  core: Core;
  mailer: Mailer;
}): Promise<Hono> {
  const { proxy, origin, formerOrigins, authSecret, google, links, supportEmail } = settings;
  const { builtDir } = settings;
  const { app } = await createService({
    ...(builtDir ? { scripts: await readScripts(builtDir) } : {}),
    ...{
      db,
      core,
      serviceOrigin: origin,
      formerOrigins,
      authSecret,
      google,
      links,
      termsVersion: settings.termsVersion,
      onError: report,
    },
    sendCode: codeSender(mailer, supportEmail),
    ...{ clientIp: clientIpFrom(proxy), countryOf: countryFrom(proxy) },
  });
  const web = new Hono();
  web.use(shareOnlyMarked);
  // 置き場所の側が、プロキシを通らずに見に来る。どちらも、中の事情は返さない。
  web.get('/up', (c) => c.text('ok'));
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
  web.route('/', app);
  return web;
}
