// =====================================================================
// Codificació assistida d'una jugada revisada (etapa 1.4, segona part)
//
// Cada contacte detectat per vidia-vision es converteix en un toc: equip,
// fonament i jugador proposats per la lògica de joc (suggest.ts), a partir
// de l'estat del partit a l'inici de la jugada i dels tocs anteriors.
// L'analista només ha de confirmar o canviar el jugador i posar-hi la
// qualificació. La qualificació dels últims tocs es proposa amb el
// guanyador del punt de l'acta.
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
  detectedSide?: Side | null; // costat que va detectar l'eina (per recuperar la proposta)
  skill?: Skill | null;
  player?: number | null;
  evaluation?: Evaluation | null;
  // Equip i fonament que tenia el toc quan l'analista va triar jugador o
  // qualificació: si una correcció anterior els canvia, la tria ja no val
  chosenFor?: { side: Side; skill: Skill } | null;
}

// Fiabilitat del jugador proposat:
//  - sure: determinat per la rotació (el servidor);
//  - likely: segons el sistema de joc i de recepció;
//  - unknown: sense sistema de joc no hi ha base per proposar-lo
export type Confidence = 'sure' | 'likely' | 'unknown';

export interface PlannedTouch {
  t: number;
  side: Side;
  skill: Skill;
  player: number | null;
  evaluation: Evaluation | null;
  // Tots els jugadors al camp, els més probables primer
  candidates: Candidate[];
  confidence: Confidence;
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
    // Contacte de l'altre equip: després del servei és recepció; si no, ho
    // decideixen les propostes (bloqueig, defensa…)
    return last.skill === 'S' ? 'R' : null;
  }
  let n = 0;
  for (let i = prev.length - 1; i >= 0 && prev[i].side === side && prev[i].skill !== 'B'; i--) n++;
  if (n === 1) return 'E';
  return n === 2 ? 'A' : null;
}

function pickAction(options: SuggestedAction[], side: Side | null, skill: Skill | null): SuggestedAction {
  const bySide = side ? options.filter((o) => o.side === side) : options;
  const pool = bySide.length ? bySide : options;
  return (skill && pool.find((o) => o.skill === skill)) || pool[0];
}

// Candidats ordenats: els de la proposta i després la resta de jugadors al camp
function allCandidates(state: MatchState, side: Side, first: Candidate[]): Candidate[] {
  const seen = new Set<number>();
  const out: Candidate[] = [];
  const court = state.phase === 'in_play' ? onCourt(state.teams[side]).map((player) => ({ player })) : [];
  for (const c of [...first, ...court]) {
    if (seen.has(c.player)) continue;
    seen.add(c.player);
    out.push(c);
  }
  return out;
}

// Un jugador no pot fer dos tocs seguits del seu equip, tret que el primer sigui un bloqueig
function excludedPlayer(prev: PlannedTouch | undefined, side: Side): number | null {
  if (!prev || prev.side !== side || prev.skill === 'B') return null;
  return prev.player;
}

// Qualificació proposada per a l'últim toc segons qui guanya el punt
export function closingEvaluation(touch: Pick<PlannedTouch, 'side' | 'skill'>, winner: Side | null): Evaluation | null {
  if (!winner) return null;
  if (winner !== touch.side) return '=';
  return touch.skill === 'S' || touch.skill === 'A' || touch.skill === 'B' ? '#' : null;
}

// Parelles finals coherents amb el guanyador: atac bloquejat (A/ + B#) o
// atac guanyador amb error de bloqueig o defensa (A# + B=, D=)
type SideSkill = Pick<PlannedTouch, 'side' | 'skill'>;

function closingPair(prev: SideSkill, last: SideSkill, winner: Side | null): [Evaluation, Evaluation] | null {
  if (!winner || prev.skill !== 'A' || prev.side === last.side) return null;
  if (last.skill === 'B' && winner === last.side) return ['/', '#'];
  if ((last.skill === 'B' || last.skill === 'D') && winner === prev.side) return ['#', '='];
  return null;
}

// Dorsal desconegut durant la simulació: fora del rang dels dorsals vàlids (0-99)
const UNKNOWN_PLAYER = -1;

// Tria feta per a una altra acció (l'equip o el fonament han canviat)
export function staleChoice(input: TouchInput | undefined, planned: { side: Side; skill: Skill }): boolean {
  const f = input?.chosenFor;
  return !!f && (f.side !== planned.side || f.skill !== planned.skill);
}

// Esborrany sense les tries que ja no valen: cal fer-ho abans de cada edició,
// perquè una tria nova no torni vàlida l'altra (p. ex. el dorsal d'abans)
export function withoutStale(input: TouchInput, planned: { side: Side; skill: Skill }): TouchInput {
  if (!staleChoice(input, planned)) return input;
  return { ...input, player: null, evaluation: null, chosenFor: null };
}

export function planRally(state: MatchState, ctx: SuggestContext, touches: TouchInput[], winner: Side | null = null): PlannedTouch[] {
  const out: PlannedTouch[] = [];
  const rally: Action[] = [];
  touches.forEach((input) => {
    const sim: MatchState = { ...state, rally: [...rally], closing: null };
    const sug = state.phase === 'in_play' ? suggestNext(sim, ctx) : null;
    const options = sug ? [sug.primary, ...sug.alternatives] : [];
    const prevTouch = out[out.length - 1];
    const guessSide = input.side ?? null;
    // Contacte de l'altre equip molt poc després d'un atac: bloqueig
    const blocked =
      !!prevTouch && prevTouch.skill === 'A' && guessSide != null && guessSide !== prevTouch.side && input.t - prevTouch.t < BLOCK_GAP;
    const guessSkill = input.skill ?? (blocked ? 'B' : guessSide ? skillByOrder(rally, guessSide) : null);
    const chosen = options.length ? pickAction(options, guessSide, guessSkill) : null;
    const fallbackSide = rally.length ? other(rally[rally.length - 1].side) : state.serving;
    const side: Side = input.side ?? chosen?.side ?? fallbackSide;
    const skill: Skill = input.skill ?? (chosen && chosen.side === side ? chosen.skill : guessSkill ?? 'D');
    // Candidats de la proposta del mateix equip i fonament (si no n'hi ha, cap preferència)
    const match = options.find((o) => o.side === side && o.skill === skill);
    const excluded = excludedPlayer(prevTouch, side);
    const ordered = allCandidates(state, side, match?.candidates ?? []);
    // Qui acaba de tocar passa al final de la llista
    const candidates = [...ordered.filter((c) => c.player !== excluded), ...ordered.filter((c) => c.player === excluded)];
    // Tria feta per a una altra acció (equip o fonament canviats): es torna a demanar
    const stale = staleChoice(input, { side, skill });
    const chosenPlayer = stale ? null : input.player ?? null;
    const chosenEvaluation = stale ? null : input.evaluation ?? null;
    const isServe = skill === 'S' && rally.length === 0;
    const confidence: Confidence = isServe ? 'sure' : match && ctx[side].system ? 'likely' : 'unknown';
    const proposal = confidence === 'unknown' || stale ? null : candidates.find((c) => c.player !== excluded)?.player ?? null;
    const player = chosenPlayer ?? proposal;
    out.push({
      t: input.t,
      side,
      skill,
      player,
      evaluation: chosenEvaluation,
      candidates,
      confidence,
      proposed: {
        side: input.side == null,
        skill: input.skill == null,
        player: chosenPlayer == null,
        evaluation: chosenEvaluation == null,
      },
    });
    // Per als tocs següents es fa servir el que hi ha (proposat o triat). Un
    // jugador o una qualificació que falten no aturen la seqüència de fonaments
    // (la qualificació compta com a neutra)
    rally.push({ side, player: player ?? UNKNOWN_PLAYER, skill, evaluation: chosenEvaluation ?? '!' });
  });
  proposeClosing(out, winner);
  return out;
}

// Qualificacions proposades per als últims tocs (només on l'analista no n'ha posat)
function proposeClosing(out: PlannedTouch[], winner: Side | null) {
  const n = out.length;
  if (!n) return;
  const set = (i: number, ev: Evaluation | null) => {
    if (ev && out[i].proposed.evaluation) out[i].evaluation = ev;
  };
  const pair = n >= 2 ? closingPair(out[n - 2], out[n - 1], winner) : null;
  if (pair) {
    set(n - 2, pair[0]);
    set(n - 1, pair[1]);
  } else {
    set(n - 1, closingEvaluation(out[n - 1], winner));
  }
}

// ---------------------------------------------------------------------
// Conversió a esdeveniments del partit, validada amb el motor abans de desar
// ---------------------------------------------------------------------
export type BuildError =
  | { code: 'empty' }
  | { code: 'incomplete'; index: number }
  | { code: 'double_touch'; index: number }
  | { code: 'after_point'; index: number }
  | { code: 'engine'; index: number; error: Error }
  | { code: 'no_winner' }
  | { code: 'winner_mismatch'; coded: Side; expected: Side }
  | { code: 'points'; index: number };

export interface BuiltRally {
  events: { data: MatchEventData; videoTime: number | null }[];
  winner: Side;
}

const toEvent = (t: PlannedTouch): MatchEventData => ({
  type: 'action',
  side: t.side,
  player: t.player!,
  skill: t.skill,
  evaluation: t.evaluation!,
});

export function buildRallyEvents(
  state: MatchState,
  touches: PlannedTouch[],
  winner: Side | null,
): { ok: true; rally: BuiltRally } | { ok: false; error: BuildError } {
  if (!touches.length) return { ok: false, error: { code: 'empty' } };
  const bad = touches.findIndex((t) => t.player == null || t.evaluation == null);
  if (bad >= 0) return { ok: false, error: { code: 'incomplete', index: bad } };
  const double = touches.findIndex((t, i) => i > 0 && excludedPlayer(touches[i - 1], t.side) === t.player);
  if (double >= 0) return { ok: false, error: { code: 'double_touch', index: double } };

  const events: BuiltRally['events'] = [];
  let s = state;
  let coded: Side | null = null;
  for (let i = 0; i < touches.length; i++) {
    const data = toEvent(touches[i]);
    let next: MatchState;
    try {
      next = applyEvent(s, data);
    } catch (e) {
      return { ok: false, error: { code: 'engine', index: i, error: e as Error } };
    }
    // Un toc després del que tanca la jugada només s'admet si és la complementària (S# + R=…)
    if (coded && !next.notices.includes('complement')) return { ok: false, error: { code: 'after_point', index: i } };
    s = next;
    events.push({ data, videoTime: touches[i].t });
    coded = coded ?? pointWinner(data as Action);
  }
  const last = touches[touches.length - 1];
  if (coded) {
    if (winner && winner !== coded) return { ok: false, error: { code: 'winner_mismatch', coded, expected: winner } };
  } else {
    // Cap toc decideix el punt: cal saber qui el guanya (l'acta o l'analista)
    if (!winner) return { ok: false, error: { code: 'no_winner' } };
    const data: MatchEventData = { type: 'point', side: winner };
    s = applyEvent(s, data);
    events.push({ data, videoTime: last.t });
  }
  const won = coded ?? winner!;
  // La jugada ha de sumar exactament un punt, al guanyador
  const okPoints = s.score[won] === state.score[won] + 1 && s.score[other(won)] === state.score[other(won)];
  if (!okPoints) return { ok: false, error: { code: 'points', index: touches.length - 1 } };
  return { ok: true, rally: { events, winner: won } };
}

// ---------------------------------------------------------------------
// Relació entre la llista de jugades revisades i el partit codificat
// ---------------------------------------------------------------------

// Punts ja codificats d'un set
export function codedPoints(state: MatchState | null, set: number): number {
  if (!state || state.currentSet === 0 || set > state.currentSet) return 0;
  if (set === state.currentSet) return state.score.H + state.score.A;
  const s = state.sets.find((x) => x.number === set);
  return s ? s.home + s.away : 0;
}

// Es pot codificar una jugada ara? Només la que correspon al punt següent del partit.
export type Readiness = 'ready' | 'coded' | 'earlier' | 'open' | 'lineup' | 'setOver' | 'noset';

export function rallyReadiness(state: MatchState | null, rally: { set: number | null; index: number | null }): Readiness {
  if (rally.set == null || rally.index == null) return 'noset';
  if (!state) return 'earlier';
  const done = codedPoints(state, rally.set);
  if (rally.index < done) return 'coded';
  if (state.currentSet > rally.set || state.phase === 'match_over') return 'setOver';
  if (state.currentSet < rally.set) {
    const next = state.phase === 'awaiting_lineup' && state.currentSet === rally.set - 1;
    return next && rally.index === 0 ? 'lineup' : 'earlier';
  }
  if (state.phase !== 'in_play') return 'setOver';
  if (rally.index > done) return 'earlier';
  return state.rally.length > 0 ? 'open' : 'ready';
}
