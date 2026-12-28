import type { ErrorBody } from '@game-api/contracts';
import { inScreenLanguage } from '@game-api/sdk/host';

export class ApiError extends Error {
  readonly code: string;

  constructor({ code, message, details }: ErrorBody['error']) {
    // 入力の誤りは、どこが違うかが details に入っている。
    const reasons = Array.isArray(details)
      ? (details as { message?: unknown }[]).flatMap(({ message: m }) =>
          typeof m === 'string' ? [m] : [],
        )
      : [];
    super([message, ...new Set(reasons)].join('。'));
    this.code = code;
  }
}

/** 同じサーバーの API を呼ぶ。断られたら、理由の入った ApiError になる。 */
export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: {
      ...inScreenLanguage(),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new ApiError(((await response.json()) as ErrorBody).error);
  return (response.status === 204 ? null : await response.json()) as T;
}
