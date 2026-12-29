/** 性能の名前の決まり。管理画面でも、貼られた答えを同じ決まりで確かめる。 */

/** AI に貼る説明に `item.data.attack` の形で載るので、コードの名前に使える文字だけにする。 */
export const DATA_NAME = /^[\p{ID_Start}_]\p{ID_Continue}{0,63}$/u;
export const DATA_NAME_RULE =
  '性能の名前には、文字、数字、_ だけを使ってください。数字からは始められません';

/** 使えない名前の、最初の1つ。 */
export function unusableName(
  data: Record<string, object>,
): { id: string; name: string } | undefined {
  for (const [id, own] of Object.entries(data)) {
    const name = Object.keys(own).find((key) => !DATA_NAME.test(key));
    if (name !== undefined) return { id, name };
  }
  return undefined;
}
