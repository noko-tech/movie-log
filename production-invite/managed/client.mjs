import { withInviteDeadline } from '../staging-managed/invite-completion.mjs';

export function createProductionInvite({projectUrl, locationOrigin, getCaptchaToken, fetchImpl = fetch, timeoutMs = 32000}) {
  const project = 'https://saxbjwyjwshpsiiamoes.supabase.co';
  if (projectUrl !== project || locationOrigin !== 'https://noko-tech.github.io') throw Error('Production target mismatch');
  let busy = false;
  let held = false;
  return async ({email, inviteCode, signal}) => {
    if (busy || held) return {status:'unknown'};
    if (typeof email !== 'string' || typeof inviteCode !== 'string') return {status:'invalid'};
    email = email.trim().toLowerCase();
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        !/^[A-Za-z0-9_-]{22,64}$/.test(inviteCode)) return {status:'invalid'};
    busy = true;
    try {
      const token = await getCaptchaToken();
      if (!token || signal?.aborted) return {status:'invalid'};
      const result = await withInviteDeadline(async requestSignal => {
        const response = await fetchImpl(project + '/functions/v1/managed-invite', {
          method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({email, invite_code:inviteCode, captcha_token:token}),
          signal:requestSignal, redirect:'error', credentials:'omit',
        });
        if (response.status === 202) return {status:'check-email-if-eligible'};
        if (response.status === 503 && (await response.text()).trim() === 'unavailable') return {status:'unavailable'};
        return {status:'unknown'};
      }, timeoutMs, signal);
      held = result.status === 'unknown';
      return result;
    } catch {
      held = true;
      return {status:'unknown'};
    } finally { busy = false; inviteCode = ''; }
  };
}
