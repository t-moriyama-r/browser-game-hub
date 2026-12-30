/** Lambda の代わりに、まとめたものを別のプロセスで動かす。lambda.test.ts が使う。 */
import { stayInside } from './inside.ts';

stayInside();
const [entry = ''] = process.argv.slice(2);

type Handler = (event: unknown, context: unknown) => Promise<unknown>;
interface Ask {
  name: string;
  event: unknown;
  remaining: number;
}

const handlers = (await import(entry)) as Record<string, Handler>;
process.on('message', ({ name, event, remaining }: Ask) => {
  void handlers[name]?.(event, { getRemainingTimeInMillis: () => remaining }).then(
    (result) => process.send?.({ result }),
    // Lambda は、投げた誤りを記録にそのまま書く。
    (error: unknown) => {
      console.error(error);
      process.send?.({ error: String(error) });
    },
  );
});
process.send?.('ready');
