/** 本物のブラウザを使わずに、「絵」の違いも見られるようにした、練習用の動かし方。 */
import type { FetchFile, Moment, Runner, RunRequest } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';

/** 本物の動かし方と同じ細かさ。上の20行に文を、下の20行に絵を写す。 */
const [COLUMNS, ROWS, TEXT_ROWS] = [64, 40, 20];
const MARK = '▦';
const BLANK = 255;

/** 本物の動かし方は、70ミリ秒ほどの間を空けて3枚撮り、その間に変わった升を捨てる。ここでは、それより短い繰り返しを「動いている」とみなす。 */
const [FRAMES, FRAME_MS] = [3, 70];
const MOVING = 0x4e00 + 0x1000;

/**
 * jsdom には絵を描く機能がないので、描かれたものを粗い升に写し、文字にしてページの最後に置く。
 * 繰り返しの中で変わった升は、続けて3回そろうまで「動いている」印にする。実際の時間で撮り比べると、
 * 込み合い方で枚数が変わり、同じゲームの答えがぶれる。
 */
const PRELUDE = `(() => {
  const [columns, rows] = [${COLUMNS}, ${ROWS - TEXT_ROWS}];
  const shade = (color) => [...String(color)].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 251, 7);
  const paintings = [];
  let ticks = 0;
  const repeat = window.setInterval;
  window.setInterval = (work, ms, ...rest) => repeat(typeof work !== 'function' || ms > ${FRAME_MS} ? work : (...given) => {
    const before = paintings.map(({ cells }) => [...cells]);
    try { work(...given); } finally {
      ticks += 1;
      paintings.forEach(({ cells, movedAt, show }, n) => {
        cells.forEach((cell, i) => { if (cell !== (before[n]?.[i] ?? 0)) movedAt[i] = ticks; });
        show();
      });
    }
  }, ms, ...rest);
  HTMLCanvasElement.prototype.getContext = function () {
    if (this.context) return this.context;
    const canvas = this, cells = new Array(columns * rows).fill(0);
    const movedAt = cells.map(() => -Infinity);
    const [w, h] = [canvas.width / columns, canvas.height / rows];
    const out = document.createElement('p');
    const show = () => {
      out.textContent = '${MARK}' + String.fromCharCode(
        ...cells.map((cell, i) => (ticks - movedAt[i] < ${FRAMES} ? ${MOVING} : 0x4e00 + cell)));
    };
    paintings.push({ cells, movedAt, show });
    const fill = (x, y, width, height, value) => {
      for (let r = Math.max(0, Math.round(y / h)); r < Math.min(rows, Math.round((y + height) / h)); r++)
        for (let c = Math.max(0, Math.round(x / w)); c < Math.min(columns, Math.round((x + width) / w)); c++)
          cells[r * columns + c] = value(c, r);
      show();
    };
    const at = {
      fillStyle: '#000', font: '10px sans-serif',
      beginPath() {}, fill() {}, arc() {},
      fillRect(x, y, width, height) { const color = shade(this.fillStyle); fill(x, y, width, height, () => color); },
      fillText(text, x, y) {
        const size = parseInt(this.font, 10), wide = size * 0.7;
        [...String(text)].forEach((letter, i) => fill(x + i * wide, y - size, wide, size,
          (c, r) => shade(letter + (c % 3) + (r % 5))));
      },
    };
    document.body.append(out);
    return (this.context = at);
  };
})();`;

/** 文も絵のうち。同じ所に同じ文字が出ていれば、同じ色になる。 */
function picture({ lines }: Moment): Moment {
  const cells: Moment['cells'] = Array.from({ length: COLUMNS * ROWS }, () => BLANK);
  const words = lines.filter((line) => !line.startsWith(MARK));
  words.slice(0, TEXT_ROWS).forEach((line, row) => {
    [...line].slice(0, COLUMNS).forEach((letter, column) => {
      cells[row * COLUMNS + column] = (letter.charCodeAt(0) * 37) % 251;
    });
  });
  const painted = lines.find((line) => line.startsWith(MARK))?.slice(1) ?? '';
  [...painted].forEach((cell, i) => {
    const code = cell.charCodeAt(0);
    cells[TEXT_ROWS * COLUMNS + i] = code === MOVING ? null : code - 0x4e00;
  });
  return { lines: words, cells };
}

export class PictureRunner implements Runner {
  readonly name = 'pictures';
  readonly #inner = new PracticeRunner({ globalName: 'tsuketasu' });

  async run(request: RunRequest) {
    const fetchFile: FetchFile = async (address) => {
      const file = await request.fetchFile(address);
      if (!file || address !== request.url) return file;
      const html = new TextDecoder().decode(file.body);
      const body = new TextEncoder().encode(
        html.replace(/<meta charset.*?>/, (meta) => `${meta}<script>${PRELUDE}</script>`),
      );
      return { ...file, body };
    };
    const traces = await this.#inner.run({ ...request, fetchFile });
    return traces.map((trace) => ({ ...trace, moments: trace.moments.map(picture) }));
  }
}
