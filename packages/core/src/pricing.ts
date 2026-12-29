import type { PriceView, Words } from '@game-api/contracts';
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
    const { ja, en } = tooCheap(context, price);
    throw new ServiceError('invalid_request', {
      ja: `${productId}: ${ja}`,
      en: `${productId}: ${en}`,
    });
  }
}

const belowMinimum = ({ providers }: Pricing, amount: number): Words => ({
  ja: `${amount}円は、1回の支払いの最低額(${providers[0].minimumAmount}円)に届きません`,
  en: `JPY ${amount} is below the smallest payment (JPY ${providers[0].minimumAmount})`,
});

/** 登録する人に、直し方も伝える。 */
function tooCheap(context: Pricing, { amount, draws }: Price): Words {
  const minimum = context.providers[0].minimumAmount;
  const needed = draws === undefined ? undefined : Math.ceil((minimum * draws) / amount);
  const advice =
    draws === undefined || needed === undefined
      ? { ja: `${minimum}円以上にしてください`, en: `Set it to JPY ${minimum} or more` }
      : {
          ja: `まとめ引きにしてください（例: ${needed}回${Math.ceil((amount * needed) / draws)}円から）`,
          en: `Sell more draws at once (for example, ${needed} draws from JPY ${Math.ceil((amount * needed) / draws)})`,
        };
  const problem = belowMinimum(context, amount);
  return {
    ja: `${draws === undefined ? '' : `${draws}回`}${problem.ja}。${advice.ja}`,
    en: `${draws === undefined ? '' : `${draws} draws: `}${problem.en}. ${advice.en}`,
  };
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
      throw new ServiceError('invalid_request', {
        ja: '回数を選べるのはガチャだけです',
        en: 'Only a gacha lets you choose the number of draws',
      });
    }
    return definition.amount;
  }
  const option = definition.options.find((o) => o.draws === draws);
  if (!option)
    throw new ServiceError('invalid_request', {
      ja: '引く回数を、商品の設定から選んでください',
      en: 'Choose a number of draws offered for this product',
    });
  return option.amount;
}
