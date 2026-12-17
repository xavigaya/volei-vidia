// Cua persistent de canvis pendents i sincronització amb el servidor
import { supabase } from '../lib/supabase';
import { kvGet, kvSet, kvSetStrict, isNetworkError } from './store';
import { enqueueOp, type NewOp, type Op } from './queue';

const KEY = 'outbox';
let ops: Op[] = [];
let loaded: Promise<void> | null = null;
let flushing: Promise<void> | null = null;
// Usuari validat en nom del qual s'envia la cua (null: no s'envia res)
let owner: string | null = null;
// Augmenta en cada canvi de sessió: un lot d'una sessió anterior s'atura
let epoch = 0;
// Es tanca la sessió: no s'admeten canvis nous fins que acabi o es cancel·li
let frozen = false;
const listeners = new Set<() => void>();

function load(): Promise<void> {
  if (!loaded) {
    loaded = kvGet<Op[]>(KEY).then((v) => {
      ops = Array.isArray(v) ? v : [];
      emit();
    });
  }
  return loaded;
}

function emit() {
  for (const l of listeners) l();
}

async function save() {
  await kvSet(KEY, ops);
  emit();
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function getOps(): Promise<Op[]> {
  await load();
  return ops;
}

export function currentOps(): Op[] {
  return ops;
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export async function enqueue(op: NewOp): Promise<void> {
  // Els punts d'entrada (useMatch) ja ho comproven abans de canviar res
  if (frozen) throw new Error('signing_out');
  await load();
  ops = enqueueOp(ops, { ...op, id: newId() } as Op);
  await save();
  void flush();
}

// Diverses operacions com una unitat (p. ex. una jugada sencera): es desen
// totes d'una sola vegada o cap. Si no es poden desar al dispositiu, la cua
// no canvia i la promesa es rebutja (es pot tornar a provar sense duplicats).
let batchLock: Promise<void> = Promise.resolve();
export function enqueueMany(list: NewOp[]): Promise<void> {
  const run = batchLock.then(async () => {
    if (frozen) throw new Error('signing_out');
    if (!list.length) return;
    await load();
    const added = list.map((op) => ({ ...op, id: newId() }) as Op);
    const base = ops;
    const written = added.reduce(enqueueOp, base);
    await kvSetStrict(KEY, written);
    // Ja és al disc: el lot queda acceptat encara que mentrestant hagi començat
    // el tancament de sessió (pendingCount l'espera i el comptarà)
    if (ops === base) {
      ops = written;
      emit();
    } else {
      // La sincronització ha tret operacions ja enviades: s'afegeix a la cua actual
      ops = added.reduce(enqueueOp, ops);
      await save();
    }
    if (!frozen) void flush();
  });
  batchLock = run.catch(() => undefined);
  return run;
}

async function send(op: Op): Promise<{ message: string; code?: string } | null> {
  switch (op.kind) {
    case 'insert_event': {
      const { error } = await supabase.from('match_events').insert(op.row);
      // Ja hi era (p. ex. s'havia enviat però no va arribar la resposta)
      if (error?.code === '23505') return null;
      return error;
    }
    case 'delete_event': {
      const { error } = await supabase.from('match_events').delete().eq('match_id', op.matchId).eq('seq', op.seq);
      return error;
    }
    case 'event_time': {
      const { error } = await supabase.from('match_events').update({ video_time: op.time }).eq('match_id', op.matchId).eq('seq', op.seq);
      return error;
    }
    case 'event_data': {
      const { error } = await supabase.from('match_events').update({ data: op.data }).eq('match_id', op.matchId).eq('seq', op.seq);
      return error;
    }
    case 'match_update': {
      const { error } = await supabase.from('matches').update(op.patch).eq('id', op.matchId);
      return error;
    }
  }
}

// Envia els canvis en ordre. S'atura al primer error de xarxa; els altres
// errors es marquen a l'operació perquè l'usuari decideixi. No envia res si
// no hi ha un propietari validat, i s'atura si la sessió canvia a mig lot.
export function flush(): Promise<void> {
  if (!owner) return Promise.resolve();
  if (flushing) return flushing;
  const myEpoch = epoch;
  const stale = () => epoch !== myEpoch;
  const run = (async () => {
    await load();
    for (const op of [...ops]) {
      if (stale()) return;
      if (op.error) continue;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) break;
      let err: { message: string; code?: string } | null;
      try {
        err = await send(op);
      } catch (e) {
        err = { message: (e as Error).message };
      }
      if (stale()) return;
      if (err && isNetworkError(err)) break;
      ops = err ? ops.map((o) => (o.id === op.id ? { ...o, error: err!.message } : o)) : ops.filter((o) => o.id !== op.id);
      await save();
    }
  })().finally(() => {
    if (flushing === run) flushing = null;
  });
  flushing = run;
  return run;
}

// Comença a enviar la cua en nom d'un usuari ja validat (vegeu owner.ts)
export function activateOutbox(userId: string) {
  if (owner !== userId) epoch++;
  owner = userId;
  // Fora del callback d'autenticació de Supabase, que no admet crides niuades
  setTimeout(() => void flush(), 0);
}

// Deixa d'enviar: atura el lot en curs i no n'inicia cap fins a tornar a activar-la
export function deactivateOutbox() {
  owner = null;
  epoch++;
  flushing = null;
}

export function outboxOwner(): string | null {
  return owner;
}

// Impedeix (o torna a permetre) canvis nous mentre es tanca la sessió
export function freezeOutbox(on: boolean) {
  frozen = on;
  emit();
}

export function outboxFrozen(): boolean {
  return frozen;
}

export async function retryFailed() {
  ops = ops.map((o) => ({ ...o, error: undefined }));
  await save();
  await flush();
}

export async function discardFailed() {
  ops = ops.filter((o) => !o.error);
  await save();
}

// Nombre de canvis que encara no han arribat al servidor
export async function pendingCount(): Promise<number> {
  await load();
  await batchLock; // un lot que s'està desant també compta
  return ops.length;
}

// Oblida la cua en memòria i atura el lot en curs. La pròxima lectura la
// torna a carregar del disc (on kvClear l'haurà esborrada, si s'escau).
export function resetOutbox() {
  epoch++;
  flushing = null;
  ops = [];
  loaded = null;
  emit();
}

// Sincronització automàtica: en recuperar la connexió i periòdicament
let started = false;
export function startAutoSync() {
  if (started || typeof window === 'undefined') return;
  started = true;
  void load().then(() => flush());
  window.addEventListener('online', () => void flush());
  window.setInterval(() => {
    if (ops.some((o) => !o.error)) void flush();
  }, 20000);
}
