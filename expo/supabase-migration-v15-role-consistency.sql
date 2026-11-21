-- ============================================================
-- Tekna migration v15
-- Role consistency audits + safe heals
-- Run after v14. Safe to re-run.
--
-- Canonical model:
--   Spouses  → families.husband_id / wife_id  (exact gedcom_id, no @ strip)
--   Children → family_members.role = 'child'
-- Spouse-role rows in family_members are non-canonical noise.
-- Bare I123 and @I123@ stay DIFFERENT people — never normalize across @.
-- ============================================================

-- ------------------------------------------------------------
-- Audit: families ↔ family_members drift + empty shells
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_audit_role_consistency()
RETURNS TABLE (
  issue_type TEXT,
  family_gedcom_id TEXT,
  person_gedcom_id TEXT,
  detail TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  RETURN QUERY
  -- Broken husband FK
  SELECT
    'broken_husband_fk'::TEXT,
    f.gedcom_id,
    NULL::TEXT,
    'families.husband_id points at missing individual'::TEXT
  FROM public.families f
  WHERE f.husband_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.husband_id)

  UNION ALL

  SELECT
    'broken_wife_fk'::TEXT,
    f.gedcom_id,
    NULL::TEXT,
    'families.wife_id points at missing individual'::TEXT
  FROM public.families f
  WHERE f.wife_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.wife_id)

  UNION ALL

  -- Non-canonical spouse-role membership (tree load ignores these)
  SELECT
    'stale_spouse_member_row'::TEXT,
    f.gedcom_id,
    i.gedcom_id,
    ('family_members has role=' || fm.role || ' but spouses live on families.*_id')::TEXT
  FROM public.family_members fm
  JOIN public.families f ON f.id = fm.family_id
  JOIN public.individuals i ON i.id = fm.individual_id
  WHERE lower(fm.role) IN ('husband', 'wife', 'spouse')

  UNION ALL

  -- Person is both spouse column AND child on same family
  SELECT
    'spouse_and_child_same_family'::TEXT,
    f.gedcom_id,
    i.gedcom_id,
    'Person is husband/wife on family and also a child member'::TEXT
  FROM public.families f
  JOIN public.individuals i ON i.id = f.husband_id OR i.id = f.wife_id
  JOIN public.family_members fm
    ON fm.family_id = f.id
   AND fm.individual_id = i.id
   AND fm.role = 'child'

  -- NOTE: parentless / children-only / empty families are normal at tree edges
  -- when ancestors are unknown. They are NOT bad links and are omitted here.

  ORDER BY 1, 2, 3;
END;
$$;

-- Claim pointers that don't resolve (exact gedcom_id only)
CREATE OR REPLACE FUNCTION public.admin_audit_claim_integrity()
RETURNS TABLE (
  user_id UUID,
  email TEXT,
  claimed_gedcom_id TEXT,
  issue TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  RETURN QUERY
  SELECT
    p.id,
    u.email::TEXT,
    p.claimed_gedcom_id,
    CASE
      WHEN p.claimed_gedcom_id IS NULL OR trim(p.claimed_gedcom_id) = '' THEN 'empty_claim'
      WHEN NOT EXISTS (
        SELECT 1 FROM public.individuals i
        WHERE i.gedcom_id = trim(p.claimed_gedcom_id)
      ) THEN 'claim_missing_person'
      ELSE 'ok'
    END AS issue
  FROM public.profiles p
  LEFT JOIN auth.users u ON u.id = p.id
  WHERE p.claimed_gedcom_id IS NOT NULL
    AND trim(p.claimed_gedcom_id) <> ''
    AND NOT EXISTS (
      SELECT 1 FROM public.individuals i
      WHERE i.gedcom_id = trim(p.claimed_gedcom_id)
    );
END;
$$;

-- Heal: clear broken spouse FKs + drop non-canonical spouse member rows.
-- dry_run=true returns what would change without writing.
CREATE OR REPLACE FUNCTION public.admin_heal_role_consistency(
  dry_run BOOLEAN DEFAULT true
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  broken_h INT := 0;
  broken_w INT := 0;
  stale_members INT := 0;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  SELECT COUNT(*) INTO broken_h
  FROM public.families f
  WHERE f.husband_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.husband_id);

  SELECT COUNT(*) INTO broken_w
  FROM public.families f
  WHERE f.wife_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.wife_id);

  SELECT COUNT(*) INTO stale_members
  FROM public.family_members fm
  WHERE lower(fm.role) IN ('husband', 'wife', 'spouse');

  IF dry_run THEN
    RETURN json_build_object(
      'success', true,
      'dry_run', true,
      'would_clear_broken_husband_fk', broken_h,
      'would_clear_broken_wife_fk', broken_w,
      'would_delete_stale_spouse_member_rows', stale_members
    );
  END IF;

  UPDATE public.families f
  SET husband_id = NULL, updated_at = now()
  WHERE f.husband_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.husband_id);

  UPDATE public.families f
  SET wife_id = NULL, updated_at = now()
  WHERE f.wife_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.individuals i WHERE i.id = f.wife_id);

  DELETE FROM public.family_members fm
  WHERE lower(fm.role) IN ('husband', 'wife', 'spouse');
  GET DIAGNOSTICS stale_members = ROW_COUNT;

  RETURN json_build_object(
    'success', true,
    'dry_run', false,
    'cleared_broken_husband_fk', broken_h,
    'cleared_broken_wife_fk', broken_w,
    'deleted_stale_spouse_member_rows', stale_members
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Delete empty shells only (no parents, no children). Never touches people.
CREATE OR REPLACE FUNCTION public.admin_sweep_empty_families(
  dry_run BOOLEAN DEFAULT true
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  empty_count INT := 0;
  deleted_count INT := 0;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  SELECT COUNT(*) INTO empty_count
  FROM public.families f
  WHERE f.husband_id IS NULL
    AND f.wife_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.family_members fm
      WHERE fm.family_id = f.id AND fm.role = 'child'
    );

  IF dry_run THEN
    RETURN json_build_object(
      'success', true,
      'dry_run', true,
      'would_delete_empty_families', empty_count
    );
  END IF;

  -- Orphan member rows on those families first (any role)
  DELETE FROM public.family_members fm
  USING public.families f
  WHERE fm.family_id = f.id
    AND f.husband_id IS NULL
    AND f.wife_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.family_members c
      WHERE c.family_id = f.id AND c.role = 'child'
    );

  DELETE FROM public.families f
  WHERE f.husband_id IS NULL
    AND f.wife_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.family_members fm
      WHERE fm.family_id = f.id AND fm.role = 'child'
    );
  GET DIAGNOSTICS deleted_count = ROW_COUNT;

  RETURN json_build_object(
    'success', true,
    'dry_run', false,
    'deleted_empty_families', deleted_count
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Extend integrity summary with new counters
CREATE OR REPLACE FUNCTION public.admin_audit_integrity_summary()
RETURNS JSON AS $$
DECLARE
  result JSON;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  SELECT json_build_object(
    'success', true,
    'generated_at', now(),
    'counts', json_build_object(
      'individuals', (SELECT COUNT(*) FROM public.individuals),
      'families', (SELECT COUNT(*) FROM public.families),
      'family_members', (SELECT COUNT(*) FROM public.family_members),
      'children_in_multiple_families', (
        SELECT COUNT(*) FROM (
          SELECT fm.individual_id
          FROM public.family_members fm
          WHERE fm.role = 'child'
          GROUP BY fm.individual_id
          HAVING COUNT(DISTINCT fm.family_id) > 1
        ) t
      ),
      'parallel_parent_families', (
        SELECT COUNT(*) FROM (
          SELECT f.husband_id, f.wife_id
          FROM public.families f
          WHERE f.husband_id IS NOT NULL OR f.wife_id IS NOT NULL
          GROUP BY f.husband_id, f.wife_id
          HAVING COUNT(*) > 1
        ) t
      ),
      'duplicate_membership_rows', (
        SELECT COALESCE(SUM(cnt - 1), 0) FROM (
          SELECT COUNT(*) AS cnt
          FROM public.family_members
          GROUP BY family_id, individual_id, role
          HAVING COUNT(*) > 1
        ) d
      ),
      'orphan_member_rows', (
        SELECT COUNT(*)
        FROM public.family_members fm
        LEFT JOIN public.individuals i ON i.id = fm.individual_id
        LEFT JOIN public.families f ON f.id = fm.family_id
        WHERE i.id IS NULL OR f.id IS NULL
      ),
      'broken_spouse_fks', (
        SELECT COUNT(*)
        FROM public.families f
        LEFT JOIN public.individuals h ON h.id = f.husband_id
        LEFT JOIN public.individuals w ON w.id = f.wife_id
        WHERE (f.husband_id IS NOT NULL AND h.id IS NULL)
           OR (f.wife_id IS NOT NULL AND w.id IS NULL)
      ),
      'stale_spouse_member_rows', (
        SELECT COUNT(*)
        FROM public.family_members fm
        WHERE lower(fm.role) IN ('husband', 'wife', 'spouse')
      ),
      'spouse_and_child_same_family', (
        SELECT COUNT(*)
        FROM public.families f
        JOIN public.individuals i ON i.id = f.husband_id OR i.id = f.wife_id
        JOIN public.family_members fm
          ON fm.family_id = f.id
         AND fm.individual_id = i.id
         AND fm.role = 'child'
      ),
      'empty_families', (
        SELECT COUNT(*)
        FROM public.families f
        WHERE f.husband_id IS NULL
          AND f.wife_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.family_members fm
            WHERE fm.family_id = f.id AND fm.role = 'child'
          )
      ),
      'children_only_families', (
        SELECT COUNT(*)
        FROM public.families f
        WHERE f.husband_id IS NULL
          AND f.wife_id IS NULL
          AND EXISTS (
            SELECT 1 FROM public.family_members fm
            WHERE fm.family_id = f.id AND fm.role = 'child'
          )
      ),
      'broken_claims', (
        SELECT COUNT(*)
        FROM public.profiles p
        WHERE p.claimed_gedcom_id IS NOT NULL
          AND trim(p.claimed_gedcom_id) <> ''
          AND NOT EXISTS (
            SELECT 1 FROM public.individuals i
            WHERE i.gedcom_id = trim(p.claimed_gedcom_id)
          )
      ),
      'duplicate_people_name_birth', (
        SELECT COUNT(*) FROM (
          SELECT 1
          FROM public.individuals
          WHERE coalesce(trim(first_name), '') <> '' OR coalesce(trim(last_name), '') <> ''
          GROUP BY lower(trim(coalesce(first_name, ''))),
                   lower(trim(coalesce(last_name, ''))),
                   birth_date
          HAVING COUNT(*) > 1
        ) t
      ),
      'duplicate_note_texts', (
        SELECT COUNT(*) FROM (
          SELECT 1
          FROM public.individuals
          WHERE notes IS NOT NULL AND trim(notes) <> ''
          GROUP BY notes
          HAVING COUNT(*) > 1
        ) t
      ),
      'families_with_no_parents', (
        SELECT COUNT(*)
        FROM public.families
        WHERE husband_id IS NULL AND wife_id IS NULL
      ),
      'families_with_no_children', (
        SELECT COUNT(*)
        FROM public.families f
        WHERE NOT EXISTS (
          SELECT 1 FROM public.family_members fm
          WHERE fm.family_id = f.id AND fm.role = 'child'
        )
      )
    )
  ) INTO result;

  RETURN result;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

GRANT EXECUTE ON FUNCTION public.admin_audit_role_consistency() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_audit_claim_integrity() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_heal_role_consistency(BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_sweep_empty_families(BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_audit_integrity_summary() TO authenticated;
