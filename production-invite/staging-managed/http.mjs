// LOCAL STAGING CANDIDATE. Not a deployed Edge Function entry point.
const ORIGIN = 'https://movie-log-staging-noko.pages.dev';
export function createStagingHttp(submit, complete) {
  return async request => {
    const headers = {'Content-Type':'application/json','Cache-Control':'no-store',
      'Access-Control-Allow-Origin':ORIGIN,'Vary':'Origin',
      'Access-Control-Allow-Headers':'content-type, apikey, authorization','Access-Control-Allow-Methods':'POST, OPTIONS'};
    const reply = (status, body) => new Response(JSON.stringify(body), {status,headers});
    if (request.headers.get('origin') !== ORIGIN) return reply(403,{error:'unavailable'});
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers});
    if (request.method !== 'POST' || !request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
      return reply(400,{error:'unavailable'});
    try {
      if (!request.body) return reply(400,{error:'unavailable'});
      const reader=request.body.getReader(); const chunks=[]; let size=0;
      while (true) {
        const part=await reader.read(); if (part.done) break;
        size+=part.value.byteLength;
        if (size>4096) { await reader.cancel(); return reply(400,{error:'unavailable'}); }
        chunks.push(part.value);
      }
      const bytes=new Uint8Array(size); let at=0;
      for (const c of chunks) {bytes.set(c,at);at+=c.byteLength;}
      const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      if (!input || Array.isArray(input) || typeof input !== 'object') return reply(400,{error:'unavailable'});
      const fields = Object.keys(input).sort().join(',');
      if (fields === 'captcha_token,email,invite_code') {
        await submit({ email:input.email, inviteCode:input.invite_code, captchaToken:input.captcha_token });
        return reply(202,{status:'check-email-if-eligible'});
      }
      if ((fields === 'action' && input.action === 'check-completion') ||
          (fields === 'action,password' && input.action === 'set-password')) {
        const authorization = request.headers.get('authorization') || '';
        const bearer = authorization.length <= 8192 && /^Bearer ([A-Za-z0-9._-]+)$/i.exec(authorization);
        if (!bearer) return reply(403,{status:'invalid'});
        const status = await complete(bearer[1], input.action, input.password);
        if (status === 'invalid') return reply(403,{status});
        if (status === 'verified' || status === 'done') return reply(200,{status});
        return reply(503,{status:'unknown'});
      }
      return reply(400,{error:'unavailable'});
    } catch {
      return reply(503,{status:'unknown'});
    }
  };
}
