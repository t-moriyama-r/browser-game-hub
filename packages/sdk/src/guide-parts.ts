/** 組み込みの説明の、どの言葉でも同じ所。 */
import { SDK_PATH, type ProductView } from '@game-api/contracts';

export interface GuideInput {
  serviceOrigin: string;
  game: { id: string; name: string };
  products: ProductView[];
}

export const scriptTag = ({ serviceOrigin, game }: Pick<GuideInput, 'serviceOrigin' | 'game'>) =>
  `<script src="${serviceOrigin}${SDK_PATH}" data-game="${game.id}"></script>`;

export const oddsUrl = ({ serviceOrigin, game }: Pick<GuideInput, 'serviceOrigin' | 'game'>) =>
  `${serviceOrigin}/games/${game.id}/odds`;

export const isLocal = (serviceOrigin: string) =>
  ['localhost', '127.0.0.1'].includes(new URL(serviceOrigin).hostname);

/** 名前に改行や記号が入っていても、説明の形が崩れたり、別の指示に見えたりしないようにする。 */
export const oneLine = (text: string) => text.replace(/[\s`#*<>[\]]+/g, ' ').trim();
