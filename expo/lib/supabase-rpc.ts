import { supabase } from './supabase';

export async function setProfileFullName(fullName: string): Promise<{ success: boolean; error?: string; userId?: string }> {
  const { data, error } = await supabase.rpc('set_profile_full_name', { full_name: fullName });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string; user_id?: string };
  if (!result.success) return { success: false, error: result.error };
  return { success: true, userId: result.user_id };
}

export async function notifyAdminsAccessRequest(userId: string): Promise<void> {
  try {
    const { data, error } = await supabase.functions.invoke('notify-admins-access-request', {
      body: { user_id: userId },
    });
    if (error) {
      console.warn('[RPC] notify-admins-access-request failed:', error.message);
      return;
    }
    console.log('[RPC] notify-admins-access-request:', data);
  } catch (e) {
    console.warn('[RPC] notify-admins-access-request error:', e);
  }
}

export async function flushPendingAccessNotifications(): Promise<void> {
  try {
    const { data, error } = await supabase.functions.invoke('notify-admins-access-request', {
      body: { flush_pending: true },
    });
    if (error) {
      console.warn('[RPC] flush pending access notifications failed:', error.message);
      return;
    }
    console.log('[RPC] flush pending access notifications:', data);
  } catch (e) {
    console.warn('[RPC] flush pending access notifications error:', e);
  }
}

/** Self-service account deletion (App Store Guideline 5.1.1). */
export async function deleteMyAccount(): Promise<{ success: boolean; error?: string }> {
  try {
    const { data, error } = await supabase.functions.invoke('delete-my-account', {
      body: {},
    });
    if (!error && data && typeof data === 'object' && (data as { success?: boolean }).success) {
      return { success: true };
    }
    const message =
      error?.message ||
      (data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : 'Failed to delete account');
    return { success: false, error: message };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function adminDeleteUser(targetUserId: string): Promise<{ success: boolean; error?: string }> {
  try {
    const { data, error } = await supabase.functions.invoke('admin-delete-user', {
      body: { user_id: targetUserId },
    });

    if (!error && data && typeof data === 'object' && (data as { success?: boolean }).success) {
      return { success: true };
    }

    const edgeMessage =
      error?.message ||
      (data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : null);

    // Fallback to RPC if edge function is unavailable
    const { data: rpcData, error: rpcError } = await supabase.rpc('admin_delete_user', {
      target_user_id: targetUserId,
    });
    if (rpcError) {
      return { success: false, error: edgeMessage ?? rpcError.message };
    }
    const result = rpcData as { success: boolean; error?: string };
    if (!result.success) {
      return { success: false, error: result.error ?? edgeMessage ?? 'Delete failed' };
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function submitIdentityClaim(gedcomId: string): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('submit_identity_claim', { gedcom_id: gedcomId });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function clearIdentityClaim(): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('clear_identity_claim');
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function adminResetUserClaim(targetUserId: string): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_reset_user_claim', { target_user_id: targetUserId });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function registerPushToken(
  expoPushToken: string,
  platform: string
): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('register_push_token', {
    p_expo_push_token: expoPushToken,
    p_platform: platform,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function updateProfileDisplayName(
  displayName: string
): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('update_profile_display_name', {
    display_name: displayName,
  });
  if (error) {
    // Fallback for projects that have not applied v8 yet
    const fallback = await setProfileFullName(displayName);
    return fallback.success ? { success: true } : { success: false, error: error.message };
  }
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function getNextGedcomId(
  prefix: 'I' | 'F'
): Promise<{ success: boolean; gedcomId?: string; error?: string }> {
  const { data, error } = await supabase.rpc('get_next_gedcom_id', {
    id_prefix: prefix,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; gedcom_id?: string; error?: string };
  if (!result.success || !result.gedcom_id) {
    return { success: false, error: result.error ?? 'Failed to allocate ID' };
  }
  return { success: true, gedcomId: result.gedcom_id };
}

export async function unregisterPushToken(expoPushToken: string): Promise<void> {
  await supabase.rpc('unregister_push_token', { p_expo_push_token: expoPushToken });
}

export interface AdminUserRow {
  id: string;
  email: string | null;
  full_name: string | null;
  is_enabled: boolean;
  is_admin: boolean;
  created_at: string | null;
  email_confirmed: boolean;
  last_sign_in_at: string | null;
  claimed_gedcom_id: string | null;
  claimed_person_name: string | null;
}

export async function adminListUsersWithEmail(): Promise<{ users: AdminUserRow[]; error?: string }> {
  try {
    const { data, error } = await supabase.functions.invoke('admin-list-users', { body: {} });
    const users = data && typeof data === 'object' && 'users' in data
      ? (data as { users?: AdminUserRow[] }).users
      : undefined;
    if (!error && Array.isArray(users)) {
      return { users };
    }
  } catch (e) {
    console.warn('[RPC] admin-list-users failed, falling back to RPC:', e);
  }

  const { data, error } = await supabase.rpc('admin_list_users_with_email');
  if (error) return { users: [], error: error.message };
  return { users: (data ?? []) as AdminUserRow[] };
}

export interface AdminIndividualRow {
  gedcom_id: string;
  first_name: string | null;
  last_name: string | null;
  gender: string | null;
  birth_date: string | null;
  birth_place: string | null;
  death_date: string | null;
  death_place: string | null;
  notes: string | null;
}

export async function adminSearchIndividuals(
  query: string,
  limit = 30
): Promise<{ rows: AdminIndividualRow[]; error?: string }> {
  const { data, error } = await supabase.rpc('admin_search_individuals', {
    search_query: query,
    result_limit: limit,
  });
  if (error) return { rows: [], error: error.message };
  return { rows: (data ?? []) as AdminIndividualRow[] };
}

export async function adminUpdateIndividual(
  gedcomId: string,
  fields: Record<string, string | null>
): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_update_individual', {
    target_gedcom_id: gedcomId,
    fields,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function adminDeleteIndividual(gedcomId: string): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_delete_individual', {
    target_gedcom_id: gedcomId,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function searchIndividualsServer(
  query: string,
  limit = 50
): Promise<{ rows: AdminIndividualRow[]; error?: string }> {
  const { data, error } = await supabase.rpc('search_individuals', {
    search_query: query,
    result_limit: limit,
  });
  if (error) return { rows: [], error: error.message };
  return { rows: (data ?? []) as AdminIndividualRow[] };
}

export async function adminMergeIndividuals(
  keepGedcomId: string,
  mergeGedcomId: string
): Promise<{ success: boolean; error?: string; familiesCollapsed?: number }> {
  const { data, error } = await supabase.rpc('admin_merge_individuals', {
    keep_gedcom_id: keepGedcomId,
    merge_gedcom_id: mergeGedcomId,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string; families_collapsed?: number };
  if (!result.success) return { success: false, error: result.error };
  return { success: true, familiesCollapsed: result.families_collapsed ?? 0 };
}

export async function adminMergeFamilies(
  keepGedcomId: string,
  mergeGedcomId: string
): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_merge_families', {
    keep_gedcom_id: keepGedcomId,
    merge_gedcom_id: mergeGedcomId,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function adminDeleteFamily(gedcomId: string): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_delete_family', {
    target_gedcom_id: gedcomId,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

export async function adminUpdateFamily(params: {
  gedcomId: string;
  husbandGedcomId?: string | null;
  wifeGedcomId?: string | null;
  marriageDate?: string | null;
  marriagePlace?: string | null;
  clearHusband?: boolean;
  clearWife?: boolean;
}): Promise<{ success: boolean; error?: string }> {
  const { data, error } = await supabase.rpc('admin_update_family', {
    target_gedcom_id: params.gedcomId,
    set_husband_gedcom_id: params.husbandGedcomId ?? null,
    set_wife_gedcom_id: params.wifeGedcomId ?? null,
    set_marriage_date: params.marriageDate ?? null,
    set_marriage_place: params.marriagePlace ?? null,
    clear_husband: params.clearHusband ?? false,
    clear_wife: params.clearWife ?? false,
  });
  if (error) return { success: false, error: error.message };
  const result = data as { success: boolean; error?: string };
  return result.success ? { success: true } : { success: false, error: result.error };
}

// --- Data integrity (v13) -------------------------------------------------

export type AuditIntegritySummary = {
  success: boolean;
  error?: string;
  generated_at?: string;
  counts?: Record<string, number>;
};

export async function adminAuditIntegritySummary(): Promise<AuditIntegritySummary> {
  const { data, error } = await supabase.rpc('admin_audit_integrity_summary');
  if (error) return { success: false, error: error.message };
  return data as AuditIntegritySummary;
}

async function adminJsonRpc(
  fn: string,
  args: Record<string, unknown> = {}
): Promise<{ success: boolean; error?: string; raw?: Record<string, unknown> }> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) return { success: false, error: error.message };
  const result = (data ?? {}) as { success?: boolean; error?: string };
  if (result.success === false) {
    return { success: false, error: result.error ?? 'Unknown error', raw: data as Record<string, unknown> };
  }
  return { success: true, raw: data as Record<string, unknown> };
}

export async function adminUnlinkChild(childGedcomId: string, familyGedcomId: string) {
  return adminJsonRpc('admin_unlink_child', {
    child_gedcom_id: childGedcomId,
    family_gedcom_id: familyGedcomId,
  });
}

export async function adminLinkChild(childGedcomId: string, familyGedcomId: string) {
  return adminJsonRpc('admin_link_child', {
    child_gedcom_id: childGedcomId,
    family_gedcom_id: familyGedcomId,
  });
}

export async function adminMoveChild(
  childGedcomId: string,
  fromFamilyGedcomId: string,
  toFamilyGedcomId: string
) {
  return adminJsonRpc('admin_move_child', {
    child_gedcom_id: childGedcomId,
    from_family_gedcom_id: fromFamilyGedcomId,
    to_family_gedcom_id: toFamilyGedcomId,
  });
}

export async function adminKeepOnlyChildFamily(childGedcomId: string, keepFamilyGedcomId: string) {
  return adminJsonRpc('admin_keep_only_child_family', {
    child_gedcom_id: childGedcomId,
    keep_family_gedcom_id: keepFamilyGedcomId,
  });
}

export async function adminSetNotes(gedcomId: string, notes: string) {
  return adminJsonRpc('admin_set_notes', {
    target_gedcom_id: gedcomId,
    new_notes: notes,
  });
}

export async function adminMoveNotes(
  fromGedcomId: string,
  toGedcomId: string,
  clearSource = true,
  appendIfTargetHasNotes = true
) {
  return adminJsonRpc('admin_move_notes', {
    from_gedcom_id: fromGedcomId,
    to_gedcom_id: toGedcomId,
    clear_source: clearSource,
    append_if_target_has_notes: appendIfTargetHasNotes,
  });
}

export async function adminDedupeFamilyMembers() {
  return adminJsonRpc('admin_dedupe_family_members');
}

export async function adminCollapseAllParallelFamilies() {
  return adminJsonRpc('admin_collapse_all_parallel_families');
}

/** Name+birth+last-name groups. Flag at-vs-bare collisions for manual review — do not auto-merge. */
export async function adminAuditDuplicatePeopleStrong() {
  const { data, error } = await supabase.rpc('admin_audit_duplicate_people_strong');
  if (error) return { success: false as const, error: error.message, rows: [] as unknown[] };
  return { success: true as const, rows: (data ?? []) as unknown[] };
}

/** Same-number @I123@ vs I123 pairs. Usually DIFFERENT people (Tekna recycled the number). */
export async function adminAuditGedcomIdCollisions() {
  const { data, error } = await supabase.rpc('admin_audit_gedcom_id_collisions');
  if (error) return { success: false as const, error: error.message, rows: [] as unknown[] };
  return { success: true as const, rows: (data ?? []) as unknown[] };
}

/** True-dupe candidates: same name+birth AND shared spouse / parent family / child. */
export async function adminAuditLikelyTrueDuplicates() {
  const { data, error } = await supabase.rpc('admin_audit_likely_true_duplicates');
  if (error) return { success: false as const, error: error.message, rows: [] as unknown[] };
  return { success: true as const, rows: (data ?? []) as unknown[] };
}

export type GenerationInversionAuditRow = {
  person_gedcom_id: string;
  person_name: string;
  family_gedcom_id: string;
  spouse_role: string;
  reason: string;
  detail: string;
};

/** Spouse on own parent family, or marriage listing siblings as children. */
export async function adminAuditGenerationInversions() {
  const { data, error } = await supabase.rpc('admin_audit_generation_inversions');
  if (error) {
    return { success: false as const, error: error.message, rows: [] as GenerationInversionAuditRow[] };
  }
  return { success: true as const, rows: (data ?? []) as GenerationInversionAuditRow[] };
}

export async function adminClearFamilySpouse(familyGedcomId: string, which: 'husband' | 'wife') {
  return adminJsonRpc('admin_clear_family_spouse', {
    family_gedcom_id: familyGedcomId,
    which_spouse: which,
  });
}

export type GenerationLinkFixAction = {
  type: 'clear_spouse' | 'unlink_child';
  family?: string;
  role?: 'husband' | 'wife';
  child?: string;
  label?: string;
  already_applied?: boolean;
};

/** Atomic cloud repair for one person. Requires migration v14. */
export async function adminFixPersonGenerationLinks(personGedcomId: string): Promise<{
  success: boolean;
  error?: string;
  missing?: boolean;
  alreadyClean?: boolean;
  actionCount?: number;
  personName?: string;
  actions?: GenerationLinkFixAction[];
}> {
  const { data, error } = await supabase.rpc('admin_fix_person_generation_links', {
    person_gedcom_id: personGedcomId,
  });
  if (error) {
    const msg = error.message ?? 'Cloud fix failed';
    const missing = /admin_fix_person_generation_links|schema cache|does not exist|PGRST202/i.test(msg);
    return { success: false, error: msg, missing };
  }
  const result = (data ?? {}) as {
    success?: boolean;
    error?: string;
    already_clean?: boolean;
    action_count?: number;
    person_name?: string;
    actions?: GenerationLinkFixAction[];
  };
  if (result.success === false) {
    return { success: false, error: result.error ?? 'Cloud fix failed' };
  }
  return {
    success: true,
    alreadyClean: !!result.already_clean,
    actionCount: result.action_count ?? result.actions?.length ?? 0,
    personName: result.person_name,
    actions: result.actions ?? [],
  };
}

export type MultiFamilyChildRow = {
  child_gedcom_id: string;
  first_name: string | null;
  last_name: string | null;
  birth_date: string | null;
  family_count: number;
  family_gedcom_ids: string[] | null;
  parent_pairs: string[] | null;
};

export async function adminAuditMultiFamilyChildren(): Promise<{
  success: boolean;
  error?: string;
  rows: MultiFamilyChildRow[];
}> {
  const { data, error } = await supabase.rpc('admin_audit_multi_family_children');
  if (error) return { success: false, error: error.message, rows: [] };
  return { success: true, rows: (data ?? []) as MultiFamilyChildRow[] };
}

export type RoleConsistencyRow = {
  issue_type: string;
  family_gedcom_id: string | null;
  person_gedcom_id: string | null;
  detail: string | null;
};

export type ClaimIntegrityRow = {
  user_id: string;
  email: string | null;
  claimed_gedcom_id: string | null;
  issue: string;
};

export async function adminAuditRoleConsistency() {
  const { data, error } = await supabase.rpc('admin_audit_role_consistency');
  if (error) {
    return { success: false as const, error: error.message, rows: [] as RoleConsistencyRow[] };
  }
  return { success: true as const, rows: (data ?? []) as RoleConsistencyRow[] };
}

export async function adminAuditClaimIntegrity() {
  const { data, error } = await supabase.rpc('admin_audit_claim_integrity');
  if (error) {
    return { success: false as const, error: error.message, rows: [] as ClaimIntegrityRow[] };
  }
  return { success: true as const, rows: (data ?? []) as ClaimIntegrityRow[] };
}

export async function adminHealRoleConsistency(dryRun = true) {
  return adminJsonRpc('admin_heal_role_consistency', { dry_run: dryRun });
}

export async function adminSweepEmptyFamilies(dryRun = true) {
  return adminJsonRpc('admin_sweep_empty_families', { dry_run: dryRun });
}

export async function adminFixAllGenerationInversions(dryRun = true, resultLimit = 200) {
  return adminJsonRpc('admin_fix_all_generation_inversions', {
    dry_run: dryRun,
    result_limit: resultLimit,
  });
}

export async function adminHealMultiParentChildren(dryRun = true, resultLimit = 300) {
  return adminJsonRpc('admin_heal_multi_parent_children', {
    dry_run: dryRun,
    result_limit: resultLimit,
  });
}
