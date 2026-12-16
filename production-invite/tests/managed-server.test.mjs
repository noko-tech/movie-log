import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManagedInvite } from '../server-managed/handler.mjs';
const input = { email: 'fixture@example.invalid', inviteCode: 'fixture_code_123456789012345', captchaToken: 'fixture' };
function setup() {
  const calls = [];
  const deps = {
    verifyCaptcha: async () => true,
    hash: async x => 'hash:' + x,
    reserve: async () => ({ status: 'reserved', id: 'mock-id' }),
    advance: async (_id, from, to) => { calls.push(from + '>' + to); return true; },
    createUser: async arg => { calls.push(['create', arg]); return { created: true }; },
    sendInvite: async arg => { calls.push(['invite', arg]); return { sent: true }; },
  };
  return { deps, calls };
}
test('invalid captcha or reservation never invokes admin', async () => {
  const a = setup(); a.deps.verifyCaptcha = async () => false;
  assert.equal((await createManagedInvite(a.deps)(input)).status, 'check-email-if-eligible');
  assert.equal(a.calls.length, 0);
  const b = setup(); b.deps.reserve = async () => ({ status: 'denied' });
  assert.equal((await createManagedInvite(b.deps)(input)).status, 'check-email-if-eligible');
  assert.equal(b.calls.length, 0);
});
test('records state before each admin operation and passes only email', async () => {
  const { deps, calls } = setup();
  assert.equal((await createManagedInvite(deps)(input)).status, 'check-email-if-eligible');
  assert.deepEqual(calls, ['reserved>creating', ['create', { email: input.email, id: 'mock-id' }],
    'creating>created', 'created>sending', ['invite', { email: input.email }], 'sending>sent']);
});
test('failed or lost create never retries or invites', async () => {
  for (const mode of ['failure', 'throw']) {
    const { deps, calls } = setup(); let count = 0;
    deps.createUser = async () => { count++; if (mode === 'throw') throw Error('synthetic'); return { created: false }; };
    assert.equal((await createManagedInvite(deps)(input)).status, 'check-email-if-eligible');
    assert.equal(count, 1); assert.ok(!calls.some(x => Array.isArray(x) && x[0] === 'invite'));
  }
});
test('lost state transition must stop before side effect', async () => {
  const { deps, calls } = setup(); deps.advance = async () => false;
  assert.equal((await createManagedInvite(deps)(input)).status, 'check-email-if-eligible');
  assert.equal(calls.length, 0);
});
