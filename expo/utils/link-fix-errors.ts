/**
 * Cloud/local mutations often race: local upsert already removed the link,
 * then the admin RPC reports "not found". Treat those as success.
 */
export function isAlreadyAppliedError(error: string | null | undefined): boolean {
  if (!error) return false;
  const e = error.toLowerCase();
  return (
    e.includes('no child link found') ||
    e.includes('already') ||
    e.includes('not a spouse') ||
    e.includes('is not a spouse') ||
    e.includes('person is not a spouse') ||
    e.includes('no longer') ||
    e.includes('not found for that family') ||
    e.includes('nothing to clear') ||
    e.includes('already cleared') ||
    e.includes('already unlinked') ||
    e.includes('already linked')
  );
}

export function okOrAlreadyApplied(result: {
  success: boolean;
  error?: string;
}): { success: true } | { success: false; error: string } {
  if (result.success) return { success: true };
  if (isAlreadyAppliedError(result.error)) return { success: true };
  return { success: false, error: result.error ?? 'Unknown error' };
}
