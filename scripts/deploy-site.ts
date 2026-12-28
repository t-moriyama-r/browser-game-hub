/**
 * 紹介ページ(site/)を組み立てて、公開中のサーバーへ送る。GitHub Actions が動かす。
 *
 * 部品は入れずに、Node.js と curl だけで動かす。送り先のパスワードを、よその部品に触らせないため。
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SDK_GLOBAL, SERVICE_NAME } from '../packages/sdk/src/service.ts';

/** 書き換えるファイルは、この2つだけ。 */
export const PAGES = ['index.html', 'tokushoho.html'] as const;

/** 公開リポジトリに書かず、反映するときに差し込むもの。 */
const DETAILS = ['SITE_SELLER_NAME', 'SITE_CONTACT_EMAIL'] as const;
const SERVER = ['SITE_FTP_HOST', 'SITE_FTP_USER', 'SITE_FTP_PASSWORD'] as const;

type Name = (typeof DETAILS)[number] | (typeof SERVER)[number];
type Settings = Record<Name, string>;

/** まだ何も設定していないか。1つでも入っていれば、入れ忘れとして readSettings が止める。 */
export const isNotSetUp = (env: NodeJS.ProcessEnv) =>
  [...SERVER, ...DETAILS].every((name) => !env[name]?.trim());

/** 足りないものは、名前だけを知らせる。 */
export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const names = [...SERVER, ...DETAILS];
  const settings = names.map((name) => [name, env[name]?.trim() ?? ''] as const);
  const missing = settings.filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) throw new Error(`設定が足りません: ${missing.join('、')}`);
  // 改行があると、curl への頼みごとが増えてしまう。
  const broken = settings.filter(([, value]) => /\p{Cc}/u.test(value)).map(([name]) => name);
  if (broken.length) throw new Error(`改行は入れられません: ${broken.join('、')}`);
  return Object.fromEntries(settings) as Settings;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function buildSite(details: Pick<Settings, (typeof DETAILS)[number]>) {
  const read = (name: string) =>
    readFileSync(new URL(`../site/${name}`, import.meta.url), 'utf8').trim();
  const values: Record<string, string> = {
    STYLE: read('style.css'),
    SERVICE_NAME: escape(SERVICE_NAME),
    SDK_GLOBAL: escape(SDK_GLOBAL),
    SELLER_NAME: escape(details.SITE_SELLER_NAME),
    CONTACT_EMAIL: escape(details.SITE_CONTACT_EMAIL),
  };
  return PAGES.map((name) => {
    const html = read(name).replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`${name} の {{${key}}} に入れるものがありません`);
      return value;
    });
    return { name, html: `${html}\n` };
  });
}

/** curl の設定の書き方に合わせる。パスワードは引数に出さず、標準入力で渡す。 */
const quote = (text: string) => `"${text.replace(/[\\"]/g, '\\$&')}"`;

const run = promisify(execFile);

/** 1回つないで、することを頼む。暗号化できない相手と、証明書を確かめられない相手には、何も送らない。 */
async function ftp(settings: Settings, what: string, path: string, ...options: string[]) {
  const { SITE_FTP_HOST: host, SITE_FTP_USER: user, SITE_FTP_PASSWORD: password } = settings;
  const config = [
    ...['silent', 'show-error', 'ssl-reqd', 'tlsv1.2', 'connect-timeout = 20', 'max-time = 90'],
    `url = ${quote(`ftp://${host}/${path}`)}`,
    `user = ${quote(`${user}:${password}`)}`,
    ...options,
  ].join('\n');
  const curl = run('curl', ['--disable', '--config', '-']);
  curl.child.stdin?.end(config);
  try {
    return (await curl).stdout;
  } catch (error) {
    const { stderr = '' } = error as { stderr?: string };
    throw new Error(`${what}に失敗しました: ${stderr.trim()}`, { cause: error });
  }
}

export async function deploySite(settings: Settings) {
  if (!/^[\w.-]+(:\d+)?$/.test(settings.SITE_FTP_HOST)) {
    throw new Error('SITE_FTP_HOST には、サーバーの名前だけを入れてください');
  }
  const pages = buildSite(settings);

  // ほかのサイトを書き換えないよう、紹介ページのフォルダーだけに入れるアカウントかを先に見る。
  const list = await ftp(settings, '接続', '', 'list-only');
  const found = list.split(/\r?\n/).map((name) => name.replace(/^\.?\//, ''));
  const elsewhere = PAGES.filter((name) => !found.includes(name));
  if (elsewhere.length || found.includes('public_html')) {
    throw new Error(
      '送り先が、紹介ページのフォルダーではありません。FTPアカウントの「ディレクトリ」を確かめてください',
    );
  }

  const work = mkdtempSync(join(tmpdir(), 'site-'));
  try {
    // 壊れたページを見せないよう、2つとも別の名前で送り、読み返して同じだと確かめてから入れ替える。
    for (const { name, html } of pages) {
      const file = join(work, name);
      writeFileSync(file, html);
      await ftp(settings, `${name} の送信`, `${name}.uploading`, `upload-file = ${quote(file)}`);
      if ((await ftp(settings, `${name} の確認`, `${name}.uploading`)) !== html) {
        throw new Error(`${name} が、送ったものと違います`);
      }
    }
    const swaps = PAGES.flatMap((name) => [`RNFR ${name}.uploading`, `RNTO ${name}`]);
    const swap = swaps.map((command) => `quote = ${quote(command)}`);
    await ftp(settings, 'ページの入れ替え', '', 'list-only', ...swap);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    if (isNotSetUp(process.env)) {
      const names = [...SERVER, ...DETAILS].join('、');
      console.log(`::notice::まだ何も設定されていないので、反映しませんでした: ${names}`);
    } else {
      await deploySite(readSettings(process.env));
      console.log(`反映しました: ${PAGES.join('、')}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
