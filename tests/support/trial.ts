import { generateKeyPairSync, randomBytes } from 'node:crypto';
import type { Env } from '@game-api/server';

export const random = () => randomBytes(32).toString('base64url');
export const signingKey = (type: 'ed25519' | 'x25519' = 'ed25519') => {
  const { privateKey } =
    type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('x25519');
  return privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
};
export const proofKey = () =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ format: 'der', type: 'pkcs8' })
    .toString('base64');
export const ORIGIN = 'https://hub.example.com';

/** 試しの環境として、そのまま起動できる設定。 */
export const trial = (): Env => ({
  SERVICE_MODE: 'trial',
  SERVICE_ORIGIN: ORIGIN,
  APPROVE_ORIGIN: 'https://approve.example.com',
  DATABASE_URL: 'postgres://db.example.com/hub',
  ...{ SIGNING_KEY: signingKey(), PROOF_KEY: proofKey() },
  ...{ AUTH_SECRET: random(), PROXY_SECRET: random() },
  ...{ CLIENT_IP_HEADER: 'CF-Connecting-IP', COUNTRY_HEADER: 'cf-ipcountry' },
  ...{ STRIPE_SECRET_KEY: 'sk_test_secret', STRIPE_PUBLISHABLE_KEY: 'pk_test_public' },
  ...{ STRIPE_WEBHOOK_SECRET: 'whsec_one', STRIPE_ACCOUNT_WEBHOOK_SECRET: 'whsec_two' },
  ...{ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '587', SMTP_USER: 'mailer' },
  ...{ SMTP_PASSWORD: 'smtp-password', MAIL_FROM: 'no-reply@example.com' },
  ...{ SUPPORT_EMAIL: 'help@example.com', OPERATOR_EMAIL: 'ops@example.com' },
  ...{ TERMS_URL: `${ORIGIN}/terms`, PRIVACY_URL: `${ORIGIN}/privacy` },
  ...{
    SELLER_URL: `${ORIGIN}/seller`,
    REVIEWER: 'practice',
    SITE_LIST: 'practice',
    TERMS_VERSION: '2027-01-31',
  },
  ...{ BROWSER_URL: 'ws://browser:8787', BROWSER_SECRET: random() },
  ITEM_SECRET: random(),
  SERVICE_RULES: 'practice',
});
