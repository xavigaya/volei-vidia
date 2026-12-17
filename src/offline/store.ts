// Magatzem clau-valor persistent al dispositiu (IndexedDB, amb localStorage
// com a alternativa). S'hi guarden les dades per treballar sense connexió i
// la cua de canvis pendents d'enviar.

const DB_NAME = 'sports-vidia'; // nom antic: es manté per no perdre les dades desades
const STORE = 'kv';

let dbPromise: Promise<IDBDatabase | null> | null = null;

// IndexedDB hi és però no s'ha pogut obrir (p. ex. una fallada temporal o
// una altra pestanya que bloqueja l'actualització). Es torna a intentar a la
// pròxima crida, i mentrestant no es pot garantir cap esborrat.
let idbOpenFailed = false;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    const failed = () => {
      idbOpenFailed = true;
      dbPromise = null;
      resolve(null);
    };
    try {
      // Sense IndexedDB (o inutilitzable des del principi): es fa servir localStorage
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        idbOpenFailed = false;
        resolve(req.result);
      };
      req.onerror = failed;
      req.onblocked = failed;
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

const LS_PREFIX = 'svidia.kv.';

// Marca d'esborrat pendent: mentre hi és, les dades desades no es poden
// llegir ni escriure (poden ser d'un altre usuari). Es posa en començar
// kvClear i només es treu quan la neteja acaba bé, també entre execucions.
const WIPE_MARK = 'svidia.wipePending';

function readWipeMark(): boolean {
  try {
    return localStorage.getItem(WIPE_MARK) === '1';
  } catch {
    return false;
  }
}

let blocked = readWipeMark();

function setWipeMark(on: boolean) {
  blocked = on;
  try {
    if (on) localStorage.setItem(WIPE_MARK, '1');
    else localStorage.removeItem(WIPE_MARK);
  } catch {
    /* sense emmagatzematge: la marca només es manté en memòria */
  }
}

// Les dades desades estan bloquejades per una neteja que no ha acabat
export function kvBlocked(): boolean {
  return blocked;
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  if (blocked) return undefined;
  const db = await openDb();
  if (!db) {
    try {
      const v = localStorage.getItem(LS_PREFIX + key);
      return v == null ? undefined : (JSON.parse(v) as T);
    } catch {
      return undefined;
    }
  }
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

export async function kvSet<T>(key: string, value: T): Promise<void> {
  // Les còpies sense connexió es poden perdre sense conseqüències
  await kvSetStrict(key, value).catch(() => undefined);
}

// Com kvSet, però la promesa es rebutja si no s'ha pogut desar (sense espai,
// transacció avortada, emmagatzematge bloquejat): per a dades que no es poden perdre
export async function kvSetStrict<T>(key: string, value: T): Promise<void> {
  if (blocked) throw new Error('storage_blocked');
  const db = await openDb();
  if (!db) {
    localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const fail = (e: unknown) => reject(e instanceof Error ? e : new Error('storage_failed'));
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error);
    } catch (e) {
      fail(e);
    }
  });
}

// Esborra totes les dades desades al dispositiu (còpies sense connexió i cua
// de canvis). Es fa en tancar la sessió perquè la persona que faci servir el
// mateix dispositiu després no pugui llegir dades del club (hi ha menors).
// Les preferències de la interfície i l'adreça del servidor es mantenen.
// Si la neteja falla, la promesa es rebutja i les dades queden bloquejades
// (kvGet no retorna res i kvSet no escriu) fins que una neteja acabi bé.
export async function kvClear(): Promise<void> {
  setWipeMark(true);
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(LS_PREFIX) || k.startsWith('svidia.flip.') || k === 'svidia.club')) localStorage.removeItem(k);
    }
  } catch {
    /* sense emmagatzematge */
  }
  const db = await openDb();
  // Si IndexedDB no s'ha pogut obrir, les dades antigues hi poden continuar:
  // el bloqueig es manté fins que s'esborrin de debò
  if (!db && idbOpenFailed) throw new Error("IndexedDB: no s'ha pogut obrir per esborrar-la");
  if (db) {
    await new Promise<void>((resolve, reject) => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB: error en esborrar'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB: esborrat avortat'));
      } catch (e) {
        reject(e);
      }
    });
  }
  setWipeMark(false);
}

// Error de xarxa (no hi ha connexió o el servidor no respon)
export function isNetworkError(err: { message?: string; code?: string } | null | undefined): boolean {
  if (!err) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const msg = err.message ?? '';
  return !err.code && /fetch|network|load failed|timeout|connection/i.test(msg);
}

// Consulta amb còpia local: si no hi ha connexió, retorna l'última còpia desada
export async function cached<T>(
  key: string,
  fetcher: () => PromiseLike<{ data: T | null; error: { message: string; code?: string } | null }>,
): Promise<{ data: T | null; error: { message: string; code?: string } | null; fromCache: boolean }> {
  let res: { data: T | null; error: { message: string; code?: string } | null };
  try {
    res = await fetcher();
  } catch (e) {
    res = { data: null, error: { message: (e as Error).message } };
  }
  if (!res.error && res.data != null) {
    void kvSet(key, res.data);
    return { ...res, fromCache: false };
  }
  if (isNetworkError(res.error)) {
    const local = await kvGet<T>(key);
    if (local !== undefined) return { data: local, error: null, fromCache: true };
  }
  return { ...res, fromCache: false };
}
