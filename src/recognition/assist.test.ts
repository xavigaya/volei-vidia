import { describe, expect, it } from 'vitest';
import { applyEvent, initialState, type MatchState } from '../engine/match';
import { newReceptionSystem } from './reception';
import { buildRallyEvents, closingEvaluation, codedPoints, planRally, rallyReadiness, withoutStale } from './assist';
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
    // Qui ha rebut no pot tornar a tocar: no es proposa (queda l'últim de la llista)
    expect(plan[2].player).not.toBe(5);
    expect(plan[2].candidates[plan[2].candidates.length - 1].player).toBe(5);
  });

  it('els candidats inclouen tots els jugadors al camp', () => {
    const plan = planRally(start('H'), ctx, [{ t: 10, side: 'H' }, { t: 11, side: 'A' }]);
    expect(plan[1].candidates.map((c) => c.player).sort((a, b) => a - b)).toEqual([1, 3, 5, 10, 14, 20]);
  });

  it('sense sistema de joc, el jugador queda per triar (tret del servidor)', () => {
    const none: SuggestContext = { H: { system: null, reception: null }, A: { system: null, reception: null } };
    const plan = planRally(start('H'), none, [{ t: 10, side: 'H' }, { t: 11, side: 'A' }]);
    expect(plan[0]).toMatchObject({ player: 2, confidence: 'sure' });
    expect(plan[1]).toMatchObject({ player: null, confidence: 'unknown' });
  });

  it('un primer toc sense jugador no exclou el jugador amb el dorsal 0', () => {
    const A0 = { ...A, positions: [10, 1, 14, 0, 5, 6] }; // col·locador amb el 0
    const s = applyEvent(initialState(), { type: 'lineup', home: H, away: A0, serving: 'H' });
    // Defensa (no recepció) triada a mà: no hi ha proposta de jugador
    const plan = planRally(s, ctx, [{ t: 1, side: 'H' }, { t: 2, side: 'A', skill: 'D' }, { t: 3, side: 'A' }]);
    expect(plan[1].player).toBeNull();
    expect(plan[2]).toMatchObject({ skill: 'E', player: 0 });
  });

  it('una tria feta per a una altra acció es torna a demanar', () => {
    // El tercer toc es va confirmar com a col·locació visitant
    const third = { t: 3, player: 3, evaluation: '=' as const, chosenFor: { side: 'A' as const, skill: 'E' as const } };
    const ok = planRally(start('H'), ctx, [{ t: 1, side: 'H' }, { t: 2 }, third]);
    expect(ok[2]).toMatchObject({ side: 'A', skill: 'E', player: 3, evaluation: '=' });
    // Una recepció ja retornada (/) fa que el toc següent sigui de l'altre equip
    const fixed = planRally(start('H'), ctx, [{ t: 1, side: 'H' }, { t: 2, evaluation: '/' }, third]);
    expect(fixed[2].side).toBe('H');
    expect(fixed[2]).toMatchObject({ player: null, evaluation: null });

    // En tornar a editar el toc, cap de les tries antigues torna a valer
    const cleaned = withoutStale(third, fixed[2]);
    const onlyPlayer = planRally(start('H'), ctx, [
      { t: 1, side: 'H' },
      { t: 2, evaluation: '/' },
      { ...cleaned, player: 9, chosenFor: { side: 'H', skill: fixed[2].skill } },
    ]);
    expect(onlyPlayer[2]).toMatchObject({ player: 9, proposed: { evaluation: true } });
    expect(onlyPlayer[2].evaluation).not.toBe('=');
    const onlyRating = planRally(start('H'), ctx, [
      { t: 1, side: 'H' },
      { t: 2, evaluation: '/' },
      { ...cleaned, evaluation: '=', chosenFor: { side: 'H', skill: fixed[2].skill } },
    ]);
    expect(onlyRating[2].player).not.toBe(3);
    // Una tria encara vàlida no es toca
    expect(withoutStale(third, ok[2])).toBe(third);
  });

  it('sense jugadors triats, la seqüència de fonaments continua', () => {
    const none: SuggestContext = { H: { system: null, reception: null }, A: { system: null, reception: null } };
    const sides = ['H', 'A', 'A', 'A'] as const;
    const plan = planRally(start('H'), none, sides.map((side, i) => ({ t: i, side })));
    expect(plan.map((p) => p.skill)).toEqual(['S', 'R', 'E', 'A']);
  });

  it('atac bloquejat: proposa A/ i B# amb el guanyador de l\'acta', () => {
    const touches = [
      { t: 10, side: 'H' as const },
      { t: 11, side: 'A' as const },
      { t: 12, side: 'A' as const },
      { t: 13, side: 'A' as const },
      { t: 13.2, side: 'H' as const },
    ];
    expect(planRally(start('H'), ctx, touches, 'H').slice(3).map((p) => p.evaluation)).toEqual(['/', '#']);
    expect(planRally(start('H'), ctx, touches, 'A').slice(3).map((p) => p.evaluation)).toEqual(['#', '=']);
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
    expect(r).toEqual({ ok: false, error: { code: 'after_point', index: 4 } });
    const block = { ...extra, skill: 'B' as const, player: 7, evaluation: '=' as const };
    expect(buildRallyEvents(start('H'), [...p, block], 'A').ok).toBe(true);
  });
});

describe('jugades consecutives i validacions', () => {
  it('un ace després d\'un error de recepció compta com a jugada nova', () => {
    // Jugada 1: S+ local, R= visitant → punt local
    const p1 = planRally(start('H'), ctx, [{ t: 1, side: 'H', evaluation: '+' }, { t: 2, side: 'A', evaluation: '=' }], 'H');
    const r1 = buildRallyEvents(start('H'), p1, 'H');
    expect(r1.ok).toBe(true);
    let s = start('H');
    if (r1.ok) for (const e of r1.rally.events) s = applyEvent(s, e.data);
    expect(s.score).toEqual({ H: 1, A: 0 });
    // Jugada 2: ace del mateix servidor
    const p2 = planRally(s, ctx, [{ t: 10, side: 'H' }], 'H');
    expect(p2[0].evaluation).toBe('#');
    const r2 = buildRallyEvents(s, p2, 'H');
    expect(r2.ok).toBe(true);
    if (r2.ok) for (const e of r2.rally.events) s = applyEvent(s, e.data);
    expect(s.score).toEqual({ H: 2, A: 0 });
  });

  it('dos tocs seguits del mateix jugador no es poden desar', () => {
    const p = planRally(start('H'), ctx, [
      { t: 1, side: 'H', evaluation: '+' },
      { t: 2, side: 'A', player: 5, evaluation: '+' },
      { t: 3, side: 'A', player: 5, evaluation: '+' },
      { t: 4, side: 'A', evaluation: '#' },
    ], 'A');
    expect(buildRallyEvents(start('H'), p, 'A')).toEqual({ ok: false, error: { code: 'double_touch', index: 2 } });
  });
});

describe('jugada a codificar', () => {
  it('només es pot codificar la que correspon al punt següent', () => {
    const s = start('H');
    expect(rallyReadiness(s, { set: 1, index: 0 })).toBe('ready');
    expect(rallyReadiness(s, { set: 1, index: 1 })).toBe('earlier');
    expect(rallyReadiness(s, { set: null, index: null })).toBe('noset');
    expect(rallyReadiness(initialState(), { set: 1, index: 0 })).toBe('lineup');
    const after = applyEvent(s, { type: 'point', side: 'H' });
    expect(codedPoints(after, 1)).toBe(1);
    expect(rallyReadiness(after, { set: 1, index: 0 })).toBe('coded');
    expect(rallyReadiness(after, { set: 1, index: 1 })).toBe('ready');
    const open = applyEvent(after, { type: 'action', side: 'H', player: 2, skill: 'S', evaluation: '+' });
    expect(rallyReadiness(open, { set: 1, index: 1 })).toBe('open');
  });
});
