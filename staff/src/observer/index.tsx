import type { Area, Workstation } from '../app';
import { Exceptions } from './manual';
import { Lookup } from './lookup';
import { Printing } from './print';
import { ScanWorkplace } from './scan-workplace';

function Observer(workstation: Workstation) {
  return <><h1>Приём бланков</h1><div className="columns"><ScanWorkplace {...workstation}/><Lookup {...workstation}/></div><Exceptions key={workstation.game.id} {...workstation}/></>;
}

export const observerAreas: Area[] = [
  { id: 'observer', title: 'Приём бланков', role: 'observer', view: Observer },
  { id: 'print', title: 'Печать', role: 'observer', view: Printing },
];
