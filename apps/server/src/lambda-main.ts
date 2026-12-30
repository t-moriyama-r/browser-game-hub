/** Lambda の入口。まとめたあとの場所は app/index.mjs で、ハンドラーは `app/index.web` のように書く。 */
import { fileURLToPath } from 'node:url';
import { createHandlers } from './lambda.ts';
import { lambdaEnv } from './lambda-env.ts';

export const { web, jobs, sweep, command } = createHandlers(async () => ({
  // 画面の部品は、このファイルと一緒に置いてある。
  BUILT_DIR: fileURLToPath(new URL('../built', import.meta.url)),
  ...(await lambdaEnv(process.env)),
}));
