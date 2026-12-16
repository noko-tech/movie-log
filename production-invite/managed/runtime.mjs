import { createManagedInvite } from './handler.mjs';
import { createStagingHttp as createInviteHttp } from './http.mjs';

const PROJECT = 'https://saxbjwyjwshpsiiamoes.supabase.co';
const SITE = 'https://noko-tech.github.io/movie-log/';
const ACTION = 'managed-invite';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeBackend(env, fetchImpl) {
  const serverKey = env.get('SUPABASE_SERVICE_ROLE_KEY');
  const publicKey = env.get('SUPABASE_ANON_KEY');
  const captchaSecret = env.get('MOVIE_LOG_PRODUCTION_MANAGED_INVITE_TURNSTILE_SECRET');
  if (env.get('SUPABASE_URL') !== PROJECT || !serverKey || !publicKey || !captchaSecret || publicKey === serverKey) return null;
  async function request(path, key, bearer, method, body) {
    const response = await fetchImpl(PROJECT + path, {
      method, headers: { apikey: key, Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      if ([400, 401, 403, 404, 409, 422].includes(response.status)) return null;
      throw Error('Invitation service unavailable');
    }
    return response.json();
  }
  const admin = (path, method, body) => request('/auth/v1/' + path, serverKey, serverKey, method, body);
  const rpc = (name, body) => request('/rest/v1/rpc/production_managed_invite_' + name, serverKey, serverKey, 'POST', body);
  const matches = (user, id, email) => user?.id === id && user.email?.trim().toLowerCase() === email;
  return {
    verifiedUser: bearer => request('/auth/v1/user', publicKey, bearer, 'GET'),
    setOwnPassword: (bearer, password) => request('/auth/v1/user', publicKey, bearer, 'PUT', {password}),
    completion: (id, step) => rpc('completion', {user_id:id, step}),
    async hash(value) {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
      return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
    },
    async verifyCaptcha(token) {
      const r = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', body: new URLSearchParams({secret:captchaSecret, response:token}),
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return false;
      const result = await r.json();
      return result.success === true && result.hostname === new URL(SITE).hostname && result.action === ACTION;
    },
    reserve: ({emailHash, codeHash}) => rpc('reserve', {e:emailHash, c:codeHash, captcha_ok:true}),
    advance: (id, before, after) => rpc('advance', {r:id, old_state:before, new_state:after}),
    async createUser({email, id}) {
      if (!UUID.test(id)) return {created:false};
      const user = await admin('admin/users', 'POST', {id,email,email_confirm:false});
      return {created: matches(user,id,email) && !user.email_confirmed_at};
    },
    async sendInvite({email}, id) {
      if (!UUID.test(id)) return {sent:false};
      const prior = await admin('admin/users/' + id, 'GET');
      if (!matches(prior,id,email) || prior.email_confirmed_at || prior.invited_at) return {sent:false};
      const user = await admin('invite?redirect_to=' + encodeURIComponent(SITE), 'POST', {email});
      return {sent: matches(user,id,email) && !user.email_confirmed_at && Boolean(user.invited_at)};
    },
  };
}

export function makeProductionHandler(env, fetchImpl = fetch) {
  const unavailable = request => {
    const headers = {'Cache-Control':'no-store', Vary:'Origin'};
    if (request.headers.get('origin') === new URL(SITE).origin) {
      headers['Access-Control-Allow-Origin'] = new URL(SITE).origin;
      headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'content-type, authorization';
      if (request.method === 'OPTIONS') return new Response(null,{status:204,headers});
    }
    return new Response('unavailable',{status:503,headers});
  };
  if (env.get('MOVIE_LOG_PRODUCTION_MANAGED_INVITE_ENABLED') !== 'true') return unavailable;
  const backend = makeBackend(env, fetchImpl);
  if (!backend) return unavailable;
  return createInviteHttp(createManagedInvite(backend), async (token, action, password) => {
    if (action === 'set-password') {
      const points = typeof password === 'string' ? [...password] : [];
      if (points.length < 12 || new TextEncoder().encode(password).length > 72 ||
          points.some(x => x.length === 1 && x.charCodeAt(0) >= 0xd800 && x.charCodeAt(0) <= 0xdfff)) return 'invalid';
    }
    try {
      const user = await backend.verifiedUser(token);
      if (!user?.email_confirmed_at || !UUID.test(user.id)) return 'invalid';
      if (action === 'check-completion') return await backend.completion(user.id,'check') === true ? 'verified' : 'invalid';
      if (await backend.completion(user.id,'claim') !== true) return 'invalid';
      const updated = await backend.setOwnPassword(token,password);
      return updated?.id === user.id && await backend.completion(user.id,'finish') === true ? 'done' : 'unknown';
    } catch {
      return 'unknown';
    }
  });
}
