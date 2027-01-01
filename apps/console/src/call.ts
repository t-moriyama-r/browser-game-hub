import type { ErrorBody, NameProblem } from '@game-api/contracts';
import { inScreenLanguage, screenLanguage } from '@game-api/sdk/host';
import { whenFree } from '@game-api/window/crowd';
import { windowTexts } from '@game-api/window/screens';

interface Issue {
  message?: unknown;
  /** 名前の誤りでは、わけがこの中に入っている。 */
  issues?: Issue[];
}
const reasonsOf = ({ message, issues }: Issue): string[] =>
  issues?.length ? issues.flatMap(reasonsOf) : typeof message === 'string' ? [message] : [];

export class ApiError extends Error {
  readonly code: string;
  /** 使えない名前と、代わりに使える名前。 */
  readonly names: NameProblem[];

  constructor({ code, message, details }: ErrorBody['error']) {
    // 入力の誤りは、どこが違うかが details に入っている。
    const reasons = Array.isArray(details) ? (details as Issue[]).flatMap(reasonsOf) : [];
    super([message, ...new Set(reasons)].join('。'));
    this.code = code;
    this.names = Array.isArray(details)
      ? (details as Partial<NameProblem>[]).flatMap(({ name, suggestion }) =>
          typeof name === 'string' ? [{ name, suggestion: suggestion ?? null }] : [],
        )
      : [];
  }
}

/** 同じサーバーの API を呼ぶ。断られたら、理由の入った ApiError になる。isQuiet なら、混んでいるときに待たず、知らせも出さない。 */
export async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  { isQuiet = false } = {},
): Promise<T> {
  const input = {
    method,
    headers: {
      ...inScreenLanguage(),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  const send = () => fetch(path, input);
  const response = await (isQuiet ? send() : whenFree(send, windowTexts[screenLanguage()]));
  if (!response.ok) throw new ApiError(((await response.json()) as ErrorBody).error);
  return (response.status === 204 ? null : await response.json()) as T;
}
