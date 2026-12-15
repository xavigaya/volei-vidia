import { describe, expect, test } from 'vitest';
import { ensureOwner, isOwnedBy, OUTBOX_KEY, OWNER_KEY, prepareDevice, QUARANTINE_KEY, type DeviceOutbox, type OwnerStore } from './owner';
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
    const { data, store } = memoryStore({ [OUTBOX_KEY]: [ins('A'), ins('A')], 'match:m': {} });
    expect(await ensureOwner('A', store)).toBe('adopted');
    expect(data.get(OUTBOX_KEY)).toEqual([ins('A'), ins('A')]);
    expect(data.get('match:m')).toBeUndefined();
  });

  test('una cua antiga mixta (inserció d’A i actualització sense autoria) s’aparta', async () => {
    // L'actualització del partit podria ser de B: no s'envia en nom d'A
    const { data, store } = memoryStore({ [OUTBOX_KEY]: [ins('A'), upd] });
    expect(await ensureOwner('A', store)).toBe('quarantined');
    expect(data.get(OUTBOX_KEY)).toBeUndefined();
    expect(data.get(QUARANTINE_KEY)).toEqual([ins('A'), upd]);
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
    expect(isOwnedBy([ins('A'), upd], 'A')).toBe(false);
  });
});

// Cua en memòria d'una pestanya: registra les crides
function tabOutbox(initialOwner: string | null) {
  const calls: string[] = [];
  let owner = initialOwner;
  const outbox: DeviceOutbox = {
    owner: () => owner,
    deactivate: () => {
      owner = null;
      calls.push('deactivate');
    },
    reset: () => calls.push('reset'),
    activate: (u) => {
      owner = u;
      calls.push(`activate:${u}`);
    },
  };
  return { outbox, calls };
}

describe('preparació del dispositiu en canviar la sessió', () => {
  test('canvi d’usuari fet en una altra pestanya: la cua en memòria d’A es descarta', async () => {
    // Aquesta pestanya tenia la cua d'A; l'altra ja ha desat B com a propietari
    const { outbox, calls } = tabOutbox('A');
    await prepareDevice('B', outbox, async () => 'same');
    expect(calls).toEqual(['deactivate', 'reset', 'reset', 'activate:B']);
  });

  test('si no s’ha pogut validar el propietari, no s’activa la cua', async () => {
    const { outbox, calls } = tabOutbox('A');
    await expect(
      prepareDevice('B', outbox, async () => {
        throw new Error('avortat');
      }),
    ).rejects.toThrow('avortat');
    expect(calls).toEqual(['deactivate', 'reset']);
    expect(outbox.owner()).toBeNull();
  });

  test('el mateix usuari (p. ex. en renovar el testimoni) no toca la cua', async () => {
    const { outbox, calls } = tabOutbox('A');
    await prepareDevice('A', outbox, async () => 'same');
    expect(calls).toEqual([]);
  });

  test('sense sessió, la cua s’atura', async () => {
    const { outbox, calls } = tabOutbox('A');
    await prepareDevice(null, outbox);
    expect(calls).toEqual(['deactivate']);
  });
});
