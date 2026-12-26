import type { Area } from '../app';
import { Printing } from './print';
import { ScanWorkplace } from './scan-workplace';

export const observerAreas: Area[] = [
  { id: 'observer', title: 'Приём бланков', shortTitle: 'Приём', role: 'observer', view: ScanWorkplace },
  { id: 'print', title: 'Печать', role: 'observer', view: Printing },
];
