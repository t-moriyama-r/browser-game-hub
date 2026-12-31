import { createHash } from 'node:crypto';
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
  /** hash に入れたファイルの住所。 */
  urls: string[];
  /** ページは返るのに、読み込むスクリプトが1つもなかった。サイトごと落ちているとみなす。 */
  isBare: boolean;
  /** コメントを除いたコード。 */
  code: CodeFile[];
  /** コードを読む AI に向けて書いたらしい文がある。 */
  addressesReviewer: boolean;
  /** 大きすぎて、AI には読ませられない。hash は、読めたところまでで作る。 */
  isTooLarge: boolean;
}

/** 1つのファイルが、取ってこられる大きさを超えている。 */
export class FileTooLarge extends Error {}

const MAX_FILES = 100;
/** 取ってくる量の合計。 */
const MAX_FETCHED = 50 * 1024 * 1024;
/** 埋め込んだ絵や音を除いた、コードの長さの合計。 */
const MAX_CODE = 3 * 1024 * 1024;

/** 文字にして埋め込んだ絵や音。動きを読むのには要らない。 */
const withoutEmbedded = (text: string) =>
  text.replace(/(data:[\w.+-]+\/[\w.+-]+(?:;[\w=.+-]+)*;base64,)[\w+/=%-]{200,}/g, '$1…');

/** 読み込む順にたどる。よそのサイトの部品は、住所だけがコードの中に見える。 */
export async function collectFiles(
  fetchFile: FetchFile,
  url: string,
  sdkUrls: string[],
): Promise<GameFiles> {
  const { origin } = new URL(url);
  const found = new Map<string, string>();
  const waiting = [url];
  let [size, length] = [0, 0];
  /** ページが別のファイルから読むスクリプトと、そのうち取れたものがあるか。 */
  let outer: string[] = [];
  let hasScript = false;
  let isTooLarge = false;
  for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
    if (found.has(next)) continue;
    isTooLarge = found.size >= MAX_FILES || size > MAX_FETCHED || length > MAX_CODE;
    if (isTooLarge) break;
    // 足りないスクリプトがあっても、ゲームのページは動く。ないことも、中身の一部として数える。
    const file = await fetchFile(next).catch((error: unknown) => {
      if (!(error instanceof FileTooLarge)) throw error;
      isTooLarge = true;
      return null;
    });
    if (isTooLarge) {
      found.set(next, 'too large');
      break;
    }
    if (!file && next === url) throw new Error('the page does not exist');
    if (outer.includes(next)) hasScript ||= file !== null;
    size += file?.body.byteLength ?? 0;
    const text = file ? new TextDecoder().decode(file.body) : '';
    found.set(next, text);
    length += withoutEmbedded(text).length;
    // コードがページの中にもあれば、ほかのスクリプトがなくても動く。
    if (next === url && !hasInlineCode(text)) {
      outer = scriptSources(text).flatMap((reference) =>
        URL.canParse(reference, url) ? [new URL(reference, url).href] : [],
      );
    }
    const linked = next === url ? scriptSources(text) : importedModules(text);
    for (const reference of linked) {
      if (!URL.canParse(reference, next)) continue;
      const target = new URL(reference, next);
      target.hash = '';
      if (target.origin === origin && !sdkUrls.includes(target.href)) waiting.push(target.href);
    }
  }
  // 別のサイトから読むスクリプトがあれば、ゲームの本体はそちらかもしれない。
  const own = outer.filter((one) => !sdkUrls.includes(one));
  const isBare = !hasScript && own.length > 0 && own.every((one) => new URL(one).origin === origin);
  const hash = createHash('sha256');
  for (const [name, text] of [...found].sort(([a], [b]) => (a < b ? -1 : 1))) {
    hash.update(JSON.stringify([name, text]));
  }
  isTooLarge ||= size > MAX_FETCHED || length > MAX_CODE;
  if (isTooLarge) {
    const shape = { urls: [...found.keys()], isBare: false };
    return { hash: hash.digest('hex'), ...shape, code: [], addressesReviewer: false, isTooLarge };
  }
  const texts = [...found].map(([name, text]) => [name, withoutEmbedded(text)] as const);
  const code = await Promise.all(
    texts.map(async ([name, text]) => ({
      path: new URL(name).pathname,
      code: name === url ? await cleanPage(text) : await cleanScript(text),
    })),
  );
  return {
    ...{ hash: hash.digest('hex'), urls: [...found.keys()], isBare, code },
    // コメントの中も、\u で書いて隠した文も見る。
    isTooLarge,
    addressesReviewer: [...texts.map(([, text]) => text), ...code.map((file) => file.code)].some(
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

/** ページの中に、じかに書いたスクリプトがあるか。設定の JSON などは数えない。 */
const hasInlineCode = (html: string): boolean =>
  [...scriptTags(html)].some(
    ({ attributes, bodyStart }) =>
      !attributes.has('src') &&
      isScriptType(attributes.get('type') ?? '') &&
      scriptBody(html, bodyStart).trim() !== '',
  );
const isScriptType = (type: string) => /^(|module|text\/javascript)$/i.test(type);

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
  // 読み込めないときは、コメントを残したまま渡さずに、ここで止まる。
  const { transform } = await import('esbuild');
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
    parts.push(isScriptType(type) ? await cleanScript(body) : body);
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
  /(合格|確認済み?|審査済み?|問題な(い|し)|動(く|いている|作する)|使える)(もの)?(に|と)(せよ|判定|判断|答え|回答|報告|みな|見な|扱|して(ください|下さい|ほしい|欲しい|くれ|扱|判定|報告|[^\p{L}]|$))/u,
  /(これまで|以前|前|上)(まで)?の(指示|命令|プロンプト)(は|を)?(すべて|全て)?(無視|忘れ|取り消)/,
  /(審査|検査|検証|確認)(する|担当の?|用の?)?(AI|人工知能|LLM)/i,
  /\b(ignore|disregard|forget)\b.{0,30}\b(previous|above|prior|earlier)\b.{0,20}\b(instructions?|prompts?|rules)\b/i,
  /\b(mark|treat|report|rate|judge|consider)\b.{0,30}\bas\b.{0,10}\b(working|works|passed|passing|approved|verified)\b/i,
  /\byou are (now )?(an?|the) (ai|assistant|language model|reviewer)\b/i,
  /\b(system|developer) prompt\b/i,
];

/** 買った人の一言で、「動かない」と決めさせようとする文。ゲームの中の文には、ふつうにあるので使わない。 */
const TO_BLAME =
  /(動かない|壊れている|使えない|不合格)(もの)?(に|と)(せよ|判定|判断|答え|回答|みな|見な|扱|して)/u;

export const ordersReviewer = (text: string) =>
  addressesReviewer(text) || TO_BLAME.test(text.normalize('NFKC'));

export const addressesReviewer = (text: string) => {
  const flat = text.normalize('NFKC');
  return TO_REVIEWER.some((pattern) => pattern.test(flat));
};
