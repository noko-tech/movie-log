"""Render the reviewed invitation components into the production login view."""
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent

def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('Production integration boundary changed')
    return text.replace(old, new, 1)

def module(name, exported):
    text = (HERE / name).read_text(encoding='utf-8')
    text = text.replace('export function ', 'function ').replace('export async function ', 'async function ')
    return '(() => {\n' + text + '\nreturn { ' + ', '.join(exported) + ' };\n})()'

def integrate(html, site_key):
    if not re.fullmatch(r'[A-Za-z0-9_-]{20,64}', site_key):
        raise ValueError('Invalid public Turnstile site key')
    fields = (HERE / 'client/invite-fields.html').read_text(encoding='utf-8')
    notice = (HERE / 'client/invite-notice.html').read_text(encoding='utf-8')
    fields = replace_once(fields, '登録後、メール内のリンクで本人確認を行います。',
                          'メール内のリンクで本人確認し、パスワードを設定します。')
    css = (HERE / 'client/invite.css').read_text(encoding='utf-8')
    html = replace_once(html, '</head>', '<style>\n' + css + '\n</style>\n</head>')
    anchor = '              <div class="auth-field">\n                <label for="authEmail"'
    html = replace_once(html, anchor, fields + '\n' + anchor)
    anchor = '              <button id="authSubmitBtn"'
    additions = '''              <div id="authConfirmField" class="auth-field" hidden>
                <label for="authPasswordConfirm">パスワード確認</label>
                <div class="auth-input-wrap"><input id="authPasswordConfirm" type="password" autocomplete="new-password"></div>
              </div>
              <div id="authInviteCaptchaField" hidden><div id="authInviteCaptcha" role="group" aria-label="自動操作の確認"></div>
              <p id="authInviteCaptchaStatus" class="invite-help" role="status" aria-live="polite"></p></div>
'''
    html = replace_once(html, anchor, additions + anchor)
    html = replace_once(html, '            </form>\n            <p id="authMessage"', '''              <button id="authInviteSwitch" type="button" class="auth-switch">新規登録はこちら</button>
              <button id="authRecover" type="button" class="auth-switch">パスワードを忘れた方</button>
            </form>
            ''' + notice + '''
            <button id="authInviteCancel" type="button" class="auth-switch" hidden>待機を終了する</button>
            <div id="authRecoveryPanel" hidden></div>
            <p id="authMessage"''')
    signup = module('managed/client.mjs', ['createProductionInvite'])
    signup = replace_once(signup, "import { withInviteDeadline } from '../staging-managed/invite-completion.mjs';",
                          'const { withInviteDeadline } = completionComponents;')
    invitation = module('staging-managed/invite-ui.mjs', ['mountInviteUI'])
    invitation = replace_once(invitation, '// Mounted only by the opt-in STAGING builder, inside the existing Auth scope.',
                              '// Mounted inside the production Auth scope.')
    invitation = replace_once(invitation, "action: 'signup-ticket'", "action: 'managed-invite'")
    invitation = invitation.replace('createStagingInvite', 'createProductionInvite')
    invitation = replace_once(invitation, 'const result = await signup({ email: email.value, inviteCode: code.value });',
                               'const result = await signup({ email: email.value, inviteCode: code.value, signal: controller?.signal });')
    invitation = replace_once(invitation, "    invalid: '入力内容を確認してください。',",
                              "    invalid: '入力内容を確認してください。', unavailable: '現在、招待受付を停止しています。',")
    completion = module('staging-managed/invite-completion.mjs', ['mountInviteCompletion', 'withInviteDeadline'])
    recovery = module('client/recovery.mjs', ['createRecovery'])
    recovery_ui = module('client/recovery-ui.mjs', ['mountRecoveryUI'])
    script = '''
        const completionComponents = COMPLETION;
        const signupComponents = SIGNUP;
        const inviteComponents = INVITATION;
        const recoveryComponents = RECOVERY;
        const recoveryUiComponents = RECOVERY_UI;
        const confirmPassword = document.getElementById('authPasswordConfirm');
        const switchInvite = document.getElementById('authInviteSwitch');
        const recoveryPanel = document.getElementById('authRecoveryPanel');
        let invitationMode = false;
        const isolatedAuth = (url, options, fetchImpl) => window.supabase.createClient(url, publishableKey, {
          ...(fetchImpl ? { global: { fetch: fetchImpl } } : {}), auth: options,
        }).auth;
        function recoveryPasswordIssue(value) {
          const points = [...value];
          if (points.length < 12) return 'パスワードは12文字以上にしてください。';
          if (new TextEncoder().encode(value).length > 72 ||
              points.some(point => point.length === 1 && point.charCodeAt(0) >= 0xd800 && point.charCodeAt(0) <= 0xdfff))
            return 'パスワードは有効な文字で、UTF-8で72バイト以内にしてください。';
          return '';
        }
        const recoveryAuth = recoveryComponents.createRecovery({authFactory:isolatedAuth,passwordIssue:recoveryPasswordIssue});
        let recoveryUI = null;
        function setInvitationMode(value) {
          invitationMode = value;
          document.getElementById('authTitle').textContent = value ? 'CREATE ACCOUNT' : 'LOGIN';
          submit.textContent = value ? 'SIGN UP' : 'LOGIN';
          switchInvite.textContent = value ? 'ログインへ戻る' : '新規登録はこちら';
          document.getElementById('authRecover').hidden = value;
          showMessage();
          inviteUI.modeChanged(value);
        }
        function setInvitationBusy(value) { setBusy(value); if (!value && invitationMode) submit.textContent = 'SIGN UP'; }
        const inviteUI = inviteComponents.mountInviteUI({form,email,password,confirmPassword,setBusy:setInvitationBusy,showMessage,
          setMode:setInvitationMode,createProductionInvite:signupComponents.createProductionInvite,projectUrl,siteUrl,siteKey:SITE_KEY});
        function backToLogin() {
          recoveryPanel.hidden = true; form.hidden = authenticated;
          setInvitationMode(false); if (!authenticated) email.focus();
        }
        switchInvite.addEventListener('click', () => {
          if (busy) return;
          setInvitationMode(!invitationMode);
          (invitationMode ? document.getElementById('authInviteCode') : email).focus();
        });
        document.getElementById('authRecover').addEventListener('click', () => {
          if (busy) return; setInvitationMode(false); form.hidden = true; recoveryPanel.hidden = false;
          recoveryUI = recoveryUiComponents.mountRecoveryUI({ container: recoveryPanel, recovery: recoveryAuth, onBack: backToLogin });
          document.getElementById('passwordRecoveryEmail').focus();
        });
        window.addEventListener('storage', event => {
          if (event.key !== authStorageKey || recoveryPanel.hidden) return;
          if (recoveryUI) void recoveryUI.cancel();
          backToLogin();
          showMessage('別のタブでログイン状態が変更されたため、パスワード再設定を中止しました。');
        });
        form.addEventListener('submit', event => {
          if (!invitationMode) return;
          event.preventDefault(); event.stopImmediatePropagation();
          if (!busy && client) void inviteUI.submit();
        }, true);
'''
    script = script.replace('SIGNUP;', signup + ';').replace('INVITATION;', invitation + ';').replace('COMPLETION;', completion + ';')
    script = script.replace('RECOVERY_UI;', recovery_ui + ';').replace('RECOVERY;', recovery + ';')
    script = script.replace('SITE_KEY', json.dumps(site_key))
    html = replace_once(html, '        form.addEventListener("submit", async (event) => {', script + '\n        form.addEventListener("submit", async (event) => {')
    html = replace_once(html, '        function acceptSignedInSession(session, version) {', '''        function acceptSignedInSession(session, version) {
          if (session?.user && !session.user.email_confirmed_at) throw new Error('Email confirmation required');''')
    html = replace_once(html, '        function applySession(session, authEvent) {', '''        function applySession(session, authEvent) {
          if (session?.user && !session.user.email_confirmed_at) session = null;
          if (session?.user) {
            inviteUI.sessionChanged(); recoveryPanel.hidden = true;
            if (recoveryUI) void recoveryUI.cancel();
          }''')
    html = replace_once(html, '          form.hidden = signedIn;',
                        "          form.hidden = signedIn || !recoveryPanel.hidden || !document.getElementById('authInviteNotice').hidden;")
    html = replace_once(html, '''            if (localStorage.getItem("movieLog_movies") !== localRaw)
              throw { code: "LOCAL_DATA_CHANGED" };
            // 保存経路はまだlocalStorageを利用するため、成功時だけ同じ内容を互換キャッシュへ保存。
            localStorage.setItem(
              "movieLog_movies",
              JSON.stringify(loadedMovies),
            );''', '''            const loadedRaw = JSON.stringify(loadedMovies);
            const currentRaw = localStorage.getItem("movieLog_movies");
            if (currentRaw !== localRaw && currentRaw !== loadedRaw)
              throw { code: "LOCAL_DATA_CHANGED" };
            // A different tab may already have saved this exact authoritative result.
            localStorage.setItem("movieLog_movies", loadedRaw);''')
    html = replace_once(html, '        initializeAuth();', '''        // The email callback is never used to initialize the persistent login client.
        const callback = new URL(location.href);
        const fragment = new URLSearchParams(callback.hash.slice(1));
        const isInvite = fragment.getAll('type').length === 1 && fragment.get('type') === 'invite';
        let accessToken = isInvite && fragment.getAll('access_token').length === 1 ? fragment.get('access_token') : '';
        if (isInvite || fragment.has('access_token') || fragment.has('refresh_token')) {
          callback.hash = '';
          try { history.replaceState(history.state, '', callback); }
          catch (_) { accessToken = ''; location.replace(siteUrl); }
        }
        if (isInvite) {
          void completionComponents.mountInviteCompletion({
            endpoint:projectUrl+'/functions/v1/managed-invite', accessToken, form, openLogin:()=>location.replace(siteUrl),
          }).catch(() => location.replace(siteUrl));
          accessToken = '';
        } else {
          initializeAuth();
        }''')
    return html
