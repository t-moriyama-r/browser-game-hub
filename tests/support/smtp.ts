/** 手元だけで動く、偽のメールサーバー。届いたものを覚えるだけで、外へは何も送らない。 */
import { execFileSync } from 'node:child_process';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';

type Step = 'greeting' | 'EHLO' | 'STARTTLS' | 'AUTH' | 'MAIL' | 'RCPT' | 'DATA' | 'body';

/** 返事をせずに切る。 */
export const HANGUP = Symbol('hangup');
/** つないだまま、何も返さない。 */
export const SILENCE = Symbol('silence');
type Reply = string | ((line: string) => string) | typeof HANGUP | typeof SILENCE;

export interface Received {
  from: string;
  to: string[];
  /** 折り返しを戻し、日本語を読める形にした見出し。 */
  headers: [name: string, value: string][];
  text: string;
}

/** 使い捨ての証明書。鍵はメモリーの中だけにあり、ファイルには残らない。 */
export function certificate(name = 'IP:127.0.0.1') {
  const pem = execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-keyout', '-', '-days', '2', '-subj', '/CN=test'],
      ...['-addext', `subjectAltName=${name}`],
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const at = pem.indexOf('-----BEGIN CERTIFICATE');
  return { key: pem.slice(0, at), cert: pem.slice(at) };
}

export async function fakeSmtp({
  tls = certificate(),
  implicitTls = false,
  extensions = ['STARTTLS', 'AUTH PLAIN LOGIN'],
}: {
  tls?: { key: string; cert: string };
  /** 465 番のように、最初から暗号化する。 */
  implicitTls?: boolean;
  extensions?: string[];
} = {}) {
  const replies: Partial<Record<Step, Reply | undefined>> = {};
  const received: Received[] = [];
  const commands: { line: string; encrypted: boolean }[] = [];
  const sockets = new Set<Socket>();
  const secureContext = createSecureContext(tls);

  const secure = (socket: Socket, greets: boolean) => {
    const encrypted = new TLSSocket(socket, { isServer: true, secureContext });
    talk(encrypted, true, greets);
  };

  function talk(socket: Socket, encrypted: boolean, greets: boolean) {
    let buffer = '';
    let body: string[] | null = null;
    let mail = { from: '', to: [] as string[] };
    socket.on('error', () => socket.destroy());

    const answer = (step: Step, line: string, usual: string, then?: () => void) => {
      const reply = replies[step] ?? usual;
      if (reply === SILENCE) return;
      if (reply === HANGUP) return void socket.destroy();
      const words = typeof reply === 'function' ? reply(line) : reply;
      socket.write(`${words}\r\n`);
      if (/^[23]/.test(words)) then?.();
    };

    const hear = (line: string) => {
      if (body) {
        if (line !== '.') return void body.push(line.replace(/^\./, ''));
        const message = { ...mail, ...parse(body) };
        body = null;
        return answer('body', message.text, '250 2.0.0 queued', () => received.push(message));
      }
      commands.push({ line, encrypted });
      const [verb = ''] = line.toUpperCase().split(' ');
      const address = /<(.*)>/.exec(line)?.[1] ?? '';
      switch (verb) {
        case 'EHLO': {
          const offered = extensions.filter((name) => !(encrypted && name === 'STARTTLS'));
          const lines = ['fake', ...offered];
          const last = lines.length - 1;
          return answer(
            'EHLO',
            line,
            lines.map((name, i) => `250${i === last ? ' ' : '-'}${name}`).join('\r\n'),
          );
        }
        case 'STARTTLS':
          if (!extensions.includes(verb)) return void socket.write('502 5.5.1 not here\r\n');
          return answer(verb, line, '220 go ahead', () => {
            socket.removeAllListeners('data');
            secure(socket, false);
          });
        case 'AUTH':
          return answer(verb, line, '235 2.7.0 welcome');
        case 'MAIL':
          return answer(verb, line, '250 ok', () => (mail = { from: address, to: [] }));
        case 'RCPT':
          return answer(verb, line, '250 ok', () => mail.to.push(address));
        case 'DATA':
          if (mail.to.length === 0) return void socket.write('503 5.5.1 nobody\r\n');
          return answer(verb, line, '354 go ahead', () => (body = []));
        default:
          return void socket.write('250 ok\r\n');
      }
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        hear(line);
      }
    });
    if (greets) answer('greeting', '', '220 fake');
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    if (implicitTls) secure(socket, true);
    else talk(socket, false, true);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    ca: tls.cert,
    ...{ replies, received, commands },
    /** 暗号化の外で聞こえたもの。 */
    overheard: () => commands.filter(({ encrypted }) => !encrypted).map(({ line }) => line),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function parse(lines: string[]): Pick<Received, 'headers' | 'text'> {
  const blank = lines.indexOf('');
  const headers = lines
    .slice(0, blank)
    .join('\r\n')
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n')
    .map((line): [string, string] => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), decodeWords(line.slice(colon + 1).trim())];
    });
  const encoding = headers.find(([name]) => name === 'content-transfer-encoding')?.[1];
  const body = lines.slice(blank + 1).join('\r\n');
  const bytes =
    encoding === 'base64'
      ? Buffer.from(body, 'base64')
      : encoding === 'quoted-printable'
        ? unquote(body.replace(/=\r\n/g, ''))
        : Buffer.from(body, 'latin1');
  return { headers, text: bytes.toString('utf8').replace(/\r\n/g, '\n') };
}

const unquote = (text: string) =>
  Buffer.from(
    text.replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  );

/** 見出しの「=?UTF-8?B?…?=」を読める形に戻す。 */
const decodeWords = (value: string) =>
  value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?utf-8\?([bq])\?(.*?)\?=/gi, (_, kind: string, word: string) =>
      (kind.toLowerCase() === 'b'
        ? Buffer.from(word, 'base64')
        : unquote(word.replaceAll('_', ' '))
      ).toString('utf8'),
    );
