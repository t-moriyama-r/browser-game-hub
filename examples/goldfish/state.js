// あそんだ記録。ブラウザに保存する
const KEY = 'mogumogu-kingyo';
const first = { food: 0, fish: 1, color: 'red' };
export const state = { ...first, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
export const save = () => localStorage.setItem(KEY, JSON.stringify(state));
export const reset = () => {
  Object.assign(state, first);
  save();
};
