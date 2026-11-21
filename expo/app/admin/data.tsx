import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Alert,
  Modal,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import {
  Search,
  Database,
  Trash2,
  Save,
  GitMerge,
  Users,
  AlertTriangle,
  Link2,
  RefreshCw,
} from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { useColors, type ColorPalette } from '@/contexts/ThemeContext';
import { useAuth } from '@/contexts/AuthContext';
import { useFamilyTree } from '@/contexts/FamilyTreeContext';
import {
  adminSearchIndividuals,
  adminUpdateIndividual,
  adminDeleteIndividual,
  adminAuditGenerationInversions,
  adminAuditIntegritySummary,
  adminAuditRoleConsistency,
  adminHealRoleConsistency,
  adminFixAllGenerationInversions,
  adminHealMultiParentChildren,
  adminAuditMultiFamilyChildren,
  type AdminIndividualRow,
  type GenerationInversionAuditRow,
  type RoleConsistencyRow,
  type MultiFamilyChildRow,
} from '@/lib/supabase-rpc';

/** Only true bad-link smells — not missing parents at tree edges. */
const BAD_LINK_ISSUE_TYPES = new Set([
  'broken_husband_fk',
  'broken_wife_fk',
  'stale_spouse_member_row',
  'spouse_and_child_same_family',
]);
import { getCloudCounts, upsertFamilyInSupabase } from '@/lib/supabase-db';
import {
  displayName,
  findDuplicateFamilyGroups,
} from '@/utils/family-admin';
import { findGenerationInversions } from '@/utils/link-surgery';
import { searchIndividuals } from '@/utils/gedcom-parser';
import { exactGedcomId, gedcomIdVariants, lookupIndividual } from '@/utils/gedcom-id';
import type { GedcomFamily, GedcomIndividual } from '@/types/genealogy';
import PersonLinkSurgeryPanel from '@/components/PersonLinkSurgeryPanel';

function personToAdminRow(person: GedcomIndividual): AdminIndividualRow {
  return {
    gedcom_id: person.id,
    first_name: person.givenName || null,
    last_name: person.surname || null,
    gender: person.sex || null,
    birth_date: person.birthDate ?? null,
    birth_place: person.birthPlace ?? null,
    death_date: person.deathDate ?? null,
    death_place: person.deathPlace ?? null,
    notes: person.note ?? null,
  };
}

function mergeAdminRows(primary: AdminIndividualRow[], secondary: AdminIndividualRow[]): AdminIndividualRow[] {
  const seen = new Set<string>();
  const out: AdminIndividualRow[] = [];
  for (const row of [...primary, ...secondary]) {
    const id = row.gedcom_id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(row);
  }
  return out;
}

function tokensMatchHaystack(query: string, haystack: string): boolean {
  const tokens = query
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = haystack.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

type TabKey = 'people' | 'families' | 'issues';

export default function AdminDataScreen() {
  const Colors = useColors();
  const styles = useMemo(() => createStyles(Colors), [Colors]);

  const router = useRouter();
  const params = useLocalSearchParams<{ personId?: string }>();
  const { isAdmin, profileRow } = useAuth();
  const {
    treeData,
    individualCount,
    familyCount,
    refreshFromCloud,
    mergeIndividualsInTree,
    mergeFamiliesInTree,
    deleteFamilyFromTree,
    consolidateParallelFamilies,
    getPerson,
  } = useFamilyTree();

  const claimedId = profileRow?.claimed_gedcom_id?.trim() || null;
  const claimedLookup = useMemo(
    () => lookupIndividual(treeData?.individuals, claimedId),
    [treeData, claimedId]
  );
  const claimedPerson = claimedLookup?.value ?? (claimedId ? getPerson(claimedId) : undefined);
  const claimedCanonicalId = claimedLookup?.id ?? claimedId;
  const claimedRow = useMemo(() => {
    if (!claimedCanonicalId) return null;
    if (claimedPerson) {
      return { ...personToAdminRow(claimedPerson), gedcom_id: claimedCanonicalId };
    }
    return {
      gedcom_id: claimedCanonicalId,
      first_name: profileRow?.full_name?.split(/\s+/)[0] ?? null,
      last_name: profileRow?.full_name?.split(/\s+/).slice(1).join(' ') || null,
      gender: null,
      birth_date: null,
      birth_place: null,
      death_date: null,
      death_place: null,
      notes: null,
    } satisfies AdminIndividualRow;
  }, [claimedCanonicalId, claimedPerson, profileRow?.full_name]);

  const [tab, setTab] = useState<TabKey>('people');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AdminIndividualRow[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchMeta, setSearchMeta] = useState<string | null>(null);
  const searchGenRef = useRef(0);
  const [cloudCounts, setCloudCounts] = useState<{ individuals: number; families: number } | null>(null);
  const [selected, setSelected] = useState<AdminIndividualRow | null>(null);
  const [inspectPersonId, setInspectPersonId] = useState<string | null>(
    typeof params.personId === 'string' ? params.personId : null
  );

  // Deep link from explore/person: /admin/data?personId=I123
  useEffect(() => {
    const raw = typeof params.personId === 'string' ? params.personId.trim() : '';
    if (!raw) return;
    const hit = lookupIndividual(treeData?.individuals, raw);
    setInspectPersonId(hit?.id ?? raw);
    setTab('people');
  }, [params.personId, treeData]);
  const [mergeKeep, setMergeKeep] = useState<AdminIndividualRow | null>(null);
  const [mergeDuplicate, setMergeDuplicate] = useState<AdminIndividualRow | null>(null);
  const [familyMergeKeep, setFamilyMergeKeep] = useState<GedcomFamily | null>(null);
  const [familyMergeDup, setFamilyMergeDup] = useState<GedcomFamily | null>(null);
  const [merging, setMerging] = useState(false);
  const [editFields, setEditFields] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [familyQuery, setFamilyQuery] = useState('');
  const [resyncingFamilyId, setResyncingFamilyId] = useState<string | null>(null);
  const [cloudInversions, setCloudInversions] = useState<GenerationInversionAuditRow[]>([]);
  const [loadingInversions, setLoadingInversions] = useState(false);
  const [integrityCounts, setIntegrityCounts] = useState<Record<string, number> | null>(null);
  const [integrityLocal, setIntegrityLocal] = useState<Record<string, number> | null>(null);
  const [integrityRows, setIntegrityRows] = useState<RoleConsistencyRow[]>([]);
  const [integrityError, setIntegrityError] = useState<string | null>(null);
  const [integrityBusy, setIntegrityBusy] = useState(false);
  const [integrityLoadedAt, setIntegrityLoadedAt] = useState<string | null>(null);
  const [multiParentRows, setMultiParentRows] = useState<MultiFamilyChildRow[]>([]);

  const scanLocalBadLinks = useCallback((data: NonNullable<typeof treeData>) => {
    let spouseAndChild = 0;
    data.families.forEach((fam) => {
      for (const cid of fam.childrenIds ?? []) {
        if (exactGedcomId(cid, fam.husbandId) || exactGedcomId(cid, fam.wifeId)) {
          spouseAndChild += 1;
        }
      }
    });
    const inversions = findGenerationInversions(data);
    return {
      spouse_and_child_same_family: spouseAndChild,
      generation_inversions: inversions.length,
      parallel_parent_families: findDuplicateFamilyGroups(data).length,
    };
  }, []);

  const loadIntegritySummary = useCallback(async () => {
    setIntegrityBusy(true);
    setIntegrityError(null);
    if (treeData) setIntegrityLocal(scanLocalBadLinks(treeData));

    const [summary, roles, multi] = await Promise.all([
      adminAuditIntegritySummary(),
      adminAuditRoleConsistency(),
      adminAuditMultiFamilyChildren(),
    ]);

    if (summary.success && summary.counts) {
      setIntegrityCounts(summary.counts);
    } else {
      setIntegrityCounts(null);
      if (summary.error) setIntegrityError(summary.error);
    }

    if (roles.success) {
      setIntegrityRows(
        roles.rows.filter((r) => BAD_LINK_ISSUE_TYPES.has(r.issue_type)).slice(0, 40)
      );
      if (!summary.success) setIntegrityError(null);
    } else if (roles.error) {
      setIntegrityRows([]);
      if (!summary.success) setIntegrityError(roles.error);
    }

    if (multi.success) {
      setMultiParentRows(multi.rows.slice(0, 40));
    } else {
      setMultiParentRows([]);
    }

    setIntegrityLoadedAt(new Date().toLocaleTimeString());
    setIntegrityBusy(false);
  }, [treeData, scanLocalBadLinks]);

  const loadCloudCounts = useCallback(async () => {
    const counts = await getCloudCounts();
    if (counts) setCloudCounts(counts);
  }, []);

  React.useEffect(() => {
    if (isAdmin) void loadCloudCounts();
  }, [isAdmin, loadCloudCounts]);

  const [duplicateGroups, setDuplicateGroups] = useState<GedcomFamily[][]>([]);
  const [localInversions, setLocalInversions] = useState<
    ReturnType<typeof findGenerationInversions>
  >([]);
  const [localInversionTotal, setLocalInversionTotal] = useState(0);
  const [scanningIssues, setScanningIssues] = useState(false);
  const [familyHits, setFamilyHits] = useState<GedcomFamily[]>([]);
  const [familySearching, setFamilySearching] = useState(false);

  const loadCloudInversions = useCallback(async () => {
    setLoadingInversions(true);
    const result = await adminAuditGenerationInversions();
    setLoadingInversions(false);
    if (!result.success) {
      console.warn('[AdminData] generation inversions RPC:', result.error);
      setCloudInversions([]);
      return;
    }
    setCloudInversions(result.rows);
  }, []);

  // Issues: paint first, then cheap dups, then O(n) indexed inversion scan.
  useEffect(() => {
    if (!isAdmin || tab !== 'issues' || !treeData) {
      if (tab !== 'issues') {
        setLocalInversions([]);
        setLocalInversionTotal(0);
        setDuplicateGroups([]);
        setScanningIssues(false);
      }
      return;
    }
    let cancelled = false;
    setScanningIssues(true);
    setLocalInversions([]);
    setLocalInversionTotal(0);
    setDuplicateGroups([]);
    void loadCloudInversions();
    void loadIntegritySummary();

    const timer = setTimeout(() => {
      try {
        const dups = findDuplicateFamilyGroups(treeData);
        if (cancelled) return;
        setDuplicateGroups(dups);
      } catch (e) {
        console.warn('[AdminData] duplicate scan failed', e);
      }
      // Yield so Parallel Families paints before the inversion pass.
      requestAnimationFrame(() => {
        if (cancelled) return;
        try {
          const started = Date.now();
          const inv = findGenerationInversions(treeData);
          if (__DEV__) {
            console.log(
              `[AdminData] inversion scan ${inv.length} rows in ${Date.now() - started}ms`
            );
          }
          if (!cancelled) {
            setLocalInversionTotal(inv.length);
            setLocalInversions(inv.slice(0, 100));
          }
        } catch (e) {
          console.warn('[AdminData] issues scan failed', e);
        } finally {
          if (!cancelled) setScanningIssues(false);
        }
      });
    }, 16);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isAdmin, tab, treeData, loadCloudInversions, loadIntegritySummary]);

  const runHealRoleConsistency = useCallback(() => {
    void (async () => {
      setIntegrityBusy(true);
      const preview = await adminHealRoleConsistency(true);
      setIntegrityBusy(false);
      if (!preview.success) {
        Alert.alert('Heal unavailable', preview.error ?? 'Unknown error');
        return;
      }
      const raw = preview.raw ?? {};
      const h = Number(raw.would_clear_broken_husband_fk ?? 0);
      const w = Number(raw.would_clear_broken_wife_fk ?? 0);
      const stale = Number(raw.would_delete_stale_spouse_member_rows ?? 0);
      const total = h + w + stale;
      if (total === 0) {
        const multi = integrityCounts?.children_in_multiple_families ?? 0;
        Alert.alert(
          'Nothing for this heal',
          multi > 0
            ? `No broken spouse FKs or stale spouse rows.\n\nYou still have ${multi} multi-parent kids — use “Heal multi-parent kids” for those.`
            : 'No broken spouse FKs or stale husband/wife member rows.'
        );
        await loadIntegritySummary();
        return;
      }
      Alert.alert(
        'Heal role consistency',
        [
          `Clear broken husband FKs: ${h}`,
          `Clear broken wife FKs: ${w}`,
          `Delete stale spouse member rows: ${stale}`,
          '',
          'Does not merge people. Bare I### ≠ @I###@.',
          'Does not fix generation inversions.',
        ].join('\n'),
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: `Apply (${total})`,
            style: 'destructive',
            onPress: () => {
              void (async () => {
                setIntegrityBusy(true);
                const applied = await adminHealRoleConsistency(false);
                if (applied.success) {
                  await refreshFromCloud({ force: true });
                  await loadIntegritySummary();
                }
                setIntegrityBusy(false);
                Alert.alert(
                  applied.success ? 'Healed' : 'Heal failed',
                  applied.success
                    ? [
                        `Broken husband FKs cleared: ${applied.raw?.cleared_broken_husband_fk ?? h}`,
                        `Broken wife FKs cleared: ${applied.raw?.cleared_broken_wife_fk ?? w}`,
                        `Stale spouse member rows deleted: ${applied.raw?.deleted_stale_spouse_member_rows ?? stale}`,
                      ].join('\n')
                    : applied.error ?? 'Unknown error'
                );
              })();
            },
          },
        ]
      );
    })();
  }, [refreshFromCloud, loadIntegritySummary, integrityCounts]);

  const runFixAllGenerationInversions = useCallback(() => {
    void (async () => {
      setIntegrityBusy(true);
      const preview = await adminFixAllGenerationInversions(true, 500);
      setIntegrityBusy(false);
      if (!preview.success) {
        Alert.alert('Bulk fix unavailable', preview.error ?? 'Unknown error');
        return;
      }
      const count = Number(preview.raw?.people_count ?? 0);
      if (count === 0) {
        const multi = integrityCounts?.children_in_multiple_families ?? 0;
        Alert.alert(
          'No generation inversions',
          multi > 0
            ? `None found.\n\nYou still have ${multi} multi-parent kids — use “Heal multi-parent kids”.`
            : 'Cloud found no spouse-on-parent or sibling-as-child cases.'
        );
        await loadCloudInversions();
        await loadIntegritySummary();
        return;
      }
      const sample = Array.isArray(preview.raw?.people)
        ? (preview.raw!.people as { person?: string; name?: string }[])
            .slice(0, 8)
            .map((p) => `· ${p.name || p.person}`)
            .join('\n')
        : '';
      Alert.alert(
        'Fix all generation inversions',
        [
          `Would fix ${count} people (cloud).`,
          sample ? `\n${sample}${count > 8 ? '\n· …' : ''}` : '',
          '',
          'Clears wrong spouse roles and unlinks siblings wrongly listed as children. Does not merge people.',
        ]
          .filter(Boolean)
          .join('\n'),
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: `Apply (${count})`,
            style: 'destructive',
            onPress: () => {
              void (async () => {
                setIntegrityBusy(true);
                const applied = await adminFixAllGenerationInversions(false, 500);
                if (applied.success) {
                  await refreshFromCloud({ force: true });
                  await loadCloudInversions();
                  await loadIntegritySummary();
                }
                setIntegrityBusy(false);
                Alert.alert(
                  applied.success ? 'Inversions fixed' : 'Bulk fix failed',
                  applied.success
                    ? [
                        `People fixed: ${applied.raw?.fixed ?? 0}`,
                        `Failed: ${applied.raw?.failed ?? 0}`,
                        `Link actions: ${applied.raw?.actions_total ?? 0}`,
                      ].join('\n')
                    : applied.error ?? 'Unknown error'
                );
              })();
            },
          },
        ]
      );
    })();
  }, [refreshFromCloud, loadCloudInversions, loadIntegritySummary, integrityCounts]);

  const runHealMultiParentChildren = useCallback(() => {
    void (async () => {
      setIntegrityBusy(true);
      const preview = await adminHealMultiParentChildren(true, 500);
      setIntegrityBusy(false);
      if (!preview.success) {
        Alert.alert('Multi-parent heal unavailable', preview.error ?? 'Unknown error');
        return;
      }
      const before = Number(preview.raw?.multi_parent_before ?? 0);
      const would = Number(preview.raw?.would_auto_fix ?? 0);
      const review = Number(preview.raw?.needs_review ?? 0);
      if (before === 0) {
        Alert.alert('No multi-parent kids', 'Every child is linked to at most one family.');
        await loadIntegritySummary();
        return;
      }
      if (would === 0) {
        Alert.alert(
          'Needs manual review',
          `${before} kids have multiple parent families, but none are safe auto-fixes (conflicting parent couples).\n\nOpen a child in link surgery and keep only the correct family.`
        );
        await loadIntegritySummary();
        return;
      }
      Alert.alert(
        'Heal multi-parent kids',
        [
          `Kids with multiple parent families: ${before}`,
          `Safe auto-fix (keep richest compatible family): ${would}`,
          `Leave for review (conflicting parents): ${review}`,
          '',
          'Also dedupes membership rows and collapses parallel families first.',
        ].join('\n'),
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: `Apply (${would})`,
            style: 'destructive',
            onPress: () => {
              void (async () => {
                setIntegrityBusy(true);
                const applied = await adminHealMultiParentChildren(false, 500);
                if (applied.success) {
                  await refreshFromCloud({ force: true });
                  await loadIntegritySummary();
                }
                setIntegrityBusy(false);
                Alert.alert(
                  applied.success ? 'Multi-parent heal done' : 'Heal failed',
                  applied.success
                    ? [
                        `Before: ${applied.raw?.multi_parent_before ?? before}`,
                        `After: ${applied.raw?.multi_parent_after ?? '?'}`,
                        `Auto-fixed: ${applied.raw?.auto_fixed ?? would}`,
                        `Still need review: ${applied.raw?.needs_review ?? review}`,
                        `Extra links removed: ${applied.raw?.removed_other_links ?? 0}`,
                      ].join('\n')
                    : applied.error ?? 'Unknown error'
                );
              })();
            },
          },
        ]
      );
    })();
  }, [refreshFromCloud, loadIntegritySummary]);

  // Families: require a query — never materialize the whole family map.
  useEffect(() => {
    if (tab !== 'families' || !treeData) {
      if (tab !== 'families') setFamilyHits([]);
      return;
    }
    const q = familyQuery.trim();
    if (q.length < 2) {
      setFamilyHits([]);
      setFamilySearching(false);
      return;
    }
    let cancelled = false;
    setFamilySearching(true);
    const timer = setTimeout(() => {
      const hits: GedcomFamily[] = [];
      for (const family of treeData.families.values()) {
        if (hits.length >= 40) break;
        const husband = family.husbandId ? treeData.individuals.get(family.husbandId) : null;
        const wife = family.wifeId ? treeData.individuals.get(family.wifeId) : null;
        const hay = [
          family.id,
          husband?.name,
          husband?.givenName,
          husband?.surname,
          wife?.name,
          wife?.givenName,
          wife?.surname,
        ]
          .filter(Boolean)
          .join(' ');
        // Skip children names on the hot path — parents/id is enough and far cheaper.
        if (tokensMatchHaystack(q, hay)) hits.push(family);
      }
      if (!cancelled) {
        setFamilyHits(hits);
        setFamilySearching(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tab, familyQuery, treeData]);

  const handleSearch = useCallback(async (rawQuery?: string) => {
    const q = (rawQuery ?? query).trim();
    if (!q) {
      setResults([]);
      setSearchMeta(null);
      return;
    }
    const gen = ++searchGenRef.current;
    setSearching(true);
    setSearchMeta(null);

    // Direct GEDCOM id hit (I123 / @I123@).
    const idHits: AdminIndividualRow[] = [];
    const idHit = lookupIndividual(treeData?.individuals, q);
    if (idHit) {
      idHits.push({ ...personToAdminRow(idHit.value), gedcom_id: idHit.id });
    } else {
      for (const id of gedcomIdVariants(q)) {
        const person = getPerson(id);
        if (person) {
          idHits.push(personToAdminRow(person));
          break;
        }
      }
    }

    // Self / claim boost — nickname + legal name often differ (Jack vs John).
    const selfBoost: AdminIndividualRow[] = [];
    const qLower = q.toLowerCase();
    const queryTokens = qLower.split(/\s+/).filter(Boolean);
    const profileName = (profileRow?.full_name ?? '').toLowerCase();
    const profileTokens = profileName.split(/\s+/).filter((t) => t.length >= 2);
    const claimGiven = (claimedPerson?.givenName ?? '').toLowerCase();
    const claimSurname = (claimedPerson?.surname ?? '').toLowerCase();
    const claimName = [claimGiven, claimSurname, claimedPerson?.name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const claimTokens = claimName
      .replace(/[^a-z0-9\s'-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const namePool = Array.from(new Set([...profileTokens, ...claimTokens]));
    const tokenSoftMatch = (a: string, b: string) =>
      a === b ||
      a.startsWith(b) ||
      b.startsWith(a) ||
      (a.length >= 3 && b.includes(a)) ||
      (b.length >= 3 && a.includes(b));
    const anyTokenHitsPool = queryTokens.some((qt) => namePool.some((pt) => tokenSoftMatch(qt, pt)));
    const surnameHit =
      !!claimSurname &&
      queryTokens.some((qt) => tokenSoftMatch(qt, claimSurname.split(/\s+/).pop() || claimSurname));
    const looksLikeSelf =
      qLower === 'me' ||
      qLower === 'myself' ||
      qLower === 'self' ||
      (claimedCanonicalId &&
        gedcomIdVariants(q).some(
          (id) => id.toLowerCase() === claimedCanonicalId.toLowerCase()
        )) ||
      (profileName.length > 0 && (profileName.includes(qLower) || qLower.includes(profileName))) ||
      (claimName.length > 0 && (claimName.includes(qLower) || qLower.includes(claimName))) ||
      surnameHit ||
      anyTokenHitsPool;
    if (looksLikeSelf && claimedRow) {
      selfBoost.push(claimedRow);
    }

    let localRows: AdminIndividualRow[] = [];
    try {
      if (treeData) {
        localRows = searchIndividuals(q, treeData).map(personToAdminRow);
        // Nickname + surname often fails AND-match; fall back to surname-only.
        if (localRows.length === 0 && queryTokens.length >= 2) {
          const last = queryTokens[queryTokens.length - 1];
          localRows = searchIndividuals(last, treeData).map(personToAdminRow);
        }
        if (localRows.length === 0 && queryTokens.length >= 1) {
          for (const tok of queryTokens) {
            if (tok.length < 3) continue;
            localRows = mergeAdminRows(
              localRows,
              searchIndividuals(tok, treeData).map(personToAdminRow)
            );
          }
        }
      }
    } catch (e) {
      console.warn('[AdminData] local search failed', e);
    }

    const immediate = mergeAdminRows(selfBoost, mergeAdminRows(idHits, localRows));
    setResults(immediate.slice(0, 60));
    if (immediate.length > 0) {
      setSearchMeta(`${immediate.length} local`);
    }

    let cloudRows: AdminIndividualRow[] = [];
    let error: string | undefined;
    try {
      const cloud = await adminSearchIndividuals(q, 50);
      cloudRows = cloud.rows;
      error = cloud.error;
      // Surname-only cloud fallback when full query misses (nickname vs legal given).
      if (cloudRows.length === 0 && !error && queryTokens.length >= 2) {
        const last = await adminSearchIndividuals(queryTokens[queryTokens.length - 1], 50);
        if (!last.error) cloudRows = last.rows;
      }
      // Claim legal name / id when nickname search still misses.
      if (cloudRows.length === 0 && !error && claimedPerson) {
        const legal = [claimedPerson.givenName, claimedPerson.surname].filter(Boolean).join(' ');
        if (legal && legal.toLowerCase() !== qLower) {
          const byLegal = await adminSearchIndividuals(legal, 20);
          if (!byLegal.error) cloudRows = byLegal.rows;
        }
      }
      if (cloudRows.length === 0 && !error && claimedCanonicalId) {
        const byId = await adminSearchIndividuals(claimedCanonicalId, 5);
        if (!byId.error) cloudRows = byId.rows;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Cloud search failed';
    }
    if (gen !== searchGenRef.current) return;
    setSearching(false);

    if (error && immediate.length === 0 && cloudRows.length === 0) {
      setSearchMeta(`Cloud error: ${error}`);
      Alert.alert('Search Error', error);
      return;
    }

    const merged = mergeAdminRows(cloudRows, immediate).slice(0, 60);
    // Pin claim first whenever we have it and the query looked like self / found them.
    if (claimedCanonicalId && claimedRow) {
      const inMerged = merged.some((r) => r.gedcom_id === claimedCanonicalId);
      if (inMerged || looksLikeSelf || selfBoost.length > 0) {
        const rest = merged.filter((r) => r.gedcom_id !== claimedCanonicalId);
        setResults([claimedRow, ...rest].slice(0, 60));
      } else {
        setResults(merged);
      }
    } else {
      setResults(merged);
    }
    setSearchMeta(
      [
        immediate.length ? `${immediate.length} local` : null,
        cloudRows.length ? `${cloudRows.length} cloud` : error ? 'cloud failed' : '0 cloud',
        merged.length ? `${merged.length} shown` : 'no matches',
      ]
        .filter(Boolean)
        .join(' · ')
    );
  }, [
    query,
    treeData,
    getPerson,
    claimedCanonicalId,
    claimedRow,
    claimedPerson,
    profileRow?.full_name,
  ]);

  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    const q = query.trim();
    if (!q) {
      setResults([]);
      return;
    }
    searchDebounceRef.current = setTimeout(() => {
      void handleSearch(q);
    }, 280);
    return () => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    };
  }, [query, handleSearch]);

  const openEdit = (row: AdminIndividualRow) => {
    setSelected(row);
    setEditFields({
      first_name: row.first_name ?? '',
      last_name: row.last_name ?? '',
      gender: row.gender ?? '',
      birth_date: row.birth_date ?? '',
      birth_place: row.birth_place ?? '',
      death_date: row.death_date ?? '',
      death_place: row.death_place ?? '',
      notes: row.notes ?? '',
    });
  };

  const handleSave = async () => {
    if (!selected) return;
    setSaving(true);
    const result = await adminUpdateIndividual(selected.gedcom_id, {
      first_name: editFields.first_name || null,
      last_name: editFields.last_name || null,
      gender: editFields.gender || null,
      birth_date: editFields.birth_date || null,
      birth_place: editFields.birth_place || null,
      death_date: editFields.death_date || null,
      death_place: editFields.death_place || null,
      notes: editFields.notes || null,
    });
    setSaving(false);
    if (!result.success) {
      Alert.alert('Error', result.error ?? 'Save failed');
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setSelected(null);
    void refreshFromCloud();
    void handleSearch();
  };

  const handleDelete = (row: AdminIndividualRow) => {
    const name = [row.first_name, row.last_name].filter(Boolean).join(' ') || row.gedcom_id;
    Alert.alert('Delete Person', `Permanently delete ${name}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          const result = await adminDeleteIndividual(row.gedcom_id);
          if (!result.success) {
            Alert.alert('Error', result.error ?? 'Delete failed');
            return;
          }
          setResults((prev) => prev.filter((r) => r.gedcom_id !== row.gedcom_id));
          void refreshFromCloud();
          void loadCloudCounts();
        },
      },
    ]);
  };

  const handleMerge = () => {
    if (!mergeKeep || !mergeDuplicate) {
      Alert.alert('Select Two People', 'Choose a primary record (keep) and a duplicate to merge.');
      return;
    }
    const keepName = [mergeKeep.first_name, mergeKeep.last_name].filter(Boolean).join(' ');
    const dupName = [mergeDuplicate.first_name, mergeDuplicate.last_name].filter(Boolean).join(' ');
    Alert.alert(
      'Merge Duplicates',
      `Keep "${keepName}" and merge "${dupName}" into it?\n\nParallel families with the same parents will also be collapsed.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Merge',
          style: 'destructive',
          onPress: async () => {
            setMerging(true);
            const result = await mergeIndividualsInTree(mergeKeep.gedcom_id, mergeDuplicate.gedcom_id);
            setMerging(false);
            if (!result.success) {
              Alert.alert('Merge Failed', result.error ?? 'Unknown error');
              return;
            }
            setMergeKeep(null);
            setMergeDuplicate(null);
            void refreshFromCloud();
            void handleSearch();
            Alert.alert('Merged', 'Duplicate person merged. Matching parent families were collapsed when found.');
          },
        },
      ]
    );
  };

  const handleFamilyMerge = () => {
    if (!familyMergeKeep || !familyMergeDup) {
      Alert.alert('Select Two Families', 'Choose which family to keep and which to merge away.');
      return;
    }
    Alert.alert(
      'Merge Families',
      `Keep ${familyMergeKeep.id} and fold ${familyMergeDup.id} into it? Children will be combined.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Merge',
          style: 'destructive',
          onPress: async () => {
            setMerging(true);
            const result = await mergeFamiliesInTree(familyMergeKeep.id, familyMergeDup.id);
            setMerging(false);
            if (!result.success) {
              Alert.alert('Merge Failed', result.error ?? 'Unknown error');
              return;
            }
            setFamilyMergeKeep(null);
            setFamilyMergeDup(null);
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          },
        },
      ]
    );
  };

  const handleCollapseAllDuplicates = () => {
    Alert.alert(
      'Collapse Parallel Families',
      `Found ${duplicateGroups.length} parent pair${duplicateGroups.length === 1 ? '' : 's'} with more than one family. Merge each group into one family?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Collapse',
          style: 'destructive',
          onPress: async () => {
            setMerging(true);
            const result = await consolidateParallelFamilies();
            setMerging(false);
            if (!result.success) {
              Alert.alert('Failed', result.error ?? 'Could not collapse families');
              return;
            }
            Alert.alert('Done', `Merged ${result.merged} duplicate famil${result.merged === 1 ? 'y' : 'ies'}.`);
          },
        },
      ]
    );
  };

  const resyncFamily = async (family: GedcomFamily) => {
    setResyncingFamilyId(family.id);
    const result = await upsertFamilyInSupabase(family);
    setResyncingFamilyId(null);
    if (!result.success) {
      Alert.alert('Upload Failed', result.error ?? 'Could not sync family');
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    Alert.alert('Synced', `Family ${family.id} was uploaded to Supabase.`);
  };

  const renderFamilyCard = (family: GedcomFamily, showMergePick = true) => {
    const husband = family.husbandId ? getPerson(family.husbandId) : null;
    const wife = family.wifeId ? getPerson(family.wifeId) : null;
    return (
      <View key={family.id} style={styles.familyCard}>
        <View style={styles.familyHeader}>
          <Text style={styles.familyId}>{family.id}</Text>
          <Text style={styles.familyMeta}>
            {family.childrenIds.length} child{family.childrenIds.length === 1 ? '' : 'ren'}
          </Text>
        </View>
        <Text style={styles.familyParents}>
          {displayName(husband, family.husbandId ?? '—')} · {displayName(wife, family.wifeId ?? '—')}
        </Text>
        {family.marriageDate || family.marriagePlace ? (
          <Text style={styles.familyMeta}>
            m. {[family.marriageDate, family.marriagePlace].filter(Boolean).join(' · ')}
          </Text>
        ) : null}
        <View style={styles.childChips}>
          {family.childrenIds.slice(0, 8).map((childId) => {
            const child = getPerson(childId);
            return (
              <TouchableOpacity
                key={childId}
                style={styles.childChip}
                onPress={() => setInspectPersonId(childId)}
              >
                <Text style={styles.childChipText}>{displayName(child, childId)}</Text>
              </TouchableOpacity>
            );
          })}
          {family.childrenIds.length > 8 ? (
            <Text style={styles.familyMeta}>+{family.childrenIds.length - 8} more</Text>
          ) : null}
        </View>
        <View style={styles.familyActions}>
          {showMergePick ? (
            <>
              <TouchableOpacity style={styles.smallBtn} onPress={() => setFamilyMergeKeep(family)}>
                <Text style={styles.smallBtnText}>Keep</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.smallBtn} onPress={() => setFamilyMergeDup(family)}>
                <Text style={styles.smallBtnText}>Dup</Text>
              </TouchableOpacity>
            </>
          ) : null}
          <TouchableOpacity
            style={styles.smallBtn}
            onPress={() => void resyncFamily(family)}
            disabled={resyncingFamilyId === family.id}
          >
            {resyncingFamilyId === family.id ? (
              <ActivityIndicator size="small" color={Colors.accent} />
            ) : (
              <Text style={styles.smallBtnText}>Re-upload</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.smallBtnDanger}
            onPress={() => {
              Alert.alert('Delete Family', `Delete ${family.id}? Only empty families (no children) can be removed.`, [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete',
                  style: 'destructive',
                  onPress: async () => {
                    const result = await deleteFamilyFromTree(family.id);
                    if (!result.success) Alert.alert('Error', result.error ?? 'Delete failed');
                  },
                },
              ]);
            }}
          >
            <Text style={styles.smallBtnDangerText}>Delete</Text>
          </TouchableOpacity>
          {(family.husbandId || family.wifeId) && (
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => router.push(`/person/${family.husbandId || family.wifeId}`)}
            >
              <Text style={styles.smallBtnText}>Open</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    );
  };

  if (!isAdmin) {
    return (
      <View style={styles.container}>
        <Stack.Screen options={{ title: 'Data Console' }} />
        <Text style={styles.denied}>Admin access required</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: 'Data Console', headerStyle: { backgroundColor: Colors.background }, headerTintColor: Colors.text, headerShadowVisible: false }} />

      <View style={styles.syncBanner}>
        <Database size={16} color={Colors.accent} />
        <Text style={styles.syncText}>
          Local: {individualCount.toLocaleString()} people · {familyCount.toLocaleString()} families
        </Text>
        {cloudCounts && (
          <Text style={styles.syncTextSecondary}>
            Cloud: {cloudCounts.individuals.toLocaleString()} · {cloudCounts.families.toLocaleString()}
          </Text>
        )}
        {tab === 'issues' && scanningIssues ? (
          <Text style={styles.syncTextSecondary}>Scanning issues…</Text>
        ) : null}
        {tab === 'issues' && !scanningIssues && (duplicateGroups.length > 0 || localInversionTotal > 0) ? (
          <Text style={styles.issueBannerText}>
            {duplicateGroups.length > 0
              ? `${duplicateGroups.length} parallel family group${duplicateGroups.length === 1 ? '' : 's'}`
              : null}
            {duplicateGroups.length > 0 && localInversionTotal > 0 ? ' · ' : null}
            {localInversionTotal > 0
              ? `${localInversionTotal} generation inversion${localInversionTotal === 1 ? '' : 's'}${
                  localInversionTotal > localInversions.length
                    ? ` (showing ${localInversions.length})`
                    : ''
                }`
              : null}
          </Text>
        ) : null}
        <TouchableOpacity onPress={() => void refreshFromCloud()} style={styles.syncRow}>
          <RefreshCw size={14} color={Colors.accent} />
          <Text style={styles.syncRefresh}>Sync from cloud</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.tabs}>
        {([
          { key: 'people' as const, label: 'People', icon: Search },
          { key: 'families' as const, label: 'Families', icon: Users },
          { key: 'issues' as const, label: 'Issues', icon: AlertTriangle },
        ]).map(({ key, label, icon: Icon }) => (
          <TouchableOpacity
            key={key}
            style={[styles.tab, tab === key && styles.tabActive]}
            onPress={() => setTab(key)}
            activeOpacity={0.7}
          >
            <Icon size={14} color={tab === key ? Colors.white : Colors.textSecondary} />
            <Text style={[styles.tabText, tab === key && styles.tabTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {tab === 'people' ? (
          <>
            <View style={styles.searchRow}>
              <Search size={18} color={Colors.textSecondary} />
              <TextInput
                style={styles.searchInput}
                placeholder="Name, ID, or me — any order, typos OK…"
                placeholderTextColor={Colors.textLight}
                value={query}
                onChangeText={setQuery}
                onSubmitEditing={() => void handleSearch()}
                returnKeyType="search"
                autoCorrect={false}
                autoCapitalize="none"
              />
              <TouchableOpacity style={styles.searchBtn} onPress={() => void handleSearch()} disabled={searching}>
                {searching ? <ActivityIndicator size="small" color={Colors.white} /> : <Text style={styles.searchBtnText}>Go</Text>}
              </TouchableOpacity>
            </View>
            {searchMeta ? <Text style={styles.searchMeta}>{searchMeta}</Text> : null}

            {claimedRow ? (
              <View style={styles.selfCard}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.selfLabel}>Your claim</Text>
                  <Text style={styles.resultName}>
                    {[claimedRow.first_name, claimedRow.last_name].filter(Boolean).join(' ') || claimedRow.gedcom_id}
                  </Text>
                  <Text style={styles.resultId}>{claimedRow.gedcom_id}</Text>
                </View>
                <TouchableOpacity
                  style={styles.mergePickBtn}
                  onPress={() => setInspectPersonId(claimedRow.gedcom_id)}
                >
                  <Link2 size={14} color={Colors.accent} />
                  <Text style={styles.mergePickText}>Links</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.mergePickBtn}
                  onPress={() => {
                    setQuery(claimedRow.gedcom_id);
                    void handleSearch(claimedRow.gedcom_id);
                  }}
                >
                  <Search size={14} color={Colors.accent} />
                  <Text style={styles.mergePickText}>Find</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            <View style={styles.mergeSection}>
              <Text style={styles.mergeTitle}>Merge Duplicate People</Text>
              <Text style={styles.hint}>This also collapses families that end up with the same parents.</Text>
              <View style={styles.mergeRow}>
                <TouchableOpacity style={styles.mergeSlot} onPress={() => mergeKeep && setMergeKeep(null)}>
                  <Text style={styles.mergeSlotLabel}>Keep</Text>
                  <Text style={styles.mergeSlotValue}>
                    {mergeKeep ? [mergeKeep.first_name, mergeKeep.last_name].filter(Boolean).join(' ') : '—'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.mergeSlot} onPress={() => mergeDuplicate && setMergeDuplicate(null)}>
                  <Text style={styles.mergeSlotLabel}>Merge away</Text>
                  <Text style={styles.mergeSlotValue}>
                    {mergeDuplicate ? [mergeDuplicate.first_name, mergeDuplicate.last_name].filter(Boolean).join(' ') : '—'}
                  </Text>
                </TouchableOpacity>
              </View>
              <TouchableOpacity
                style={[styles.mergeBtn, (!mergeKeep || !mergeDuplicate || merging) && { opacity: 0.5 }]}
                disabled={!mergeKeep || !mergeDuplicate || merging}
                onPress={handleMerge}
              >
                {merging ? <ActivityIndicator color={Colors.white} /> : <Text style={styles.mergeBtnText}>Merge Records</Text>}
              </TouchableOpacity>
            </View>

            {results.length === 0 && !searching && query.trim() ? (
              <Text style={styles.hint}>
                No matches for “{query.trim()}”. Try fewer tokens, a GEDCOM id (I123), or tap Find on Your claim.
              </Text>
            ) : null}
            {results.length === 0 && !searching && !query.trim() ? (
              <Text style={styles.hint}>
                Search any name order (typos OK), or open Links on Your claim for link surgery.
              </Text>
            ) : null}
            {results.map((row) => {
              const name = [row.first_name, row.last_name].filter(Boolean).join(' ') || row.gedcom_id;
              return (
                <View key={row.gedcom_id} style={styles.resultCard}>
                  <TouchableOpacity style={styles.resultMain} onPress={() => openEdit(row)}>
                    <Text style={styles.resultName}>{name}</Text>
                    <Text style={styles.resultId}>{row.gedcom_id}</Text>
                    {row.birth_date ? <Text style={styles.resultMeta}>b. {row.birth_date}</Text> : null}
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.mergePickBtn} onPress={() => setInspectPersonId(row.gedcom_id)}>
                    <Link2 size={14} color={Colors.accent} />
                    <Text style={styles.mergePickText}>Links</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.mergePickBtn} onPress={() => setMergeKeep(row)}>
                    <Text style={styles.mergePickText}>Keep</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.mergePickBtn} onPress={() => setMergeDuplicate(row)}>
                    <Text style={styles.mergePickText}>Dup</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.deleteIcon} onPress={() => handleDelete(row)}>
                    <Trash2 size={18} color={Colors.danger} />
                  </TouchableOpacity>
                </View>
              );
            })}
          </>
        ) : null}

        {tab === 'families' ? (
          <>
            <View style={styles.searchRow}>
              <Search size={18} color={Colors.textSecondary} />
              <TextInput
                style={styles.searchInput}
                placeholder="Type 2+ letters — parent name or F-id…"
                placeholderTextColor={Colors.textLight}
                value={familyQuery}
                onChangeText={setFamilyQuery}
                autoCorrect={false}
                autoCapitalize="none"
              />
              {familySearching ? <ActivityIndicator size="small" color={Colors.accent} /> : null}
            </View>
            {familyQuery.trim().length < 2 ? (
              <Text style={styles.hint}>
                Family list is search-only (keeps huge trees responsive). Type a parent name or family id.
              </Text>
            ) : null}

            <View style={styles.mergeSection}>
              <Text style={styles.mergeTitle}>Merge Families</Text>
              <Text style={styles.hint}>Use this when the same couple appears twice with different family IDs.</Text>
              <View style={styles.mergeRow}>
                <TouchableOpacity style={styles.mergeSlot} onPress={() => familyMergeKeep && setFamilyMergeKeep(null)}>
                  <Text style={styles.mergeSlotLabel}>Keep family</Text>
                  <Text style={styles.mergeSlotValue}>{familyMergeKeep?.id ?? '—'}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.mergeSlot} onPress={() => familyMergeDup && setFamilyMergeDup(null)}>
                  <Text style={styles.mergeSlotLabel}>Merge away</Text>
                  <Text style={styles.mergeSlotValue}>{familyMergeDup?.id ?? '—'}</Text>
                </TouchableOpacity>
              </View>
              <TouchableOpacity
                style={[styles.mergeBtn, (!familyMergeKeep || !familyMergeDup || merging) && { opacity: 0.5 }]}
                disabled={!familyMergeKeep || !familyMergeDup || merging}
                onPress={handleFamilyMerge}
              >
                {merging ? (
                  <ActivityIndicator color={Colors.white} />
                ) : (
                  <>
                    <GitMerge size={16} color={Colors.white} />
                    <Text style={styles.mergeBtnText}>Merge Families</Text>
                  </>
                )}
              </TouchableOpacity>
            </View>

            {familyHits.map((family) => renderFamilyCard(family))}
            {familyQuery.trim().length >= 2 && !familySearching && familyHits.length === 0 ? (
              <Text style={styles.hint}>No families matched.</Text>
            ) : null}
          </>
        ) : null}

        {tab === 'issues' ? (
          <>
            <View style={styles.mergeSection}>
              <Text style={styles.mergeTitle}>Bad links</Text>
              <Text style={styles.hint}>
                Use the matching tool:{'\n'}
                · Multi-parent kids → Heal multi-parent kids{'\n'}
                · Stale spouse rows / broken FKs → Heal broken FKs{'\n'}
                · Gen. inversions → Fix all generation inversions{'\n'}
                Missing parents at the tree edge are normal. Never merges people; I123 ≠ @I123@.
              </Text>
              {integrityBusy ? (
                <ActivityIndicator style={{ marginVertical: 8 }} color={Colors.accent} />
              ) : null}
              {integrityError ? <Text style={styles.issueRole}>{integrityError}</Text> : null}
              {integrityLoadedAt ? (
                <Text style={styles.hint}>Last refresh {integrityLoadedAt}</Text>
              ) : null}

              <View style={styles.scoreGrid}>
                {(
                  [
                    ['Gen. inversions', integrityLocal?.generation_inversions ?? localInversionTotal],
                    [
                      'Spouse as child',
                      Math.max(
                        integrityLocal?.spouse_and_child_same_family ?? 0,
                        integrityCounts?.spouse_and_child_same_family ?? 0
                      ),
                    ],
                    ['Parallel families', integrityLocal?.parallel_parent_families ?? duplicateGroups.length],
                    ['Broken spouse FKs', integrityCounts?.broken_spouse_fks ?? 0],
                    ['Stale spouse rows', integrityCounts?.stale_spouse_member_rows ?? 0],
                    ['Multi-parent kids', integrityCounts?.children_in_multiple_families ?? 0],
                  ] as const
                ).map(([label, value]) => (
                  <View key={label} style={[styles.scoreCell, value > 0 && styles.scoreCellHot]}>
                    <Text style={[styles.scoreValue, value > 0 && styles.scoreValueHot]}>{value}</Text>
                    <Text style={styles.scoreLabel}>{label}</Text>
                  </View>
                ))}
              </View>

              {integrityRows.length > 0 ? (
                <>
                  <Text style={[styles.sectionLabel, { marginTop: 10 }]}>
                    Cloud bad-link rows ({integrityRows.length}
                    {integrityRows.length >= 40 ? '+' : ''})
                  </Text>
                  {integrityRows.slice(0, 12).map((row, idx) => (
                    <View
                      key={`${row.issue_type}-${row.family_gedcom_id}-${row.person_gedcom_id}-${idx}`}
                      style={styles.issueGroup}
                    >
                      <Text style={styles.issueRole}>{row.issue_type}</Text>
                      <Text style={styles.familyMeta}>
                        {[row.family_gedcom_id, row.person_gedcom_id].filter(Boolean).join(' · ')}
                      </Text>
                      {row.detail ? <Text style={styles.hint}>{row.detail}</Text> : null}
                      {row.person_gedcom_id ? (
                        <TouchableOpacity
                          style={[styles.smallBtn, { alignSelf: 'flex-start', marginTop: 6 }]}
                          onPress={() => setInspectPersonId(row.person_gedcom_id)}
                        >
                          <Text style={styles.smallBtnText}>Open link surgery</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  ))}
                </>
              ) : null}

              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <TouchableOpacity
                  style={styles.smallBtn}
                  disabled={integrityBusy}
                  onPress={() => void loadIntegritySummary()}
                >
                  <Text style={styles.smallBtnText}>
                    {integrityBusy ? 'Scanning…' : 'Refresh bad links'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.smallBtn}
                  disabled={integrityBusy}
                  onPress={runHealMultiParentChildren}
                >
                  <Text style={styles.smallBtnText}>Heal multi-parent kids</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.smallBtn}
                  disabled={integrityBusy}
                  onPress={runHealRoleConsistency}
                >
                  <Text style={styles.smallBtnText}>Heal broken FKs / stale roles</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.smallBtn}
                  disabled={integrityBusy}
                  onPress={runFixAllGenerationInversions}
                >
                  <Text style={styles.smallBtnText}>Fix all generation inversions</Text>
                </TouchableOpacity>
              </View>

              {(integrityCounts?.children_in_multiple_families ?? 0) > 0 ||
              multiParentRows.length > 0 ? (
                <>
                  <Text style={[styles.sectionLabel, { marginTop: 12 }]}>
                    Multi-parent kids (
                    {integrityCounts?.children_in_multiple_families ?? multiParentRows.length}
                    {multiParentRows.length >= 40 ? ', showing 40' : ''})
                  </Text>
                  <Text style={styles.hint}>
                    Child linked as child on more than one family. Safe heal keeps the fullest
                    compatible parent family and drops subset/parentless extras; conflicting couples
                    stay for link surgery.
                  </Text>
                  {multiParentRows.slice(0, 12).map((row) => {
                    const name =
                      [row.first_name, row.last_name].filter(Boolean).join(' ') ||
                      row.child_gedcom_id;
                    return (
                      <View key={row.child_gedcom_id} style={styles.issueGroup}>
                        <Text style={styles.mergeTitle}>{name}</Text>
                        <Text style={styles.familyMeta}>
                          {row.child_gedcom_id} · {row.family_count} families
                        </Text>
                        {row.parent_pairs?.length ? (
                          <Text style={styles.hint}>{row.parent_pairs.slice(0, 3).join('\n')}</Text>
                        ) : null}
                        <TouchableOpacity
                          style={[styles.smallBtn, { alignSelf: 'flex-start', marginTop: 6 }]}
                          onPress={() => setInspectPersonId(row.child_gedcom_id)}
                        >
                          <Text style={styles.smallBtnText}>Open link surgery</Text>
                        </TouchableOpacity>
                      </View>
                    );
                  })}
                </>
              ) : null}
            </View>

            <View style={styles.mergeSection}>
              <Text style={styles.mergeTitle}>Generation inversions</Text>
              <Text style={styles.hint}>
                Spouse on their own parent family, or marriage listing siblings as children. Often
                empty while multi-parent / stale-role counts are still high — those use different
                heals above. Per-person One-click fix is in link surgery.
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                <TouchableOpacity
                  style={styles.smallBtn}
                  onPress={() => void loadCloudInversions()}
                  disabled={loadingInversions || integrityBusy}
                >
                  {loadingInversions ? (
                    <ActivityIndicator size="small" color={Colors.accent} />
                  ) : (
                    <Text style={styles.smallBtnText}>Refresh cloud audit</Text>
                  )}
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.smallBtn}
                  disabled={integrityBusy}
                  onPress={runFixAllGenerationInversions}
                >
                  <Text style={styles.smallBtnText}>Fix all (cloud)</Text>
                </TouchableOpacity>
              </View>
            </View>

            {scanningIssues ? (
              <View style={{ paddingVertical: 24, alignItems: 'center', gap: 8 }}>
                <ActivityIndicator color={Colors.accent} />
                <Text style={styles.hint}>Scanning local tree for link issues…</Text>
              </View>
            ) : null}

            {!scanningIssues && localInversions.length === 0 && cloudInversions.length === 0 ? (
              <Text style={styles.hint}>No generation inversions detected locally.</Text>
            ) : null}
            {!scanningIssues && (localInversions.length > 0 || cloudInversions.length > 0) ? (
              <>
                {localInversions.map((row) => (
                  <View key={`local-${row.personId}-${row.familyId}-${row.reason}`} style={styles.issueGroup}>
                    <Text style={styles.mergeTitle}>{row.personName}</Text>
                    <Text style={styles.issueRole}>
                      {row.reason === 'spouse_on_own_child_family'
                        ? `Wrong role: SPOUSE (${row.spouseRole}) on parent family — should be CHILD`
                        : `Wrong role: siblings listed as CHILD of this person's marriage`}
                    </Text>
                    <Text style={styles.familyMeta}>
                      {row.personId} · {row.familyId} · {row.spouseRole}
                    </Text>
                    <Text style={styles.hint}>{row.detail}</Text>
                    <TouchableOpacity
                      style={[styles.smallBtn, { alignSelf: 'flex-start', marginTop: 8 }]}
                      onPress={() => setInspectPersonId(row.personId)}
                    >
                      <Text style={styles.smallBtnText}>Fix roles in link surgery</Text>
                    </TouchableOpacity>
                  </View>
                ))}
                {cloudInversions.length > 0 ? (
                  <Text style={[styles.sectionLabel, { marginTop: 8 }]}>Cloud audit rows</Text>
                ) : null}
                {cloudInversions.map((row, idx) => (
                  <View
                    key={`cloud-${row.person_gedcom_id}-${row.family_gedcom_id}-${row.reason}-${idx}`}
                    style={styles.issueGroup}
                  >
                    <Text style={styles.mergeTitle}>{row.person_name || row.person_gedcom_id}</Text>
                    <Text style={styles.issueRole}>
                      {String(row.reason).includes('spouse')
                        ? `Wrong role: SPOUSE (${row.spouse_role}) — check parent vs spouse`
                        : `Wrong role involving CHILD links`}
                    </Text>
                    <Text style={styles.familyMeta}>
                      {row.person_gedcom_id} · {row.family_gedcom_id} · {row.spouse_role}
                    </Text>
                    <Text style={styles.hint}>{row.detail}</Text>
                    <TouchableOpacity
                      style={[styles.smallBtn, { alignSelf: 'flex-start', marginTop: 8 }]}
                      onPress={() => setInspectPersonId(row.person_gedcom_id)}
                    >
                      <Text style={styles.smallBtnText}>Fix roles in link surgery</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </>
            ) : null}

            <View style={styles.mergeSection}>
              <Text style={styles.mergeTitle}>Parallel Families</Text>
              <Text style={styles.hint}>
                Same parents linked through more than one family ID — usually from a local add/merge. Collapse them to restore a single spouse link.
              </Text>
              <TouchableOpacity
                style={[styles.mergeBtn, (duplicateGroups.length === 0 || merging) && { opacity: 0.5 }]}
                disabled={duplicateGroups.length === 0 || merging}
                onPress={handleCollapseAllDuplicates}
              >
                {merging ? (
                  <ActivityIndicator color={Colors.white} />
                ) : (
                  <Text style={styles.mergeBtnText}>
                    Collapse all ({duplicateGroups.length} group{duplicateGroups.length === 1 ? '' : 's'})
                  </Text>
                )}
              </TouchableOpacity>
            </View>

            {!scanningIssues && duplicateGroups.length === 0 ? (
              <Text style={styles.hint}>No parallel families detected in the local tree.</Text>
            ) : null}
            {!scanningIssues
              ? duplicateGroups.map((group) => {
                const sample = group[0];
                const husband = sample.husbandId ? getPerson(sample.husbandId) : null;
                const wife = sample.wifeId ? getPerson(sample.wifeId) : null;
                return (
                  <View key={parentPairKey(sample)} style={styles.issueGroup}>
                    <Text style={styles.mergeTitle}>
                      {displayName(husband, sample.husbandId ?? '—')} & {displayName(wife, sample.wifeId ?? '—')}
                    </Text>
                    <Text style={styles.familyMeta}>{group.length} families</Text>
                    {group.map((family) => renderFamilyCard(family))}
                  </View>
                );
              })
            : null}
          </>
        ) : null}
      </ScrollView>

      <Modal
        visible={!!inspectPersonId}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setInspectPersonId(null)}
      >
        <View style={styles.linkModalShell}>
          <View style={styles.linkModalHeader}>
            <Text style={styles.linkModalTitle}>Person Links</Text>
            <TouchableOpacity onPress={() => setInspectPersonId(null)} hitSlop={12}>
              <Text style={styles.linkModalClose}>Close</Text>
            </TouchableOpacity>
          </View>
          {inspectPersonId ? (
            <ScrollView contentContainerStyle={styles.linkModalBody}>
              <PersonLinkSurgeryPanel
                personId={inspectPersonId}
                onClose={() => setInspectPersonId(null)}
                onOpenPerson={(id) => {
                  const hit = lookupIndividual(treeData?.individuals, id);
                  setInspectPersonId(hit?.id ?? id);
                }}
                onFixed={(fixedId) => {
                  // Stay on current tab (Issues). Prune fixed rows immediately.
                  setLocalInversions((prev) => {
                    const next = prev.filter((r) => !exactGedcomId(r.personId, fixedId));
                    setLocalInversionTotal((total) =>
                      Math.max(next.length, total - (prev.length - next.length))
                    );
                    return next;
                  });
                  setCloudInversions((prev) =>
                    prev.filter((r) => !exactGedcomId(r.person_gedcom_id, fixedId))
                  );
                }}
              />
            </ScrollView>
          ) : null}
        </View>
      </Modal>

      <Modal visible={!!selected} animationType="slide" presentationStyle="pageSheet">
        <KeyboardAvoidingView style={styles.modal} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Text style={styles.modalTitle}>Edit {selected?.gedcom_id}</Text>
          {(['first_name', 'last_name', 'gender', 'birth_date', 'birth_place', 'death_date', 'death_place', 'notes'] as const).map((field) => (
            <View key={field} style={styles.fieldGroup}>
              <Text style={styles.fieldLabel}>{field.replace(/_/g, ' ')}</Text>
              <TextInput
                style={[styles.fieldInput, field === 'notes' && styles.fieldInputMultiline]}
                value={editFields[field] ?? ''}
                onChangeText={(v) => setEditFields((f) => ({ ...f, [field]: v }))}
                multiline={field === 'notes'}
              />
            </View>
          ))}
          <View style={styles.modalActions}>
            <TouchableOpacity style={styles.modalCancel} onPress={() => setSelected(null)}>
              <Text style={styles.modalCancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.modalSave} onPress={() => void handleSave()} disabled={saving}>
              {saving ? <ActivityIndicator color={Colors.white} /> : (
                <>
                  <Save size={16} color={Colors.white} />
                  <Text style={styles.modalSaveText}>Save</Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function parentPairKey(family: GedcomFamily): string {
  return `${family.husbandId ?? ''}|${family.wifeId ?? ''}`;
}

function createStyles(Colors: ColorPalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.background },
  denied: { textAlign: 'center', marginTop: 40, color: Colors.textSecondary },
  syncBanner: { margin: 16, marginBottom: 8, padding: 12, backgroundColor: Colors.card, borderRadius: 12, borderWidth: 1, borderColor: Colors.cardBorder, gap: 4 },
  syncText: { fontSize: 13, fontWeight: '600' as const, color: Colors.text },
  syncTextSecondary: { fontSize: 12, color: Colors.textSecondary },
  issueBannerText: { fontSize: 12, color: Colors.danger, fontWeight: '600' as const, marginTop: 2 },
  issueRole: {
    fontSize: 13,
    fontWeight: '700' as const,
    color: Colors.danger,
    marginBottom: 4,
  },
  scoreGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 6,
  },
  scoreCell: {
    minWidth: '30%',
    flexGrow: 1,
    backgroundColor: Colors.card,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Colors.cardBorder,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  scoreCellHot: {
    borderColor: 'rgba(196, 92, 74, 0.45)',
    backgroundColor: 'rgba(196, 92, 74, 0.08)',
  },
  scoreValue: {
    fontSize: 18,
    fontWeight: '800' as const,
    color: Colors.text,
  },
  scoreValueHot: {
    color: Colors.danger,
  },
  scoreLabel: {
    fontSize: 11,
    color: Colors.textSecondary,
    marginTop: 2,
  },
  syncRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  syncRefresh: { fontSize: 12, color: Colors.accent, fontWeight: '600' as const },
  tabs: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, marginBottom: 8 },
  tab: { flex: 1, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', paddingVertical: 10, borderRadius: 10, backgroundColor: Colors.card, borderWidth: 1, borderColor: Colors.cardBorder },
  tabActive: { backgroundColor: Colors.accent, borderColor: Colors.accent },
  tabText: { fontSize: 12, fontWeight: '600' as const, color: Colors.textSecondary },
  tabTextActive: { color: Colors.white },
  searchRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 12, paddingHorizontal: 12, backgroundColor: Colors.card, borderRadius: 12, borderWidth: 1, borderColor: Colors.cardBorder, gap: 8 },
  searchInput: { flex: 1, fontSize: 15, color: Colors.text, paddingVertical: 12 },
  searchBtn: { backgroundColor: Colors.accent, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 8 },
  searchBtnText: { color: Colors.white, fontWeight: '600' as const },
  searchMeta: { fontSize: 11, color: Colors.textLight, marginBottom: 8, marginTop: -4 },
  selfCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginBottom: 12,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Colors.accent,
    backgroundColor: Colors.card,
  },
  selfLabel: { fontSize: 11, fontWeight: '700' as const, color: Colors.accent, textTransform: 'uppercase' as const, marginBottom: 2 },
  scrollContent: { paddingHorizontal: 16, paddingBottom: 40 },
  mergeSection: { marginBottom: 16, padding: 14, backgroundColor: Colors.card, borderRadius: 12, borderWidth: 1, borderColor: Colors.cardBorder },
  mergeTitle: { fontSize: 16, fontWeight: '700' as const, color: Colors.text, marginBottom: 6 },
  mergeRow: { flexDirection: 'row', gap: 8, marginTop: 8 },
  mergeSlot: { flex: 1, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: Colors.cardBorder, backgroundColor: Colors.background },
  mergeSlotLabel: { fontSize: 11, color: Colors.textSecondary },
  mergeSlotValue: { fontSize: 13, fontWeight: '600' as const, color: Colors.text, marginTop: 4 },
  mergeBtn: { marginTop: 12, backgroundColor: Colors.danger, borderRadius: 10, paddingVertical: 12, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 8 },
  mergeBtnText: { color: Colors.white, fontWeight: '600' as const },
  mergePickBtn: { paddingHorizontal: 8, justifyContent: 'center', alignItems: 'center', gap: 2 },
  mergePickText: { fontSize: 11, color: Colors.accent, fontWeight: '600' as const },
  hint: { fontSize: 13, color: Colors.textSecondary, marginTop: 4, marginBottom: 8, lineHeight: 18 },
  resultCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: Colors.card, borderRadius: 12, borderWidth: 1, borderColor: Colors.cardBorder, marginBottom: 8, overflow: 'hidden' },
  resultMain: { flex: 1, padding: 14 },
  resultName: { fontSize: 15, fontWeight: '600' as const, color: Colors.text },
  resultId: { fontSize: 11, color: Colors.textLight, marginTop: 2 },
  resultMeta: { fontSize: 12, color: Colors.textSecondary, marginTop: 4 },
  deleteIcon: { padding: 14 },
  inspectCard: { marginBottom: 16, padding: 14, backgroundColor: Colors.card, borderRadius: 12, borderWidth: 1, borderColor: Colors.accent },
  inspectHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  sectionLabel: { marginTop: 12, marginBottom: 6, fontSize: 12, fontWeight: '700' as const, color: Colors.textSecondary, textTransform: 'uppercase' as const },
  openPersonBtn: { marginTop: 8, marginBottom: 4 },
  openPersonText: { color: Colors.accent, fontWeight: '600' as const, fontSize: 13 },
  mapBlock: { marginBottom: 8 },
  mapLine: { fontSize: 13, color: Colors.text, marginBottom: 4 },
  familyCard: { backgroundColor: Colors.background, borderRadius: 10, borderWidth: 1, borderColor: Colors.cardBorder, padding: 12, marginBottom: 8 },
  familyHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  familyId: { fontSize: 13, fontWeight: '700' as const, color: Colors.text },
  familyParents: { fontSize: 14, color: Colors.text, marginTop: 4, fontWeight: '600' as const },
  familyMeta: { fontSize: 12, color: Colors.textSecondary, marginTop: 2 },
  childChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  childChip: { backgroundColor: 'rgba(200, 149, 108, 0.12)', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  childChipText: { fontSize: 12, color: Colors.accent, fontWeight: '500' as const },
  familyActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  smallBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: Colors.cardBorder, backgroundColor: Colors.card },
  smallBtnText: { fontSize: 12, color: Colors.accent, fontWeight: '600' as const },
  smallBtnDanger: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: 'rgba(196, 92, 74, 0.3)', backgroundColor: 'rgba(196, 92, 74, 0.08)' },
  smallBtnDangerText: { fontSize: 12, color: Colors.danger, fontWeight: '600' as const },
  issueGroup: { marginBottom: 16, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(196, 92, 74, 0.25)', backgroundColor: Colors.card },
  linkModalShell: { flex: 1, backgroundColor: Colors.background, paddingTop: Platform.OS === 'ios' ? 12 : 0 },
  linkModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: Colors.cardBorder,
  },
  linkModalTitle: { fontSize: 17, fontWeight: '700' as const, color: Colors.text },
  linkModalClose: { fontSize: 15, fontWeight: '600' as const, color: Colors.accent },
  linkModalBody: { padding: 16, paddingBottom: 40 },
  modal: { flex: 1, padding: 20, backgroundColor: Colors.background },
  modalTitle: { fontSize: 18, fontWeight: '700' as const, color: Colors.text, marginBottom: 16 },
  fieldGroup: { marginBottom: 12 },
  fieldLabel: { fontSize: 12, color: Colors.textSecondary, marginBottom: 4, textTransform: 'capitalize' as const },
  fieldInput: { borderWidth: 1, borderColor: Colors.cardBorder, borderRadius: 8, padding: 10, fontSize: 15, color: Colors.text, backgroundColor: Colors.card },
  fieldInputMultiline: { minHeight: 80, textAlignVertical: 'top' },
  modalActions: { flexDirection: 'row', gap: 12, marginTop: 20 },
  modalCancel: { flex: 1, padding: 14, alignItems: 'center', borderRadius: 10, borderWidth: 1, borderColor: Colors.cardBorder },
  modalCancelText: { color: Colors.textSecondary, fontWeight: '600' as const },
  modalSave: { flex: 1, flexDirection: 'row', gap: 8, padding: 14, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: Colors.success },
  modalSaveText: { color: Colors.white, fontWeight: '600' as const },
});
}
