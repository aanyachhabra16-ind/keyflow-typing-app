/**
 * KEYFLOW — Supabase Client, Auth & Cloud Data Module
 * Plain JavaScript wrapper around @supabase/supabase-js (v2 CDN).
 *
 * SECURITY:
 * Only uses the public Project URL and Publishable key.
 * NEVER place a service_role or sb_secret_ key in frontend code.
 */

(function () {
  'use strict';

  // ==========================================================================
  // PUBLIC SUPABASE CONFIGURATION (Publishable key only — RLS enforced in DB)
  // ==========================================================================
  const SUPABASE_URL = 'https://fxjsleitngwretvwcwkb.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_0l8ROM3oIlBK4WD6b5Bchg__Ttc1kw2';

  let client = null;

  function isConfigured() {
    return (
      typeof SUPABASE_URL === 'string' &&
      typeof SUPABASE_PUBLISHABLE_KEY === 'string' &&
      SUPABASE_URL.startsWith('https://') &&
      !SUPABASE_URL.includes('YOUR_SUPABASE_URL') &&
      SUPABASE_PUBLISHABLE_KEY.trim().length > 0 &&
      !SUPABASE_PUBLISHABLE_KEY.includes('YOUR_SUPABASE_PUBLISHABLE_KEY')
    );
  }

  function initClient() {
    if (!isConfigured()) {
      console.info('KeyFlow: Supabase credentials are still placeholders. Running in local-only mode.');
      return null;
    }

    if (SUPABASE_PUBLISHABLE_KEY.trim().startsWith('sb_secret_')) {
      console.error('KeyFlow Security Error: Do not use a secret key (sb_secret_) in frontend code. Use the Publishable or anon key instead.');
      return null;
    }

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      console.warn('KeyFlow: Supabase JS library did not load (check internet connection or CDN script).');
      return null;
    }

    try {
      client = window.supabase.createClient(SUPABASE_URL.trim(), SUPABASE_PUBLISHABLE_KEY.trim());
      return client;
    } catch (err) {
      console.error('KeyFlow: Failed to initialize Supabase client.', err);
      return null;
    }
  }

  function requireClient() {
    if (!client) {
      initClient();
    }
    return client;
  }

  // ==========================================================================
  // VALIDATION HELPERS
  // ==========================================================================
  function validateUsername(rawUsername) {
    const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
    if (username.length < 3 || username.length > 24) {
      return { valid: false, username, error: 'Username must be between 3 and 24 characters.' };
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
      return {
        valid: false,
        username,
        error: 'Username may only contain letters, numbers, underscores (_), and hyphens (-).'
      };
    }
    return { valid: true, username, error: null };
  }

  function formatAuthError(error) {
    if (!error) return 'An unexpected error occurred.';
    const msg = error.message || String(error);
    if (/invalid login credentials/i.test(msg)) {
      return 'Invalid email or password. Please check your credentials and try again.';
    }
    if (/email not confirmed/i.test(msg)) {
      return 'Please confirm your email address using the link sent to your inbox before logging in.';
    }
    if (/user already registered/i.test(msg)) {
      return 'An account with this email already exists. Try logging in instead.';
    }
    if (/rate limit/i.test(msg)) {
      return 'Too many requests right now. Please wait a moment and try again.';
    }
    return msg;
  }

  // ==========================================================================
  // PROFILE MANAGEMENT
  // ==========================================================================
  async function isUsernameAvailable(rawUsername) {
    const sb = requireClient();
    if (!sb) return { available: true, skipped: true };

    const check = validateUsername(rawUsername);
    if (!check.valid) return { available: false, error: check.error };

    try {
      const { data, error } = await sb.rpc('is_username_available', { candidate: check.username });
      if (error) {
        // RPC may not be installed yet; don't block signup
        return { available: true, skipped: true };
      }
      return { available: Boolean(data), skipped: false };
    } catch (_err) {
      return { available: true, skipped: true };
    }
  }

  async function ensureProfile(user, preferredUsername) {
    const sb = requireClient();
    if (!sb || !user) return null;

    try {
      const { data: existing, error: selectErr } = await sb
        .from('profiles')
        .select('id, username, created_at')
        .eq('id', user.id)
        .maybeSingle();

      if (!selectErr && existing && existing.username) {
        return existing;
      }

      // Derive a valid fallback username if needed
      const metaName =
        preferredUsername ||
        (user.user_metadata && user.user_metadata.username) ||
        (user.email ? user.email.split('@')[0] : 'typist');

      let clean = String(metaName).trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (clean.length < 3) {
        clean = 'typist_' + user.id.replace(/-/g, '').slice(0, 6);
      }
      clean = clean.slice(0, 24);

      const { data: inserted, error: insertErr } = await sb
        .from('profiles')
        .upsert({ id: user.id, username: clean }, { onConflict: 'id' })
        .select('id, username, created_at')
        .maybeSingle();

      if (!insertErr && inserted) {
        return inserted;
      }

      // If username collided with another user, append a short deterministic suffix
      if (insertErr && insertErr.code === '23505') {
        const fallback = clean.slice(0, 19) + '_' + user.id.replace(/-/g, '').slice(0, 4);
        const { data: retried } = await sb
          .from('profiles')
          .upsert({ id: user.id, username: fallback }, { onConflict: 'id' })
          .select('id, username, created_at')
          .maybeSingle();
        return retried || { id: user.id, username: fallback };
      }

      return { id: user.id, username: clean };
    } catch (err) {
      console.warn('KeyFlow: Unable to sync profile row.', err);
      return null;
    }
  }

  // ==========================================================================
  // AUTHENTICATION METHODS
  // ==========================================================================
  async function getSession() {
    const sb = requireClient();
    if (!sb) return { session: null, user: null, error: 'Supabase client not initialized.' };

    try {
      const { data, error } = await sb.auth.getSession();
      if (error) return { session: null, user: null, error: error.message };
      const session = data ? data.session : null;
      return { session, user: session ? session.user : null, error: null };
    } catch (err) {
      return { session: null, user: null, error: err.message || String(err) };
    }
  }

  async function getCurrentProfile() {
    const { session, user, error } = await getSession();
    if (error || !user) {
      return { user: null, profile: null, username: null, error };
    }

    const sb = requireClient();
    let profile = null;
    try {
      const { data } = await sb
        .from('profiles')
        .select('id, username, created_at')
        .eq('id', user.id)
        .maybeSingle();
      profile = data || null;
    } catch (_err) {
      profile = null;
    }

    if (!profile) {
      profile = await ensureProfile(user);
    }

    const fallbackName =
      (user.user_metadata && user.user_metadata.username) ||
      (user.email ? user.email.split('@')[0] : 'Typist');

    return {
      user,
      session,
      profile,
      username: (profile && profile.username) || fallbackName,
      error: null
    };
  }

  function onAuthStateChange(callback) {
    const sb = requireClient();
    if (!sb || typeof callback !== 'function') {
      return { unsubscribe: () => {} };
    }
    const { data } = sb.auth.onAuthStateChange((event, session) => {
      callback(event, session);
    });
    return data && data.subscription ? data.subscription : { unsubscribe: () => {} };
  }

  async function signUp({ username, email, password }) {
    const sb = requireClient();
    if (!sb) {
      return { ok: false, error: 'Supabase is not connected. Please check your internet connection.' };
    }

    const userCheck = validateUsername(username);
    if (!userCheck.valid) {
      return { ok: false, error: userCheck.error };
    }

    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return { ok: false, error: 'Please enter a valid email address.' };
    }

    if (typeof password !== 'string' || password.length < 6) {
      return { ok: false, error: 'Password must be at least 6 characters long.' };
    }

    // Check username availability before creating auth user
    const avail = await isUsernameAvailable(userCheck.username);
    if (!avail.available) {
      return { ok: false, error: 'That username is already taken. Please choose another.' };
    }

    try {
      const { data, error } = await sb.auth.signUp({
        email: cleanEmail,
        password,
        options: {
          data: {
            username: userCheck.username
          }
        }
      });

      if (error) {
        return { ok: false, error: formatAuthError(error) };
      }

      // Supabase returns empty identities array if email already exists when confirmation is on
      if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        return { ok: false, error: 'An account with this email already exists. Try logging in instead.' };
      }

      if (data && data.session && data.user) {
        await ensureProfile(data.user, userCheck.username);
      }

      return {
        ok: true,
        user: data ? data.user : null,
        session: data ? data.session : null,
        needsEmailConfirmation: !(data && data.session)
      };
    } catch (err) {
      return { ok: false, error: formatAuthError(err) };
    }
  }

  async function signIn({ email, password }) {
    const sb = requireClient();
    if (!sb) {
      return { ok: false, error: 'Supabase is not connected. Please check your internet connection.' };
    }

    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    if (!cleanEmail || !password) {
      return { ok: false, error: 'Please enter both your email and password.' };
    }

    try {
      const { data, error } = await sb.auth.signInWithPassword({
        email: cleanEmail,
        password
      });

      if (error) {
        return { ok: false, error: formatAuthError(error) };
      }

      if (data && data.user) {
        await ensureProfile(data.user);
      }

      return {
        ok: true,
        user: data ? data.user : null,
        session: data ? data.session : null
      };
    } catch (err) {
      return { ok: false, error: formatAuthError(err) };
    }
  }

  async function signOut() {
    const sb = requireClient();
    if (!sb) return { ok: false, error: 'Supabase client is not initialized.' };

    try {
      const { error } = await sb.auth.signOut();
      if (error) return { ok: false, error: error.message };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  // ==========================================================================
  // TYPING TESTS CRUD (RLS-PROTECTED PER USER)
  // ==========================================================================
  async function saveTypingTest({ wpm, accuracy, mode }) {
    const sb = requireClient();
    if (!sb) {
      return { ok: false, skipped: true, reason: 'no_client' };
    }

    const { user } = await getSession();
    if (!user) {
      return { ok: false, skipped: true, reason: 'not_authenticated' };
    }

    // Ensure profile exists so user immediately qualifies for leaderboard
    await ensureProfile(user);

    const safeWpm = Math.max(0, Math.min(400, Math.round(Number(wpm) || 0)));
    const safeAccuracy = Math.max(0, Math.min(100, Math.round((Number(accuracy) || 0) * 100) / 100));
    const safeMode = [15, 30, 60].includes(Number(mode)) ? Number(mode) : 30;

    const fullPayload = {
      user_id: user.id,
      wpm: safeWpm,
      accuracy: safeAccuracy,
      mode: safeMode
    };

    try {
      let result = await sb
        .from('typing_tests')
        .insert(fullPayload)
        .select('*')
        .single();

      // Fallback if table does not yet include the optional `mode` column
      if (result.error && (result.error.code === 'PGRST204' || result.error.code === '42703')) {
        result = await sb
          .from('typing_tests')
          .insert({
            user_id: user.id,
            wpm: safeWpm,
            accuracy: safeAccuracy
          })
          .select('*')
          .single();
      }

      if (result.error) {
        return { ok: false, skipped: false, error: result.error.message };
      }

      return { ok: true, skipped: false, data: result.data };
    } catch (err) {
      return { ok: false, skipped: false, error: err.message || String(err) };
    }
  }

  function computeHistoryStats(tests) {
    const list = Array.isArray(tests) ? tests : [];
    const totalTests = list.length;
    if (totalTests === 0) {
      return { bestWpm: 0, averageWpm: 0, averageAccuracy: 0, totalTests: 0 };
    }

    let bestWpm = 0;
    let sumWpm = 0;
    let sumAcc = 0;

    list.forEach((row) => {
      const w = Number(row.wpm) || 0;
      const a = Number(row.accuracy) || 0;
      if (w > bestWpm) bestWpm = w;
      sumWpm += w;
      sumAcc += a;
    });

    return {
      bestWpm: Math.round(bestWpm),
      averageWpm: Math.round(sumWpm / totalTests),
      averageAccuracy: Math.round((sumAcc / totalTests) * 10) / 10,
      totalTests
    };
  }

  async function getUserHistory() {
    const sb = requireClient();
    if (!sb) {
      return {
        ok: false,
        error: 'Supabase client is not initialized.',
        tests: [],
        stats: computeHistoryStats([])
      };
    }

    const { user } = await getSession();
    if (!user) {
      return {
        ok: false,
        unauthenticated: true,
        error: 'Please log in to view your typing history.',
        tests: [],
        stats: computeHistoryStats([])
      };
    }

    try {
      const { data, error } = await sb
        .from('typing_tests')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false });

      if (error) {
        return {
          ok: false,
          error: error.message,
          tests: [],
          stats: computeHistoryStats([])
        };
      }

      const tests = Array.isArray(data) ? data : [];
      return {
        ok: true,
        tests,
        stats: computeHistoryStats(tests)
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message || String(err),
        tests: [],
        stats: computeHistoryStats([])
      };
    }
  }

  async function deleteTypingTest(testId) {
    const sb = requireClient();
    if (!sb) return { ok: false, error: 'Supabase client is not initialized.' };

    const { user } = await getSession();
    if (!user) return { ok: false, error: 'You must be logged in to delete a test.' };

    try {
      const { error } = await sb
        .from('typing_tests')
        .delete()
        .eq('id', testId)
        .eq('user_id', user.id);

      if (error) {
        return { ok: false, error: error.message };
      }

      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  // ==========================================================================
  // PUBLIC LEADERBOARD (TOP 10 BY BEST WPM — USERNAMES ONLY)
  // ==========================================================================
  async function getLeaderboard() {
    const sb = requireClient();
    if (!sb) {
      return { ok: false, error: 'Supabase client is not initialized.', entries: [] };
    }

    try {
      const { data, error } = await sb.rpc('get_leaderboard');
      if (error) {
        return { ok: false, error: error.message, entries: [] };
      }

      const raw = Array.isArray(data) ? data : [];
      const entries = raw.slice(0, 10).map((row, idx) => ({
        rank: idx + 1,
        username: String(row.username || row.display_name || 'Anonymous'),
        bestWpm: Math.round(Number(row.best_wpm ?? row.max_wpm ?? row.wpm ?? 0)),
        bestAccuracy: row.best_accuracy != null ? Number(row.best_accuracy) : (row.accuracy != null ? Number(row.accuracy) : null),
        testsCount: row.tests_count != null ? Number(row.tests_count) : (row.total_tests != null ? Number(row.total_tests) : null)
      }));

      return { ok: true, entries };
    } catch (err) {
      return { ok: false, error: err.message || String(err), entries: [] };
    }
  }

  /**
   * Quick connection check against public get_leaderboard() RPC.
   */
  async function testConnection() {
    const sb = requireClient();
    if (!sb) {
      return {
        ok: false,
        error: 'Supabase client is not initialized. Check js/supabase-client.js and reload.'
      };
    }

    try {
      const { data, error } = await sb.rpc('get_leaderboard');
      if (error) {
        return { ok: false, error: error.message };
      }
      return { ok: true, count: Array.isArray(data) ? data.length : 0, data };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  initClient();

  const api = {
    isConfigured,
    getClient: () => client,
    testConnection,
    validateUsername,
    isUsernameAvailable,
    ensureProfile,
    getSession,
    getCurrentProfile,
    onAuthStateChange,
    signUp,
    signIn,
    signOut,
    saveTypingTest,
    getUserHistory,
    deleteTypingTest,
    getLeaderboard,
    computeHistoryStats
  };

  window.KeyflowSupabase = api;
  window.KeyFlowSupabase = api;
})();
