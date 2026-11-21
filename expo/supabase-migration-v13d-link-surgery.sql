-- ============================================================
-- v13d — Link surgery audits + clear spouse slot
-- ============================================================
-- Adds:
--   1) admin_audit_generation_inversions()
--      Finds people who are spouses on a family where they are also
--      a child, or whose marriage family lists their siblings as kids
--      (the classic "siblings show up as children" smell).
--   2) admin_clear_family_spouse(family_gedcom_id, which)
--      Clears husband or wife on a family without deleting children.
--
-- Safe to re-run. Run after v13 / v13b / v13c.
-- ============================================================

CREATE OR REPLACE FUNCTION public.admin_audit_generation_inversions()
RETURNS TABLE (
  person_gedcom_id TEXT,
  person_name TEXT,
  family_gedcom_id TEXT,
  spouse_role TEXT,
  reason TEXT,
  detail TEXT
) AS $$
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  RETURN QUERY
  WITH spouse_roles AS (
    SELECT
      f.id AS family_id,
      f.gedcom_id AS family_gedcom_id,
      i.id AS person_id,
      i.gedcom_id AS person_gedcom_id,
      trim(coalesce(i.first_name, '') || ' ' || coalesce(i.last_name, '')) AS person_name,
      CASE
        WHEN f.husband_id = i.id THEN 'husband'
        ELSE 'wife'
      END AS spouse_role
    FROM public.families f
    JOIN public.individuals i ON i.id = f.husband_id OR i.id = f.wife_id
  ),
  child_links AS (
    SELECT
      fm.individual_id,
      fm.family_id,
      f.gedcom_id AS family_gedcom_id
    FROM public.family_members fm
    JOIN public.families f ON f.id = fm.family_id
    WHERE fm.role = 'child'
  ),
  -- Case A: spouse on a family where they are also a child
  case_a AS (
    SELECT
      s.person_gedcom_id,
      s.person_name,
      s.family_gedcom_id,
      s.spouse_role,
      'spouse_on_own_child_family'::TEXT AS reason,
      (s.person_name || ' is ' || s.spouse_role || ' on ' || s.family_gedcom_id
        || ' and also a child there')::TEXT AS detail
    FROM spouse_roles s
    JOIN child_links c
      ON c.individual_id = s.person_id
     AND c.family_id = s.family_id
  ),
  -- Case B: marriage family lists a sibling (shared parent family) as a child
  case_b AS (
    SELECT DISTINCT
      s.person_gedcom_id,
      s.person_name,
      s.family_gedcom_id,
      s.spouse_role,
      'sibling_as_child_of_marriage'::TEXT AS reason,
      (s.person_name || '''s marriage ' || s.family_gedcom_id
        || ' lists sibling ' || coalesce(sib.gedcom_id, '?')
        || ' (' || trim(coalesce(sib.first_name, '') || ' ' || coalesce(sib.last_name, ''))
        || ') as a child')::TEXT AS detail
    FROM spouse_roles s
    JOIN child_links my_parent
      ON my_parent.individual_id = s.person_id
    JOIN child_links sib_link
      ON sib_link.family_id = my_parent.family_id
     AND sib_link.individual_id <> s.person_id
    JOIN child_links as_child_here
      ON as_child_here.family_id = s.family_id
     AND as_child_here.individual_id = sib_link.individual_id
    JOIN public.individuals sib ON sib.id = sib_link.individual_id
  )
  SELECT * FROM case_a
  UNION ALL
  SELECT * FROM case_b
  ORDER BY 2, 3, 5;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Clear husband or wife on a family (keeps children / other spouse)
CREATE OR REPLACE FUNCTION public.admin_clear_family_spouse(
  family_gedcom_id TEXT,
  which_spouse TEXT  -- 'husband' | 'wife'
)
RETURNS JSON AS $$
DECLARE
  fam_uuid UUID;
  cleared_person UUID;
  cleared_gedcom TEXT;
  v_which TEXT := lower(trim(which_spouse));
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  IF v_which NOT IN ('husband', 'wife') THEN
    RETURN json_build_object('success', false, 'error', 'which_spouse must be husband or wife');
  END IF;

  SELECT id INTO fam_uuid FROM public.families WHERE gedcom_id = family_gedcom_id LIMIT 1;
  IF fam_uuid IS NULL THEN
    RETURN json_build_object('success', false, 'error', 'Family not found');
  END IF;

  IF v_which = 'husband' THEN
    SELECT husband_id INTO cleared_person FROM public.families WHERE id = fam_uuid;
    UPDATE public.families SET husband_id = NULL, updated_at = now() WHERE id = fam_uuid;
  ELSE
    SELECT wife_id INTO cleared_person FROM public.families WHERE id = fam_uuid;
    UPDATE public.families SET wife_id = NULL, updated_at = now() WHERE id = fam_uuid;
  END IF;

  IF cleared_person IS NOT NULL THEN
    SELECT gedcom_id INTO cleared_gedcom FROM public.individuals WHERE id = cleared_person;
  END IF;

  RETURN json_build_object(
    'success', true,
    'family', family_gedcom_id,
    'cleared_role', v_which,
    'cleared_person', cleared_gedcom
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

GRANT EXECUTE ON FUNCTION public.admin_audit_generation_inversions() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_family_spouse(TEXT, TEXT) TO authenticated;
