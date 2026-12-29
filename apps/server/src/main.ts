/** 本番の入口。`node apps/server/src/main.ts web` のように、役を1つ渡して動かす。 */
import { runCommand } from './commands.ts';
import { SettingsError } from './settings.ts';
import { report } from './report.ts';

try {
  await runCommand(process.argv.slice(2), process.env);
} catch (error) {
  // 設定の誤りは、直す所だけを出す。ほかの誤りも、値を外してから出す。
  if (error instanceof SettingsError) console.error(error.message);
  else report(error);
  process.exit(1);
}
