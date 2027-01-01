import { unusableName } from '@game-api/contracts/item-data';
import { TITLE_LENGTH } from '@game-api/contracts/names';
import type {
  ItemData,
  OwnItemView,
  OwnProductView,
  ProductView,
  SaveProductInput,
} from '@game-api/contracts';
import { itemDataPrompt, readItemData } from '@game-api/sdk/item-data-prompt';
import { alertBox, attempt, el } from '@game-api/window/dom';
import { cheapestSingle, drawOptions } from './draws.ts';
import { text } from './text.ts';
import { button, copyButton, field, input, onSubmit, page } from './ui.ts';

const t = text.product;
const yen = (price: number) => text.money(price, 'JPY');

interface Content {
  row: HTMLElement;
  name: HTMLInputElement;
  id: HTMLInputElement;
  percent: HTMLInputElement;
  data: HTMLElement;
}

export interface ProductFormOptions {
  /** 編集する商品。省くと、新しく作る。 */
  current: OwnProductView | undefined;
  /** もう使っている ID。重なると、別の商品を書き換えてしまう。 */
  taken: string[];
  /** ゲームの品すべて。商品から外したものも入る。 */
  items: OwnItemView[];
  minimumAmount: number;
  serviceName: string;
  save: (id: string, input: SaveProductInput) => Promise<void>;
  stop: (id: string) => Promise<void>;
  cancel: () => void;
}

/** 課金要素を作る画面。右に、買う人に見える画面を並べる。 */
export function productForm(options: ProductFormOptions): HTMLElement {
  const { current, taken, items, minimumAmount, serviceName } = options;
  const registered = new Map(items.map(({ id, data }) => [id, data ?? undefined]));
  /**
   * まだだれも使っていない ID。商品から外した品の ID も避ける。
   * 使い回すと、前の品を買った人が、新しい品を持っていることになる。
   */
  const freeId = (kind: string, others: string[] = []) => {
    const used = new Set([...taken, ...registered.keys(), ...others]);
    let number = 1;
    while (used.has(`${kind}-${number}`)) number += 1;
    return `${kind}-${number}`;
  };

  const tooCheap = t.tooCheap(yen(cheapestSingle(minimumAmount)));
  let kind: ProductView['kind'] = current?.kind ?? 'gacha';
  const name = input('name', {
    value: current?.name ?? '',
    required: true,
    maxLength: TITLE_LENGTH,
  });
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
  /** この画面で変えた性能。null は消した分。触っていない分は送らず、サーバーにあるまま残す。 */
  const changed = new Map<string, ItemData | null>();
  /** 品の ID ごとの性能。同じ ID の品は、ほかの商品に付いていても、性能は1つ。 */
  const dataOf = (own: string) =>
    changed.has(own) ? (changed.get(own) ?? undefined) : registered.get(own);
  const dataChange = (own: string) =>
    changed.has(own) ? { data: changed.get(own) ?? null } : undefined;
  const rows = el('div', { className: 'contents' });

  /** ID はゲーム全体で共通なので、商品の ID から作り、ほかのガチャの中身と重ならないようにする。 */
  const contentId = () =>
    freeId(
      id.value,
      contents.map((c) => c.id.value),
    );

  const addContent = (value = { id: '', name: '', percent: 0 }) => {
    const row = el('div', { className: 'content' });
    const content: Content = {
      row,
      name: input('content-name', { value: value.name, required: true, maxLength: TITLE_LENGTH }),
      id: input('content-id', {
        ...{ value: value.id || contentId(), required: true, spellcheck: false },
        pattern: '[a-z0-9][a-z0-9_\\-]{0,63}',
      }),
      percent: input('percent', {
        ...{ type: 'number', min: '0.001', max: '100', step: '0.001', required: true },
        value: value.percent ? String(value.percent) : '',
      }),
      data: el('span', { className: 'data' }),
    };
    contents.push(content);
    // 狭い画面では、欄の上の見出しを出さない。
    content.name.ariaLabel = content.name.placeholder = t.contentName;
    content.id.ariaLabel = content.id.placeholder = t.contentId;
    content.percent.ariaLabel = content.percent.placeholder = t.percent;
    row.append(
      ...[content.name, content.id, content.data, content.percent],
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
      ...[t.contentName, t.contentId, t.data.head, t.percent, ''].map((textContent) =>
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
    for (const { id: own, data } of contents) data.textContent = describe(dataOf(own.value));
    dataSection.refresh();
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

  /** いま書いてある品。買い切りは、いつも商品と同じ ID の品が1つ付く。 */
  const itemsNow = () =>
    kind === 'gacha'
      ? contents.map((c) => itemOf(c.id.value, c.name.value))
      : [itemOf(id.value, name.value)];
  const itemOf = (own: string, label: string) => ({
    ...{ id: own, name: label || own, data: dataOf(own) },
  });
  const dataSection = itemDataSection({
    items: itemsNow,
    hasChanged: () => changed.size > 0,
    // 答えにない品は前のまま残す。組み込んだあとのコードには前の値がなく、AI が書き出さないことがある。
    use: (next) => {
      for (const [own, data] of next) changed.set(own, data);
      refresh();
    },
  });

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
    dataSection.node,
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
      const change = dataChange(id.value);
      const product = { name: name.value, price: Number(price.value) };
      if (!change) return { product };
      return { items: { [id.value]: { name: name.value, ...change } }, product };
    }
    const options = drawOptions(Number(price.value), minimumAmount);
    if (options.length === 0) throw new Error(tooCheap);
    if (new Set(contents.map((c) => c.id.value)).size < contents.length) {
      throw new Error(t.duplicatedContent);
    }
    return {
      items: Object.fromEntries(
        contents.map((c) => [c.id.value, { name: c.name.value, ...dataChange(c.id.value) }]),
      ),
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
          'div',
          { className: 'caution' },
          el('b', { textContent: t.rule }),
          el(
            'details',
            {},
            el('summary', { textContent: t.why }),
            el('p', { textContent: t.warning(serviceName) }),
          ),
        ),
      ),
    ),
  );
}

const DESCRIBED = 3;

/** 「attack 120、speed 1.5」のように、始めのいくつかを見せる。 */
function describe(data: ItemData | undefined): string {
  if (!data) return t.data.none;
  const all = Object.entries(data).map(
    ([key, value]) => `${key} ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`,
  );
  return all.length > DESCRIBED ? `${all.slice(0, DESCRIBED).join('、')} …` : all.join('、');
}

interface ItemDataSectionOptions {
  items: () => { id: string; name: string; data: ItemData | undefined }[];
  hasChanged: () => boolean;
  /** 性能を替える。null なら消す。 */
  use: (data: [string, ItemData | null][]) => void;
}

/** 攻撃力などの性能を、AI の答えから受け取る所。 */
function itemDataSection({ items, hasChanged, use }: ItemDataSectionOptions) {
  const result = el('p', { className: 'note', role: 'status' });
  const answer = el('textarea', {
    ...{ name: 'item-data', rows: 6, spellcheck: false },
    ...{ ariaLabel: t.data.answer, placeholder: t.data.placeholder },
  });
  const paste = el(
    'div',
    { className: 'item-data-answer', hidden: true },
    answer,
    button(t.data.use, () => {
      const read = readItemData(answer.value);
      // 空の性能は、ないのと同じ。
      const found = read && Object.entries(read).filter(([, own]) => Object.keys(own).length > 0);
      const known = items().map(({ id }) => id);
      const unknown = (found ?? []).map(([id]) => id).filter((id) => !known.includes(id));
      const unusable = found && unusableName(found);
      const problem = !found
        ? t.data.unreadable
        : unknown.length > 0
          ? t.data.unknown(unknown)
          : unusable && t.data.unusable(unusable);
      result.className = problem ? 'caution' : 'note';
      result.textContent = problem || t.data.used(found?.length ?? 0);
      if (!found || problem) return;
      paste.hidden = true;
      answer.value = '';
      use(found);
    }),
  );
  const list = el('ul', { className: 'item-data-list' });
  const after = el('p', { className: 'note', textContent: t.data.after });
  const stops = el('p', { className: 'note', textContent: t.data.stops });
  const node = el(
    'section',
    { className: 'item-data' },
    el('b', { textContent: t.data.title }),
    el('p', { className: 'note', textContent: t.data.lead }),
    el(
      'div',
      { className: 'actions' },
      copyButton(t.data.copy, () => itemDataPrompt(items())),
      button(t.data.paste, () => {
        paste.hidden = false;
        answer.focus();
      }),
    ),
    ...[paste, result, list, after, stops],
  );
  return {
    node,
    refresh: () => {
      const kept = items().filter(({ data }) => data);
      list.replaceChildren(
        ...kept.map(({ id, name, data }) =>
          el(
            'li',
            {},
            el('span', { textContent: `${name}: ${describe(data)}` }),
            button(t.data.remove, () => {
              result.textContent = '';
              use([[id, null]]);
            }),
          ),
        ),
      );
      list.hidden = after.hidden = kept.length === 0;
      stops.hidden = kept.length === 0 && !hasChanged();
    },
  };
}
