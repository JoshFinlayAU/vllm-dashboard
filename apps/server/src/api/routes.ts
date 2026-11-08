import type { ApiRoutes } from './context.js';
import { costRoutes } from './costs.js';
import { keyRoutes } from './keys.js';
import { settingsRoutes } from './settings.js';
import { systemRoutes } from './system.js';
import { usageRoutes } from './usage.js';

// Every /api route module. Each one sits behind the admin session without doing anything further.
export const API_ROUTES: ApiRoutes[] = [
  usageRoutes,
  keyRoutes,
  costRoutes,
  systemRoutes,
  settingsRoutes,
];
