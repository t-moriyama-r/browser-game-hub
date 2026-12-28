/** 手元だけで動く、偽のFTPサーバー。ファイルはメモリーの中だけに置く。 */
import { execFileSync } from 'node:child_process';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';

/** 使い捨ての証明書。 */
export function certificate(name = 'IP:127.0.0.1') {
  const pem = execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-keyout', '-', '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=${name}`],
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const at = pem.indexOf('-----BEGIN CERTIFICATE');
  return { key: pem.slice(0, at), cert: pem.slice(at) };
}

const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, '127.0.0.1', () => done((server.address() as AddressInfo).port)),
  );

export async function fakeFtps(options: {
  tls: { key: string; cert: string };
  user: string;
  password: string;
  files: Record<string, string>;
  /** 暗号化を断る。 */
  plain?: boolean;
  /** 書き込みを、始まる前か途中で断る。 */
  refuse?: 'STOR' | 'middle' | 'RNTO';
  /** 受け取った中身を変えてしまう。 */
  corrupt?: boolean;
}) {
  const files = new Map(Object.entries(options.files));
  const commands: { line: string; encrypted: boolean }[] = [];
  const sockets = new Set<Socket>();
  const secureContext = createSecureContext(options.tls);
  const secure = (socket: Socket) => new TLSSocket(socket, { isServer: true, secureContext });
  const keep = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
  };

  function talk(socket: Socket, encrypted: boolean) {
    let data: Promise<Socket> | undefined;
    let renaming = '';
    let user = '';
    let loggedIn = false;
    const say = (line: string) => socket.write(`${line}\r\n`);

    const send = async (text: string) => {
      say('150 ok');
      const to = await data;
      to?.end(text, () => say('226 done'));
    };
    const receive = async (name: string) => {
      say('150 ok');
      const from = await data;
      const chunks: Buffer[] = [];
      from?.on('data', (chunk: Buffer) => chunks.push(chunk));
      from?.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const half = options.refuse === 'middle';
        files.set(name, half ? text.slice(0, 100) : options.corrupt ? `${text}<!-- -->` : text);
        say(half ? '451 broken' : '226 done');
        from.end();
      });
    };

    const answer = async (line: string) => {
      commands.push({ line, encrypted });
      const [verb = '', ...rest] = line.split(' ');
      const value = rest.join(' ');
      if (verb === 'AUTH') {
        if (options.plain) return say('502 no');
        say('234 ok');
        socket.removeAllListeners('data');
        const inner = secure(socket);
        keep(inner);
        return talk(inner, true);
      }
      if (verb === 'USER') {
        user = value;
        return say('331 password');
      }
      if (verb === 'PASS') {
        loggedIn = user === options.user && value === options.password;
        return say(loggedIn ? '230 ok' : '530 wrong');
      }
      if (verb === 'QUIT') return say('221 bye');
      if (['PBSZ', 'PROT', 'TYPE'].includes(verb)) return say('200 ok');
      if (!loggedIn) return say('530 login first');
      if (verb === 'PWD') return say('257 "/"');
      if (verb === 'SIZE') return say(`213 ${Buffer.byteLength(files.get(value) ?? '')}`);
      if (verb === 'EPSV') {
        const server = createServer();
        data = new Promise((done) =>
          server.once('connection', (raw) => {
            keep(raw);
            server.close();
            const inner = secure(raw);
            keep(inner);
            // 握手が終わる前に閉じると、空の返事のときに、途中で切れたと見なされる。
            inner.once('secure', () => done(inner));
          }),
        );
        return say(`229 ok (|||${await listen(server)}|)`);
      }
      if (verb === 'NLST') return send([...files.keys()].map((name) => `${name}\r\n`).join(''));
      if (verb === 'RETR') return send(files.get(value) ?? '');
      if (verb === 'STOR') return options.refuse === verb ? say('553 no') : receive(value);
      if (verb === 'RNFR') {
        renaming = value;
        return say('350 ok');
      }
      if (verb === 'RNTO') {
        if (options.refuse === verb) return say('553 no');
        files.set(value, files.get(renaming) ?? '');
        files.delete(renaming);
        return say('250 ok');
      }
      return say('502 no');
    };

    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let at = buffer.indexOf('\r\n'); at >= 0; at = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        void answer(line);
      }
    });
  }

  const server = createServer((socket) => {
    keep(socket);
    talk(socket, false);
    socket.write('220 hello\r\n');
  });
  const port = await listen(server);
  return {
    ...{ port, files, commands },
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
