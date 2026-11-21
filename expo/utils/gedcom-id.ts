/** Normalize GEDCOM ids so I123 / @I123@ / i123 all resolve the same. */
export function stripGedcomWrappers(id: string): string {
  return id.trim().replace(/^@/, '').replace(/@$/, '');
}

export function sameGedcomId(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false;
  return stripGedcomWrappers(a).toUpperCase() === stripGedcomWrappers(b).toUpperCase();
}

export function idInList(
  list: readonly string[] | null | undefined,
  target: string | null | undefined
): boolean {
  if (!list || !target) return false;
  return list.some((id) => sameGedcomId(id, target));
}

export function gedcomIdVariants(raw: string): string[] {
  const stripped = stripGedcomWrappers(raw);
  if (!stripped) return [];
  const upper = stripped.toUpperCase();
  const lower = stripped.toLowerCase();
  return Array.from(
    new Set([
      stripped,
      upper,
      lower,
      `@${stripped}@`,
      `@${upper}@`,
      `@${lower}@`,
    ])
  );
}

/** Look up a person trying bare and @-wrapped id forms. */
export function lookupIndividual<T>(
  map: Map<string, T> | undefined | null,
  rawId: string | null | undefined
): { id: string; value: T } | null {
  if (!map || !rawId) return null;
  for (const id of gedcomIdVariants(rawId)) {
    const value = map.get(id);
    if (value) return { id, value };
  }
  return null;
}

export function lookupFamily<T>(
  map: Map<string, T> | undefined | null,
  rawId: string | null | undefined
): { id: string; value: T } | null {
  return lookupIndividual(map, rawId);
}
