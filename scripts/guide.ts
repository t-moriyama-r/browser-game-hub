/**
 * 開発者向けの使い方のページを作る。文は docs/guide/src、画像は docs/guide/img。
 * 使い方: pnpm guide
 * できるのは、GitHub でそのまま読める Markdown と、公開するときに使う1枚の HTML。どちらも docs/guide に置く。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SDK_GLOBAL, SERVICE_NAME } from '../packages/sdk/src/service.ts';

const GUIDE = new URL('../docs/guide/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, GUIDE), 'utf8');

const DRAFT = `開発中の下書きです。まだ使えません。画面は、お金の動かない練習用を撮ったものです。料金などの数字と、英字の名前(${SDK_GLOBAL})は、まだ仮のものです。`;
const ORIGIN = 'http://localhost:8787';
const GROUPS = [
  ['はじめる', ['start', 'setup', 'prompts']],
  ['困ったとき・お金', ['trouble', 'money', 'players']],
  ['知っておくこと', ['rules', 'status', 'code']],
] as const;
const ORDER = GROUPS.flatMap(([, ids]) => [...ids]);

const fill = (text: string) =>
  text
    .replaceAll('{{NAME}}', SERVICE_NAME)
    .replaceAll('{{HUB}}', SDK_GLOBAL)
    .replaceAll('{{ORIGIN}}', ORIGIN);

interface Figure {
  type: 'figure';
  alt: string;
  file: string;
  caption: string;
}
type Block =
  | { type: 'title'; text: string }
  | { type: 'heading' | 'text' | 'say'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'table'; head: string[]; rows: string[][] }
  | { type: 'code'; language: string; text: string }
  | { type: 'shots'; layout: string; figures: Figure[] }
  | { type: 'split'; total: string; parts: { who: string; share: string; yen: string }[] }
  | { type: 'more'; title: string; blocks: Block[] }
  | { type: 'go'; text: string; page: string }
  | { type: 'prompt'; text: string }
  | { type: 'sample' }
  | Figure;

const cellsOf = (line: string) =>
  line
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());

/** 決まった書き方だけを読む。Markdown に、画像を並べる「:::row」などを足したもの。 */
function parse(source: string): Block[] {
  const lines = source.trim().split('\n');
  const blocks: Block[] = [];
  /** 続く行を、当てはまる間だけ取る。 */
  const take = (pattern: RegExp) => {
    const taken: string[] = [];
    while (lines[0] !== undefined && pattern.test(lines[0])) taken.push(lines.shift() ?? '');
    return taken;
  };
  const takeUntil = (end: string) => {
    const at = lines.indexOf(end);
    if (at < 0) throw new Error(`「${end}」で閉じていません`);
    return lines.splice(0, at + 1).slice(0, -1);
  };
  while (lines.length > 0) {
    const list = /^(\d+\.|-) /.exec(lines[0] ?? '');
    if (list) {
      const mark = list[1] === '-' ? /^- / : /^\d+\. /;
      const items = take(mark).map((line) => line.replace(mark, ''));
      blocks.push({ type: 'list', ordered: list[1] !== '-', items });
      continue;
    }
    if (lines[0]?.startsWith('|')) {
      const [head = [], , ...rows] = take(/^\|/).map(cellsOf);
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    const line = lines.shift() ?? '';
    const match = (pattern: RegExp) =>
      pattern
        .exec(line)
        ?.slice(1)
        .map((part) => part || '');
    let parts: string[] | undefined;
    if (!line.trim()) continue;
    else if ((parts = match(/^:::(\w+) ?(.*)$/))) {
      const [kind = '', title = ''] = parts;
      const inner = takeUntil(':::');
      if (kind === 'more') blocks.push({ type: 'more', title, blocks: parse(inner.join('\n')) });
      else if (kind === 'split') {
        const [total = '', ...shares] = inner;
        const split = shares.map((text) => {
          const [who = '', share = '', yen = ''] = text.split(' ');
          return { who, share, yen };
        });
        blocks.push({ type: 'split', total, parts: split });
      } else {
        const figures = parse(inner.join('\n')).filter((block) => block.type === 'figure');
        blocks.push({ type: 'shots', layout: kind, figures });
      }
    } else if ((parts = match(/^\{\{PROMPT:(\w+)\}\}$/))) {
      blocks.push({ type: 'prompt', text: fill(read(`src/prompts/${parts[0] ?? ''}.md`)).trim() });
    } else if (line === '{{SAMPLE}}') blocks.push({ type: 'sample' });
    else if ((parts = match(/^\{\{SAY:(.+)\}\}$/)))
      blocks.push({ type: 'say', text: parts[0] ?? '' });
    else if ((parts = match(/^!\[([^\]]+)\]\((\S+?)(?: "(.+)")?\)$/))) {
      const [alt = '', file = '', caption = ''] = parts;
      blocks.push({ type: 'figure', alt, file, caption });
    } else if ((parts = match(/^\[([^\]]+)\]\(#(\w+)\)$/))) {
      blocks.push({ type: 'go', text: parts[0] ?? '', page: parts[1] ?? '' });
    } else if ((parts = match(/^# (.+)$/))) blocks.push({ type: 'title', text: parts[0] ?? '' });
    else if ((parts = match(/^## (.+)$/))) blocks.push({ type: 'heading', text: parts[0] ?? '' });
    else if ((parts = match(/^```(\w*)$/))) {
      const text = takeUntil('```').join('\n');
      blocks.push({ type: 'code', language: parts[0] ?? '', text });
    } else blocks.push({ type: 'text', text: line });
  }
  return blocks;
}

const pages = () =>
  ORDER.map((id) => {
    const blocks = parse(fill(read(`src/pages/${id}.md`)));
    const title = blocks.find((block) => block.type === 'title')?.text ?? id;
    return { id, title, blocks };
  });
type Page = ReturnType<typeof pages>[number];

// ---- GitHub で読む Markdown ----

const fileOf = (id: string) => (id === 'start' ? 'README.md' : `${id}.md`);
const SAMPLE = '../../examples/gacha-game/AI_GUIDE.md';
const WIDTHS: Record<string, number> = { row: 380, steps: 260, flow: 200 };

const row = (cells: string[]) => `| ${cells.join(' | ')} |`;
const tableOf = (head: string[], rows: string[][]) =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n');
const picture = ({ alt, file }: Figure, width: number) =>
  `<img src="img/${file}" width="${width}" alt="${escape(alt)}">`;
/** GitHub が見出しに付ける名前。 */
const anchorOf = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M} _-]/gu, '')
    .replace(/ /g, '-');
/** 「#setup」はページへ、「#setup-7」はその手順の見出しへ。 */
const linkTo = (id: string, step?: string) => {
  if (!step) return fileOf(id);
  const heading = new RegExp(`^## (${step}\\. .+)$`, 'm').exec(
    fill(read(`src/pages/${id}.md`)),
  )?.[1];
  if (!heading) throw new Error(`手順がありません: ${id} の ${step}`);
  return `${fileOf(id)}#${anchorOf(heading)}`;
};
const toPages = (text: string) =>
  text.replace(
    /\]\(#(\w+)(?:-(\d+))?\)/g,
    (_, id: string, step?: string) => `](${linkTo(id, step)})`,
  );

function markdownOf(block: Block): string {
  switch (block.type) {
    case 'title':
      return `# ${block.text}`;
    case 'heading':
      return `## ${block.text}`;
    case 'text':
      return toPages(block.text);
    case 'go':
      return `**[${block.text}](${fileOf(block.page)})**`;
    case 'list':
      return block.items
        .map((item, index) => `${block.ordered ? `${index + 1}.` : '-'} ${toPages(item)}`)
        .join('\n');
    case 'table':
      return tableOf(
        block.head,
        block.rows.map((cells) => cells.map(toPages)),
      );
    case 'code':
      return `\`\`\`${block.language}\n${block.text}\n\`\`\``;
    case 'say':
      return `\`\`\`text\n${block.text}\n\`\`\``;
    case 'prompt':
      return `<details>\n<summary><b>貼る文を開く</b>(右上に出る四角い印を押すと、コピーできます)</summary>\n\n\`\`\`text\n${block.text}\n\`\`\`\n\n</details>`;
    case 'sample':
      return `[見本を開く](${SAMPLE})`;
    case 'figure':
      return picture(block, 640) + (block.caption && `\n\n${block.caption}`);
    case 'shots': {
      const width = WIDTHS[block.layout];
      if (!width) throw new Error(`知らない並べ方です: ${block.layout}`);
      return tableOf(
        block.figures.map(({ caption }) => caption),
        [block.figures.map((figure) => picture(figure, width))],
      );
    }
    case 'split':
      return tableOf(
        [block.total, ''],
        block.parts.map(({ who, share, yen }) => [who, `**${yen}**(${share}%)`]),
      );
    case 'more':
      return `<details>\n<summary>${escape(block.title)}</summary>\n\n${block.blocks.map(markdownOf).join('\n\n')}\n\n</details>`;
  }
}

function markdownPage({ id, blocks }: Page, all: Page[]): string {
  const [title, ...rest] = blocks.map(markdownOf);
  const next = all[ORDER.indexOf(id) + 1];
  const isStart = id === 'start';
  const contents = GROUPS.map(([name, ids]) =>
    [
      `**${name}**`,
      ids
        .filter((one) => one !== 'start')
        .map((one) => `- [${all.find((page) => page.id === one)?.title ?? one}](${fileOf(one)})`)
        .join('\n'),
    ].join('\n\n'),
  );
  return [
    '<!-- pnpm guide で作ったもの。直すのは src の下。 -->',
    title,
    isStart ? `[${SERVICE_NAME}の README に戻る](../../README.md)` : '[目次に戻る](README.md#目次)',
    `> ${DRAFT}`,
    ...rest,
    ...(isStart ? ['## 目次', ...contents] : []),
    ...(next && !isStart ? ['---', `次へ: [${next.title}](${fileOf(next.id)})`] : []),
  ]
    .join('\n\n')
    .concat('\n');
}

// ---- 公開するときの HTML ----

function escape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
const inline = (text: string) =>
  escape(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

/** WebP の大きさ。読み込む前に、場所を空けておくため。 */
function sizeOf(file: string): [number, number] {
  const bytes = readFileSync(new URL(`img/${file}`, GUIDE));
  const kind = bytes.toString('latin1', 12, 16);
  if (kind === 'VP8 ') return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  if (kind === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
  const bits = bytes.readUInt32LE(21);
  return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
}

const codeHtml = (text: string) => `<pre tabindex="0"><code>${escape(text)}</code></pre>`;
const figureHtml = ({ alt, file, caption }: Figure) => {
  const [width, height] = sizeOf(file);
  const image = `<img src="img/${file}" width="${width}" height="${height}" loading="lazy" alt="${escape(alt)}">`;
  const words = caption && `<figcaption>${inline(caption)}</figcaption>`;
  return `<figure><button class="zoom" type="button" aria-label="大きく見る: ${escape(alt)}">${image}</button>${words}</figure>`;
};

/** id は、そのページの名前。手順の見出しに、飛び先の名前を付けるのに使う。 */
function htmlOf(block: Block, id: string): string {
  switch (block.type) {
    case 'title':
      return `<h1>${inline(block.text)}</h1>`;
    case 'heading': {
      const [, step, text] = /^(\d+)\. (.+)$/.exec(block.text) ?? [];
      return step
        ? `<h2 id="${id}-${step}"><i>${step}</i>${inline(text ?? '')}</h2>`
        : `<h2>${inline(block.text)}</h2>`;
    }
    case 'text':
      return `<p>${inline(block.text)}</p>`;
    case 'go':
      return `<p><a class="go" href="#${block.page}">${inline(block.text)}</a></p>`;
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul';
      return `<${tag}>${block.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`;
    }
    case 'table': {
      const head = block.head.map((cell) => `<th>${inline(cell)}</th>`).join('');
      const rows = block.rows.map((cells) =>
        cells
          .map((cell, n) => `<td data-l="${escape(block.head[n] ?? '')}">${inline(cell)}</td>`)
          .join(''),
      );
      const body = rows.map((cells) => `<tr>${cells}</tr>`).join('');
      return `<table class="stack"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
    }
    case 'code':
      return codeHtml(block.text);
    case 'say':
      return `<div class="say"><p>${escape(block.text)}</p><button class="copy" type="button">コピー</button></div>`;
    case 'prompt':
      return `<div class="prompt"><button class="copy" type="button">この文をコピー</button><details><summary>中身を見る</summary><div>${codeHtml(block.text)}</div></details></div>`;
    case 'sample':
      return codeHtml(read(SAMPLE).trim());
    case 'figure':
      return figureHtml(block);
    case 'shots':
      return `<div class="shots ${block.layout}">${block.figures.map(figureHtml).join('\n')}</div>`;
    case 'split': {
      const parts = block.parts.map(
        ({ who, share, yen }) =>
          `<span style="flex:${share}"><b>${escape(yen)}</b>${escape(who)}</span>`,
      );
      return `<div class="split"><p>${inline(block.total)}</p><div>${parts.join('')}</div></div>`;
    }
    case 'more':
      return `<details><summary>${inline(block.title)}</summary><div>${block.blocks.map((inner) => htmlOf(inner, id)).join('\n')}</div></details>`;
  }
}

function htmlPage(all: Page[]): string {
  const nameOf = (id: string) =>
    id === 'start' ? 'はじめに' : (all.find((page) => page.id === id)?.title ?? id);
  const nav = GROUPS.map(
    ([name, ids]) =>
      `<h2>${name}</h2>${ids.map((id) => `<a href="#${id}">${escape(nameOf(id))}</a>`).join('')}`,
  );
  const views = all.map(({ id, blocks }, index) => {
    const next = all[index + 1];
    const link =
      next && index > 0
        ? `<p class="next"><a href="#${next.id}">次へ: ${escape(next.title)}</a></p>`
        : '';
    const body = blocks.map((block) => htmlOf(block, id)).join('\n');
    return `<div class="view" id="${id}"${index > 0 ? ' hidden' : ''}><article>${body}${link}</article></div>`;
  });
  return read('src/template.html')
    .replaceAll('%NAME%', () => SERVICE_NAME)
    .replace('%DRAFT%', () => escape(DRAFT))
    .replace('%NAV%', () => nav.join(''))
    .replace('%VIEWS%', () => views.join('\n'));
}

/** できるファイルの名前と中身。 */
export function buildGuide(): Map<string, string> {
  const all = pages();
  return new Map([
    ...all.map((page) => [fileOf(page.id), markdownPage(page, all)] as const),
    ['index.html', htmlPage(all)],
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = buildGuide();
  for (const [name, text] of files) writeFileSync(new URL(name, GUIDE), text);
  const made = [...files.values()].join('\n');
  const unused = readdirSync(new URL('img/', GUIDE)).filter((file) => !made.includes(file));
  console.log(`${files.size}個のファイルを作りました`);
  if (unused.length > 0) console.log(`使っていない画像: ${unused.join('、')}`);
}
