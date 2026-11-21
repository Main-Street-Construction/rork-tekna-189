/**
 * GEDCOM id helpers.
 *
 * Bare I123 (app-added) and @I123@ (GEDCOM import) are DIFFERENT people.
 * Never strip @ for cloud mutations or merges.
 */

/** Strip @ wrappers — display / soft UI only, not for DB identity. */
export function stripGedcomWrappers(id: string): string {
  return id.trim().replace(/^@/, '').replace(/@$/, '');
}

/** Exact id equality after trim (namespaces preserved). */
export function exactGedcomId(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  return a.trim() === b.trim();
}

/**
 * Soft local-tree match. Prefer exactGedcomId for mutations when both
 * bare and @-wrapped rows might exist.
 */
export function sameGedcomId(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  if (a.trim() === b.trim()) return true;
  return stripGedcomWrappers(a).toUpperCase() === stripGedcomWrappers(b).toUpperCase();
}

export function idInList(
  list: readonly string[] | null | undefined,
  target: string | null | undefined
): boolean {
  if (!list || !target) return false;
  return list.some((id) => exactGedcomId(id, target));
}

export function gedcomIdVariants(raw: string): string[] {
  const stripped = stripGedcomWrappers(raw);
  if (!stripped) return [];
  const upper = stripped.toUpperCase();
  const lower = stripped.toLowerCase();
  return Array.from(
    new Set([
      raw.trim(),
      stripped,
      upper,
      lower,
      `@${stripped}@`,
      `@${upper}@`,
      `@${lower}@`,
    ])
  );
}

/**
 * Look up a person. Exact key first so I123 never resolves to @I123@ when
 * both exist. Variant fallback is refused if both namespaces are present.
 */
export function lookupIndividual<T>(
  map: Map<string, T> | undefined | null,
  rawId: string | null | undefined
): { id: string; value: T } | null {
  if (!map || !rawId) return null;
  const trimmed = rawId.trim();
  if (!trimmed) return null;

  const exact = map.get(trimmed);
  if (exact !== undefined) return { id: trimmed, value: exact };

  const stripped = stripGedcomWrappers(trimmed);
  const wrapped = `@${stripped}@`;
  if (map.has(stripped) && map.has(wrapped)) {
    // Collision — do not guess across app vs import namespaces.
    return null;
  }

  for (const id of gedcomIdVariants(trimmed)) {
    if (id === trimmed) continue;
    const value = map.get(id);
    if (value !== undefined) return { id, value };
  }
  return null;
}

export function lookupFamily<T>(
  map: Map<string, T> | undefined | null,
  rawId: string | null | undefined
): { id: string; value: T } | null {
  return lookupIndividual(map, rawId);
}
