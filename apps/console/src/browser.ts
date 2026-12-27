import type { WindowConfig } from '@game-api/window/screens';
import { startConsole } from './app.ts';

startConsole(
  document.querySelector('main') ?? document.body,
  JSON.parse(document.documentElement.dataset.config ?? '{}') as WindowConfig,
);
