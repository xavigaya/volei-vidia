import { describe, expect, it } from 'vitest';
import { applyEvent, initialState, type MatchEventData } from '../engine/match';
import { addEvents, prepareBatch } from './batch';

const H = { positions: [1, 2, 3, 4, 5, 6], liberos: [] };
const A = { positions: [11, 12, 13, 14, 15, 16], liberos: [] };
const start = () => applyEvent(initialState(), { type: 'lineup', home: H, away: A, serving: 'H' });
const act = (side: 'H' | 'A', player: number, skill: 'S' | 'R' | 'A', evaluation: '#' | '+' | '='): MatchEventData =>
  ({ type: 'action', side, player, skill, evaluation }) as MatchEventData;

describe('lot d\'esdeveniments', () => {
  it('numera els esdeveniments seguits, amb el set i l\'instant de vídeo', () => {
    const s = { ...start(), lastSeq: 7 };
    const r = prepareBatch(s, [
      { data: act('H', 1, 'S', '+'), videoTime: 10 },
      { data: act('A', 12, 'R', '+'), videoTime: 11 },
      { data: act('A', 13, 'A', '#'), videoTime: 12 },
    ], () => 'T');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.events.map((e) => [e.seq, e.set, e.videoTime, e.at])).toEqual([
      [8, 1, 10, 'T'],
      [9, 1, 11, 'T'],
      [10, 1, 12, 'T'],
    ]);
    expect(r.state.score).toEqual({ H: 0, A: 1 });
    expect(r.state.lastSeq).toBe(10);
  });

  it('si un esdeveniment no és vàlid, no se\'n prepara cap i l\'estat no canvia', () => {
    const s = start();
    const r = prepareBatch(s, [
      { data: act('H', 1, 'S', '+'), videoTime: 1 },
      { data: act('A', 99, 'R', '+'), videoTime: 2 }, // no és al camp
    ]);
    expect(r).toMatchObject({ ok: false, index: 1 });
    expect(s.rally).toEqual([]);
    expect(s.lastSeq).toBe(0);
  });

  it('una alineació obre el set següent', () => {
    const r = prepareBatch(initialState(), [{ data: { type: 'lineup', home: H, away: A, serving: 'A' }, videoTime: null }]);
    expect(r.ok && r.events[0].set).toBe(1);
  });
});

describe('incorporació dels esdeveniments desats', () => {
  it('no duplica els que una recàrrega ja ha portat', () => {
    const ev = (seq: number) => ({ type: 'point', side: 'H', seq, set: 1 }) as const;
    const list = [ev(1), ev(2)];
    expect(addEvents(list, [ev(2), ev(3)]).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(addEvents(list, [ev(1), ev(2)])).toBe(list);
  });
});

