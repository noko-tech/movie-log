const PROJECT = 'https://saxbjwyjwshpsiiamoes.supabase.co';
const SITE = 'https://noko-tech.github.io/movie-log/';
const validEmail = value => value.length >= 3 && value.length <= 254 && /^[^@\s\x00-\x1f\x7f]+@[^@\s\x00-\x1f\x7f]+\.[^@\s\x00-\x1f\x7f]+$/.test(value);

export function passwordIssue(value) {
  const message = 'パスワードは12文字以上・UTF-8で72バイト以内にしてください。日本語や絵文字は1文字が複数バイトになります。';
  if (typeof value !== 'string' || value.length > 72) return message;
  const characters = [...value];
  if (characters.some(character => character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdfff))
    return 'パスワードに使用できない文字が含まれています。入力し直してください。';
  return characters.length < 12 || new TextEncoder().encode(value).byteLength > 72 ? message : '';
}

// Production candidate; not wired into the production renderer yet.
// No code/ticket/password is written to browser storage.
// Integration must construct this Auth client with persistSession:false and must
// preserve the existing logout guard.
export function createSignup({ projectUrl, siteUrl, locationOrigin, authFactory, getCaptchaToken, fetchImpl = fetch, timeoutMs = 12000 }) {
  if (projectUrl !== PROJECT || siteUrl !== SITE || locationOrigin !== new URL(SITE).origin) throw Error('Production target mismatch');
  const auth = authFactory(PROJECT, { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });
  let busy = false;
  return async function signup({ email, password, inviteCode, signal }) {
    if (busy) return { status: 'busy' };
    email = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!validEmail(email) || passwordIssue(password) ||
      typeof inviteCode !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(inviteCode)) return { status: 'invalid' };
    if (signal?.aborted) return { status: 'cancelled' };
    busy = true;
    const controller = new AbortController();
    let timer;
    let cancelled = false;
    let authStarted = false;
    let cancel;
    const onAbort = () => { cancelled = true; controller.abort(); cancel({ status: authStarted ? 'unknown' : 'cancelled' }); };
    const interrupted = new Promise(resolve => { cancel = resolve; });
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { cancelled = true; controller.abort(); cancel({ status: 'unknown' }); }, timeoutMs);
    const work = async () => {
      const captcha = await getCaptchaToken();
      if (cancelled) return { status: 'cancelled' };
      const response = await fetchImpl(PROJECT + '/functions/v1/signup-ticket', {
        method: 'POST', signal: controller.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, invite_code: inviteCode, captcha_token: captcha }),
      });
      if (!response.ok) return { status: 'denied' };
      const result = await response.json();
      if (cancelled || typeof result.ticket !== 'string' || !/^[0-9a-f]{64}$/.test(result.ticket)) return { status: 'denied' };
      authStarted = true;
      const { error, data } = await auth.signUp({ email, password, options: {
        emailRedirectTo: SITE, data: { registration_ticket: result.ticket },
      } });
      if (cancelled) return { status: 'unknown' };
      if (error) return { status: 'unknown' }; // Mail transport may fail after creation. Never auto-retry.
      // Confirm-email ON must produce no session. Never adopt an unexpected session.
      if (data?.session) {
        await auth.signOut?.({ scope: 'local' }).catch(() => {});
        return { status: 'configuration-error' };
      }
      if (!data || data.session !== null) return { status: 'unknown' };
      return { status: 'confirmation-requested' }; // Does NOT claim email delivery.
    };
    try { return await Promise.race([work(), interrupted]); }
    catch { return { status: authStarted ? 'unknown' : 'failed' }; }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // The Auth request cannot always be cancelled: keep this instance locked
      // after uncertain outcomes. Reconciliation, not automatic re-send, is needed.
      if (!authStarted && !cancelled) busy = false;
      password = ''; inviteCode = '';
    }
  };
}
