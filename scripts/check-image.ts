/**
 * 本番用のイメージを、試しの環境の設定で動かして確かめる。CI から使う。
 * 使い方: node scripts/check-image.ts <サービスのイメージ> <ブラウザのイメージ> <データベースの URL>
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { SDK_PATH } from '@game-api/contracts';
import { bundleScripts } from '@game-api/server';
import { whyDifferent } from './check-sdk.ts';

const [service = '', browser = '', databaseUrl = ''] = process.argv.slice(2);
if (!service || !browser || !databaseUrl)
  throw new Error('イメージ2つと、データベースの URL が要ります');

const docker = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const must = (isTrue: boolean, what: string, output = '') => {
  if (!isTrue) throw new Error(`${what}\n${output}`);
  console.log(`✓ ${what}`);
};

const empty = docker('run', '--rm', service);
must(
  empty.status === 1 && empty.output.includes('AUTH_SECRET: 入っていません'),
  '設定がなければ、名前を出して止まる',
  empty.output,
);

const keys = execFileSync('docker', ['run', '--rm', service, 'keys'], { encoding: 'utf8' }).trim();
const page = 'https://hub.example.com';
// どれも見本の値。外のサービスには、つながらない。
const settings = [
  ...keys.split('\n'),
  ...['SERVICE_MODE=trial', 'SERVICE_RULES=practice', 'REVIEWER=practice', 'SITE_LIST=practice'],
  ...[`SERVICE_ORIGIN=${page}`, 'APPROVE_ORIGIN=https://approve.example.com'],
  `DATABASE_URL=${databaseUrl}`,
  ...['CLIENT_IP_HEADER=x-real-ip', 'COUNTRY_HEADER=x-country'],
  ...['STRIPE_SECRET_KEY=sk_test_example', 'STRIPE_PUBLISHABLE_KEY=pk_test_example'],
  ...['STRIPE_WEBHOOK_SECRET=whsec_example', 'STRIPE_ACCOUNT_WEBHOOK_SECRET=whsec_example'],
  ...['SMTP_HOST=127.0.0.1', 'SMTP_PORT=1', 'SMTP_USER=example', 'SMTP_PASSWORD=example'],
  ...['MAIL_FROM=a@example.com', 'SUPPORT_EMAIL=b@example.com', 'OPERATOR_EMAIL=c@example.com'],
  'BROWSER_URL=ws://browser.example.com:18789',
  'TERMS_VERSION=2027-01-01',
  ...[`TERMS_URL=${page}/terms`, `PRIVACY_URL=${page}/privacy`, `SELLER_URL=${page}/seller`],
];
const env = (port: number) => [
  ...[...settings, `PORT=${port}`].flatMap((line) => ['-e', line]),
  '--network=host',
  // 本番と同じく、名前でつなぐ。
  '--add-host=browser.example.com:127.0.0.1',
];

const migrated = docker('run', '--rm', ...env(1), service, 'migrate');
must(migrated.status === 0, 'データベースの形を作る', migrated.output);

const started: string[] = [];
/** 動かして、記録にこの文が出るまで待つ。 */
async function start(image: string, role: string, line: string, options: string[]) {
  const name = `check-${randomUUID()}`;
  const { status, output } = docker('run', '-d', '--name', name, ...options, image, role);
  must(status === 0, `${role} を動かす`, output);
  started.push(name);
  for (let left = 60; ; left -= 1) {
    const logs = docker('logs', name).output;
    if (logs.includes(line)) return name;
    if (left === 0) throw new Error(`「${line}」が出ません\n${logs}`);
    await sleep(500);
  }
}
const stop = (name: string) => {
  docker('stop', '--time', '30', name);
  const code = docker('inspect', '--format', '{{.State.ExitCode}}', name).output.trim();
  must(code === '0', '止める合図で、0 で終わる', `${code}\n${docker('logs', name).output}`);
};
const valueOf = (name: string) => settings.find((line) => line.startsWith(`${name}=`)) ?? '';

try {
  // 組み立てる道具を動かなくしておく。作っておいたものを使っていなければ、起動しない。
  const pages = await start(service, 'web', 'web: trial', [
    ...[...env(18_787), '-e', 'ESBUILD_BINARY_PATH=/bin/false'],
  ]);
  const secret = valueOf('PROXY_SECRET').slice('PROXY_SECRET='.length);
  const call = async (path: string, headers = {}) =>
    (await fetch(`http://127.0.0.1:18787${path}`, { headers })).status;
  must((await call('/ready')) === 200, 'データベースにつながっている');
  must((await call('/console')) === 403, 'プロキシを通らない依頼を断る');
  must((await call('/console', { 'x-proxy-secret': secret })) === 200, '管理画面を出す');
  // イメージの中と外で別々に作った sdk.js が、同じになる。1日1回の照合は、これに頼っている。
  const get = (path: string) =>
    fetch(`http://127.0.0.1:18787${path}`, { headers: { 'x-proxy-secret': secret } });
  const { keys: proofKeys } = (await (
    await get('/.well-known/purchase-proof-keys.json')
  ).json()) as { keys: { kid: string }[] };
  const { sdk: own } = await bundleScripts();
  const served = await (await get(SDK_PATH)).text();
  const difference = whyDifferent({ own, served, keys: proofKeys.map(({ kid }) => kid) });
  must(
    difference === null,
    'イメージが配る sdk.js は、このコミットから作ったもの',
    difference ?? '',
  );
  const list = docker('exec', pages, 'cat', '/app/built/files.json').output;
  const { files } = JSON.parse(list) as { files: { path: string }[] };
  const answers = await Promise.all(
    files.map(({ path }) => call(path, { 'x-proxy-secret': secret })),
  );
  must(
    files.length > 0 && answers.every((status) => status === 200),
    'イメージの中に作っておいた画面の部品を、同じ住所で出す',
    list,
  );
  stop(pages);

  // ブラウザの閉じ込めには、利用者の名前空間が要る。Docker の初めの設定では使えないので、
  // 鍵を持たないこの入れ物だけ、設定をゆるめる。ほかの権限はすべて外し、書き込みも一時の場所だけにする。
  const isolated = [
    ...['--security-opt', 'seccomp=unconfined', '--security-opt', 'no-new-privileges'],
    ...['--cap-drop', 'ALL', '--read-only', '--tmpfs', '/tmp', '--shm-size', '512m'],
    '--network=host',
  ];
  const host = await start(browser, 'browser', 'browser: ', [
    ...[...isolated, '-e', valueOf('BROWSER_SECRET'), '-e', 'PORT=18789'],
  ]);
  const jobs = await start(service, 'worker', 'ブラウザを使える', env(18_788));
  must((await fetch('http://127.0.0.1:18788/up')).status === 200, 'ワーカーが生きている');
  stop(jobs);

  // 中継を通して、本物のゲームのように開いて押す。
  const play = (from: string) => `
    import { ChromiumRunner } from '/app/packages/checks/src/chromium-runner.ts';
    import { trySample } from '/app/packages/checks/src/sample.ts';
    const page = '<meta charset=utf-8><button onclick="this.textContent = 2">押す</button>' +
      '<script>new WebSocket("wss://play.example.com/room")</script>';
    const trial = { owned: [], buys: null, open: [], use: [], seed: 1, now: 1.8e12 };
    const runner = new ChromiumRunner({
      globalName: 'gameShop',
      browser: ${from},
    });
    const [trace] = await runner.run({
      url: 'https://game.example.com/', sdkUrls: ['https://hub.example.com/v1/sdk.js'],
      trials: [trial, trial],
      fetchFile: () => Promise.resolve({ body: Buffer.from(page), contentType: 'text/html' }),
    });
    console.log(JSON.stringify(trace.moments.map(({ lines }) => lines)), trace.refused);
    console.log('sample', await trySample(runner, ['https://hub.example.com/v1/sdk.js']));`;
  const playWith = (from: string) =>
    docker(
      ...['run', '--rm', ...env(1), '--entrypoint', 'node', service],
      ...['--input-type=module', '-e', play(from)],
    );
  const played = playWith(
    '{ endpoint: process.env.BROWSER_URL, secret: process.env.BROWSER_SECRET }',
  );
  must(played.output.includes('押す'), '別の入れ物のブラウザで、ゲームを開く', played.output);
  must(played.output.includes('play.example.com'), '頼んだサーバーを記録する', played.output);
  must(played.output.includes('sample true'), '見本のゲームで、品が渡る', played.output);
  await sleep(1_000);
  const left = docker('exec', host, 'sh', '-c', 'cat /proc/[0-9]*/stat').output;
  must(!/\((chrom|cat)[^)]*\) Z|\(chrom/.test(left), '終わったブラウザが残っていない', left);
  stop(host);

  // 1回だけ貸して捨てる置き方。置き場所の代わりに、合図をこちらから送る。
  const once = await start(browser, 'browser', 'browser: ', [
    ...isolated,
    ...['-e', 'PORT=18791', '-e', 'BROWSER_HOOKS_PORT=18792'],
  ]);
  const signal = async (name: string, body = '{}') =>
    (
      await fetch(`http://127.0.0.1:18792/aws/lambda-microvms/runtime/v1/${name}`, {
        ...{ method: 'POST', body },
      })
    ).status;
  must((await signal('ready')) === 200, '写しを取ってよいと答える');
  must((await signal('validate')) === 200, 'ブラウザ自身の守りを切らずに、立ち上げられる');
  const given = randomBytes(32).toString('hex');
  must((await signal('run', JSON.stringify({ runHookPayload: given }))) === 200, '合言葉を渡す');
  const borrow = `{ borrow: async () => ({
    endpoint: 'ws://127.0.0.1:18791',
    headers: { 'x-browser-secret': '${given}' },
    discard: async () => console.log('捨てる'),
  }), onError: console.error }`;
  const first = playWith(borrow);
  must(
    first.output.includes('押す') && first.output.includes('捨てる'),
    '1回目は、ゲームを開いて、終わったら捨てる',
    first.output,
  );
  const second = playWith(borrow);
  must(
    second.status !== 0 && !second.output.includes('押す') && second.output.includes('捨てる'),
    '2回目は、同じ合言葉でも貸さない',
    second.output,
  );
  stop(once);
} finally {
  for (const name of started) docker('rm', '-f', name);
}
