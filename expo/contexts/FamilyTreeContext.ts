import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { AppState, AppStateStatus, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File, Directory, Paths } from 'expo-file-system';
import { useMutation, useQuery } from '@tanstack/react-query';
import createContextHook from '@nkzw/create-context-hook';
import { FamilyTreeData, GedcomIndividual, GedcomFamily } from '@/types/genealogy';
import {
  parseGedcom,
  serializeFamilyTreeData,
  deserializeFamilyTreeData,
  searchIndividuals,
} from '@/utils/gedcom-parser';

import {
  loadAllFromSupabase,
  updateIndividualInSupabase,
  createIndividualInSupabase,
  upsertFamilyInSupabase,
  submitPendingEdit,
  fetchPendingEdits,
  reviewPendingEdit as reviewPendingEditApi,
  getPendingEditCount,
  getCloudCounts,
  getCloudDataWatermark,
  loadDeltaFromSupabase,
  fetchIndividualByGedcomId,
  fetchFamilyBundleByGedcomId,
  fetchMyPendingEdits,
  LoadProgress,
} from '@/lib/supabase-db';
import { PendingEdit, PendingEditType } from '@/types/genealogy';
import { useAuth } from '@/contexts/AuthContext';
import {
  adminMergeIndividuals,
  adminMergeFamilies,
  adminDeleteFamily,
  adminDeleteIndividual,
  adminKeepOnlyChildFamily,
  getNextGedcomId,
} from '@/lib/supabase-rpc';
import {
  consolidateDuplicateFamilies,
  findDuplicateFamilyGroups,
  findFamilyForParents,
} from '@/utils/family-admin';
import { exactGedcomId, lookupFamily, lookupIndividual } from '@/utils/gedcom-id';
import { assertSafeChildLink, assertSafeSpouseOnFamily } from '@/utils/link-guards';

function collectEditDependencyIds(edit: PendingEdit): { personIds: string[]; familyIds: string[] } {
  const data = edit.data as Record<string, unknown>;
  const personIds = new Set<string>();
  const familyIds = new Set<string>();

  const addPerson = (id: unknown) => {
    if (typeof id === 'string' && id.trim()) personIds.add(id.trim());
  };
  const addFamily = (id: unknown) => {
    if (typeof id === 'string' && id.trim()) familyIds.add(id.trim());
  };

  switch (edit.edit_type) {
    case 'update_person':
      addPerson((data.individual as GedcomIndividual | undefined)?.id ?? edit.target_id);
      break;
    case 'add_child':
      addPerson(data.parentId);
      addPerson(data.spouseId);
      addFamily(data.familyId);
      break;
    case 'add_spouse':
      addPerson(data.personId);
      break;
    case 'link_spouses':
      addPerson(data.person1Id);
      addPerson(data.person2Id);
      break;
    case 'edit_marriage':
    case 'unlink_spouses':
      addFamily(data.familyId);
      break;
    case 'link_child':
      addPerson(data.childId);
      addPerson(data.parentId);
      addPerson(data.spouseId);
      addFamily(data.familyId);
      break;
    case 'edit_parent':
    case 'remove_child':
      addPerson(data.childId);
      addFamily(data.familyId);
      break;
    case 'delete_person':
      addPerson(data.personId ?? edit.target_id);
      break;
    case 'merge_people':
      addPerson(data.keepId);
      addPerson(data.mergeId);
      break;
    default:
      break;
  }

  return { personIds: [...personIds], familyIds: [...familyIds] };
}

const STORAGE_KEY = 'family_tree_data';
const RAW_GEDCOM_KEY = 'raw_gedcom';

const LAST_CLOUD_SYNC_KEY = 'last_cloud_sync';
const LAST_CLOUD_WATERMARK_KEY = 'last_cloud_watermark';
const DATA_FORMAT_VERSION_KEY = 'data_format_version';
const CURRENT_DATA_FORMAT_VERSION = '7';
const CLOUD_SYNC_INTERVAL = 12 * 60 * 60 * 1000;
const AUTO_SYNC_ON_LAUNCH_INTERVAL = 60 * 60 * 1000;
const BG_SYNC_START_DELAY_MS = 4000;
const AUTO_SYNC_DEBOUNCE_MS = 30_000;
const PARTIAL_SYNC_THRESHOLD = 0.95;
const MAX_ASYNC_STORAGE_BYTES = 4 * 1024 * 1024;

async function persistCloudWatermark(explicit?: string): Promise<void> {
  const watermark = explicit ?? (await getCloudDataWatermark());
  if (watermark) {
    await safeSetItem(LAST_CLOUD_WATERMARK_KEY, watermark);
  }
}

function safeFamiliesAsSpouse(arr: string[] | undefined | null): string[] {
  return Array.isArray(arr) ? arr : [];
}

function addFamilyToSpouseList(list: string[] | undefined | null, familyId: string): string[] {
  const safe = safeFamiliesAsSpouse(list);
  return safe.includes(familyId) ? safe : [...safe, familyId];
}

function maxNumericGedcomId(keys: Iterable<string>, prefix: string): number {
  let maxNum = 0;
  // Match bare I123 and GEDCOM-wrapped @I123@ so local allocation
  // never recycles a number already used by an imported person.
  const pattern = new RegExp('^@?' + prefix + '(\\d+)@?$', 'i');
  for (const key of keys) {
    const match = key.match(pattern);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNum) maxNum = num;
    }
  }
  return maxNum;
}

async function getLastSyncAgeMs(): Promise<number | null> {
  const raw = await safeGetItem(LAST_CLOUD_SYNC_KEY);
  if (!raw) return null;
  const ts = parseInt(raw, 10);
  if (Number.isNaN(ts)) return null;
  return Date.now() - ts;
}

async function isAutoSyncDue(maxAgeMs: number): Promise<boolean> {
  const age = await getLastSyncAgeMs();
  if (age === null) return true;
  return age >= maxAgeMs;
}

function shouldRejectCloudReplace(
  incoming: FamilyTreeData,
  current: FamilyTreeData | null,
  claimedGedcomId: string | undefined,
  partialWarning?: string
): boolean {
  if (!current) return false;

  const currentCount = current.individuals.size;
  const incomingCount = incoming.individuals.size;

  if (claimedGedcomId && !incoming.individuals.has(claimedGedcomId)) {
    return true;
  }

  if (partialWarning && currentCount > 0) {
    const ratio = incomingCount / currentCount;
    if (ratio < PARTIAL_SYNC_THRESHOLD) {
      return true;
    }
  }

  return false;
}

let storageDisabled = false;

function getFileCacheDir(): Directory {
  return new Directory(Paths.document, 'tree_cache');
}

function readFileCache(key: string): string | null {
  if (Platform.OS === 'web') return null;
  try {
    const dir = getFileCacheDir();
    const file = new File(dir, key + '.json');
    if (!file.exists) return null;
    const content = file.textSync();
    console.log('[FamilyTree] Loaded from file cache for', key, '(' + Math.round(content.length / 1024) + 'KB)');
    return content;
  } catch (e) {
    console.warn('[FamilyTree] File cache read failed for', key, ':', e);
    return null;
  }
}

function writeFileCache(key: string, value: string): boolean {
  if (Platform.OS === 'web') return false;
  try {
    const dir = getFileCacheDir();
    if (!dir.exists) {
      dir.create();
    }
    const file = new File(dir, key + '.json');
    file.write(value);
    console.log('[FamilyTree] File cache write success for', key, '(' + Math.round(value.length / 1024) + 'KB)');
    return true;
  } catch (e) {
    console.warn('[FamilyTree] File cache write failed for', key, ':', e);
    return false;
  }
}

async function safeRemoveItem(key: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(key);
  } catch (e) {
    console.warn('[FamilyTree] Failed to remove key', key, ':', e);
  }
}

async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch (e) {
    console.warn('[FamilyTree] AsyncStorage read failed for key', key, ':', e);
    return null;
  }
}

async function aggressiveCleanup(): Promise<void> {
  console.warn('[FamilyTree] Running aggressive storage cleanup...');
  const keysToRemove = [
    STORAGE_KEY,
    RAW_GEDCOM_KEY,
    LAST_CLOUD_SYNC_KEY,
    LAST_CLOUD_WATERMARK_KEY,
    DATA_FORMAT_VERSION_KEY,
  ];
  for (const k of keysToRemove) {
    await safeRemoveItem(k);
  }
}

async function safeSetItem(key: string, value: string): Promise<boolean> {
  if (storageDisabled) {
    return false;
  }

  if (value.length > MAX_ASYNC_STORAGE_BYTES) {
    const fileCached = writeFileCache(key, value);
    if (fileCached) {
      await safeRemoveItem(key);
      return true;
    }
    return false;
  }

  try {
    await AsyncStorage.setItem(key, value);
    return true;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('SQLITE_FULL') || msg.includes('disk is full') || msg.includes('code 13')) {
      const fileCached = writeFileCache(key, value);
      if (fileCached) {
        await aggressiveCleanup();
        return true;
      }
      storageDisabled = true;
    }
    return false;
  }
}

async function safeGetItemWithFileCache(key: string): Promise<string | null> {
  const asyncResult = await safeGetItem(key);
  if (asyncResult) return asyncResult;
  return readFileCache(key);
}

export const [FamilyTreeProvider, useFamilyTree] = createContextHook(() => {
  const { isAdmin, user, isSignedIn, isEnabled, profileRow, profileLoading } = useAuth();
  const [treeData, setTreeData] = useState<FamilyTreeData | null>(null);
  const treeDataRef = useRef<FamilyTreeData | null>(null);
  const nextIdRef = useRef<{ I: number; F: number }>({ I: 0, F: 0 });
  const [isReady, setIsReady] = useState<boolean>(false);
  const [pendingEditCount, setPendingEditCount] = useState<number>(0);
  const [isLoadingFromCloud, setIsLoadingFromCloud] = useState<boolean>(false);
  const [isBackgroundSyncing, setIsBackgroundSyncing] = useState<boolean>(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [loadProgress, setLoadProgress] = useState<LoadProgress | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<string | null>(null);
  const bgSyncRef = useRef<boolean>(false);
  const bgSyncInFlightRef = useRef<boolean>(false);
  const lastAutoSyncAttemptRef = useRef(0);
  const bgSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cloudRetryCountRef = useRef<number>(0);
  const MAX_AUTO_RETRIES = 3;

  // Allow local/offline tree when signed in and last-known access was enabled.
  // Don't require a live enablement ping on every open.
  const canLoadData = isSignedIn && isEnabled;

  const applyTreeData = useCallback((data: FamilyTreeData | null) => {
    treeDataRef.current = data;
    if (!data) {
      nextIdRef.current = { I: 0, F: 0 };
    } else {
      nextIdRef.current = {
        I: Math.max(nextIdRef.current.I, maxNumericGedcomId(data.individuals.keys(), 'I')),
        F: Math.max(nextIdRef.current.F, maxNumericGedcomId(data.families.keys(), 'F')),
      };
    }
    setTreeData(data);
  }, []);

  const handleProgress = useCallback((progress: LoadProgress) => {
    setLoadProgress(progress);
  }, []);

  const persistCloudData = useCallback(async (data: FamilyTreeData): Promise<boolean> => {
    try {
      const serialized = serializeFamilyTreeData(data);
      const cached = await safeSetItem(STORAGE_KEY, serialized);
      if (cached) {
        await safeSetItem(LAST_CLOUD_SYNC_KEY, String(Date.now()));
        await safeSetItem(DATA_FORMAT_VERSION_KEY, CURRENT_DATA_FORMAT_VERSION);
        await persistCloudWatermark();
      }
      return cached;
    } catch (e) {
      console.warn('[FamilyTree] Failed to persist cloud data:', e);
      return false;
    }
  }, []);

  const backgroundSyncFromCloud = useCallback(async () => {
    if (bgSyncInFlightRef.current) {
      console.log('[FamilyTree] Background sync already in flight, skipping');
      return;
    }
    bgSyncInFlightRef.current = true;
    setIsBackgroundSyncing(true);
    setCloudError(null);
    try {
      const current = treeDataRef.current;
      const localWatermark = await safeGetItem(LAST_CLOUD_WATERMARK_KEY);

      // Prefer cheap incremental sync when we already have a full local tree
      if (current && current.individuals.size > 0 && localWatermark) {
        // Cheap first: if cloud watermark hasn't moved, skip network-heavy work.
        const cloudWatermark = await getCloudDataWatermark();
        if (cloudWatermark && cloudWatermark <= localWatermark) {
          await safeSetItem(LAST_CLOUD_SYNC_KEY, String(Date.now()));
          cloudRetryCountRef.current = 0;
          if (__DEV__) console.log('[FamilyTree] Background sync skipped — watermark unchanged');
          return;
        }

        const delta = await loadDeltaFromSupabase(localWatermark, current, handleProgress);
        if (delta.data && !delta.needsFullReload) {
          if (delta.data.individuals !== current.individuals) {
            applyTreeData(delta.data);
            void persistCloudData(delta.data);
            setLastSyncResult('Background quick sync complete');
          } else {
            await safeSetItem(LAST_CLOUD_SYNC_KEY, String(Date.now()));
            if (delta.watermark) await persistCloudWatermark(delta.watermark);
          }
          cloudRetryCountRef.current = 0;
          return;
        }
      }

      const cloudResult = await loadAllFromSupabase(handleProgress);
      if (cloudResult.data && cloudResult.data.individuals.size > 0) {
        const claimedId = profileRow?.claimed_gedcom_id ?? undefined;
        if (shouldRejectCloudReplace(cloudResult.data, treeDataRef.current, claimedId, cloudResult.error)) {
          console.warn('[FamilyTree] Background sync skipped — would lose claimed person or partial data');
          setCloudError(cloudResult.error ?? 'Sync skipped to protect your claimed identity or incomplete data.');
          return;
        }
        console.log('[FamilyTree] Background sync complete:', cloudResult.data.individuals.size, 'individuals');
        applyTreeData(cloudResult.data);
        void persistCloudData(cloudResult.data);
        cloudRetryCountRef.current = 0;
        if (cloudResult.error) {
          setLastSyncResult(`Synced with warnings: ${cloudResult.error}`);
        } else {
          setLastSyncResult(`Synced ${cloudResult.data.individuals.size.toLocaleString()} people`);
        }
      } else if (cloudResult.error) {
        console.warn('[FamilyTree] Background sync error:', cloudResult.error);
        setCloudError(cloudResult.error);
      }
    } catch (e) {
      console.warn('[FamilyTree] Background sync failed:', e);
      setCloudError(String(e));
    } finally {
      bgSyncInFlightRef.current = false;
      setIsBackgroundSyncing(false);
      setLoadProgress(null);
    }
  }, [handleProgress, persistCloudData, profileRow?.claimed_gedcom_id, applyTreeData]);

  const scheduleAutoSync = useCallback(
    (reason: string, maxAgeMs: number, delayMs: number) => {
      if (bgSyncTimerRef.current) {
        clearTimeout(bgSyncTimerRef.current);
        bgSyncTimerRef.current = null;
      }

      bgSyncTimerRef.current = setTimeout(() => {
        bgSyncTimerRef.current = null;
        void (async () => {
          if (bgSyncInFlightRef.current) return;

          const now = Date.now();
          if (now - lastAutoSyncAttemptRef.current < AUTO_SYNC_DEBOUNCE_MS) {
            console.log('[FamilyTree] Auto-sync debounced');
            return;
          }

          const syncDue = await isAutoSyncDue(maxAgeMs);
          if (!syncDue) {
            console.log('[FamilyTree] Auto-sync skipped — data is fresh enough');
            return;
          }

          lastAutoSyncAttemptRef.current = now;
          console.log('[FamilyTree] Auto-sync starting:', reason);
          await backgroundSyncFromCloud();
        })();
      }, delayMs);
    },
    [backgroundSyncFromCloud]
  );

  const loadFromCloudWithRetry = useCallback(async (): Promise<FamilyTreeData | null> => {
    setIsLoadingFromCloud(true);
    setCloudError(null);

    for (let attempt = 0; attempt <= MAX_AUTO_RETRIES; attempt++) {
      try {
        if (attempt > 0) {
          console.log(`[FamilyTree] Cloud load retry ${attempt}/${MAX_AUTO_RETRIES}...`);
          await new Promise(r => setTimeout(r, 2000 * attempt));
        }

        const cloudResult = await loadAllFromSupabase(handleProgress);

        if (cloudResult.data && cloudResult.data.individuals.size > 0) {
          console.log('[FamilyTree] Loaded from Supabase:', cloudResult.data.individuals.size, 'individuals');
          await persistCloudData(cloudResult.data);
          cloudRetryCountRef.current = 0;

          if (cloudResult.error) {
            console.warn('[FamilyTree] Load completed with partial warning:', cloudResult.error);
            setLastSyncResult(`Loaded with warnings: ${cloudResult.error}`);
          }

          return cloudResult.data;
        }

        if (cloudResult.error) {
          console.warn(`[FamilyTree] Cloud load attempt ${attempt + 1} error:`, cloudResult.error);
          if (attempt === MAX_AUTO_RETRIES) {
            setCloudError(cloudResult.error);
          }
        }
      } catch (e) {
        console.warn(`[FamilyTree] Cloud load attempt ${attempt + 1} crashed:`, e);
        if (attempt === MAX_AUTO_RETRIES) {
          setCloudError(String(e));
        }
      }
    }

    setIsLoadingFromCloud(false);
    setLoadProgress(null);
    return null;
  }, [handleProgress, persistCloudData]);

  const loadQuery = useQuery({
    queryKey: ['familyTree'],
    queryFn: async (): Promise<FamilyTreeData | null> => {
      console.log('[FamilyTree] Loading data...');

      await safeRemoveItem(RAW_GEDCOM_KEY);

      const formatVersion = await safeGetItem(DATA_FORMAT_VERSION_KEY);
      const needsReformat = formatVersion !== CURRENT_DATA_FORMAT_VERSION;

      if (needsReformat) {
        console.log('[FamilyTree] Data format version mismatch, forcing fresh load from cloud');
        await safeRemoveItem(STORAGE_KEY);
        await safeRemoveItem(LAST_CLOUD_SYNC_KEY);
        await safeRemoveItem(LAST_CLOUD_WATERMARK_KEY);
      }

      let stored: string | null = null;
      if (!needsReformat) {
        stored = await safeGetItemWithFileCache(STORAGE_KEY);
      }

      if (stored) {
        console.log('[FamilyTree] Found local cached data, loading instantly');
        try {
          const localData = deserializeFamilyTreeData(stored);
          if (localData.individuals.size > 0) {
            console.log('[FamilyTree] Cache loaded:', localData.individuals.size, 'individuals');
            bgSyncRef.current = true;
            return localData;
          }
        } catch (e) {
          console.warn('[FamilyTree] Cache deserialization failed, clearing:', e);
          await safeRemoveItem(STORAGE_KEY);
        }
      }

      console.log('[FamilyTree] No local cache or empty, loading from cloud...');
      const cloudData = await loadFromCloudWithRetry();

      if (cloudData) {
        return cloudData;
      }

      console.log('[FamilyTree] No data found after all attempts');
      return null;
    },
    enabled: canLoadData,
    staleTime: CLOUD_SYNC_INTERVAL,
    gcTime: CLOUD_SYNC_INTERVAL * 2,
    retry: 1,
    retryDelay: 5000,
  });

  useEffect(() => {
    if (loadQuery.data !== undefined) {
      applyTreeData(loadQuery.data);
      setIsReady(true);
      setIsLoadingFromCloud(false);
      setLoadProgress(null);

      if (bgSyncRef.current) {
        bgSyncRef.current = false;
        scheduleAutoSync('app launch', AUTO_SYNC_ON_LAUNCH_INTERVAL, BG_SYNC_START_DELAY_MS);
      }
    }
  }, [loadQuery.data, scheduleAutoSync, applyTreeData]);

  useEffect(() => {
    if (!canLoadData) return;

    const handleAppState = (nextState: AppStateStatus) => {
      if (nextState !== 'active') return;
      scheduleAutoSync('app foreground', CLOUD_SYNC_INTERVAL, 2000);
    };

    const subscription = AppState.addEventListener('change', handleAppState);
    return () => {
      subscription.remove();
      if (bgSyncTimerRef.current) {
        clearTimeout(bgSyncTimerRef.current);
        bgSyncTimerRef.current = null;
      }
    };
  }, [canLoadData, scheduleAutoSync]);

  useEffect(() => {
    if (loadQuery.error && !treeData) {
      console.warn('[FamilyTree] Query error:', loadQuery.error);
      setCloudError(String(loadQuery.error));
      setIsLoadingFromCloud(false);
      setLoadProgress(null);
      setIsReady(true);
    }
  }, [loadQuery.error, treeData]);

  useEffect(() => {
    // Only clear in-memory tree when signed out, or when the server/snapshot
    // explicitly says the account is not enabled. Never wipe on a failed/
    // in-flight profile check (offline-friendly stale access).
    if (!isSignedIn) {
      applyTreeData(null);
      setIsReady(false);
      setLastSyncResult(null);
      return;
    }
    if (profileLoading) return;
    if (profileRow && !profileRow.is_enabled) {
      applyTreeData(null);
      setIsReady(false);
      setLastSyncResult(null);
    }
  }, [isSignedIn, profileLoading, profileRow, applyTreeData]);

  const importMutation = useMutation({
    mutationFn: async (gedcomContent: string) => {
      console.log('[FamilyTree] Importing GEDCOM data...');
      const parsed = parseGedcom(gedcomContent);
      const serialized = serializeFamilyTreeData(parsed);
      await safeSetItem(STORAGE_KEY, serialized);
      await safeSetItem(RAW_GEDCOM_KEY, gedcomContent);
      console.log('[FamilyTree] Import complete');
      return parsed;
    },
    onSuccess: (data) => {
      applyTreeData(data);
      setIsReady(true);
    },
  });

  const clearMutation = useMutation({
    mutationFn: async () => {
      storageDisabled = false;
      await safeRemoveItem(STORAGE_KEY);
      await safeRemoveItem(RAW_GEDCOM_KEY);
      await safeRemoveItem(LAST_CLOUD_SYNC_KEY);
      await safeRemoveItem(LAST_CLOUD_WATERMARK_KEY);
      await safeRemoveItem(DATA_FORMAT_VERSION_KEY);
    },
    onSuccess: () => {
      applyTreeData(null);
    },
  });

  const importGedcom = useCallback(
    async (content: string) => {
      storageDisabled = false;
      return importMutation.mutateAsync(content);
    },
    [importMutation]
  );

  const clearData = useCallback(() => {
    clearMutation.mutate();
  }, [clearMutation]);

  const search = useCallback(
    (query: string): GedcomIndividual[] => {
      if (!treeData) return [];
      return searchIndividuals(query, treeData);
    },
    [treeData]
  );

  const getPerson = useCallback(
    (id: string): GedcomIndividual | undefined => {
      if (!treeData) return undefined;
      const direct = treeData.individuals.get(id);
      if (direct) return direct;
      // Claimed ids and deep links often mix I123 vs @I123@.
      const stripped = id.trim().replace(/^@/, '').replace(/@$/, '');
      if (!stripped || stripped === id) return undefined;
      return (
        treeData.individuals.get(stripped) ??
        treeData.individuals.get(`@${stripped}@`) ??
        treeData.individuals.get(stripped.toUpperCase()) ??
        treeData.individuals.get(`@${stripped.toUpperCase()}@`)
      );
    },
    [treeData]
  );

  const resolveClaimedPerson = useCallback(
    async (gedcomId: string): Promise<GedcomIndividual | null> => {
      const current = treeDataRef.current;
      const local = current?.individuals.get(gedcomId);
      if (local) return local;

      const fetched = await fetchIndividualByGedcomId(gedcomId);
      const latest = treeDataRef.current;
      if (!fetched || !latest) return fetched;

      const updatedIndividuals = new Map(latest.individuals);
      updatedIndividuals.set(gedcomId, fetched);
      const newTree = { ...latest, individuals: updatedIndividuals };
      applyTreeData(newTree);
      const serialized = serializeFamilyTreeData(newTree);
      await safeSetItem(STORAGE_KEY, serialized);
      return fetched;
    },
    [applyTreeData]
  );

  useEffect(() => {
    if (!isAdmin) return;
    const loadCount = async () => {
      const count = await getPendingEditCount();
      setPendingEditCount(count);
    };
    void loadCount();
  }, [isAdmin]);

  const fullReloadFromCloud = useCallback(async (): Promise<{ success: boolean; error?: string }> => {
    console.log('[FamilyTree] Performing full reload from cloud...');
    storageDisabled = false;
    // Do not wipe local cache first — apply new data then overwrite. Clearing first
    // made every refresh rewrite the whole DB and left users empty if the load failed.

    const result = await loadAllFromSupabase(handleProgress);
    if (result.data && result.data.individuals.size > 0) {
      // Show data immediately; persist in the background
      applyTreeData(result.data);
      setIsReady(true);
      if (result.error) {
        setLastSyncResult(`Synced with warnings: ${result.error}`);
      } else {
        setLastSyncResult(`Synced ${result.data.individuals.size.toLocaleString()} people`);
      }
      console.log('[FamilyTree] Full reload complete:', result.data.individuals.size, 'individuals');
      void persistCloudData(result.data);
      return { success: true };
    }
    if (result.error) {
      setCloudError(result.error);
      return { success: false, error: result.error };
    }
    return { success: false, error: 'No data found in database' };
  }, [handleProgress, applyTreeData, persistCloudData]);

  const incrementalSyncFromCloud = useCallback(async (): Promise<{
    success: boolean;
    error?: string;
    needsFullReload?: boolean;
  }> => {
    const current = treeDataRef.current;
    const localWatermark = await safeGetItem(LAST_CLOUD_WATERMARK_KEY);
    if (!current || current.individuals.size === 0 || !localWatermark) {
      return { success: false, needsFullReload: true };
    }

    console.log('[FamilyTree] Incremental sync since', localWatermark);
    const delta = await loadDeltaFromSupabase(localWatermark, current, handleProgress);
    if (delta.needsFullReload || !delta.data) {
      return { success: false, needsFullReload: true, error: delta.error };
    }

    const hadChanges = delta.data.individuals !== current.individuals;
    if (hadChanges) {
      applyTreeData(delta.data);
      setLastSyncResult('Updated from cloud (quick sync)');
      void persistCloudData(delta.data);
    } else {
      setLastSyncResult('Already up to date');
      await safeSetItem(LAST_CLOUD_SYNC_KEY, String(Date.now()));
      if (delta.watermark) await persistCloudWatermark(delta.watermark);
    }
    setIsReady(true);
    return { success: true };
  }, [handleProgress, applyTreeData, persistCloudData]);

  const refreshFromCloud = useCallback(async (
    options?: { force?: boolean }
  ): Promise<{ success: boolean; error?: string }> => {
    setIsLoadingFromCloud(true);
    setCloudError(null);
    try {
      const current = treeDataRef.current;
      const localIndCount = current?.individuals.size ?? 0;
      const localFamCount = current?.families.size ?? 0;

      if (localIndCount === 0) {
        console.log('[FamilyTree] No local data — doing full reload');
        return await fullReloadFromCloud();
      }

      // Prefer incremental unless caller forces a full rebuild (e.g. admin recovery)
      if (!options?.force) {
        const cloudCounts = await getCloudCounts();
        if (!cloudCounts) {
          console.warn('[FamilyTree] Could not fetch cloud counts — trying incremental then full');
          const inc = await incrementalSyncFromCloud();
          if (inc.success) return { success: true };
          return await fullReloadFromCloud();
        }

        const indRatio = cloudCounts.individuals > 0 ? localIndCount / cloudCounts.individuals : 1;
        const famRatio = cloudCounts.families > 0 ? localFamCount / cloudCounts.families : 1;
        const countsLookFresh =
          Math.abs(cloudCounts.individuals - localIndCount) === 0 &&
          Math.abs(cloudCounts.families - localFamCount) === 0 &&
          indRatio >= PARTIAL_SYNC_THRESHOLD &&
          famRatio >= PARTIAL_SYNC_THRESHOLD;

        if (countsLookFresh) {
          const [cloudWatermark, localWatermark] = await Promise.all([
            getCloudDataWatermark(),
            safeGetItem(LAST_CLOUD_WATERMARK_KEY),
          ]);
          if (localWatermark && cloudWatermark && cloudWatermark <= localWatermark) {
            console.log('[FamilyTree] Data is up-to-date (counts + watermark match)');
            return { success: true };
          }
          // Field-level updates only — fast delta merge
          const inc = await incrementalSyncFromCloud();
          if (inc.success) return { success: true };
        }

        // New people/families or delta failed — full reload
        console.log('[FamilyTree] Structure changed or delta incomplete — full reload');
        return await fullReloadFromCloud();
      }

      console.log('[FamilyTree] Forced full cloud reload');
      return await fullReloadFromCloud();
    } catch (e) {
      const msg = String(e);
      setCloudError(msg);
      return { success: false, error: msg };
    } finally {
      setIsLoadingFromCloud(false);
      setLoadProgress(null);
    }
  }, [fullReloadFromCloud, incrementalSyncFromCloud]);

  const persistMergedTree = useCallback(async (newTree: FamilyTreeData) => {
    applyTreeData(newTree);
    const serialized = serializeFamilyTreeData(newTree);
    await safeSetItem(STORAGE_KEY, serialized);
  }, [applyTreeData]);

  /**
   * Pull any people/families an edit needs from cloud into the local tree.
   * Falls back to a forced full reload if targeted fetch still leaves gaps.
   */
  const ensureEditDependencies = useCallback(async (
    edit: PendingEdit
  ): Promise<{ success: boolean; error?: string; tree: FamilyTreeData | null }> => {
    const { personIds, familyIds } = collectEditDependencyIds(edit);

    if (!treeDataRef.current || treeDataRef.current.individuals.size === 0) {
      const reload = await refreshFromCloud({ force: true });
      return {
        success: reload.success,
        error: reload.error,
        tree: treeDataRef.current,
      };
    }

    let working: FamilyTreeData = {
      individuals: new Map(treeDataRef.current.individuals),
      families: new Map(treeDataRef.current.families),
    };
    let changed = false;

    const missingPeople = personIds.filter((id) => !working.individuals.has(id));
    for (const personId of missingPeople) {
      const fetched = await fetchIndividualByGedcomId(personId);
      if (fetched) {
        working.individuals.set(personId, {
          ...fetched,
          familiesAsSpouse: Array.isArray(fetched.familiesAsSpouse) ? fetched.familiesAsSpouse : [],
        });
        changed = true;
      }
    }

    const missingFamilies = familyIds.filter((id) => !working.families.has(id));
    for (const familyId of missingFamilies) {
      const bundle = await fetchFamilyBundleByGedcomId(familyId);
      if (!bundle) continue;

      for (const ind of bundle.individuals) {
        if (!working.individuals.has(ind.id)) {
          working.individuals.set(ind.id, {
            ...ind,
            familiesAsSpouse: Array.isArray(ind.familiesAsSpouse) ? ind.familiesAsSpouse : [],
          });
          changed = true;
        }
      }

      // Keep spouse/child links coherent for locally merged people
      const fam = bundle.family;
      working.families.set(fam.id, fam);
      changed = true;

      if (fam.husbandId) {
        const husband = working.individuals.get(fam.husbandId);
        if (husband) {
          const list = safeFamiliesAsSpouse(husband.familiesAsSpouse);
          if (!list.includes(fam.id)) {
            working.individuals.set(fam.husbandId, {
              ...husband,
              familiesAsSpouse: [...list, fam.id],
            });
          }
        }
      }
      if (fam.wifeId) {
        const wife = working.individuals.get(fam.wifeId);
        if (wife) {
          const list = safeFamiliesAsSpouse(wife.familiesAsSpouse);
          if (!list.includes(fam.id)) {
            working.individuals.set(fam.wifeId, {
              ...wife,
              familiesAsSpouse: [...list, fam.id],
            });
          }
        }
      }
    }

    if (changed) {
      await persistMergedTree(working);
    }

    const stillMissingPeople = personIds.filter((id) => !treeDataRef.current?.individuals.has(id));
    const stillMissingFamilies = familyIds.filter((id) => !treeDataRef.current?.families.has(id));

    if (stillMissingPeople.length > 0 || stillMissingFamilies.length > 0) {
      console.warn(
        '[FamilyTree] Targeted hydrate incomplete; forcing full sync. Missing people:',
        stillMissingPeople,
        'families:',
        stillMissingFamilies
      );
      const reload = await refreshFromCloud({ force: true });
      if (!reload.success) {
        return { success: false, error: reload.error, tree: treeDataRef.current };
      }

      const afterPeople = personIds.filter((id) => !treeDataRef.current?.individuals.has(id));
      const afterFamilies = familyIds.filter((id) => !treeDataRef.current?.families.has(id));
      if (afterPeople.length > 0 || afterFamilies.length > 0) {
        return {
          success: false,
          error: `Still missing after sync: ${[...afterPeople, ...afterFamilies].join(', ')}`,
          tree: treeDataRef.current,
        };
      }
    }

    return { success: true, tree: treeDataRef.current };
  }, [persistMergedTree, refreshFromCloud]);

  /**
   * After a cloud link fix: pull exact family bundles and overwrite local copies
   * so Issues/surgery don't keep showing stale spouse/child edges.
   * Count/watermark sync alone can skip link-only changes.
   */
  const refreshLinkTargets = useCallback(
    async (
      familyIds: string[],
      personIds: string[] = []
    ): Promise<{ success: boolean; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      const working: FamilyTreeData = {
        individuals: new Map(current.individuals),
        families: new Map(current.families),
      };

      const famSet = Array.from(
        new Set(familyIds.map((id) => id.trim()).filter(Boolean))
      );
      const personSet = Array.from(
        new Set(personIds.map((id) => id.trim()).filter(Boolean))
      );

      for (const familyId of famSet) {
        const bundle = await fetchFamilyBundleByGedcomId(familyId);
        if (!bundle) {
          // Family deleted (empty sweep) — drop local copy.
          const hit = lookupFamily(working.families, familyId);
          if (hit) working.families.delete(hit.id);
          continue;
        }

        for (const ind of bundle.individuals) {
          const prev = working.individuals.get(ind.id);
          working.individuals.set(ind.id, {
            ...ind,
            familiesAsSpouse: Array.isArray(prev?.familiesAsSpouse)
              ? prev!.familiesAsSpouse.filter((fid) => fid !== bundle.family.id)
              : [],
            familyAsChild:
              prev?.familyAsChild && prev.familyAsChild !== bundle.family.id
                ? prev.familyAsChild
                : undefined,
          });
        }

        working.families.set(bundle.family.id, bundle.family);
      }

      for (const personId of personSet) {
        if (working.individuals.has(personId)) continue;
        const fetched = await fetchIndividualByGedcomId(personId);
        if (fetched) {
          working.individuals.set(personId, {
            ...fetched,
            familiesAsSpouse: Array.isArray(fetched.familiesAsSpouse)
              ? fetched.familiesAsSpouse
              : [],
          });
        }
      }

      // Rebuild spouse/child pointers for anyone touched by refreshed families.
      const touchedPeople = new Set<string>();
      for (const familyId of famSet) {
        const fam = lookupFamily(working.families, familyId)?.value;
        if (!fam) continue;
        if (fam.husbandId) touchedPeople.add(fam.husbandId);
        if (fam.wifeId) touchedPeople.add(fam.wifeId);
        for (const cid of fam.childrenIds ?? []) touchedPeople.add(cid);
      }
      for (const pid of personSet) touchedPeople.add(pid);

      for (const pid of touchedPeople) {
        const person = working.individuals.get(pid);
        if (!person) continue;
        const asSpouse: string[] = [];
        let asChild: string | undefined = person.familyAsChild;
        working.families.forEach((fam) => {
          if (exactGedcomId(fam.husbandId, pid) || exactGedcomId(fam.wifeId, pid)) {
            asSpouse.push(fam.id);
          }
          if ((fam.childrenIds ?? []).some((cid) => exactGedcomId(cid, pid))) {
            if (!asChild) asChild = fam.id;
          }
        });
        // If primary child family was deleted, clear it.
        if (asChild && !working.families.has(asChild) && !lookupFamily(working.families, asChild)) {
          asChild = undefined;
          for (const fam of working.families.values()) {
            if ((fam.childrenIds ?? []).some((cid) => exactGedcomId(cid, pid))) {
              asChild = fam.id;
              break;
            }
          }
        }
        working.individuals.set(pid, {
          ...person,
          familiesAsSpouse: asSpouse,
          familyAsChild: asChild,
        });
      }

      await persistMergedTree(working);
      return { success: true };
    },
    [persistMergedTree]
  );

  const getTreeSnapshot = useCallback((): FamilyTreeData | null => treeDataRef.current, []);

  const generateNewId = useCallback(
    (prefix: string): string => {
      const counterKey: 'I' | 'F' = prefix === 'F' ? 'F' : 'I';
      const current = treeDataRef.current;
      let treeMax = 0;
      if (current) {
        const existing = counterKey === 'F' ? current.families.keys() : current.individuals.keys();
        treeMax = maxNumericGedcomId(existing, prefix);
      }
      const next = Math.max(treeMax, nextIdRef.current[counterKey]) + 1;
      nextIdRef.current[counterKey] = next;
      return prefix + String(next);
    },
    []
  );

  /**
   * Prefer the cloud max ID so new people/families continue the original GEDCOM
   * sequence instead of inventing a divergent local counter.
   */
  const allocateGedcomId = useCallback(
    async (prefix: 'I' | 'F'): Promise<string> => {
      try {
        const remote = await getNextGedcomId(prefix);
        if (remote.success && remote.gedcomId) {
          const num = parseInt(remote.gedcomId.slice(1), 10);
          if (!Number.isNaN(num)) {
            nextIdRef.current[prefix] = Math.max(nextIdRef.current[prefix], num);
          }
          const current = treeDataRef.current;
          const taken =
            prefix === 'F'
              ? current?.families.has(remote.gedcomId)
              : current?.individuals.has(remote.gedcomId);
          if (!taken) return remote.gedcomId;
        }
      } catch (e) {
        console.warn('[FamilyTree] Cloud ID allocation failed, using local:', e);
      }
      return generateNewId(prefix);
    },
    [generateNewId]
  );

  const persistTreeData = useCallback(
    async (newTree: FamilyTreeData) => {
      applyTreeData(newTree);
      const serialized = serializeFamilyTreeData(newTree);
      await safeSetItem(STORAGE_KEY, serialized);
    },
    [applyTreeData]
  );

  const submitEdit = useCallback(
    async (
      editType: PendingEditType,
      targetId: string,
      data: Record<string, unknown>
    ): Promise<{ success: boolean; error?: string }> => {
      const submitterId = user?.id ?? 'anonymous';
      const meta = (user?.user_metadata ?? {}) as Record<string, unknown>;
      const metaFull =
        typeof meta.full_name === 'string' ? meta.full_name.trim() : '';
      const metaCombined = [meta.first_name, meta.last_name]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
        .join(' ');
      const profileName = profileRow?.full_name?.trim() || '';
      const submitterName = profileName || metaFull || metaCombined || undefined;
      const submitterEmail = user?.email?.trim() || undefined;
      const enriched: Record<string, unknown> = {
        ...data,
        ...(submitterName ? { submitter_name: submitterName } : {}),
        ...(submitterEmail ? { submitter_email: submitterEmail } : {}),
      };
      return submitPendingEdit(editType, targetId, enriched, submitterId);
    },
    [user?.id, user?.email, user?.user_metadata, profileRow?.full_name]
  );

  const addPerson = useCallback(
    async (individual: GedcomIndividual): Promise<{ success: boolean; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      console.log('[FamilyTree] Adding new person:', individual.id, individual.name);

      const updatedIndividuals = new Map(current.individuals);
      updatedIndividuals.set(individual.id, individual);
      const newTree = { ...current, individuals: updatedIndividuals };
      await persistTreeData(newTree);

      const result = await createIndividualInSupabase(individual);
      if (!result.success) {
        console.error('[FamilyTree] Cloud create failed, local saved:', result.error);
        return { success: false, error: result.error ?? 'Cloud create failed' };
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const updatePerson = useCallback(
    async (individual: GedcomIndividual): Promise<{ success: boolean; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      console.log('[FamilyTree] Updating person:', individual.id, individual.name);

      const updatedIndividuals = new Map(current.individuals);
      updatedIndividuals.set(individual.id, individual);
      const newTree = { ...current, individuals: updatedIndividuals };
      await persistTreeData(newTree);

      const result = await updateIndividualInSupabase(individual);
      if (!result.success) {
        console.error('[FamilyTree] Cloud update failed, local saved:', result.error);
        return { success: false, error: result.error ?? 'Cloud update failed' };
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const addChildToFamily = useCallback(
    async (
      childIndividual: GedcomIndividual,
      familyId: string
    ): Promise<{ success: boolean; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      const family = current.families.get(familyId);
      if (!family) return { success: false, error: 'Family not found: ' + familyId };

      const safe = assertSafeChildLink(childIndividual.id, familyId, current);
      if (!safe.ok) return { success: false, error: safe.error };

      console.log('[FamilyTree] Adding child', childIndividual.id, 'to family', familyId);
      console.log('[FamilyTree] Family husband:', family.husbandId, 'wife:', family.wifeId);
      console.log('[FamilyTree] Child familiesAsSpouse:', childIndividual.familiesAsSpouse);

      const updatedIndividuals = new Map(current.individuals);
      const updatedFamilies = new Map(current.families);

      // Drop any prior parent-family membership so we never accumulate multi-parent kids.
      const priorParentId = childIndividual.familyAsChild;
      if (priorParentId && !exactGedcomId(priorParentId, familyId)) {
        const oldFamily = lookupFamily(current.families, priorParentId)?.value;
        if (oldFamily) {
          updatedFamilies.set(oldFamily.id, {
            ...oldFamily,
            childrenIds: (oldFamily.childrenIds ?? []).filter(
              (cid) => !exactGedcomId(cid, childIndividual.id)
            ),
          });
        }
      }
      current.families.forEach((fam) => {
        if (exactGedcomId(fam.id, familyId)) return;
        if (!(fam.childrenIds ?? []).some((cid) => exactGedcomId(cid, childIndividual.id))) return;
        const existing = updatedFamilies.get(fam.id) ?? fam;
        updatedFamilies.set(fam.id, {
          ...existing,
          childrenIds: (existing.childrenIds ?? []).filter(
            (cid) => !exactGedcomId(cid, childIndividual.id)
          ),
        });
      });

      const updatedChild: GedcomIndividual = {
        ...childIndividual,
        familiesAsSpouse: Array.isArray(childIndividual.familiesAsSpouse)
          ? childIndividual.familiesAsSpouse
          : [],
        familyAsChild: familyId,
      };

      const baseFamily = updatedFamilies.get(familyId) ?? family;
      const updatedFamily: GedcomFamily = {
        ...baseFamily,
        childrenIds: (baseFamily.childrenIds ?? []).some((cid) =>
          exactGedcomId(cid, childIndividual.id)
        )
          ? baseFamily.childrenIds
          : [...(baseFamily.childrenIds ?? []), childIndividual.id],
      };

      updatedIndividuals.set(updatedChild.id, updatedChild);
      updatedFamilies.set(familyId, updatedFamily);

      const newTree: FamilyTreeData = {
        individuals: updatedIndividuals,
        families: updatedFamilies,
      };
      await persistTreeData(newTree);

      const indResult = await createIndividualInSupabase(updatedChild);
      if (!indResult.success) {
        console.error('[FamilyTree] Cloud create child failed:', indResult.error);
        return { success: false, error: 'Child saved locally but cloud sync failed: ' + indResult.error };
      }

      // Sync every family we touched so cloud drops stale child memberships.
      for (const [fid, fam] of updatedFamilies) {
        if (fid === familyId) continue;
        const original = current.families.get(fid);
        if (!original) continue;
        const wasChild = (original.childrenIds ?? []).some((cid) =>
          exactGedcomId(cid, childIndividual.id)
        );
        const stillChild = (fam.childrenIds ?? []).some((cid) =>
          exactGedcomId(cid, childIndividual.id)
        );
        if (wasChild && !stillChild) {
          const oldResult = await upsertFamilyInSupabase(fam);
          if (!oldResult.success) {
            return {
              success: false,
              error: 'Cleared old parent link locally but cloud sync failed: ' + oldResult.error,
            };
          }
        }
      }

      const famResult = await upsertFamilyInSupabase(updatedFamily);
      if (!famResult.success) {
        console.error('[FamilyTree] Cloud update family failed:', famResult.error);
        return { success: false, error: 'Child created but family link failed: ' + famResult.error };
      }

      // Hard guarantee: only one parent family in cloud for this child.
      const keep = await adminKeepOnlyChildFamily(updatedChild.id, familyId);
      if (!keep.success) {
        console.warn('[FamilyTree] keep-only-child-family:', keep.error);
      }

      console.log('[FamilyTree] Successfully added child', updatedChild.id, 'to family', familyId,
        '- parents:', family.husbandId, '/', family.wifeId);
      return { success: true };
    },
    [persistTreeData]
  );

  const createFamilyAndAddChild = useCallback(
    async (
      childIndividual: GedcomIndividual,
      parent1Id: string,
      parent2Id?: string
    ): Promise<{ success: boolean; familyId?: string; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      const parent1 = current.individuals.get(parent1Id);
      if (!parent1) {
        console.error('[FamilyTree] Parent1 not found:', parent1Id);
        return { success: false, error: 'Parent not found: ' + parent1Id };
      }
      if (
        exactGedcomId(childIndividual.id, parent1Id) ||
        (parent2Id && exactGedcomId(childIndividual.id, parent2Id))
      ) {
        return {
          success: false,
          error: 'Bad link: a person cannot be both parent and child on the same family.',
        };
      }

      // Reuse an existing family for this parent pair instead of minting a parallel one.
      const existing = findFamilyForParents(current, parent1Id, parent2Id);
      if (existing) {
        console.log('[FamilyTree] Reusing existing family', existing.id, 'for child', childIndividual.id);
        const result = await addChildToFamily(childIndividual, existing.id);
        return { ...result, familyId: existing.id };
      }

      const newFamilyId = await allocateGedcomId('F');
      console.log('[FamilyTree] Creating new family', newFamilyId, 'for child', childIndividual.id);

      const parent2 = parent2Id ? current.individuals.get(parent2Id) : undefined;

      let husbandId: string | undefined;
      let wifeId: string | undefined;

      if (parent1 && parent2) {
        if (parent1.sex === 'F') {
          wifeId = parent1Id;
          husbandId = parent2Id;
        } else {
          husbandId = parent1Id;
          wifeId = parent2Id;
        }
      } else if (parent1) {
        if (parent1.sex === 'F') {
          wifeId = parent1Id;
        } else {
          husbandId = parent1Id;
        }
      }

      console.log('[FamilyTree] New family', newFamilyId, '- husband:', husbandId, 'wife:', wifeId, 'child:', childIndividual.id);

      const newFamily: GedcomFamily = {
        id: newFamilyId,
        husbandId,
        wifeId,
        childrenIds: [childIndividual.id],
      };

      const updatedChild: GedcomIndividual = {
        ...childIndividual,
        familiesAsSpouse: Array.isArray(childIndividual.familiesAsSpouse) ? childIndividual.familiesAsSpouse : [],
        familyAsChild: newFamilyId,
      };

      const updatedIndividuals = new Map(current.individuals);
      updatedIndividuals.set(updatedChild.id, updatedChild);

      if (parent1) {
        const parent1Families = safeFamiliesAsSpouse(parent1.familiesAsSpouse);
        const updatedParent1: GedcomIndividual = {
          ...parent1,
          familiesAsSpouse: addFamilyToSpouseList(parent1Families, newFamilyId),
        };
        updatedIndividuals.set(parent1Id, updatedParent1);
      }
      if (parent2 && parent2Id) {
        const parent2Families = safeFamiliesAsSpouse(parent2.familiesAsSpouse);
        const updatedParent2: GedcomIndividual = {
          ...parent2,
          familiesAsSpouse: addFamilyToSpouseList(parent2Families, newFamilyId),
        };
        updatedIndividuals.set(parent2Id, updatedParent2);
      }

      const updatedFamilies = new Map(current.families);
      updatedFamilies.set(newFamilyId, newFamily);

      const newTree: FamilyTreeData = {
        individuals: updatedIndividuals,
        families: updatedFamilies,
      };
      await persistTreeData(newTree);

      const indResult = await createIndividualInSupabase(updatedChild);
      if (!indResult.success) {
        console.error('[FamilyTree] Cloud create child failed:', indResult.error);
        return { success: false, familyId: newFamilyId, error: 'Child saved locally but cloud sync failed: ' + indResult.error };
      }

      const famResult = await upsertFamilyInSupabase(newFamily);
      if (!famResult.success) {
        console.error('[FamilyTree] Cloud create family failed:', famResult.error);
        return { success: false, familyId: newFamilyId, error: 'Family link failed in cloud: ' + famResult.error };
      }

      console.log('[FamilyTree] Successfully created family', newFamilyId,
        'with child', updatedChild.id, '- parents:', husbandId, '/', wifeId);

      return { success: true, familyId: newFamilyId };
    },
    [allocateGedcomId, persistTreeData, addChildToFamily]
  );

  const addSpouse = useCallback(
    async (
      personId: string,
      spouseIndividual: GedcomIndividual,
      marriageDate?: string,
      marriagePlace?: string
    ): Promise<{ success: boolean; familyId?: string; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      const person = current.individuals.get(personId);
      if (!person) return { success: false, error: 'Person not found' };

      const newFamilyId = await allocateGedcomId('F');
      console.log('[FamilyTree] Creating spouse family', newFamilyId, 'for', personId, '+', spouseIndividual.id);

      let husbandId: string | undefined;
      let wifeId: string | undefined;

      if (person.sex === 'F') {
        wifeId = personId;
        husbandId = spouseIndividual.id;
      } else {
        husbandId = personId;
        wifeId = spouseIndividual.id;
      }

      const newFamily: GedcomFamily = {
        id: newFamilyId,
        husbandId,
        wifeId,
        childrenIds: [],
        marriageDate,
        marriagePlace,
      };

      const updatedPerson: GedcomIndividual = {
        ...person,
        familiesAsSpouse: addFamilyToSpouseList(person.familiesAsSpouse, newFamilyId),
      };

      const updatedSpouse: GedcomIndividual = {
        ...spouseIndividual,
        familiesAsSpouse: addFamilyToSpouseList(spouseIndividual.familiesAsSpouse, newFamilyId),
      };

      const updatedIndividuals = new Map(current.individuals);
      updatedIndividuals.set(personId, updatedPerson);
      updatedIndividuals.set(spouseIndividual.id, updatedSpouse);

      const updatedFamilies = new Map(current.families);
      updatedFamilies.set(newFamilyId, newFamily);

      const newTree: FamilyTreeData = {
        individuals: updatedIndividuals,
        families: updatedFamilies,
      };
      await persistTreeData(newTree);

      const spouseResult = await createIndividualInSupabase(updatedSpouse);
      if (!spouseResult.success) {
        console.error('[FamilyTree] Cloud create spouse failed:', spouseResult.error);
        return { success: false, familyId: newFamilyId, error: 'Spouse saved locally but cloud sync failed: ' + spouseResult.error };
      }

      const famResult = await upsertFamilyInSupabase(newFamily);
      if (!famResult.success) {
        console.error('[FamilyTree] Cloud create family failed:', famResult.error);
        return { success: false, familyId: newFamilyId, error: 'Family link failed in cloud: ' + famResult.error };
      }

      const personResult = await updateIndividualInSupabase(updatedPerson);
      if (!personResult.success) {
        console.error('[FamilyTree] Cloud update person failed:', personResult.error);
        return { success: false, familyId: newFamilyId, error: 'Spouse added but parent link failed in cloud: ' + personResult.error };
      }

      return { success: true, familyId: newFamilyId };
    },
    [allocateGedcomId, persistTreeData]
  );

  const linkExistingSpouses = useCallback(
    async (
      person1Id: string,
      person2Id: string,
      marriageDate?: string,
      marriagePlace?: string
    ): Promise<{ success: boolean; familyId?: string; error?: string }> => {
      let current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      let person1 = current.individuals.get(person1Id);
      let person2 = current.individuals.get(person2Id);

      if (!person1) {
        console.log('[FamilyTree] Person 1 not in local cache, fetching from Supabase:', person1Id);
        const fetched = await fetchIndividualByGedcomId(person1Id);
        if (fetched) {
          person1 = fetched;
          current = treeDataRef.current ?? current;
          const updatedIndividuals = new Map(current.individuals);
          updatedIndividuals.set(person1Id, fetched);
          const patched = { ...current, individuals: updatedIndividuals };
          applyTreeData(patched);
          current = patched;
        }
      }
      if (!person2) {
        console.log('[FamilyTree] Person 2 not in local cache, fetching from Supabase:', person2Id);
        const fetched = await fetchIndividualByGedcomId(person2Id);
        if (fetched) {
          person2 = fetched;
          current = treeDataRef.current ?? current;
          const updatedIndividuals = new Map(current.individuals);
          updatedIndividuals.set(person2Id, fetched);
          const patched = { ...current, individuals: updatedIndividuals };
          applyTreeData(patched);
          current = patched;
        }
      }

      if (!person1) return { success: false, error: `Person 1 (${person1Id}) not found in local data or database` };
      if (!person2) return { success: false, error: `Person 2 (${person2Id}) not found in local data or database` };

      const existingFamily = Array.from(current.families.values()).find((f) => {
        return (
          (f.husbandId === person1Id && f.wifeId === person2Id) ||
          (f.husbandId === person2Id && f.wifeId === person1Id)
        );
      });
      if (existingFamily) {
        return { success: false, error: 'These two people are already linked as spouses.' };
      }

      const newFamilyId = await allocateGedcomId('F');
      console.log('[FamilyTree] Linking existing spouses', person1Id, '+', person2Id, 'as family', newFamilyId);

      let husbandId: string | undefined;
      let wifeId: string | undefined;

      if (person1.sex === 'F') {
        wifeId = person1Id;
        husbandId = person2Id;
      } else {
        husbandId = person1Id;
        wifeId = person2Id;
      }

      const newFamily: GedcomFamily = {
        id: newFamilyId,
        husbandId,
        wifeId,
        childrenIds: [],
        marriageDate,
        marriagePlace,
      };

      const updatedPerson1: GedcomIndividual = {
        ...person1,
        familiesAsSpouse: addFamilyToSpouseList(person1.familiesAsSpouse, newFamilyId),
      };
      const updatedPerson2: GedcomIndividual = {
        ...person2,
        familiesAsSpouse: addFamilyToSpouseList(person2.familiesAsSpouse, newFamilyId),
      };

      const updatedIndividuals = new Map(current.individuals);
      updatedIndividuals.set(person1Id, updatedPerson1);
      updatedIndividuals.set(person2Id, updatedPerson2);

      const updatedFamilies = new Map(current.families);
      updatedFamilies.set(newFamilyId, newFamily);

      const newTree: FamilyTreeData = {
        individuals: updatedIndividuals,
        families: updatedFamilies,
      };
      await persistTreeData(newTree);

      const famResult = await upsertFamilyInSupabase(newFamily);
      if (!famResult.success) {
        console.error('[FamilyTree] Cloud create family failed:', famResult.error);
        return { success: false, familyId: newFamilyId, error: 'Family link failed in cloud: ' + famResult.error };
      }

      const person1Result = await updateIndividualInSupabase(updatedPerson1);
      if (!person1Result.success) {
        console.error('[FamilyTree] Cloud update person1 failed:', person1Result.error);
        return { success: false, familyId: newFamilyId, error: 'Family created but person 1 link failed: ' + person1Result.error };
      }

      const person2Result = await updateIndividualInSupabase(updatedPerson2);
      if (!person2Result.success) {
        console.error('[FamilyTree] Cloud update person2 failed:', person2Result.error);
        return { success: false, familyId: newFamilyId, error: 'Family created but person 2 link failed: ' + person2Result.error };
      }

      return { success: true, familyId: newFamilyId };
    },
    [allocateGedcomId, persistTreeData, applyTreeData]
  );

  const updateFamily = useCallback(
    async (family: GedcomFamily): Promise<{ success: boolean; error?: string }> => {
      const current = treeDataRef.current;
      if (!current) return { success: false, error: 'No tree data loaded' };

      if (family.husbandId) {
        const safeH = assertSafeSpouseOnFamily(family.husbandId, family);
        if (!safeH.ok) return { success: false, error: safeH.error };
      }
      if (family.wifeId) {
        const safeW = assertSafeSpouseOnFamily(family.wifeId, family);
        if (!safeW.ok) return { success: false, error: safeW.error };
      }

      const updatedFamilies = new Map(current.families);
      updatedFamilies.set(family.id, family);
      const newTree: FamilyTreeData = { ...current, families: updatedFamilies };
      await persistTreeData(newTree);

      const result = await upsertFamilyInSupabase(family);
      if (!result.success) {
        console.error('[FamilyTree] Cloud update family failed:', result.error);
        return { success: false, error: result.error ?? 'Cloud update family failed' };
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const createFamilyWithParents = useCallback(
    async (
      parent1Id: string,
      parent2Id?: string,
      marriageDate?: string,
      marriagePlace?: string
    ): Promise<{ success: boolean; familyId?: string; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const parent1 = treeData.individuals.get(parent1Id);
      const parent2 = parent2Id ? treeData.individuals.get(parent2Id) : undefined;
      if (!parent1) return { success: false, error: 'Parent not found: ' + parent1Id };

      const existing = findFamilyForParents(treeData, parent1Id, parent2Id);
      if (existing) {
        // Optionally fill in marriage details on the existing family if blank.
        if (
          (marriageDate && !existing.marriageDate) ||
          (marriagePlace && !existing.marriagePlace)
        ) {
          const patched: GedcomFamily = {
            ...existing,
            marriageDate: existing.marriageDate || marriageDate,
            marriagePlace: existing.marriagePlace || marriagePlace,
          };
          const updatedFamilies = new Map(treeData.families);
          updatedFamilies.set(patched.id, patched);
          await persistTreeData({ individuals: treeData.individuals, families: updatedFamilies });
          const famResult = await upsertFamilyInSupabase(patched);
          if (!famResult.success) {
            return { success: false, familyId: patched.id, error: famResult.error };
          }
        }
        console.log('[FamilyTree] Reusing existing family', existing.id, 'for parents', parent1Id, parent2Id);
        return { success: true, familyId: existing.id };
      }

      const newFamilyId = await allocateGedcomId('F');
      let husbandId: string | undefined;
      let wifeId: string | undefined;

      if (parent1 && parent2) {
        if (parent1.sex === 'F') {
          wifeId = parent1Id;
          husbandId = parent2Id;
        } else {
          husbandId = parent1Id;
          wifeId = parent2Id;
        }
      } else if (parent1.sex === 'F') {
        wifeId = parent1Id;
      } else {
        husbandId = parent1Id;
      }

      const newFamily: GedcomFamily = {
        id: newFamilyId,
        husbandId,
        wifeId,
        childrenIds: [],
        marriageDate,
        marriagePlace,
      };

      const updatedIndividuals = new Map(treeData.individuals);
      const updatedParent1: GedcomIndividual = {
        ...parent1,
        familiesAsSpouse: addFamilyToSpouseList(parent1.familiesAsSpouse, newFamilyId),
      };
      updatedIndividuals.set(parent1Id, updatedParent1);

      if (parent2 && parent2Id) {
        updatedIndividuals.set(parent2Id, {
          ...parent2,
          familiesAsSpouse: addFamilyToSpouseList(parent2.familiesAsSpouse, newFamilyId),
        });
      }

      const updatedFamilies = new Map(treeData.families);
      updatedFamilies.set(newFamilyId, newFamily);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      const famResult = await upsertFamilyInSupabase(newFamily);
      if (!famResult.success) {
        return { success: false, familyId: newFamilyId, error: famResult.error };
      }

      const p1Result = await updateIndividualInSupabase(updatedParent1);
      if (!p1Result.success) {
        return { success: false, familyId: newFamilyId, error: p1Result.error };
      }

      if (parent2 && parent2Id) {
        const p2Result = await updateIndividualInSupabase(updatedIndividuals.get(parent2Id)!);
        if (!p2Result.success) {
          return { success: false, familyId: newFamilyId, error: p2Result.error };
        }
      }

      return { success: true, familyId: newFamilyId };
    },
    [allocateGedcomId, persistTreeData]
  );

  const resolvePerson = resolveClaimedPerson;

  const linkChildToFamily = useCallback(
    async (childId: string, familyId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const child = treeData.individuals.get(childId);
      const family = treeData.families.get(familyId);
      if (!child) return { success: false, error: 'Child not found: ' + childId };
      if (!family) return { success: false, error: 'Family not found: ' + familyId };
      if ((family.childrenIds ?? []).some((id) => exactGedcomId(id, childId))) {
        return { success: false, error: 'This person is already a child in this family.' };
      }

      const safe = assertSafeChildLink(childId, familyId, treeData);
      if (!safe.ok) return { success: false, error: safe.error };

      const updatedIndividuals = new Map(treeData.individuals);
      const updatedFamilies = new Map(treeData.families);

      treeData.families.forEach((fam) => {
        if (exactGedcomId(fam.id, familyId)) return;
        if (!(fam.childrenIds ?? []).some((cid) => exactGedcomId(cid, childId))) return;
        updatedFamilies.set(fam.id, {
          ...fam,
          childrenIds: (fam.childrenIds ?? []).filter((cid) => !exactGedcomId(cid, childId)),
        });
      });

      const updatedChild: GedcomIndividual = {
        ...child,
        familiesAsSpouse: safeFamiliesAsSpouse(child.familiesAsSpouse),
        familyAsChild: familyId,
      };
      const baseFamily = updatedFamilies.get(familyId) ?? family;
      const updatedFamily: GedcomFamily = {
        ...baseFamily,
        childrenIds: (baseFamily.childrenIds ?? []).some((cid) => exactGedcomId(cid, childId))
          ? baseFamily.childrenIds
          : [...(baseFamily.childrenIds ?? []), childId],
      };

      updatedIndividuals.set(childId, updatedChild);
      updatedFamilies.set(familyId, updatedFamily);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      const childResult = await updateIndividualInSupabase(updatedChild);
      if (!childResult.success) {
        return { success: false, error: 'Child link saved locally but cloud sync failed: ' + childResult.error };
      }

      for (const [fid, fam] of updatedFamilies) {
        if (exactGedcomId(fid, familyId)) continue;
        const original = treeData.families.get(fid);
        if (!original) continue;
        const wasChild = (original.childrenIds ?? []).some((cid) => exactGedcomId(cid, childId));
        const stillChild = (fam.childrenIds ?? []).some((cid) => exactGedcomId(cid, childId));
        if (wasChild && !stillChild) {
          const oldFamResult = await upsertFamilyInSupabase(fam);
          if (!oldFamResult.success) {
            return { success: false, error: 'Old family update failed: ' + oldFamResult.error };
          }
        }
      }

      const famResult = await upsertFamilyInSupabase(updatedFamily);
      if (!famResult.success) {
        return { success: false, error: 'Family link failed in cloud: ' + famResult.error };
      }

      const keep = await adminKeepOnlyChildFamily(childId, familyId);
      if (!keep.success) {
        console.warn('[FamilyTree] keep-only-child-family:', keep.error);
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const removeChildFromFamily = useCallback(
    async (
      childId: string,
      familyId: string,
      options?: { syncCloud?: boolean }
    ): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const childHit = lookupIndividual(treeData.individuals, childId);
      const familyHit = lookupFamily(treeData.families, familyId);
      if (!childHit) return { success: false, error: 'Child not found: ' + childId };
      if (!familyHit) return { success: false, error: 'Family not found: ' + familyId };

      const { id: canonicalChildId, value: child } = childHit;
      const { id: canonicalFamilyId, value: family } = familyHit;

      const nextKids = (family.childrenIds ?? []).filter((id) => !exactGedcomId(id, canonicalChildId));
      // Idempotent: already unlinked.
      if (nextKids.length === (family.childrenIds ?? []).length && !exactGedcomId(child.familyAsChild, canonicalFamilyId)) {
        return { success: true };
      }

      const updatedFamily: GedcomFamily = {
        ...family,
        childrenIds: nextKids,
      };
      const updatedChild: GedcomIndividual = {
        ...child,
        familiesAsSpouse: safeFamiliesAsSpouse(child.familiesAsSpouse),
        familyAsChild: exactGedcomId(child.familyAsChild, canonicalFamilyId)
          ? undefined
          : child.familyAsChild,
      };

      const updatedIndividuals = new Map(treeData.individuals);
      updatedIndividuals.set(canonicalChildId, updatedChild);
      const updatedFamilies = new Map(treeData.families);
      updatedFamilies.set(canonicalFamilyId, updatedFamily);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      if (options?.syncCloud === false) return { success: true };

      const childResult = await updateIndividualInSupabase(updatedChild);
      if (!childResult.success) {
        return { success: false, error: 'Child update failed in cloud: ' + childResult.error };
      }

      const famResult = await upsertFamilyInSupabase(updatedFamily);
      if (!famResult.success) {
        return { success: false, error: 'Family update failed in cloud: ' + famResult.error };
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const editParentFamily = useCallback(
    async (childId: string, newFamilyId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const child = treeData.individuals.get(childId);
      const newFamily = treeData.families.get(newFamilyId);
      if (!child) return { success: false, error: 'Child not found: ' + childId };
      if (!newFamily) return { success: false, error: 'Family not found: ' + newFamilyId };

      const oldFamilyId = child.familyAsChild;
      const updatedIndividuals = new Map(treeData.individuals);
      const updatedFamilies = new Map(treeData.families);

      if (oldFamilyId && oldFamilyId !== newFamilyId) {
        const oldFamily = treeData.families.get(oldFamilyId);
        if (oldFamily) {
          updatedFamilies.set(oldFamilyId, {
            ...oldFamily,
            childrenIds: oldFamily.childrenIds.filter((id) => id !== childId),
          });
        }
      }

      const targetFamily = updatedFamilies.get(newFamilyId) ?? newFamily;
      const nextChildren = targetFamily.childrenIds.includes(childId)
        ? targetFamily.childrenIds
        : [...targetFamily.childrenIds, childId];
      updatedFamilies.set(newFamilyId, { ...targetFamily, childrenIds: nextChildren });

      updatedIndividuals.set(childId, {
        ...child,
        familiesAsSpouse: safeFamiliesAsSpouse(child.familiesAsSpouse),
        familyAsChild: newFamilyId,
      });

      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      const childResult = await updateIndividualInSupabase(updatedIndividuals.get(childId)!);
      if (!childResult.success) {
        return { success: false, error: 'Child update failed in cloud: ' + childResult.error };
      }

      if (oldFamilyId && oldFamilyId !== newFamilyId) {
        const oldFam = updatedFamilies.get(oldFamilyId);
        if (oldFam) {
          const oldFamResult = await upsertFamilyInSupabase(oldFam);
          if (!oldFamResult.success) {
            return { success: false, error: 'Old family update failed in cloud: ' + oldFamResult.error };
          }
        }
      }

      const newFamResult = await upsertFamilyInSupabase(updatedFamilies.get(newFamilyId)!);
      if (!newFamResult.success) {
        return { success: false, error: 'New family update failed in cloud: ' + newFamResult.error };
      }

      return { success: true };
    },
    [persistTreeData]
  );

  const unlinkSpouses = useCallback(
    async (familyId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const family = treeData.families.get(familyId);
      if (!family) return { success: false, error: 'Family not found: ' + familyId };
      if (family.childrenIds.length > 0) {
        return {
          success: false,
          error: 'Cannot unlink spouses while this family has children. Edit parent links instead.',
        };
      }

      const updatedIndividuals = new Map(treeData.individuals);
      const spouseIds = [family.husbandId, family.wifeId].filter((id): id is string => !!id);

      for (const spouseId of spouseIds) {
        const spouse = updatedIndividuals.get(spouseId) ?? treeData.individuals.get(spouseId);
        if (!spouse) continue;
        updatedIndividuals.set(spouseId, {
          ...spouse,
          familiesAsSpouse: safeFamiliesAsSpouse(spouse.familiesAsSpouse).filter((fid) => fid !== familyId),
        });
      }

      const updatedFamilies = new Map(treeData.families);
      updatedFamilies.delete(familyId);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      for (const spouseId of spouseIds) {
        const spouse = updatedIndividuals.get(spouseId);
        if (spouse) {
          const result = await updateIndividualInSupabase(spouse);
          if (!result.success) {
            return { success: false, error: 'Spouse update failed in cloud: ' + result.error };
          }
        }
      }

      return { success: true };
    },
    [persistTreeData]
  );

  /** Remove one person as husband/wife of a family without deleting children. */
  const clearPersonAsSpouseFromFamily = useCallback(
    async (
      personId: string,
      familyId: string,
      options?: { syncCloud?: boolean }
    ): Promise<{ success: boolean; error?: string; clearedRole?: 'husband' | 'wife' }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };

      const personHit = lookupIndividual(treeData.individuals, personId);
      const familyHit = lookupFamily(treeData.families, familyId);
      if (!personHit) return { success: false, error: 'Person not found: ' + personId };
      if (!familyHit) return { success: false, error: 'Family not found: ' + familyId };

      const { id: canonicalPersonId, value: person } = personHit;
      const { id: canonicalFamilyId, value: family } = familyHit;

      let clearedRole: 'husband' | 'wife' | null = null;
      let nextFamily: GedcomFamily = family;
      if (exactGedcomId(family.husbandId, canonicalPersonId)) {
        clearedRole = 'husband';
        nextFamily = { ...family, husbandId: undefined };
      } else if (exactGedcomId(family.wifeId, canonicalPersonId)) {
        clearedRole = 'wife';
        nextFamily = { ...family, wifeId: undefined };
      } else {
        // Already cleared — treat as success (idempotent one-click).
        return { success: true };
      }

      const updatedPerson: GedcomIndividual = {
        ...person,
        familiesAsSpouse: safeFamiliesAsSpouse(person.familiesAsSpouse).filter(
          (fid) => !exactGedcomId(fid, canonicalFamilyId)
        ),
      };

      const updatedIndividuals = new Map(treeData.individuals);
      updatedIndividuals.set(canonicalPersonId, updatedPerson);
      const updatedFamilies = new Map(treeData.families);
      updatedFamilies.set(canonicalFamilyId, nextFamily);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });

      if (options?.syncCloud === false) return { success: true, clearedRole };

      const personResult = await updateIndividualInSupabase(updatedPerson);
      if (!personResult.success) {
        return { success: false, error: 'Person update failed in cloud: ' + personResult.error };
      }
      const famResult = await upsertFamilyInSupabase(nextFamily);
      if (!famResult.success) {
        return { success: false, error: 'Family update failed in cloud: ' + famResult.error };
      }

      return { success: true, clearedRole };
    },
    [persistTreeData]
  );

  const loadPendingEdits = useCallback(async (): Promise<PendingEdit[]> => {
    const result = await fetchPendingEdits();
    setPendingEditCount(result.edits.length);
    return result.edits;
  }, []);

  const deleteIndividualFromTree = useCallback(
    async (personId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };
      const person = treeData.individuals.get(personId);
      if (!person) return { success: false, error: 'Person not found in local tree' };

      const rpcResult = await adminDeleteIndividual(personId);
      if (!rpcResult.success) return rpcResult;

      const updatedIndividuals = new Map(treeData.individuals);
      const updatedFamilies = new Map(treeData.families);

      updatedFamilies.forEach((family, familyId) => {
        const nextFamily = { ...family };
        if (nextFamily.husbandId === personId) nextFamily.husbandId = undefined;
        if (nextFamily.wifeId === personId) nextFamily.wifeId = undefined;
        nextFamily.childrenIds = nextFamily.childrenIds.filter((id) => id !== personId);
        updatedFamilies.set(familyId, nextFamily);
      });

      updatedIndividuals.forEach((other, otherId) => {
        if (otherId === personId) return;
        let next = other;
        if (other.familyAsChild) {
          const fam = updatedFamilies.get(other.familyAsChild);
          if (!fam) {
            next = { ...next, familyAsChild: undefined };
          }
        }
        if (next !== other) updatedIndividuals.set(otherId, next);
      });

      updatedIndividuals.delete(personId);
      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });
      return { success: true };
    },
    [persistTreeData]
  );

  const mergeIndividualsInTree = useCallback(
    async (keepId: string, mergeId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };
      if (keepId === mergeId) return { success: false, error: 'Cannot merge a person with themselves' };

      const keep = treeData.individuals.get(keepId);
      const merge = treeData.individuals.get(mergeId);
      if (!keep || !merge) return { success: false, error: 'One or both people not found in local tree' };

      const rpcResult = await adminMergeIndividuals(keepId, mergeId);
      if (!rpcResult.success) return rpcResult;

      const updatedIndividuals = new Map(treeData.individuals);
      const updatedFamilies = new Map(treeData.families);

      updatedFamilies.forEach((family, familyId) => {
        const nextFamily = { ...family };
        if (nextFamily.husbandId === mergeId) nextFamily.husbandId = keepId;
        if (nextFamily.wifeId === mergeId) nextFamily.wifeId = keepId;
        nextFamily.childrenIds = Array.from(
          new Set(nextFamily.childrenIds.map((id) => (id === mergeId ? keepId : id)))
        );
        updatedFamilies.set(familyId, nextFamily);
      });

      updatedIndividuals.forEach((person, personId) => {
        if (personId === mergeId) return;
        let nextPerson = { ...person };
        if (personId === keepId) {
          nextPerson = {
            ...keep,
            familiesAsSpouse: Array.from(
              new Set([
                ...safeFamiliesAsSpouse(keep.familiesAsSpouse),
                ...safeFamiliesAsSpouse(merge.familiesAsSpouse),
              ])
            ),
            note: [keep.note, merge.note].filter(Boolean).join('\n') || keep.note,
          };
        }
        if (nextPerson.familyAsChild) {
          const fam = updatedFamilies.get(nextPerson.familyAsChild);
          if (fam && !fam.childrenIds.includes(nextPerson.id)) {
            nextPerson = { ...nextPerson, familyAsChild: undefined };
          }
        }
        updatedIndividuals.set(personId, nextPerson);
      });

      updatedIndividuals.delete(mergeId);

      const consolidated = consolidateDuplicateFamilies({
        individuals: updatedIndividuals,
        families: updatedFamilies,
      });

      await persistTreeData({
        individuals: consolidated.individuals,
        families: consolidated.families,
      });
      return { success: true };
    },
    [persistTreeData]
  );

  const mergeFamiliesInTree = useCallback(
    async (keepId: string, mergeId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };
      if (keepId === mergeId) return { success: false, error: 'Cannot merge a family with itself' };

      const keep = treeData.families.get(keepId);
      const merge = treeData.families.get(mergeId);
      if (!keep || !merge) return { success: false, error: 'One or both families not found' };

      const rpcResult = await adminMergeFamilies(keepId, mergeId);
      if (!rpcResult.success) return rpcResult;

      const updatedFamilies = new Map(treeData.families);
      const updatedIndividuals = new Map(treeData.individuals);
      const children = Array.from(new Set([...keep.childrenIds, ...merge.childrenIds]));
      updatedFamilies.set(keepId, { ...keep, childrenIds: children });
      updatedFamilies.delete(mergeId);

      updatedIndividuals.forEach((person, personId) => {
        let next = person;
        const spouseList = safeFamiliesAsSpouse(person.familiesAsSpouse);
        if (spouseList.includes(mergeId)) {
          next = {
            ...next,
            familiesAsSpouse: Array.from(
              new Set(spouseList.map((id) => (id === mergeId ? keepId : id)))
            ),
          };
        }
        if (person.familyAsChild === mergeId) {
          next = { ...next, familyAsChild: keepId };
        }
        if (next !== person) updatedIndividuals.set(personId, next);
      });

      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });
      return { success: true };
    },
    [persistTreeData]
  );

  const deleteFamilyFromTree = useCallback(
    async (familyId: string): Promise<{ success: boolean; error?: string }> => {
      const treeData = treeDataRef.current;
      if (!treeData) return { success: false, error: 'No tree data loaded' };
      const family = treeData.families.get(familyId);
      if (!family) return { success: false, error: 'Family not found' };
      if (family.childrenIds.length > 0) {
        return { success: false, error: 'Remove or re-link children before deleting this family.' };
      }

      const rpcResult = await adminDeleteFamily(familyId);
      if (!rpcResult.success) return rpcResult;

      const updatedFamilies = new Map(treeData.families);
      const updatedIndividuals = new Map(treeData.individuals);
      updatedFamilies.delete(familyId);
      updatedIndividuals.forEach((person, personId) => {
        const spouseList = safeFamiliesAsSpouse(person.familiesAsSpouse);
        if (!spouseList.includes(familyId) && person.familyAsChild !== familyId) return;
        updatedIndividuals.set(personId, {
          ...person,
          familiesAsSpouse: spouseList.filter((id) => id !== familyId),
          familyAsChild: person.familyAsChild === familyId ? undefined : person.familyAsChild,
        });
      });

      await persistTreeData({ individuals: updatedIndividuals, families: updatedFamilies });
      return { success: true };
    },
    [persistTreeData]
  );

  const consolidateParallelFamilies = useCallback(async (): Promise<{
    success: boolean;
    merged: number;
    error?: string;
  }> => {
    const treeData = treeDataRef.current;
    if (!treeData) return { success: false, merged: 0, error: 'No tree data loaded' };

    const before = findDuplicateFamilyGroups(treeData);
    if (before.length === 0) return { success: true, merged: 0 };

    let merged = 0;
    for (const group of before) {
      const sorted = [...group].sort((a, b) => {
        const childDiff = b.childrenIds.length - a.childrenIds.length;
        if (childDiff !== 0) return childDiff;
        return a.id.localeCompare(b.id);
      });
      const keep = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        const result = await mergeFamiliesInTree(keep.id, sorted[i].id);
        if (!result.success) {
          return { success: false, merged, error: result.error };
        }
        merged += 1;
      }
    }
    return { success: true, merged };
  }, [mergeFamiliesInTree]);

  const loadMyEdits = useCallback(async (): Promise<PendingEdit[]> => {
    if (!user?.id) return [];
    const result = await fetchMyPendingEdits(user.id);
    return result.edits;
  }, [user?.id]);

  const reviewPendingEdit = useCallback(
    async (
      editId: string,
      status: 'approved' | 'rejected',
      note?: string
    ): Promise<{ success: boolean; error?: string }> => {
      const result = await reviewPendingEditApi(editId, status, note);
      if (result.success) {
        const count = await getPendingEditCount();
        setPendingEditCount(count);
      }
      return result;
    },
    []
  );

  const refreshPendingCount = useCallback(async () => {
    if (!isAdmin) return;
    const count = await getPendingEditCount();
    setPendingEditCount(count);
  }, [isAdmin]);

  const individualCount = treeData?.individuals.size ?? 0;
  const familyCount = treeData?.families.size ?? 0;
  const hasData = treeData !== null && individualCount > 0;
  const isImporting = importMutation.isPending;
  const importError = importMutation.error;
  const isDataIncomplete = Boolean(lastSyncResult?.includes('warnings') || lastSyncResult?.includes('Partial'));

  return useMemo(() => ({
    treeData,
    isReady,
    hasData,
    individualCount,
    familyCount,
    importGedcom,
    clearData,
    search,
    getPerson,
    resolveClaimedPerson,
    resolvePerson,
    isImporting,
    importError,
    isAdmin,
    pendingEditCount,
    submitEdit,
    loadPendingEdits,
    loadMyEdits,
    reviewPendingEdit,
    refreshPendingCount,
    generateNewId,
    allocateGedcomId,
    addPerson,
    updatePerson,
    addChildToFamily,
    createFamilyAndAddChild,
    createFamilyWithParents,
    addSpouse,
    linkExistingSpouses,
    linkChildToFamily,
    removeChildFromFamily,
    editParentFamily,
    unlinkSpouses,
    clearPersonAsSpouseFromFamily,
    updateFamily,
    mergeIndividualsInTree,
    deleteIndividualFromTree,
    mergeFamiliesInTree,
    deleteFamilyFromTree,
    consolidateParallelFamilies,
    isLoadingFromCloud,
    isBackgroundSyncing,
    cloudError,
    loadProgress,
    lastSyncResult,
    isDataIncomplete,
    refreshFromCloud,
    refreshLinkTargets,
    ensureEditDependencies,
    getTreeSnapshot,
  }), [
    treeData, isReady, hasData, individualCount, familyCount,
    importGedcom, clearData, search, getPerson, resolveClaimedPerson, resolvePerson, isImporting, importError,
    isAdmin, pendingEditCount, submitEdit,
    loadPendingEdits, loadMyEdits, reviewPendingEdit, refreshPendingCount, generateNewId, allocateGedcomId,
    addPerson, updatePerson, addChildToFamily, createFamilyAndAddChild, createFamilyWithParents,
    addSpouse, linkExistingSpouses, linkChildToFamily, removeChildFromFamily, editParentFamily, unlinkSpouses,
    clearPersonAsSpouseFromFamily,
    updateFamily, mergeIndividualsInTree, deleteIndividualFromTree, mergeFamiliesInTree, deleteFamilyFromTree, consolidateParallelFamilies,
    isLoadingFromCloud,
    isBackgroundSyncing, cloudError, loadProgress, lastSyncResult, isDataIncomplete, refreshFromCloud,
    refreshLinkTargets, ensureEditDependencies, getTreeSnapshot,
  ]);
});
