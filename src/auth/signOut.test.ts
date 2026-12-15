import { describe, expect, test, vi } from 'vitest';
import { signOutSafely, type SignOutDeps } from './signOut';

function deps(over: Partial<SignOutDeps> = {}) {
  const calls: string[] = [];
  const d: SignOutDeps = {
    pending: async () => 0,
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
    expect(calls).toEqual(['stopSync', 'authSignOut', 'wipe']);
  });

  test('si l’usuari cancel·la, es conserven la sessió i la cua', async () => {
    const { d, calls } = deps({ pending: async () => 3, confirmLoss: () => false });
    expect(await signOutSafely(d)).toEqual({ status: 'cancelled' });
    expect(calls).toEqual([]);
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
    expect(calls).toEqual(['stopSync', 'resumeSync']);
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
});
