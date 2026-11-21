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
} from 'react-native';
import { useColors, type ColorPalette } from '@/contexts/ThemeContext';
import { useFamilyTree } from '@/contexts/FamilyTreeContext';
import { displayName } from '@/utils/family-admin';
import {
  buildPersonLinkSurgeryView,
  smellLabel,
  type LinkSmell,
} from '@/utils/link-surgery';
import {
  adminClearFamilySpouse,
  adminKeepOnlyChildFamily,
  adminUnlinkChild,
} from '@/lib/supabase-rpc';

type Props = {
  personId: string;
  onClose: () => void;
  onOpenPerson: (id: string) => void;
};

export default function PersonLinkSurgeryPanel({ personId, onClose, onOpenPerson }: Props) {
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

  const run = useCallback(
    async (label: string, fn: () => Promise<{ success: boolean; error?: string }>) => {
      setBusy(true);
      const result = await fn();
      setBusy(false);
      if (!result.success) {
        Alert.alert('Failed', result.error ?? `${label} failed`);
        return;
      }
      void refreshFromCloud();
      Alert.alert('Done', label);
    },
    [refreshFromCloud]
  );

  const confirmUnlinkChild = (childId: string, familyId: string) => {
    const child = getPerson(childId);
    Alert.alert(
      'Unlink Child',
      `Remove ${displayName(child, childId)} from family ${familyId}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unlink',
          style: 'destructive',
          onPress: () => {
            void run('Child unlinked', async () => {
              const local = await removeChildFromFamily(childId, familyId);
              if (!local.success) return local;
              const cloud = await adminUnlinkChild(childId, familyId);
              if (!cloud.success) {
                return { success: false, error: cloud.error ?? 'Cloud unlink failed' };
              }
              return { success: true };
            });
          },
        },
      ]
    );
  };

  const confirmKeepOnly = (familyId: string) => {
    Alert.alert(
      'Keep Only This Parent Family',
      `Drop every other parent-family link for ${displayName(view?.person, personId)} and keep only ${familyId}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Keep Only',
          style: 'destructive',
          onPress: () => {
            void run('Kept only this parent family', async () => {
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
    Alert.alert(
      'Remove Spouse Link',
      `Clear ${displayName(view?.person, personId)} as ${role} of ${familyId}?\n\nChildren stay on the family. This fixes siblings wrongly appearing as children when someone was attached as a spouse on their parents' family.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear Spouse',
          style: 'destructive',
          onPress: () => {
            void run('Spouse link cleared', async () => {
              const local = await clearPersonAsSpouseFromFamily(personId, familyId);
              if (!local.success) return local;
              const cloud = await adminClearFamilySpouse(familyId, role);
              if (!cloud.success) {
                return { success: false, error: cloud.error ?? 'Cloud clear spouse failed' };
              }
              return { success: true };
            });
          },
        },
      ]
    );
  };

  const submitMove = () => {
    if (!moveModal) return;
    const toFamilyId = moveTarget.trim();
    if (!toFamilyId) {
      Alert.alert('Missing Family', 'Enter the target family GEDCOM ID (e.g. F123 or @F123@).');
      return;
    }
    const { childId, fromFamilyId } = moveModal;
    Alert.alert(
      'Move Child',
      `Move ${displayName(getPerson(childId), childId)} from ${fromFamilyId} → ${toFamilyId}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Move',
          style: 'destructive',
          onPress: () => {
            setMoveModal(null);
            setMoveTarget('');
            void run('Child moved', async () => editParentFamily(childId, toFamilyId));
          },
        },
      ]
    );
  };

  const submitLinkChild = () => {
    if (!linkModal) return;
    const childId = linkChildId.trim();
    if (!childId) {
      Alert.alert('Missing Person', 'Enter the child GEDCOM ID to link.');
      return;
    }
    if (!getPerson(childId)) {
      Alert.alert('Not Found', `No local person ${childId}. Sync from cloud or check the ID.`);
      return;
    }
    const familyId = linkModal.familyId;
    Alert.alert(
      'Link Child',
      `Add ${displayName(getPerson(childId), childId)} as a child of family ${familyId}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Link',
          onPress: () => {
            setLinkModal(null);
            setLinkChildId('');
            void run('Child linked', async () => linkChildToFamily(childId, familyId));
          },
        },
      ]
    );
  };

  if (!view) {
    return (
      <View style={styles.card}>
        <Text style={styles.hint}>Person not in local tree. Sync from cloud, then reopen Map.</Text>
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
      <TouchableOpacity onPress={() => onOpenPerson(view.person.id)}>
        <Text style={styles.link}>Open person page</Text>
      </TouchableOpacity>
      {busy ? <ActivityIndicator style={{ marginTop: 8 }} color={Colors.accent} /> : null}
      {renderSmellChips(view.smells)}

      <Text style={styles.section}>Parents</Text>
      {view.parents.length === 0 ? (
        <Text style={styles.hint}>No parents resolved.</Text>
      ) : (
        view.parents.map((p) => (
          <TouchableOpacity key={p.id} onPress={() => onOpenPerson(p.id)}>
            <Text style={styles.line}>{displayName(p)} · {p.id}</Text>
          </TouchableOpacity>
        ))
      )}

      <Text style={styles.section}>Parent families (as child)</Text>
      {view.parentFamilies.length === 0 ? (
        <Text style={styles.hint}>Not linked as a child in any family.</Text>
      ) : (
        view.parentFamilies.map(({ family, parents, isPrimary }) => (
          <View key={family.id} style={styles.block}>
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
                <Text style={styles.dangerBtnText}>Unlink me</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.btn}
                disabled={busy}
                onPress={() => {
                  setMoveModal({ childId: personId, fromFamilyId: family.id });
                  setMoveTarget('');
                }}
              >
                <Text style={styles.btnText}>Move me…</Text>
              </TouchableOpacity>
              {view.parentFamilies.length > 1 ? (
                <TouchableOpacity
                  style={styles.btn}
                  disabled={busy}
                  onPress={() => confirmKeepOnly(family.id)}
                >
                  <Text style={styles.btnText}>Keep only</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        ))
      )}

      <Text style={styles.section}>Siblings</Text>
      {view.siblings.length === 0 ? (
        <Text style={styles.hint}>No siblings found.</Text>
      ) : (
        view.siblings.slice(0, 40).map((s) => (
          <TouchableOpacity key={s.id} onPress={() => onOpenPerson(s.id)}>
            <Text style={styles.line}>{displayName(s)} · {s.id}</Text>
          </TouchableOpacity>
        ))
      )}

      <Text style={styles.section}>Spouses / marriage families</Text>
      {view.spouseFamilies.length === 0 ? (
        <Text style={styles.hint}>No spouse families.</Text>
      ) : (
        view.spouseFamilies.map(({ family, spouse, children, smells }) => {
          const role: 'husband' | 'wife' | null =
            family.husbandId === personId ? 'husband' : family.wifeId === personId ? 'wife' : null;
          return (
            <View key={family.id} style={styles.block}>
              <Text style={styles.line}>
                Family {family.id}
                {role ? ` · as ${role}` : ''}
              </Text>
              <Text style={styles.meta}>
                Spouse: {displayName(spouse, '—')}
                {spouse ? ` · ${spouse.id}` : ''}
              </Text>
              {renderSmellChips(smells)}
              <Text style={styles.meta}>
                Children ({children.length}):{' '}
                {children.length ? children.map((c) => displayName(c)).join(', ') : 'none'}
              </Text>
              <View style={styles.childList}>
                {children.map((c) => (
                  <View key={c.id} style={styles.childRow}>
                    <TouchableOpacity style={{ flex: 1 }} onPress={() => onOpenPerson(c.id)}>
                      <Text style={styles.line}>{displayName(c)} · {c.id}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.dangerBtn}
                      disabled={busy}
                      onPress={() => confirmUnlinkChild(c.id, family.id)}
                    >
                      <Text style={styles.dangerBtnText}>Unlink</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.btn}
                      disabled={busy}
                      onPress={() => {
                        setMoveModal({ childId: c.id, fromFamilyId: family.id });
                        setMoveTarget('');
                      }}
                    >
                      <Text style={styles.btnText}>Move</Text>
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
                    <Text style={styles.dangerBtnText}>Clear my spouse link</Text>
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
                  <Text style={styles.btnText}>Link child…</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        })
      )}

      <Modal visible={!!moveModal} animationType="slide" presentationStyle="pageSheet">
        <KeyboardAvoidingView style={styles.modal} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Text style={styles.modalTitle}>Move child to family</Text>
          <Text style={styles.hint}>
            Moving {displayName(getPerson(moveModal?.childId ?? ''), moveModal?.childId ?? '')} from{' '}
            {moveModal?.fromFamilyId}
          </Text>
          <Text style={styles.fieldLabel}>Target family GEDCOM ID</Text>
          <TextInput
            style={styles.input}
            value={moveTarget}
            onChangeText={setMoveTarget}
            placeholder="F123 or @F123@"
            autoCapitalize="characters"
            autoCorrect={false}
          />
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
            <TouchableOpacity style={styles.modalSave} onPress={submitMove}>
              <Text style={styles.modalSaveText}>Move</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal visible={!!linkModal} animationType="slide" presentationStyle="pageSheet">
        <KeyboardAvoidingView style={styles.modal} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Text style={styles.modalTitle}>Link child into {linkModal?.familyId}</Text>
          <Text style={styles.fieldLabel}>Child GEDCOM ID</Text>
          <TextInput
            style={styles.input}
            value={linkChildId}
            onChangeText={setLinkChildId}
            placeholder="I123 or @I123@"
            autoCapitalize="characters"
            autoCorrect={false}
          />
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
            <TouchableOpacity style={styles.modalSave} onPress={submitLinkChild}>
              <Text style={styles.modalSaveText}>Link</Text>
            </TouchableOpacity>
          </View>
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
