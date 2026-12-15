// Propietari de les dades desades al dispositiu.
//
// Les còpies sense connexió i la cua de canvis són d'un sol usuari. Abans
// d'usar-les (i d'enviar la cua) cal comprovar que pertanyen a qui ha entrat.
import { kvClear, kvGet, kvSet } from './store';
import type { Op } from './queue';

export const OWNER_KEY = 'owner';
export const OUTBOX_KEY = 'outbox';
// Cua d'una versió anterior que no se sap de qui és: no s'envia mai
export const QUARANTINE_KEY = 'outbox.unowned';

export interface OwnerStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  clear(): Promise<void>;
}

const deviceStore: OwnerStore = { get: kvGet, set: kvSet, clear: kvClear };

export type OwnerResult =
  | 'same' // ja eren seves
  | 'new' // no hi havia res desat
  | 'wiped' // eren d'un altre usuari i s'han esborrat
  | 'adopted' // cua antiga sense propietari que és clarament seva
  | 'quarantined'; // cua antiga sense propietari que no se sap de qui és

// Una cua antiga és d'aquest usuari només si totes les operacions són
// insercions creades per ell: la resta d'operacions no porten autoria i
// podrien ser d'un altre usuari. Sense aquesta prova no s'envia en nom seu.
export function isOwnedBy(ops: Op[], userId: string): boolean {
  return ops.length > 0 && ops.every((o) => o.kind === 'insert_event' && o.row.created_by === userId);
}

// Deixa les dades del dispositiu a punt per a userId. Si la neteja falla, es
// rebutja sense marcar cap propietari (les dades queden bloquejades a store.ts).
export async function ensureOwner(userId: string, store: OwnerStore = deviceStore): Promise<OwnerResult> {
  const owner = await store.get<string>(OWNER_KEY);
  if (owner === userId) return 'same';

  if (owner) {
    await store.clear();
    await store.set(OWNER_KEY, userId);
    return 'wiped';
  }

  // Sense propietari: dades d'una versió anterior o dispositiu nou. Les
  // còpies es poden tornar a baixar; la cua pendent només es conserva si
  // consta que és d'aquest usuari, i si no s'aparta sense enviar-la.
  const legacy = await store.get<Op[]>(OUTBOX_KEY);
  await store.clear();
  let result: OwnerResult = 'new';
  if (Array.isArray(legacy) && legacy.length > 0) {
    if (isOwnedBy(legacy, userId)) {
      await store.set(OUTBOX_KEY, legacy);
      result = 'adopted';
    } else {
      await store.set(QUARANTINE_KEY, legacy);
      result = 'quarantined';
    }
  }
  await store.set(OWNER_KEY, userId);
  return result;
}

export interface DeviceOutbox {
  owner(): string | null;
  deactivate(): void;
  reset(): void;
  activate(userId: string): void;
}

// Prepara el dispositiu per a la sessió actual abans d'enviar res en nom seu.
// Quan l'usuari canvia, la cua en memòria sempre es descarta i es torna a
// llegir del disc: una altra pestanya pot haver canviat el propietari, i
// llavors ensureOwner retorna 'same' però la memòria encara és de l'anterior.
export async function prepareDevice(
  userId: string | null,
  outbox: DeviceOutbox,
  ensure: (userId: string) => Promise<OwnerResult> = ensureOwner,
): Promise<void> {
  if (!userId) {
    outbox.deactivate();
    return;
  }
  if (outbox.owner() === userId) return;
  outbox.deactivate();
  outbox.reset();
  await ensure(userId);
  outbox.reset();
  outbox.activate(userId);
}
