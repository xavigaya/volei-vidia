"""Anàlisi completa d'un vídeo: àudio, pilota, jugadors, contactes i jugades."""

from __future__ import annotations

import json
import os
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable

import numpy as np

from . import __version__
from .audio import analyze_audio
from .ball import BallDetector, Candidate, ball_path, expected_diameter_fn, link_tracks, mask_players
from .calibration import Calibration, calibration_at, side_of_v
from .contacts import Contact, attribute, fuse, trajectory_breaks
from .media import audio_mono, frames, video_info
from .package import AnalysisPackage
from .players import Tracker, on_court
from .rallies import assign_sets, match_acta, segment


@dataclass
class Options:
    start: float = 0.0
    end: float | None = None
    ball_width: int = 960  # amplada de processament per a la pilota
    players: bool = True
    players_fps: float = 5.0  # deteccions de persones per segon
    device: str | None = None
    debug_video: str | None = None


def _progress(msg: str) -> None:
    print(msg, flush=True)


class CalLookup:
    """Calibració i set per a cada instant (amb la mida del vídeo real)."""

    def __init__(self, pkg: AnalysisPackage, width: int, height: int):
        self.pkg = pkg
        self.cals = [c.scaled(width, height) for c in pkg.calibrations]

    def __call__(self, t: float) -> Calibration:
        return calibration_at(self.cals, t)  # type: ignore[return-value]

    def set_at(self, t: float) -> int | None:
        return self.pkg.set_at(t)


def analyze(pkg: AnalysisPackage, video: str, opts: Options, progress: Callable[[str], None] = _progress, detector=None) -> dict:
    t0 = time.time()
    info = video_info(video)
    end = opts.end if opts.end is not None else info.duration
    progress(f"Vídeo: {info.width}×{info.height}, {info.fps:.2f} fps, {info.duration / 60:.1f} min · analitzant {opts.start:.0f}–{end:.0f} s")
    cal_for = CalLookup(pkg, info.width, info.height)

    # --- Àudio ---------------------------------------------------------------
    progress("Àudio: cops i xiulets…")
    audio, rate = audio_mono(video, start=opts.start, end=end)
    aev = analyze_audio(audio, rate, offset=opts.start)
    progress(f"  {len(aev.onsets)} cops, {len(aev.whistles)} xiulets")

    # --- Vídeo: pilota i jugadors ---------------------------------------------
    scale = opts.ball_width / info.width
    if detector is not None:
        progress(f"Jugadors: detector {getattr(detector, 'device', '')}")
    elif opts.players:
        try:
            from .players import PersonDetector

            detector = PersonDetector(device=opts.device)
            progress(f"Jugadors: detector de persones a {detector.device}")
        except Exception as e:  # noqa: BLE001
            progress(f"  ! Sense detecció de jugadors ({e}). Instal·la PyTorch amb install.ps1 o fes servir --no-players.")
    tracker = Tracker()
    every = max(1, int(round(info.fps / opts.players_fps)))
    ball_dets: dict[int, BallDetector] = {}
    per_frame = []
    writer = None
    if opts.debug_video:
        import cv2

        writer = cv2.VideoWriter(opts.debug_video, cv2.VideoWriter_fourcc(*"mp4v"), info.fps, (info.width // 2 * 2, info.height // 2 * 2))
    k = 0
    last_print = time.time()
    for t, img in frames(video, start=opts.start, end=end):
        cal = cal_for(t)
        key = id(cal)
        if key not in ball_dets:
            ball_dets[key] = BallDetector(expected_diameter_fn(cal, scale))
        small = img if scale == 1 else __import__("cv2").resize(img, (opts.ball_width, int(img.shape[0] * scale)))
        cands = ball_dets[key].push(t, small)
        for c in cands:
            c.x /= scale
            c.y /= scale
            c.size /= scale
        per_frame.append(cands)
        if detector is not None and k % every == 0:
            tracker.update(on_court(detector(img, t), cal))
        if writer is not None:
            _draw_debug(writer, img, cal, cands, tracker)
        k += 1
        if time.time() - last_print > 10:
            last_print = time.time()
            progress(f"  {t:.0f}/{end:.0f} s ({100 * (t - opts.start) / max(end - opts.start, 1):.0f} %)")
    if writer is not None:
        writer.release()

    players = tracker.tracks()
    # Els braços i caps dels jugadors també es mouen: fora els candidats dins el seu cos
    masked = mask_players(per_frame, players) if players else 0
    # Radi de cerca en px del vídeo original (~60 px a l'amplada de processament)
    tracks = link_tracks(per_frame, gate=60.0 / scale)
    path = ball_path(tracks)
    if masked:
        progress(f"  {masked} candidats a pilota descartats per ser dins el cos d'un jugador")
    progress(f"Pilota: {len(tracks)} trajectòries, {len(path)} posicions · jugadors: {len(players)} seguiments")

    # --- Contactes i jugades -------------------------------------------------
    breaks = trajectory_breaks(path)
    contacts = fuse(breaks, aev.onsets)
    def near_for(t: float):
        set_no = pkg.set_at(t)
        return pkg.near_side(set_no, t) if set_no else None

    attribute(contacts, players, path, near_for)
    segs, report = link_rallies(pkg, contacts, aev.whistles, path, cal_for, (opts.start, end), info.duration, progress)
    dur = max(end - opts.start, 1e-6)
    progress(f"Temps de càlcul: {time.time() - t0:.0f} s ({(time.time() - t0) / dur:.1f}× la durada del tram)")

    return {
        "format": "volei-vidia/vision-detections",
        "version": 1,
        "tool": {"name": "vidia-vision", "version": __version__},
        "video": {"name": Path(video).name, "width": info.width, "height": info.height, "fps": info.fps, "duration": info.duration},
        "range": {"start": opts.start, "end": end},
        "audio": {"onsets": [[round(t, 3), round(s, 3)] for t, s in aev.onsets], "whistles": [[round(a, 3), round(b, 3)] for a, b in aev.whistles]},
        "ball": [[round(c.t, 3), round(c.x, 1), round(c.y, 1), round(c.score, 3)] for c in path],
        "players": [
            {
                "id": tr.id,
                "samples": [[round(s.t, 3), round(s.u, 2), round(s.v, 2), *[round(b, 1) for b in s.box], round(s.score, 3)] for s in tr.samples],
            }
            for tr in players
        ],
        "contacts": [{k: (round(v, 3) if isinstance(v, float) else v) for k, v in asdict(c).items()} for c in contacts],
        "rallies": rallies_json(segs),
        "acta": {str(k): v for k, v in report.items()},
        "elapsed": round(time.time() - t0, 1),
    }


def link_rallies(pkg: AnalysisPackage, contacts: list, whistles, path, cal_for, analysed: tuple[float, float], duration: float, progress=_progress):
    """Últim pas de l'anàlisi: agrupa els contactes en jugades, les situa als sets i les lliga amb l'acta.

    Si el paquet porta l'acta però no se sap on comença cada set al vídeo, les jugades es
    conserven sense lligar (abans es descartaven totes) i s'avisa de com arreglar-ho.
    """
    segs = segment(contacts, whistles)
    _above_net(segs, path, cal_for)
    implausible = [s for s in segs if not s.plausible]
    if implausible:
        progress(
            f"  {len(implausible)} candidates sense la pilota per sobre de la xarxa (moviment entre punts)"
            + ("" if pkg.rallies else ": descartades")
        )
    assign_sets(segs, pkg.set_at)

    # Final del vídeo: l'últim set acaba amb el vídeo
    def bounds(n: int):
        st, en = pkg.set_bounds(n)
        return st, (en if en is not None or st is None else duration)

    report = match_acta(segs, pkg.rallies, bounds=bounds, analysed=analysed) if pkg.rallies else {}
    if pkg.rallies and pkg.has_set_times:
        # Amb l'acta i els sets situats: les de fora dels sets (escalfament, pauses) no compten
        segs = [s for s in segs if s.set is not None and not s.dropped]
    else:
        # Sense acta, o sense saber on és cada set: les que passen per sobre de la xarxa, sense lligar
        segs = [s for s in segs if s.plausible and not s.dropped]
    progress(f"Contactes: {len(contacts)} · jugades: {len(segs)}")
    if not pkg.rallies:
        progress("  (El paquet no porta l'acta: sense el nombre de punts, el servidor ni el guanyador de cada jugada.)")
    unlinked = sum(1 for s in segs if s.set is None)
    if pkg.rallies and unlinked:
        progress(
            f"  ! {unlinked} jugades sense set: no se sap on comença cada set al vídeo. Indica-ho a l'app "
            "(Calibració del vídeo → Inici al vídeo) i torna a exportar el paquet, o fes servir --set-starts. "
            "Després, `vidia-vision relink` les torna a lligar en pocs segons, sense tornar a analitzar el vídeo."
        )
    for set_no, r in sorted(report.items()):
        if r.get("partial") and r["missing"] is None and r["kept"] == r["found"] and not any(s.index is not None and s.set == set_no for s in segs):
            progress(f"  Set {set_no}: {r['found']} jugades trobades (el tram no inclou l'inici del set: no es lliguen amb l'acta)")
        elif r.get("partial"):
            progress(f"  Set {set_no}: {r['found']} jugades trobades i lligades amb l'acta des de l'inici del set (tram parcial, l'acta en té {r['expected']})")
        else:
            progress(f"  Set {set_no}: {r['found']} jugades trobades, {r['expected']} segons l'acta" + (f" (en falten {r['missing']})" if r["missing"] else ""))
    return segs, report


def rallies_json(segs) -> list[dict]:
    return [
        {
            "set": s.set,
            "index": s.index,
            "start": round(s.start, 3),
            "end": round(s.end, 3),
            "contacts": s.contacts,
            "whistle": s.whistle,
            "aboveNet": s.above_net,
            "server": s.server,
            "serverPlayer": s.server_player,
            "winner": s.winner,
            "scoreBefore": list(s.score_before) if s.score_before else None,
        }
        for s in segs
    ]


def relink(pkg: AnalysisPackage, det: dict, progress: Callable[[str], None] = _progress) -> dict:
    """Torna a fer l'últim pas a partir d'unes deteccions ja calculades i d'un paquet (p. ex. amb
    l'inici dels sets o l'acta que faltaven). No cal el vídeo: tarda segons en lloc d'hores."""
    if det.get("format") != "volei-vidia/vision-detections":
        raise ValueError("no és un fitxer de deteccions de vidia-vision")
    t0 = time.time()
    video = det.get("video") or {}
    rng = det.get("range") or {}
    duration = float(video.get("duration") or rng.get("end") or 0.0)
    analysed = (float(rng.get("start") or 0.0), float(rng.get("end") or duration))
    cal_for = CalLookup(pkg, int(video.get("width") or 1280), int(video.get("height") or 720))
    fields = {f for f in Contact.__dataclass_fields__}
    contacts = [Contact(**{k: v for k, v in c.items() if k in fields}) for c in det.get("contacts", [])]
    # Equip de cada contacte amb el costat de la càmera del seu set; fora dels sets, costat de la
    # càmera, com fa l'anàlisi (contacts.attribute)
    for c in contacts:
        if c.v is None:
            continue
        set_no = pkg.set_at(c.t)
        if set_no:
            c.side = side_of_v(c.v, pkg.near_side(set_no, c.t))
        else:
            c.side = "near" if c.v < 9 else "far"
    path = [Candidate(float(b[0]), float(b[1]), float(b[2]), 0.0, float(b[3])) for b in det.get("ball", [])]
    whistles = [(float(a), float(b)) for a, b in (det.get("audio") or {}).get("whistles", [])]
    segs, report = link_rallies(pkg, contacts, whistles, path, cal_for, analysed, duration, progress)
    out = dict(det)
    out["tool"] = {"name": "vidia-vision", "version": __version__}
    out["contacts"] = [{k: (round(v, 3) if isinstance(v, float) else v) for k, v in asdict(c).items()} for c in contacts]
    out["rallies"] = rallies_json(segs)
    out["acta"] = {str(k): v for k, v in report.items()}
    out["elapsed"] = round(float(det.get("elapsed") or 0.0) + time.time() - t0, 1)
    return out


def _above_net(segs, path, cal_for, margin_px: float = 8.0) -> None:
    """Compta, per a cada jugada, les posicions de la pilota per sobre de la cinta de la xarxa."""
    if not path:
        return
    ts = np.array([c.t for c in path])
    for s in segs:
        cal = cal_for(s.start)
        if cal is None or cal.camera is None:
            continue
        a, b = cal.court_to_image(np.array([[0.0, 9.0], [9.0, 9.0]]), z=cal.net_height)
        i0, i1 = np.searchsorted(ts, s.start - 0.5), np.searchsorted(ts, s.end + 0.5)
        n = 0
        for c in path[i0:i1]:
            if not (min(a[0], b[0]) <= c.x <= max(a[0], b[0])):
                continue
            y_net = a[1] + (b[1] - a[1]) * (c.x - a[0]) / ((b[0] - a[0]) or 1.0)
            if c.y < y_net - margin_px:
                n += 1
        s.above_net = n


def _draw_debug(writer, img: np.ndarray, cal: Calibration, cands, tracker: Tracker) -> None:
    import cv2

    out = img.copy()
    # Pista projectada
    if cal.ground is not None:
        for a, b in [((0, 0), (9, 0)), ((9, 0), (9, 18)), ((9, 18), (0, 18)), ((0, 18), (0, 0)), ((0, 6), (9, 6)), ((0, 12), (9, 12)), ((0, 9), (9, 9))]:
            p = cal.court_to_image(np.array([a, b], float)).astype(int)
            cv2.line(out, tuple(p[0]), tuple(p[1]), (80, 220, 120), 2)
    for tr in tracker.active:
        s = tr.last
        x1, y1, x2, y2 = map(int, s.box)
        color = (255, 160, 40) if s.v < 9 else (60, 60, 255)
        cv2.rectangle(out, (x1, y1), (x2, y2), color, 2)
        cv2.putText(out, str(tr.id), (x1, y1 - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)
    for c in cands[:3]:
        cv2.circle(out, (int(c.x), int(c.y)), max(4, int(c.size)), (0, 255, 255), 2)
    h, w = out.shape[:2]
    writer.write(out[: h // 2 * 2, : w // 2 * 2])


def save(result: dict, path: str) -> None:
    """Desa els resultats sense perdre el fitxer anterior si l'escriptura falla a mig camí:
    s'escriu un fitxer temporal al mateix directori i després substitueix l'original."""
    dest = Path(path)
    # Nom temporal únic: no trepitja cap fitxer existent ni una altra execució simultània
    fd, name = tempfile.mkstemp(prefix=dest.name + ".", suffix=".tmp", dir=dest.parent)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(result, ensure_ascii=False, indent=1))
        os.replace(tmp, dest)
    finally:
        tmp.unlink(missing_ok=True)
