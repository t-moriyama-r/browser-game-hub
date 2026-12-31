import type { SqsEvent } from '@game-api/aws';
import { workMessages } from '@game-api/aws';
import type { Core } from '@game-api/core';
import type { Connection } from '@game-api/db';
import type { Hono } from 'hono';
import {
  coreFrom,
  mailerFor,
  openDatabase,
  payOut,
  requireItemSecret,
  runCommand,
} from './commands.ts';
import { requestFrom, resultFrom, type UrlEvent, type UrlResult } from './function-url.ts';
import { report } from './report.ts';
import { readSettings, SettingsError, type Env, type Settings } from './settings.ts';
import { createWeb } from './web.ts';
import { revokerFrom, rounds, sweep } from './worker.ts';

/** Lambda が渡すもののうち、使う所。 */
export interface LambdaContext {
  getRemainingTimeInMillis: () => number;
}

/** 前の依頼からこれだけ空いたら、残っている接続は切れているかもしれないので、使わない。データベースの側が切るより短くする。 */
const FRESH_MS = 30_000;
/** 止められる前に、新しい仕事を始めるのをやめる。残りは次に動いたものがする。 */
const STOP_BEFORE = 5 * 60_000;
/** `command` で動かせるもの。鍵を作る `keys` は、値がこちらに残らないように、手元で動かす。 */
const COMMANDS = ['migrate', 'invite', 'remove', 'recover', 'settle', 'requeue', 'public-key'];

interface Service {
  settings: Settings;
  connection: Connection;
  core: Core;
  /** 画面と API は、使う関数だけが組み立てる。 */
  web: () => Promise<Hono>;
}

/**
 * Lambda で動かすときの入口。web は関数 URL、jobs は SQS、sweep と payout は決まった時刻、command は運営の人が手で呼ぶ。
 * 起動の途中で止められても、誤った設定を直しても、次の依頼で初めから組み立て直せるように、初めの依頼が来てから作る。
 */
export function createHandlers(readEnv: () => Promise<Env>, readPayoutEnv = readEnv) {
  let made: Promise<Service> | null = null;
  let usedAt = 0;

  const make = async (): Promise<Service> => {
    const settings = readSettings(await readEnv());
    const connection = openDatabase(settings);
    const core = coreFrom(settings, connection);
    let app: Promise<Hono> | null = null;
    const web = () =>
      (app ??= createWeb({
        ...{ settings, connection, core, mailer: mailerFor(settings), hasReady: false },
      }));
    return { settings, connection, core, web };
  };

  /** 1つの依頼の間だけ service を貸す。Lambda は、次の依頼まで時計ごと止まる。 */
  const using = async <T>(run: (service: Service) => Promise<T>): Promise<T> => {
    made ??= make();
    try {
      const service = await made.catch((error: unknown) => {
        made = null;
        throw error;
      });
      if (Date.now() - usedAt > FRESH_MS) await service.connection.dropIdle();
      return await run(service);
    } finally {
      usedAt = Date.now();
    }
  };

  /** 投げた誤りは、Lambda がそのまま記録に書く。会員の値が残らないように、わけは自分で書き、投げるのは名前だけにする。 */
  const failure = (job: string, error: unknown): Error => {
    report(error, job);
    return new Error(`${job} でつまずきました。わけは、すぐ前の記録にあります`);
  };

  return {
    web: async (event: UrlEvent): Promise<UrlResult> => {
      const plain = (text: string, status: number) =>
        resultFrom(new Response(text, { status, headers: { 'cache-control': 'no-store' } }));
      const request = requestFrom(event);
      if (!request) return plain('Bad Request', 400);
      try {
        return await using(async ({ web }) => resultFrom(await (await web()).fetch(request)));
      } catch (error) {
        report(error, 'web');
        return plain('Internal Server Error', 500);
      }
    },

    jobs: async (event: SqsEvent, context: LambdaContext) => {
      const { signal, clear } = stopSignal(context);
      try {
        return await using(({ core, settings }) => {
          const { queue } = settings.aws;
          if (!queue) throw new SettingsError(['QUEUE_URL: 入っていません']);
          return workMessages(event, {
            urls: { jobs: queue.jobs, checks: queue.checks },
            run: (job) => core.runJob(job, { signal }),
            onError: (error) => report(error, 'queue'),
          });
        });
      } catch (error) {
        throw failure('jobs', error);
      } finally {
        clear();
      }
    },

    sweep: async (_event: unknown, context: LambdaContext): Promise<void> => {
      const { signal, clear } = stopSignal(context);
      try {
        await using(async ({ core, connection, settings }) => {
          await requireItemSecret(core).catch((error: unknown) => report(error, 'item-secret'));
          const { db } = connection;
          const revoker = revokerFrom(settings, db, report);
          const failed = await sweep(rounds({ core, db, revoker }), signal, report);
          if (failed.length > 0) throw new Error(`見回りでつまずいた仕事: ${failed.join(', ')}`);
        });
      } catch (error) {
        throw failure('sweep', error);
      } finally {
        clear();
      }
    },

    /** 決まった時刻にだけ動く。ほかの関数からも、外からも呼べない。頼みの中身は見ない。 */
    payout: async (_event: unknown, context: LambdaContext): Promise<void> => {
      const { signal, clear } = stopSignal(context);
      try {
        await payOut(await readPayoutEnv(), { signal });
      } catch (error) {
        throw failure('payout', error);
      } finally {
        clear();
      }
    },

    /** `{"args": ["invite", "名前"]}` で呼ぶ。答えは記録に残さず、呼んだ人にだけ返す。 */
    command: async ({ args }: { args?: unknown }): Promise<{ ok: boolean; output: string }> => {
      const lines: string[] = [];
      try {
        if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string'))
          throw new SettingsError(['{"args": ["migrate"]} の形で呼んでください']);
        if (!COMMANDS.includes(args[0] ?? ''))
          throw new SettingsError([`ここで動かせるのは ${COMMANDS.join('、')} です`]);
        await runCommand(args, await readEnv(), (text) => lines.push(text));
        return { ok: true, output: lines.join('\n') };
      } catch (error) {
        if (error instanceof SettingsError) return { ok: false, output: error.message };
        throw failure('command', error);
      }
    },
  };
}

/** 止められる少し前に合図を出す。短く区切った関数では、半分を過ぎたところで出す。 */
function stopSignal({ getRemainingTimeInMillis }: LambdaContext) {
  const stopping = new AbortController();
  const left = getRemainingTimeInMillis();
  const timer = setTimeout(() => stopping.abort(), left - Math.min(STOP_BEFORE, left / 2));
  return { signal: stopping.signal, clear: () => clearTimeout(timer) };
}
