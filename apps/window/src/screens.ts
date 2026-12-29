import type { ScreenOptions } from '@game-api/sdk/host';
import { purchaseScreens } from './checkout.ts';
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
  const { signIn, restore, birthDate } = loginScreens(stage, config, text);
  return { signIn, restore, ...purchaseScreens(stage, config, text, birthDate) };
}
