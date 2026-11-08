import type { ComponentType } from 'react';
import { CostsPage } from './pages/CostsPage.js';
import { KeysPage } from './pages/KeysPage.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { SystemPage } from './pages/SystemPage.js';
import { UsagePage } from './pages/UsagePage.js';

export interface PageDefinition {
  path: string;
  title: string;
  component: ComponentType;
}

// Every page in the app. Adding an entry adds its route and its navigation link.
export const PAGES: PageDefinition[] = [
  { path: '/', title: 'Overview', component: OverviewPage },
  { path: '/usage', title: 'Usage', component: UsagePage },
  { path: '/costs', title: 'Costs', component: CostsPage },
  { path: '/system', title: 'System', component: SystemPage },
  { path: '/keys', title: 'Keys', component: KeysPage },
  { path: '/settings', title: 'Settings', component: SettingsPage },
];
