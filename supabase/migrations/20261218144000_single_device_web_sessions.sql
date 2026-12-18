-- One active website session per account. Native auth rows are read, never modified.
CREATE TABLE public.account_active_sessions (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    session_created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMENT ON TABLE public.account_active_sessions IS
 'Persistent latest accepted native session; retain high-water mark after logout to prevent older JWT revival. No device fingerprints or IP data.';
ALTER TABLE public.account_active_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_active_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.account_active_sessions TO authenticated;
CREATE POLICY "Read own session replacement notice" ON public.account_active_sessions
 FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));

CREATE FUNCTION public.is_current_web_session() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE uid uuid := auth.uid(); sid uuid;
BEGIN
 IF uid IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' THEN RETURN false; END IF;
 BEGIN sid := (auth.jwt()->>'session_id')::uuid;
 EXCEPTION WHEN invalid_text_representation THEN RETURN false; END;
 IF sid IS NULL THEN RETURN false; END IF;
 RETURN EXISTS (
  SELECT 1 FROM public.account_active_sessions a
  JOIN auth.sessions s ON s.id=a.session_id AND s.user_id=a.user_id
  WHERE a.user_id=uid AND a.session_id=sid AND s.created_at=a.session_created_at
   AND (s.not_after IS NULL OR s.not_after>statement_timestamp())
   AND NOT EXISTS (SELECT 1 FROM auth.sessions newer
     WHERE newer.user_id=uid AND newer.created_at IS NOT NULL
       AND (newer.not_after IS NULL OR newer.not_after>statement_timestamp())
       AND (newer.created_at,newer.id)>(s.created_at,s.id))
 );
END;
$fn$;

CREATE FUNCTION public.claim_current_web_session() RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE uid uuid := auth.uid(); sid uuid; candidate_created timestamptz; latest_id uuid;
BEGIN
 IF uid IS NULL OR auth.jwt()->>'role' IS DISTINCT FROM 'authenticated' THEN RETURN false; END IF;
 BEGIN sid := (auth.jwt()->>'session_id')::uuid;
 EXCEPTION WHEN invalid_text_representation THEN RETURN false; END;
 IF sid IS NULL THEN RETURN false; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foci-web-session:'||uid::text,0));
 SELECT s.created_at INTO candidate_created FROM auth.sessions s
  WHERE s.id=sid AND s.user_id=uid AND s.created_at IS NOT NULL
    AND (s.not_after IS NULL OR s.not_after>statement_timestamp());
 IF candidate_created IS NULL THEN RETURN false; END IF;
 SELECT s.id INTO latest_id FROM auth.sessions s
  WHERE s.user_id=uid AND s.created_at IS NOT NULL
    AND (s.not_after IS NULL OR s.not_after>statement_timestamp())
  ORDER BY s.created_at DESC,s.id DESC LIMIT 1;
 IF latest_id IS DISTINCT FROM sid THEN RETURN false; END IF;
 INSERT INTO public.account_active_sessions(user_id,session_id,session_created_at)
 VALUES(uid,sid,candidate_created)
 ON CONFLICT(user_id) DO UPDATE SET session_id=EXCLUDED.session_id,
   session_created_at=EXCLUDED.session_created_at,updated_at=clock_timestamp()
 WHERE (account_active_sessions.session_created_at,account_active_sessions.session_id)
     < (EXCLUDED.session_created_at,EXCLUDED.session_id);
 RETURN public.is_current_web_session();
END;
$fn$;
REVOKE ALL ON FUNCTION public.is_current_web_session() FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.claim_current_web_session() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.is_current_web_session() TO authenticated;
GRANT EXECUTE ON FUNCTION public.claim_current_web_session() TO authenticated;

-- Keep the latest existing login working during rollout; do not recreate accounts.
INSERT INTO public.account_active_sessions(user_id,session_id,session_created_at)
SELECT DISTINCT ON(s.user_id) s.user_id,s.id,s.created_at FROM auth.sessions s
WHERE s.created_at IS NOT NULL AND (s.not_after IS NULL OR s.not_after>statement_timestamp())
ORDER BY s.user_id,s.created_at DESC,s.id DESC;

-- Restrictive policies are AND-ed with the existing owner/subscription rules.
CREATE POLICY "Current device required for analyses" ON public.match_analyses
 AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT public.is_current_web_session()));
CREATE POLICY "Current device required for subscription" ON public.subscriptions
 AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT public.is_current_web_session()));
CREATE POLICY "Current device required for owner access" ON public.site_owners
 AS RESTRICTIVE FOR SELECT TO authenticated USING ((SELECT public.is_current_web_session()));
ALTER PUBLICATION supabase_realtime ADD TABLE public.account_active_sessions;
