import { describe, expect, test, vi } from 'vitest';
import { signOutSafely, type SignOutDeps } from './signOut';

function deps(over: Partial<SignOutDeps> = {}) {
  const calls: string[] = [];
  const d: SignOutDeps = {
    lock: (on) => calls.push(on ? 'lock' : 'unlock'),
    pending: async () => {
      calls.push('pending');
      return 0;
    },
    confirmLoss: () => true,
    authSignOut: async () => {
      calls.push('authSignOut');
      return { error: null };
    },
    stopSync: () => calls.push('stopSync'),
    resumeSync: () => calls.push('resumeSync'),
    wipe: async () => {
      calls.push('wipe');
    },
    ...over,
  };
  return { d, calls };
}

describe('tancament de sessió', () => {
  test('sense canvis pendents tanca la sessió i esborra les dades', async () => {
    const confirmLoss = vi.fn(() => true);
    const { d, calls } = deps({ confirmLoss });
    expect(await signOutSafely(d)).toEqual({ status: 'done' });
    expect(confirmLoss).not.toHaveBeenCalled();
    expect(calls).toEqual(['lock', 'pending', 'stopSync', 'authSignOut', 'wipe', 'unlock']);
  });

  test('si l’usuari cancel·la, es conserven la sessió i la cua', async () => {
    const { d, calls } = deps({ pending: async () => 3, confirmLoss: () => false });
    expect(await signOutSafely(d)).toEqual({ status: 'cancelled' });
    // Només es bloqueja i es desbloqueja: ni la sessió ni la cua es toquen
    expect(calls).toEqual(['lock', 'unlock']);
  });

  test('amb canvis pendents i confirmació, tanca la sessió', async () => {
    const confirmLoss = vi.fn(() => true);
    const { d, calls } = deps({ pending: async () => 2, confirmLoss });
    expect(await signOutSafely(d)).toEqual({ status: 'done' });
    expect(confirmLoss).toHaveBeenCalledWith(2);
    expect(calls).toContain('wipe');
  });

  test('si el servidor retorna un error, no s’esborra res i la cua es reprèn', async () => {
    const { d, calls } = deps({
      authSignOut: async () => ({ error: { message: 'Failed to fetch' } }),
    });
    expect(await signOutSafely(d)).toEqual({ status: 'failed', message: 'Failed to fetch' });
    expect(calls).toEqual(['lock', 'pending', 'stopSync', 'resumeSync', 'unlock']);
  });

  test('si la crida llança una excepció, tampoc s’esborra res', async () => {
    const { d, calls } = deps({
      authSignOut: async () => {
        throw new Error('xarxa');
      },
    });
    expect(await signOutSafely(d)).toEqual({ status: 'failed', message: 'xarxa' });
    expect(calls).not.toContain('wipe');
  });

  test('si l’esborrat falla, ho informa', async () => {
    const { d } = deps({
      wipe: async () => {
        throw new Error('avortat');
      },
    });
    expect(await signOutSafely(d)).toEqual({ status: 'wipeFailed', message: 'avortat' });
  });

  test('els canvis nous es bloquegen des d’abans del recompte fins al final', async () => {
    const order: string[] = [];
    let locked = false;
    const { d } = deps({
      lock: (on) => {
        locked = on;
        order.push(on ? 'lock' : 'unlock');
      },
      pending: async () => {
        order.push(`pending(locked=${locked})`);
        return 0;
      },
      authSignOut: async () => {
        order.push(`authSignOut(locked=${locked})`);
        return { error: null };
      },
      wipe: async () => {
        order.push(`wipe(locked=${locked})`);
      },
    });
    await signOutSafely(d);
    expect(order).toEqual(['lock', 'pending(locked=true)', 'authSignOut(locked=true)', 'wipe(locked=true)', 'unlock']);
  });

  test('si el recompte llança una excepció, es desbloqueja igualment', async () => {
    const { d, calls } = deps({
      pending: async () => {
        throw new Error('disc');
      },
    });
    await expect(signOutSafely(d)).rejects.toThrow('disc');
    expect(calls).toEqual(['lock', 'unlock']);
  });
});
