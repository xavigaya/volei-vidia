// Tancament de sessió segur: única operació que fan servir tots els botons.
//
// Ordre: bloquejar canvis nous → enviar el que es pugui → avisar si queden
// canvis → aturar la cua → tancar la sessió al servidor → esborrar les dades
// del dispositiu → desbloquejar. Si l'usuari cancel·la o el servidor falla,
// la sessió i la cua es conserven. Com que no s'admeten canvis nous des del
// principi, el recompte que es confirma és el que s'acaba esborrant.

export interface SignOutDeps {
  /** Impedeix (true) o torna a permetre (false) canvis nous */
  lock(on: boolean): void;
  /** Intenta enviar la cua i retorna quants canvis hi queden */
  pending(): Promise<number>;
  /** Pregunta si es poden perdre els canvis pendents */
  confirmLoss(count: number): boolean;
  /** Tanca la sessió al servidor (supabase.auth.signOut) */
  authSignOut(): Promise<{ error: { message: string } | null }>;
  /** Atura l'enviament de la cua */
  stopSync(): void;
  /** Torna a enviar la cua (la sessió continua oberta) */
  resumeSync(): void;
  /** Esborra les dades del dispositiu */
  wipe(): Promise<void>;
}

export type SignOutResult =
  | { status: 'done' }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string } // la sessió continua oberta
  | { status: 'wipeFailed'; message: string }; // sessió tancada, dades bloquejades

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function signOutSafely(deps: SignOutDeps): Promise<SignOutResult> {
  deps.lock(true);
  try {
    return await run(deps);
  } finally {
    deps.lock(false);
  }
}

async function run(deps: SignOutDeps): Promise<SignOutResult> {
  const count = await deps.pending();
  if (count > 0 && !deps.confirmLoss(count)) return { status: 'cancelled' };

  deps.stopSync();
  let error: { message: string } | null;
  try {
    ({ error } = await deps.authSignOut());
  } catch (e) {
    error = { message: messageOf(e) };
  }
  if (error) {
    deps.resumeSync();
    return { status: 'failed', message: error.message };
  }

  try {
    await deps.wipe();
  } catch (e) {
    return { status: 'wipeFailed', message: messageOf(e) };
  }
  return { status: 'done' };
}
