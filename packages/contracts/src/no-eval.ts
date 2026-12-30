import { z } from 'zod';

/**
 * 文字からプログラムを作らせない画面で、スキーマを作る前に呼ぶ。
 * 呼ばないと、zod が作れるかを1度試し、画面の決まり(CSP)に触れたことがブラウザの記録に残る。
 */
export const parseWithoutEval = () => z.config({ jitless: true });
