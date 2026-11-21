import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  Alert,
  ActivityIndicator,
  Modal,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { useColors, type ColorPalette } from '@/contexts/ThemeContext';
import { useFamilyTree } from '@/contexts/FamilyTreeContext';
import { displayName } from '@/utils/family-admin';
import {
  buildPersonLinkSurgeryView,
  planOneClickLinkFix,
  smellLabel,
  type LinkSmell,
  type OneClickFixPlan,
} from '@/utils/link-surgery';
import { searchIndividuals } from '@/utils/gedcom-parser';
import { lookupFamily, lookupIndividual } from '@/utils/gedcom-id';
import {
  adminClearFamilySpouse,
  adminFixPersonGenerationLinks,
  adminKeepOnlyChildFamily,
  adminUnlinkChild,
  type GenerationLinkFixAction,
} from '@/lib/supabase-rpc';
import { okOrAlreadyApplied } from '@/utils/link-fix-errors';

type Props = {
  personId: string;
  onClose: () => void;
  onOpenPerson: (id: string) => void;
  /** Called after a successful fix so the parent can prune Issues without changing tabs. */
  onFixed?: (personId: string) => void;
};

export default function PersonLinkSurgeryPanel({
  personId,
  onClose,
  onOpenPerson,
  onFixed,
}: Props) {
  const Colors = useColors();
  const styles = useMemo(() => createStyles(Colors), [Colors]);
  const {
    treeData,
    getPerson,
    removeChildFromFamily,
    editParentFamily,
    linkChildToFamily,
    clearPersonAsSpouseFromFamily,
    refreshFromCloud,
    refreshLinkTargets,
  } = useFamilyTree();

  const [busy, setBusy] = useState(false);
  const [moveModal, setMoveModal] = useState<{ childId: string; fromFamilyId: string } | null>(null);
  const [moveTarget, setMoveTarget] = useState('');
  const [linkModal, setLinkModal] = useState<{ familyId: string } | null>(null);
  const [linkChildId, setLinkChildId] = useState('');

  const view = useMemo(() => {
    if (!treeData) return null;
    return buildPersonLinkSurgeryView(personId, treeData);
  }, [treeData, personId]);

  /** Cloud RPC is the write. Local mirror does not upsert again (that race reported a false failure). */
  const clearSpouseStep = useCallback(
    async (targetPersonId: string, familyId: string, role: 'husband' | 'wife') => {
      const cloud = await adminClearFamilySpouse(familyId, role);
      const cloudOk = okOrAlreadyApplied(cloud);
      if (!cloudOk.success && !/does not exist|schema cache|PGRST202/i.test(cloud.error ?? '')) {
        return cloudOk;
      }
      const local = await clearPersonAsSpouseFromFamily(targetPersonId, familyId, {
        syncCloud: cloud.success ? false : true,
      });
      if (cloud.success) return { success: true as const };
      return okOrAlreadyApplied(local);
    },
    [clearPersonAsSpouseFromFamily]
  );

  const unlinkChildStep = useCallback(
    async (childId: string, familyId: string) => {
      const cloud = await adminUnlinkChild(childId, familyId);
      const cloudOk = okOrAlreadyApplied(cloud);
      if (!cloudOk.success && !/does not exist|schema cache|PGRST202/i.test(cloud.error ?? '')) {
        return cloudOk;
      }
      const local = await removeChildFromFamily(childId, familyId, {
        syncCloud: cloud.success ? false : true,
      });
      if (cloud.success) return { success: true as const };
      return okOrAlreadyApplied(local);
    },
    [removeChildFromFamily]
  );

  const mirrorCloudActions = useCallback(
    async (actions: GenerationLinkFixAction[]) => {
      for (const action of actions) {
        if (action.already_applied) continue;
        if (action.type === 'clear_spouse' && action.family && action.role) {
          await clearPersonAsSpouseFromFamily(personId, action.family, { syncCloud: false });
        } else if (action.type === 'unlink_child' && action.child && action.family) {
          await removeChildFromFamily(action.child, action.family, { syncCloud: false });
        }
      }
    },
    [personId, clearPersonAsSpouseFromFamily, removeChildFromFamily]
  );

  const run = useCallback(
    async (
      label: string,
      fn: () => Promise<{ success: boolean; error?: string; familyIds?: string[] }>
    ) => {
      setBusy(true);
      let result: { success: boolean; error?: string; familyIds?: string[] };
      try {
        result = await fn();
      } catch (e) {
        setBusy(false);
        Alert.alert('Failed', e instanceof Error ? e.message : `${label} failed`);
        return;
      }
      if (!result.success) {
        setBusy(false);
        Alert.alert('Failed', result.error ?? `${label} failed`);
        return;
      }
      try {
        const fams = result.familyIds ?? [];
        if (fams.length > 0) {
          await refreshLinkTargets(fams, [personId]);
        } else {
          await refreshFromCloud({ force: true });
        }
      } catch {
        // Fix already landed; refresh failure shouldn't look like a failed fix.
      }
      setBusy(false);
      onFixed?.(personId);
      Alert.alert('Done', label);
    },
    [refreshFromCloud, refreshLinkTargets, onFixed, personId]
  );

  const confirmUnlinkChild = (childId: string, familyId: string) => {
    const child = getPerson(childId);
    const name = displayName(child, childId);
    Alert.alert(
      'Unlink — Child',
      `Role: CHILD\n\nRemove ${name} as a child of family ${familyId}?\n\nThey will no longer appear under that couple’s children.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unlink child',
          style: 'destructive',
          onPress: () => {
            void run(`Unlinked ${name} as CHILD`, async () => {
              const step = await unlinkChildStep(childId, familyId);
              return { ...step, familyIds: [familyId] };
            });
          },
        },
      ]
    );
  };

  const confirmKeepOnly = (familyId: string) => {
    const name = displayName(view?.person, personId);
    Alert.alert(
      'Keep only — Child of parents',
      `Role: CHILD (of parents)\n\nKeep ${name} as a child of family ${familyId} only.\n\nAll other parent-family links for this person will be dropped.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Keep as child here',
          style: 'destructive',
          onPress: () => {
            void run(`Kept ${name} as CHILD of ${familyId} only`, async () => {
              const cloud = await adminKeepOnlyChildFamily(personId, familyId);
              if (!cloud.success) return { success: false, error: cloud.error };
              // Local tree may still show other child links until cloud sync lands.
              await refreshFromCloud();
              return { success: true };
            });
          },
        },
      ]
    );
  };

  const confirmClearSpouse = (familyId: string, role: 'husband' | 'wife') => {
    const name = displayName(view?.person, personId);
    Alert.alert(
      'Remove — Spouse',
      `Role: SPOUSE (${role})\n\nClear ${name} as ${role}/spouse on family ${familyId}.\n\nChildren stay on the family. Use this when someone was wrongly attached as a spouse on their parents’ family (siblings show up as children).`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove spouse link',
          style: 'destructive',
          onPress: () => {
            void run(`Removed ${name} as SPOUSE (${role})`, async () => {
              const step = await clearSpouseStep(personId, familyId, role);
              return { ...step, familyIds: [familyId] };
            });
          },
        },
      ]
    );
  };

  const resolveMoveFamilyId = (raw: string): string | null => {
    const hit = lookupFamily(treeData?.families, raw.trim());
    return hit?.id ?? null;
  };

  const resolveLinkChildId = (raw: string): string | null => {
    const hit = lookupIndividual(treeData?.individuals, raw.trim());
    if (hit) return hit.id;
    if (!treeData) return null;
    const soft = searchIndividuals(raw.trim(), treeData);
    return soft[0]?.id ?? null;
  };

  const familySearchHits = useMemo(() => {
    if (!treeData || !moveTarget.trim() || moveTarget.trim().length < 2) return [];
    const q = moveTarget.trim().toLowerCase();
    const out: { id: string; label: string }[] = [];
    treeData.families.forEach((family) => {
      if (out.length >= 8) return;
      const husband = family.husbandId ? treeData.individuals.get(family.husbandId) : null;
      const wife = family.wifeId ? treeData.individuals.get(family.wifeId) : null;
      const label = [
        family.id,
        husband ? displayName(husband) : null,
        wife ? displayName(wife) : null,
      ]
        .filter(Boolean)
        .join(' · ');
      if (label.toLowerCase().includes(q) || family.id.toLowerCase().includes(q)) {
        out.push({ id: family.id, label });
      }
    });
    return out;
  }, [treeData, moveTarget]);

  const personSearchHits = useMemo(() => {
    if (!treeData || !linkChildId.trim() || linkChildId.trim().length < 2) return [];
    return searchIndividuals(linkChildId.trim(), treeData)
      .slice(0, 8)
      .map((p) => ({ id: p.id, label: `${displayName(p)} · ${p.id}` }));
  }, [treeData, linkChildId]);

  const submitMove = (explicitFamilyId?: string) => {
    if (!moveModal) return;
    const toFamilyId = explicitFamilyId ?? resolveMoveFamilyId(moveTarget) ?? moveTarget.trim();
    if (!toFamilyId) {
      Alert.alert('Missing Family', 'Enter a family ID or pick a search hit.');
      return;
    }
    const resolved = resolveMoveFamilyId(toFamilyId) ?? toFamilyId;
    if (!treeData?.families.has(resolved) && !lookupFamily(treeData?.families, resolved)) {
      Alert.alert('Not Found', `No local family ${resolved}. Sync or check the ID.`);
      return;
    }
    const { childId, fromFamilyId } = moveModal;
    const name = displayName(getPerson(childId), childId);
    Alert.alert(
      'Move — Child',
      `Role: CHILD\n\nSet ${name} as a child of family ${resolved} (moving from ${fromFamilyId}).\n\nThey will be a CHILD of the parents on that family — not a spouse.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Set as child',
          style: 'destructive',
          onPress: () => {
            setMoveModal(null);
            setMoveTarget('');
            void run(`Set ${name} as CHILD of ${resolved}`, async () =>
              editParentFamily(childId, resolved)
            );
          },
        },
      ]
    );
  };

  const submitLinkChild = (explicitChildId?: string) => {
    if (!linkModal) return;
    const childId = explicitChildId ?? resolveLinkChildId(linkChildId);
    if (!childId) {
      Alert.alert('Missing Person', 'Enter a name or GEDCOM ID, or pick a search hit.');
      return;
    }
    if (!getPerson(childId) && !lookupIndividual(treeData?.individuals, childId)) {
      Alert.alert('Not Found', `No local person ${childId}. Sync from cloud or check the ID.`);
      return;
    }
    const familyId = linkModal.familyId;
    const name = displayName(getPerson(childId), childId);
    Alert.alert(
      'Link — Child',
      `Role: CHILD\n\nSet ${name} as a child of family ${familyId}.\n\nThey will appear under that couple’s children — not as a spouse or parent.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Set as child',
          onPress: () => {
            setLinkModal(null);
            setLinkChildId('');
            void run(`Set ${name} as CHILD of ${familyId}`, async () =>
              linkChildToFamily(childId, familyId)
            );
          },
        },
      ]
    );
  };

  const applyLocalPlan = useCallback(
    async (plan: OneClickFixPlan) => {
      const errors: string[] = [];
      let done = 0;
      for (const action of plan.actions) {
        try {
          const step =
            action.type === 'clear_spouse'
              ? await clearSpouseStep(action.personId, action.familyId, action.role)
              : await unlinkChildStep(action.childId, action.familyId);
          if (!step.success) {
            errors.push(`${action.label}: ${step.error}`);
            continue;
          }
          done += 1;
        } catch (e) {
          errors.push(`${action.label}: ${e instanceof Error ? e.message : 'unexpected error'}`);
        }
      }
      if (done === plan.actions.length) {
        return {
          success: true as const,
          message: `Applied ${done} fix step${done === 1 ? '' : 's'} for ${plan.personName}.`,
        };
      }
      if (done === 0) {
        return { success: false as const, error: errors.slice(0, 3).join('\n') || 'No steps applied' };
      }
      return {
        success: true as const,
        message: `Applied ${done}/${plan.actions.length}. Remaining:\n${errors.slice(0, 3).join('\n')}`,
      };
    },
    [clearSpouseStep, unlinkChildStep]
  );

  const applyOneClickPlan = useCallback(
    async (plan: OneClickFixPlan) => {
      const familyIdsFromActions = (
        actions: Array<{ family?: string; familyId?: string }>
      ) =>
        Array.from(
          new Set(
            actions
              .map((a) => a.familyId || a.family || '')
              .filter(Boolean)
          )
        );

      const cloud = await adminFixPersonGenerationLinks(plan.personId);
      if (cloud.success) {
        await mirrorCloudActions(cloud.actions ?? []);
        const famIds = familyIdsFromActions([
          ...(cloud.actions ?? []),
          ...plan.actions.map((a) => ({ familyId: a.familyId })),
        ]);
        try {
          if (famIds.length > 0) await refreshLinkTargets(famIds, [plan.personId]);
          else await refreshFromCloud({ force: true });
        } catch {
          // ignore
        }
        if (cloud.alreadyClean || (cloud.actionCount ?? 0) === 0) {
          return {
            success: true as const,
            message: `${cloud.personName || plan.personName} is already clean in the cloud.`,
          };
        }
        const lines = (cloud.actions ?? [])
          .map((a) => a.label)
          .filter(Boolean)
          .slice(0, 6);
        return {
          success: true as const,
          message: [
            `Cloud applied ${cloud.actionCount} fix step${cloud.actionCount === 1 ? '' : 's'} for ${cloud.personName || plan.personName}.`,
            ...lines,
          ].join('\n'),
        };
      }
      if (cloud.missing) {
        const local = await applyLocalPlan(plan);
        if (local.success) {
          try {
            await refreshLinkTargets(familyIdsFromActions(plan.actions), [plan.personId]);
          } catch {
            // ignore
          }
        }
        return local;
      }
      return { success: false as const, error: cloud.error ?? 'Cloud fix failed' };
    },
    [mirrorCloudActions, applyLocalPlan, refreshFromCloud, refreshLinkTargets]
  );

  const runOneClickFix = useCallback(() => {
    if (!treeData) {
      Alert.alert('No tree', 'Sync from cloud first, then retry one-click fix.');
      return;
    }
    const plan = planOneClickLinkFix(personId, treeData);
    if (!plan || plan.actions.length === 0) {
      Alert.alert('Clean', plan?.summaryLines.join('\n') ?? 'Nothing to fix.');
      return;
    }
    Alert.alert(
      'One-click fix',
      plan.summaryLines.join('\n'),
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: `Apply ${plan.actions.length} fix${plan.actions.length === 1 ? '' : 'es'}`,
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusy(true);
              const result = await applyOneClickPlan(plan);
              setBusy(false);
              if (!result.success) {
                Alert.alert('Fix failed', result.error ?? 'Unknown error');
                return;
              }
              onFixed?.(personId);
              Alert.alert('Done', result.message);
            })();
          },
        },
      ]
    );
  }, [treeData, personId, applyOneClickPlan, onFixed]);

  const oneClickPlan = useMemo(() => {
    if (!treeData) return null;
    return planOneClickLinkFix(personId, treeData);
  }, [treeData, personId]);

  if (!view) {
    return (
      <View style={styles.card}>
        <Text style={styles.hint}>Person not in local tree. Sync from cloud, then reopen Links.</Text>
        <TouchableOpacity onPress={onClose}>
          <Text style={styles.link}>Close</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const renderSmellChips = (smells: LinkSmell[]) =>
    smells.length === 0 ? null : (
      <View style={styles.smellRow}>
        {smells.map((s) => (
          <View key={s} style={styles.smellChip}>
            <Text style={styles.smellText}>{smellLabel(s)}</Text>
          </View>
        ))}
      </View>
    );

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>Link surgery · {displayName(view.person)}</Text>
        <TouchableOpacity onPress={onClose} disabled={busy}>
          <Text style={styles.link}>Close</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.id}>{view.person.id}</Text>
      {busy ? <ActivityIndicator style={{ marginTop: 8 }} color={Colors.accent} /> : null}
      {renderSmellChips(view.smells)}
      {oneClickPlan && oneClickPlan.actions.length > 0 ? (
        <TouchableOpacity
          style={[styles.dangerBtn, styles.oneClickBtn]}
          disabled={busy}
          onPress={runOneClickFix}
        >
          <Text style={styles.dangerBtnText}>
            One-click fix ({oneClickPlan.actions.length})
          </Text>
          <Text style={styles.oneClickSub}>
            {oneClickPlan.actions
              .map((a) =>
                a.type === 'clear_spouse' ? 'remove wrong SPOUSE' : 'unlink sibling as CHILD'
              )
              .filter((v, i, arr) => arr.indexOf(v) === i)
              .join(' · ')}
          </Text>
        </TouchableOpacity>
      ) : null}

      <Text style={styles.section}>Their parents (this person is CHILD)</Text>
      {view.parents.length === 0 ? (
        <Text style={styles.hint}>No parents resolved.</Text>
      ) : (
        view.parents.map((p) => (
          <TouchableOpacity key={p.id} onPress={() => onOpenPerson(p.id)}>
            <Text style={styles.line}>
              <Text style={styles.roleInline}>PARENT · </Text>
              {displayName(p)} · {p.id}
            </Text>
          </TouchableOpacity>
        ))
      )}

      <Text style={styles.section}>As CHILD of parent families</Text>
      {view.parentFamilies.length === 0 ? (
        <Text style={styles.hint}>Not linked as a child in any family.</Text>
      ) : (
        view.parentFamilies.map(({ family, parents, isPrimary }) => (
          <View key={family.id} style={styles.block}>
            <View style={styles.roleBadge}>
              <Text style={styles.roleBadgeText}>CHILD</Text>
            </View>
            <Text style={styles.line}>
              {family.id}
              {isPrimary ? ' · primary' : ''}
            </Text>
            <Text style={styles.meta}>
              Parents: {parents.length ? parents.map((p) => displayName(p)).join(' & ') : '—'}
            </Text>
            <View style={styles.actions}>
              <TouchableOpacity
                style={styles.dangerBtn}
                disabled={busy}
                onPress={() => confirmUnlinkChild(personId, family.id)}
              >
                <Text style={styles.dangerBtnText}>Unlink as child</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.btn}
                disabled={busy}
                onPress={() => {
                  setMoveModal({ childId: personId, fromFamilyId: family.id });
                  setMoveTarget('');
                }}
              >
                <Text style={styles.btnText}>Move as child…</Text>
              </TouchableOpacity>
              {view.parentFamilies.length > 1 ? (
                <TouchableOpacity
                  style={styles.btn}
                  disabled={busy}
                  onPress={() => confirmKeepOnly(family.id)}
                >
                  <Text style={styles.btnText}>Keep as child here</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        ))
      )}

      <Text style={styles.section}>Siblings (same parents)</Text>
      {view.siblings.length === 0 ? (
        <Text style={styles.hint}>No siblings found.</Text>
      ) : (
        view.siblings.slice(0, 40).map((s) => (
          <TouchableOpacity key={s.id} onPress={() => onOpenPerson(s.id)}>
            <Text style={styles.line}>{displayName(s)} · {s.id} · inspect</Text>
          </TouchableOpacity>
        ))
      )}

      <Text style={styles.section}>As SPOUSE / marriage families</Text>
      {view.spouseFamilies.length === 0 ? (
        <Text style={styles.hint}>No spouse families.</Text>
      ) : (
        view.spouseFamilies.map(({ family, spouse, children, smells }) => {
          const role: 'husband' | 'wife' | null =
            family.husbandId === personId ? 'husband' : family.wifeId === personId ? 'wife' : null;
          return (
            <View key={family.id} style={styles.block}>
              <View style={[styles.roleBadge, styles.roleBadgeSpouse]}>
                <Text style={styles.roleBadgeText}>
                  SPOUSE{role ? ` · ${role.toUpperCase()}` : ''}
                </Text>
              </View>
              <Text style={styles.line}>Family {family.id}</Text>
              <Text style={styles.meta}>
                Other spouse: {displayName(spouse, '—')}
                {spouse ? ` · ${spouse.id}` : ''}
              </Text>
              {renderSmellChips(smells)}
              <Text style={styles.meta}>
                Children of this marriage ({children.length}):{' '}
                {children.length ? children.map((c) => displayName(c)).join(', ') : 'none'}
              </Text>
              <View style={styles.childList}>
                {children.map((c) => (
                  <View key={c.id} style={styles.childRow}>
                    <TouchableOpacity style={{ flex: 1 }} onPress={() => onOpenPerson(c.id)}>
                      <Text style={styles.line}>
                        <Text style={styles.roleInline}>CHILD · </Text>
                        {displayName(c)} · {c.id}
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.dangerBtn}
                      disabled={busy}
                      onPress={() => confirmUnlinkChild(c.id, family.id)}
                    >
                      <Text style={styles.dangerBtnText}>Unlink child</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.btn}
                      disabled={busy}
                      onPress={() => {
                        setMoveModal({ childId: c.id, fromFamilyId: family.id });
                        setMoveTarget('');
                      }}
                    >
                      <Text style={styles.btnText}>Move child</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </View>
              <View style={styles.actions}>
                {role ? (
                  <TouchableOpacity
                    style={styles.dangerBtn}
                    disabled={busy}
                    onPress={() => confirmClearSpouse(family.id, role)}
                  >
                    <Text style={styles.dangerBtnText}>Remove as spouse</Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  style={styles.btn}
                  disabled={busy}
                  onPress={() => {
                    setLinkModal({ familyId: family.id });
                    setLinkChildId('');
                  }}
                >
                  <Text style={styles.btnText}>Add as child…</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        })
      )}

      <Modal visible={!!moveModal} animationType="slide" presentationStyle="pageSheet">
        <KeyboardAvoidingView style={styles.modal} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView keyboardShouldPersistTaps="handled">
            <View style={[styles.roleBadge, { alignSelf: 'flex-start', marginBottom: 8 }]}>
              <Text style={styles.roleBadgeText}>SETTING AS CHILD</Text>
            </View>
            <Text style={styles.modalTitle}>Move — set as child of another family</Text>
            <Text style={styles.hint}>
              {displayName(getPerson(moveModal?.childId ?? ''), moveModal?.childId ?? '')} will be a
              CHILD of the family you pick (not a spouse). From {moveModal?.fromFamilyId}.
            </Text>
            <Text style={styles.fieldLabel}>Family ID or parent name</Text>
            <TextInput
              style={styles.input}
              value={moveTarget}
              onChangeText={setMoveTarget}
              placeholder="F123 or parent name…"
              autoCorrect={false}
            />
            {familySearchHits.map((hit) => (
              <TouchableOpacity
                key={hit.id}
                style={styles.hitRow}
                onPress={() => submitMove(hit.id)}
              >
                <Text style={styles.hitText}>{hit.label}</Text>
              </TouchableOpacity>
            ))}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancel}
                onPress={() => {
                  setMoveModal(null);
                  setMoveTarget('');
                }}
              >
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modalSave} onPress={() => submitMove()}>
                <Text style={styles.modalSaveText}>Set as child</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={!!linkModal} animationType="slide" presentationStyle="pageSheet">
        <KeyboardAvoidingView style={styles.modal} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <ScrollView keyboardShouldPersistTaps="handled">
            <View style={[styles.roleBadge, { alignSelf: 'flex-start', marginBottom: 8 }]}>
              <Text style={styles.roleBadgeText}>SETTING AS CHILD</Text>
            </View>
            <Text style={styles.modalTitle}>Add person as CHILD of {linkModal?.familyId}</Text>
            <Text style={styles.hint}>
              They will be linked as a child of this marriage — not as a spouse or parent.
            </Text>
            <Text style={styles.fieldLabel}>Name or GEDCOM ID</Text>
            <TextInput
              style={styles.input}
              value={linkChildId}
              onChangeText={setLinkChildId}
              placeholder="Name search or I123…"
              autoCorrect={false}
            />
            {personSearchHits.map((hit) => (
              <TouchableOpacity
                key={hit.id}
                style={styles.hitRow}
                onPress={() => submitLinkChild(hit.id)}
              >
                <Text style={styles.hitText}>{hit.label}</Text>
              </TouchableOpacity>
            ))}
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalCancel}
                onPress={() => {
                  setLinkModal(null);
                  setLinkChildId('');
                }}
              >
                <Text style={styles.modalCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.modalSave} onPress={() => submitLinkChild()}>
                <Text style={styles.modalSaveText}>Set as child</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

function createStyles(Colors: ColorPalette) {
  return StyleSheet.create({
    card: {
      marginBottom: 16,
      padding: 14,
      backgroundColor: Colors.card,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: Colors.accent,
    },
    header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    title: { fontSize: 16, fontWeight: '700', color: Colors.text, flex: 1, marginRight: 8 },
    id: { fontSize: 11, color: Colors.textLight, marginTop: 2 },
    link: { color: Colors.accent, fontWeight: '600', fontSize: 13, marginTop: 6 },
    roleBadge: {
      alignSelf: 'flex-start',
      backgroundColor: 'rgba(200, 149, 108, 0.18)',
      borderRadius: 6,
      paddingHorizontal: 8,
      paddingVertical: 3,
      marginBottom: 6,
    },
    roleBadgeSpouse: {
      backgroundColor: 'rgba(120, 140, 200, 0.22)',
    },
    roleBadgeText: {
      fontSize: 11,
      fontWeight: '800' as const,
      color: Colors.text,
      letterSpacing: 0.4,
    },
    roleInline: {
      fontSize: 11,
      fontWeight: '800' as const,
      color: Colors.accent,
    },
    oneClickBtn: {
      alignSelf: 'flex-start',
      marginTop: 8,
      paddingVertical: 10,
      paddingHorizontal: 12,
      gap: 2,
    },
    oneClickSub: {
      fontSize: 11,
      color: Colors.danger,
      opacity: 0.85,
      fontWeight: '500' as const,
      marginTop: 2,
    },
    section: {
      marginTop: 14,
      marginBottom: 6,
      fontSize: 12,
      fontWeight: '700',
      color: Colors.textSecondary,
      textTransform: 'uppercase',
    },
    hint: { fontSize: 13, color: Colors.textSecondary, lineHeight: 18 },
    line: { fontSize: 13, color: Colors.text, marginBottom: 4 },
    meta: { fontSize: 12, color: Colors.textSecondary, marginBottom: 4 },
    block: {
      backgroundColor: Colors.background,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: Colors.cardBorder,
      padding: 10,
      marginBottom: 8,
    },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
    btn: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: Colors.cardBorder,
      backgroundColor: Colors.card,
    },
    btnText: { fontSize: 12, color: Colors.accent, fontWeight: '600' },
    dangerBtn: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: 'rgba(196, 92, 74, 0.3)',
      backgroundColor: 'rgba(196, 92, 74, 0.08)',
    },
    dangerBtnText: { fontSize: 12, color: Colors.danger, fontWeight: '600' },
    smellRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
    smellChip: {
      backgroundColor: 'rgba(196, 92, 74, 0.12)',
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    smellText: { fontSize: 11, color: Colors.danger, fontWeight: '600' },
    childList: { marginTop: 4, gap: 4 },
    childRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    hitRow: {
      paddingVertical: 10,
      paddingHorizontal: 8,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: Colors.cardBorder,
    },
    hitText: { fontSize: 14, color: Colors.text },
    modal: { flex: 1, padding: 20, backgroundColor: Colors.background },
    modalTitle: { fontSize: 18, fontWeight: '700', color: Colors.text, marginBottom: 12 },
    fieldLabel: { fontSize: 12, color: Colors.textSecondary, marginBottom: 4 },
    input: {
      borderWidth: 1,
      borderColor: Colors.cardBorder,
      borderRadius: 8,
      padding: 10,
      fontSize: 15,
      color: Colors.text,
      backgroundColor: Colors.card,
    },
    modalActions: { flexDirection: 'row', gap: 12, marginTop: 20 },
    modalCancel: {
      flex: 1,
      padding: 14,
      alignItems: 'center',
      borderRadius: 10,
      borderWidth: 1,
      borderColor: Colors.cardBorder,
    },
    modalCancelText: { color: Colors.textSecondary, fontWeight: '600' },
    modalSave: {
      flex: 1,
      padding: 14,
      alignItems: 'center',
      borderRadius: 10,
      backgroundColor: Colors.accent,
    },
    modalSaveText: { color: Colors.white, fontWeight: '600' },
  });
}
