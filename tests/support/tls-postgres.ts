import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { promisify } from 'node:util';
import { onTestFinished } from 'vitest';

const run = promisify(execFile);

/** 初めの1通には種類の文字がなく、あとの分には付く。長さは、長さの4バイトを含む。 */
async function readMessage(socket: Socket, hasType: boolean): Promise<Buffer> {
  let data = Buffer.alloc(0);
  const head = hasType ? 1 : 0;
  while (data.length < head + 4 || data.length < head + data.readInt32BE(head)) {
    const chunk = socket.read() as Buffer | null;
    if (chunk) data = Buffer.concat([data, chunk]);
    else await once(socket, 'readable');
  }
  return data;
}

/**
 * 暗号の通信と、つなぐたびに作る合言葉を求めるデータベース。中身は、テスト用のデータベースへそのまま渡す。
 * 証明書は localhost のもので、root を信じる相手だけがつなげる。
 */
export async function tlsPostgres(url: string) {
  const folder = await mkdtemp(join(tmpdir(), 'tls-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const [keyFile, root] = [join(folder, 'key.pem'), join(folder, 'root.pem')];
  await run('openssl', [
    ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
    ...['-keyout', keyFile, '-out', root, '-days', '2', '-subj', '/CN=localhost'],
    ...['-addext', 'subjectAltName=DNS:localhost'],
  ]);
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(root)]);
  const { hostname, port, pathname, username } = new URL(url);
  const passwords: string[] = [];
  const sockets = new Set<Socket>();
  const door = createServer((raw) => {
    sockets.add(raw);
    raw.on('error', () => undefined);
    void (async () => {
      await readMessage(raw, false);
      raw.write('S');
      const socket = new TLSSocket(raw, { isServer: true, key, cert });
      socket.on('error', () => undefined);
      const startup = await readMessage(socket, false);
      // 合言葉を、そのまま送るように求める。
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
      const answer = await readMessage(socket, true);
      passwords.push(answer.subarray(5, -1).toString());
      const inside = connect(Number(port), hostname);
      inside.on('error', () => undefined);
      inside.write(startup);
      socket.pipe(inside).pipe(socket);
    })();
  }).listen(0, 'localhost');
  await once(door, 'listening');
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    door.close();
  });
  const at = `postgres://${username}@localhost:${(door.address() as AddressInfo).port}${pathname}`;
  return { url: at, root, passwords };
}
