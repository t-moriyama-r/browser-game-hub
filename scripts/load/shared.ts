/** 負荷の試験の、かける側と受ける側で合わせるもの。 */
export const GAME_ORIGIN = 'https://game.load.example';

export interface ServerSettings {
  role: 'web' | 'worker';
  databaseUrl: string;
  signingKey: string;
  proofKey: string;
  port: number;
  /** 用意する会員の数。 */
  members: number;
}

export interface Prepared {
  gameId: string;
  players: { cookie: string; token: string }[];
}

export interface SignedEvent {
  headers: Record<string, string>;
  body: string;
}
