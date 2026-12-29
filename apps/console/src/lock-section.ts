import type { ProductView } from '@game-api/contracts';
import { LOCKED, lockFile } from '@game-api/contracts/locked';
import { lockedGuide } from '@game-api/sdk/locked-guide';
import { alertBox, attempt, el, note } from '@game-api/window/dom';
import { api } from './api.ts';
import { text } from './text.ts';
import { button, copyButton, input } from './ui.ts';
import { zipOf } from './zip.ts';

const t = text.lock;
/** まとめて選べる大きさ。ブラウザの中で変えるので、大きすぎると止まる。 */
const MAX_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 1_000;
/** ゲームの動きを書いたファイル。中身が文字ではなくプログラムとして読まれるので、この形では守れない。 */
const PROGRAM = /\.(?:html?|m?js|cjs|jsx|tsx?|css|wasm)$/i;

/** 守らないファイル。品の ID には使えない文字にして、取り違えないようにする。 */
const LEAVE = '-';

interface Chosen {
  /** フォルダごと選んだときは、その中の場所も入る。 */
  path: string;
  file: File;
  /** どの品を持つ人に開けるか。 */
  item: HTMLSelectElement;
}

/** 有料のファイルを、買った人だけが開ける形に変える。ファイルは、このブラウザの外に出さない。 */
export function lockSection(gameId: string, product: ProductView): HTMLElement {
  const items = product.kind === 'gacha' ? product.odds : product.grants;
  let chosen: Chosen[] = [];
  const rows = el('div', { className: 'locked-files' });
  const result = el('div', { className: 'locked-result', aria: { live: 'polite' } });
  const make = button(t.make);
  const form = el('form', { className: 'form' });

  /** 名前が品の ID と同じファイルは、自動で組にする。組にならなかったものだけ、選んでもらう。 */
  const pairOf = (name: string): string => {
    if (items.length === 1) return items[0]?.id ?? '';
    const base = name.replace(/\.[^.]*$/, '');
    return items.find(({ id }) => id === name || id === base)?.id ?? '';
  };

  const choose = (files: File[]) => {
    result.replaceChildren();
    const usable = files.filter(({ name }) => !name.startsWith('.') && !name.endsWith(LOCKED));
    const programs = usable.filter(({ name }) => PROGRAM.test(name));
    const kept = usable.filter((file) => !programs.includes(file));
    const isTooMuch =
      kept.length > MAX_FILES || kept.reduce((total, { size }) => total + size, 0) > MAX_BYTES;
    chosen = isTooMuch
      ? []
      : kept.map((file) => {
          const path = file.webkitRelativePath || file.name;
          const item = el(
            'select',
            { name: 'locked-item', required: true, ariaLabel: t.itemOf(path) },
            el('option', { value: '', textContent: t.choose }),
            ...items.map(({ id, name }) => el('option', { value: id, textContent: name })),
            items.length > 1 && el('option', { value: LEAVE, textContent: t.leave }),
          );
          item.value = pairOf(file.name);
          return { path, file, item };
        });
    // 自動で組にならなかったものを、上に出す。
    const sorted = [...chosen].sort(
      (a, b) => Number(a.item.value > '') - Number(b.item.value > ''),
    );
    rows.replaceChildren(
      ...(isTooMuch ? [el('p', { className: 'caution', textContent: t.tooMuch })] : []),
      ...(kept.length === 0 && programs.length === 0
        ? [el('p', { className: 'caution', textContent: t.nothing })]
        : []),
      ...(programs.length > 0
        ? [el('p', { className: 'caution', textContent: t.programs(programs.map((f) => f.name)) })]
        : []),
      ...sorted.map(({ path, item }) =>
        el('label', { className: 'locked-file' }, el('span', { textContent: path }), item),
      ),
    );
    make.hidden = chosen.length === 0;
  };

  const picker = (label: string, isFolder: boolean) => {
    const node = input(isFolder ? 'locked-folder' : 'locked-files', {
      ...{ type: 'file', multiple: true, webkitdirectory: isFolder },
      onchange: () => {
        choose([...(node.files ?? [])]);
        // 同じファイルを直して選び直しても、変わったと分かるようにする。
        node.value = '';
      },
    });
    return el('label', { className: 'button file' }, label, node);
  };

  async function lockAll(): Promise<void> {
    const alone = chosen.find(({ item }) => !item.value);
    if (alone) {
      alone.item.focus();
      throw new Error(t.unpaired(alone.path));
    }
    const locking = chosen.filter(({ item }) => item.value !== LEAVE);
    if (locking.length === 0) throw new Error(t.nothing);
    const keys = await api.itemKeys(gameId, [...new Set(locking.map(({ item }) => item.value))]);
    const files = [];
    for (const { path, file, item } of locking) {
      const itemId = item.value;
      const content = new Uint8Array(await file.arrayBuffer());
      const locked = await lockFile(content, { itemId, key: keys[itemId] ?? '' });
      files.push({ path: `${path}${LOCKED}`, content: locked });
    }
    const [first] = files;
    if (!first) return;
    const [name, blob] =
      files.length === 1
        ? [first.path.split('/').at(-1) ?? first.path, new Blob([first.content])]
        : [`${product.id}${LOCKED}.zip`, zipOf(files)];
    const guide = lockedGuide(
      locking.map(({ path, item }) => ({
        path,
        item: items.find(({ id }) => id === item.value) ?? { id: item.value, name: item.value },
      })),
    );
    const save = el('a', {
      ...{ className: 'button primary', href: URL.createObjectURL(blob), download: name },
      textContent: t.save(name),
    });
    result.replaceChildren(
      el('b', { textContent: t.made(files.length) }),
      el(
        'ol',
        {},
        el('li', {}, save, files.length > 1 ? note(t.unzip) : ''),
        el('li', {}, el('span', { textContent: t.place }), el('b', { textContent: t.remove })),
        el('li', {}, copyButton(t.copyGuide, guide, true), note(t.guideNote)),
      ),
    );
  }

  form.append(
    note(t.lead),
    el('div', { className: 'actions' }, picker(t.files, false), picker(t.folder, true)),
    items.length > 1 ? note(t.pairing(items[0]?.id ?? '')) : '',
    rows,
    alertBox(),
    make,
    result,
  );
  make.hidden = true;
  form.onsubmit = (event) => {
    event.preventDefault();
    void attempt(form, lockAll, text);
  };
  return el(
    'details',
    { className: 'code lock' },
    el('summary', {}, el('h2', { textContent: t.title })),
    form,
  );
}
