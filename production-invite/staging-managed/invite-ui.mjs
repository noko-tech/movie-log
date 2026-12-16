// Mounted only by the opt-in STAGING builder, inside the existing Auth scope.
export function mountInviteUI({ form, email, password, confirmPassword, setBusy, showMessage,
  setMode, createStagingInvite, siteKey, projectUrl, siteUrl }) {
  const code = document.getElementById('authInviteCode');
  const field = document.getElementById('authInviteField');
  const captchaField = document.getElementById('authInviteCaptchaField');
  const captchaBox = document.getElementById('authInviteCaptcha');
  const captchaStatus = document.getElementById('authInviteCaptchaStatus');
  const cancel = document.getElementById('authInviteCancel');
  const notice = document.getElementById('authInviteNotice');
  const noticeTitle = document.getElementById('authInviteNoticeTitle');
  const noticeText = document.getElementById('authInviteNoticeText');
  let token = '';
  let widget = null;
  let widgetEpoch = 0;
  let controller = null;
  let generation = 0;
  let pending = false;
  let mode = false;
  let locked = false;
  let signup = null;
  let programReady = null;
  const messages = {
    denied: '招待情報を確認できませんでした。コードの誤り・期限切れ・利用上限などの可能性があります。コードを共有した方にご確認ください。',
    failed: '通信を完了できませんでした。通信環境を確認し、自動操作の確認をやり直してください。',
    invalid: '入力内容を確認してください。',
    'configuration-error': '安全のため登録を停止しました。管理者にお問い合わせください。',
  };
  const clearSecrets = () => { code.value = ''; password.value = ''; confirmPassword.value = ''; token = ''; };
  function resetWidget() {
    token = '';
    try { if (widget !== null) window.turnstile?.reset(widget); } catch {}
  }
  function loadProgram() {
    if (window.turnstile?.render) return Promise.resolve();
    if (!programReady) programReady = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => reject(Error('Verification unavailable')), 10000);
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true; script.referrerPolicy = 'no-referrer';
      script.onload = () => { clearTimeout(timer); window.turnstile?.render ? resolve() : reject(Error('Verification unavailable')); };
      script.onerror = () => { clearTimeout(timer); reject(Error('Verification unavailable')); };
      document.head.append(script);
    });
    return programReady;
  }
  async function renderWidget() {
    const epoch = ++widgetEpoch;
    captchaStatus.textContent = '自動操作の確認を読み込んでいます…';
    try {
      await loadProgram();
      if (!mode || epoch !== widgetEpoch) return;
      if (widget !== null) window.turnstile.remove(widget);
      widget = window.turnstile.render(captchaBox, { sitekey: siteKey, action: 'signup-ticket',
        theme: 'light', size: captchaBox.getBoundingClientRect().width < 300 ? 'compact' : 'flexible',
        callback: value => {
          if (!mode || epoch !== widgetEpoch) return;
          token = value; captchaStatus.textContent = '自動操作の確認が完了しました。';
        },
        'expired-callback': () => { if (epoch === widgetEpoch) { token = ''; captchaStatus.textContent = '確認の有効期限が切れました。もう一度確認してください。'; } },
        'error-callback': () => { if (epoch === widgetEpoch) { token = ''; captchaStatus.textContent = '確認を読み込めませんでした。通信環境を確認し、登録画面を開き直してください。'; } return true; },
      });
    } catch { if (mode && epoch === widgetEpoch) captchaStatus.textContent = '自動操作の確認を利用できません。通信環境を確認し、再読み込みしてください。'; }
  }
  function stop() {
    generation++; controller?.abort(); controller = null;
    if (pending) { locked = true; pending = false; setBusy(false); }
    cancel.hidden = true;
    clearSecrets(); resetWidget();
  }
  function present(title, text) {
    form.hidden = true; notice.hidden = false;
    noticeTitle.textContent = title; noticeText.textContent = text;
    showMessage(); notice.focus();
  }
  document.getElementById('authInviteBack').addEventListener('click', () => {
    stop(); notice.hidden = true; form.hidden = false; setMode(false); email.focus();
  });
  cancel.addEventListener('click', () => {
    stop();
    present('PLEASE CHECK', '送信の待機を終了しました。登録が完了している可能性があるため、再送せず受信メールをご確認ください。');
  });
  return {
    modeChanged(signupMode) {
      mode = signupMode; stop(); notice.hidden = true;
      field.hidden = !mode; code.required = mode; captchaField.hidden = !mode;
      password.closest('.auth-field').hidden = mode;
      password.required = !mode;
      confirmPassword.required = false;
      document.getElementById('authConfirmField').hidden = true;
      // HTML length counts UTF-16 units, not Unicode characters or UTF-8 bytes.
      // Do not truncate input; the shared validator checks its exact value.
      password.removeAttribute('maxlength');
      password.title = mode ? '12文字以上・UTF-8で72バイト以内' : '';
      if (mode) { void renderWidget(); if (locked) showMessage('登録結果の確認が必要です。メールを確認し、登録済みの場合はログインしてください。'); }
      else { widgetEpoch++; if (widget !== null) { try { window.turnstile?.remove(widget); } catch {} widget = null; } }
    },
    sessionChanged() {
      if (pending || !notice.hidden) { stop(); notice.hidden = true; }
    },
    async submit() {
      if (pending) return;
      if (locked) { showMessage('登録結果の確認が必要です。受信メールを確認し、登録済みの場合はログインしてください。'); return; }
      if (!email.value.trim() || email.validity.typeMismatch) { showMessage('メールアドレスの形式を確認してください。'); email.focus(); return; }
      if (!/^[A-Za-z0-9_-]{22,64}$/.test(code.value)) { showMessage('共有された招待コードを確認してください。'); code.focus(); return; }
      if (!token) { showMessage('自動操作の確認を完了してください。'); captchaBox.scrollIntoView({ block: 'center' }); return; }
      const epoch = ++generation;
      controller = new AbortController(); pending = true; setBusy(true); showMessage(); cancel.hidden = false;
      try {
        signup ||= createStagingInvite({ projectUrl, locationOrigin: location.origin, getCaptchaToken: async () => token });
        const result = await signup({ email: email.value, inviteCode: code.value });
        if (epoch !== generation) return;
        if (result.status === 'check-email-if-eligible') {
          locked = true; email.value = '';
          present('CHECK YOUR EMAIL', '条件を満たす場合、招待メールが届きます。メール内のリンクを開き、パスワードを設定してください。');
        } else if (result.status === 'unknown' || result.status === 'configuration-error') {
          locked = true;
          present('PLEASE CHECK', messages[result.status] || '登録結果を確認できません。自動再送はしていません。受信メールを確認し、登録済みの場合はログインしてください。');
        } else showMessage(messages[result.status] || '登録を完了できませんでした。入力と通信環境を確認してください。');
      } catch { locked = true; present('PLEASE CHECK', '登録結果を確認できません。再送せず、受信メールをご確認ください。'); }
      finally {
        if (epoch === generation) { pending = false; controller = null; setBusy(false); cancel.hidden = true; clearSecrets(); resetWidget(); }
      }
    },
  };
}
