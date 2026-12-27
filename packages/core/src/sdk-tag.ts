const MAX_TAG_LENGTH = 2_000;

/**
 * HTML に、このゲームの SDK を読み込む行があるか。
 * 送られてくる HTML は何でもあり得るので、どんな長さや形でも、1回なめるだけで終わる書き方にしている。
 */
export function hasSdkTag(html: string, sdkUrl: string, gameId: string): boolean {
  const lower = html.toLowerCase();
  let position = 0;
  let comment = lower.indexOf('<!--');
  for (;;) {
    const tag = lower.indexOf('<script', position);
    if (tag === -1) return false;
    // 毎回探し直すと、コメントの無い長いページで、なめる回数がタグの数だけ増える。
    if (comment !== -1 && comment < position) comment = lower.indexOf('<!--', position);
    if (comment !== -1 && comment < tag) {
      const end = lower.indexOf('-->', comment + 4);
      if (end === -1) return false;
      position = end + 3;
      continue;
    }
    const end = lower.indexOf('>', tag);
    if (end === -1) return false;
    if (end - tag <= MAX_TAG_LENGTH) {
      const attributes = attributesOf(html.slice(tag + '<script'.length, end));
      if (attributes.get('src') === sdkUrl && attributes.get('data-game') === gameId) return true;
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
