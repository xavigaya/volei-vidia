"""Segmentació en jugades i lligam amb la seqüència de punts de l'acta.

Una jugada comença amb el xiulet de servei (o, si no se sent, amb el primer
contacte després d'una pausa) i acaba quan deixa d'haver-hi contactes durant
uns segons o quan torna a xiular l'àrbitre. Si el paquet porta l'acta, se
sap quantes jugades té cada set i qui serveix i guanya cadascuna: això limita
la segmentació i dona a cada jugada el servidor i el guanyador.
"""

from __future__ import annotations

import bisect
from dataclasses import dataclass, field

import numpy as np

from .contacts import Contact
from .package import Rally as ActaRally


@dataclass
class Segment:
    start: float
    end: float
    contacts: list[int] = field(default_factory=list)  # índexs a la llista de contactes
    whistle: bool = False
    set: int | None = None
    index: int | None = None  # índex del punt dins el set (segons l'acta)
    server: str | None = None
    server_player: int | None = None
    winner: str | None = None
    score_before: tuple[int, int] | None = None
    # Posicions de la pilota per sobre de la cinta de la xarxa (i entre les antenes).
    # Tota jugada en té (com a mínim, el servei creua la xarxa); entre punts, quan es bota
    # la pilota o es torna a l'equip que serveix, gairebé mai. None = no calculat.
    above_net: int | None = None
    # Descartada en ajustar-la al nombre de punts de l'acta (en sobrava)
    dropped: bool = False

    @property
    def plausible(self) -> bool:
        return self.above_net is None or self.above_net >= 1

    @property
    def strength(self) -> float:
        s = len(self.contacts) + (1.5 if self.whistle else 0) + min(self.end - self.start, 10) / 5
        if self.above_net is not None:
            s += 3 * min(self.above_net, 5) / 5
        return s


def segment(
    contacts: list[Contact],
    whistles: list[tuple[float, float]],
    gap: float = 4.0,
    min_contacts: int = 2,
    max_len: float = 40.0,
) -> list[Segment]:
    """Agrupa els contactes en jugades.

    Es talla quan passen més de `gap` segons sense contactes o quan l'àrbitre xiula
    entre dos contactes (final del punt o autorització del servei). Una jugada ha de
    tenir almenys `min_contacts` contactes, un d'ells confirmat pel so. Les jugades
    més llargues que `max_len` (impossibles) es tallen pel buit més gran.
    """
    w_starts = sorted(a for a, _ in whistles)

    def whistle_between(t0: float, t1: float) -> bool:
        i = bisect.bisect_right(w_starts, t0 + 0.3)
        return i < len(w_starts) and w_starts[i] < t1 - 0.3

    def whistle_before(t: float) -> bool:
        i = bisect.bisect_right(w_starts, t) - 1
        return i >= 0 and t - w_starts[i] < 12

    groups: list[list[int]] = []
    for i, c in enumerate(contacts):
        if groups and c.t - contacts[groups[-1][-1]].t <= gap and not whistle_between(contacts[groups[-1][-1]].t, c.t):
            groups[-1].append(i)
        else:
            groups.append([i])

    # Jugades impossiblement llargues: es parteixen pel buit més gran
    def split(g: list[int]) -> list[list[int]]:
        if len(g) < 2 or contacts[g[-1]].t - contacts[g[0]].t <= max_len:
            return [g]
        gaps = [contacts[g[k + 1]].t - contacts[g[k]].t for k in range(len(g) - 1)]
        k = int(np.argmax(gaps))
        return split(g[: k + 1]) + split(g[k + 1 :])

    segs: list[Segment] = []
    for g in [h for g in groups for h in split(g)]:
        if not any(contacts[i].audio for i in g):
            continue
        wb = whistle_before(contacts[g[0]].t)
        # Un servei directe (ace o error) té un sol contacte: compta si hi ha xiulet de servei
        if len(g) < min_contacts and not wb:
            continue
        segs.append(Segment(start=contacts[g[0]].t, end=contacts[g[-1]].t, contacts=g, whistle=wb))
    return segs


def assign_sets(segs: list[Segment], set_at) -> None:
    for s in segs:
        s.set = set_at(s.start)


def match_acta(
    segs: list[Segment],
    acta: dict[int, list[ActaRally]],
    bounds=None,
    analysed: tuple[float, float] | None = None,
) -> dict:
    """Ajusta les jugades de cada set al nombre de punts de l'acta i hi posa servidor i guanyador.

    Només es pot fer si se sap on comença el set al vídeo i el tram analitzat
    n'inclou l'inici (si no, no se sap quin punt de l'acta és la primera jugada
    trobada). Si el tram també n'inclou el final, se sap quantes jugades hi ha
    d'haver: si n'hi ha més, es descarten les més febles; si n'hi ha menys,
    s'informa de les que falten.
    """
    report: dict[int, dict] = {}
    a0, a1 = analysed if analysed else (float("-inf"), float("inf"))
    by_set: dict[int, list[Segment]] = {}
    for s in segs:
        if s.set is not None:
            by_set.setdefault(s.set, []).append(s)
    for set_no, rallies in acta.items():
        found = sorted(by_set.get(set_no, []), key=lambda s: s.start)
        expected = len(rallies)
        st, en = bounds(set_no) if bounds else (None, None)
        if not found and (st is None or st > a1 or (en is not None and en < a0)):
            continue  # set fora del tram analitzat
        if bounds is None:  # sense informació de temps: es suposa que el tram és el set sencer
            covers_start = covers_end = True
        else:
            covers_start = st is not None and a0 <= st + 5
            covers_end = covers_start and (a1 >= en - 5 if en is not None else a1 == float("inf"))
        if not covers_start:
            report[set_no] = {"expected": expected, "found": len(found), "kept": len(found), "missing": None, "partial": True}
            continue
        kept = found
        if covers_end and len(found) > expected:
            # Primer les jugades on la pilota passa per sobre de la xarxa, i dins de cada grup les més fortes
            strongest = sorted(found, key=lambda s: (not s.plausible, -s.strength))[:expected]
            keep_ids = {id(s) for s in strongest}
            kept = [s for s in found if id(s) in keep_ids]
            for s in found:
                if id(s) not in keep_ids:
                    s.set = None
                    s.dropped = True
        for i, (s, r) in enumerate(zip(kept, rallies)):
            s.index = i
            s.server = r.server
            s.server_player = r.server_player
            s.winner = r.winner
            s.score_before = r.before
        report[set_no] = {
            "expected": expected,
            "found": len(found),
            "kept": len(kept),
            "missing": max(0, expected - len(found)) if covers_end else None,
            "partial": not covers_end,
        }
    return report
