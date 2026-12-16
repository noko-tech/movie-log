import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecovery } from '../client/recovery.mjs';
import { passwordIssue } from '../client/signup.mjs';
const email='test@example.invalid';
const user={id:'mock-id',email,email_confirmed_at:'2026-01-01'};
function fixture(overrides={}) {
  let updates=0, verifyCalls=0, input, options;
  const auth={resetPasswordForEmail:async()=>({error:null}),verifyOtp:async value=>{verifyCalls++;input=value;return {data:{session:{user}},error:null}},
    getUser:async()=>({data:{user}}),updateUser:async()=>{updates++;return {error:null}},signOut:async()=>({}),...overrides};
  const recovery=createRecovery({passwordIssue,authFactory:(_,o)=>{options=o;return auth}});
  return {recovery, get updates(){return updates},get verifyCalls(){return verifyCalls},get input(){return input},get options(){return options}};
}
test('valid recovery OTP is verified by Supabase before update',async()=>{const f=fixture();assert.equal(await f.recovery.verify(email,'123456'),'ready');assert.deepEqual(f.input,{email,token:'123456',type:'recovery'});assert.equal(await f.recovery.update('synthetic-password-123','synthetic-password-123'),'updated');assert.equal(f.updates,1);assert.equal(await f.recovery.update('synthetic-password-123','synthetic-password-123'),'unavailable')});
test('invalid codes and unverified sessions fail closed',async()=>{const f=fixture();assert.equal(await f.recovery.verify(email,'recovery'),'invalid');assert.equal(f.verifyCalls,0);assert.equal(await f.recovery.update('synthetic-password-123','synthetic-password-123'),'unavailable')});
test('expired or replayed OTP response and different or unconfirmed user fail closed',async()=>{for(const override of [{verifyOtp:async()=>({error:{message:'expired'}})},{getUser:async()=>({data:{user:{...user,email:'other@example.invalid'}}})},{getUser:async()=>({data:{user:{...user,email_confirmed_at:null}}})},{getUser:async()=>({data:{user:{...user,id:'other'}}})}]){const f=fixture(override);assert.equal(await f.recovery.verify(email,'123456'),'invalid');assert.equal(f.updates,0)}});
test('password limits, duplicate action and cancel',async()=>{const f=fixture();assert.equal(await f.recovery.verify(email,'123456'),'ready');assert.equal(await f.recovery.update('short','short'),'invalid');await f.recovery.cancel();assert.equal(await f.recovery.update('synthetic-password-123','synthetic-password-123'),'unavailable')});
test('request is independent from signup and does not expose auth errors',async()=>{const f=fixture({resetPasswordForEmail:async()=>{throw Error('offline')}});assert.equal(await f.recovery.request(email),'check-email');assert.equal(await f.recovery.request(email),'wait');assert.equal(f.options.detectSessionInUrl,false)});
test('normal login storage is separate from recovery storage',async()=>{const f=fixture();await f.recovery.verify(email,'123456');assert.equal(f.options.storageKey,'movie-log-password-recovery-memory');assert.equal(f.options.storage.getItem('normal-auth'),null)});
test('late verify after cancellation is rejected',async()=>{let finish;const f=fixture({verifyOtp:()=>new Promise(resolve=>{finish=resolve})});const pending=f.recovery.verify(email,'123456');await f.recovery.cancel();finish({data:{session:{user}}});assert.equal(await pending,'invalid')});
test('server rejects a code after first use and a new instance has no recovery session',async()=>{
  let used=false;const auth={verifyOtp:async()=>used?{error:{message:'expired'}}:(used=true,{data:{session:{user}}}),getUser:async()=>({data:{user}}),updateUser:async()=>({}),signOut:async()=>({})};
  const first=fixture(auth);assert.equal(await first.recovery.verify(email,'123456'),'ready');assert.equal(await first.recovery.update('synthetic-password-123','synthetic-password-123'),'updated');
  const reloaded=fixture(auth);assert.equal(await reloaded.recovery.update('synthetic-password-123','synthetic-password-123'),'unavailable');assert.equal(await reloaded.recovery.verify(email,'123456'),'invalid');
});
test('duplicate verification cannot send two requests',async()=>{
  let finish;let calls=0;const f=fixture({verifyOtp:()=>{calls++;return new Promise(resolve=>{finish=resolve})}});
  const first=f.recovery.verify(email,'123456');assert.equal(await f.recovery.verify(email,'123456'),'unavailable');finish({data:{session:{user}}});assert.equal(await first,'ready');assert.equal(calls,1);
});
