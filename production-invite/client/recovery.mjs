// Candidate: Supabase verifies a recovery OTP in a client whose sessions stay in memory.
const SITE = 'https://noko-tech.github.io/movie-log/';
const PROJECT = 'https://saxbjwyjwshpsiiamoes.supabase.co';
const validEmail = value => value.length >= 3 && value.length <= 254 && /^[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+\.[^@\s\x00-\x1f\x7f]+$/.test(value);

export function createRecovery({ authFactory, passwordIssue, now = Date.now, fetchImpl = globalThis.fetch, timeoutMs = 12000 }) {
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: key => memory.delete(key) };
  let auth;
  let busy = false;
  let ready = false;
  let generation = 0;
  let lastRequest = -Infinity;
  async function boundedFetch(input, options = {}) {
    const controller = new AbortController();
    const parent = options.signal || (typeof input === 'object' ? input.signal : null);
    const abort = () => controller.abort();
    parent?.addEventListener('abort', abort, { once: true });
    if (parent?.aborted) controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    try {
      const response = await fetchImpl(input, { ...options, signal: controller.signal });
      const body = [204, 205, 304].includes(response.status) ? null : await response.arrayBuffer();
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    } finally { clearTimeout(timer); parent?.removeEventListener('abort', abort); }
  }
  const client = () => auth ||= authFactory(PROJECT, { storageKey: 'movie-log-password-recovery-memory', storage,
    persistSession: true, detectSessionInUrl: false, autoRefreshToken: false }, boundedFetch);
  async function cancel() {
    generation++; ready = false;
    if (auth) await auth.signOut({ scope: 'local' }).catch(() => {});
    memory.clear();
  }
  return {
    async request(address) {
      const email = typeof address === 'string' ? address.trim().toLowerCase() : '';
      if (!validEmail(email)) return 'invalid';
      if (busy || now() - lastRequest < 60000) return 'wait';
      busy = true; lastRequest = now();
      try { await cancel(); await client().resetPasswordForEmail(email, { redirectTo: SITE }); } catch {}
      finally { busy = false; }
      return 'check-email';
    },
    async verify(address, code) {
      const email = typeof address === 'string' ? address.trim().toLowerCase() : '';
      if (!validEmail(email) || typeof code !== 'string' || !/^[0-9]{6,10}$/.test(code)) return 'invalid';
      if (busy || ready) return 'unavailable';
      busy = true;
      try {
        const id = generation;
        const { data, error } = await client().verifyOtp({ email, token: code, type: 'recovery' });
        if (error || id !== generation || !data?.session?.user?.id) throw Error('Recovery verification failed');
        const verified = await client().getUser();
        const user = verified.data?.user;
        if (verified.error || id !== generation || user?.id !== data.session.user.id || !user.email_confirmed_at ||
            typeof user.email !== 'string' || user.email.trim().toLowerCase() !== email) throw Error('Recovery identity mismatch');
        ready = true;
        return 'ready';
      } catch { await cancel(); return 'invalid'; }
      finally { busy = false; }
    },
    async update(password, confirmation) {
      if (!ready || busy) return 'unavailable';
      if (passwordIssue(password) || password !== confirmation) return 'invalid';
      busy = true; ready = false;
      const id = generation;
      try {
        const { error } = await client().updateUser({ password });
        return error || id !== generation ? 'unknown' : 'updated';
      } catch { return 'unknown'; }
      finally { await cancel(); busy = false; }
    },
    cancel,
  };
}
