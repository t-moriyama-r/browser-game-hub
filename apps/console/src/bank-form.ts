import type { BankForm } from '@game-api/contracts';
import { el } from '@game-api/window/dom';

const SCRIPT = 'https://connect-js.stripe.com/v1.0/connect.js';

type Shown = Extract<BankForm, { type: 'stripe' }>;

/** Stripe のスクリプトが window に置くもの。使う分だけを書く。 */
interface StripeConnect {
  onLoad?: () => void;
  init?: (options: {
    publishableKey: string;
    fetchClientSecret: () => Promise<string>;
    locale: string;
  }) => {
    create: (name: Shown['component']) => HTMLElement & { setOnExit?: (f: () => void) => void };
  };
}

/**
 * 振込先と本人確認の入力欄。Stripe が出すので、入力した内容はこちらを通らない。
 * 時間がたつと続きを開く合言葉が切れ、そのたびに restart が呼ばれる。
 */
export async function bankForm(
  { publishableKey, clientSecret, component }: Shown,
  {
    restart,
    onExit,
    failed,
  }: { restart: () => Promise<string>; onExit: () => void; failed: string },
): Promise<HTMLElement> {
  const connect = await loadConnect(failed);
  let first: string | null = clientSecret;
  const form = connect({
    ...{ publishableKey, locale: 'ja-JP' },
    fetchClientSecret: () => {
      const secret = first;
      first = null;
      return secret === null ? restart() : Promise.resolve(secret);
    },
  }).create(component);
  // 口座を替える入力欄には、終わったことを知らせる口がない。
  form.setOnExit?.(onExit);
  return form;
}

function loadConnect(failed: string): Promise<NonNullable<StripeConnect['init']>> {
  const page = window as unknown as { StripeConnect?: StripeConnect };
  const loaded = page.StripeConnect?.init;
  if (loaded) return Promise.resolve(loaded);
  return new Promise((resolve, reject) => {
    page.StripeConnect = {
      onLoad: () => {
        const init = page.StripeConnect?.init;
        if (init) resolve(init);
        else reject(new Error(failed));
      },
    };
    const script = el('script', { src: SCRIPT, onerror: () => reject(new Error(failed)) });
    document.head.append(script);
  });
}
