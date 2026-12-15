import { describe, expect, test } from 'vitest';
import { ensureOwner, isOwnedBy, OUTBOX_KEY, OWNER_KEY, QUARANTINE_KEY, type OwnerStore } from './owner';
import type { EventRowPayload, Op } from './queue';

// Magatzem en memòria; failClear simula que IndexedDB avorta l'esborrat
function memoryStore(initial: Record<string, unknown>, failClear = false) {
  const data = new Map<string, unknown>(Object.entries(initial));
  const store: OwnerStore = {
    get: async <T,>(k: string) => data.get(k) as T | undefined,
    set: async (k, v) => {
      data.set(k, v);
    },
    clear: async () => {
      if (failClear) throw new Error('avortat');
      data.clear();
    },
  };
  return { data, store };
}

const row = (createdBy: string | null): EventRowPayload => ({
  match_id: 'm', club_id: 'c', seq: 1, set_number: 1, type: 'point', data: {}, video_time: null, created_by: createdBy,
});
const ins = (createdBy: string | null): Op => ({ id: 'i', kind: 'insert_event', matchId: 'm', seq: 1, row: row(createdBy) });
const upd: Op = { id: 'u', kind: 'match_update', matchId: 'm', patch: { notes: 'x' } };

describe('propietari de les dades del dispositiu', () => {
  test('les dades del mateix usuari no es toquen', async () => {
    const { data, store } = memoryStore({ [OWNER_KEY]: 'A', [OUTBOX_KEY]: [ins('A')], 'match:m': {} });
    expect(await ensureOwner('A', store)).toBe('same');
    expect(data.get('match:m')).toEqual({});
  });

  test('les dades d’un altre usuari s’esborren abans de marcar el nou propietari', async () => {
    const { data, store } = memoryStore({ [OWNER_KEY]: 'A', [OUTBOX_KEY]: [ins('A')], 'match:m': {} });
    expect(await ensureOwner('B', store)).toBe('wiped');
    expect([...data.entries()]).toEqual([[OWNER_KEY, 'B']]);
  });

  test('una cua antiga sense propietari d’un altre usuari s’aparta i no s’envia', async () => {
    // Versió anterior: la sessió d'A ha caducat i entra B
    const { data, store } = memoryStore({ [OUTBOX_KEY]: [ins('A')], 'match:m': {} });
    expect(await ensureOwner('B', store)).toBe('quarantined');
    expect(data.get(OUTBOX_KEY)).toBeUndefined();
    expect(data.get(QUARANTINE_KEY)).toEqual([ins('A')]);
    expect(data.get('match:m')).toBeUndefined();
    expect(data.get(OWNER_KEY)).toBe('B');
  });

  test('una cua antiga sense insercions no es pot atribuir i s’aparta', async () => {
    const { data, store } = memoryStore({ [OUTBOX_KEY]: [upd] });
    expect(await ensureOwner('A', store)).toBe('quarantined');
    expect(data.get(OUTBOX_KEY)).toBeUndefined();
  });

  test('una cua antiga creada tota per l’usuari es conserva', async () => {
    const { data, store } = memoryStore({ [OUTBOX_KEY]: [ins('A'), upd], 'match:m': {} });
    expect(await ensureOwner('A', store)).toBe('adopted');
    expect(data.get(OUTBOX_KEY)).toEqual([ins('A'), upd]);
    expect(data.get('match:m')).toBeUndefined();
  });

  test('si l’esborrat falla no es marca cap propietari', async () => {
    const { data, store } = memoryStore({ [OWNER_KEY]: 'A', [OUTBOX_KEY]: [ins('A')] }, true);
    await expect(ensureOwner('B', store)).rejects.toThrow('avortat');
    expect(data.get(OWNER_KEY)).toBe('A');
  });

  test('isOwnedBy exigeix que totes les insercions siguin de l’usuari', () => {
    expect(isOwnedBy([ins('A'), ins('B')], 'A')).toBe(false);
    expect(isOwnedBy([ins(null)], 'A')).toBe(false);
    expect(isOwnedBy([], 'A')).toBe(false);
  });
});
