import { startApproval } from './app.ts';

const main = document.querySelector('main');
if (main?.dataset.service) startApproval(main, main.dataset.service);
