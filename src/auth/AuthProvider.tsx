import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { kvClear } from '../offline/store';
import { ensureOwner } from '../offline/owner';
import { activateOutbox, deactivateOutbox, flush, outboxOwner, pendingCount, resetOutbox } from '../offline/outbox';
import { signOutSafely } from './signOut';

interface AuthState {
  session: Session | null;
  user: User | null;
  loading: boolean;
  /** Tanca la sessió avisant dels canvis pendents; mostra els errors a l'usuari */
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

async function wipeLocalData() {
  resetOutbox();
  await kvClear();
  resetOutbox();
}

// Comprova que les dades del dispositiu són de qui té la sessió abans de
// deixar-les fer servir i d'enviar la cua en nom seu.
async function prepareDevice(session: Session | null): Promise<void> {
  if (!session) {
    deactivateOutbox();
    return;
  }
  const userId = session.user.id;
  if (outboxOwner() === userId) return;
  deactivateOutbox();
  const result = await ensureOwner(userId);
  if (result !== 'same') resetOutbox();
  activateOutbox(userId);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [storageError, setStorageError] = useState<string | null>(null);
  // Les comprovacions es fan una darrere l'altra, en l'ordre dels canvis de sessió
  const chain = useRef<Promise<void>>(Promise.resolve());

  function apply(next: Session | null, isCancelled: () => boolean) {
    chain.current = chain.current.then(async () => {
      try {
        await prepareDevice(next);
        if (isCancelled()) return;
        setStorageError(null);
        setSession(next);
      } catch (e) {
        deactivateOutbox();
        if (isCancelled()) return;
        setStorageError(e instanceof Error ? e.message : String(e));
        setSession(next);
      } finally {
        if (!isCancelled()) setLoading(false);
      }
    });
  }

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    supabase.auth.getSession().then(({ data }) => apply(data.session, isCancelled));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, newSession) => {
      apply(newSession, isCancelled);
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, []);

  async function signOut() {
    const userId = session?.user.id ?? null;
    const result = await signOutSafely({
      pending: async () => {
        await flush();
        return pendingCount();
      },
      confirmLoss: (count) => window.confirm(t('auth.signOutPending', { count })),
      authSignOut: () => supabase.auth.signOut(),
      stopSync: deactivateOutbox,
      resumeSync: () => {
        if (userId) activateOutbox(userId);
      },
      wipe: wipeLocalData,
    });
    if (result.status === 'failed') window.alert(t('auth.signOutFailed', { message: result.message }));
    if (result.status === 'wipeFailed') window.alert(t('auth.wipeFailed', { message: result.message }));
  }

  const value: AuthState = {
    session,
    user: session?.user ?? null,
    loading,
    signOut,
  };

  // Les dades d'un altre usuari no s'han pogut esborrar: no es deixa continuar
  if (storageError) {
    return (
      <div className="auth-screen">
        <div className="auth-card card">
          <p>{t('auth.storageBlocked', { message: storageError })}</p>
          <button className="btn btn-primary" onClick={() => apply(session, () => false)}>
            {t('auth.retry')}
          </button>
        </div>
      </div>
    );
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
