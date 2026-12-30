/** 置き場所を組み立てる。`cdk synth` から呼ばれる。AWS に作るのは、本人が `cdk deploy` を動かしたときだけ。 */
import { fileURLToPath } from 'node:url';
import { SettingsError } from '@game-api/server';
import { buildApp } from './app.ts';
import { readPlan } from './plan.ts';

try {
  buildApp({
    plan: readPlan(process.env),
    appDir: process.env.LAMBDA_DIR ?? fileURLToPath(new URL('../dist/lambda', import.meta.url)),
    sourceDir: fileURLToPath(new URL('../..', import.meta.url)),
    account: process.env.CDK_DEFAULT_ACCOUNT,
  }).synth();
} catch (error) {
  if (!(error instanceof SettingsError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
