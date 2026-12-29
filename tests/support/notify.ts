import type { Core, WebhookResult } from '@game-api/core';
import type { WebhookInput } from '@game-api/payments';

/** 列を通したつもりで運ぶ。JSON にするので、日時は文字になる。 */
async function carry(
  core: Core,
  from: 'payments' | 'payouts',
  name: string,
  input: WebhookInput,
): Promise<WebhookResult | boolean | null> {
  const job = await core.readWebhook(from, name, input);
  return job && core.runJob(JSON.parse(JSON.stringify(job)) as typeof job);
}

/** 決済会社の通知を受け取り、列から取り出した側の処理まで、その場で済ませる。 */
export async function notify(
  core: Core,
  provider: string,
  input: WebhookInput,
): Promise<WebhookResult> {
  const result = await carry(core, 'payments', provider, input);
  return (result as WebhookResult | null) ?? { status: 'ignored', reason: 'unrelated' };
}

/** 振込の会社の通知。false なら、もう済んでいるか、関係のない通知。 */
export const notifyPayout = async (
  core: Core,
  provider: string,
  input: WebhookInput,
): Promise<boolean> => (await carry(core, 'payouts', provider, input)) === true;
