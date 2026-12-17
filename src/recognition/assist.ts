// =====================================================================
// Codificació assistida d'una jugada revisada (etapa 1.4, segona part)
//
// Cada contacte detectat per vidia-vision es converteix en un toc: equip,
// fonament i jugador proposats per la lògica de joc (suggest.ts), a partir
// de l'estat del partit a l'inici de la jugada i dels tocs anteriors.
// L'analista només ha de confirmar o canviar el jugador i posar-hi la
// qualificació. La qualificació de l'últim toc es proposa amb el guanyador
// del punt de l'acta.
//
// Tot és pur: la interfície (RallyCoder.tsx) només guarda les tries de
// l'analista i torna a calcular les propostes a cada canvi.
// =====================================================================

import { pointWinner, type Action, type Evaluation, type Skill } from '../engine/actions';
import { applyEvent, onCourt, type MatchEventData, type MatchState, type Side } from '../engine/match';
import { other } from '../engine/side';
import { suggestNext, type Candidate, type SuggestContext, type SuggestedAction } from './suggest';

// Toc tal com el deixa l'analista: només el temps és obligatori; la resta,
// si no hi és, es proposa
export interface TouchInput {
  t: number;
  side?: Side | null; // costat detectat o triat
  skill?: Skill | null;
  player?: number | null;
  evaluation?: Evaluation | null;
}

export interface PlannedTouch {
  t: number;
  side: Side;
  skill: Skill;
  player: number | null;
  evaluation: Evaluation | null;
  candidates: Candidate[];
  // Quins camps són proposta (no triats per l'analista)
  proposed: { side: boolean; skill: boolean; player: boolean; evaluation: boolean };
}

const BLOCK_GAP = 0.35; // segons entre l'atac i el toc del bloqueig

// Fonament més probable segons l'ordre de tocs de cada equip. Serveix per
// triar, entre les propostes de suggest.ts, la que encaixa amb el contacte.
function skillByOrder(prev: Action[], side: Side): Skill | null {
  if (prev.length === 0) return 'S';
  const last = prev[prev.length - 1];
  if (last.side !== side) {
    // Contacte de l'altre equip just després d'un atac: es decideix per les propostes (B o D)
    if (last.skill === 'S') return 'R';
    return null;
  }
  let n = 0;
  for (let i = prev.length - 1; i >= 0 && prev[i].side === side && prev[i].skill !== 'B'; i--) n++;
  return n === 1 ? 'E' : n === 2 ? 'A' : null;
}

function pickAction(options: SuggestedAction[], side: Side | null, skill: Skill | null): SuggestedAction {
  const bySide = side ? options.filter((o) => o.side === side) : options;
  const pool = bySide.length ? bySide : options;
  return (skill && pool.find((o) => o.skill === skill)) || pool[0];
}

// Candidats sense context de suggeriment: tots els jugadors al camp
const courtCandidates = (state: MatchState, side: Side): Candidate[] => onCourt(state.teams[side]).map((player) => ({ player }));

// Qualificació proposada per a l'últim toc segons qui guanya el punt
export function closingEvaluation(touch: Pick<PlannedTouch, 'side' | 'skill'>, winner: Side | null): Evaluation | null {
  if (!winner) return null;
  if (winner !== touch.side) return '=';
  return touch.skill === 'S' || touch.skill === 'A' || touch.skill === 'B' ? '#' : null;
}

export function planRally(state: MatchState, ctx: SuggestContext, touches: TouchInput[], winner: Side | null = null): PlannedTouch[] {
  const out: PlannedTouch[] = [];
  const rally: Action[] = [];
  touches.forEach((input, i) => {
    const sim: MatchState = { ...state, rally: [...rally], closing: null };
    const sug = state.phase === 'in_play' ? suggestNext(sim, ctx) : null;
    const options = sug ? [sug.primary, ...sug.alternatives] : [];
    const guessSide = input.side ?? null;
    const prevTouch = out[out.length - 1];
    // Contacte de l'altre equip molt poc després d'un atac: bloqueig
    const blocked = !!prevTouch && prevTouch.skill === 'A' && guessSide != null && guessSide !== prevTouch.side && input.t - prevTouch.t < BLOCK_GAP;
    const guessSkill = input.skill ?? (blocked ? 'B' : guessSide ? skillByOrder(rally, guessSide) : null);
    const chosen = options.length ? pickAction(options, guessSide, guessSkill) : null;
    const side: Side = input.side ?? chosen?.side ?? (rally.length ? other(rally[rally.length - 1].side) : state.serving);
    const skill: Skill = input.skill ?? (chosen && chosen.side === side ? chosen.skill : guessSkill ?? 'D');
    // Candidats: els de la proposta del mateix equip i fonament; si no n'hi ha, tots els del camp
    const match = options.find((o) => o.side === side && o.skill === skill) ?? options.find((o) => o.side === side);
    const candidates = match?.candidates.length ? match.candidates : state.phase === 'in_play' ? courtCandidates(state, side) : [];
    const player = input.player ?? candidates[0]?.player ?? null;
    const isLast = i === touches.length - 1;
    const evaluation = input.evaluation ?? (isLast ? closingEvaluation({ side, skill }, winner) : null);
    out.push({
      t: input.t,
      side,
      skill,
      player,
      evaluation,
      candidates,
      proposed: { side: input.side == null, skill: input.skill == null, player: input.player == null, evaluation: input.evaluation == null },
    });
    // Per als tocs següents es fa servir el que hi ha (proposat o triat);
    // una qualificació que falta compta com a neutra
    if (player != null) rally.push({ side, player, skill, evaluation: evaluation ?? '!' });
  });
  return out;
}

// ---------------------------------------------------------------------
// Conversió a esdeveniments del partit, validada amb el motor abans de desar
// ---------------------------------------------------------------------
export type BuildError =
  | { code: 'empty' }
  | { code: 'incomplete'; index: number }
  | { code: 'engine'; index: number; error: Error }
  | { code: 'no_winner' }
  | { code: 'winner_mismatch'; coded: Side; expected: Side };

export interface BuiltRally {
  events: { data: MatchEventData; videoTime: number | null }[];
  winner: Side;
}

export function buildRallyEvents(
  state: MatchState,
  touches: PlannedTouch[],
  winner: Side | null,
): { ok: true; rally: BuiltRally } | { ok: false; error: BuildError } {
  if (!touches.length) return { ok: false, error: { code: 'empty' } };
  const bad = touches.findIndex((t) => t.player == null || t.evaluation == null);
  if (bad >= 0) return { ok: false, error: { code: 'incomplete', index: bad } };
  const events: BuiltRally['events'] = [];
  let s = state;
  let coded: Side | null = null;
  for (let i = 0; i < touches.length; i++) {
    const t = touches[i];
    const data: MatchEventData = { type: 'action', side: t.side, player: t.player!, skill: t.skill, evaluation: t.evaluation! };
    // Un toc que tanca la jugada abans de l'últim només s'admet si és la complementària (S# + R=…)
    if (coded && !(s.closing && isComplementOf(s, data))) return { ok: false, error: { code: 'engine', index: i, error: new Error('rally_closed') } };
    try {
      s = applyEvent(s, data);
    } catch (e) {
      return { ok: false, error: { code: 'engine', index: i, error: e as Error } };
    }
    events.push({ data, videoTime: t.t });
    coded = coded ?? pointWinner(data as Action);
  }
  if (coded) {
    if (winner && winner !== coded) return { ok: false, error: { code: 'winner_mismatch', coded, expected: winner } };
    return { ok: true, rally: { events, winner: coded } };
  }
  // Cap toc decideix el punt: cal saber qui el guanya (l'acta o l'analista)
  if (!winner) return { ok: false, error: { code: 'no_winner' } };
  const last = touches[touches.length - 1];
  events.push({ data: { type: 'point', side: winner }, videoTime: last.t });
  return { ok: true, rally: { events, winner } };
}

function isComplementOf(s: MatchState, data: MatchEventData): boolean {
  try {
    return applyEvent(s, data).notices.includes('complement');
  } catch {
    return false;
  }
}
