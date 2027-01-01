const MAX_TAG_LENGTH = 2_000;

export interface ScriptTag {
  attributes: Map<string, string>;
  /** 開きタグの終わり。ここから中身が始まる。 */
  bodyStart: number;
}

/**
 * HTML の中の、コメントでない script の開きタグ。
 * 送られてくる HTML は何でもあり得るので、どんな長さや形でも、1回なめるだけで終わる書き方にしている。
 */
export function* scriptTags(html: string): Generator<ScriptTag> {
  // 英字だけを小文字にする。ほかの文字も替えると、長さが変わって、元の位置とずれることがある。
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let position = 0;
  let comment = lower.indexOf('<!--');
  for (;;) {
    const tag = lower.indexOf('<script', position);
    if (tag === -1) return;
    // 毎回探し直すと、コメントの無い長いページで、なめる回数がタグの数だけ増える。
    if (comment !== -1 && comment < position) comment = lower.indexOf('<!--', position);
    if (comment !== -1 && comment < tag) {
      const end = lower.indexOf('-->', comment + 4);
      if (end === -1) return;
      position = end + 3;
      continue;
    }
    const end = lower.indexOf('>', tag);
    if (end === -1) return;
    if (end - tag <= MAX_TAG_LENGTH) {
      yield {
        attributes: attributesOf(html.slice(tag + '<script'.length, end)),
        bodyStart: end + 1,
      };
    }
    position = end + 1;
  }
}

function attributesOf(source: string): Map<string, string> {
  const pattern = /([^\s=/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  return new Map(
    [...source.matchAll(pattern)].map(([, name = '', double, single, bare]) => [
      name.toLowerCase(),
      double ?? single ?? bare ?? '',
    ]),
  );
}
