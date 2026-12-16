// Mounted only by a reviewed production renderer using an isolated recovery client.
export function mountRecoveryUI({ container, recovery, onBack }) {
  container.innerHTML = `
    <section id="passwordRecovery" aria-labelledby="passwordRecoveryTitle">
      <h2 id="passwordRecoveryTitle">パスワード再設定</h2>
      <p id="passwordRecoveryHelp">登録したメールアドレスを入力してください。</p>
      <form id="passwordRecoveryRequest" novalidate>
        <label for="passwordRecoveryEmail">メールアドレス</label>
        <input id="passwordRecoveryEmail" type="email" autocomplete="email" required>
        <button type="submit">再設定メールを要求</button>
      </form>
      <button id="passwordRecoveryHaveCode" type="button">確認コードをお持ちの方</button>
      <form id="passwordRecoveryVerify" hidden novalidate>
        <label for="passwordRecoveryVerifyEmail">メールアドレス</label>
        <input id="passwordRecoveryVerifyEmail" type="email" autocomplete="email" required>
        <label for="passwordRecoveryCode">メールに届いた確認コード</label>
        <input id="passwordRecoveryCode" inputmode="numeric" autocomplete="one-time-code" required>
        <button type="submit">コードを確認</button>
      </form>
      <form id="passwordRecoveryUpdate" hidden novalidate>
        <label for="passwordRecoveryNew">新しいパスワード</label>
        <input id="passwordRecoveryNew" type="password" autocomplete="new-password" required>
        <label for="passwordRecoveryConfirm">新しいパスワードの確認</label>
        <input id="passwordRecoveryConfirm" type="password" autocomplete="new-password" required>
        <p>12文字以上・UTF-8で72バイト以内</p>
        <button type="submit">パスワードを変更</button>
      </form>
      <p id="passwordRecoveryMessage" role="status" aria-live="polite"></p>
      <button id="passwordRecoveryBack" type="button">ログインへ戻る</button>
    </section>`;
  const find = id => container.querySelector('#' + id);
  const request = find('passwordRecoveryRequest');
  const update = find('passwordRecoveryUpdate');
  const verify = find('passwordRecoveryVerify');
  const verifyEmail = find('passwordRecoveryVerifyEmail');
  const code = find('passwordRecoveryCode');
  const email = find('passwordRecoveryEmail');
  const password = find('passwordRecoveryNew');
  const confirmation = find('passwordRecoveryConfirm');
  const message = find('passwordRecoveryMessage');
  const haveCode = find('passwordRecoveryHaveCode');
  const help = find('passwordRecoveryHelp');
  let busy = false;
  let generation = 0;
  function pending(value) {
    busy = value;
    for (const button of container.querySelectorAll('form button')) button.disabled = value;
  }
  function clear() { password.value = ''; confirmation.value = ''; code.value = ''; }
  request.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const id = ++generation;
    pending(true);
    try {
      const result = await recovery.request(email.value);
      if (id !== generation) return;
      message.textContent = result === 'invalid' ? 'メールアドレスを確認してください。' : result === 'wait' ?
        'しばらく待ってからお試しください。' :
        '該当するアカウントがある場合、再設定コードが送信されることがあります。メールをご確認ください。';
      if (result === 'check-email') { request.hidden = true; haveCode.hidden = true; verify.hidden = false; verifyEmail.value = email.value; }
    } catch { if (id === generation) message.textContent = '処理を確認できませんでした。時間をおいてお試しください。'; }
    finally { if (id === generation) pending(false); }
  });
  haveCode.addEventListener('click', () => { request.hidden = true; haveCode.hidden = true; verify.hidden = false; help.textContent = 'メールアドレスと確認コードを入力してください。'; verifyEmail.focus(); });
  verify.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const id = ++generation;
    pending(true);
    try {
      const result = await recovery.verify(verifyEmail.value, code.value);
      if (id !== generation) return;
      code.value = '';
      if (result === 'ready') {
        verify.hidden = true; update.hidden = false;
        help.textContent = '新しいパスワードを入力してください。';
        message.textContent = ''; password.focus();
      } else message.textContent = 'コードを確認できません。期限・入力内容をご確認ください。';
    } catch { code.value = ''; message.textContent = 'コードを確認できません。時間をおいてお試しください。'; }
    finally { if (id === generation) pending(false); }
  });
  update.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const id = ++generation;
    pending(true);
    try {
      const result = await recovery.update(password.value, confirmation.value);
      if (id !== generation) return;
      if (result === 'invalid') message.textContent = 'パスワードの条件と確認欄を確認してください。';
      else if (result === 'updated') {
        clear(); update.hidden = true;
        help.textContent = 'パスワードを変更しました。ログイン画面へ戻ってください。';
        message.textContent = '';
      } else {
        clear(); update.hidden = true;
        help.textContent = '変更結果を確認できません。新しいパスワードでログインをお試しください。';
        message.textContent = '';
      }
    } catch { clear(); update.hidden = true; message.textContent = '変更結果を確認できません。ログイン画面へ戻ってください。'; }
    finally { if (id === generation) pending(false); }
  });
  find('passwordRecoveryBack').addEventListener('click', async () => {
    const button = find('passwordRecoveryBack');
    if (button.disabled) return;
    button.disabled = true; generation++; clear(); pending(true);
    try { await recovery.cancel(); onBack(); }
    finally { button.disabled = false; pending(false); }
  });
  return {
    openVerification() { request.hidden = true; haveCode.hidden = true; verify.hidden = false; help.textContent = 'メールアドレスと確認コードを入力してください。'; },
    async cancel() { generation++; clear(); pending(false); await recovery.cancel(); },
  };
}
