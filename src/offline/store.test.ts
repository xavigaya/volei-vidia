import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// localStorage en memòria
function memoryLocalStorage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

// IndexedDB mínim: les transaccions d'escriptura acaben bé o s'avorten
let txOutcome: 'complete' | 'abort' = 'complete';
let openOutcome: 'success' | 'error' = 'success';
const idbData = new Map<unknown, unknown>();

function fakeIndexedDb() {
  const db = {
    transaction: () => {
      const tx: Record<string, unknown> & { error: null } = { error: null };
      tx.objectStore = () => ({
        clear: () => {
          if (txOutcome === 'complete') idbData.clear();
        },
        put: (v: unknown, k: unknown) => void idbData.set(k, v),
        get: (k: unknown) => {
          const req: Record<string, unknown> = { result: idbData.get(k) };
          setTimeout(() => (req.onsuccess as () => void)?.());
          return req;
        },
      });
      setTimeout(() => {
        const handler = txOutcome === 'abort' ? tx.onabort : tx.oncomplete;
        (handler as () => void)?.();
      });
      return tx;
    },
  };
  return {
    open: () => {
      const req: Record<string, unknown> = { result: db };
      setTimeout(() => {
        const handler = openOutcome === 'error' ? req.onerror : req.onsuccess;
        (handler as () => void)?.();
      });
      return req;
    },
  };
}

async function freshStore() {
  vi.resetModules();
  return import('./store');
}

beforeEach(() => {
  txOutcome = 'complete';
  openOutcome = 'success';
  idbData.clear();
  vi.stubGlobal('localStorage', memoryLocalStorage());
  vi.stubGlobal('indexedDB', fakeIndexedDb());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('esborrat de les dades del dispositiu', () => {
  test('una neteja correcta esborra les dades i no deixa bloqueig', async () => {
    const store = await freshStore();
    await store.kvSet('match:m', { a: 1 });
    await store.kvClear();
    expect(store.kvBlocked()).toBe(false);
    expect(await store.kvGet('match:m')).toBeUndefined();
    await store.kvSet('owner', 'B');
    expect(await store.kvGet('owner')).toBe('B');
  });

  test('si IndexedDB avorta l’esborrat, la promesa es rebutja', async () => {
    const store = await freshStore();
    await store.kvSet('match:m', { a: 1 });
    txOutcome = 'abort';
    await expect(store.kvClear()).rejects.toThrow();
    expect(store.kvBlocked()).toBe(true);
  });

  test('després d’un esborrat avortat no es pot llegir ni escriure', async () => {
    const store = await freshStore();
    await store.kvSet('owner', 'A');
    txOutcome = 'abort';
    await expect(store.kvClear()).rejects.toThrow();
    expect(await store.kvGet('owner')).toBeUndefined();
    await store.kvSet('owner', 'B');
    expect(idbData.get('owner')).toBe('A');
  });

  test('el bloqueig es manté en tornar a obrir l’aplicació', async () => {
    let store = await freshStore();
    txOutcome = 'abort';
    await expect(store.kvClear()).rejects.toThrow();
    store = await freshStore();
    expect(store.kvBlocked()).toBe(true);
  });

  test('una neteja posterior correcta treu el bloqueig', async () => {
    const store = await freshStore();
    txOutcome = 'abort';
    await expect(store.kvClear()).rejects.toThrow();
    txOutcome = 'complete';
    await store.kvClear();
    expect(store.kvBlocked()).toBe(false);
  });

  test('si IndexedDB no es pot obrir, es manté el bloqueig i es torna a provar en reobrir-la', async () => {
    // Dades antigues ja desades a IndexedDB
    idbData.set('match:m', { antic: true });
    openOutcome = 'error';
    const store = await freshStore();
    await expect(store.kvClear()).rejects.toThrow();
    expect(store.kvBlocked()).toBe(true);

    // La base torna a estar disponible: les dades antigues no han de reaparèixer
    openOutcome = 'success';
    expect(await store.kvGet('match:m')).toBeUndefined();
    await store.kvClear();
    expect(store.kvBlocked()).toBe(false);
    expect(idbData.has('match:m')).toBe(false);
    expect(await store.kvGet('match:m')).toBeUndefined();
  });

  test('sense IndexedDB al navegador, l’esborrat de localStorage és suficient', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const store = await freshStore();
    await store.kvSet('owner', 'A');
    await store.kvClear();
    expect(store.kvBlocked()).toBe(false);
    expect(await store.kvGet('owner')).toBeUndefined();
  });
});
