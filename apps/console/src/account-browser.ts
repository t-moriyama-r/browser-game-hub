import type { WindowConfig } from '@game-api/window/screens';
import { startAccount } from './account.ts';

const root = document.querySelector('main') ?? document.body;
startAccount(root, JSON.parse(document.documentElement.dataset.config ?? '{}') as WindowConfig);
