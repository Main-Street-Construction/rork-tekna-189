-- ============================================================
-- Tekna migration v17
-- Heal children linked to more than one parent family
-- Run after v13+ (uses admin_unlink_child / collapse / dedupe).
-- Exact gedcom_id only. Bare I123 ≠ @I123@. Safe to re-run.
-- ============================================================

-- Safe bulk heal for multi-parent children:
--   1) dedupe exact family_members duplicates
--   2) collapse parallel families (same husband+wife pair)
--   3) for each remaining multi-parent child, keep the richest family
--      and unlink from other families ONLY when those families' parents
--      are a subset of the keep family's parents (or parentless).
-- Conflicting parent couples are left for manual review.
CREATE OR REPLACE FUNCTION public.admin_heal_multi_parent_children(
  dry_run BOOLEAN DEFAULT true,
  result_limit INT DEFAULT 300
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  lim INT := LEAST(GREATEST(COALESCE(result_limit, 300), 1), 2000);
  dedupe_result JSON;
  collapse_result JSON;
  child_rec RECORD;
  fam_rec RECORD;
  keep_gedcom TEXT;
  keep_h UUID;
  keep_w UUID;
  keep_score INT;
  cand_score INT;
  other_ok BOOLEAN;
  step JSON;
  fixed INT := 0;
  skipped INT := 0;
  unlinked_total INT := 0;
  samples JSONB := '[]'::JSONB;
  sample_count INT := 0;
  before_count INT;
  after_count INT;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  SELECT COUNT(*) INTO before_count FROM (
    SELECT fm.individual_id
    FROM public.family_members fm
    WHERE fm.role = 'child'
    GROUP BY fm.individual_id
    HAVING COUNT(DISTINCT fm.family_id) > 1
  ) t;

  IF dry_run THEN
    -- Preview only: classify without writing.
    FOR child_rec IN
      SELECT
        i.id AS child_uuid,
        i.gedcom_id AS child_gedcom,
        trim(coalesce(i.first_name, '') || ' ' || coalesce(i.last_name, '')) AS child_name,
        COUNT(DISTINCT fm.family_id)::INT AS family_count
      FROM public.family_members fm
      JOIN public.individuals i ON i.id = fm.individual_id
      WHERE fm.role = 'child'
      GROUP BY i.id, i.gedcom_id, i.first_name, i.last_name
      HAVING COUNT(DISTINCT fm.family_id) > 1
      ORDER BY family_count DESC, i.last_name, i.first_name
      LIMIT lim
    LOOP
      keep_gedcom := NULL;
      keep_h := NULL;
      keep_w := NULL;
      keep_score := -1;

      FOR fam_rec IN
        SELECT
          f.id AS fam_uuid,
          f.gedcom_id AS fam_gedcom,
          f.husband_id,
          f.wife_id,
          (
            SELECT COUNT(*)::INT FROM public.family_members c
            WHERE c.family_id = f.id AND c.role = 'child'
          ) AS child_count
        FROM public.family_members fm
        JOIN public.families f ON f.id = fm.family_id
        WHERE fm.individual_id = child_rec.child_uuid
          AND fm.role = 'child'
      LOOP
        cand_score :=
          (CASE WHEN fam_rec.husband_id IS NOT NULL THEN 100 ELSE 0 END)
          + (CASE WHEN fam_rec.wife_id IS NOT NULL THEN 100 ELSE 0 END)
          + LEAST(fam_rec.child_count, 50);
        IF cand_score > keep_score
           OR (cand_score = keep_score AND (keep_gedcom IS NULL OR fam_rec.fam_gedcom < keep_gedcom)) THEN
          keep_score := cand_score;
          keep_gedcom := fam_rec.fam_gedcom;
          keep_h := fam_rec.husband_id;
          keep_w := fam_rec.wife_id;
        END IF;
      END LOOP;

      other_ok := true;
      FOR fam_rec IN
        SELECT f.gedcom_id AS fam_gedcom, f.husband_id, f.wife_id
        FROM public.family_members fm
        JOIN public.families f ON f.id = fm.family_id
        WHERE fm.individual_id = child_rec.child_uuid
          AND fm.role = 'child'
          AND f.gedcom_id IS DISTINCT FROM keep_gedcom
      LOOP
        IF NOT (
          (fam_rec.husband_id IS NULL OR fam_rec.husband_id IS NOT DISTINCT FROM keep_h OR fam_rec.husband_id IS NOT DISTINCT FROM keep_w)
          AND (fam_rec.wife_id IS NULL OR fam_rec.wife_id IS NOT DISTINCT FROM keep_h OR fam_rec.wife_id IS NOT DISTINCT FROM keep_w)
        ) THEN
          other_ok := false;
          EXIT;
        END IF;
      END LOOP;

      IF other_ok AND keep_gedcom IS NOT NULL THEN
        fixed := fixed + 1;
      ELSE
        skipped := skipped + 1;
      END IF;

      IF sample_count < 40 THEN
        samples := samples || jsonb_build_array(jsonb_build_object(
          'child', child_rec.child_gedcom,
          'name', NULLIF(trim(child_rec.child_name), ''),
          'family_count', child_rec.family_count,
          'keep_family', keep_gedcom,
          'action', CASE WHEN other_ok THEN 'would_keep_only' ELSE 'needs_review' END
        ));
        sample_count := sample_count + 1;
      END IF;
    END LOOP;

    RETURN json_build_object(
      'success', true,
      'dry_run', true,
      'multi_parent_before', before_count,
      'would_auto_fix', fixed,
      'needs_review', skipped,
      'samples', samples,
      'note', 'Apply also runs dedupe + parallel-family collapse first.'
    );
  END IF;

  -- Apply path
  dedupe_result := public.admin_dedupe_family_members();
  collapse_result := public.admin_collapse_all_parallel_families();

  FOR child_rec IN
    SELECT
      i.id AS child_uuid,
      i.gedcom_id AS child_gedcom,
      trim(coalesce(i.first_name, '') || ' ' || coalesce(i.last_name, '')) AS child_name,
      COUNT(DISTINCT fm.family_id)::INT AS family_count
    FROM public.family_members fm
    JOIN public.individuals i ON i.id = fm.individual_id
    WHERE fm.role = 'child'
    GROUP BY i.id, i.gedcom_id, i.first_name, i.last_name
    HAVING COUNT(DISTINCT fm.family_id) > 1
    ORDER BY family_count DESC, i.last_name, i.first_name
    LIMIT lim
  LOOP
    keep_gedcom := NULL;
    keep_h := NULL;
    keep_w := NULL;
    keep_score := -1;

    FOR fam_rec IN
      SELECT
        f.id AS fam_uuid,
        f.gedcom_id AS fam_gedcom,
        f.husband_id,
        f.wife_id,
        (
          SELECT COUNT(*)::INT FROM public.family_members c
          WHERE c.family_id = f.id AND c.role = 'child'
        ) AS child_count
      FROM public.family_members fm
      JOIN public.families f ON f.id = fm.family_id
      WHERE fm.individual_id = child_rec.child_uuid
        AND fm.role = 'child'
    LOOP
      cand_score :=
        (CASE WHEN fam_rec.husband_id IS NOT NULL THEN 100 ELSE 0 END)
        + (CASE WHEN fam_rec.wife_id IS NOT NULL THEN 100 ELSE 0 END)
        + LEAST(fam_rec.child_count, 50);
      IF cand_score > keep_score
         OR (cand_score = keep_score AND (keep_gedcom IS NULL OR fam_rec.fam_gedcom < keep_gedcom)) THEN
        keep_score := cand_score;
        keep_gedcom := fam_rec.fam_gedcom;
        keep_h := fam_rec.husband_id;
        keep_w := fam_rec.wife_id;
      END IF;
    END LOOP;

    other_ok := true;
    FOR fam_rec IN
      SELECT f.gedcom_id AS fam_gedcom, f.husband_id, f.wife_id
      FROM public.family_members fm
      JOIN public.families f ON f.id = fm.family_id
      WHERE fm.individual_id = child_rec.child_uuid
        AND fm.role = 'child'
        AND f.gedcom_id IS DISTINCT FROM keep_gedcom
    LOOP
      IF NOT (
        (fam_rec.husband_id IS NULL OR fam_rec.husband_id IS NOT DISTINCT FROM keep_h OR fam_rec.husband_id IS NOT DISTINCT FROM keep_w)
        AND (fam_rec.wife_id IS NULL OR fam_rec.wife_id IS NOT DISTINCT FROM keep_h OR fam_rec.wife_id IS NOT DISTINCT FROM keep_w)
      ) THEN
        other_ok := false;
        EXIT;
      END IF;
    END LOOP;

    IF other_ok AND keep_gedcom IS NOT NULL THEN
      step := public.admin_keep_only_child_family(child_rec.child_gedcom, keep_gedcom);
      IF coalesce((step->>'success')::boolean, false) THEN
        fixed := fixed + 1;
        unlinked_total := unlinked_total + coalesce((step->>'removed_other_links')::INT, 0);
        IF sample_count < 40 THEN
          samples := samples || jsonb_build_array(jsonb_build_object(
            'child', child_rec.child_gedcom,
            'name', NULLIF(trim(child_rec.child_name), ''),
            'keep_family', keep_gedcom,
            'removed_other_links', coalesce((step->>'removed_other_links')::INT, 0),
            'action', 'kept_only'
          ));
          sample_count := sample_count + 1;
        END IF;
      ELSE
        skipped := skipped + 1;
        IF sample_count < 40 THEN
          samples := samples || jsonb_build_array(jsonb_build_object(
            'child', child_rec.child_gedcom,
            'action', 'error',
            'error', step->>'error'
          ));
          sample_count := sample_count + 1;
        END IF;
      END IF;
    ELSE
      skipped := skipped + 1;
      IF sample_count < 40 THEN
        samples := samples || jsonb_build_array(jsonb_build_object(
          'child', child_rec.child_gedcom,
          'name', NULLIF(trim(child_rec.child_name), ''),
          'family_count', child_rec.family_count,
          'keep_family', keep_gedcom,
          'action', 'needs_review'
        ));
        sample_count := sample_count + 1;
      END IF;
    END IF;
  END LOOP;

  SELECT COUNT(*) INTO after_count FROM (
    SELECT fm.individual_id
    FROM public.family_members fm
    WHERE fm.role = 'child'
    GROUP BY fm.individual_id
    HAVING COUNT(DISTINCT fm.family_id) > 1
  ) t;

  RETURN json_build_object(
    'success', true,
    'dry_run', false,
    'multi_parent_before', before_count,
    'multi_parent_after', after_count,
    'auto_fixed', fixed,
    'needs_review', skipped,
    'removed_other_links', unlinked_total,
    'dedupe', dedupe_result,
    'parallel_collapse', collapse_result,
    'samples', samples
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_heal_multi_parent_children(BOOLEAN, INT) TO authenticated;
