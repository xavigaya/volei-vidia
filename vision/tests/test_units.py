import json

import numpy as np
import pytest

from synth import H, W, calibration, calibration_json, camera
from vidia_vision.audio import detect_onsets, detect_whistles
from vidia_vision.ball import Candidate, ball_path, link_tracks
from vidia_vision.calibration import camera_to_app, project, side_of_v
from vidia_vision.contacts import fuse, trajectory_breaks
from vidia_vision.package import Rally, load_package
from vidia_vision.rallies import match_acta, segment

P = camera()


def test_calibration_recovers_camera():
    cal = calibration(P)
    assert cal.rmse is not None and cal.rmse < 0.01
    x, y = project(P, np.array([[3.2, 7.4, 0]]))[0]
    u, v = cal.image_to_court(np.array([[x, y]]))[0]
    assert abs(u - 3.2) < 1e-3 and abs(v - 7.4) < 1e-3
    a = project(P, np.array([[6, 12, 3]]))[0]
    b = cal.court_to_image(np.array([[6, 12]]), z=3)[0]
    assert np.hypot(*(a - b)) < 0.05


def test_calibration_scaled_to_another_resolution():
    cal = calibration(P).scaled(W * 2, H * 2)
    x, y = project(P, np.array([[4.5, 3.0, 0]]))[0]
    u, v = cal.image_to_court(np.array([[x * 2, y * 2]]))[0]
    assert abs(u - 4.5) < 1e-3 and abs(v - 3.0) < 1e-3


def test_app_coordinates_match_the_app():
    # Mateixos casos que src/recognition/calibration.test.ts
    assert camera_to_app(0.5, 1, "H") == (1, 0.5)
    assert camera_to_app(2, 13, "A") == (5, 7)
    assert side_of_v(3, "A") == "A" and side_of_v(12, "A") == "H"


def test_audio_onsets_and_whistle():
    rate = 22050
    rng = np.random.default_rng(0)
    x = rng.normal(0, 0.01, rate * 10).astype(np.float32)
    hits = [1.0, 2.3, 2.9, 5.5, 7.25]
    for t in hits:
        i = int(t * rate)
        k = np.arange(int(0.03 * rate))
        x[i : i + len(k)] += 0.6 * np.exp(-k / (0.004 * rate)) * rng.normal(0, 1, len(k))
    k = np.arange(int(0.6 * rate))
    x[int(3.8 * rate) : int(3.8 * rate) + len(k)] += 0.3 * np.sin(2 * np.pi * 3200 * k / rate)
    on = [t for t, _ in detect_onsets(x, rate)]
    for t in hits:
        assert min(abs(o - t) for o in on) < 0.03, (t, on)
    wh = detect_whistles(x, rate)
    assert len(wh) == 1 and abs(wh[0][0] - 3.8) < 0.1 and wh[0][1] - wh[0][0] > 0.4


def _flight(t0, p0, v0, n, g=900.0):
    return [Candidate(t0 + i / 30, p0[0] + v0[0] * i / 30, p0[1] + v0[1] * i / 30 + 0.5 * g * (i / 30) ** 2, 8, 0.9) for i in range(n)]


def test_ball_linking_and_contact_breaks():
    # Pilota que puja i, al segon 1, canvia de direcció de cop (contacte)
    a = _flight(0.0, (200, 600), (300, -700), 31)  # fins a t = 1,0 s
    last = a[-1]
    b = _flight(1.0, (last.x, last.y), (-400, -500), 30)[1:]
    per_frame = [[c] for c in a + b]
    # Soroll: una taca aïllada
    per_frame[10].append(Candidate(per_frame[10][0].t, 900, 100, 8, 0.4))
    tracks = link_tracks(per_frame, gate=120)
    path = ball_path(tracks)
    assert len(path) >= 55
    br = trajectory_breaks(path)
    assert any(abs(t - 1.0) < 0.05 for t, *_ in br)
    # L'àpex de la paràbola no compta com a contacte
    assert not any(0.3 < t < 0.9 for t, *_ in br)


def test_fuse_and_segment_and_acta():
    breaks = [(10.0, 100, 100, 0.8), (11.2, 120, 90, 0.6), (12.0, 300, 200, 0.7), (30.0, 100, 100, 0.9), (31.0, 100, 100, 0.5)]
    onsets = [(10.03, 0.9), (12.05, 0.8), (20.0, 0.9), (30.02, 1.0)]
    contacts = fuse(breaks, onsets)
    assert sum(c.audio and c.visual for c in contacts) == 3
    assert any(not c.visual for c in contacts)  # cop sense pilota visible (segon 20)
    segs = segment(contacts, whistles=[(8.0, 8.5), (28.0, 28.6)])
    assert len(segs) == 2 and segs[0].whistle and segs[1].whistle
    for s in segs:
        s.set = 1
    acta = {1: [Rally(1, 0, "A", 13, "H", (0, 0), (1, 0)), Rally(1, 1, "H", 2, "H", (1, 0), (2, 0))]}
    rep = match_acta(segs, acta)
    assert rep[1]["expected"] == 2 and rep[1]["missing"] == 0
    assert segs[0].server == "A" and segs[0].server_player == 13 and segs[1].winner == "H"


def test_load_package_formats(tmp_path):
    cal = calibration_json(P)
    f = tmp_path / "cal.json"
    f.write_text(json.dumps({"format": "volei-vidia/calibration", "version": 1, "calibrations": [cal]}))
    pkg = load_package(f)
    assert pkg.calibrations[0].camera is not None
    g = tmp_path / "pkg.json"
    g.write_text(
        json.dumps(
            {
                "format": "volei-vidia/analysis-package",
                "version": 1,
                "calibrations": [cal],
                "events": [{"seq": 1, "set": 1, "type": "lineup", "videoTime": 5.0}, {"seq": 40, "set": 2, "type": "lineup", "videoTime": 1500.0}],
                "rallies": {"1": [{"index": 0, "server": "A", "serverPlayer": 13, "winner": "H", "before": {"h": 0, "a": 0}, "after": {"h": 1, "a": 0}}]},
            }
        )
    )
    pkg = load_package(g)
    assert pkg.set_at(100) == 1 and pkg.set_at(2000) == 2 and pkg.set_at(1) is None
    assert pkg.near_side(2, 2000) == "A"
    assert pkg.rallies[1][0].server_player == 13


def test_segment_splits_at_whistle_and_caps_length():
    from vidia_vision.contacts import Contact

    # Contactes seguits cada 2 s durant 30 s, amb un xiulet al segon 13,0: dues jugades
    cs = [Contact(10 + 2 * k, 100, 100, 0.9, True, True) for k in range(16)]
    segs = segment(cs, whistles=[(13.0, 13.5)])
    assert [(s.start, s.end) for s in segs] == [(10, 12), (14, 40)]
    # Sense xiulets, una cadena de 90 s es parteix (cap jugada no dura tant)
    cs = [Contact(k * 1.5 + (5 if k > 30 else 0), 100, 100, 0.9, True, True) for k in range(60)]
    segs = segment(cs, whistles=[], gap=6)
    assert len(segs) >= 2 and all(s.end - s.start <= 40 for s in segs)


def test_match_acta_needs_set_start_in_range():
    from vidia_vision.contacts import Contact

    acta = {1: [Rally(1, i, "H", 7, "H", (i, 0), (i + 1, 0)) for i in range(4)], 2: [Rally(2, 0, "A", 3, "A", (0, 0), (0, 1))]}

    def segs_at(times):
        out = segment([Contact(t + d, 1, 1, 0.9, True, True) for t in times for d in (0, 1)], whistles=[])
        for s in out:
            s.set = 1 if s.start < 100 else 2
        return out

    bounds = lambda n: {1: (10.0, 100.0), 2: (100.0, 300.0)}[n]
    # Tram que comença a mig set: no es lliguen
    segs = segs_at([40, 60])
    rep = match_acta(segs, acta, bounds=bounds, analysed=(30, 90))
    assert rep[1]["partial"] and rep[1]["missing"] is None and all(s.index is None for s in segs)
    # Tram que inclou l'inici del set: la primera jugada és el primer punt
    segs = segs_at([12, 40, 60])
    rep = match_acta(segs, acta, bounds=bounds, analysed=(0, 70))
    assert [s.index for s in segs] == [0, 1, 2] and rep[1]["partial"] and rep[1]["missing"] is None
    # Set sencer
    segs = segs_at([12, 40, 60])
    rep = match_acta(segs, acta, bounds=bounds, analysed=(0, 99))
    assert rep[1]["missing"] == 1 and 2 not in rep


def test_cli_set_starts_and_lineup_times(tmp_path):
    pkg = {
        "format": "volei-vidia/analysis-package", "version": 1,
        "calibrations": [calibration_json(P)],
        "events": [{"seq": 1, "set": 1, "type": "lineup", "videoTime": 0}, {"seq": 2, "set": 2, "type": "lineup", "videoTime": 1800}],
    }
    f = tmp_path / "p.json"
    f.write_text(json.dumps(pkg))
    p = load_package(f)
    assert p.set_starts == {1: 0.0, 2: 1800.0}
    pkg["calibrations"][0]["setStarts"] = {"1": 75, "2": 1810}
    f.write_text(json.dumps(pkg))
    p = load_package(f)
    assert p.set_starts == {1: 75.0, 2: 1810.0} and p.set_at(100) == 1 and p.set_at(2000) == 2 and p.set_at(10) is None


def test_above_net_marks_rallies_without_ball_over_the_net():
    from vidia_vision.ball import Candidate
    from vidia_vision.pipeline import _above_net
    from vidia_vision.rallies import Segment

    cal = calibration(P)
    over = cal.court_to_image(np.array([[4.5, 9.0]]), z=4.0)[0]  # pilota a 4 m sobre la xarxa
    low = cal.court_to_image(np.array([[4.5, 1.0]]), z=0.5)[0]  # pilota botant prop del fons
    path = [Candidate(10 + k / 30, *over, 8, 0.9) for k in range(5)] + [Candidate(30 + k / 30, *low, 8, 0.9) for k in range(5)]
    segs = [Segment(9.8, 11.0, [0, 1]), Segment(29.8, 31.0, [2, 3])]
    _above_net(segs, path, lambda t: cal)
    assert segs[0].above_net == 5 and segs[0].plausible
    assert segs[1].above_net == 0 and not segs[1].plausible


def _detections_and_package(tmp_path, set_starts=None, acta=None):
    """Deteccions d'una anàlisi feta amb l'acta però sense saber on comença cada set."""
    from vidia_vision.ball import Candidate  # noqa: F401

    cal = calibration(P)
    over = cal.court_to_image(np.array([[4.5, 9.0]]), z=4.0)[0]
    times = [20.0, 60.0, 100.0]  # tres jugades, amb la pilota per sobre de la xarxa
    contacts = []
    for t in times:
        # Servei des del fons proper i recepció al camp llunyà
        contacts.append({"t": t, "x": 100.0, "y": 100.0, "score": 0.9, "audio": True, "visual": True, "track": 1, "side": "near", "u": 4.0, "v": 1.0})
        contacts.append({"t": t + 1.2, "x": 120.0, "y": 90.0, "score": 0.9, "audio": True, "visual": True, "track": 2, "side": "far", "u": 4.0, "v": 15.0})
    ball = [[t + k / 30, float(over[0]), float(over[1]), 0.9] for t in times for k in range(5)]
    det = {
        "format": "volei-vidia/vision-detections", "version": 1,
        "tool": {"name": "vidia-vision", "version": "0"},
        "video": {"name": "v.mp4", "width": W, "height": H, "fps": 30, "duration": 200.0},
        "range": {"start": 0.0, "end": 200.0},
        "audio": {"onsets": [], "whistles": [[t - 3, t - 2.5] for t in times]},
        "ball": ball, "players": [], "contacts": contacts, "rallies": [], "acta": {}, "elapsed": 100.0,
    }
    point = lambda i: {"index": i, "server": "H", "serverPlayer": 7, "winner": "H", "before": {"h": i, "a": 0}, "after": {"h": i + 1, "a": 0}}
    cal_json = calibration_json(P)
    if set_starts:
        cal_json["setStarts"] = set_starts
    pkg = {
        "format": "volei-vidia/analysis-package", "version": 1,
        "calibrations": [cal_json],
        "rallies": acta if acta is not None else {"1": [point(i) for i in range(3)]},
    }
    f = tmp_path / "p.json"
    f.write_text(json.dumps(pkg))
    return det, load_package(f)


def test_without_set_starts_rallies_are_kept_unlinked(tmp_path):
    from vidia_vision.pipeline import relink

    det, pkg = _detections_and_package(tmp_path)
    out = relink(pkg, det, progress=lambda m: None)
    # Abans es descartaven totes; ara es conserven, sense set ni punt de l'acta
    assert len(out["rallies"]) == 3
    assert all(r["set"] is None and r["index"] is None for r in out["rallies"])


def test_relink_with_set_starts_links_the_acta(tmp_path):
    from vidia_vision.pipeline import relink

    det, pkg = _detections_and_package(tmp_path, set_starts={"1": 10})
    msgs = []
    out = relink(pkg, det, progress=msgs.append)
    assert [(r["set"], r["index"], r["server"], r["winner"]) for r in out["rallies"]] == [(1, i, "H", "H") for i in range(3)]
    # L'equip de cada contacte es calcula amb el costat de la càmera del set (local a prop)
    assert [c["side"] for c in out["contacts"][:2]] == ["H", "A"]
    assert out["ball"] == det["ball"] and out["contacts"] != det["contacts"]


def test_with_set_starts_rallies_before_the_first_set_are_discarded(tmp_path):
    from vidia_vision.pipeline import relink

    # Primer set al segon 150: les tres jugades són escalfament i no compten (com abans)
    det, pkg = _detections_and_package(tmp_path, set_starts={"1": 150})
    out = relink(pkg, det, progress=lambda m: None)
    assert out["rallies"] == []


def test_rallies_discarded_by_the_acta_are_not_recovered(tmp_path):
    from vidia_vision.pipeline import relink

    # L'acta del set 1 no té cap punt: match_acta descarta les tres jugades
    det, pkg = _detections_and_package(tmp_path, set_starts={"1": 10}, acta={"1": []})
    out = relink(pkg, det, progress=lambda m: None)
    assert out["rallies"] == []
    assert out["acta"]["1"]["kept"] == 0


def test_relink_contacts_outside_the_sets_use_the_camera_side(tmp_path):
    from vidia_vision.pipeline import relink

    # El primer set passa a començar al segon 30: el contacte del segon 20 ja no és de cap set
    det, pkg = _detections_and_package(tmp_path, set_starts={"1": 30})
    det["contacts"][0]["side"] = "H"
    out = relink(pkg, det, progress=lambda m: None)
    assert out["contacts"][0]["side"] == "near"
    assert out["contacts"][1]["side"] == "far"


def test_without_acta_rallies_below_the_net_are_discarded(tmp_path):
    from vidia_vision.pipeline import relink

    # Una quarta candidata sense la pilota per sobre de la xarxa (moviment entre punts)
    for starts in (None, {"1": 10}):
        det, pkg = _detections_and_package(tmp_path, set_starts=starts, acta={})
        det["contacts"] += [
            {"t": 140.0, "x": 100.0, "y": 100.0, "score": 0.9, "audio": True, "visual": True, "track": 1, "side": "near", "u": 4.0, "v": 1.0},
            {"t": 141.2, "x": 120.0, "y": 90.0, "score": 0.9, "audio": True, "visual": True, "track": 2, "side": "far", "u": 4.0, "v": 15.0},
        ]
        out = relink(pkg, det, progress=lambda m: None)
        assert [r["start"] < 120 for r in out["rallies"]] == [True, True, True]


def test_save_keeps_the_original_if_the_replacement_fails(tmp_path, monkeypatch):
    import os

    from vidia_vision import pipeline

    f = tmp_path / "v.deteccions.json"
    f.write_text('{"vell": 1}')
    other = tmp_path / "v.deteccions.json.tmp"  # fitxer aliè amb un nom semblant
    other.write_text("aliè")

    def fail(*_):
        raise OSError("disc ple")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError):
        pipeline.save({"nou": 1}, str(f))
    assert json.loads(f.read_text(encoding="utf-8")) == {"vell": 1}
    assert other.read_text() == "aliè"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["v.deteccions.json", "v.deteccions.json.tmp"]


def test_save_replaces_the_file_without_leaving_a_temporary_one(tmp_path):
    from vidia_vision.pipeline import save

    f = tmp_path / "v.deteccions.json"
    f.write_text("{}")
    save({"rallies": [1]}, str(f))
    assert json.loads(f.read_text(encoding="utf-8")) == {"rallies": [1]}
    assert [p.name for p in tmp_path.iterdir()] == ["v.deteccions.json"]


def test_cli_relink_writes_the_new_file(tmp_path):
    from vidia_vision.cli import main

    det, _ = _detections_and_package(tmp_path, set_starts={"1": 10})
    d = tmp_path / "v.deteccions.json"
    d.write_text(json.dumps(det))
    out = tmp_path / "nou.json"
    assert main(["relink", str(tmp_path / "p.json"), str(d), "--out", str(out)]) == 0
    assert len(json.loads(out.read_text(encoding="utf-8"))["rallies"]) == 3
    # Amb --set-starts, sense haver de tornar a exportar el paquet
    det2, _ = _detections_and_package(tmp_path)
    d.write_text(json.dumps(det2))
    assert main(["relink", str(tmp_path / "p.json"), str(d), "--set-starts", "0:10"]) == 0
    assert [r["index"] for r in json.loads(d.read_text(encoding="utf-8"))["rallies"]] == [0, 1, 2]
