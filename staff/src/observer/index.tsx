import type { Area, Workstation } from '../app';
import { Exceptions } from './manual';
import { Lookup } from './lookup';
import { Printing } from './print';
import { ScanWorkplace } from './scan-workplace';

function Observer(workstation: Workstation) {
  return <><h1 className="sr">Приём бланков</h1><ScanWorkplace {...workstation}/></>;
}

export const observerAreas: Area[] = [
  { id: 'observer', title: 'Приём бланков', role: 'observer', view: Observer },
  { id: 'journal', title: 'Журнал приёма', role: 'observer', view: Lookup },
  { id: 'manual', title: 'Проверка копии и ручной приём', role: 'observer', view: Exceptions },
  { id: 'print', title: 'Печать', role: 'observer', view: Printing },
];
