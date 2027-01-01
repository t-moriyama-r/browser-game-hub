import type {
  GameGuideView,
  DeveloperView,
  GameSitesResult,
  GameView,
  ItemKeysView,
  OwnedGameView,
  PayoutView,
  OwnCatalogView,
  SalesView,
  SaleLink,
  SaleView,
  SaveProductInput,
  StartSaleInput,
  StartSellingView,
  BankForm,
} from '@game-api/contracts';
import { call } from './call.ts';

const root = '/app/developer';

export const api = {
  developer: () => call<DeveloperView>('GET', root),
  register: (name: string) => call<DeveloperView>('POST', root, { name }),
  startSelling: (country: string) => call<StartSellingView>('POST', `${root}/selling`, { country }),
  /** 口座を替える入力欄を開く。先に、パスキーで確かめておく。 */
  changeBank: () => call<{ action: BankForm }>('POST', `${root}/bank`),
  checkBank: () => call('POST', `${root}/bank/check`),
  requestBankChange: (holder: string) => call('POST', `${root}/bank/request`, { holder }),
  cancelBankChange: () => call('DELETE', `${root}/bank/request`),
  passkey: <T>(step: string, input: Record<string, unknown> = {}) =>
    call<T>('POST', `${root}/passkeys/${step}`, input),
  setClosed: (closed: boolean) => call('POST', `${root}/closing`, { closed }),
  sales: () => call<SalesView>('GET', `${root}/sales`),
  payouts: async () => (await call<{ payouts: PayoutView[] }>('GET', `${root}/payouts`)).payouts,
  games: async () => (await call<{ games: OwnedGameView[] }>('GET', `${root}/games`)).games,
  createGame: (input: { name: string; url?: string }) =>
    call<GameView>('POST', `${root}/games`, input),
  saveSites: (gameId: string, sites: string[]) =>
    call<GameSitesResult>('PUT', `${root}/games/${gameId}/sites`, { sites }),
  catalog: (gameId: string) => call<OwnCatalogView>('GET', `${root}/games/${gameId}/products`),
  saveProduct: (gameId: string, id: string, input: SaveProductInput) =>
    call('PUT', `${root}/games/${gameId}/products/${encodeURIComponent(id)}`, input),
  resumeProduct: (gameId: string, id: string) =>
    call('POST', `${root}/games/${gameId}/products/${encodeURIComponent(id)}/resume`),
  stopProduct: (gameId: string, id: string) =>
    call('DELETE', `${root}/games/${gameId}/products/${encodeURIComponent(id)}`),
  recheck: (gameId: string, id: string) =>
    call('POST', `${root}/games/${gameId}/products/${encodeURIComponent(id)}/check`),
  saveHint: (gameId: string, id: string, hint: string) =>
    call('PUT', `${root}/games/${gameId}/products/${encodeURIComponent(id)}/check/hint`, { hint }),
  objectToCheck: (gameId: string, id: string) =>
    call('POST', `${root}/games/${gameId}/products/${encodeURIComponent(id)}/check/objection`),
  dismissKeepNotice: (gameId: string, id: string) =>
    call('POST', `${root}/games/${gameId}/products/${encodeURIComponent(id)}/check/dismissal`),
  /** ファイルを守る鍵。このブラウザの中で使うだけで、画面にも保存にも出さない。 */
  itemKeys: async (gameId: string, items: string[]) =>
    (await call<ItemKeysView>('POST', `${root}/games/${gameId}/item-keys`, { items })).keys,
  previewSale: (gameId: string, link: SaleLink) =>
    call<SaleView>('POST', `${root}/games/${gameId}/sale/preview`, link),
  startSale: (gameId: string, input: StartSaleInput) =>
    call('POST', `${root}/games/${gameId}/sale`, input),
  guide: (gameId: string) => call<GameGuideView>('GET', `${root}/games/${gameId}/guide`),
  renewGuide: (gameId: string) =>
    call<GameGuideView>('POST', `${root}/games/${gameId}/guide/renewal`),
};
