import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { EVALUATIONS, SKILLS, type Evaluation, type Skill } from '../engine/actions';
import type { Side } from '../engine/match';
import { playerDisplayName } from '../lib/types';
import { EVAL_KEY } from '../matches/Legend';
import { engineErrorText } from '../matches/LiveScoring';
import type { UseMatch } from '../matches/useMatch';
import type { PlayerHandle } from '../video/VideoPlayer';
import { buildRallyEvents, planRally, type BuildError, type TouchInput } from './assist';
import type { WorkRally } from './review';
import type { UseRecognition } from './useRecognition';
import { suggestContext } from './useSuggestion';

interface Props {
  m: UseMatch;
  r: UseRecognition;
  rally: WorkRally;
  player: MutableRefObject<PlayerHandle | null>;
  now: number | null;
  // Tecles: el panell de revisió hi passa cada tecla abans de tractar-la ell
  keys: MutableRefObject<((e: KeyboardEvent) => boolean) | null>;
  onSaved: () => void;
}

const DIGIT_WAIT = 700; // ms per escriure un dorsal de dues xifres

// Estat de la jugada respecte del partit codificat
type Readiness = 'ready' | 'coded' | 'earlier' | 'lineup';

function readiness(m: UseMatch, w: WorkRally): Readiness {
  const s = m.state;
  if (!s || w.set == null || w.index == null) return 'earlier';
  const played = s.score.H + s.score.A;
  if (s.currentSet > w.set || (s.currentSet === w.set && played > w.index)) return 'coded';
  if (s.phase === 'match_over') return 'coded';
  if (s.currentSet < w.set) return s.phase === 'awaiting_lineup' && s.currentSet === w.set - 1 && w.index === 0 ? 'lineup' : 'earlier';
  if (s.phase !== 'in_play' || played < w.index || s.rally.length > 0) return 'earlier';
  return 'ready';
}

const initialTouches = (w: WorkRally): TouchInput[] =>
  (w.detected?.contacts ?? []).map((c) => ({ t: c.t, side: c.side === 'H' || c.side === 'A' ? c.side : null }));

// Codificació dels tocs d'una jugada revisada: per a cada toc, el jugador
// (proposat) i la qualificació. En desar, es creen les accions del partit.
export function RallyCoder({ m, r, rally, player, now, keys, onSaved }: Props) {
  const { t } = useTranslation();
  const match = m.match!;
  const [touches, setTouches] = useState<TouchInput[]>(() => initialTouches(rally));
  const [focus, setFocus] = useState(0);
  const [winnerPick, setWinnerPick] = useState<Side | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const digits = useRef<{ text: string; at: number }>({ text: '', at: 0 });

  // Cada jugada comença amb els seus contactes
  useEffect(() => {
    setTouches(initialTouches(rally));
    setFocus(0);
    setWinnerPick(null);
    setError(null);
  }, [rally.key]);

  const state = m.state;
  const ready = readiness(m, rally);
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

  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of m.players) map.set(`${p.side}${p.shirt_number}`, playerDisplayName(p.players));
    return map;
  }, [m.players]);
  const teamShort = (s: Side) => (s === 'H' ? match.home.short_name || match.home.name : match.away.short_name || match.away.name);

  const update = (i: number, patch: Partial<TouchInput>) => {
    setError(null);
    setTouches((list) => list.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  };
  const seekTo = (i: number) => {
    const tt = plan[i]?.t ?? touches[i]?.t;
    if (tt == null || !player.current) return;
    player.current.pause();
    player.current.seek(tt - 0.6);
  };
  const focusTouch = (i: number) => {
    if (i < 0 || i >= touches.length) return;
    setFocus(i);
    seekTo(i);
  };
  const nextIncomplete = (from: number, list = plan) => {
    for (let k = 1; k <= list.length; k++) {
      const j = (from + k) % list.length;
      if (list[j].player == null || list[j].evaluation == null) return j;
    }
    return -1;
  };
  const setEvaluation = (i: number, ev: Evaluation) => {
    update(i, { evaluation: ev });
    // Passa al toc següent sense qualificar
    const after = plan.map((p, j) => (j === i ? { ...p, evaluation: ev } : p));
    const j = nextIncomplete(i, after);
    if (j >= 0) focusTouch(j);
  };
  const removeTouch = (i: number) => {
    setTouches((list) => list.filter((_, j) => j !== i));
    setFocus((f) => Math.max(0, Math.min(f, touches.length - 2)));
  };
  const addTouch = () => {
    if (now == null) return;
    const tt = Math.round(now * 100) / 100;
    const list = [...touches, { t: tt }].sort((a, b) => a.t - b.t);
    setTouches(list);
    setFocus(list.findIndex((x) => x.t === tt));
  };

  async function save() {
    if (!built) return;
    if (!built.ok) {
      setError(errorText(built.error));
      if (built.error.code === 'incomplete' || built.error.code === 'engine') focusTouch(built.error.index);
      return;
    }
    setSaving(true);
    for (const ev of built.rally.events) {
      const res = await m.append(ev.data, ev.videoTime);
      if (!res.ok) {
        setSaving(false);
        setError(engineErrorText(t, res.error));
        return;
      }
    }
    setSaving(false);
    onSaved();
  }

  function errorText(e: BuildError): string {
    switch (e.code) {
      case 'empty':
        return t('recognition.coder.errors.empty');
      case 'incomplete':
        return t('recognition.coder.errors.incomplete', { n: e.index + 1 });
      case 'engine':
        return `${t('recognition.coder.touch', { n: e.index + 1 })}: ${engineErrorText(t, e.error)}`;
      case 'no_winner':
        return t('recognition.coder.errors.noWinner');
      case 'winner_mismatch':
        return t('recognition.coder.errors.mismatch', { coded: teamShort(e.coded), expected: teamShort(e.expected) });
    }
  }

  // Tecles del codificador (tenen prioritat sobre les de la revisió)
  keys.current = (e: KeyboardEvent) => {
    if (ready !== 'ready' || !m.canCode || saving) return false;
    const k = e.key;
    if (k === 'ArrowDown') focusTouch(Math.min(focus + 1, touches.length - 1));
    else if (k === 'ArrowUp') focusTouch(Math.max(focus - 1, 0));
    else if (/^[0-9]$/.test(k) && plan[focus]) {
      const d = digits.current;
      const nowMs = Date.now();
      d.text = nowMs - d.at < DIGIT_WAIT && d.text.length < 2 ? d.text + k : k;
      d.at = nowMs;
      update(focus, { player: Number(d.text) });
    } else if ((EVALUATIONS as string[]).includes(k) && plan[focus]) setEvaluation(focus, k as Evaluation);
    else if (k === 'Enter') void save();
    else if (k === 'Delete' && touches.length > 0) removeTouch(focus);
    else if (k === 't' || k === 'T') addTouch();
    else return false;
    return true;
  };
  useEffect(
    () => () => {
      keys.current = null;
    },
    [keys],
  );

  if (!rally.detected && touches.length === 0 && ready === 'ready') {
    return (
      <div className="small muted">
        {t('recognition.coder.noContacts')}{' '}
        {m.canCode && (
          <button className="btn btn-sm" onClick={addTouch}>
            + {t('recognition.coder.addTouch')}
          </button>
        )}
      </div>
    );
  }
  if (ready !== 'ready') return <div className="small muted rc-state">{t(`recognition.coder.state.${ready}`)}</div>;
  if (!ctx) return <div className="small muted">{t('recognition.coder.state.earlier')}</div>;

  return (
    <div className="stack-sm rc">
      <div className="row wrap rc-head">
        <strong>{t('recognition.coder.title')}</strong>
        <span className="small muted">{t('recognition.coder.help')}</span>
      </div>
      <ol className="rc-list">
        {plan.map((p, i) => {
          const name = p.player != null ? names.get(`${p.side}${p.player}`) : undefined;
          const other = p.player != null && !p.candidates.slice(0, 4).some((c) => c.player === p.player);
          return (
            <li key={`${p.t}-${i}`} className={`rc-touch ${i === focus ? 'on' : ''} ${p.player == null || p.evaluation == null ? 'todo' : ''}`} onClick={() => setFocus(i)}>
              <button className="rc-time mono small" onClick={() => focusTouch(i)} title={t('recognition.coder.seek')}>
                {i + 1} · +{(p.t - rally.start).toFixed(1)}
              </button>
              <button
                className={`chip-btn rc-side ${p.proposed.side ? 'proposed' : ''}`}
                onClick={() => update(i, { side: p.side === 'H' ? 'A' : 'H', player: null })}
                title={t('recognition.coder.switchSide')}
              >
                {teamShort(p.side)}
              </button>
              <select
                className={`rc-skill ${p.proposed.skill ? 'proposed' : ''}`}
                value={p.skill}
                onChange={(e) => update(i, { skill: e.target.value as Skill, player: null })}
                aria-label={t('recognition.coder.skill')}
              >
                {SKILLS.map((s) => (
                  <option key={s} value={s}>
                    {t(`skills.${s}`)}
                  </option>
                ))}
              </select>
              <div className="rc-players" role="group" aria-label={t('recognition.coder.player')}>
                {p.candidates.slice(0, 4).map((c) => (
                  <button
                    key={c.player}
                    className={`chip-btn ${c.player === p.player ? 'on' : ''} ${c.player === p.player && p.proposed.player ? 'proposed' : ''}`}
                    onClick={() => update(i, { player: c.player })}
                    title={names.get(`${p.side}${c.player}`) ?? ''}
                  >
                    <strong>{c.player}</strong>
                    {c.label && <span className="small muted"> {c.label}</span>}
                  </button>
                ))}
                {other && (
                  <span className="chip-btn on" title={name}>
                    <strong>{p.player}</strong>
                  </span>
                )}
                <span className="small muted rc-name">{name ?? ''}</span>
              </div>
              <div className="rc-evals" role="group" aria-label={t('recognition.coder.quality')}>
                {EVALUATIONS.map((ev) => (
                  <button
                    key={ev}
                    className={`chip-btn mono ${p.evaluation === ev ? 'on' : ''} ${p.evaluation === ev && p.proposed.evaluation ? 'proposed' : ''}`}
                    onClick={() => setEvaluation(i, ev)}
                    title={t(`evals.${p.skill}.${EVAL_KEY[ev]}`)}
                  >
                    {ev}
                  </button>
                ))}
              </div>
              <button className="btn btn-sm rc-remove" onClick={() => removeTouch(i)} title={t('recognition.coder.removeTouch')} aria-label={t('recognition.coder.removeTouch')}>
                ✕
              </button>
            </li>
          );
        })}
      </ol>
      <div className="row wrap rc-foot">
        <button className="btn btn-sm" onClick={addTouch} title="T">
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
        <button className="btn btn-sm btn-primary" disabled={saving || !built?.ok} onClick={() => void save()} title="Retorn">
          ✓ {t('recognition.coder.save')}
        </button>
        {built && !built.ok && built.error.code !== 'incomplete' && <span className="small warn-text">{errorText(built.error)}</span>}
        {error && <span className="small warn-text">{error}</span>}
      </div>
      <p className="small muted">{t('recognition.coder.keys')}</p>
    </div>
  );
}
