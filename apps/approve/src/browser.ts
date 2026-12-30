import { parseWithoutEval } from '@game-api/contracts';
import { startApproval } from './app.ts';

parseWithoutEval();

const main = document.querySelector('main');
if (main?.dataset.service) startApproval(main, main.dataset.service);
