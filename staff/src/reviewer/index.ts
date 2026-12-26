import type { Area } from '../app';
import { Administration } from './admin';
import { Checker } from './checker';

export const reviewAreas: Area[] = [
  { id: 'checker', title: 'Проверка ответов', shortTitle: 'Проверка', role: 'checker', view: Checker },
  { id: 'admin', title: 'Администрирование', shortTitle: 'Управление', role: 'admin', view: Administration },
];
