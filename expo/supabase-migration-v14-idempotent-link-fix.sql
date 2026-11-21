-- ============================================================
-- Tekna migration v14
-- Generation-link repair: exact-id, idempotent, one transaction
-- Run in Supabase SQL Editor after v13d (safe to re-run)
--
-- IMPORTANT: bare I123 (app-added) and @I123@ (GEDCOM import) are
-- DIFFERENT people. Never normalize/strip @ for lookups or merges.
-- ============================================================

-- Exact gedcom_id only (trim). Does NOT equate I123 with @I123@.
CREATE OR REPLACE FUNCTION public.resolve_individual_uuid(raw TEXT)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.id
  FROM public.individuals i
  WHERE raw IS NOT NULL
    AND i.gedcom_id = trim(raw)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.resolve_family_uuid(raw TEXT)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT f.id
  FROM public.families f
  WHERE raw IS NOT NULL
    AND f.gedcom_id = trim(raw)
  LIMIT 1;
$$;

-- Drop a child membership. Already gone = success.
CREATE OR REPLACE FUNCTION public.admin_unlink_child(
  child_gedcom_id TEXT,
  family_gedcom_id TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  child_uuid UUID;
  fam_uuid UUID;
  child_stored TEXT;
  fam_stored TEXT;
  deleted_count INT;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  child_uuid := public.resolve_individual_uuid(child_gedcom_id);
  fam_uuid := public.resolve_family_uuid(family_gedcom_id);

  IF child_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Child not found');
  END IF;
  IF fam_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Family not found');
  END IF;

  SELECT gedcom_id INTO child_stored FROM public.individuals WHERE id = child_uuid;
  SELECT gedcom_id INTO fam_stored FROM public.families WHERE id = fam_uuid;

  DELETE FROM public.family_members
  WHERE family_id = fam_uuid
    AND individual_id = child_uuid
    AND role = 'child';

  GET DIAGNOSTICS deleted_count = ROW_COUNT;

  RETURN json_build_object(
    'success', true,
    'child', child_stored,
    'family', fam_stored,
    'removed_rows', deleted_count,
    'already_applied', deleted_count = 0
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Clear husband/wife slot and any spouse-role membership. Keeps children.
CREATE OR REPLACE FUNCTION public.admin_clear_family_spouse(
  family_gedcom_id TEXT,
  which_spouse TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  fam_uuid UUID;
  fam_stored TEXT;
  cleared_person UUID;
  cleared_gedcom TEXT;
  v_which TEXT := lower(trim(which_spouse));
  already BOOLEAN := false;
  member_rows INT := 0;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  IF v_which NOT IN ('husband', 'wife') THEN
    RETURN json_build_object('success', false, 'error', 'which_spouse must be husband or wife');
  END IF;

  fam_uuid := public.resolve_family_uuid(family_gedcom_id);
  IF fam_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Family not found');
  END IF;

  SELECT gedcom_id INTO fam_stored FROM public.families WHERE id = fam_uuid;

  IF v_which = 'husband' THEN
    SELECT husband_id INTO cleared_person FROM public.families WHERE id = fam_uuid;
    already := cleared_person IS NULL;
    UPDATE public.families
    SET husband_id = NULL, updated_at = now()
    WHERE id = fam_uuid AND husband_id IS NOT NULL;
  ELSE
    SELECT wife_id INTO cleared_person FROM public.families WHERE id = fam_uuid;
    already := cleared_person IS NULL;
    UPDATE public.families
    SET wife_id = NULL, updated_at = now()
    WHERE id = fam_uuid AND wife_id IS NOT NULL;
  END IF;

  IF cleared_person IS NOT NULL THEN
    SELECT gedcom_id INTO cleared_gedcom FROM public.individuals WHERE id = cleared_person;
    DELETE FROM public.family_members
    WHERE family_id = fam_uuid
      AND individual_id = cleared_person
      AND role IN ('husband', 'wife', 'spouse', v_which);
    GET DIAGNOSTICS member_rows = ROW_COUNT;
  END IF;

  RETURN json_build_object(
    'success', true,
    'family', fam_stored,
    'cleared_role', v_which,
    'cleared_person', cleared_gedcom,
    'member_rows_removed', member_rows,
    'already_applied', already
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- One transaction: fix every generation-link smell on one person.
--   A) SPOUSE on a family where they are also a CHILD → clear spouse, keep child
--   B) sibling listed as CHILD of their marriage → unlink that child link
-- Re-running is success (already_clean / already_applied).
CREATE OR REPLACE FUNCTION public.admin_fix_person_generation_links(
  person_gedcom_id TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  person_uuid UUID;
  person_stored TEXT;
  person_name TEXT;
  actions JSONB := '[]'::JSONB;
  rec RECORD;
  step JSON;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  person_uuid := public.resolve_individual_uuid(person_gedcom_id);
  IF person_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Person not found');
  END IF;

  SELECT i.gedcom_id,
         trim(coalesce(i.first_name, '') || ' ' || coalesce(i.last_name, ''))
    INTO person_stored, person_name
  FROM public.individuals i
  WHERE i.id = person_uuid;

  -- A. Wrong spouse on own parent family.
  FOR rec IN
    SELECT f.id AS family_uuid,
           f.gedcom_id AS family_gedcom_id,
           CASE WHEN f.husband_id = person_uuid THEN 'husband' ELSE 'wife' END AS spouse_role
    FROM public.families f
    WHERE f.husband_id = person_uuid OR f.wife_id = person_uuid
  LOOP
    IF EXISTS (
      SELECT 1
      FROM public.family_members fm
      WHERE fm.family_id = rec.family_uuid
        AND fm.individual_id = person_uuid
        AND fm.role = 'child'
    ) THEN
      step := public.admin_clear_family_spouse(rec.family_gedcom_id, rec.spouse_role);
      IF coalesce((step->>'success')::boolean, false) IS NOT TRUE THEN
        RETURN step;
      END IF;
      actions := actions || jsonb_build_array(jsonb_build_object(
        'type', 'clear_spouse',
        'family', rec.family_gedcom_id,
        'role', rec.spouse_role,
        'label', 'Removed ' || person_name || ' as SPOUSE (' || rec.spouse_role || ') on parent family ' || rec.family_gedcom_id || ' — kept as CHILD',
        'already_applied', coalesce((step->>'already_applied')::boolean, false)
      ));
    END IF;
  END LOOP;

  -- B. Sibling wrongly listed as a child of this person's marriage.
  FOR rec IN
    SELECT DISTINCT
      marriage.id AS marriage_uuid,
      marriage.gedcom_id AS marriage_gedcom_id,
      sib.gedcom_id AS sibling_gedcom_id,
      trim(coalesce(sib.first_name, '') || ' ' || coalesce(sib.last_name, '')) AS sibling_name
    FROM public.families marriage
    JOIN public.family_members as_child
      ON as_child.family_id = marriage.id
     AND as_child.role = 'child'
    JOIN public.individuals sib ON sib.id = as_child.individual_id
    WHERE (marriage.husband_id = person_uuid OR marriage.wife_id = person_uuid)
      AND sib.id <> person_uuid
      AND NOT EXISTS (
        SELECT 1
        FROM public.family_members self_child
        WHERE self_child.family_id = marriage.id
          AND self_child.individual_id = person_uuid
          AND self_child.role = 'child'
      )
      AND EXISTS (
        SELECT 1
        FROM public.family_members me
        JOIN public.family_members them
          ON them.family_id = me.family_id
         AND them.role = 'child'
         AND me.role = 'child'
        WHERE me.individual_id = person_uuid
          AND them.individual_id = sib.id
          AND me.family_id <> marriage.id
      )
  LOOP
    step := public.admin_unlink_child(rec.sibling_gedcom_id, rec.marriage_gedcom_id);
    IF coalesce((step->>'success')::boolean, false) IS NOT TRUE THEN
      RETURN step;
    END IF;
    IF coalesce((step->>'already_applied')::boolean, false) THEN
      CONTINUE;
    END IF;
    actions := actions || jsonb_build_array(jsonb_build_object(
      'type', 'unlink_child',
      'child', rec.sibling_gedcom_id,
      'family', rec.marriage_gedcom_id,
      'label', 'Unlinked ' || rec.sibling_name || ' as CHILD of marriage ' || rec.marriage_gedcom_id || ' (sibling, not offspring)'
    ));
  END LOOP;

  RETURN json_build_object(
    'success', true,
    'person', person_stored,
    'person_name', person_name,
    'action_count', jsonb_array_length(actions),
    'already_clean', jsonb_array_length(actions) = 0,
    'actions', actions
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

GRANT EXECUTE ON FUNCTION public.resolve_individual_uuid(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_family_uuid(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_unlink_child(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_family_spouse(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_fix_person_generation_links(TEXT) TO authenticated;
