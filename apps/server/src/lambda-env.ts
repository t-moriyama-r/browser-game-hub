import { setTimeout as sleep } from 'node:timers/promises';
import { SettingsError, type Env } from './settings.ts';

const TRIES = 20;

/**
 * 設定を集める。鍵は環境変数に書かず、Secrets Manager の1つの秘密(SETTINGS_SECRET)に JSON で入れておく。
 * 読むのは、AWS が用意している拡張(Parameters and Secrets Lambda Extension)に頼む。同じ機械の中で待っていて、答えを控える。
 * 両方に同じ名前があれば、環境変数のほうを使う。
 */
export async function lambdaEnv(env: Env, read: typeof readSecret = readSecret): Promise<Env> {
  const id = env.SETTINGS_SECRET;
  if (!id) return env;
  const text = await read(id, env);
  try {
    const values = Object.entries(JSON.parse(text) as Record<string, unknown>);
    // SERVICE_RULES は、文字にし直さなくても、JSON のまま入れられる。
    const secrets = values.map(([name, value]) => [
      name,
      typeof value === 'string' ? value : JSON.stringify(value),
    ]);
    return { ...(Object.fromEntries(secrets) as Env), ...env };
  } catch {
    // もとの誤りの文には、秘密の一部が入る。
    throw new SettingsError(['SETTINGS_SECRET: 秘密の中身が、名前と値の JSON になっていません']);
  }
}

async function readSecret(id: string, env: Env): Promise<string> {
  const port = env.PARAMETERS_SECRETS_EXTENSION_HTTP_PORT ?? '2773';
  const url = `http://localhost:${port}/secretsmanager/get?secretId=${encodeURIComponent(id)}`;
  let status = 0;
  // 起動した直後は、拡張のほうがまだ用意できていないことがある。
  for (let tries = 0; tries < TRIES; tries += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'x-aws-parameters-secrets-token': env.AWS_SESSION_TOKEN ?? '' },
        signal: AbortSignal.timeout(5_000),
      });
      const answer = (await response.json().catch(() => null)) as { SecretString?: string } | null;
      if (response.ok && answer?.SecretString) return answer.SecretString;
      status = response.status;
      if (status === 403 || status === 404) break;
    } catch {
      status = 0;
    }
    await sleep(100);
  }
  throw new SettingsError([
    `SETTINGS_SECRET: 秘密を読めません(${status || '返事がない'})。関数に付けた拡張と、読む許しを確かめてください`,
  ]);
}
