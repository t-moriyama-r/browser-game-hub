/** 運営の人の、1台の端末。画面を開かずに、通信だけを試すときに使う。 */
import { SERVICE_URL } from './harness.ts';
import { Passkey } from './passkey.ts';
import type { createService } from './service.ts';

/** 1台の端末からの通信。Cookie を覚える。 */
export function deskOf(app: ReturnType<typeof createService>['app'], key = new Passkey()) {
  const cookies = new Map<string, string>();
  const ask = async (
    method: string,
    path: string,
    body?: unknown,
    origin: string | null = SERVICE_URL,
  ) => {
    const response = await app.request(`${SERVICE_URL}/ops/${path}`, {
      method,
      headers: {
        ...(origin === null ? {} : { origin }),
        'content-type': 'application/json',
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    for (const line of response.headers.getSetCookie()) {
      const [name = '', value = ''] = (line.split(';')[0] ?? '').split(/=(.*)/s);
      cookies.set(name, value);
    }
    return response;
  };
  const call = async (...args: Parameters<typeof ask>) => {
    const response = await ask(...args);
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
      setCookie: response.headers.getSetCookie(),
    };
  };
  const register = async (invite: string, origin = SERVICE_URL) => {
    const { status, body } = await call('POST', 'auth/register/options', { invite });
    if (status !== 200) return { status, body };
    const answer = key.create(body.options as Parameters<Passkey['create']>[0], origin);
    return call('POST', 'auth/register', { invite, response: Passkey.toJSON(answer) });
  };
  const login = async (origin = SERVICE_URL) => {
    const { body } = await call('POST', 'auth/login/options', {});
    const answer = key.get(body.options as Parameters<Passkey['get']>[0], origin);
    return call('POST', 'auth/login', { response: Passkey.toJSON(answer) });
  };
  return { ask, call, cookies, key, register, login };
}
