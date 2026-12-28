/** 紹介ページの組み立てと反映。相手は、手元に立てた偽のサーバーだけ。 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { SERVICE_NAME } from '@game-api/sdk/service';
import { buildSite, deploySite, isNotSetUp, PAGES, readSettings } from '../scripts/deploy-site.ts';
import { certificate, fakeFtps } from './support/ftps.ts';

const tls = certificate();
const details = { SITE_SELLER_NAME: '見本 花子', SITE_CONTACT_EMAIL: 'help@example.com' };
const login = { user: 'deploy@example.com', password: 'p"a\\ss #:/秘密' };
const before = { 'index.html': '前の紹介', 'tokushoho.html': '前の表記' };
const path = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

afterEach(() => vi.unstubAllEnvs());

async function setup(options: Partial<Parameters<typeof fakeFtps>[0]> = {}, trusted = tls.cert) {
  const server = await fakeFtps({ ...login, tls, files: before, ...options });
  onTestFinished(server.close);
  const ca = join(mkdtempSync(join(tmpdir(), 'ca-')), 'ca.pem');
  writeFileSync(ca, trusted);
  vi.stubEnv('CURL_CA_BUNDLE', ca);
  const settings = readSettings({
    ...details,
    SITE_FTP_HOST: `127.0.0.1:${server.port}`,
    ...{ SITE_FTP_USER: login.user, SITE_FTP_PASSWORD: login.password },
  });
  return { server, settings };
}
const page = (name: string) => buildSite(details).find((built) => built.name === name)?.html ?? '';

describe('組み立て', () => {
  test('TC-16-01: 名前とアドレスを差し込み、差し込み口を残さない', () => {
    for (const { html } of buildSite(details)) {
      expect(html).toContain(SERVICE_NAME);
      expect(html).toContain('mailto:help@example.com');
      expect(html).not.toMatch(/\{\{|\}\}/);
    }
    expect(page('tokushoho.html').match(/見本 花子/g)).toHaveLength(2);
  });

  test('TC-16-02: 差し込むものに記号があっても、ページの形は壊れない', () => {
    const odd = { SITE_SELLER_NAME: '<b>"$&\'</b>', SITE_CONTACT_EMAIL: 'a&b@example.com' };
    const [, law] = buildSite(odd);
    expect(law?.html).toContain('<dd>&#60;b&#62;&#34;$&#38;&#39;&#60;/b&#62;</dd>');
  });

  test('TC-16-03: リポジトリのページに、アドレスを直に書いていない', () => {
    for (const name of [...PAGES, 'style.css']) {
      expect(readFileSync(path(`site/${name}`), 'utf8')).not.toMatch(/[\w.]+@[\w-]+\.\w+/);
    }
  });

  test('TC-16-04: ページの中のリンクは、すべて行き先がある', () => {
    const ids = [...page('index.html').matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
    for (const { html } of buildSite(details)) {
      for (const [, to = ''] of html.matchAll(/<a[^>]* href="([^"]+)"/g)) {
        if (to.startsWith('mailto:')) continue;
        const [file, id] = to.split('#');
        expect(['', ...PAGES]).toContain(file);
        if (id) expect(ids).toContain(id);
      }
    }
  });
});

describe('設定', () => {
  test('TC-16-05: 足りないものは、名前だけを知らせる', () => {
    const env = { ...details, SITE_FTP_HOST: ' ', SITE_FTP_USER: 'someone' };
    expect(() => readSettings(env)).toThrow(/^設定が足りません: SITE_FTP_HOST、SITE_FTP_PASSWORD$/);
  });

  test('TC-16-16: まだ何も設定していなければ、失敗にせずに知らせて終わる', async () => {
    expect(isNotSetUp({ SITE_FTP_HOST: ' ' })).toBe(true);
    expect(isNotSetUp({ SITE_CONTACT_EMAIL: 'a@example.com' })).toBe(false);
    const script = path('scripts/deploy-site.ts');
    const { stdout } = await promisify(execFile)(process.execPath, [script], { env: {} });
    expect(stdout).toContain('反映しませんでした: SITE_FTP_HOST、');
  });

  test('TC-16-06: 改行の入った値と、名前でないサーバーを断る', async () => {
    const { settings } = await setup();
    const env = { ...settings, SITE_FTP_PASSWORD: 'a\noutput = /tmp/x' };
    expect(() => readSettings(env)).toThrow(/^改行は入れられません: SITE_FTP_PASSWORD$/);
    for (const host of ['ftp://example.com', 'example.com/a', 'a@example.com']) {
      await expect(deploySite({ ...settings, SITE_FTP_HOST: host })).rejects.toThrow('名前だけ');
    }
  });
});

describe('反映', () => {
  test('TC-16-07: 2つのページだけを入れ替え、ほかのファイルには触らない', async () => {
    const others = { '.htaccess': '設定', 'photo.png': '写真' };
    const { server, settings } = await setup({ files: { ...before, ...others } });
    await deploySite(settings);
    expect(Object.fromEntries(server.files)).toEqual({
      ...others,
      ...Object.fromEntries(buildSite(details).map(({ name, html }) => [name, html])),
    });
    expect(server.commands.filter(({ line }) => /^(DELE|RMD|MKD)/.test(line))).toEqual([]);
  });

  test('TC-16-08: 暗号化してから、名前とパスワードを送る', async () => {
    const { server, settings } = await setup();
    await deploySite(settings);
    const plain = server.commands.filter(({ encrypted }) => !encrypted);
    expect(new Set(plain.map(({ line }) => line.split(' ')[0]))).toEqual(new Set(['AUTH']));
    expect(server.commands.map(({ line }) => line)).toContain('PROT P');
  });

  test('TC-16-09: 暗号化を断る相手には、名前もパスワードも送らない', async () => {
    const { server, settings } = await setup({ plain: true });
    await expect(deploySite(settings)).rejects.toThrow('接続に失敗しました');
    expect(server.commands.filter(({ line }) => /^(USER|PASS)/.test(line))).toEqual([]);
  });

  test.each([
    ['信じられない', certificate().cert, tls],
    ['別の名前の', undefined, certificate('DNS:other.example.com')],
  ])('TC-16-10: %s証明書の相手には、何も送らない', async (_, trusted, shown) => {
    const { server, settings } = await setup({ tls: shown }, trusted ?? shown.cert);
    await expect(deploySite(settings)).rejects.toThrow('接続に失敗しました');
    expect(server.commands.filter(({ line }) => /^(USER|PASS)/.test(line))).toEqual([]);
  });

  test('TC-16-11: パスワードが違えば止まり、知らせにパスワードを出さない', async () => {
    const { server, settings } = await setup({ password: 'other' });
    const failed = await deploySite(settings).catch((error: unknown) => String(error));
    expect(failed).toContain('接続に失敗しました');
    expect(failed).not.toContain(login.password);
    expect(Object.fromEntries(server.files)).toEqual(before);
  });

  test.each([
    ['サーバー全体が見える', { ...before, public_html: '' }],
    ['表記のページがない、別のサイトの', { 'index.html': '別のサイト' }],
    ['空の', {}],
  ])('TC-16-12: %sフォルダーには、何も書かない', async (_, files) => {
    const { server, settings } = await setup({ files });
    await expect(deploySite(settings)).rejects.toThrow('紹介ページのフォルダーではありません');
    expect(Object.fromEntries(server.files)).toEqual(files);
  });

  test.each(['STOR', 'middle', 'RNTO'] as const)(
    'TC-16-13: 送信が %s で失敗しても、公開中のページは前のまま',
    async (refuse) => {
      const { server, settings } = await setup({ refuse });
      await expect(deploySite(settings)).rejects.toThrow('に失敗しました');
      expect(Object.fromEntries(server.files)).toMatchObject(before);
      // 残った書きかけは、次に反映できたときに消える。
      const again = await setup({ files: Object.fromEntries(server.files) });
      await deploySite(again.settings);
      expect([...again.server.files.keys()].sort()).toEqual([...PAGES].sort());
    },
  );

  test('TC-16-14: 届いた中身が違えば、入れ替えずに、失敗として知らせる', async () => {
    const { server, settings } = await setup({ corrupt: true });
    await expect(deploySite(settings)).rejects.toThrow('index.html が、送ったものと違います');
    expect(Object.fromEntries(server.files)).toMatchObject(before);
  });
});

test('TC-16-15: 反映は develop だけで動き、プルリクエストでは動かない', () => {
  const workflow = readFileSync(path('.github/workflows/deploy-site.yml'), 'utf8');
  expect(workflow).not.toMatch(/^\s*(pull_request|pull_request_target|workflow_run)\b/m);
  expect(workflow).toContain('branches: [develop]');
  expect(workflow).toContain("if: ${{ github.ref == 'refs/heads/develop' }}");
  expect(workflow).toContain('environment: site');
  for (const [, used = ''] of workflow.matchAll(/uses: \S+@(\S+)/g)) {
    expect(used).toMatch(/^[0-9a-f]{40}$/);
  }
  const others = readFileSync(path('.github/workflows/test.yml'), 'utf8');
  expect(others).not.toContain('secrets.');
});
