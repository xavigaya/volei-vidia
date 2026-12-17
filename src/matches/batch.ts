// Preparació d'un lot d'esdeveniments que es desa com una unitat (p. ex. una
// jugada sencera de la codificació assistida). Es validen tots amb el motor
// abans de tocar res; si algun falla, no se'n prepara cap.
import { applyEvent, type EngineError, type MatchEvent, type MatchEventData, type MatchState } from '../engine/match';

export interface BatchItem {
  data: MatchEventData;
  videoTime: number | null;
}

export type BatchResult =
  | { ok: true; state: MatchState; events: MatchEvent[] }
  | { ok: false; index: number; error: EngineError | Error };

export function prepareBatch(state: MatchState, items: BatchItem[], at: () => string = () => new Date().toISOString()): BatchResult {
  let next = state;
  const events: MatchEvent[] = [];
  for (let i = 0; i < items.length; i++) {
    const ev = items[i].data;
    // Un esdeveniment d'alineació obre el set següent
    const set = ev.type === 'lineup' ? next.currentSet + 1 : next.currentSet;
    try {
      next = applyEvent(next, ev);
    } catch (e) {
      return { ok: false, index: i, error: e as Error };
    }
    const seq = state.lastSeq + 1 + i;
    next.lastSeq = seq;
    events.push({ ...ev, seq, set, videoTime: items[i].videoTime, at: at() } as MatchEvent);
  }
  return { ok: true, state: next, events };
}

// Afegeix esdeveniments a la llista sense repetir cap número (seq): una
// recàrrega que acaba mentre es desa ja pot haver incorporat els de la cua
export function addEvents(list: MatchEvent[], events: MatchEvent[]): MatchEvent[] {
  const have = new Set(list.map((e) => e.seq));
  const fresh = events.filter((e) => !have.has(e.seq));
  if (!fresh.length) return list;
  return [...list, ...fresh].sort((a, b) => a.seq - b.seq);
}
