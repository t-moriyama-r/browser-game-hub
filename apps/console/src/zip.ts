/** いくつものファイルを、1つの zip にまとめる。中身は暗号になっていて縮まないので、そのまま並べるだけにする。 */
export interface ZipEntry {
  path: string;
  content: Uint8Array<ArrayBuffer>;
}

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value;
});
function checksum(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = (TABLE[(value ^ byte) & 255] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** 数を [長さ, 値] の順に、小さい桁から並べる。 */
function numbers(...values: [2 | 4, number][]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(values.reduce((total, [size]) => total + size, 0));
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const [size, value] of values) {
    if (size === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += size;
  }
  return bytes;
}

/** 名前は UTF-8。日付は入れない(1980年1月1日)。 */
const UTF8 = 0x0800;
const NO_DATE = 0x0021;

export function zipOf(entries: ZipEntry[]): Blob {
  const files: Uint8Array<ArrayBuffer>[] = [];
  const index: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  for (const { path, content } of entries) {
    const name = new TextEncoder().encode(path);
    const about = numbers(
      ...([
        [2, 20],
        [2, UTF8],
        [2, 0],
        [2, 0],
        [2, NO_DATE],
      ] as [2, number][]),
      ...([
        [4, checksum(content)],
        [4, content.length],
        [4, content.length],
      ] as [4, number][]),
      ...([
        [2, name.length],
        [2, 0],
      ] as [2, number][]),
    );
    const head = numbers([4, 0x04034b50]);
    files.push(head, about, name, content);
    index.push(
      numbers([4, 0x02014b50], [2, 20]),
      about,
      numbers([2, 0], [2, 0], [2, 0], [4, 0], [4, at]),
      name,
    );
    at += head.length + about.length + name.length + content.length;
  }
  const size = index.reduce((total, { length }) => total + length, 0);
  const count = entries.length;
  const end = numbers(
    [4, 0x06054b50],
    [2, 0],
    [2, 0],
    [2, count],
    [2, count],
    [4, size],
    [4, at],
    [2, 0],
  );
  return new Blob([...files, ...index, end], { type: 'application/zip' });
}
