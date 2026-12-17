import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { EventRowPayload } from './queue';

// Enviaments controlats: cada crida queda pendent fins que la prova la resol
const pendingSends: Array<(r: { error: null }) => void> = [];
const insert = vi.fn(() => new Promise<{ error: null }>((resolve) => pendingSends.push(resolve)));

vi.mock('../lib/supabase', () => ({
  supabase: { from: () => ({ insert }) },
}));

const disk = new Map<string, unknown>();
// Fa fallar el proper desament estricte (p. ex. sense espai)
let failNextStrict = false;
// Si hi ha porta, el proper desament estricte espera que s'obri
let strictGate: Promise<void> | null = null;
vi.mock('./store', () => ({
  kvGet: async (k: string) => disk.get(k),
  kvSet: async (k: string, v: unknown) => {
    disk.set(k, v);
  },
  kvSetStrict: async (k: string, v: unknown) => {
    if (strictGate) await strictGate;
    if (failNextStrict) {
      failNextStrict = false;
      throw new Error('quota');
    }
    disk.set(k, v);
  },
  isNetworkError: () => false,
}));

const row = (seq: number): EventRowPayload => ({
  match_id: 'm', club_id: 'c', seq, set_number: 1, type: 'point', data: {}, video_time: null, created_by: 'A',
});
const op = (seq: number) => ({ kind: 'insert_event' as const, matchId: 'm', seq, row: row(seq) });

// Espera que les promeses pendents avancin
const tick = () => new Promise((r) => setTimeout(r, 0));

async function freshOutbox() {
  vi.resetModules();
  return import('./outbox');
}

beforeEach(() => {
  disk.clear();
  insert.mockClear();
  pendingSends.length = 0;
});

describe('enviament de la cua', () => {
  test('sense propietari validat no s’envia res', async () => {
    const outbox = await freshOutbox();
    await outbox.enqueue(op(1));
    await outbox.flush();
    expect(insert).not.toHaveBeenCalled();
    expect(await outbox.pendingCount()).toBe(1);
  });

  test('amb propietari validat s’envia', async () => {
    const outbox = await freshOutbox();
    await outbox.enqueue(op(1));
    outbox.activateOutbox('A');
    const done = outbox.flush();
    await tick();
    pendingSends.shift()!({ error: null });
    await done;
    expect(insert).toHaveBeenCalledTimes(1);
    expect(await outbox.pendingCount()).toBe(0);
  });

  test('si la sessió canvia a mig lot, la resta no s’envia', async () => {
    const outbox = await freshOutbox();
    await outbox.enqueue(op(1));
    await outbox.enqueue(op(2));
    outbox.activateOutbox('A');
    const done = outbox.flush();
    await tick();
    expect(insert).toHaveBeenCalledTimes(1);

    // Canvi de sessió mentre la primera operació és en camí
    outbox.deactivateOutbox();
    pendingSends.shift()!({ error: null });
    await done;
    await tick();
    expect(insert).toHaveBeenCalledTimes(1);
  });

  test('resetOutbox atura el lot en curs i no torna a desar la cua antiga', async () => {
    const outbox = await freshOutbox();
    await outbox.enqueue(op(1));
    await outbox.enqueue(op(2));
    outbox.activateOutbox('A');
    const done = outbox.flush();
    await tick();

    outbox.deactivateOutbox();
    outbox.resetOutbox();
    disk.clear(); // el que faria kvClear
    pendingSends.shift()!({ error: null });
    await done;
    expect(insert).toHaveBeenCalledTimes(1);
    expect(disk.get('outbox')).toBeUndefined();
  });

  test('mentre es tanca la sessió no s’admeten canvis nous', async () => {
    const outbox = await freshOutbox();
    outbox.freezeOutbox(true);
    expect(outbox.outboxFrozen()).toBe(true);
    await expect(outbox.enqueue(op(1))).rejects.toThrow('signing_out');
    expect(await outbox.pendingCount()).toBe(0);

    // Si es cancel·la o falla, es tornen a admetre
    outbox.freezeOutbox(false);
    await outbox.enqueue(op(1));
    expect(await outbox.pendingCount()).toBe(1);
  });
});

describe('operacions en bloc', () => {
  test('enqueueMany desa totes les operacions d’una sola vegada', async () => {
    const outbox = await freshOutbox();
    await outbox.enqueueMany([op(1), op(2), op(3)]);
    expect(await outbox.pendingCount()).toBe(3);
    expect((disk.get('outbox') as unknown[]).length).toBe(3);
  });

  test('mentre es tanca la sessió no se n’afegeix cap', async () => {
    const outbox = await freshOutbox();
    outbox.freezeOutbox(true);
    await expect(outbox.enqueueMany([op(1), op(2)])).rejects.toThrow('signing_out');
    expect(disk.get('outbox')).toBeUndefined();
    outbox.freezeOutbox(false);
  });

  test('si no es pot desar, la cua no canvia i es pot tornar a provar sense duplicats', async () => {
    const outbox = await freshOutbox();
    failNextStrict = true;
    await expect(outbox.enqueueMany([op(1), op(2)])).rejects.toThrow('quota');
    expect(await outbox.pendingCount()).toBe(0);
    await outbox.enqueueMany([op(1), op(2)]);
    expect(await outbox.pendingCount()).toBe(2);
    expect((disk.get('outbox') as unknown[]).length).toBe(2);
  });

  test('un lot ja escrit quan comença el tancament de sessió queda acceptat i compta', async () => {
    const outbox = await freshOutbox();
    let open!: () => void;
    strictGate = new Promise((r) => (open = r));
    const saving = outbox.enqueueMany([op(1), op(2)]);
    await tick();
    outbox.freezeOutbox(true);
    const counting = outbox.pendingCount();
    open();
    strictGate = null;
    await expect(saving).resolves.toBeUndefined();
    expect(await counting).toBe(2);
    expect(outbox.currentOps().length).toBe(2);
    expect((disk.get('outbox') as unknown[]).length).toBe(2);
    outbox.freezeOutbox(false);
  });
});
