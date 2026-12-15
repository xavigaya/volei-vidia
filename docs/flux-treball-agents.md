# Flux de treball entre Claude i Codex

Dos agents treballen al mateix repositori amb papers que s'alternen: un **programa** i l'altre **revisa**. El responsable humà decideix què es fa, resol els desacords i fusiona a `main`.

## Papers

| Paper | Qui | Fa | No fa |
|---|---|---|---|
| **Responsable** | Persona | Tria la tasca i l'autor, aprova, fusiona, resol desacords | — |
| **Autor** | Claude o Codex | Crea la branca, programa, escriu proves, obre el PR, respon la revisió | Fusionar, ampliar l'abast sense permís |
| **Revisor** | L'altre agent | Llegeix el diff, **executa les proves**, deixa una revisió amb el format de la plantilla | Reescriure el PR, fer commits a la branca de l'autor |

Els papers s'alternen **per tasca**, no per temps. Criteri orientatiu: és autor qui té més context en aquella part, o a qui li toca segons l'alternança.

## Cicle d'una tasca

1. **Encàrrec** (responsable). Descriu la tasca en una issue o en el missatge a l'agent: objectiu, abast, què queda fora, criteri d'acceptació. Indica-hi l'autor.
2. **Programació** (autor).
   - `git switch main && git pull`, i després `git switch -c claude/<tema>` o `codex/<tema>`.
   - Programa, escriu proves, executa les proves obligatòries d'`AGENTS.md`.
   - Puja la branca i obre el PR amb la plantilla emplenada.
3. **Revisió** (revisor).
   - Baixa la branca, executa les proves i llegeix el diff complet contra `main`.
   - Deixa **un sol comentari** amb el format de revisió de la plantilla: errors 🔴 (concrets: fitxer, línia, cas que falla) i suggeriments 🟡.
   - No comenta l'estil si no contradiu `AGENTS.md`.
4. **Correcció** (autor).
   - Arregla tots els 🔴 o explica per què no és un error.
   - Dels 🟡, aplica els que vulgui i digues quins no i per què.
   - Afegeix commits nous (sense `push --force`) i respon al PR amb un resum.
5. **Segona ronda** (revisor), només si hi havia 🔴: comprova que estan resolts. **Màxim dues rondes.** Si després de dues rondes encara hi ha desacord, decideix el responsable.
6. **Fusió** (responsable). Comprova que la CI és verda i fusiona.

## Regles

- **Un PR per tasca**, petit (idealment menys de 400 línies canviades sense comptar proves). Les tasques grans es parteixen.
- **Mai dos agents a la mateixa branca alhora.** El revisor no fa commits a la branca de l'autor; proposa el canvi al comentari.
- **Una revisió sense proves executades no compta.**
- **Errors vs. suggeriments**: un 🔴 és un comportament incorrecte, una prova que falla, una regressió, un problema de seguretat o dades, o una regla d'`AGENTS.md` incomplerta. Tota la resta és 🟡.
- Si el revisor veu un problema que ja existia abans del PR, l'anota a part com a «preexistent»: no bloqueja la fusió.
- Les decisions de disseny que surtin d'una revisió s'anoten al document de disseny corresponent (`docs/reconeixement-jugades.md`, §13 Decisions preses).

## Com passar la feina d'un agent a l'altre

Els agents no es parlen directament: la feina passa pel PR de GitHub, i el responsable fa d'enllaç.

- Per encarregar una revisió: «Revisa el PR #N seguint `docs/flux-treball-agents.md`».
- Per encarregar la correcció: «Respon la revisió del PR #N seguint `docs/flux-treball-agents.md`».
- Si un agent no té accés a GitHub, el responsable hi enganxa el diff o el comentari de revisió, i l'agent torna el text de la revisió per publicar-lo.
