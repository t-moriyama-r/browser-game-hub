import { withoutValues } from '@game-api/db';

/** 誤りの記録。会員のアドレスなどの値は、外してから出す。 */
export function report(error: unknown, job?: string): void {
  if (job) console.error(`[${job}]`, withoutValues(error));
  else console.error(withoutValues(error));
}
