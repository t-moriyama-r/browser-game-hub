import type { DeveloperView } from '@game-api/contracts';
import { alertBox, attempt, el, note } from '@game-api/window/dom';
import { api } from './api.ts';
import { bankForm } from './bank-form.ts';
import { askPasskey, createPasskey, type LoginOptions, type RegisterOptions } from './passkey.ts';
import { text } from './text.ts';
import { button, field, input } from './ui.ts';

const t = text.bank;

/** 登録ずみのパスキーで、本人と確かめる。 */
async function confirmMe(): Promise<void> {
  const { options } = await api.passkey<{ options: LoginOptions }>('confirm/options');
  await api.passkey('confirm', { response: await askPasskey(options, t.asking) });
}

async function addPasskey(): Promise<void> {
  const { options } = await api.passkey<{ options: RegisterOptions }>('register/options');
  await api.passkey('register', { response: await createPasskey(options, t.adding) });
}

/** 登録ずみの振込先と、それを替える手続き。 */
export function bankSection(
  { bank, contact }: Pick<DeveloperView, 'bank' | 'contact'>,
  show: () => Promise<void>,
): HTMLElement {
  const section = el('section', { className: 'closing' }, el('h2', { textContent: t.title }));
  const act = (label: string, work: () => Promise<void>) =>
    button(label, () => void attempt(section, work, text));

  /** 入力欄を開く。入れ終わったら、替わったかを会社に聞いてから、画面を出し直す。 */
  const change = async () => {
    const { action } = await api.changeBank();
    if (action.type === 'none') return show();
    const finish = async () => {
      await api.checkBank();
      await show();
    };
    const form = await bankForm(action, {
      onExit: () => void finish(),
      failed: text.selling.formFailed,
      restart: async () => {
        const again = await api.changeBank();
        if (again.action.type !== 'stripe') throw new Error(text.selling.formFailed);
        return again.action.clientSecret;
      },
    });
    section.replaceChildren(
      ...[el('h2', { textContent: t.title }), note(t.entering), form, alertBox()],
      act(t.entered, finish),
    );
  };

  const cancel = () =>
    act(t.cancel, async () => {
      await api.cancelBankChange();
      await show();
    });

  /** パスキーがないか、使えないとき。 */
  const askForm = () => {
    const holder = input('holder', { required: true, maxLength: 100 });
    const form = el(
      'form',
      { className: 'form narrow' },
      note(t.askLead),
      field(t.holder, holder, t.holderHint),
      alertBox(),
      button(t.ask),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      void attempt(
        form,
        async () => {
          await api.requestBankChange(holder.value);
          await show();
        },
        text,
      );
    };
    return form;
  };

  const state = bank.change && t.states[bank.change];
  const hasKey = bank.passkeys > 0;
  section.append(
    ...(state
      ? [
          el('p', { className: 'caution', textContent: state }),
          bank.change === 'held' ? note(t.contact(contact)) : '',
          bank.change === 'allowed' || bank.change === 'reopened' ? act(t.enter, change) : '',
          bank.change === 'allowed' || bank.change === 'requested' ? cancel() : '',
        ]
      : [note(hasKey ? t.lead : bank.canAddPasskey ? t.offer : t.noPasskey)]),
    alertBox(),
    // 知らない口座に替わったときは、パスキーがあれば、自分の口座に戻せる。
    hasKey && (bank.change === null || bank.change === 'held')
      ? act(t.change, async () => {
          await confirmMe();
          await change();
        })
      : '',
    bank.canAddPasskey || hasKey
      ? act(hasKey ? t.addMore : t.add, async () => {
          if (!bank.canAddPasskey) await confirmMe();
          await addPasskey();
          await show();
        })
      : '',
    hasKey ? note(t.count(bank.passkeys)) : '',
    note(t.mail),
    state
      ? ''
      : hasKey || bank.canAddPasskey
        ? el('details', {}, el('summary', { textContent: hasKey ? t.lost : t.skip }), askForm())
        : askForm(),
  );
  return section;
}
