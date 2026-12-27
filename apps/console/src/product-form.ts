import type { ProductView, SaveProductInput } from '@game-api/contracts';
import { alertBox, attempt, el } from '@game-api/window/dom';
import { cheapestSingle, drawOptions } from './draws.ts';
import { text } from './text.ts';
import { button, field, input, onSubmit, page } from './ui.ts';

const t = text.product;
const yen = (price: number) => text.money(price, 'JPY');

interface Content {
  row: HTMLElement;
  name: HTMLInputElement;
  id: HTMLInputElement;
  percent: HTMLInputElement;
}

export interface ProductFormOptions {
  /** 編集する商品。省くと、新しく作る。 */
  current: ProductView | undefined;
  /** もう使っている ID。重なると、別の商品を書き換えてしまう。 */
  taken: string[];
  minimumAmount: number;
  serviceName: string;
  save: (id: string, input: SaveProductInput) => Promise<void>;
  stop: (id: string) => Promise<void>;
  cancel: () => void;
}

/** 課金要素を作る画面。右に、買う人に見える画面を並べる。 */
export function productForm(options: ProductFormOptions): HTMLElement {
  const { current, taken, minimumAmount, serviceName } = options;
  const freeId = (kind: string) => {
    let number = 1;
    while (taken.includes(`${kind}-${number}`)) number += 1;
    return `${kind}-${number}`;
  };

  const tooCheap = t.tooCheap(yen(cheapestSingle(minimumAmount)));
  let kind: ProductView['kind'] = current?.kind ?? 'gacha';
  const name = input('name', { value: current?.name ?? '', required: true, maxLength: 100 });
  const id = input('id', {
    ...{ value: current?.id ?? freeId(kind), required: true, disabled: current !== undefined },
    ...{ pattern: '[a-z0-9][a-z0-9_\\-]{0,63}', spellcheck: false },
  });
  const single =
    current?.kind === 'gacha' && current.options[0]
      ? current.options[0].price / current.options[0].draws
      : 10;
  const price = input('price', {
    ...{ type: 'number', min: '1', max: '100000', step: '1', required: true },
    value: String(current?.kind === 'grant' ? current.price : current ? single : 10),
  });
  const contents: Content[] = [];
  const rows = el('div', { className: 'contents' });

  /** ID はゲーム全体で共通なので、商品の ID から作り、ほかのガチャの中身と重ならないようにする。 */
  const contentId = () => {
    const used = contents.map((c) => c.id.value);
    let number = 1;
    while (used.includes(`${id.value}-${number}`)) number += 1;
    return `${id.value}-${number}`;
  };

  const addContent = (value = { id: '', name: '', percent: 0 }) => {
    const row = el('div', { className: 'content' });
    const content: Content = {
      row,
      name: input('content-name', { value: value.name, required: true, maxLength: 100 }),
      id: input('content-id', {
        ...{ value: value.id || contentId(), required: true, spellcheck: false },
        pattern: '[a-z0-9][a-z0-9_\\-]{0,63}',
      }),
      percent: input('percent', {
        ...{ type: 'number', min: '0.001', max: '100', step: '0.001', required: true },
        value: value.percent ? String(value.percent) : '',
      }),
    };
    contents.push(content);
    // 狭い画面では、欄の上の見出しを出さない。
    content.name.ariaLabel = content.name.placeholder = t.contentName;
    content.id.ariaLabel = content.id.placeholder = t.contentId;
    content.percent.ariaLabel = content.percent.placeholder = t.percent;
    row.append(
      ...[content.name, content.id, content.percent],
      button(t.removeContent, () => {
        contents.splice(contents.indexOf(content), 1);
        row.remove();
        refresh();
      }),
    );
    rows.append(row);
  };
  if (current?.kind === 'gacha') current.odds.forEach(addContent);
  else [90, 10].forEach((percent) => addContent({ id: '', name: '', percent }));

  /** 小数の足し算の誤差を、登録できる桁(小数第3位)で丸める。 */
  const total = () =>
    Math.round(contents.reduce((sum, { percent }) => sum + Number(percent.value), 0) * 1000) / 1000;

  const totalBox = el('span', {});
  const gachaFields = el(
    'section',
    { className: 'gacha-fields' },
    el('div', { className: 'between' }, el('b', { textContent: t.contents }), totalBox),
    el(
      'div',
      { className: 'content heads', ariaHidden: 'true' },
      ...[t.contentName, t.contentId, t.percent, ''].map((textContent) =>
        el('span', { textContent }),
      ),
    ),
    rows,
    button(t.addContent, () => {
      addContent();
      refresh();
    }),
  );
  const priceField = field(t.price, price, ' ');
  const preview = el('div', { className: 'preview', aria: { live: 'polite' } });

  const refresh = () => {
    const gacha = kind === 'gacha';
    gachaFields.hidden = !gacha;
    // 隠した欄が空のままだと、買い切りを保存できない。
    contents.forEach((c) => [c.name, c.id, c.percent].forEach((i) => (i.disabled = !gacha)));
    const [label, hint] = priceField.querySelectorAll('span');
    if (label) label.textContent = gacha ? t.single : t.price;
    if (hint) hint.textContent = gacha ? t.singleHint(minimumAmount) : t.priceHint(minimumAmount);
    totalBox.textContent = t.total(total());
    totalBox.className = total() === 100 ? 'good' : 'bad';
    preview.replaceChildren(...(gacha ? previewGacha() : previewGrant()));
  };

  const title = () => el('b', { className: 'preview-title', textContent: name.value || t.unnamed });
  const previewGrant = () => [
    title(),
    el('span', {
      className: 'preview-button',
      textContent: text.purchase.buy(yen(Number(price.value))),
    }),
  ];
  const previewGacha = () => {
    const options = drawOptions(Number(price.value), minimumAmount);
    const last = options.at(-1);
    return [
      title(),
      el(
        'ul',
        { className: 'preview-draws' },
        ...options.map((o) =>
          el('li', {}, text.purchase.times(o.draws), el('b', { textContent: yen(o.price) })),
        ),
      ),
      el('small', { textContent: text.purchase.odds }),
      el(
        'ul',
        { className: 'preview-odds' },
        ...contents.map((c) =>
          el(
            'li',
            {},
            c.name.value || t.unnamed,
            el('b', { textContent: `${Number(c.percent.value)}%` }),
          ),
        ),
      ),
      el('span', {
        className: 'preview-button',
        textContent: last ? text.purchase.draw(last.draws, yen(last.price)) : tooCheap,
      }),
    ];
  };

  const choose = (value: ProductView['kind'], label: string, detail: string) =>
    el(
      'label',
      { className: 'card' },
      el('input', {
        ...{ type: 'radio', name: 'kind', checked: kind === value },
        disabled: current !== undefined,
        onchange: () => {
          if (id.value === freeId(kind)) id.value = freeId(value);
          kind = value;
          refresh();
        },
      }),
      el('span', {}, el('b', { textContent: label }), el('small', { textContent: detail })),
    );

  const form = el('form', { className: 'form' });
  const stopButton = button(t.stop, () => {
    // 1回目で確かめ、もう一度押されたら止める。
    if (stopButton.dataset.asked) void attempt(form, () => options.stop(id.value), text);
    stopButton.dataset.asked = 'yes';
    stopButton.textContent = t.stopConfirm;
  });
  form.append(
    el(
      'div',
      { className: 'pair' },
      choose('grant', text.products.grant, t.grantDetail),
      choose('gacha', text.products.gacha, t.gachaDetail(serviceName)),
    ),
    el('div', { className: 'pair' }, field(t.name, name), field(t.id, id, t.idHint)),
    priceField,
    gachaFields,
    alertBox(),
    el(
      'div',
      { className: 'actions' },
      current ? stopButton : null,
      button(text.cancel, options.cancel),
      button(t.save),
    ),
  );
  form.oninput = refresh;
  onSubmit(form, async () => {
    if (!current && taken.includes(id.value)) throw new Error(t.duplicated(id.value));
    await options.save(id.value, toInput());
  });

  const toInput = (): SaveProductInput => {
    if (kind === 'grant') {
      return { product: { name: name.value, price: Number(price.value) } };
    }
    const options = drawOptions(Number(price.value), minimumAmount);
    if (options.length === 0) throw new Error(tooCheap);
    if (new Set(contents.map((c) => c.id.value)).size < contents.length) {
      throw new Error(t.duplicatedContent);
    }
    return {
      items: Object.fromEntries(contents.map((c) => [c.id.value, { name: c.name.value }])),
      product: {
        name: name.value,
        prices: Object.fromEntries(options.map((o) => [String(o.draws), o.price])),
        odds: Object.fromEntries(contents.map((c) => [c.id.value, Number(c.percent.value)])),
      },
    };
  };

  refresh();
  return page(
    current ? t.editTitle : t.addTitle,
    null,
    el(
      'div',
      { className: 'columns' },
      form,
      el(
        'aside',
        {},
        el('small', { textContent: t.preview }),
        preview,
        el('p', { className: 'note', textContent: t.previewNote(serviceName) }),
        el(
          'p',
          { className: 'caution' },
          el('b', { textContent: t.warningTitle }),
          t.warning(serviceName),
        ),
      ),
    ),
  );
}
