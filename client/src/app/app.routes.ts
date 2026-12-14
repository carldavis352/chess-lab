import { Routes } from '@angular/router';
import { needsDataFolder } from './core/settings.service';

export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/library').then((m) => m.LibraryPage),
  },
  {
    path: 'game/:id',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/review').then((m) => m.ReviewPage),
  },
  {
    path: 'analysis',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/review').then((m) => m.ReviewPage),
  },
  {
    path: 'play',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/play').then((m) => m.PlayPage),
  },
  {
    path: 'puzzles',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/puzzles').then((m) => m.PuzzlesPage),
  },
  {
    path: 'questions',
    canActivate: [needsDataFolder],
    loadComponent: () => import('./chess/questions').then((m) => m.QuestionsPage),
  },
  {
    path: 'settings',
    loadComponent: () => import('./chess/settings').then((m) => m.SettingsPage),
  },
  {
    path: 'help',
    loadComponent: () => import('./chess/help').then((m) => m.HelpPage),
  },
  { path: '**', redirectTo: '' },
];
