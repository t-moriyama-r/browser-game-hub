import { createScreenApi, type ScreenOptions } from '@game-api/sdk/host';
import { purchaseScreens } from './checkout.ts';
import { whenFree } from './crowd.ts';
import { loginScreens } from './login.ts';
import type { Stage, WindowConfig } from './stage.ts';
import { en } from './text-en.ts';
import { ja, type WindowText } from './text.ts';

/** 購入画面の文の、すべての言葉。 */
export const windowTexts = { ja, en };

export { createStage, type Stage, type WindowConfig } from './stage.ts';

/** 購入画面のすべて。小窓、ページごとの移動、一覧のどれでも、同じ画面を出す。 */
export function createScreens(
  stage: Stage,
  config: WindowConfig,
  text: WindowText = ja,
): ScreenOptions {
  const { signIn, isNewcomer, restore, birthDate, enterCode } = loginScreens(stage, config, text);
  const createApi: ScreenOptions['createApi'] = (gameId, origin) =>
    createScreenApi(gameId, origin, (input, init) => whenFree(() => fetch(input, init), text));
  return {
    signIn,
    isNewcomer,
    restore,
    createApi,
    ...purchaseScreens(stage, config, text, { birthDate, enterCode }),
  };
}
