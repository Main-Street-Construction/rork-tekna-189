import type { FamilyTreeData, GedcomFamily, GedcomIndividual } from '@/types/genealogy';
import { displayName } from '@/utils/family-admin';
import { getChildren, getParents, getSiblings, getSpouses } from '@/utils/gedcom-parser';
import {
  exactGedcomId,
  idInList,
  lookupFamily,
  lookupIndividual,
} from '@/utils/gedcom-id';

/** Index key — exact id (trim only). Never equate I123 with @I123@. */
function normId(id: string): string {
  return id.trim();
}

function pushIndex(map: Map<string, string[]>, key: string, familyId: string): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [familyId]);
    return;
  }
  if (list[list.length - 1] !== familyId && !list.includes(familyId)) list.push(familyId);
}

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

function spouseRoleOnFamily(
  personId: string,
  family: GedcomFamily
): 'husband' | 'wife' | null {
  if (exactGedcomId(family.husbandId, personId)) return 'husband';
  if (exactGedcomId(family.wifeId, personId)) return 'wife';
  return null;
}

/** Every family where this person appears as a child (not just familyAsChild). */
export function findChildFamilies(personId: string, data: FamilyTreeData): GedcomFamily[] {
  const out: GedcomFamily[] = [];
  data.families.forEach((family) => {
    if (idInList(family.childrenIds, personId)) out.push(family);
  });
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** Families where this person is husband/wife (array + live family scan). */
export function findSpouseFamilies(personId: string, data: FamilyTreeData): GedcomFamily[] {
  const byId = new Map<string, GedcomFamily>();
  const person = lookupIndividual(data.individuals, personId)?.value;
  for (const fid of person?.familiesAsSpouse ?? []) {
    const hit = lookupFamily(data.families, fid);
    if (hit) byId.set(hit.id, hit.value);
  }
  data.families.forEach((family) => {
    if (spouseRoleOnFamily(personId, family)) byId.set(family.id, family);
  });
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function buildPersonLinkSurgeryView(
  personId: string,
  data: FamilyTreeData
): PersonLinkSurgeryView | null {
  const looked = lookupIndividual(data.individuals, personId);
  if (!looked) return null;
  const { id: canonicalId, value: person } = looked;

  const parentFamiliesRaw = findChildFamilies(canonicalId, data);
  const parentFamilies: ParentFamilyLink[] = parentFamiliesRaw.map((family) => {
    const parents: GedcomIndividual[] = [];
    if (family.husbandId) {
      const p = lookupIndividual(data.individuals, family.husbandId)?.value;
      if (p) parents.push(p);
    }
    if (family.wifeId) {
      const p = lookupIndividual(data.individuals, family.wifeId)?.value;
      if (p) parents.push(p);
    }
    return {
      family,
      parents,
      isPrimary: exactGedcomId(person.familyAsChild, family.id),
    };
  });
  const parentFamilyIdSet = new Set(parentFamilies.map((pf) => pf.family.id));

  const siblingIds = new Set(getSiblings(canonicalId, data).map((s) => s.id));
  const smells: LinkSmell[] = [];
  if (parentFamilies.length > 1) smells.push('multi_parent_families');

  const spouseFamilies: SpouseFamilyLink[] = findSpouseFamilies(canonicalId, data).map((family) => {
    const role = spouseRoleOnFamily(canonicalId, family);
    const resolvedSpouseId =
      role === 'husband' ? family.wifeId : role === 'wife' ? family.husbandId : undefined;
    const children = (family.childrenIds ?? [])
      .map((id) => lookupIndividual(data.individuals, id)?.value)
      .filter((c): c is GedcomIndividual => !!c);

    const familySmells: LinkSmell[] = [];
    const isAlsoChildHere =
      idInList(family.childrenIds, canonicalId) || parentFamilyIdSet.has(family.id);
    if (isAlsoChildHere && role) {
      familySmells.push('spouse_on_parent_family');
      if (!smells.includes('spouse_on_parent_family')) smells.push('spouse_on_parent_family');
    }
    const siblingChildren = children.filter((c) =>
      Array.from(siblingIds).some((sid) => exactGedcomId(sid, c.id))
    );
    // Only flag sibling-as-child on real marriages (not the parent family itself).
    if (siblingChildren.length > 0 && !isAlsoChildHere) {
      familySmells.push('sibling_listed_as_child');
      if (!smells.includes('sibling_listed_as_child')) smells.push('sibling_listed_as_child');
    }

    return {
      family,
      spouse: resolvedSpouseId
        ? lookupIndividual(data.individuals, resolvedSpouseId)?.value ?? null
        : null,
      children,
      smells: familySmells,
    };
  });

  return {
    person,
    parents: getParents(canonicalId, data),
    siblings: getSiblings(canonicalId, data),
    spouses: getSpouses(canonicalId, data),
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

export type OneClickFixAction =
  | {
      type: 'clear_spouse';
      familyId: string;
      role: 'husband' | 'wife';
      personId: string;
      label: string;
    }
  | {
      type: 'unlink_child';
      childId: string;
      familyId: string;
      label: string;
    };

export type OneClickFixPlan = {
  personId: string;
  personName: string;
  actions: OneClickFixAction[];
  summaryLines: string[];
};

/**
 * Build a safe, idempotent fix plan for generation-link smells on one person.
 * - Wrong SPOUSE on parent family → clear spouse (keep CHILD)
 * - Sibling listed as CHILD of this person's marriage → unlink that sibling as child
 */
export function planOneClickLinkFix(
  personId: string,
  data: FamilyTreeData
): OneClickFixPlan | null {
  const view = buildPersonLinkSurgeryView(personId, data);
  if (!view) return null;

  const canonicalId = lookupIndividual(data.individuals, personId)?.id ?? personId;
  const actions: OneClickFixAction[] = [];
  const seen = new Set<string>();

  for (const sf of view.spouseFamilies) {
    if (!sf.smells.includes('spouse_on_parent_family')) continue;
    const role = spouseRoleOnFamily(canonicalId, sf.family);
    if (!role) continue;
    const key = `clear_spouse:${sf.family.id}:${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    actions.push({
      type: 'clear_spouse',
      familyId: sf.family.id,
      role,
      personId: canonicalId,
      label: `Remove ${displayName(view.person)} as SPOUSE (${role}) on parent family ${sf.family.id} — keep as CHILD`,
    });
  }

  // Extra pass: spouse families discovered by live scan (covers familiesAsSpouse drift).
  for (const family of findSpouseFamilies(canonicalId, data)) {
    const role = spouseRoleOnFamily(canonicalId, family);
    if (!role) continue;
    if (!idInList(family.childrenIds, canonicalId)) continue;
    const key = `clear_spouse:${family.id}:${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    actions.push({
      type: 'clear_spouse',
      familyId: family.id,
      role,
      personId: canonicalId,
      label: `Remove ${displayName(view.person)} as SPOUSE (${role}) on parent family ${family.id} — keep as CHILD`,
    });
  }

  const siblingIds = new Set(view.siblings.map((s) => s.id));
  for (const sf of view.spouseFamilies) {
    if (!sf.smells.includes('sibling_listed_as_child')) continue;
    // Never unlink from the parent family in this branch.
    if (sf.smells.includes('spouse_on_parent_family')) continue;
    for (const child of sf.children) {
      const isSibling = Array.from(siblingIds).some((sid) => exactGedcomId(sid, child.id));
      if (!isSibling) continue;
      if (exactGedcomId(child.id, canonicalId)) continue;
      const key = `unlink_child:${child.id}:${sf.family.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      actions.push({
        type: 'unlink_child',
        childId: child.id,
        familyId: sf.family.id,
        label: `Unlink ${displayName(child)} as CHILD of marriage ${sf.family.id} (they are a sibling, not offspring)`,
      });
    }
  }

  if (actions.length === 0) {
    return {
      personId: canonicalId,
      personName: displayName(view.person, canonicalId),
      actions: [],
      summaryLines: ['No automatic fixes needed for this person.'],
    };
  }

  const spouseClears = actions.filter((a) => a.type === 'clear_spouse').length;
  const childUnlinks = actions.filter((a) => a.type === 'unlink_child').length;
  const summaryLines = [
    `${actions.length} fix step${actions.length === 1 ? '' : 's'}:`,
    spouseClears
      ? `· ${spouseClears}× remove wrong SPOUSE link (person stays CHILD of parents)`
      : null,
    childUnlinks
      ? `· ${childUnlinks}× unlink sibling wrongly listed as CHILD of a marriage`
      : null,
    ...actions.map((a) => `· ${a.label}`),
  ].filter(Boolean) as string[];

  return {
    personId: canonicalId,
    personName: displayName(view.person, canonicalId),
    actions,
    summaryLines,
  };
}

export type GenerationInversionRow = {
  personId: string;
  personName: string;
  familyId: string;
  spouseRole: 'husband' | 'wife';
  reason: 'spouse_on_own_child_family' | 'sibling_as_child_of_marriage';
  detail: string;
};

/**
 * Local scan for generation-link smells.
 * Complexity: O(families + people + spouse/child edges) — never O(people×families).
 * Uses one-pass indexes; do NOT call findSpouseFamilies/findChildFamilies in the people loop.
 */
export function findGenerationInversions(data: FamilyTreeData): GenerationInversionRow[] {
  const rows: GenerationInversionRow[] = [];

  const childToFamilies = new Map<string, string[]>();
  const spouseToFamilies = new Map<string, string[]>();
  const familyChildNorms = new Map<string, Set<string>>();

  data.families.forEach((family) => {
    const childNorms = new Set<string>();
    for (const childId of family.childrenIds ?? []) {
      const key = normId(childId);
      childNorms.add(key);
      pushIndex(childToFamilies, key, family.id);
    }
    familyChildNorms.set(family.id, childNorms);
    if (family.husbandId) pushIndex(spouseToFamilies, normId(family.husbandId), family.id);
    if (family.wifeId) pushIndex(spouseToFamilies, normId(family.wifeId), family.id);
  });

  data.individuals.forEach((person) => {
    const pKey = normId(person.id);
    const spouseFamIds = new Set<string>(spouseToFamilies.get(pKey) ?? []);
    for (const fid of person.familiesAsSpouse ?? []) {
      if (!fid) continue;
      const fam = data.families.get(fid) ?? lookupFamily(data.families, fid)?.value;
      if (fam) spouseFamIds.add(fam.id);
    }
    if (spouseFamIds.size === 0) return;

    const childFamIds = new Set<string>(childToFamilies.get(pKey) ?? []);
    if (person.familyAsChild) {
      const primary =
        data.families.get(person.familyAsChild) ??
        lookupFamily(data.families, person.familyAsChild)?.value;
      if (primary) childFamIds.add(primary.id);
    }

    const siblingNorms = new Set<string>();
    for (const famId of childFamIds) {
      const kids = familyChildNorms.get(famId);
      if (!kids) continue;
      for (const k of kids) {
        if (k !== pKey) siblingNorms.add(k);
      }
    }

    for (const famId of spouseFamIds) {
      const family = data.families.get(famId) ?? lookupFamily(data.families, famId)?.value;
      if (!family) continue;
      const spouseRole = spouseRoleOnFamily(person.id, family);
      if (!spouseRole) continue;

      const isChildHere =
        childFamIds.has(family.id) || (familyChildNorms.get(family.id)?.has(pKey) ?? false);

      if (isChildHere) {
        rows.push({
          personId: person.id,
          personName: displayName(person, person.id),
          familyId: family.id,
          spouseRole,
          reason: 'spouse_on_own_child_family',
          detail: `${displayName(person)} is ${spouseRole} on ${family.id} and also a child there`,
        });
        continue;
      }

      if (siblingNorms.size === 0) continue;
      const siblingChildren = (family.childrenIds ?? []).filter((id) =>
        siblingNorms.has(normId(id))
      );
      if (siblingChildren.length === 0) continue;

      rows.push({
        personId: person.id,
        personName: displayName(person, person.id),
        familyId: family.id,
        spouseRole,
        reason: 'sibling_as_child_of_marriage',
        detail: `${displayName(person)}'s marriage ${family.id} lists sibling(s) as children: ${siblingChildren
          .map((id) => {
            const hit = data.individuals.get(id) ?? lookupIndividual(data.individuals, id)?.value;
            return displayName(hit, id);
          })
          .join(', ')}`,
      });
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
