/** 品を確かめるブラウザを本物の Chromium で動かす。外のサイトは読まない。 */
import { chromium } from 'playwright-core';
import {
  isJpeg,
  SAMPLE_URL,
  trySample,
  type Picture,
  type Runner,
  type Shot,
} from '@game-api/checks';
import { ChromiumRunner } from '@game-api/checks/chromium';
import { expect, test } from 'vitest';

const executablePath = process.env.CHROMIUM_PATH ?? chromium.executablePath();
const browser = { executablePath, sandbox: process.env.CHROMIUM_NO_SANDBOX !== '1' };
const runner = new ChromiumRunner({ globalName: 'gameShop', browser });

/** JPEG の、画像の大きさを書いた所を読む。 */
function sizeOf(jpeg: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  for (let at = 2; at + 9 < jpeg.byteLength; at += 2 + view.getUint16(at + 2)) {
    const marker = view.getUint16(at);
    if (marker >= 0xffc0 && marker <= 0xffc2)
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
  }
  return null;
}

test('TC-232-13: 本物の Chromium で見本のゲームが動き、買う前と買ったあとの画面が写真で届く', async () => {
  const pictures: Picture[] = [];
  const isWorking = await trySample(runner, [`${SAMPLE_URL}sdk.js`], (one) => pictures.push(one));
  expect(isWorking).toBe(true);
  const scenes = pictures.map(({ product, scene, step }) => `${product} ${scene} ${step}`).sort();
  expect(scenes).toEqual(
    ['sample-gacha', 'sample-stage'].flatMap((id) =>
      ['before', 'bought', 'reopened'].map((scene) => `${id} ${scene} 0`),
    ),
  );
  for (const { jpeg } of pictures) {
    expect(isJpeg(jpeg)).toBe(true);
    expect(sizeOf(jpeg)).toEqual({ width: 1280, height: 800 });
  }
});

test('TC-232-14: 操作のたびに写真を1枚ずつ渡し、押せなかった操作と、途中で落ちるまでの分も分かる', async () => {
  const page = `<!doctype html><body><p>開きました</p><button id="a">押す</button>
<script>document.getElementById('a').onclick = () => { document.body.append('押しました'); };</script>`;
  const shots: Shot[] = [];
  const run = (from: Runner, script: string, times: number) =>
    from.run({
      ...{ url: SAMPLE_URL, sdkUrls: [] },
      trials: [
        {
          ...{ owned: [], buys: null, open: [], seed: 1, now: Date.now() },
          use: [
            { do: 'click', target: '#a', times },
            { do: 'click', target: '#missing', times: 1 },
          ],
          onShot: (shot) => void shots.push(shot),
        },
      ],
      fetchFile: (url) =>
        Promise.resolve(
          url === SAMPLE_URL
            ? { body: new TextEncoder().encode(`${page}${script}`), contentType: 'text/html' }
            : null,
        ),
      openFile: () => Promise.resolve(null),
    } satisfies Parameters<Runner['run']>[0]);
  const [trace] = await run(runner, '', 1);
  expect(trace?.missed).toBe(1);
  expect(shots.map(({ step, isMissed }) => [step, isMissed])).toEqual([
    [0, false],
    [1, false],
    [2, true],
  ]);
  shots.length = 0;
  // 2回目に押すと、終わらない処理に入る。
  const closing = `<script>let n = 0; document.getElementById('a').addEventListener('click', () => {
    n += 1; if (n === 2) while (true); });</script>`;
  const impatient = new ChromiumRunner({ globalName: 'gameShop', browser, trialMs: 5_000 });
  await expect(run(impatient, closing, 2)).rejects.toThrow();
  expect(shots.map(({ step }) => step)).toEqual([0]);
});
