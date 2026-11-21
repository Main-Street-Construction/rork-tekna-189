import type { FamilyTreeData, GedcomFamily } from '@/types/genealogy';
import { exactGedcomId, lookupFamily, lookupIndividual } from '@/utils/gedcom-id';

/**
 * Refuse child links that recreate generation inversions:
 * 1) child is already husband/wife on that family
 * 2) child shares a parent-family with the husband or wife (sibling of spouse)
 */
export function assertSafeChildLink(
  childId: string,
  familyId: string,
  data: FamilyTreeData
): { ok: true } | { ok: false; error: string } {
  const childHit = lookupIndividual(data.individuals, childId);
  const famHit = lookupFamily(data.families, familyId);
  if (!childHit) return { ok: false, error: 'Child not found: ' + childId };
  if (!famHit) return { ok: false, error: 'Family not found: ' + familyId };

  const child = childHit.value;
  const family = famHit.value;
  const cid = childHit.id;

  if (exactGedcomId(family.husbandId, cid) || exactGedcomId(family.wifeId, cid)) {
    return {
      ok: false,
      error:
        'Bad link: this person is already a spouse on this family. Clear the spouse role before linking as a child.',
    };
  }

  const siblingOfSpouse = isSiblingOfSpouse(cid, family, data);
  if (siblingOfSpouse) {
    return {
      ok: false,
      error:
        'Bad link: this person is a sibling of a spouse on this marriage — they should not be listed as a child here.',
    };
  }

  void child;
  return { ok: true };
}

/**
 * Refuse husband/wife assignment when that person is already a child on the family.
 */
export function assertSafeSpouseOnFamily(
  spouseId: string,
  family: GedcomFamily
): { ok: true } | { ok: false; error: string } {
  if ((family.childrenIds ?? []).some((id) => exactGedcomId(id, spouseId))) {
    return {
      ok: false,
      error:
        'Bad link: this person is already a child on this family. Unlink them as a child before setting them as a spouse.',
    };
  }
  return { ok: true };
}

function childFamilyIds(personId: string, data: FamilyTreeData): Set<string> {
  const out = new Set<string>();
  const person = lookupIndividual(data.individuals, personId)?.value;
  if (person?.familyAsChild) {
    const fam = lookupFamily(data.families, person.familyAsChild);
    if (fam) out.add(fam.id);
  }
  data.families.forEach((family) => {
    if ((family.childrenIds ?? []).some((id) => exactGedcomId(id, personId))) {
      out.add(family.id);
    }
  });
  return out;
}

function isSiblingOfSpouse(
  childId: string,
  family: GedcomFamily,
  data: FamilyTreeData
): boolean {
  const spouseIds = [family.husbandId, family.wifeId].filter(Boolean) as string[];
  if (spouseIds.length === 0) return false;

  const childParents = childFamilyIds(childId, data);
  if (childParents.size === 0) return false;

  for (const spouseId of spouseIds) {
    if (exactGedcomId(spouseId, childId)) continue;
    const spouseParents = childFamilyIds(spouseId, data);
    for (const famId of spouseParents) {
      if (childParents.has(famId) && famId !== family.id) return true;
    }
  }
  return false;
}
