/** 負荷の試験の、かける側と受ける側で合わせるもの。 */
import type { DeviceKey } from '@game-api/contracts';

export const GAME_ORIGIN = 'https://game.load.example';

export interface ServerSettings {
  role: 'web' | 'worker';
  databaseUrl: string;
  signingKey: string;
  proofKey: string;
  /** かける側が持つ、ゲームの端末の公開鍵。 */
  device: DeviceKey;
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
