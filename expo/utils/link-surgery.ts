import type { FamilyTreeData, GedcomFamily, GedcomIndividual } from '@/types/genealogy';
import { displayName } from '@/utils/family-admin';
import { getChildren, getParents, getSiblings, getSpouses } from '@/utils/gedcom-parser';

export type LinkSmell =
  | 'spouse_on_parent_family'
  | 'multi_parent_families'
  | 'sibling_listed_as_child';

export type ParentFamilyLink = {
  family: GedcomFamily;
  parents: GedcomIndividual[];
  isPrimary: boolean;
};

export type SpouseFamilyLink = {
  family: GedcomFamily;
  spouse: GedcomIndividual | null;
  children: GedcomIndividual[];
  smells: LinkSmell[];
};

export type PersonLinkSurgeryView = {
  person: GedcomIndividual;
  parents: GedcomIndividual[];
  siblings: GedcomIndividual[];
  spouses: GedcomIndividual[];
  parentFamilies: ParentFamilyLink[];
  spouseFamilies: SpouseFamilyLink[];
  smells: LinkSmell[];
};

/** Every family where this person appears as a child (not just familyAsChild). */
export function findChildFamilies(personId: string, data: FamilyTreeData): GedcomFamily[] {
  const out: GedcomFamily[] = [];
  data.families.forEach((family) => {
    if ((family.childrenIds ?? []).includes(personId)) out.push(family);
  });
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

export function buildPersonLinkSurgeryView(
  personId: string,
  data: FamilyTreeData
): PersonLinkSurgeryView | null {
  const person = data.individuals.get(personId);
  if (!person) return null;

  const parentFamiliesRaw = findChildFamilies(personId, data);
  const parentFamilies: ParentFamilyLink[] = parentFamiliesRaw.map((family) => {
    const parents: GedcomIndividual[] = [];
    if (family.husbandId) {
      const p = data.individuals.get(family.husbandId);
      if (p) parents.push(p);
    }
    if (family.wifeId) {
      const p = data.individuals.get(family.wifeId);
      if (p) parents.push(p);
    }
    return {
      family,
      parents,
      isPrimary: person.familyAsChild === family.id,
    };
  });

  const siblingIds = new Set(getSiblings(personId, data).map((s) => s.id));
  const spouseFamilyIds = new Set(
    (Array.isArray(person.familiesAsSpouse) ? person.familiesAsSpouse : []).filter(Boolean)
  );

  const smells: LinkSmell[] = [];
  if (parentFamilies.length > 1) smells.push('multi_parent_families');

  const spouseFamilies: SpouseFamilyLink[] = Array.from(spouseFamilyIds)
    .map((fid) => data.families.get(fid))
    .filter((f): f is GedcomFamily => !!f)
    .map((family) => {
      const resolvedSpouseId =
        family.husbandId === personId
          ? family.wifeId
          : family.wifeId === personId
            ? family.husbandId
            : undefined;
      const children = (family.childrenIds ?? [])
        .map((id) => data.individuals.get(id))
        .filter((c): c is GedcomIndividual => !!c);

      const familySmells: LinkSmell[] = [];
      const isAlsoChildHere = (family.childrenIds ?? []).includes(personId);
      if (isAlsoChildHere) {
        familySmells.push('spouse_on_parent_family');
        if (!smells.includes('spouse_on_parent_family')) smells.push('spouse_on_parent_family');
      }
      const siblingChildren = children.filter((c) => siblingIds.has(c.id));
      if (siblingChildren.length > 0) {
        familySmells.push('sibling_listed_as_child');
        if (!smells.includes('sibling_listed_as_child')) smells.push('sibling_listed_as_child');
      }

      return {
        family,
        spouse: resolvedSpouseId ? data.individuals.get(resolvedSpouseId) ?? null : null,
        children,
        smells: familySmells,
      };
    });

  return {
    person,
    parents: getParents(personId, data),
    siblings: getSiblings(personId, data),
    spouses: getSpouses(personId, data),
    parentFamilies,
    spouseFamilies,
    smells,
  };
}

export function smellLabel(smell: LinkSmell): string {
  switch (smell) {
    case 'spouse_on_parent_family':
      return 'Also listed as spouse on a parent family';
    case 'multi_parent_families':
      return 'Child of more than one family';
    case 'sibling_listed_as_child':
      return 'Sibling appears as a child under a marriage family';
    default:
      return smell;
  }
}

export type GenerationInversionRow = {
  personId: string;
  personName: string;
  familyId: string;
  spouseRole: 'husband' | 'wife';
  reason: 'spouse_on_own_child_family' | 'sibling_as_child_of_marriage';
  detail: string;
};

/** Local scan for the same smells the DB audit targets. */
export function findGenerationInversions(data: FamilyTreeData): GenerationInversionRow[] {
  const rows: GenerationInversionRow[] = [];

  // Index child→families once. The naive per-person family scan is O(people×families).
  const childFamilyIndex = new Map<string, string[]>();
  data.families.forEach((family) => {
    for (const childId of family.childrenIds ?? []) {
      const list = childFamilyIndex.get(childId);
      if (list) list.push(family.id);
      else childFamilyIndex.set(childId, [family.id]);
    }
  });

  data.individuals.forEach((person) => {
    const spouseFamIds = Array.isArray(person.familiesAsSpouse) ? person.familiesAsSpouse : [];
    if (spouseFamIds.length === 0) return;

    const childFamilyIds = new Set(childFamilyIndex.get(person.id) ?? []);
    const siblingIds = new Set(getSiblings(person.id, data).map((s) => s.id));

    for (const famId of spouseFamIds) {
      const family = data.families.get(famId);
      if (!family) continue;
      const spouseRole: 'husband' | 'wife' | null =
        family.husbandId === person.id ? 'husband' : family.wifeId === person.id ? 'wife' : null;
      if (!spouseRole) continue;

      if (childFamilyIds.has(famId)) {
        rows.push({
          personId: person.id,
          personName: displayName(person, person.id),
          familyId: famId,
          spouseRole,
          reason: 'spouse_on_own_child_family',
          detail: `${displayName(person)} is ${spouseRole} on ${famId} and also a child there`,
        });
      }

      const siblingChildren = (family.childrenIds ?? []).filter((id) => siblingIds.has(id));
      if (siblingChildren.length > 0) {
        rows.push({
          personId: person.id,
          personName: displayName(person, person.id),
          familyId: famId,
          spouseRole,
          reason: 'sibling_as_child_of_marriage',
          detail: `${displayName(person)}'s marriage ${famId} lists sibling(s) as children: ${siblingChildren
            .map((id) => displayName(data.individuals.get(id), id))
            .join(', ')}`,
        });
      }
    }
  });

  rows.sort((a, b) => a.personName.localeCompare(b.personName) || a.familyId.localeCompare(b.familyId));
  return rows;
}

export function summarizeChildrenByFamily(personId: string, data: FamilyTreeData): string {
  const kids = getChildren(personId, data);
  if (kids.length === 0) return 'none';
  return kids.map((k) => displayName(k)).join(', ');
}
