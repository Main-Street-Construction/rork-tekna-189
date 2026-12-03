import { createClient, SupportedStorage, SupabaseClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

type Extra = {
  supabaseUrl?: string;
  supabaseAnonKey?: string;
};

const extra = (Constants.expoConfig?.extra ?? {}) as Extra;

const supabaseUrl =
  process.env.EXPO_PUBLIC_SUPABASE_URL?.trim() ||
  extra.supabaseUrl?.trim() ||
  '';
const supabaseAnonKey =
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
  extra.supabaseAnonKey?.trim() ||
  '';

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

if (!isSupabaseConfigured) {
  console.warn(
    '[Supabase] Missing EXPO_PUBLIC_SUPABASE_URL or EXPO_PUBLIC_SUPABASE_ANON_KEY. ' +
      'Dev uses expo/.env; TestFlight/production needs the same vars as EAS secrets/env.'
  );
}

/** AsyncStorage uses `window` on web and breaks Expo static/SSR export in Node. */
const memoryStorage: SupportedStorage = {
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
};

const isWeb = Platform.OS === 'web';
const canUseBrowserStorage = typeof window !== 'undefined';
// Native always persists; web only when a browser window exists (not SSR).
const usePersistentStorage = !isWeb || canUseBrowserStorage;

const authStorage: SupportedStorage = usePersistentStorage ? AsyncStorage : memoryStorage;

/**
 * createClient throws on empty URL/key — that hard-crashes TestFlight when EAS
 * builds omit local .env. Use inert placeholders so the shell can still launch.
 */
const PLACEHOLDER_URL = 'https://example.supabase.co';
const PLACEHOLDER_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1wbGFjZWhvbGRlciJ9.placeholder';

export const supabase: SupabaseClient = createClient(
  supabaseUrl || PLACEHOLDER_URL,
  supabaseAnonKey || PLACEHOLDER_KEY,
  {
    auth: {
      storage: authStorage,
      autoRefreshToken: usePersistentStorage,
      persistSession: usePersistentStorage,
      detectSessionInUrl: isWeb && canUseBrowserStorage,
    },
  }
);
