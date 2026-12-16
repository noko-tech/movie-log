// The URL label routes the screen. Only the server can authorize completion.
export function createInviteCompletion(endpoint, fetchImpl=fetch) {
  let token='', busy=false, finished=false;
  const invalid=()=>({status:'invalid'});
  async function request(accessToken, payload, expected) {
    try {
      const response=await fetchImpl(endpoint,{
        method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+accessToken},
        body:JSON.stringify(payload), redirect:'error', credentials:'omit', signal:AbortSignal.timeout(32000),
      });
      if (response.status===403) return invalid();
      if (response.ok && (await response.json()).status===expected) return {status:expected};
    } catch {}
    return {status:'unknown'};
  }

  return {
    async verify(accessToken) {
      if (busy || finished || typeof accessToken!=='string' || !accessToken) return invalid();
      token='';busy=true;
      try {
        const result=await request(accessToken,{action:'check-completion'},'verified');
        if (result.status==='verified') token=accessToken;
        return result;
      } finally {busy=false;}
    },
    async setPassword(password,confirmation) {
      if (busy || finished || !token || typeof password!=='string' || password!==confirmation) return invalid();
      const points=[...password];
      if (points.length<12 || points.some(x=>x.length===1&&x.charCodeAt(0)>=0xd800&&x.charCodeAt(0)<=0xdfff) ||
          new TextEncoder().encode(password).byteLength>72) return invalid();

      busy=true;finished=true;
      try {
        const result=await request(token,{action:'set-password',password},'done');
        return result.status==='invalid' ? {status:'denied'} : result;
      } finally {busy=false;token='';password='';confirmation='';}
    },
  };
}

export async function mountInviteCompletion({ endpoint, accessToken, form, openLogin }) {
  const controller=createInviteCompletion(endpoint);
  const section=document.createElement('section');
  section.className='invite-notice';section.id='managedInviteCompletion';
  section.setAttribute('aria-label','パスワード設定');
  section.innerHTML='<h2>SET PASSWORD</h2><p id="managedInviteStatus" role="status">招待を確認しています…</p>'+
    '<form id="managedInvitePasswordForm" hidden><div class="auth-field"><label for="managedInvitePassword">新しいパスワード</label>'+
    '<div class="auth-input-wrap"><input id="managedInvitePassword" type="password" autocomplete="new-password" required></div></div>'+
    '<div class="auth-field"><label for="managedInvitePasswordConfirm">パスワード確認</label>'+
    '<div class="auth-input-wrap"><input id="managedInvitePasswordConfirm" type="password" autocomplete="new-password" required></div></div>'+
    '<button type="submit" class="auth-submit">パスワードを設定</button></form>'+
    '<button id="managedInviteLogin" type="button" hidden>ログイン画面を開く</button>';
  form.parentElement.insertBefore(section,form);form.hidden=true;
  document.getElementById('authLoading').hidden=true;
  document.documentElement.dataset.authState='guest';
  const status=section.querySelector('#managedInviteStatus'),passwordForm=section.querySelector('form');
  const password=section.querySelector('#managedInvitePassword'),confirm=section.querySelector('#managedInvitePasswordConfirm');
  const login=section.querySelector('#managedInviteLogin');
  login.addEventListener('click',openLogin);
  const check=await controller.verify(accessToken);
  accessToken='';
  if (check.status!=='verified') {
    status.textContent=check.status==='unknown'
      ? '招待の確認結果を取得できません。管理者にお問い合わせください。'
      : '招待を確認できません。管理者にお問い合わせください。';
    login.hidden=false;return;
  }
  status.textContent='新しいパスワードを設定してください。12文字以上・UTF-8で72バイト以内です。';
  passwordForm.hidden=false;
  passwordForm.addEventListener('submit',async event=>{
    event.preventDefault();const button=passwordForm.querySelector('button');
    if (button.disabled) return;button.disabled=true;
    const result=await controller.setPassword(password.value,confirm.value);
    password.value='';confirm.value='';
    if (result.status==='invalid') {
      status.textContent='入力または認証状態を確認してください。';button.disabled=false;return;
    }
    passwordForm.hidden=true;login.hidden=false;
    status.textContent=result.status==='done'
      ? '設定しました。ログイン画面からご利用ください。別のログイン状態がある場合は先に確認してください。'
      : result.status==='denied'
        ? '招待を確認できません。管理者にお問い合わせください。'
        : '設定結果を確認できません。自動再送せず管理者にお問い合わせください。';
  });
}
