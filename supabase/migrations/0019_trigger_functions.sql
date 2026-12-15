-- =====================================================================
-- Volei VidIA — Funcions de disparador fora de l'API (avisos de Supabase)
--
--  1. Les funcions de disparador "security definer" no s'han de poder
--     cridar per /rest/v1/rpc/...: es retira el permís d'execució a
--     public, anon i authenticated. Els disparadors continuen funcionant:
--     Postgres només comprova aquest permís en crear el disparador, no
--     cada vegada que s'executa.
--  2. Les funcions de comprovació de clubs i equips fixen el search_path
--     (avís "Function Search Path Mutable"). Ja fan servir noms complets
--     (public.taula), així que el comportament no canvia.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Funcions de disparador: només les executen els disparadors
-- ---------------------------------------------------------------------
revoke all on function public.audit_row() from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.guard_superadmin_flag() from public, anon, authenticated;
revoke all on function public.touch_reception_default() from public, anon, authenticated;
revoke all on function public.check_recognition_club() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. search_path fix a les comprovacions de coherència
-- ---------------------------------------------------------------------
alter function public.check_match_child_club() set search_path = public;
alter function public.check_match_teams_club() set search_path = public;
alter function public.check_match_player_team() set search_path = public;
alter function public.check_team_player_club() set search_path = public;
