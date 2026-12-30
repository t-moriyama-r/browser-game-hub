/** Lambda の入口。まとめたあとの場所は app/index.mjs で、ハンドラーは `app/index.web` のように書く。 */
import { fileURLToPath } from 'node:url';
import { createHandlers } from './lambda.ts';
import { lambdaEnv, payoutEnv } from './lambda-env.ts';

// 画面の部品は、このファイルと一緒に置いてある。
const BUILT_DIR = fileURLToPath(new URL('../built', import.meta.url));

export const { web, jobs, sweep, command, payout } = createHandlers(
  async () => ({ BUILT_DIR, ...(await lambdaEnv(process.env)) }),
  async () => ({ BUILT_DIR, ...(await payoutEnv(process.env)) }),
);
