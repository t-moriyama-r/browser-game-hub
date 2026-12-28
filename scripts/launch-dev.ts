/** 練習用の環境を別に立ち上げ、端末に出るものを読む。撮影と、本物のブラウザでのテストが使う。 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export const SERVICE = 'http://localhost:8787';
export const GACHA_GAME = 'http://game.localhost:8788';
export const GOLDFISH = 'http://goldfish.localhost:8788';

const WAIT_MS = 60_000;

export async function launchDev() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dev = spawn(process.execPath, ['scripts/dev.ts'], { cwd: root });
  let output = '';
  dev.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  dev.stderr.pipe(process.stderr);

  /** 合図で止められたときは、exitCode が空のままになる。 */
  const hasStopped = () => dev.exitCode !== null || dev.signalCode !== null;

  /** 書き出されるまで待ち、最後に合ったものを返す。after は、これより前に出たものを見ないための印。 */
  async function printed(pattern: RegExp, after = 0): Promise<string> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const found = [...output.slice(after).matchAll(new RegExp(pattern, 'g'))].at(-1)?.[1];
      if (found) return found;
      if (hasStopped()) throw new Error('練習用の環境が止まりました');
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`${String(pattern)} が出ませんでした`);
  }

  const stop = async () => {
    if (hasStopped()) return;
    const stopped = once(dev, 'exit');
    dev.kill('SIGTERM');
    await stopped;
  };

  try {
    await printed(/決済 +(\S+)/);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    printed,
    /** いままでに出た量。printed の after に渡す。 */
    mark: () => output.length,
    stop,
  };
}
