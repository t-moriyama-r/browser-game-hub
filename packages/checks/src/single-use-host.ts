import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createBrowserHost, launchChromium, type BrowserHostOptions } from './browser-host.ts';

/** AWS の Lambda MicroVM が、決まった時に呼ぶ道。 */
const HOOKS = '/aws/lambda-microvms/runtime/v1/';
/** 合言葉の長さの下限。短いと、当てられる。 */
const SHORTEST = 32;
const LONGEST_BODY = 16 * 1024;

export type SingleUseOptions = Omit<BrowserHostOptions, 'secret' | 'uses'>;

/**
 * 1回だけブラウザを貸して、機械ごと捨てる置き方。
 * 機械は、作っておいた写しから、確認のたびに新しく始まる。写しはどの確認でも同じなので、合言葉は入れておけない。
 * 始まったときに `run` で受け取り、初めの1回だけを通す。
 *
 * 合図の口(hooks)は、ブラウザの口とは別のポートに開ける。外からは、ブラウザの口にしか届かないようにする。
 */
export function createSingleUseHost(options: SingleUseOptions): { browser: Server; hooks: Server } {
  const { executablePath, sandbox = true, onError, launch = launchChromium } = options;
  let secret: string | null = null;

  const answers: Record<string, (body: string) => Promise<number> | number> = {
    // 写しを取ってよいか。ブラウザは立ち上げておかない。写しに入ると、どの確認でも同じ状態から始まってしまう。
    ready: () => 200,
    // 写しから始めた機械で、本当に貸せるか。守りを切らないと動かない置き場所なら、ここで写しが不合格になる。
    validate: async () => {
      await (await launch({ executablePath, sandbox })).kill();
      return 200;
    },
    run: (body) => {
      const given = payloadOf(body);
      if (given === null) return 400;
      // 2回目は、初めの相手から機械を奪おうとしている。
      if (secret !== null) return 409;
      secret = given;
      return 200;
    },
  };

  const hooks = createServer((request, response) => {
    const { method, url = '' } = request;
    const name = url.startsWith(HOOKS) ? url.slice(HOOKS.length) : '';
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined;
    const reply = (status: number) => response.writeHead(status).end();
    if (method !== 'POST' || !answer) {
      reply(404);
      return;
    }
    bodyOf(request)
      .then(answer)
      .then(reply)
      .catch((error: unknown) => {
        onError(error);
        reply(500);
      });
  });
  return { hooks, browser: createBrowserHost({ ...options, secret: () => secret, uses: 1 }) };
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request.setEncoding('utf8') as AsyncIterable<string>) {
    body += chunk;
    if (body.length > LONGEST_BODY) throw new Error('合図の中身が大きすぎます');
  }
  return body;
}

/** `run` の中身から、合言葉を取り出す。形が違えば null。 */
function payloadOf(body: string): string | null {
  try {
    const { runHookPayload } = JSON.parse(body) as { runHookPayload?: unknown };
    return typeof runHookPayload === 'string' && runHookPayload.length >= SHORTEST
      ? runHookPayload
      : null;
  } catch {
    return null;
  }
}
