-- ============================================================
-- Tekna migration v16
-- Bad-link guards + bulk generation-inversion repair
-- Run after v14 + v15. Safe to re-run.
--
-- Exact gedcom_id only. Bare I123 ≠ @I123@.
-- ============================================================

-- Block: person cannot be a CHILD on a family where they are husband/wife.
CREATE OR REPLACE FUNCTION public.trg_prevent_child_who_is_spouse()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  fam public.families%ROWTYPE;
BEGIN
  IF NEW.role IS DISTINCT FROM 'child' THEN
    RETURN NEW;
  END IF;

  IF lower(coalesce(current_setting('tekna.allow_bad_links', true), '')) IN ('on', 'true', '1') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO fam FROM public.families WHERE id = NEW.family_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF fam.husband_id = NEW.individual_id OR fam.wife_id = NEW.individual_id THEN
    RAISE EXCEPTION
      'Bad link blocked: this person is already a spouse on family %. Clear the spouse role before linking as a child, or set tekna.allow_bad_links=on for an intentional override.',
      fam.gedcom_id;
  END IF;

  -- Block sibling-of-spouse listed as offspring of that marriage.
  IF EXISTS (
    SELECT 1
    FROM public.family_members me
    JOIN public.family_members them
      ON them.family_id = me.family_id
     AND them.role = 'child'
     AND me.role = 'child'
    WHERE me.individual_id IN (fam.husband_id, fam.wife_id)
      AND them.individual_id = NEW.individual_id
      AND me.family_id <> NEW.family_id
  ) THEN
    RAISE EXCEPTION
      'Bad link blocked: this person is a sibling of a spouse on family % (shared parent family). They should not be listed as a child of that marriage. Override: SELECT set_config(''tekna.allow_bad_links'', ''on'', true);',
      fam.gedcom_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS family_members_prevent_child_who_is_spouse ON public.family_members;
CREATE TRIGGER family_members_prevent_child_who_is_spouse
  BEFORE INSERT OR UPDATE OF individual_id, family_id, role ON public.family_members
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_prevent_child_who_is_spouse();

-- Block: cannot set husband/wife to someone who is already a child on that family.
CREATE OR REPLACE FUNCTION public.trg_prevent_spouse_who_is_child()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF lower(coalesce(current_setting('tekna.allow_bad_links', true), '')) IN ('on', 'true', '1') THEN
    RETURN NEW;
  END IF;

  IF NEW.husband_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.family_members fm
    WHERE fm.family_id = NEW.id
      AND fm.individual_id = NEW.husband_id
      AND fm.role = 'child'
  ) THEN
    RAISE EXCEPTION
      'Bad link blocked: husband is already a child on family %. Clear the child link or spouse assignment. Override: tekna.allow_bad_links=on',
      NEW.gedcom_id;
  END IF;

  IF NEW.wife_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.family_members fm
    WHERE fm.family_id = NEW.id
      AND fm.individual_id = NEW.wife_id
      AND fm.role = 'child'
  ) THEN
    RAISE EXCEPTION
      'Bad link blocked: wife is already a child on family %. Clear the child link or spouse assignment. Override: tekna.allow_bad_links=on',
      NEW.gedcom_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS families_prevent_spouse_who_is_child ON public.families;
CREATE TRIGGER families_prevent_spouse_who_is_child
  BEFORE INSERT OR UPDATE OF husband_id, wife_id ON public.families
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_prevent_spouse_who_is_child();

-- Harden admin_link_child with the same checks (exact ids).
CREATE OR REPLACE FUNCTION public.admin_link_child(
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
  fam public.families%ROWTYPE;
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

  SELECT * INTO fam FROM public.families WHERE id = fam_uuid;

  IF fam.husband_id = child_uuid OR fam.wife_id = child_uuid THEN
    RETURN json_build_object(
      'success', false,
      'error', 'Bad link: person is already a spouse on this family — clear spouse role first'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.family_members me
    JOIN public.family_members them
      ON them.family_id = me.family_id
     AND them.role = 'child'
     AND me.role = 'child'
    WHERE me.individual_id IN (fam.husband_id, fam.wife_id)
      AND them.individual_id = child_uuid
      AND me.family_id <> fam_uuid
  ) THEN
    RETURN json_build_object(
      'success', false,
      'error', 'Bad link: person is a sibling of a spouse on this marriage — not an offspring'
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.family_members
    WHERE family_id = fam_uuid AND individual_id = child_uuid AND role = 'child'
  ) THEN
    RETURN json_build_object('success', true, 'already_linked', true, 'child', fam.gedcom_id);
  END IF;

  INSERT INTO public.family_members (family_id, individual_id, role)
  VALUES (fam_uuid, child_uuid, 'child');

  RETURN json_build_object(
    'success', true,
    'already_linked', false,
    'child', child_gedcom_id,
    'family', family_gedcom_id
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Bulk: fix every generation inversion (spouse-on-parent + sibling-as-child).
-- dry_run=true lists people that would be fixed; false applies admin_fix_person_generation_links.
CREATE OR REPLACE FUNCTION public.admin_fix_all_generation_inversions(
  dry_run BOOLEAN DEFAULT true,
  result_limit INT DEFAULT 200
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  lim INT := LEAST(GREATEST(COALESCE(result_limit, 200), 1), 1000);
  rec RECORD;
  step JSON;
  people JSONB := '[]'::JSONB;
  fixed INT := 0;
  failed INT := 0;
  actions_total INT := 0;
BEGIN
  IF NOT public.require_admin_or_sql() THEN
    RETURN json_build_object('success', false, 'error', 'Forbidden');
  END IF;

  FOR rec IN
    SELECT DISTINCT person_gedcom_id, person_name
    FROM public.admin_audit_generation_inversions()
    ORDER BY person_name, person_gedcom_id
    LIMIT lim
  LOOP
    IF dry_run THEN
      people := people || jsonb_build_array(jsonb_build_object(
        'person', rec.person_gedcom_id,
        'name', rec.person_name
      ));
      CONTINUE;
    END IF;

    step := public.admin_fix_person_generation_links(rec.person_gedcom_id);
    IF coalesce((step->>'success')::boolean, false) THEN
      fixed := fixed + 1;
      actions_total := actions_total + coalesce((step->>'action_count')::INT, 0);
      people := people || jsonb_build_array(jsonb_build_object(
        'person', rec.person_gedcom_id,
        'name', rec.person_name,
        'action_count', coalesce((step->>'action_count')::INT, 0),
        'already_clean', coalesce((step->>'already_clean')::boolean, false)
      ));
    ELSE
      failed := failed + 1;
      people := people || jsonb_build_array(jsonb_build_object(
        'person', rec.person_gedcom_id,
        'name', rec.person_name,
        'error', step->>'error'
      ));
    END IF;
  END LOOP;

  RETURN json_build_object(
    'success', true,
    'dry_run', dry_run,
    'people_count', jsonb_array_length(people),
    'fixed', fixed,
    'failed', failed,
    'actions_total', actions_total,
    'people', people
  );
EXCEPTION WHEN OTHERS THEN
  RETURN json_build_object('success', false, 'error', SQLERRM);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_link_child(TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_fix_all_generation_inversions(BOOLEAN, INT) TO authenticated;
