import { describe, expect, it } from 'vitest';
import { applyEvent, initialState, type MatchState } from '../engine/match';
import { newReceptionSystem } from './reception';
import { buildRallyEvents, closingEvaluation, planRally } from './assist';
import type { SuggestContext } from './suggest';

// Mateixos equips que suggest.test.ts
// Local: I=2(S) II=7(OH1) III=12(MB1) IV=9(OPP) V=4(OH2) VI=13(MB2), líbero 8
const H = { positions: [2, 7, 12, 9, 4, 13], liberos: [8], middles: [12, 13], autoLibero: true };
// Visitant: col·locador (3) a la posició IV
const A = { positions: [10, 1, 14, 3, 5, 6], liberos: [20], middles: [6, 14], autoLibero: true };

const ctx: SuggestContext = {
  H: { system: { code: '51', anchor: 0 }, reception: newReceptionSystem('51', 'R3', true) },
  A: { system: { code: '51', anchor: 3 }, reception: newReceptionSystem('51', 'R3', true) },
};

const start = (serving: 'H' | 'A' = 'H'): MatchState =>
  applyEvent(initialState(), { type: 'lineup', home: H, away: A, serving });

describe('codificació assistida d\'una jugada', () => {
  it('proposa fonament i jugador de cada toc segons l\'ordre i el costat', () => {
    const plan = planRally(start('H'), ctx, [
      { t: 10, side: 'H' },
      { t: 11, side: 'A' },
      { t: 12, side: 'A' },
      { t: 13, side: 'A' },
    ]);
    expect(plan.map((p) => `${p.side}${p.skill}`)).toEqual(['HS', 'AR', 'AE', 'AA']);
    expect(plan[0].player).toBe(2); // el servidor (posició I)
    expect(plan[2].player).toBe(3); // el col·locador visitant
    expect(plan.every((p) => p.proposed.player)).toBe(true);
  });

  it('un contacte de l\'altre equip just després de l\'atac és un bloqueig', () => {
    const plan = planRally(start('H'), ctx, [
      { t: 10, side: 'H' },
      { t: 11, side: 'A' },
      { t: 12, side: 'A' },
      { t: 13, side: 'A' },
      { t: 13.2, side: 'H' },
    ]);
    expect(plan[4].skill).toBe('B');
    // Bloquegen els jugadors de davant del local
    expect([7, 12, 9]).toContain(plan[4].player);
  });

  it('respecta les tries de l\'analista i recalcula els tocs següents', () => {
    const plan = planRally(start('H'), ctx, [
      { t: 10, side: 'H' },
      { t: 11, side: 'A', player: 5, evaluation: '+' },
      { t: 12, side: 'A' },
    ]);
    expect(plan[1]).toMatchObject({ player: 5, evaluation: '+', proposed: { player: false, evaluation: false } });
    expect(plan[2].skill).toBe('E');
    expect(plan[2].candidates.map((c) => c.player)).not.toContain(5);
  });

  it('sense costat detectat, segueix la proposta principal', () => {
    const plan = planRally(start('A'), ctx, [{ t: 1 }, { t: 2 }]);
    expect(plan.map((p) => `${p.side}${p.skill}`)).toEqual(['AS', 'HR']);
    expect(plan[0].player).toBe(10);
  });

  it('proposa la qualificació de l\'últim toc amb el guanyador de l\'acta', () => {
    expect(closingEvaluation({ side: 'A', skill: 'A' }, 'A')).toBe('#');
    expect(closingEvaluation({ side: 'A', skill: 'A' }, 'H')).toBe('=');
    expect(closingEvaluation({ side: 'H', skill: 'D' }, 'H')).toBeNull();
    const plan = planRally(start('H'), ctx, [{ t: 1, side: 'H' }, { t: 2, side: 'A' }], 'H');
    expect(plan[1].evaluation).toBe('=');
    expect(plan[0].evaluation).toBeNull();
  });
});

describe('conversió a esdeveniments', () => {
  const plan = (winner: 'H' | 'A' | null, evals: ('#' | '+' | '!' | '-' | '=' | null)[]) =>
    planRally(
      start('H'),
      ctx,
      evals.map((evaluation, i) => ({ t: 10 + i, side: i === 0 ? 'H' : 'A', evaluation })),
      winner,
    );

  it('falta la qualificació d\'algun toc', () => {
    const r = buildRallyEvents(start('H'), plan('A', [null, '+', '+', '#']), 'A');
    expect(r).toEqual({ ok: false, error: { code: 'incomplete', index: 0 } });
  });

  it('l\'últim toc decideix el punt: no s\'afegeix cap punt', () => {
    const r = buildRallyEvents(start('H'), plan('A', ['+', '+', '+', '#']), 'A');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.rally.winner).toBe('A');
      expect(r.rally.events.map((e) => e.data.type)).toEqual(['action', 'action', 'action', 'action']);
      expect(r.rally.events[3].videoTime).toBe(13);
    }
  });

  it('cap toc decideix el punt: s\'afegeix el punt del guanyador', () => {
    const r = buildRallyEvents(start('H'), plan(null, ['+', '+', '+', '-']), 'H');
    expect(r.ok && r.rally.events[r.rally.events.length - 1].data).toEqual({ type: 'point', side: 'H' });
  });

  it('sense guanyador ni toc que decideixi, no es pot desar', () => {
    const r = buildRallyEvents(start('H'), plan(null, ['+', '+', '+', '-']), null);
    expect(r).toEqual({ ok: false, error: { code: 'no_winner' } });
  });

  it('avisa si el punt codificat no és el de l\'acta', () => {
    const r = buildRallyEvents(start('H'), plan(null, ['+', '+', '+', '#']), 'H');
    expect(r).toEqual({ ok: false, error: { code: 'winner_mismatch', coded: 'A', expected: 'H' } });
  });

  it('un toc impossible per al motor indica quin és', () => {
    const p = plan('A', ['+', '+', '+', '#']);
    p[0] = { ...p[0], player: 7 }; // no serveix qui és a la posició I
    const r = buildRallyEvents(start('H'), p, 'A');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ code: 'engine', index: 0 });
  });

  it('no admet tocs després del que tanca la jugada, tret de la complementària', () => {
    const p = plan('A', ['+', '+', '+', '#']);
    const extra = { ...p[3], t: 14, side: 'H' as const, skill: 'D' as const, player: 4, evaluation: '+' as const };
    const r = buildRallyEvents(start('H'), [...p, extra], 'A');
    expect(r.ok).toBe(false);
    const block = { ...extra, skill: 'B' as const, player: 7, evaluation: '=' as const };
    expect(buildRallyEvents(start('H'), [...p, block], 'A').ok).toBe(true);
  });
});
