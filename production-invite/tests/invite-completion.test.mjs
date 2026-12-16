import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInviteCompletion } from '../staging-managed/invite-completion.mjs';

const password='synthetic-pass-123';
const endpoint='https://example.invalid/functions/v1/managed-invite';
function fixture(send) {
  const calls=[];
  const client=createInviteCompletion(endpoint,async (url,options)=>{
    const payload=JSON.parse(options.body);
    calls.push(payload.action);
    assert.equal(url,endpoint);
    assert.equal(options.headers.Authorization,'Bearer synthetic-bearer');
    assert.equal(options.credentials,'omit');
    assert.deepEqual(payload,payload.action==='check-completion'
      ? {action:'check-completion'} : {action:'set-password',password});
    return send(payload.action);
  });
  return {client,calls};
}

test('requires server authorization before sending a password',async()=>{
  const {client,calls}=fixture(()=>Response.json({status:'invalid'},{status:403}));
  assert.equal((await client.setPassword(password,password)).status,'invalid');
  assert.equal((await client.verify('')).status,'invalid');
  assert.equal((await client.verify('synthetic-bearer')).status,'invalid');
  assert.equal((await client.setPassword(password,password)).status,'invalid');
  assert.deepEqual(calls,['check-completion']);
});

test('validates password inputs locally and submits only once',async()=>{
  const {client,calls}=fixture(action=>Response.json({status:action==='check-completion'?'verified':'done'}));
  assert.equal((await client.verify('synthetic-bearer')).status,'verified');
  for (const bad of ['short','日'.repeat(25),'a'.repeat(12)+'\ud800'])
    assert.equal((await client.setPassword(bad,bad)).status,'invalid');
  assert.equal((await client.setPassword(password,'different')).status,'invalid');
  assert.deepEqual((await Promise.all([client.setPassword(password,password),client.setPassword(password,password)]))
    .map(x=>x.status),['done','invalid']);
  assert.equal((await client.setPassword(password,password)).status,'invalid');
  assert.deepEqual(calls,['check-completion','set-password']);
});

test('denied or lost completion response never reopens submission',async()=>{
  for (const lost of [false,true]) {
    const {client,calls}=fixture(action=>{
      if (action==='check-completion') return Response.json({status:'verified'});
      if (lost) throw Error('fixture disconnected');
      return Response.json({status:'invalid'},{status:403});
    });
    await client.verify('synthetic-bearer');
    assert.equal((await client.setPassword(password,password)).status,lost?'unknown':'denied');
    assert.equal((await client.setPassword(password,password)).status,'invalid');
    assert.deepEqual(calls,['check-completion','set-password']);
  }
});
