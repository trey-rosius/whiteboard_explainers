/**
 * Sign-in gate: passkey, with an emailed code as the backup. The app doesn't start until this resolves.
 * Built here rather than with the Blocks <Authenticator>, whose sign-in form asks for a password.
 */
import { authApi } from 'aws-blocks';
import { html, render, nothing } from 'lit-html';
import { animatedWaves } from './backdrop';

const EMAIL_KEY = 'studio.email';
const OFFERED_KEY = 'studio.passkeyOffered';
const api = authApi as any;

type Field = { name: string; defaultValue?: string };
type Action = { name: string; fields: Field[]; capability?: string };
type AuthState = { state: string; actions?: Action[]; error?: string };

export const isSignedOutError = (e: any) => e?.status === 401 || e?.statusCode === 401 || e?.name === 'NotAuthenticatedException';

export async function signOut() {
  await api.setAuthState({ action: 'signOut' }).catch(() => {});
  location.reload();
}

// ─── Passkey ceremonies ──────────────────────────────────────────────────────────

const toBuf = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const decodeList = (list?: any[]) => list?.map((c) => ({ ...c, id: toBuf(c.id) }));

/** Older browsers lack the JSON helpers, so the options and the result are converted by hand there. */
async function runCeremony(kind: 'get' | 'create', optionsJson: string): Promise<string> {
  const json = JSON.parse(optionsJson);
  const PK = PublicKeyCredential as any;
  let cred: any;
  if (kind === 'get') {
    const publicKey = PK.parseRequestOptionsFromJSON?.(json) ?? { ...json, challenge: toBuf(json.challenge), allowCredentials: decodeList(json.allowCredentials) };
    cred = await navigator.credentials.get({ publicKey });
  } else {
    const publicKey = PK.parseCreationOptionsFromJSON?.(json) ?? { ...json, challenge: toBuf(json.challenge), user: { ...json.user, id: toBuf(json.user.id) }, excludeCredentials: decodeList(json.excludeCredentials) };
    cred = await navigator.credentials.create({ publicKey });
  }
  if (!cred) throw new Error('No passkey was returned.');
  if (typeof cred.toJSON === 'function') return JSON.stringify(cred.toJSON());
  const r = cred.response;
  return JSON.stringify({
    id: cred.id, rawId: toB64(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    response: r.attestationObject
      ? { clientDataJSON: toB64(r.clientDataJSON), attestationObject: toB64(r.attestationObject) }
      : { clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature), userHandle: r.userHandle ? toB64(r.userHandle) : undefined },
  });
}

const hiddenValues = (a: Action) => Object.fromEntries(a.fields.filter((f) => f.defaultValue != null).map((f) => [f.name, f.defaultValue]));
const passkeysWork = () => typeof PublicKeyCredential !== 'undefined' && !!navigator.credentials;

// ─── The screen ──────────────────────────────────────────────────────────────────

export async function requireSignIn(root: HTMLElement): Promise<void> {
  // Allow instant offline preview of the Node Studio canvas on localhost without a Cognito user pool.
  if (
    (location.hostname === 'localhost' || location.hostname === '127.0.0.1') &&
    location.hash.startsWith('#node-studio/demo')
  ) {
    return;
  }
  let view: 'start' | 'code' | 'savePasskey' = 'start';
  let email = localStorage.getItem(EMAIL_KEY) ?? '';
  let changingEmail = !email;
  let busy = false;
  let error = '';
  let info = '';
  let pending: Action | undefined;
  let closed = false;
  let finish = () => {};

  const fail = (e: any) => {
    if (e?.name === 'NotAllowedError') return 'The passkey request was cancelled. Try again, or email yourself a code.';
    return e?.message ?? String(e);
  };

  /** Runs one step, with the shared busy state and error display. */
  const step = async (work: () => Promise<void>) => {
    busy = true; error = ''; info = ''; draw();
    try { await work(); } catch (e) { error = fail(e); }
    busy = false; draw();
  };

  const done = (viaCode: boolean) => {
    localStorage.setItem(EMAIL_KEY, email);
    if (viaCode && passkeysWork() && !localStorage.getItem(OFFERED_KEY)) { view = 'savePasskey'; return; }
    finish();
  };

  /** Advances after a sign-in or sign-up call: signed in, or a challenge to answer. */
  const advance = (s: AuthState, viaCode: boolean) => {
    if (s.state === 'signedIn') { done(viaCode); return; }
    if (s.error) throw new Error(s.error);
    pending = s.actions?.find((a) => a.name === 'confirmSignIn' || a.name === 'confirmSignUp');
    if (!pending) throw new Error('This account can’t sign in that way. Use an emailed code.');
  };

  /** Random one-time password required by Cognito signUp even for passwordless EMAIL_OTP users. */
  const randomPassword = () => {
    const buf = new Uint32Array(3);
    crypto.getRandomValues(buf);
    return `St!${Array.from(buf, (n) => n.toString(36)).join('')}Aa9`;
  };

  const sendCode = () => step(async () => {
    email = email.trim().toLowerCase();
    // Try signUp first: with Cognito PreventUserExistenceErrors=ENABLED, calling signIn for a
    // brand-new email returns a fake EMAIL_OTP challenge without sending any email.
    // Trying signUp first reliably sends the real verification code for new users, and returns
    // an "already exists" error for existing accounts so we can route them to resendSignUpCode or signIn.
    const signUpState: AuthState = await api.setAuthState({
      action: 'signUp',
      username: email,
      password: randomPassword(),
      email,
      autoSignIn: 'true',
    });

    if (!signUpState.error) {
      advance(signUpState, true);
      if (pending) view = 'code';
      return;
    }

    if (/already exists|exists/i.test(signUpState.error)) {
      // If the account was started earlier but never confirmed, resend the confirmation code.
      // For already-confirmed accounts, resendSignUpCode fails cleanly without emailing and we proceed to signIn.
      const resendState: AuthState = await api.setAuthState({ action: 'resendSignUpCode', username: email });
      if (!resendState.error) {
        advance(resendState, true);
        if (pending) view = 'code';
        return;
      }
      const signInState: AuthState = await api.setAuthState({ action: 'signIn', username: email, password: '' });
      advance(signInState, true);
      if (pending) view = 'code';
      return;
    }

    throw new Error(signUpState.error);
  });

  const usePasskey = () => step(async () => {
    advance(await api.setAuthState({ action: 'signInWithPasskey', username: email }), false);
    if (!pending?.capability) throw new Error('No passkey on this account yet. Use an emailed code.');
    const opts = hiddenValues(pending);
    const credential = await runCeremony('get', opts.credentialRequestOptions as string);
    const { credentialRequestOptions: _unused, ...rest } = opts;
    advance(await api.setAuthState({ action: 'confirmSignIn', ...rest, credential }), false);
  });

  const submitCode = (code: string) => step(async () => {
    const trimmed = code.trim();
    if (pending?.name === 'confirmSignUp') {
      const confirmed: AuthState = await api.setAuthState({ action: 'confirmSignUp', username: email, code: trimmed });
      if (confirmed.error) throw new Error(confirmed.error);
      if (confirmed.state === 'signedIn') { done(true); return; }
      if (confirmed.actions?.some((a) => a.name === 'autoSignIn')) {
        const auto: AuthState = await api.setAuthState({ action: 'autoSignIn', username: email });
        if (auto.state === 'signedIn') { done(true); return; }
        if (!auto.error) {
          advance(auto, true);
          if (pending) {
            const el = document.getElementById('signin-code') as HTMLInputElement | null;
            if (el) el.value = '';
            info = 'Account verified! Enter the sign-in code we just emailed you.';
            view = 'code';
          }
          return;
        }
        // Cognito USER_AUTH + EMAIL_OTP can reject the SignUp autoSignIn session bridge ("Not authorized").
        // Fall through to a clean EMAIL_OTP signIn so the newly confirmed user can sign right in.
      }
      advance(await api.setAuthState({ action: 'signIn', username: email, password: '' }), true);
      if (pending) {
        const el = document.getElementById('signin-code') as HTMLInputElement | null;
        if (el) el.value = '';
        info = 'Account verified! Enter the sign-in code we just emailed you.';
        view = 'code';
      }
      return;
    }
    advance(await api.setAuthState({ action: 'confirmSignIn', ...hiddenValues(pending!), code: trimmed }), true);
  });

  const savePasskey = () => step(async () => {
    const s: AuthState = await api.setAuthState({ action: 'startPasskeyRegistration' });
    const action = s.actions?.find((a) => a.capability === 'webauthn-create');
    if (!action) throw new Error(s.error ?? 'Couldn’t start saving a passkey.');
    const credential = await runCeremony('create', hiddenValues(action).credentialCreationOptions as string);
    await api.setAuthState({ action: 'completePasskeyRegistration', credential });
    localStorage.setItem(OFFERED_KEY, '1');
    finish();
  });

  const skipPasskey = () => { localStorage.setItem(OFFERED_KEY, '1'); finish(); };

  const primary = 'w-full py-2.5 px-4 rounded-lg bg-gradient-to-r from-[#EC4899] to-[#FB923C] hover:brightness-110 text-white text-sm font-semibold transition disabled:opacity-50 cursor-pointer shadow-lg shadow-pink-500/15';
  const secondary = 'w-full py-2.5 px-4 rounded-lg bg-[#16181D] border border-zinc-800 text-sm font-medium text-zinc-200 hover:border-zinc-600 hover:text-white transition disabled:opacity-50 cursor-pointer';
  const link = 'text-xs text-zinc-400 hover:text-white transition cursor-pointer';
  const field = 'w-full px-3.5 py-2.5 rounded-lg bg-[#16181D] border border-zinc-800 text-sm text-white placeholder:text-zinc-500 outline-none focus:border-[#FB923C] transition';

  const startView = () => {
    const known = email && !changingEmail;
    return html`
      <div class="space-y-1.5">
        <h2 class="text-2xl font-semibold tracking-tight text-white">Welcome back</h2>
        <p class="text-sm text-zinc-400">
          ${known
            ? html`Sign in to continue to Studio.`
            : html`New to Studio? <span class="text-white">Enter your email</span> to create an account automatically.`}
        </p>
      </div>
      <div class="space-y-4 pt-2">
        ${known ? html`
          <div class="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-[#16181D] border border-zinc-800">
            <span class="text-sm text-zinc-200 truncate">${email}</span>
            <button type="button" class=${link} @click=${() => { changingEmail = true; error = ''; draw(); }}>Change</button>
          </div>
        ` : html`
          <div class="space-y-1.5 text-left">
            <label for="signin-email" class="block text-xs font-medium text-zinc-300">Email <span class="text-rose-400">*</span></label>
            <input id="signin-email" class=${field} type="email" autocomplete="username webauthn" placeholder="you@work.com" .value=${email}
              @input=${(e: Event) => { email = (e.target as HTMLInputElement).value; }}
              @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && email.trim()) sendCode(); }} />
          </div>
        `}
        <div class="space-y-2.5">
          ${known && passkeysWork() ? html`<button type="button" class=${primary} ?disabled=${busy} @click=${usePasskey}>${busy ? 'Checking passkey…' : 'Sign in with passkey'}</button>` : nothing}
          <button type="button" class=${known && passkeysWork() ? secondary : primary} ?disabled=${busy} @click=${() => { if (email.trim()) sendCode(); else error = 'Enter your email first.'; draw(); }}>
            ${busy ? 'Sending code…' : 'Email me a code'}
          </button>
        </div>
      </div>`;
  };

  const codeView = () => html`
    <div class="space-y-1.5">
      <h2 class="text-2xl font-semibold tracking-tight text-white">Check your email</h2>
      <p class="text-sm text-zinc-400">Enter the verification code sent to <span class="text-zinc-200 break-all">${email}</span>.</p>
    </div>
    <div class="space-y-4 pt-2">
      ${info ? html`<p class="rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-3.5 py-2.5 text-xs text-emerald-300 text-left">${info}</p>` : nothing}
      <div class="space-y-1.5 text-left">
        <label for="signin-code" class="block text-xs font-medium text-zinc-300">Verification code <span class="text-rose-400">*</span></label>
        <input id="signin-code" class="${field} tracking-[0.28em] text-center font-mono text-base" inputmode="numeric" autocomplete="one-time-code" placeholder="000000"
          @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') submitCode((e.target as HTMLInputElement).value); }} />
      </div>
      <button type="button" class=${primary} ?disabled=${busy} @click=${() => submitCode((document.getElementById('signin-code') as HTMLInputElement).value)}>
        ${busy ? 'Verifying…' : 'Sign in'}
      </button>
      <div class="text-center">
        <button type="button" class=${link} @click=${() => { view = 'start'; error = ''; draw(); }}>← Use a different email</button>
      </div>
    </div>`;

  const passkeyView = () => html`
    <div class="space-y-1.5">
      <h2 class="text-2xl font-semibold tracking-tight text-white">Faster sign-in</h2>
      <p class="text-sm text-zinc-400">Next time, sign in with Face ID or Touch ID instead of waiting for an email code.</p>
    </div>
    <div class="space-y-2.5 pt-2">
      <button type="button" class=${primary} ?disabled=${busy} @click=${savePasskey}>${busy ? 'Saving…' : 'Save a passkey'}</button>
      <button type="button" class=${secondary} ?disabled=${busy} @click=${skipPasskey}>Not now</button>
    </div>`;

  function draw() {
    if (closed) return;
    render(html`
      <main class="min-h-screen grid grid-cols-1 lg:grid-cols-2 bg-[#090A0D] text-white">
        <!-- Left Hero Panel (dot-grid dark canvas + animated emerald waves) -->
        <section
          class="studio-dot-grid relative overflow-hidden flex flex-col justify-between p-8 sm:p-12 lg:p-14 border-b lg:border-b-0 lg:border-r border-white/[0.06]"
        >
          ${animatedWaves('login')}
          <div class="relative z-10 flex items-center gap-2.5">
            <span class="font-mono text-lg font-semibold tracking-tight text-white">studio</span>
          </div>

          <div class="relative z-10 py-10 lg:py-0 max-w-lg space-y-5">
            <h1 class="text-4xl sm:text-5xl font-semibold tracking-tight leading-[1.08]">
              <span class="block text-white">Create studio-grade</span>
              <span class="block bg-gradient-to-r from-[#EC4899] to-[#FB923C] bg-clip-text text-transparent">videos in minutes</span>
            </h1>
            <p class="text-base text-zinc-400 leading-relaxed">
              Turn any topic, brief, or product URL into branded explainers and high-converting ads — with live site screenshots and a visual node canvas.
            </p>
          </div>

          <div class="relative z-10 text-xs font-mono text-zinc-500">
            Passwordless sign-in · Private library per account · Built-in Brand Kits
          </div>
        </section>

        <!-- Right Auth Panel -->
        <section class="flex flex-col items-center justify-center p-8 sm:p-12 bg-[#111215]">
          <div class="w-full max-w-sm space-y-6 text-left">
            <!-- EduCloud Studio emblem -->
            <div class="w-10 h-10 rounded-xl border border-[#EC4899]/45 bg-gradient-to-br from-[#EC4899]/15 to-[#FB923C]/15 flex items-center justify-center text-[#FB923C] font-mono text-base font-bold">
              ⚡
            </div>

            ${view === 'start' ? startView() : view === 'code' ? codeView() : passkeyView()}

            ${error ? html`<p role="alert" class="text-xs font-mono text-rose-400 bg-rose-500/10 border border-rose-500/25 rounded-lg px-3 py-2">${error}</p>` : nothing}

            <p class="text-[11px] text-zinc-500 text-center pt-2">
              No passwords required · Sign in with an emailed one-time code or passkey.
            </p>
          </div>
        </section>
      </main>`, root);
  }

  return new Promise((resolve) => {
    finish = () => { closed = true; render(nothing, root); resolve(); };
    api.getAuthState().then((s: AuthState) => {
      if (s.state === 'signedIn') finish(); else draw();
    }).catch((e: any) => { error = fail(e); draw(); });
  });
}
