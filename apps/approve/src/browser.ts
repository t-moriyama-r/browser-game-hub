// ほかのファイルが読み込まれる前に効かせるので、いちばん上に置く。
import './no-eval.ts';
import { startApproval } from './app.ts';

const main = document.querySelector('main');
if (main?.dataset.service) startApproval(main, main.dataset.service);
