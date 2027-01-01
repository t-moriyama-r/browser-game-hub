import type { PictureStore } from '@game-api/core';

/** 写真の置き場所の代わり。refuses を増やすと、その回数だけ保存に失敗する。 */
export function memoryPictures() {
  const files = new Map<string, Uint8Array>();
  const state = { refuses: 0, tries: 0 };
  const attempt = () => {
    state.tries += 1;
    if (state.refuses <= 0) return;
    state.refuses -= 1;
    throw new Error('the store is down');
  };
  const pictures: PictureStore = {
    put: async (key, jpeg) => {
      await Promise.resolve();
      attempt();
      files.set(key, jpeg);
    },
    keep: async (from, to) => {
      await Promise.resolve();
      attempt();
      const jpeg = files.get(from);
      if (!jpeg) throw new Error('the picture is gone');
      files.set(to, jpeg);
    },
  };
  return { pictures, files, state };
}
