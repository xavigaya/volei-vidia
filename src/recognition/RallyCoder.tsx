import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { EVALUATIONS, SKILLS, type Evaluation, type Skill } from '../engine/actions';
import type { Side } from '../engine/match';
import { playerDisplayName } from '../lib/types';
import { EVAL_KEY } from '../matches/Legend';
import { engineErrorText } from '../matches/LiveScoring';
import type { UseMatch } from '../matches/useMatch';
import { buildRallyEvents, planRally, rallyReadiness, withoutStale, type BuildError, type PlannedTouch, type TouchInput } from './assist';
import type { WorkRally } from './review';
import type { UseRecognition } from './useRecognition';
import { suggestContext } from './useSuggestion';

interface Props {
  m: UseMatch;
  r: UseRecognition;
  rally: WorkRally;
  canEdit: boolean;
  now: number | null;
  // Reprodueix un tros del vídeo i s'atura al final
  playClip: (from: number, to: number, rate: number) => void;
  // Esborranys de cada jugada durant la sessió (no es perden en navegar)
  drafts: MutableRefObject<Map<string, Draft>>;
  draftKey: string;
  // Tecles: el panell de revisió hi passa cada tecla abans de tractar-la ell
  keys: MutableRefObject<((e: KeyboardEvent) => boolean) | null>;
  // El panell hi deixa la funció per cancel·lar la reproducció programada
  cancelClip: MutableRefObject<(() => void) | null>;
  // Hi ha una importació en curs: no es pot desar
  blocked: boolean;
  onReady: (ready: boolean) => void;
  onSaving: (saving: boolean) => void;
  onSaved: () => void;
}

// Esborrany d'una jugada: tocs, guanyador triat i toc actiu
export interface Draft {
  touches: TouchInput[];
  winner: Side | null;
  focus: number;
}

const DIGIT_WAIT = 700; // ms per escriure un dorsal de dues xifres
const CLIP_BEFORE = 0.8; // segons abans i després del contacte
const CLIP_AFTER = 0.4;
// Tecles alternatives a la fila de dalt (una sola mà): Q W E R T Y = # + ! - / =
const EVAL_ALIASES: Record<string, Evaluation> = { q: '#', w: '+', e: '!', r: '-', t: '/', y: '=' };
const ALIAS_OF: Record<Evaluation, string> = { '#': 'Q', '+': 'W', '!': 'E', '-': 'R', '/': 'T', '=': 'Y' };
const RATES = [0.5, 0.75, 1];
const PAIR_GAP = 1.5; // segons màxims entre els dos últims tocs per veure'ls seguits
const AUTOPLAY_KEY = 'svidia.coder.autoplay';
const RATE_KEY = 'svidia.coder.rate';

function readSetting<T>(key: string, parse: (v: string) => T, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : parse(v);
  } catch {
    return fallback;
  }
}
function writeSetting(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* sense emmagatzematge */
  }
}

const initialTouches = (w: WorkRally): TouchInput[] =>
  (w.detected?.contacts ?? []).map((c) => {
    const side = c.side === 'H' || c.side === 'A' ? c.side : null;
    return { t: c.t, side, detectedSide: side };
  });
const emptyDraft = (w: WorkRally): Draft => ({ touches: initialTouches(w), winner: null, focus: 0 });

const isDone = (p: PlannedTouch) => p.player != null && p.evaluation != null;
// A la tira: falta informació, complet amb propostes o revisat per l'analista
const stepState = (p: PlannedTouch) => {
  if (!isDone(p)) return 'todo';
  const proposedPlayer = p.proposed.player && p.confidence !== 'sure';
  return proposedPlayer || p.proposed.evaluation ? 'auto' : 'done';
};

// Classe d'un botó d'opció: triat i, si és una proposta, amb la vora discontínua
const optionClass = (base: string, on: boolean, proposed: boolean) =>
  [base, on ? 'on' : '', on && proposed ? 'proposed' : ''].filter(Boolean).join(' ');

// Codificació dels tocs d'una jugada revisada. Una tira amb tots els tocs i
// un editor per al toc actiu: jugador (proposat) i qualificació. En desar,
// les accions s'afegeixen al partit com una unitat.
export function RallyCoder(props: Props) {
  const { m, r, rally, canEdit, now, playClip, drafts, draftKey, keys, cancelClip, blocked, onReady, onSaving, onSaved } = props;
  const { t } = useTranslation();
  const match = m.match!;
  const draft0 = drafts.current.get(draftKey) ?? emptyDraft(rally);
  const [touches, setTouchesState] = useState<TouchInput[]>(draft0.touches);
  const [focus, setFocusState] = useState(draft0.focus);
  const [winnerPick, setWinnerState] = useState<Side | null>(draft0.winner);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autoplay, setAutoplay] = useState(() => readSetting(AUTOPLAY_KEY, (v) => v !== '0', true));
  const [rate, setRate] = useState(() => readSetting(RATE_KEY, (v) => (RATES.includes(Number(v)) ? Number(v) : 0.75), 0.75));
  const digits = useRef('');
  const digitsAt = useRef(0);
  // Mentre es desa no es pot canviar res (es desaria una altra versió de la jugada)
  const savingRef = useRef(false);
  // Reproducció programada en entrar a la jugada (es cancel·la en moure's)
  const clipTimer = useRef<number | null>(null);
  const cancelClipTimer = () => {
    if (clipTimer.current != null) window.clearTimeout(clipTimer.current);
    clipTimer.current = null;
  };
  cancelClip.current = cancelClipTimer;

  // L'esborrany es conserva en navegar entre jugades durant la sessió
  const remember = (patch: Partial<Draft>) => {
    const old = drafts.current.get(draftKey) ?? emptyDraft(rally);
    drafts.current.set(draftKey, { ...old, ...patch });
  };
  const setTouches = (f: (list: TouchInput[]) => TouchInput[]) => {
    if (savingRef.current) return;
    setSaveError(null);
    setTouchesState((list) => {
      const next = f(list);
      remember({ touches: next });
      return next;
    });
  };
  const setFocus = (i: number) => {
    setFocusState(i);
    remember({ focus: i });
  };
  const setWinnerPick = (w: Side | null) => {
    if (savingRef.current) return;
    setWinnerState(w);
    remember({ winner: w });
  };

  const state = m.state;
  const ready = rallyReadiness(state, rally);
  const editable = canEdit && m.canCode && ready === 'ready';
  // Disponibilitat dels controls: a més, no mentre es desa
  const interactive = editable && !saving && !blocked;
  useEffect(() => onReady(editable), [editable, onReady]);

  const ctx = useMemo(
    () => (state ? suggestContext(state, r.setSystemsList, r.receptionFor) : null),
    [state, r.setSystemsList, r.receptionFor],
  );
  const winner: Side | null = rally.acta?.winner ?? winnerPick;
  const plan = useMemo(
    () => (state && ctx && ready === 'ready' ? planRally(state, ctx, touches, winner) : []),
    [state, ctx, ready, touches, winner],
  );
  const built = useMemo(() => (state && plan.length ? buildRallyEvents(state, plan, winner) : null), [state, plan, winner]);
  const cur = plan[Math.min(focus, plan.length - 1)] ?? null;
  const focusIndex = cur ? Math.min(focus, plan.length - 1) : 0;

  // Cada jugada recupera el seu esborrany (o els contactes detectats) i, si
  // cal, es reprodueix el toc actiu (després que el panell situï el vídeo)
  useEffect(() => {
    const d = drafts.current.get(draftKey) ?? emptyDraft(rally);
    setTouchesState(d.touches);
    setFocusState(d.focus);
    setWinnerState(d.winner);
    setSaveError(null);
    digits.current = '';
    cancelClipTimer();
    const first = d.touches[d.focus];
    if (!autoplay || !editable || !first) return;
    clipTimer.current = window.setTimeout(() => {
      clipTimer.current = null;
      playClip(first.t - CLIP_BEFORE, first.t + CLIP_AFTER, rate);
    }, 300);
    return cancelClipTimer;
  }, [draftKey, editable]);

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of m.players) map.set(`${p.side}${p.shirt_number}`, playerDisplayName(p.players));
    return map;
  }, [m.players]);
  const teamShort = (s: Side) => (s === 'H' ? match.home.short_name || match.home.name : match.away.short_name || match.away.name);

  // --- Navegació i vídeo ----------------------------------------------------
  const clipOf = (tt: number, until = tt) => {
    cancelClipTimer();
    playClip(tt - CLIP_BEFORE, until + CLIP_AFTER, rate);
  };
  // until: final del tros (p. ex. per veure seguits l'atac i el bloqueig)
  const goTo = (i: number, list: { t: number }[] = plan, until?: number) => {
    if (i < 0 || i >= list.length) return;
    cancelClipTimer();
    digits.current = '';
    setFocus(i);
    if (autoplay) clipOf(list[i].t, until);
  };
  const firstTodo = (list: PlannedTouch[], from: number) => {
    for (let k = 1; k <= list.length; k++) {
      const j = (from + k) % list.length;
      if (!isDone(list[j])) return j;
    }
    return -1;
  };

  // --- Edició --------------------------------------------------------------
  // Abans d'editar un toc se n'esborren les tries que ja no valen
  const clean = (x: TouchInput, j: number) => (plan[j] ? withoutStale(x, plan[j]) : x);
  const update = (i: number, patch: Partial<TouchInput>) =>
    setTouches((list) => list.map((x, j) => (j === i ? { ...clean(x, j), ...patch } : x)));
  const setEvaluation = (i: number, ev: Evaluation) => {
    if (savingRef.current) return;
    digits.current = '';
    // Qualificar confirma el jugador proposat (ja no es recalcula)
    // (el del pla, que ja no té en compte un dorsal triat per a una altra acció)
    const player = plan[i]?.player ?? null;
    const chosenFor = { side: plan[i].side, skill: plan[i].skill };
    const nextTouches = touches.map((x, j) => (j === i ? { ...clean(x, j), evaluation: ev, player, chosenFor } : x));
    setTouches(() => nextTouches);
    // El toc següent sense acabar es busca amb les propostes ja recalculades
    const nextPlan = state && ctx ? planRally(state, ctx, nextTouches, winner) : plan;
    // Si ja no en falta cap, es passa als tocs posteriors amb qualificació
    // proposada, perquè l'analista els vegi abans de desar
    let j = firstTodo(nextPlan, i);
    let until: number | undefined;
    if (j < 0) {
      j = nextPlan.findIndex((p, k) => k > i && p.proposed.evaluation);
      // Parella final proposada (atac i bloqueig o defensa): es veuen seguits
      const pair = nextPlan[j + 1];
      if (j >= 0 && pair?.proposed.evaluation && pair.t - nextPlan[j].t < PAIR_GAP) until = pair.t;
    }
    if (j >= 0 && j !== i) goTo(j, nextPlan, until);
  };
  const setPlayer = (i: number, player: number | null) => {
    digits.current = '';
    setFocus(i);
    update(i, { player, chosenFor: { side: plan[i].side, skill: plan[i].skill } });
  };
  const switchSide = (i: number) => {
    digits.current = '';
    // Canvi fet a aquest mateix toc: la qualificació es manté, el jugador no
    update(i, { side: plan[i].side === 'H' ? 'A' : 'H', player: null, chosenFor: null });
  };
  const setSkill = (i: number, skill: Skill) => {
    digits.current = '';
    update(i, { skill, player: null, chosenFor: null });
  };
  const resetTouch = (i: number) => {
    digits.current = '';
    update(i, { side: touches[i]?.detectedSide ?? null, skill: null, player: null, evaluation: null, chosenFor: null });
  };
  const removeTouch = (i: number) => {
    cancelClipTimer();
    digits.current = '';
    setTouches((list) => list.filter((_, j) => j !== i));
    setFocus(Math.max(0, Math.min(i, touches.length - 2)));
  };
  const addTouch = () => {
    if (now == null) return;
    cancelClipTimer();
    const tt = Math.round(now * 100) / 100;
    if (touches.some((x) => Math.abs(x.t - tt) < 0.05)) return;
    const list = [...touches, { t: tt }].sort((a, b) => a.t - b.t);
    setTouches(() => list);
    digits.current = '';
    setFocus(list.findIndex((x) => x.t === tt));
  };

  async function save() {
    if (!editable || saving || savingRef.current || blocked || !built) return;
    if (!built.ok) {
      const at = 'index' in built.error ? built.error.index : -1;
      if (at >= 0) goTo(at);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    onSaving(true);
    let saved = false;
    try {
      const res = await m.appendMany(built.rally.events);
      if (res.ok) saved = true;
      else setSaveError(engineErrorText(t, res.error));
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      savingRef.current = false;
      setSaving(false);
      onSaving(false);
    }
    if (saved) {
      drafts.current.delete(draftKey);
      onSaved();
    }
  }

  function errorText(e: BuildError): string {
    switch (e.code) {
      case 'empty':
        return t('recognition.coder.errors.empty');
      case 'incomplete':
        return t('recognition.coder.errors.incomplete', { n: e.index + 1 });
      case 'double_touch':
        return t('recognition.coder.errors.doubleTouch', { n: e.index + 1 });
      case 'after_point':
        return t('recognition.coder.errors.afterPoint', { n: e.index + 1 });
      case 'engine':
        return `${t('recognition.coder.touch', { n: e.index + 1 })}: ${engineErrorText(t, e.error)}`;
      case 'no_winner':
        return t('recognition.coder.errors.noWinner');
      case 'winner_mismatch':
        return t('recognition.coder.errors.mismatch', { coded: teamShort(e.coded), expected: teamShort(e.expected) });
      case 'points':
        return t('recognition.coder.errors.points');
    }
  }

  // --- Teclat (té prioritat sobre les tecles de la revisió) -------------------
  keys.current = (e: KeyboardEvent) => {
    if (saving || blocked) return true; // res fins que acabi el desament o la importació
    if (!editable) return false;
    const k = e.key;
    const i = focusIndex;
    const evaluation = (EVALUATIONS as string[]).includes(k) ? (k as Evaluation) : EVAL_ALIASES[k];
    if (k === 'ArrowDown') goTo(Math.min(i + 1, plan.length - 1));
    else if (k === 'ArrowUp') goTo(Math.max(i - 1, 0));
    else if (/^[0-9]$/.test(k) && cur) {
      const at = Date.now();
      digits.current = at - digitsAt.current < DIGIT_WAIT && digits.current.length < 2 ? digits.current + k : k;
      digitsAt.current = at;
      update(i, { player: Number(digits.current), chosenFor: { side: cur.side, skill: cur.skill } });
    } else if (k === 'Backspace') {
      // Sempre es consumeix: a la revisió descartaria la jugada
      if (!cur) return true;
      digits.current = digits.current.slice(0, -1);
      update(i, { player: digits.current ? Number(digits.current) : null, chosenFor: { side: cur.side, skill: cur.skill } });
    } else if (evaluation && cur) setEvaluation(i, evaluation);
    else if (e.shiftKey && (SKILLS as string[]).includes(k) && cur) setSkill(i, k as Skill);
    else if ((k === 'c' || k === 'C') && cur) switchSide(i);
    else if ((k === 'v' || k === 'V') && cur) clipOf(cur.t);
    else if (k === 'Escape' && cur) resetTouch(i);
    else if (k === 'Enter') void save();
    else if (k === 'Delete' && !e.shiftKey) {
      // Sense tocs no fa res: descartar la jugada sencera és Maj+Supr
      if (plan.length > 0) removeTouch(i);
    }
    else if (k === 'Insert' || k === 'n' || k === 'N') addTouch();
    else if (k === 'x' || k === 'X') {
      /* a la revisió descarta la jugada: aquí no fa res, per no perdre-la */
    } else return false;
    return true;
  };
  useEffect(
    () => () => {
      keys.current = null;
      onReady(false);
    },
    [keys, onReady],
  );

  if (ready !== 'ready') return <div className="small muted rc-state">{t(`recognition.coder.state.${ready}`)}</div>;
  if (!ctx) return <div className="small muted rc-state">{t('recognition.coder.state.earlier')}</div>;

  const doneCount = plan.filter(isDone).length;
  const impediment = built && !built.ok ? built.error : null;
  const curName = cur?.player != null ? names.get(`${cur.side}${cur.player}`) : undefined;

  return (
    <div className="stack-sm rc">
      <div className="row wrap rc-head">
        <strong>{t('recognition.coder.title')}</strong>
        <span className="small muted">{t('recognition.coder.progress', { done: doneCount, total: plan.length })}</span>
        {!canEdit || !m.canCode ? <span className="badge">{t('recognition.coder.readOnly')}</span> : null}
      </div>

      {plan.length === 0 ? (
        <div className="small muted">{t('recognition.coder.noContacts')}</div>
      ) : (
        <ol className="rc-strip">
          {plan.map((p, i) => (
            <li key={`${p.t}-${i}`}>
              <button
                className={`rc-step ${i === focusIndex ? 'on' : ''} ${stepState(p)}`}
                disabled={saving}
                onClick={() => goTo(i)}
                title={`${t('recognition.coder.touch', { n: i + 1 })} · +${(p.t - rally.start).toFixed(1)} s`}
              >
                <span className="rc-step-n">{i + 1}</span>
                <span className="mono">
                  {p.player ?? '?'} {p.skill}
                  {p.evaluation ?? ''}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}

      {cur && (
        <div className="card stack-sm rc-editor">
          <div className="row wrap rc-editor-head">
            <strong>{t('recognition.coder.touchOf', { n: focusIndex + 1, total: plan.length })}</strong>
            <span className="mono small muted">+{(cur.t - rally.start).toFixed(1)} s</span>
            <button
              className={`chip-btn ${cur.proposed.side ? 'proposed' : ''}`}
              disabled={!interactive}
              onClick={() => switchSide(focusIndex)}
              title={`${t('recognition.coder.switchSide')} (C)`}
            >
              {teamShort(cur.side)}
            </button>
            <select
              className={cur.proposed.skill ? 'proposed' : ''}
              value={cur.skill}
              disabled={!interactive}
              aria-label={t('recognition.coder.skill')}
              onChange={(e) => {
                setSkill(focusIndex, e.target.value as Skill);
                e.target.blur(); // les dreceres tornen a funcionar
              }}
            >
              {SKILLS.map((s) => (
                <option key={s} value={s}>
                  {t(`skills.${s}`)} ({s})
                </option>
              ))}
            </select>
            <span className={`badge rc-conf-${cur.confidence}`}>{t(`recognition.coder.confidence.${cur.confidence}`)}</span>
            <button className="btn btn-sm" onClick={() => clipOf(cur.t)} title="V">
              ↻ {t('recognition.coder.replay')}
            </button>
          </div>

          <div className="rc-players" role="group" aria-label={t('recognition.coder.player')}>
            {cur.candidates.map((c) => (
              <button
                key={c.player}
                className={optionClass('chip-btn rc-player', c.player === cur.player, cur.proposed.player)}
                disabled={!interactive}
                onClick={() => setPlayer(focusIndex, c.player)}
                title={names.get(`${cur.side}${c.player}`) ?? ''}
              >
                <strong>{c.player}</strong>
                {c.label && <span className="small"> {c.label}</span>}
              </button>
            ))}
            <span className="small muted rc-name">{curName ?? (cur.player == null ? t('recognition.coder.pickPlayer') : '')}</span>
          </div>

          <div className="rc-evals" role="group" aria-label={t('recognition.coder.quality')}>
            {EVALUATIONS.map((ev) => (
              <button
                key={ev}
                className={optionClass('chip-btn rc-eval', cur.evaluation === ev, cur.proposed.evaluation)}
                disabled={!interactive}
                onClick={() => setEvaluation(focusIndex, ev)}
                title={t(`evals.${cur.skill}.${EVAL_KEY[ev]}`)}
              >
                <span className="mono rc-eval-sym">{ev}</span>
                <span className="small rc-eval-text">{t(`evals.${cur.skill}.${EVAL_KEY[ev]}`)}</span>
                <kbd className="rc-key">{ALIAS_OF[ev]}</kbd>
              </button>
            ))}
          </div>

          {editable && (
            <div className="row wrap rc-editor-foot">
              <button className="btn btn-sm" disabled={saving} onClick={() => resetTouch(focusIndex)} title="Esc">
                {t('recognition.coder.resetTouch')}
              </button>
              <span className="rc-spacer" />
              <button className="btn btn-sm btn-danger" disabled={saving} onClick={() => removeTouch(focusIndex)} title="Supr">
                ✕ {t('recognition.coder.removeTouch')}
              </button>
            </div>
          )}
        </div>
      )}

      {editable && (
        <div className="row wrap rc-foot">
          <button className="btn btn-sm" onClick={addTouch} disabled={now == null || saving} title="N / Insert">
            + {t('recognition.coder.addTouch')}
          </button>
          {!rally.acta?.winner && (
            <span className="row rc-winner">
              <span className="small">{t('recognition.coder.winner')}</span>
              {(['H', 'A'] as Side[]).map((s) => (
                <button key={s} className={`chip-btn ${winnerPick === s ? 'on' : ''}`} disabled={saving} onClick={() => setWinnerPick(s)}>
                  {teamShort(s)}
                </button>
              ))}
            </span>
          )}
          <label className="check small">
            <input
              type="checkbox"
              checked={autoplay}
              onChange={(e) => {
                cancelClipTimer();
                setAutoplay(e.target.checked);
                writeSetting(AUTOPLAY_KEY, e.target.checked ? '1' : '0');
                e.target.blur();
              }}
            />
            {t('recognition.coder.autoplay')}
          </label>
          <select
            value={rate}
            aria-label={t('recognition.coder.speed')}
            onChange={(e) => {
              cancelClipTimer();
              setRate(Number(e.target.value));
              writeSetting(RATE_KEY, e.target.value);
              e.target.blur();
            }}
          >
            {RATES.map((v) => (
              <option key={v} value={v}>
                {v}×
              </option>
            ))}
          </select>
          <span className="rc-spacer" />
          <button className="btn btn-primary rc-save" disabled={saving} onClick={() => void save()} title="Retorn">
            ✓ {t('recognition.coder.save')}
          </button>
        </div>
      )}
      {impediment && (
        <div className="small warn-text rc-impediment">
          {errorText(impediment)}
          {'index' in impediment && (
            <button className="btn btn-sm" onClick={() => goTo(impediment.index)}>
              {t('recognition.coder.goThere')}
            </button>
          )}
        </div>
      )}
      {saveError && <div className="small warn-text">{t('recognition.coder.errors.saveFailed', { error: saveError })}</div>}
      {editable && <p className="small muted">{t('recognition.coder.keys')}</p>}
    </div>
  );
}
