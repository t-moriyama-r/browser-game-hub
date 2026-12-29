import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { chromium } from 'playwright-core';
import { BROWSER_SECRET_HEADER, LAUNCH_OPTIONS } from './launch.ts';

export interface BrowserHostOptions {
  executablePath: string;
  /** つなぐ側と分け合う合言葉。 */
  secret: string;
  /** Chromium 自身の隔離。切ってよいのは、手元で試すときだけ。 */
  sandbox?: boolean;
  onError: (error: unknown) => void;
}

/** 同時に貸すブラウザの数。ワーカーは1つずつしか使わない。 */
const MAX_BROWSERS = 4;
/** 黙って消えた相手に気づくための、確かめの間隔(ミリ秒)。 */
const KEEP_ALIVE = 30_000;

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * 他人のゲームを開くブラウザだけを動かす場所。鍵も、データベースの場所も持たない。
 * つながるたびに新しいブラウザを立ち上げて渡し、切れたら捨てる。前のゲームのものは、何も残らない。
 */
export function createBrowserHost(options: BrowserHostOptions): Server {
  const { executablePath, sandbox = true, onError } = options;
  const expected = digest(options.secret);
  const server = createServer((request, response) => {
    const isUp = request.url === '/up';
    response.writeHead(isUp ? 200 : 404, { 'content-type': 'text/plain' });
    response.end(isUp ? 'ok' : 'Not found');
  });

  const lend = async (request: IncomingMessage, client: Socket, head: Buffer) => {
    const browser = await chromium.launchServer({
      ...{ ...LAUNCH_OPTIONS, executablePath, chromiumSandbox: sandbox },
      ...{ host: '127.0.0.1', port: 0 },
    });
    const discard = () => void browser.kill().catch(onError);
    if (client.destroyed) return discard();
    client.on('close', discard);
    const { port, pathname } = new URL(browser.wsEndpoint());
    const inner = connect(Number(port), '127.0.0.1', () => {
      const headers = [];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i] ?? '';
        // 合言葉は、ブラウザの側へ渡さない。
        if (name.toLowerCase() === BROWSER_SECRET_HEADER) continue;
        headers.push(`${name}: ${request.rawHeaders[i + 1] ?? ''}`);
      }
      inner.write(`GET ${pathname} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
      inner.write(head);
      client.pipe(inner).pipe(client);
    });
    inner.on('error', () => client.destroy());
    inner.on('close', () => client.destroy());
  };

  let lent = 0;
  server.on('upgrade', (request: IncomingMessage, socket: Socket, head: Buffer) => {
    // 相手が急に切っても、ほかの確認を止めない。
    socket.on('error', () => socket.destroy());
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
    const given = request.headers[BROWSER_SECRET_HEADER];
    if (!timingSafeEqual(digest(typeof given === 'string' ? given : ''), expected)) {
      refuse('403 Forbidden');
      return;
    }
    if (lent >= MAX_BROWSERS) {
      refuse('503 Service Unavailable');
      return;
    }
    lent += 1;
    socket.on('close', () => (lent -= 1));
    socket.setKeepAlive(true, KEEP_ALIVE);
    lend(request, socket, head).catch((error: unknown) => {
      onError(error);
      refuse('503 Service Unavailable');
    });
  });
  return server;
}
