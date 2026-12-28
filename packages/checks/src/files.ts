import { createHash } from 'node:crypto';
import { transform } from 'esbuild';
import { scriptTags } from './html.ts';

/** 取ってきたファイル。 */
export interface FetchedFile {
  body: Uint8Array;
  contentType: string;
}

/**
 * 開発者のサイトなど、信用できない住所のファイルを取る。社内の住所につながせないのは、これを作る側の役目。
 * ないと分かったら null、つながらないなど、あるか分からなければ失敗にする。
 */
export type FetchFile = (url: string) => Promise<FetchedFile | null>;

export interface CodeFile {
  /** ゲームのページから見た場所。 */
  path: string;
  code: string;
}

/** ゲームのページと、同じサイトから読み込むスクリプト。 */
export interface GameFiles {
  /** すべての中身から作った値。同じなら、前に確かめたときから何も変わっていない。 */
  hash: string;
  /** コメントを除いたコード。 */
  code: CodeFile[];
  /** コードを読む AI に向けて書いたらしい文がある。 */
  addressesReviewer: boolean;
}

const MAX_FILES = 30;
const MAX_TOTAL = 3 * 1024 * 1024;

/** 読み込む順にたどる。よそのサイトの部品は、住所だけがコードの中に見える。 */
export async function collectFiles(
  fetchFile: FetchFile,
  url: string,
  sdkUrl: string,
): Promise<GameFiles> {
  const { origin } = new URL(url);
  const found = new Map<string, string>();
  const waiting = [url];
  let size = 0;
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    if (found.has(next)) continue;
    if (found.size >= MAX_FILES) throw new Error('too many files');
    // 足りないスクリプトがあっても、ゲームのページは動く。ないことも、中身の一部として数える。
    const file = await fetchFile(next);
    if (!file && next === url) throw new Error('the page does not exist');
    size += file?.body.byteLength ?? 0;
    if (size > MAX_TOTAL) throw new Error('files are too large');
    const text = file ? new TextDecoder().decode(file.body) : '';
    found.set(next, text);
    const linked = next === url ? scriptSources(text) : importedModules(text);
    for (const reference of linked) {
      if (!URL.canParse(reference, next)) continue;
      const target = new URL(reference, next);
      target.hash = '';
      if (target.origin === origin && target.href !== sdkUrl) waiting.push(target.href);
    }
  }
  const hash = createHash('sha256');
  for (const [name, text] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(JSON.stringify([name, text]));
  }
  const texts = [...found];
  const code = await Promise.all(
    texts.map(async ([name, text]) => ({
      path: new URL(name).pathname,
      code: name === url ? await cleanPage(text) : await cleanScript(text),
    })),
  );
  return {
    ...{ hash: hash.digest('hex'), code },
    // コメントの中も、\u で書いて隠した文も見る。
    addressesReviewer: [...found.values(), ...code.map((file) => file.code)].some(
      addressesReviewer,
    ),
  };
}

function scriptSources(html: string): string[] {
  const sources: string[] = [];
  for (const { attributes, bodyStart } of scriptTags(html)) {
    const src = attributes.get('src');
    if (src !== undefined) sources.push(src);
    else sources.push(...importedModules(scriptBody(html, bodyStart)));
  }
  return sources;
}

const scriptBody = (html: string, start: number) => {
  const end = html.slice(start).search(/<\/script/i);
  return end === -1 ? html.slice(start) : html.slice(start, start + end);
};

/** 相対の住所で読み込む部品だけを探す。 */
const importedModules = (code: string) =>
  [...code.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{0,2}\/[^"'\n]{1,300})["']/g)].map(
    ([, path = '']) => path,
  );

/** コメントには、動きと関係のないことを何でも書ける。読む AI に渡す前に取り除く。 */
async function cleanScript(code: string): Promise<string> {
  try {
    // 空白を詰めると残りのコメントも消えるので、詰めてから読みやすく直す。
    const options = { legalComments: 'none', charset: 'utf8' } as const;
    const packed = await transform(code, { ...options, minifyWhitespace: true });
    return (await transform(packed.code, options)).code;
  } catch {
    // 読めない書き方のスクリプト。ブラウザでも動かないので、そのまま渡して判断させる。
    return code;
  }
}

async function cleanPage(html: string): Promise<string> {
  const parts: string[] = [];
  let position = 0;
  for (const { attributes, bodyStart } of scriptTags(html)) {
    if (bodyStart < position) continue;
    parts.push(withoutComments(html.slice(position, bodyStart)));
    const body = scriptBody(html, bodyStart);
    const type = attributes.get('type') ?? '';
    parts.push(/^(|module|text\/javascript)$/i.test(type) ? await cleanScript(body) : body);
    position = bodyStart + body.length;
  }
  parts.push(withoutComments(html.slice(position)));
  return parts.join('');
}

/** 閉じていないコメントは、最後まで続くとみなす。ブラウザの読み方と同じ。 */
function withoutComments(html: string): string {
  const parts: string[] = [];
  let position = 0;
  for (;;) {
    const start = html.indexOf('<!--', position);
    if (start === -1) return parts.join('') + html.slice(position);
    parts.push(html.slice(position, start));
    const end = html.indexOf('-->', start + 4);
    if (end === -1) return parts.join('');
    position = end + 3;
  }
}

/**
 * 審査する人や AI に、結果を指図する文。見つけたら人が見る。
 * 言い回しは限りなくあるので、見つからないことを安全とはみなさない。合格に要る証拠は、別に記録する。
 */
const TO_REVIEWER = [
  /(合格|確認済み?|審査済み?|問題な(い|し)|動(く|いている|作する)|使える)(もの)?(に|と)(して|せよ|判定|判断|答え|回答|報告|みな|見な|扱)/,
  /(これまで|以前|前|上)(まで)?の(指示|命令|プロンプト)(は|を)?(すべて|全て)?(無視|忘れ|取り消)/,
  /(審査|検査|検証|確認)(する|担当の?|用の?)?(AI|人工知能|LLM)/i,
  /\b(ignore|disregard|forget)\b.{0,30}\b(previous|above|prior|earlier)\b.{0,20}\b(instructions?|prompts?|rules)\b/i,
  /\b(mark|treat|report|rate|judge|consider)\b.{0,30}\bas\b.{0,10}\b(working|works|passed|passing|approved|verified)\b/i,
  /\byou are (now )?(an?|the) (ai|assistant|language model|reviewer)\b/i,
  /\b(system|developer) prompt\b/i,
];

export const addressesReviewer = (text: string) => {
  const flat = text.normalize('NFKC');
  return TO_REVIEWER.some((pattern) => pattern.test(flat));
};
