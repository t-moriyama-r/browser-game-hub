import { Worker } from 'node:worker_threads';
import type { FetchedFile } from './files.ts';
import { openedReply } from './stand-in.ts';
import { withoutCamera, type Runner, type RunRequest, type Trace } from './runner.ts';

export interface PracticeWork extends Omit<RunRequest, 'fetchFile' | 'openFile'> {
  globalName: string;
}

/** owned があれば、守ったファイルを開いて返す。 */
export interface FetchAsk {
  id: number;
  url: string;
  owned?: string[];
}
/** 取れなかったら、file がない。status は、守ったファイルを開いたときの返事。 */
export interface FetchReply {
  id: number;
  file: FetchedFile | null;
  status?: number;
}

type Message = { fetch: FetchAsk } | { traces: Trace[] };

/**
 * ブラウザを用意できない手元で使う、練習用の動かし方。文字とボタンだけを見られ、絵は見られない。
 * 写真も撮らない。
 * 別のスレッドで動かし、終わらないゲームは時間で止めるが、悪意のあるコードは閉じ込められない。
 * 自分で書いたゲームだけに使う。
 */
export class PracticeRunner implements Runner {
  readonly name = 'practice';
  readonly #globalName: string;
  readonly #timeoutMs: number;

  constructor({ globalName, timeoutMs = 60_000 }: { globalName: string; timeoutMs?: number }) {
    this.#globalName = globalName;
    this.#timeoutMs = timeoutMs;
  }

  async run({ fetchFile, openFile, ...request }: RunRequest): Promise<Trace[]> {
    const trials = request.trials.map(withoutCamera);
    const workerData: PracticeWork = { ...request, trials, globalName: this.#globalName };
    const worker = new Worker(new URL('practice-worker.ts', import.meta.url), {
      ...{ workerData, env: {}, stdout: true, stderr: true },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Trace[]>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('the game did not finish')), this.#timeoutMs);
        worker.on('error', reject);
        worker.on('exit', () => reject(new Error('the worker stopped')));
        worker.on('message', (message: Message) => {
          if ('traces' in message) return resolve(message.traces);
          const { id, url, owned } = message.fetch;
          const got = owned
            ? openFile(url, owned).then((opened) => ({ file: null, ...openedReply(opened) }))
            : fetchFile(url).then((file) => ({ file }));
          void got
            .catch(() => ({ file: null }))
            .then((reply) => worker.postMessage({ id, ...reply } satisfies FetchReply));
        });
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  }
}
