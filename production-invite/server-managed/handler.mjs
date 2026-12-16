// LOCAL CANDIDATE ONLY. Not wired to a deployed function.
// Dependencies must be server-side adapters; no secret reaches the client.
export function createManagedInvite({ verifyCaptcha, reserve, advance, createUser, sendInvite, hash }) {
  const deny = () => ({ status: 'check-email-if-eligible' });
  return async function submit({ email, inviteCode, captchaToken } = {}) {
    if (typeof email !== 'string' || typeof inviteCode !== 'string' || typeof captchaToken !== 'string') return deny();
    email = email.trim().toLowerCase();
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        !/^[A-Za-z0-9_-]{22,64}$/.test(inviteCode) || captchaToken.length < 1 || captchaToken.length > 2048) return deny();
    let id;
    try {
      if (!await verifyCaptcha(captchaToken)) return deny();
      const result = await reserve({ emailHash: await hash(email), codeHash: await hash(inviteCode) });
      if (result?.status !== 'reserved' || typeof result.id !== 'string') return deny();
      id = result.id;
      if (!await advance(id, 'reserved', 'creating')) return deny();
      // No password or proof is sent to Auth. Existing-email errors are never
      // handled by updating the account or automatically resending invitations.
      const created = await createUser({ email, id });
      if (!created?.created) {
        await advance(id, 'creating', 'unknown_create').catch(() => {});
        return deny();
      }
      if (!await advance(id, 'creating', 'created')) return deny();
      if (!await advance(id, 'created', 'sending')) return deny();
      const sent = await sendInvite({ email }, id);
      if (!sent?.sent) {
        await advance(id, 'sending', 'unknown_send').catch(() => {});
        return deny();
      }
      if (!await advance(id, 'sending', 'sent')) return deny();
      return { status: 'check-email-if-eligible' };
    } catch {
      // A call may have succeeded before its response was lost. Preserve the
      // last durable state; an operator must investigate, never auto-retry.
      return deny();
    } finally {
      inviteCode = ''; captchaToken = '';
    }
  };
}
