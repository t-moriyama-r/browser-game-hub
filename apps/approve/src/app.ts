import { askPasskey, createPasskey } from '@game-api/console/passkey';
import { button, codeBlock, field, fixed, input, page, table } from '@game-api/console/ui';
import {
  readStatement,
  refundListSchema,
  refundListText,
  writeRefundStatement,
  type PayoutStatement,
  type RefundList,
  type SignedStatement,
} from '@game-api/contracts';
import { alertBox, el, note, submit } from '@game-api/window/dom';
import { signedLink, signedRefundsLink, unpack } from './links.ts';
import { text } from './text.ts';

const SERVICE = '振込の承認';
/** 前回の振込額の、この倍数から目立たせる。 */
const JUMP = 3;
const yen = (amount: number) =>
  amount.toLocaleString('ja-JP', { style: 'currency', currency: 'JPY' });
const base64url = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

const digestOf = async (statement: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(statement)));
const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** この端末で前に承認した口座。運営の画面に頼らずに、口座が替わったことに気付けるようにする。 */
const accountKey = ({ developerId }: PayoutStatement) => `account:${developerId}`;
const accountOf = ({ account, bankId }: PayoutStatement) => `${account}/${bankId}`;

/** 画面に出す1行。isUnusual なら、目立たせる。 */
interface Fact {
  name: string;
  value: string;
  isUnusual?: boolean;
}

/**
 * 振込の承認の画面。運営の画面とは別の住所に、動かないファイルとして置く。
 * どこにも通信しない。見せた中身にそのまま署名し、署名を持って運営の画面に戻る。
 */
export function startApproval(
  root: HTMLElement,
  serviceOrigin: string,
  open: (url: string) => void = (url) => window.location.assign(url),
): void {
  const { hostname } = window.location;
  const show = (content: HTMLElement) => root.replaceChildren(content);

  function form(work: () => Promise<void>, label: string, ...children: (Node | null)[]) {
    const made = el('form', { className: 'form' }, ...children, alertBox(), button(label));
    made.onsubmit = (event) => {
      event.preventDefault();
      void submit(made, work, text);
    };
    return made;
  }

  /** 承認用のパスキーを作り、設定に加える1行を出す。どこにも送らない。 */
  function registerPage(): HTMLElement {
    const t = text.register;
    const name = input('name', { required: true, maxLength: 60, autocomplete: 'off' });
    const register = async () => {
      const { id, response } = await createPasskey(
        {
          challenge: base64url(crypto.getRandomValues(new Uint8Array(32))),
          rp: { id: hostname, name: SERVICE },
          user: {
            id: base64url(crypto.getRandomValues(new Uint8Array(32))),
            ...{ name: name.value.trim(), displayName: name.value.trim() },
          },
          // 振込のプログラムが確かめられる、2つの方式。
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
          attestation: 'none',
        },
        t,
      );
      if (!response.publicKey) throw new Error(t.failed);
      const line = `${id}:${response.publicKey}`;
      const done = text.registered;
      show(page(done.title, null, note(done.lead), codeBlock(done.line, line)));
    };
    return page(
      t.title,
      null,
      form(register, t.submit, note(t.lead), field(t.name, name, t.nameHint)),
    );
  }

  const facts = (rows: Fact[]) =>
    el(
      'dl',
      { className: 'facts' },
      ...rows.flatMap(({ name, value, isUnusual = false }) => [
        el('dt', { textContent: name }),
        el('dd', { className: isUnusual ? 'unusual' : '' }, fixed(value)),
      ]),
    );

  async function signWithPasskey(
    statement: string,
    t: { canceled: string; failed: string },
  ): Promise<SignedStatement> {
    const { id, response } = await askPasskey(
      {
        challenge: base64url(await digestOf(statement)),
        ...{ rpId: hostname, userVerification: 'required' },
      },
      t,
    );
    return {
      ...{ statement, passkeyId: id, clientData: response.clientDataJSON },
      ...{ authenticatorData: response.authenticatorData, signature: response.signature },
    };
  }

  function signPage(statement: string, about: PayoutStatement): HTMLElement {
    const t = text.sign;
    const { amount, previous, restored, shortage } = about;
    const known = localStorage.getItem(accountKey(about));
    const isNew = known !== accountOf(about);
    const change = `${amount < previous ? '−' : '+'}${yen(Math.abs(amount - previous))}`;
    const rows: Fact[] = [
      { name: t.amount, value: yen(amount) },
      {
        ...{ name: t.previous, isUnusual: previous === 0 || amount >= previous * JUMP },
        value: previous === 0 ? t.first : t.withChange(yen(previous), change),
      },
      { name: t.orders, value: t.count(about.orders) },
      ...(restored === 0
        ? []
        : [
            {
              ...{ name: t.restored, isUnusual: true },
              value: t.ofOrders(yen(restored), about.restoredOrders),
            },
          ]),
      ...(shortage === 0 ? [] : [{ name: t.shortage, value: yen(shortage), isUnusual: true }]),
      { name: t.holder, value: about.holder || t.unknown, isUnusual: isNew },
      { name: t.last4, value: about.last4, isUnusual: isNew },
      { name: t.developer, value: about.developerId },
      { name: t.account, value: about.account },
      { name: t.attempt, value: t.times(about.attempt), isUnusual: about.attempt > 1 },
    ];
    const sign = async () => {
      const signed = await signWithPasskey(statement, t);
      localStorage.setItem(accountKey(about), accountOf(about));
      open(signedLink(serviceOrigin, signed));
    };
    return page(
      t.title,
      null,
      note(t.lead),
      isNew ? note(known === null ? t.firstAccount : t.changedAccount) : null,
      facts(rows),
      shortage > 0 ? note(t.shortageNote) : null,
      form(sign, t.submit),
    );
  }

  /** 返金の一覧。署名する文は、見せた一覧から、ここで作り直す。 */
  function refundsPage(list: RefundList): HTMLElement {
    const t = text.refunds;
    const sum = (key: 'amount' | 'loss') => list.reduce((total, one) => total + one[key], 0);
    const sign = async () => {
      const hash = hexOf(await digestOf(refundListText(list)));
      const signed = await signWithPasskey(writeRefundStatement(list, hash), t);
      open(signedRefundsLink(serviceOrigin, { ...signed, list }));
    };
    return page(
      t.title,
      null,
      note(t.lead),
      facts([
        { name: t.total, value: t.of(yen(sum('amount')), list.length) },
        { name: t.loss, value: yen(sum('loss')), isUnusual: sum('loss') > 0 },
      ]),
      table(
        t.columns,
        list.map(({ order, refunded, amount, loss }) => [
          el('code', { textContent: order }),
          refunded > 0 ? `${yen(amount)}（${t.returned(yen(refunded))}）` : fixed(yen(amount)),
          loss > 0 ? fixed(yen(loss)) : '',
        ]),
      ),
      form(sign, t.submit),
    );
  }

  const listIn = (packed: string): RefundList | null => {
    try {
      return refundListSchema.parse(JSON.parse(unpack(packed) ?? ''));
    } catch {
      return null;
    }
  };

  const start = () => {
    const [, place = '', packed = ''] = window.location.hash.split('/');
    const broken = () => page(text.broken.title, null, note(text.broken.lead));
    if (place === 'refunds') {
      const list = listIn(packed);
      return show(list ? refundsPage(list) : broken());
    }
    if (place !== 'sign') return show(registerPage());
    const statement = unpack(packed);
    const about = statement === null ? null : readStatement(statement);
    show(statement !== null && about ? signPage(statement, about) : broken());
  };
  window.addEventListener('hashchange', start);
  start();
}
