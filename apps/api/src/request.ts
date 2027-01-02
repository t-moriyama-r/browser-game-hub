/** HTTP の依頼を読み、誤りを決まった形で返す。どの画面の API でも同じ。 */
import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { languageOf, type ErrorBody, type ErrorCode, type Words } from '@game-api/contracts';
import { ServiceError } from '@game-api/core';
import { withoutValues } from '@game-api/db';

const statusOf: Record<ErrorCode, ContentfulStatusCode> = {
  invalid_request: 400,
  invalid_signature: 400,
  unauthorized: 401,
  forbidden: 403,
  game_suspended: 403,
  not_for_sale: 403,
  consent_required: 403,
  birth_date_required: 403,
  origin_not_allowed: 403,
  purchase_not_allowed: 403,
  not_found: 404,
  conflict: 409,
  already_owned: 409,
  hold_closed: 409,
  insufficient_items: 409,
  not_consumable: 409,
  secret_key_exposed: 403,
  too_many_requests: 429,
  // 混んで断るだけなので、故障の数には入れない。
  mails_crowded: 429,
  busy: 503,
  mail_not_sent: 503,
  internal: 500,
};

/** 起きた誤りを、理由の分かる JSON にして返す。思いがけない誤りの中身は、外には見せない。 */
export function answerErrors(app: Hono, onError: (error: unknown) => void): void {
  app.onError((error, c) => {
    if (error instanceof ServiceError) {
      for (const cause of error.causes) onError(withoutValues(cause));
      return errorResponse(c, error);
    }
    if ('getResponse' in error) return error.getResponse();
    onError(withoutValues(error));
    return errorResponse(
      c,
      new ServiceError('internal', {
        ja: 'サーバーで問題が起きました',
        en: 'Something went wrong on the server',
      }),
    );
  });
  app.notFound((c) =>
    errorResponse(
      c,
      new ServiceError('not_found', { ja: 'この URL はありません', en: 'This URL does not exist' }),
    ),
  );
}

function errorResponse(c: Context, { code, words, details }: ServiceError) {
  const message = words[languageOf(c.req.header('accept-language'))];
  if (code === 'busy') c.header('retry-after', '5');
  const error = { code, message, ...(details === undefined ? {} : { details }) };
  return c.json({ error } satisfies ErrorBody, statusOf[code]);
}

export async function json(c: Context): Promise<unknown> {
  try {
    return await c.req.json<unknown>();
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new ServiceError('invalid_request', {
        ja: 'JSON が読めません',
        en: 'The JSON could not be read',
      });
    throw error;
  }
}

export function parse<T extends z.ZodType>(schema: T, value: unknown, message: Words): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw new ServiceError('invalid_request', message, result.error.issues);
  return result.data;
}

export const body = async <T extends z.ZodType>(c: Context, schema: T) =>
  parse(schema, await json(c), {
    ja: '入力に誤りがあります',
    en: 'Some of the input is not valid',
  });

export const uuidParam = (c: Context, name: string) => asUuid(c.req.param(name));

export function asUuid(value: string | undefined): string {
  const result = z.uuid().safeParse(value);
  if (!result.success)
    throw new ServiceError('not_found', { ja: '見つかりません', en: 'Not found' });
  return result.data;
}
