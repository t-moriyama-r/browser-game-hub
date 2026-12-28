import type { PriceView } from '@game-api/contracts';
import type { ProductDefinition } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

type Pricing = Pick<CoreContext, 'providers'>;
interface Price {
  amount: number;
  draws?: number;
}

/** 価格と、いま払えるか。登録したあとで決済会社の最低額が上がると、払えない価格が残る。 */
export const toPriceView = ({ providers }: Pricing, price: number): PriceView => ({
  price,
  payable: price >= providers[0].minimumAmount,
});

/** 払えない価格を、登録のときに断る。 */
export function requirePayable(
  context: Pricing,
  productId: string,
  definition: ProductDefinition,
): void {
  const prices: Price[] = definition.kind === 'grant' ? [definition] : definition.options;
  for (const price of prices) {
    if (toPriceView(context, price.amount).payable) continue;
    throw new ServiceError('invalid_request', `${productId}: ${tooCheap(context, price)}`);
  }
}

const belowMinimum = ({ providers }: Pricing, amount: number) =>
  `${amount}円は、1回の支払いの最低額(${providers[0].minimumAmount}円)に届きません`;

/** 登録する人に、直し方も伝える。 */
function tooCheap(context: Pricing, { amount, draws }: Price): string {
  const minimum = context.providers[0].minimumAmount;
  const needed = draws === undefined ? undefined : Math.ceil((minimum * draws) / amount);
  const advice =
    draws === undefined || needed === undefined
      ? `${minimum}円以上にしてください`
      : `まとめ引きにしてください（例: ${needed}回${Math.ceil((amount * needed) / draws)}円から）`;
  return `${draws === undefined ? '' : `${draws}回`}${belowMinimum(context, amount)}。${advice}`;
}

/** 選ばれた回数から、支払う額を決める。 */
export function quote(
  context: Pricing,
  definition: ProductDefinition,
  draws: number | undefined,
): number {
  const amount = amountFor(definition, draws);
  if (!toPriceView(context, amount).payable) {
    throw new ServiceError('invalid_request', belowMinimum(context, amount));
  }
  return amount;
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
