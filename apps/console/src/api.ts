import type {
  DeveloperView,
  ErrorBody,
  GameSitesResult,
  GameView,
  OwnedGameView,
  PayoutView,
  ProductView,
  SaveProductInput,
  StartSellingView,
} from '@game-api/contracts';

export class ApiError extends Error {
  readonly code: string;

  constructor({ code, message, details }: ErrorBody['error']) {
    // 入力の誤りは、どこが違うかが details に入っている。
    const reasons = Array.isArray(details)
      ? (details as { message?: unknown }[]).flatMap(({ message: m }) =>
          typeof m === 'string' ? [m] : [],
        )
      : [];
    super([message, ...new Set(reasons)].join('。'));
    this.code = code;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new ApiError(((await response.json()) as ErrorBody).error);
  return (await response.json()) as T;
}

const root = '/app/developer';

export const api = {
  developer: () => call<DeveloperView>('GET', root),
  register: (name: string) => call<DeveloperView>('POST', root, { name }),
  startSelling: (country: string) => call<StartSellingView>('POST', `${root}/selling`, { country }),
  payouts: async () => (await call<{ payouts: PayoutView[] }>('GET', `${root}/payouts`)).payouts,
  games: async () => (await call<{ games: OwnedGameView[] }>('GET', `${root}/games`)).games,
  createGame: (input: { name: string; url?: string }) =>
    call<GameView>('POST', `${root}/games`, input),
  saveSites: (gameId: string, sites: string[]) =>
    call<GameSitesResult>('PUT', `${root}/games/${gameId}/sites`, { sites }),
  products: async (gameId: string) =>
    (await call<{ products: ProductView[] }>('GET', `/v1/games/${gameId}/products`)).products,
  saveProduct: (gameId: string, id: string, input: SaveProductInput) =>
    call('PUT', `${root}/games/${gameId}/products/${encodeURIComponent(id)}`, input),
  stopProduct: (gameId: string, id: string) =>
    call('DELETE', `${root}/games/${gameId}/products/${encodeURIComponent(id)}`),
  guide: async (gameId: string) => (await fetch(`/v1/games/${gameId}/guide.md`)).text(),
  logout: () => fetch('/auth/sign-out', { method: 'POST' }),
};
