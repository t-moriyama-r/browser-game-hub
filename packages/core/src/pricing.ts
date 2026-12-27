import type { PayMethod, PriceView } from '@game-api/contracts';
import type { ProductDefinition } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

type Pricing = Pick<CoreContext, 'coins' | 'providers'>;

/** その価格で選べる払い方。決済会社の最低額に届かない価格は、コインでだけ払える。 */
export function toPriceView({ coins, providers }: Pricing, pay: string, price: number): PriceView {
  const inCoins =
    pay !== 'direct' && coins && price % coins.yenPerCoin === 0 ? price / coins.yenPerCoin : null;
  const payWith: PayMethod[] = [];
  if (pay !== 'coin' && price >= providers[0].minimumAmount) payWith.push('direct');
  if (inCoins !== null) payWith.push('coin');
  return { price, payWith, coins: inCoins };
}

/** 払う方法のない価格を、登録のときに断る。 */
export function requirePayable(
  context: Pricing,
  productId: string,
  definition: ProductDefinition,
): void {
  const { pay } = definition;
  if (pay !== 'direct' && !context.coins) {
    throw new ServiceError('invalid_request', `${productId}: コインを使わない設定です`);
  }
  const prices =
    definition.kind === 'grant' ? [definition.amount] : definition.options.map((o) => o.amount);
  for (const price of prices) {
    if (toPriceView(context, pay, price).payWith.length > 0) continue;
    const minimum = context.providers[0].minimumAmount;
    throw new ServiceError(
      'invalid_request',
      pay === 'coin'
        ? `${productId}: ${price}円は、コインの枚数に直せません`
        : `${productId}: ${price}円は都度払いの最低額(${minimum}円)に届きません。価格を上げるか、pay を "coin" か "both" にしてください`,
    );
  }
}

/** 選ばれた回数と払い方から、支払う額を決める。 */
export function quote(
  context: Pricing,
  definition: ProductDefinition,
  { draws, payWith }: { draws?: number | undefined; payWith?: PayMethod | undefined },
): { amount: number; payWith: PayMethod; coins: number | null } {
  const { price, ...view } = toPriceView(context, definition.pay, amountFor(definition, draws));
  const chosen = payWith ?? (view.payWith.length === 1 ? view.payWith[0] : undefined);
  if (!chosen || !view.payWith.includes(chosen)) {
    throw new ServiceError('invalid_request', '払い方を、商品の設定から選んでください', {
      payWith: view.payWith,
    });
  }
  return { amount: price, payWith: chosen, coins: chosen === 'coin' ? view.coins : null };
}

function amountFor(definition: ProductDefinition, draws: number | undefined): number {
  if (definition.kind === 'grant') {
    if (draws !== undefined) {
      throw new ServiceError('invalid_request', '回数を選べるのはガチャだけです');
    }
    return definition.amount;
  }
  const option = definition.options.find((o) => o.draws === draws);
  if (!option)
    throw new ServiceError('invalid_request', '引く回数を、商品の設定から選んでください');
  return option.amount;
}
