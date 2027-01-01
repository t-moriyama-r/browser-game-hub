import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { accountPages, consolePages } from '@game-api/console';
import { operatorPages } from '@game-api/ops';
import { SERVICE_NAMES } from '@game-api/sdk/service';
import { windowPages } from '@game-api/window';
import { SERVICE_URL, useHarness } from './support/harness.ts';

const h = await useHarness();
const links = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
const config = { serviceName: SERVICE_NAMES, providers: [], links };
const app = new Hono();
app.route('/', windowPages({ sdk: () => '', script: '', config }));
app.route('/', consolePages({ script: '', config }));
app.route('/', accountPages({ script: '', config }));
app.route(
  '/',
  operatorPages({
    ...{ core: h.core, script: '', serviceOrigin: SERVICE_URL, serviceName: 'テスト' },
    ...{ approveOrigin: 'https://approve.test' },
    auth: {
      authenticate: () => Promise.resolve(null),
      handle: () => Promise.resolve(new Response()),
    },
  }),
);

test('TC-231-01: 購入画面だけが、Google Pay などの支払いの機能を、Stripe の枠に渡す', async () => {
  const policyOf = async (path: string) => {
    const response = await app.request(path);
    expect(response.status, path).toBe(200);
    return response.headers.get('permissions-policy');
  };
  for (const path of ['/pay', '/pay/signed-in'])
    expect(await policyOf(path)).toBe(
      'payment=(self "https://js.stripe.com" "https://checkout.stripe.com")',
    );
  for (const path of ['/console', '/account', '/ops']) expect(await policyOf(path)).toBeNull();
});

test('TC-231-02: どの画面も、自分のサーバーと Stripe が配るプログラムだけを動かす', async () => {
  const stripe = 'https://js.stripe.com';
  const allowed = {
    '/pay': ["'self'", stripe, 'https://*.js.stripe.com'],
    '/console': ["'self'", 'https://connect-js.stripe.com', stripe],
    '/account': ["'self'"],
    '/ops': ["'self'"],
  };
  for (const [path, sources] of Object.entries(allowed)) {
    const { headers } = await app.request(path);
    const rules = new Map(
      (headers.get('content-security-policy') ?? '').split('; ').map((rule) => {
        const [name = '', ...rest] = rule.split(' ');
        return [name, rest] as const;
      }),
    );
    expect(rules.get('default-src'), path).toEqual(["'none'"]);
    expect(rules.get('script-src'), path).toEqual(sources);
    expect(rules.get('base-uri'), path).toEqual(["'none'"]);
    expect([...rules.values()].flat().join(' '), path).not.toContain('unsafe');
  }
});
