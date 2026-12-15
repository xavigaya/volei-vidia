# Instruccions per als agents (Codex i Claude)

Aquest fitxer és la font única de convencions per a qualsevol agent que treballi en aquest repositori. `CLAUDE.md` només hi remet. Si canvies una regla, canvia-la aquí.

El flux de treball entre agents (qui programa, qui revisa, com es passen la feina) és a [`docs/flux-treball-agents.md`](docs/flux-treball-agents.md). Llegeix-lo abans de començar una tasca.

## El projecte

Volei VidIA: aplicació per generar estadístiques de partits de voleibol a partir de vídeo, amb codificació compatible amb DataVolley.

- `src/`: aplicació React + TypeScript (Vite). Web, Android (Capacitor) i escriptori (Tauri, `src-tauri/`).
  - `src/engine/`: motor de partit (rotacions, marcador, canvis, líbero).
  - `src/dvw/`: importació i exportació DataVolley.
  - `src/recognition/`: anàlisi assistida (sistemes de joc, acta, calibració, revisió de jugades).
- `supabase/migrations/`: migracions SQL numerades (`0020_...sql`, la següent lliure). No modifiquis mai una migració ja fusionada a `main`; crea'n una de nova.
- Base de dades: el projecte Supabase és `zirtqifcjefgziqsfxrr`. El servidor MCP de `.mcp.json` hi apunta amb permís d'escriptura: el límit el posa aquesta norma, no la connexió. Qualsevol canvi d'esquema s'escriu primer com a migració a `supabase/migrations/` i entra per PR. Qualsevol escriptura sobre la base de dades real (aplicar una migració, o inserir, actualitzar o esborrar registres) no es pot desfer: cap agent la fa sense el vistiplau explícit del responsable humà per a aquella operació concreta. Les consultes de només lectura (esquema, registres, avisos de seguretat) es poden fer sense demanar-ho.
- `vision/`: eina local en Python `vidia-vision` (detecció de jugadors, pilota i àudio al vídeo).
- `docs/reconeixement-jugades.md`: document de disseny i **pla per etapes** del reconeixement de jugades. Mantén-ne l'estat al dia quan acabis una etapa.

## Idioma

- Tot en **català**: missatges de commit, PR, comentaris de codi, textos de la interfície (amb les traduccions a `src/i18n/` per a castellà i anglès), documentació i revisions.
- Noms d'identificadors al codi: segueix el que ja hi ha al fitxer.

## Proves obligatòries abans de donar una tasca per acabada

```
npm run typecheck
npm test
npm run build
```

Si toques `vision/`:

```
cd vision
python -m pytest tests
```

La CI (`.github/workflows/ci.yml`) executa les tres primeres en cada PR. Una tasca amb proves que fallen no està acabada.

Codi nou amb lògica (no només interfície) porta proves al costat (`*.test.ts`, o `vision/tests/`).

## Convencions

- Canvis petits i acotats a la tasca. No reformatis ni reorganitzis fitxers que no formen part de la tasca.
- No introdueixis dependències noves sense justificar-ho a la descripció del PR.
- Codi llegible: res de línies kilomètriques ni diverses instruccions per línia.
- Les funcions noves del reconeixement queden aïllades a `src/recognition/` i no han d'afectar el funcionament actual de la codificació manual.
- Versions: `package.json` i `src-tauri/tauri.conf.json` porten la mateixa versió; `vision/pyproject.toml` en té una de pròpia. Només s'incrementen quan ho indica la tasca o el responsable.
- Mai al repositori: `.env`, claus, vídeos (`*.mp4`), paquets d'anàlisi de partits reals (`vision/paquet_*.json`) ni dades personals de jugadors.

## Git

- Una branca per tasca, a partir de `main` actualitzat: `claude/<tema>` o `codex/<tema>`.
- Missatges de commit en català, frase descriptiva (vegeu `git log`).
- Tota la feina entra a `main` per PR. **Cap agent fusiona a `main`**: ho fa el responsable humà.
- No reescriguis l'historial d'una branca que ja té revisió en curs (sense `push --force`); afegeix commits nous.
