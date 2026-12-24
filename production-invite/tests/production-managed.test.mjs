import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createProductionInvite } from '../managed/client.mjs';

const temporary = mkdtempSync(path.join(tmpdir(),'movie-log-production-function-'));
after(() => rmSync(temporary,{recursive:true,force:true}));
const bundle = path.join(temporary,'managed-invite');
execFileSync('python3',['-B',fileURLToPath(new URL('../managed/build-function.py', import.meta.url)),'--output',bundle]);
const { makeProductionHandler } = await import(pathToFileURL(path.join(bundle,'runtime.mjs')));
const project = 'https://saxbjwyjwshpsiiamoes.supabase.co';
const origin = 'https://noko-tech.github.io';
const id = '00000000-0000-4000-8000-000000000001';
const email = 'test@example.invalid';
const signup = {email,invite_code:'fixture-code-only-012345678901',captcha_token:'fixture'};
const environment = {
  SUPABASE_URL:project, SUPABASE_SERVICE_ROLE_KEY:'fixture-admin',SUPABASE_ANON_KEY:'fixture-public',
  MOVIE_LOG_PRODUCTION_MANAGED_INVITE_TURNSTILE_SECRET:'fixture-captcha',
  MOVIE_LOG_PRODUCTION_MANAGED_INVITE_ENABLED:'true',
};
const request = (data, token, headers = {}) => new Request(project+'/functions/v1/managed-invite',{
  method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(token ? {Authorization:'Bearer '+token} : {}),...headers},
  body:JSON.stringify(data),
});
function fixture(changes={}) {
  const calls=[];
  let state, claimed=false;
  let authUser;
  const mock = async (url, options) => {
    const u = new URL(url);
    calls.push([u.pathname,options.method]);
    const data = typeof options.body === 'string' ? JSON.parse(options.body) : {};
    if (u.hostname === 'challenges.cloudflare.com')
      return Response.json({success:changes.captcha!==false,hostname:changes.hostname??'noko-tech.github.io',action:changes.action??'managed-invite'});
    assert.equal(u.origin,project);
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      assert.equal(options.headers.Authorization,'Bearer fixture-admin');
      if (u.pathname.endsWith('_reserve')) {
        assert.deepEqual(Object.keys(data).sort(),['c','captcha_ok','e']);
        assert.match(data.c,/^[a-f0-9]{64}$/);
        if (state || changes.closed) return Response.json({status:'denied'});
        state='reserved';
        return Response.json({status:'reserved',id});
      }
      if (u.pathname.endsWith('_advance')) {
        assert.equal(data.r,id);
        if (state!==data.old_state) return Response.json(false);
        state=data.new_state;
        return Response.json(true);
      }
      if (u.pathname.endsWith('_completion')) {
        if (data.user_id!==id || changes.closed) return Response.json(false);
        const step=data.step;
        if (step==='check') return Response.json(!claimed);
        if (step==='claim') {if (claimed) return Response.json(false); claimed=true;}
        return Response.json(true);
      }
    }
    if (u.pathname==='/auth/v1/admin/users' && options.method==='POST') {
      assert.deepEqual(data,{id,email,email_confirm:false});
      authUser={id,email,email_confirmed_at:null};
      if (changes.loseCreate) throw Error('synthetic lost response');
      return Response.json(authUser);
    }
    if (u.pathname==='/auth/v1/admin/users/'+id) return Response.json(authUser);
    if (u.pathname==='/auth/v1/invite') {
      assert.deepEqual(data,{email});
      assert.equal(u.searchParams.get('redirect_to'),origin+'/movie-log/');
      authUser.invited_at='fixture';
      if (changes.loseSend) throw Error('synthetic lost response');
      return Response.json(authUser);
    }
    if (u.pathname==='/auth/v1/user') {
      assert.equal(options.headers.apikey,'fixture-public');
      assert.equal(options.headers.Authorization,'Bearer verified-fixture');
      if (options.method==='PUT') {
        assert.deepEqual(Object.keys(data),['password']);
        if (changes.losePassword) throw Error('synthetic lost response');
      }
      return Response.json({id:changes.otherUser?'00000000-0000-4000-8000-000000000002':id,email_confirmed_at:changes.unconfirmed?null:'fixture'});
    }
    assert.fail('Unexpected mocked route');
  };
  return { handler:makeProductionHandler(new Map(Object.entries({...environment,...changes.env})),mock),calls,state:()=>state };
}

test('production fails closed without its flag or exact project and only allows its origin',async()=>{
  for (const env of [
    {MOVIE_LOG_PRODUCTION_MANAGED_INVITE_ENABLED:'false'},
    {SUPABASE_URL:'https://ghyzmaggkjppxjahkuvj.supabase.co'},
    {SUPABASE_ANON_KEY:'fixture-admin'},
  ]) {
    const f=fixture({env});
    const blocked = await f.handler(request(signup));
    assert.equal(blocked.status,503);
    assert.equal(await blocked.text(),'unavailable');
    assert.equal(blocked.headers.get('Access-Control-Allow-Origin'),origin);
    assert.equal((await f.handler(new Request(project,{method:'OPTIONS',headers:{Origin:origin}}))).status,204);
    assert.equal(f.calls.length,0);
  }
  const f=fixture();
  assert.equal((await f.handler(request(signup,null,{Origin:'https://other.invalid'}))).status,403);
  assert.equal((await f.handler(request({...signup,password:'forbidden fixture'}))).status,400);
  assert.equal(f.calls.length,0);
});
test('Siteverify mismatch and closed database never call Auth',async()=>{
  for (const changes of [{captcha:false},{hostname:'other.invalid'},{action:'wrong'},{closed:true}]) {
    const f=fixture(changes);
    assert.equal((await f.handler(request(signup))).status,202);
    assert.ok(f.calls.every(([label]) => !label.startsWith('/auth/')));
  }
});
test('one user and mail on concurrent submissions; response has no registration ticket',async()=>{
  const f=fixture();
  const results=await Promise.all([f.handler(request(signup)),f.handler(request(signup))]);
  for (const response of results) assert.deepEqual(await response.json(),{status:'check-email-if-eligible'});
  assert.equal(f.state(),'sent');
  assert.equal(f.calls.filter(([where, method])=>where==='/auth/v1/admin/users'&&method==='POST').length,1);
  assert.equal(f.calls.filter(([where])=>where==='/auth/v1/invite').length,1);
});
test('creation and mail response loss are held with no replay',async()=>{
  for (const [change, state, sends] of [['loseCreate','creating',0],['loseSend','sending',1]]) {
    const f=fixture({[change]:true});
    for(let i=0;i<2;i++) assert.equal((await f.handler(request(signup))).status,202);
    assert.equal(f.state(),state);
    assert.equal(f.calls.filter(([where])=>where==='/auth/v1/admin/users').length,1);
    assert.equal(f.calls.filter(([where])=>where==='/auth/v1/invite').length,sends);
  }
});
test('only a server-verified reservation owner can complete, at most once',async()=>{
  const set={action:'set-password',password:'synthetic-only-password'};
  for (const changes of [{unconfirmed:true},{otherUser:true},{closed:true}]) {
    const f=fixture(changes);
    assert.equal((await f.handler(request(set,'verified-fixture'))).status,403);
    assert.equal(f.calls.filter(([,method])=>method==='PUT').length,0);
  }
  const f=fixture();
  assert.equal((await f.handler(request({...set,user_id:id},'verified-fixture'))).status,400);
  assert.equal((await f.handler(request(set))).status,403);
  for (const password of ['a'.repeat(11),'🧪'.repeat(19),'a'.repeat(12)+'\ud800'])
    assert.equal((await f.handler(request({...set,password},'verified-fixture'))).status,403);
  const check=await f.handler(request({action:'check-completion'},'verified-fixture'));
  assert.deepEqual(await check.json(),{status:'verified'});
  const results=await Promise.all([f.handler(request(set,'verified-fixture')),f.handler(request(set,'verified-fixture'))]);
  assert.deepEqual(results.map(x=>x.status).sort(),[200,403]);
  assert.equal(f.calls.filter(([,method])=>method==='PUT').length,1);
});
test('uncertain password update holds completion with no retry',async()=>{
  const f=fixture({losePassword:true});
  const set={action:'set-password',password:'synthetic-only-password'};
  assert.equal((await f.handler(request(set,'verified-fixture'))).status,503);
  assert.equal((await f.handler(request(set,'verified-fixture'))).status,403);
  assert.equal(f.calls.filter(([,method])=>method==='PUT').length,1);
});
test('production browser adapter sends no password and holds uncertain results',async()=>{
  let calls=0;
  const setup={projectUrl:project,locationOrigin:origin,getCaptchaToken:()=>signup.captcha_token,fetchImpl:async(url,options)=>{
    calls++;
    assert.equal(url,project+'/functions/v1/managed-invite');
    assert.deepEqual(JSON.parse(options.body),signup);
    throw Error('synthetic network loss');
  }};
  assert.throws(()=>createProductionInvite({...setup,projectUrl:'https://fixture.invalid'}));
  const send=createProductionInvite(setup);
  assert.equal((await send({email,inviteCode:signup.invite_code})).status,'unknown');
  assert.equal((await send({email,inviteCode:signup.invite_code})).status,'unknown');
  assert.equal(calls,1);
});

test('production browser adapter works without static abort helpers or a controller', async () => {
  const original = globalThis.AbortController;
  const { any, timeout } = AbortSignal;
  try {
    AbortSignal.any = AbortSignal.timeout = undefined;
    for (const supported of [true, false]) {
      globalThis.AbortController = supported ? original : undefined;
      let calls = 0;
      const send = createProductionInvite({
        projectUrl: project, locationOrigin: origin, getCaptchaToken: () => signup.captcha_token,
        fetchImpl: async (_, options) => {
          calls++;
          assert.equal(Boolean(options.signal), supported);
          return {status:202};
        },
      });
      assert.equal((await send({email, inviteCode:signup.invite_code, signal:new original().signal})).status,
        'check-email-if-eligible');
      assert.equal(calls, 1);
    }
  } finally {
    globalThis.AbortController = original;
    Object.assign(AbortSignal, {any, timeout});
  }
});

test('production browser adapter bounds the response body and never retries an uncertain submit', async () => {
  const original = globalThis.AbortController;
  let calls = 0;
  let finishBody;
  try {
    globalThis.AbortController = undefined;
    const send = createProductionInvite({
      projectUrl: project, locationOrigin: origin, getCaptchaToken: () => signup.captcha_token, timeoutMs: 25,
      fetchImpl: async () => {
        calls++;
        return {status:503, text:() => new Promise(resolve => { finishBody = resolve; })};
      },
    });
    const input = {email, inviteCode:signup.invite_code};
    const pending = send(input);
    assert.equal((await send(input)).status, 'unknown');
    assert.equal((await pending).status, 'unknown');
    finishBody('unavailable');
    assert.equal((await send(input)).status, 'unknown');
    assert.equal(calls, 1);
  } finally {
    globalThis.AbortController = original;
  }
});

test('production browser adapter forwards a cancellation and holds the outcome', async () => {
  const parent = new AbortController();
  let calls = 0, requestSignal;
  const send = createProductionInvite({
    projectUrl: project, locationOrigin: origin, getCaptchaToken: () => signup.captcha_token,
    fetchImpl: (_, options) => {
      calls++;
      requestSignal = options.signal;
      parent.abort();
      return new Promise(() => {});
    },
  });
  const input = {email, inviteCode:signup.invite_code};
  assert.equal((await send({...input, signal:parent.signal})).status, 'unknown');
  assert.equal(requestSignal.aborted, true);
  assert.equal((await send(input)).status, 'unknown');
  assert.equal(calls, 1);
});
