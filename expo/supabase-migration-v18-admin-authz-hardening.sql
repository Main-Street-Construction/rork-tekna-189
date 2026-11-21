-- ============================================================
-- Tekna migration v18
-- Admin authz hardening (Critical audit fixes)
-- Safe to re-run.
--
-- Fixes:
--   1. Stop self-service writes to profiles.is_admin / is_enabled
--   2. Replace require_admin_or_sql() null-uid bypass
--   3. REVOKE EXECUTE on admin_* / notify helpers from PUBLIC + anon
--   4. Role-check notify helper RPCs (service_role / sql only)
--   5. Authenticate DB trigger → notify-admins edge function
--   6. Bind pending_edits.submitted_by to the caller
--
-- AFTER APPLYING — set the same webhook secret in two places:
--   A) Edge Function secret: NOTIFY_WEBHOOK_SECRET=<long random>
--   B) Database table (Supabase blocks custom app.settings.* GUCs):
--        INSERT INTO public.app_private_secrets (key, value)
--        VALUES ('notify_webhook_secret', '<same value>')
--        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
--      Or run supabase/.temp/set_notify_secret.sql after secrets set.
--   Until B is set, the DB trigger skips HTTP (client JWT path still works).
-- ============================================================

-- ------------------------------------------------------------
-- 1. Pin search_path on privilege helpers
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(
    (SELECT is_admin FROM public.profiles WHERE id = auth.uid()),
    false
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.is_enabled()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(
    (SELECT is_enabled FROM public.profiles WHERE id = auth.uid()),
    false
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------
-- 2. Replace null-uid "SQL editor" gate
--    API roles (anon / authenticated) must be admins.
--    SQL editor (postgres / supabase_admin) and service_role still allowed.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.require_admin_or_sql()
RETURNS BOOLEAN AS $$
  SELECT
    public.is_admin()
    OR current_user IN ('postgres', 'supabase_admin')
    OR COALESCE(current_setting('role', true), '') = 'service_role';
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------
-- 3. Trigger: never let non-privileged sessions flip privilege columns
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_profile_privileges()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  privileged BOOLEAN;
BEGIN
  privileged := (
    current_user IN ('postgres', 'supabase_admin', 'supabase_auth_admin')
    OR COALESCE(current_setting('role', true), '') = 'service_role'
  );

  IF TG_OP = 'INSERT' THEN
    IF NOT privileged THEN
      NEW.is_admin := false;
      NEW.is_enabled := false;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.is_admin IS DISTINCT FROM OLD.is_admin
     OR NEW.is_enabled IS DISTINCT FROM OLD.is_enabled THEN
    IF privileged OR public.is_admin() THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Forbidden: cannot modify is_admin or is_enabled'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_protect_privileges ON public.profiles;
CREATE TRIGGER profiles_protect_privileges
  BEFORE INSERT OR UPDATE OF is_admin, is_enabled ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_privileges();

-- Narrow INSERT policy: self-insert cannot claim privilege bits
DROP POLICY IF EXISTS "profiles_insert_own" ON public.profiles;
CREATE POLICY "profiles_insert_own" ON public.profiles
  FOR INSERT
  WITH CHECK (
    auth.uid() = id
    AND is_admin IS FALSE
    AND is_enabled IS FALSE
  );

-- Belt-and-suspenders: revoke direct UPDATE of privilege columns from API roles.
-- SECURITY DEFINER RPCs (admin_update_user, set_profile_full_name, etc.) still work
-- because they run as the function owner.
DO $$
BEGIN
  REVOKE UPDATE ON TABLE public.profiles FROM authenticated, anon;
EXCEPTION WHEN undefined_object THEN
  NULL;
END $$;

DO $$
BEGIN
  -- Allow non-privilege column updates if any direct client path remains.
  -- Claim / full_name normally go through SECURITY DEFINER RPCs.
  GRANT UPDATE (
    full_name,
    claimed_gedcom_id,
    claimed_at,
    access_requested_at
  ) ON TABLE public.profiles TO authenticated;
EXCEPTION WHEN undefined_column OR undefined_object THEN
  -- Older schemas may lack some columns; ignore and rely on trigger + RPCs.
  NULL;
END $$;

-- ------------------------------------------------------------
-- 4. Notify helpers: service_role / SQL only
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_service_role_or_sql()
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin') THEN
    RETURN;
  END IF;
  IF COALESCE(current_setting('role', true), '') = 'service_role' THEN
    RETURN;
  END IF;
  RAISE EXCEPTION 'Forbidden: service_role required'
    USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_push_targets()
RETURNS TABLE (
  expo_push_token TEXT,
  platform TEXT
) AS $$
BEGIN
  PERFORM public.assert_service_role_or_sql();
  RETURN QUERY
    SELECT DISTINCT pt.expo_push_token, pt.platform
    FROM public.push_tokens pt
    INNER JOIN public.profiles p ON p.id = pt.user_id
    WHERE p.is_admin = true;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.mark_access_notified(target_user_id UUID)
RETURNS VOID AS $$
BEGIN
  PERFORM public.assert_service_role_or_sql();
  UPDATE public.profiles
  SET access_notified_at = now()
  WHERE id = target_user_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.should_notify_access_request(target_user_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
  last_notified TIMESTAMPTZ;
BEGIN
  PERFORM public.assert_service_role_or_sql();
  SELECT access_notified_at INTO last_notified
  FROM public.profiles WHERE id = target_user_id;

  IF last_notified IS NULL THEN
    RETURN true;
  END IF;

  RETURN last_notified < now() - interval '5 minutes';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.get_access_request_notification_payload(target_user_id UUID)
RETURNS JSON AS $$
DECLARE
  u_email TEXT;
  u_name TEXT;
BEGIN
  PERFORM public.assert_service_role_or_sql();
  SELECT u.email::TEXT,
    COALESCE(
      NULLIF(trim(p.full_name), ''),
      NULLIF(trim(u.raw_user_meta_data->>'full_name'), '')
    )
  INTO u_email, u_name
  FROM public.profiles p
  LEFT JOIN auth.users u ON u.id = p.id
  WHERE p.id = target_user_id;

  RETURN json_build_object(
    'user_id', target_user_id,
    'email', COALESCE(u_email, 'unknown'),
    'full_name', COALESCE(u_name, 'New user')
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------
-- 5. REVOKE PUBLIC / anon execute on admin + notify helpers
-- ------------------------------------------------------------
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        p.proname LIKE 'admin_%'
        OR p.proname IN (
          'require_admin_or_sql',
          'assert_service_role_or_sql',
          'protect_profile_privileges',
          'get_admin_push_targets',
          'mark_access_notified',
          'should_notify_access_request',
          'get_access_request_notification_payload'
        )
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', r.sig);
  END LOOP;
END $$;

-- Re-grant authenticated on admin_* + gate (helpers stay service_role-only)
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (p.proname LIKE 'admin_%' OR p.proname = 'require_admin_or_sql')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', r.sig);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION public.get_admin_push_targets() TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_access_notified(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.should_notify_access_request(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_access_request_notification_payload(UUID) TO service_role;
REVOKE ALL ON FUNCTION public.assert_service_role_or_sql() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 6. Authenticate DB trigger → notify edge function
--    Secret lives in app_private_secrets (not app.settings.* GUCs —
--    Supabase SQL editor cannot SET those: 42501).
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.app_private_secrets (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.app_private_secrets FROM PUBLIC, anon, authenticated;
ALTER TABLE public.app_private_secrets ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.get_notify_webhook_secret()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT value FROM public.app_private_secrets WHERE key = 'notify_webhook_secret' LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_notify_webhook_secret() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trigger_notify_access_request()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  edge_url TEXT;
  should_fire BOOLEAN := false;
  notify_secret TEXT;
BEGIN
  IF NEW.is_enabled IS TRUE THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    should_fire := true;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.access_requested_at IS NOT NULL
       AND (OLD.access_requested_at IS NULL OR OLD.access_requested_at IS DISTINCT FROM NEW.access_requested_at)
    THEN
      should_fire := true;
    ELSIF OLD.is_enabled IS TRUE AND NEW.is_enabled IS FALSE THEN
      should_fire := true;
    END IF;
  END IF;

  IF NOT should_fire THEN
    RETURN NEW;
  END IF;

  notify_secret := nullif(public.get_notify_webhook_secret(), '');
  IF notify_secret IS NULL THEN
    RAISE WARNING 'trigger_notify_access_request: notify_webhook_secret missing; skipping HTTP';
    RETURN NEW;
  END IF;

  edge_url := rtrim(
    coalesce(
      nullif(current_setting('app.settings.supabase_url', true), ''),
      'https://qbblvhvyzirakazfvnrs.supabase.co'
    ),
    '/'
  ) || '/functions/v1/notify-admins-access-request';

  BEGIN
    PERFORM net.http_post(
      url := edge_url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-tekna-notify-secret', notify_secret
      ),
      body := jsonb_build_object(
        'user_id', NEW.id::text,
        'source', 'db_trigger'
      )
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'trigger_notify_access_request failed: %', SQLERRM;
  END;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_notify_access_request ON public.profiles;
CREATE TRIGGER profiles_notify_access_request
  AFTER INSERT OR UPDATE OF is_enabled, access_requested_at ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_notify_access_request();

-- ------------------------------------------------------------
-- 7. pending_edits: bind submitted_by to caller
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "pending_edits_insert_enabled" ON public.pending_edits;
CREATE POLICY "pending_edits_insert_enabled" ON public.pending_edits
  FOR INSERT
  WITH CHECK (
    public.is_enabled()
    AND submitted_by = auth.uid()::text
    AND status = 'pending'
  );

-- ------------------------------------------------------------
-- 8. Person merge: only collapse parallel families that involve
--    the kept person (not every duplicate couple in the tree).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_merge_individuals(
  keep_gedcom_id TEXT,
  merge_gedcom_id TEXT
)
RETURNS JSON AS $$
DECLARE
  keep_uuid UUID;
  merge_uuid UUID;
  keep_notes TEXT;
  merge_notes TEXT;
  dup RECORD;
  keep_family_gedcom TEXT;
  merge_family_gedcom TEXT;
  merged_families INT := 0;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  IF keep_gedcom_id IS NULL OR merge_gedcom_id IS NULL OR keep_gedcom_id = merge_gedcom_id THEN
    RETURN json_build_object('success', false, 'error', 'Invalid merge IDs');
  END IF;

  SELECT id, notes INTO keep_uuid, keep_notes
  FROM public.individuals WHERE gedcom_id = keep_gedcom_id LIMIT 1;
  SELECT id, notes INTO merge_uuid, merge_notes
  FROM public.individuals WHERE gedcom_id = merge_gedcom_id LIMIT 1;

  IF keep_uuid IS NULL OR merge_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'One or both individuals not found');
  END IF;

  IF merge_notes IS NOT NULL AND trim(merge_notes) <> '' THEN
    UPDATE public.individuals
    SET notes = CASE
          WHEN keep_notes IS NULL OR trim(keep_notes) = '' THEN merge_notes
          WHEN position(merge_notes IN keep_notes) > 0 THEN keep_notes
          ELSE keep_notes || E'\n' || merge_notes
        END,
        updated_at = now()
    WHERE id = keep_uuid;
  END IF;

  UPDATE public.families
  SET husband_id = keep_uuid
  WHERE husband_id = merge_uuid;

  UPDATE public.families
  SET wife_id = keep_uuid
  WHERE wife_id = merge_uuid;

  UPDATE public.family_members
  SET individual_id = keep_uuid
  WHERE individual_id = merge_uuid
    AND NOT EXISTS (
      SELECT 1 FROM public.family_members fm2
      WHERE fm2.family_id = family_members.family_id
        AND fm2.individual_id = keep_uuid
        AND fm2.role = family_members.role
    );

  DELETE FROM public.family_members WHERE individual_id = merge_uuid;

  UPDATE public.profiles
  SET claimed_gedcom_id = keep_gedcom_id
  WHERE claimed_gedcom_id = merge_gedcom_id;

  DELETE FROM public.individuals WHERE id = merge_uuid;

  -- Only collapse parallel families for parent pairs that include the kept person.
  FOR dup IN
    SELECT f.husband_id, f.wife_id
    FROM public.families f
    WHERE f.husband_id = keep_uuid OR f.wife_id = keep_uuid
    GROUP BY f.husband_id, f.wife_id
    HAVING COUNT(*) > 1
  LOOP
    SELECT f.gedcom_id INTO keep_family_gedcom
    FROM public.families f
    WHERE f.husband_id IS NOT DISTINCT FROM dup.husband_id
      AND f.wife_id IS NOT DISTINCT FROM dup.wife_id
    ORDER BY (
      SELECT COUNT(*) FROM public.family_members fm
      WHERE fm.family_id = f.id AND fm.role = 'child'
    ) DESC, f.gedcom_id
    LIMIT 1;

    FOR merge_family_gedcom IN
      SELECT f.gedcom_id
      FROM public.families f
      WHERE f.husband_id IS NOT DISTINCT FROM dup.husband_id
        AND f.wife_id IS NOT DISTINCT FROM dup.wife_id
        AND f.gedcom_id <> keep_family_gedcom
    LOOP
      PERFORM public.admin_merge_families(keep_family_gedcom, merge_family_gedcom);
      merged_families := merged_families + 1;
    END LOOP;
  END LOOP;

  RETURN json_build_object(
    'success', true,
    'kept', keep_gedcom_id,
    'merged', merge_gedcom_id,
    'families_collapsed', merged_families
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.admin_merge_individuals(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_merge_individuals(TEXT, TEXT) TO authenticated;

-- ------------------------------------------------------------
-- DONE
-- Verify (optional):
--   SELECT public.require_admin_or_sql();  -- false as anon JWT, true as admin / SQL editor
--   UPDATE profiles SET is_admin = true WHERE id = auth.uid();  -- should fail for non-admin
-- ============================================================
