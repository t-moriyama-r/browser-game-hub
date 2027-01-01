import type { PictureArchive, PictureHolds, PictureStore } from '@game-api/core';

/** 写真の置き場所の代わり。refuses の回数だけ保存に失敗する。hangs なら答えず、keepsNothing なら移せない。 */
export function memoryPictures() {
  const files = new Map<string, Uint8Array>();
  const state = { refuses: 0, tries: 0, hangs: false, keepsNothing: false, bad: '' };
  const attempt = async () => {
    await (state.hangs ? new Promise(() => undefined) : Promise.resolve());
    state.tries += 1;
    if (state.refuses <= 0) return;
    state.refuses -= 1;
    throw new Error('the store is down');
  };
  const pictures: PictureStore = {
    waitMs: 20,
    put: async (key, jpeg) => {
      await attempt();
      files.set(key, jpeg);
    },
    keep: async (from, to) => {
      await attempt();
      const jpeg = files.get(from);
      if (!jpeg || state.keepsNothing) throw new Error('the picture is gone');
      files.set(to, jpeg);
    },
  };
  const archive: PictureArchive = {
    get: async (key) => {
      await attempt();
      return files.get(key) ?? null;
    },
    remove: async (key) => {
      await attempt();
      files.delete(key);
    },
  };
  /** 期限で消さない印を付けた写真。 */
  const held = new Set<string>();
  const holds: PictureHolds = {
    hold: async (key, isHeld) => {
      await attempt();
      if (key === state.bad) throw new Error('this picture is refused');
      if (isHeld) held.add(key);
      else held.delete(key);
    },
  };
  return { pictures, archive, holds, held, files, state };
}
