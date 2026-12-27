/**
 * 開発とテスト用の使い捨て PostgreSQL。
 * DATABASE_URL があればそれを使い、なければ手元の PostgreSQL を一時フォルダで起動する。
 */
import { execFileSync } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TemporaryPostgres {
  url: string;
  stop: () => void;
}

export async function startPostgres(): Promise<TemporaryPostgres> {
  if (process.env.DATABASE_URL) return { url: process.env.DATABASE_URL, stop: () => undefined };

  const bin = findBinaries();
  const dir = mkdtempSync(join(tmpdir(), 'game-api-pg-'));
  const isRoot = process.getuid?.() === 0;
  if (isRoot) chownSync(dir, Number(run('id', ['-u', 'postgres'])), -1);

  // PostgreSQL は root では起動できない。
  const asPostgres = (command: string, args: string[]) =>
    isRoot
      ? run('runuser', ['-u', 'postgres', '--', join(bin, command), ...args])
      : run(join(bin, command), args);

  const data = join(dir, 'data');
  const port = await freePort();
  asPostgres('initdb', ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-sync']);
  asPostgres('pg_ctl', [
    ...['-D', data, '-w', '-l', join(dir, 'log')],
    ...[
      '-o',
      `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`,
    ],
    'start',
  ]);

  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    stop: () => {
      asPostgres('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim();
}

function findBinaries(): string {
  const root = '/usr/lib/postgresql';
  const versions = existsSync(root) ? readdirSync(root).sort((a, b) => Number(b) - Number(a)) : [];
  const candidates = [
    ...versions.map((v) => join(root, v, 'bin')),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const found = candidates.find((dir) => existsSync(join(dir, 'initdb')));
  if (!found) {
    throw new Error(
      'PostgreSQL が見つかりません。DATABASE_URL に空のデータベースを指定してください',
    );
  }
  return found;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
