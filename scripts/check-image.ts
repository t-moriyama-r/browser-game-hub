/**
 * 本番用のイメージを、試しの環境の設定で動かして確かめる。CI から使う。
 * 使い方: node scripts/check-image.ts <web のイメージ> <worker のイメージ> <データベースの URL>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const [web = '', worker = '', databaseUrl = ''] = process.argv.slice(2);
if (!web || !worker || !databaseUrl)
  throw new Error('イメージ2つと、データベースの URL が要ります');

const docker = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const must = (isTrue: boolean, what: string, output = '') => {
  if (!isTrue) throw new Error(`${what}\n${output}`);
  console.log(`✓ ${what}`);
};

const empty = docker('run', '--rm', web);
must(
  empty.status === 1 && empty.output.includes('AUTH_SECRET: 入っていません'),
  '設定がなければ、名前を出して止まる',
  empty.output,
);

const keys = execFileSync('docker', ['run', '--rm', web, 'keys'], { encoding: 'utf8' }).trim();
const page = 'https://hub.example.com';
// どれも見本の値。外のサービスには、つながらない。
const settings = [
  ...keys.split('\n'),
  ...['SERVICE_MODE=trial', 'SERVICE_RULES=practice', 'REVIEWER=practice'],
  ...[`SERVICE_ORIGIN=${page}`, `DATABASE_URL=${databaseUrl}`],
  ...['CLIENT_IP_HEADER=x-real-ip', 'COUNTRY_HEADER=x-country'],
  ...['STRIPE_SECRET_KEY=sk_test_example', 'STRIPE_PUBLISHABLE_KEY=pk_test_example'],
  ...['STRIPE_WEBHOOK_SECRET=whsec_example', 'STRIPE_ACCOUNT_WEBHOOK_SECRET=whsec_example'],
  ...['SMTP_HOST=127.0.0.1', 'SMTP_PORT=1', 'SMTP_USER=example', 'SMTP_PASSWORD=example'],
  ...['MAIL_FROM=a@example.com', 'SUPPORT_EMAIL=b@example.com', 'OPERATOR_EMAIL=c@example.com'],
  ...[`TERMS_URL=${page}/terms`, `PRIVACY_URL=${page}/privacy`, `SELLER_URL=${page}/seller`],
];
const env = (port: number) => [
  ...[...settings, `PORT=${port}`].flatMap((line) => ['-e', line]),
  '--network=host',
];

const migrated = docker('run', '--rm', ...env(1), web, 'migrate');
must(migrated.status === 0, 'データベースの形を作る', migrated.output);

const started: string[] = [];
/** 動かして、記録にこの文が出るまで待つ。 */
async function start(image: string, port: number, line: string, options: string[] = []) {
  const name = `check-${randomUUID()}`;
  const { status, output } = docker('run', '-d', '--name', name, ...options, ...env(port), image);
  must(status === 0, `${line} を動かす`, output);
  started.push(name);
  for (let left = 60; ; left -= 1) {
    const logs = docker('logs', name).output;
    if (logs.includes(line)) return { name, logs };
    if (left === 0) throw new Error(`「${line}」が出ません\n${logs}`);
    await sleep(500);
  }
}
const stop = (name: string) => {
  docker('stop', '--time', '30', name);
  const code = docker('inspect', '--format', '{{.State.ExitCode}}', name).output.trim();
  must(code === '0', `止める合図で、0 で終わる`, `${code}\n${docker('logs', name).output}`);
};

try {
  const secret = settings.find((line) => line.startsWith('PROXY_SECRET='))?.split('=')[1] ?? '';
  const pages = await start(web, 18_787, 'web: trial');
  const call = async (path: string, headers = {}) =>
    (await fetch(`http://127.0.0.1:18787${path}`, { headers })).status;
  must((await call('/ready')) === 200, 'データベースにつながっている');
  must((await call('/console')) === 403, 'プロキシを通らない依頼を断る');
  must((await call('/console', { 'x-proxy-secret': secret })) === 200, '管理画面を出す');
  stop(pages.name);

  // ブラウザの閉じ込めには、利用者の名前空間が要る。Docker の初めの設定では使えない。
  const open = ['--security-opt', 'seccomp=unconfined'];
  const jobs = await start(worker, 18_788, 'ブラウザを立ち上げられる', open);
  must((await fetch('http://127.0.0.1:18788/up')).status === 200, 'ワーカーが生きている');
  stop(jobs.name);
} finally {
  for (const name of started) docker('rm', '-f', name);
}
