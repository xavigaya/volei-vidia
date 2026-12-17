import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { EVALUATIONS, SKILLS, type Evaluation, type Skill } from '../engine/actions';
import type { Side } from '../engine/match';
import { playerDisplayName } from '../lib/types';
import { EVAL_KEY } from '../matches/Legend';
import { engineErrorText } from '../matches/LiveScoring';
import type { UseMatch } from '../matches/useMatch';
import { buildRallyEvents, planRally, rallyReadiness, type BuildError, type PlannedTouch, type TouchInput } from './assist';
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
  drafts: MutableRefObject<Map<string, TouchInput[]>>;
  draftKey: string;
  // Tecles: el panell de revisió hi passa cada tecla abans de tractar-la ell
  keys: MutableRefObject<((e: KeyboardEvent) => boolean) | null>;
  onReady: (ready: boolean) => void;
  onSaved: () => void;
}

const DIGIT_WAIT = 700; // ms per escriure un dorsal de dues xifres
const CLIP_BEFORE = 0.8; // segons abans i després del contacte
const CLIP_AFTER = 0.4;
// Tecles alternatives a la fila de dalt (una sola mà): Q W E R T Y = # + ! - / =
const EVAL_ALIASES: Record<string, Evaluation> = { q: '#', w: '+', e: '!', r: '-', t: '/', y: '=' };
const ALIAS_OF: Record<Evaluation, string> = { '#': 'Q', '+': 'W', '!': 'E', '-': 'R', '/': 'T', '=': 'Y' };
const RATES = [0.5, 0.75, 1];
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
  (w.detected?.contacts ?? []).map((c) => ({ t: c.t, side: c.side === 'H' || c.side === 'A' ? c.side : null }));

const isDone = (p: PlannedTouch) => p.player != null && p.evaluation != null;

// Classe d'un botó d'opció: triat i, si és una proposta, amb la vora discontínua
const optionClass = (base: string, on: boolean, proposed: boolean) =>
  [base, on ? 'on' : '', on && proposed ? 'proposed' : ''].filter(Boolean).join(' ');

// Codificació dels tocs d'una jugada revisada. Una tira amb tots els tocs i
// un editor per al toc actiu: jugador (proposat) i qualificació. En desar,
// les accions s'afegeixen al partit com una unitat.
export function RallyCoder(props: Props) {
  const { m, r, rally, canEdit, now, playClip, drafts, draftKey, keys, onReady, onSaved } = props;
  const { t } = useTranslation();
  const match = m.match!;
  const [touches, setTouchesState] = useState<TouchInput[]>(() => drafts.current.get(draftKey) ?? initialTouches(rally));
  const [focus, setFocus] = useState(0);
  const [winnerPick, setWinnerPick] = useState<Side | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autoplay, setAutoplay] = useState(() => readSetting(AUTOPLAY_KEY, (v) => v !== '0', true));
  const [rate, setRate] = useState(() => readSetting(RATE_KEY, (v) => (RATES.includes(Number(v)) ? Number(v) : 0.75), 0.75));
  const digits = useRef('');
  const digitsAt = useRef(0);

  // Cada jugada recupera el seu esborrany (o els contactes detectats)
  useEffect(() => {
    setTouchesState(drafts.current.get(draftKey) ?? initialTouches(rally));
    setFocus(0);
    setWinnerPick(null);
    setSaveError(null);
    digits.current = '';
  }, [draftKey]);

  const setTouches = (f: (list: TouchInput[]) => TouchInput[]) => {
    setSaveError(null);
    setTouchesState((list) => {
      const next = f(list);
      drafts.current.set(draftKey, next);
      return next;
    });
  };

  const state = m.state;
  const ready = rallyReadiness(state, rally);
  const editable = canEdit && m.canCode && ready === 'ready';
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

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of m.players) map.set(`${p.side}${p.shirt_number}`, playerDisplayName(p.players));
    return map;
  }, [m.players]);
  const teamShort = (s: Side) => (s === 'H' ? match.home.short_name || match.home.name : match.away.short_name || match.away.name);

  // --- Navegació i vídeo ----------------------------------------------------
  const clipOf = (tt: number) => playClip(tt - CLIP_BEFORE, tt + CLIP_AFTER, rate);
  const goTo = (i: number, list: { t: number }[] = plan) => {
    if (i < 0 || i >= list.length) return;
    digits.current = '';
    setFocus(i);
    if (autoplay) clipOf(list[i].t);
  };
  const firstTodo = (list: PlannedTouch[], from: number) => {
    for (let k = 1; k <= list.length; k++) {
      const j = (from + k) % list.length;
      if (!isDone(list[j])) return j;
    }
    return -1;
  };

  // --- Edició --------------------------------------------------------------
  const update = (i: number, patch: Partial<TouchInput>) => setTouches((list) => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const setEvaluation = (i: number, ev: Evaluation) => {
    digits.current = '';
    const nextTouches = touches.map((x, j) => (j === i ? { ...x, evaluation: ev } : x));
    setTouches(() => nextTouches);
    // El toc següent sense acabar es busca amb les propostes ja recalculades
    const nextPlan = state && ctx ? planRally(state, ctx, nextTouches, winner) : plan;
    const j = firstTodo(nextPlan, i);
    if (j >= 0 && j !== i) goTo(j, nextPlan);
  };
  const setPlayer = (i: number, player: number | null) => {
    setFocus(i);
    update(i, { player });
  };
  const resetTouch = (i: number) => {
    digits.current = '';
    update(i, { side: initialTouches(rally)[i]?.side ?? null, skill: null, player: null, evaluation: null });
  };
  const removeTouch = (i: number) => {
    digits.current = '';
    setTouches((list) => list.filter((_, j) => j !== i));
    setFocus(Math.max(0, Math.min(i, touches.length - 2)));
  };
  const addTouch = () => {
    if (now == null) return;
    const tt = Math.round(now * 100) / 100;
    if (touches.some((x) => Math.abs(x.t - tt) < 0.05)) return;
    const list = [...touches, { t: tt }].sort((a, b) => a.t - b.t);
    setTouches(() => list);
    digits.current = '';
    setFocus(list.findIndex((x) => x.t === tt));
  };

  async function save() {
    if (!editable || saving || !built) return;
    if (!built.ok) {
      const at = 'index' in built.error ? built.error.index : -1;
      if (at >= 0) goTo(at);
      return;
    }
    setSaving(true);
    try {
      const res = await m.appendMany(built.rally.events);
      if (!res.ok) {
        setSaveError(engineErrorText(t, res.error));
        return;
      }
      drafts.current.delete(draftKey);
      onSaved();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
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
    if (!editable) return false;
    if (saving) return true; // res fins que acabi el desament
    const k = e.key;
    const i = focusIndex;
    const evaluation = (EVALUATIONS as string[]).includes(k) ? (k as Evaluation) : EVAL_ALIASES[k];
    if (k === 'ArrowDown') goTo(Math.min(i + 1, plan.length - 1));
    else if (k === 'ArrowUp') goTo(Math.max(i - 1, 0));
    else if (/^[0-9]$/.test(k) && cur) {
      const at = Date.now();
      digits.current = at - digitsAt.current < DIGIT_WAIT && digits.current.length < 2 ? digits.current + k : k;
      digitsAt.current = at;
      update(i, { player: Number(digits.current) });
    } else if (k === 'Backspace' && cur) {
      digits.current = digits.current.slice(0, -1);
      update(i, { player: digits.current ? Number(digits.current) : null });
    } else if (evaluation && cur) setEvaluation(i, evaluation);
    else if (e.shiftKey && (SKILLS as string[]).includes(k) && cur) update(i, { skill: k as Skill, player: null });
    else if ((k === 'c' || k === 'C') && cur) update(i, { side: cur.side === 'H' ? 'A' : 'H', player: null });
    else if ((k === 'v' || k === 'V') && cur) clipOf(cur.t);
    else if (k === 'Escape' && cur) resetTouch(i);
    else if (k === 'Enter') void save();
    else if (k === 'Delete' && !e.shiftKey && plan.length > 0) removeTouch(i);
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
                className={`rc-step ${i === focusIndex ? 'on' : ''} ${isDone(p) ? 'done' : 'todo'}`}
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
              disabled={!editable}
              onClick={() => update(focusIndex, { side: cur.side === 'H' ? 'A' : 'H', player: null })}
              title={`${t('recognition.coder.switchSide')} (C)`}
            >
              {teamShort(cur.side)}
            </button>
            <select
              className={cur.proposed.skill ? 'proposed' : ''}
              value={cur.skill}
              disabled={!editable}
              aria-label={t('recognition.coder.skill')}
              onChange={(e) => {
                update(focusIndex, { skill: e.target.value as Skill, player: null });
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
                disabled={!editable}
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
                disabled={!editable}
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
              <button className="btn btn-sm" onClick={() => resetTouch(focusIndex)} title="Esc">
                {t('recognition.coder.resetTouch')}
              </button>
              <span className="rc-spacer" />
              <button className="btn btn-sm btn-danger" onClick={() => removeTouch(focusIndex)} title="Supr">
                ✕ {t('recognition.coder.removeTouch')}
              </button>
            </div>
          )}
        </div>
      )}

      {editable && (
        <div className="row wrap rc-foot">
          <button className="btn btn-sm" onClick={addTouch} disabled={now == null} title="N / Insert">
            + {t('recognition.coder.addTouch')}
          </button>
          {!rally.acta?.winner && (
            <span className="row rc-winner">
              <span className="small">{t('recognition.coder.winner')}</span>
              {(['H', 'A'] as Side[]).map((s) => (
                <button key={s} className={`chip-btn ${winnerPick === s ? 'on' : ''}`} onClick={() => setWinnerPick(s)}>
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
                setAutoplay(e.target.checked);
                writeSetting(AUTOPLAY_KEY, e.target.checked ? '1' : '0');
              }}
            />
            {t('recognition.coder.autoplay')}
          </label>
          <select
            value={rate}
            aria-label={t('recognition.coder.speed')}
            onChange={(e) => {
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
