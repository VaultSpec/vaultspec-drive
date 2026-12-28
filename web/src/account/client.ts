// The account flows every VaultSpec app shares: create an account, sign in (OPAQUE, two-step, the version 1
// fallback), change the password, recover, upgrade, and account settings. Talks to VaultSpec Cloud (spec §11).
import * as opaque from "@serenity-kit/opaque";
import {
  aad, b64, canonical, DOMAINS, encKey, keyStretching, newAccountKeys, open, parseRecoveryKey, recoveryAuthKey,
  recoveryKeyText, seal, signupKeys, solveChallenge, type Domain, type Envelope, type NameProblem,
} from "./protocol";

export interface Session { accessToken: string; refreshToken: string }

export interface Address { id: string; address: string; active: boolean; main: boolean }

export interface Account {
  id: string;
  version: 1 | 2;
  username: string | null;
  addresses: Address[];
  recoveryEmail: { address: string; verified: boolean } | null;
  passwordSlot: Envelope | null;
  identityPublic: unknown;
  identityPrivate: Envelope | null;
  productKeys: Record<string, Envelope>;
  twoFactor: { totp: boolean; recoveryCodesLeft: number; approvers: number };
}

/** A signed-in, unlocked account: the session plus the account key opened on this device. */
export interface SignedIn { session: Session; account: Account; accountKey: Uint8Array }

export type Product = "pass" | "mail" | "drive" | "meet";

export type NameStatus =
  | { status: "available"; name: string }
  | { status: "taken" }
  | { status: "reserved" | "invalid"; problem: NameProblem };

export class AccountError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/** A sign-in waiting for the user's phone: VaultSpec Authenticator shows three numbers and they tap [number]. */
export interface PhoneApproval {
  requestId: string;
  number: number;
  expiresAt: string;
  /** Whether the phone has approved. Throws once it was denied or expired. */
  approved: () => Promise<boolean>;
  /** Once approved, finishes the sign-in: pass it to [complete]. */
  code: string;
}

export type SignInResult =
  | ({ status: "signed_in" } & SignedIn)
  | { status: "two_factor_required"; methods: string[]; askPhone: () => Promise<PhoneApproval | null>; complete: (code: string) => Promise<SignedIn> }
  /** Wrong name or password. [legacy] is true when the name is an outside email: try the version 1 sign-in. */
  | { status: "failed"; legacy: boolean };

export interface ClientOptions {
  /** Cloud's origin, e.g. https://cloud.vaultspec.me (no trailing slash). Empty for same-origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Solves the sign-up proof of work; pass one that runs in a Web Worker to keep the page responsive. */
  solve?: (challenge: string, bits: number) => Promise<string>;
  app?: "authenticator" | "pass" | "mail" | "drive" | "web";
  device?: "web" | "ios" | "mac" | "android" | "windows" | "linux";
}

const isOutsideEmail = (name: string) => {
  const at = name.lastIndexOf("@");
  return at > 0 && !(DOMAINS as readonly string[]).includes(name.slice(at + 1).trim().toLowerCase());
};

export class AccountClient {
  private base: string;
  private fetcher: typeof fetch;
  private solve: (challenge: string, bits: number) => Promise<string>;

  constructor(private opts: ClientOptions = {}) {
    this.base = (opts.baseUrl ?? "").replace(/\/+$/, "");
    this.fetcher = opts.fetch ?? fetch.bind(globalThis);
    this.solve = opts.solve ?? (async (c, b) => solveChallenge(c, b));
  }

  private async call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
    await opaque.ready;
    const res = await this.fetcher(`${this.base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new AccountError(res.status, json.error ?? "error", json.message ?? "Something went wrong. Try again.");
    return json as T;
  }

  private who() {
    return { app: this.opts.app, device: this.opts.device };
  }

  private unlock(account: Account, exportKey: string): Uint8Array {
    return open(encKey(exportKey), account.passwordSlot!, aad.password(account.id));
  }

  // ----- names

  checkName(name: string): Promise<NameStatus> {
    return this.call("GET", `/v2/names/${encodeURIComponent(name.trim())}`);
  }

  // ----- create an account (§4.1)

  /**
   * Creates the account. Returns it signed in, with the recovery key text to show once and save: it is the only way
   * back in without the password, and VaultSpec never sees it.
   */
  async signUp(input: { name: string; domain: Domain; password: string; recoveryEmail?: string; onStep?: (step: "checking" | "keys" | "creating") => void }) {
    input.onStep?.("checking");
    const { challenge, bits } = await this.call<{ challenge: string; bits: number }>("GET", "/v2/signup/challenge");
    const nonce = await this.solve(challenge, bits);
    const reg = opaque.client.startRegistration({ password: input.password });
    const start = await this.call<{ accountId: string; registrationResponse: string }>("POST", "/v2/signup/start", {
      name: input.name, domain: input.domain, registrationRequest: reg.registrationRequest, challenge, nonce,
    });
    input.onStep?.("keys");
    const fin = opaque.client.finishRegistration({
      clientRegistrationState: reg.clientRegistrationState, registrationResponse: start.registrationResponse, password: input.password, keyStretching,
    });
    const keys = newAccountKeys();
    input.onStep?.("creating");
    const res = await this.call<Session & { account: Account }>("POST", "/v2/signup/finish", {
      accountId: start.accountId, registrationRecord: fin.registrationRecord, ...signupKeys(keys, start.accountId, fin.exportKey),
      recoveryEmail: input.recoveryEmail || undefined, ...this.who(),
    });
    return {
      session: { accessToken: res.accessToken, refreshToken: res.refreshToken },
      account: res.account,
      accountKey: keys.accountKey,
      recoveryKey: recoveryKeyText(keys.recoveryKey),
    };
  }

  // ----- sign in (§4.2)

  async signIn(name: string, password: string): Promise<SignInResult> {
    await opaque.ready;
    const c = opaque.client.startLogin({ password });
    const s = await this.call<{ loginId: string; loginResponse: string }>("POST", "/v2/login/start", {
      name, startLoginRequest: c.startLoginRequest, ...this.who(),
    });
    const r = opaque.client.finishLogin({ clientLoginState: c.clientLoginState, loginResponse: s.loginResponse, password, keyStretching });
    if (!r) return { status: "failed", legacy: isOutsideEmail(name) };
    let res: { status: string; loginId?: string; methods?: string[] } & Partial<Session> & { account?: Account };
    try {
      res = await this.call("POST", "/v2/login/finish", { loginId: s.loginId, finishLoginRequest: r.finishLoginRequest });
    } catch (err) {
      if (err instanceof AccountError && err.code === "login_failed") return { status: "failed", legacy: isOutsideEmail(name) };
      throw err;
    }
    const finish = (out: Session & { account: Account }): SignedIn => ({
      session: { accessToken: out.accessToken, refreshToken: out.refreshToken },
      account: out.account,
      accountKey: this.unlock(out.account, r.exportKey),
    });
    if (res.status === "two_factor_required") {
      const loginId = res.loginId!;
      return {
        status: "two_factor_required",
        methods: res.methods ?? ["totp", "recovery_code"],
        askPhone: () => this.askPhone(loginId),
        complete: async (code) => finish(await this.call("POST", "/v2/login/two-factor", { loginId, code })),
      };
    }
    return { status: "signed_in", ...finish(res as Session & { account: Account }) };
  }

  /**
   * Asks VaultSpec Authenticator on the user's phone to approve, in place of a code. Null when no phone is set up for
   * it (or this Cloud doesn't have it). Calling it again sends a new request.
   */
  private async askPhone(loginId: string): Promise<PhoneApproval | null> {
    let r: { status: string; requestId: string; number: number; pollToken: string; expiresAt: string; expiresIn?: number };
    try {
      r = await this.call("POST", "/v2/login/approval", { loginId });
    } catch (err) {
      if (err instanceof AccountError && err.status === 404) return null;
      throw err;
    }
    if (r.status !== "approval_pending") return null;
    return {
      requestId: r.requestId, number: r.number, code: r.pollToken,
      // Counted from now, so a wrong clock here doesn't matter
      expiresAt: r.expiresIn ? new Date(Date.now() + r.expiresIn * 1000).toISOString() : r.expiresAt,
      approved: async () => (await this.call<{ status: string }>("POST", "/v2/login/approval/check",
        { loginId, requestId: r.requestId, pollToken: r.pollToken })).status === "approved",
    };
  }

  // ----- version 1 accounts (§9): the old sign-in, then the upgrade

  /** Step 1 of the old sign-in: emails a code (or asks for the authenticator app's code). */
  legacyStart(email: string, password: string): Promise<{ status: "code_sent" | "totp_required" }> {
    return this.call("POST", "/v1/auth/login", { email, password, app: this.opts.app === "authenticator" ? "authenticator" : "pass" });
  }

  async legacyFinish(email: string, password: string, code: string): Promise<Session> {
    const res = await this.call<Session>("POST", "/v1/auth/login/verify", {
      email, password, code, app: this.opts.app === "authenticator" ? "authenticator" : "pass", device: this.opts.device === "windows" || this.opts.device === "linux" ? "web" : this.opts.device,
    });
    return { accessToken: res.accessToken, refreshToken: res.refreshToken };
  }

  /** Moves a version 1 account to OPAQUE with the same password. Returns the recovery key text to save. */
  async upgrade(session: Session, password: string) {
    await opaque.ready;
    const reg = opaque.client.startRegistration({ password });
    const s = await this.call<{ registrationResponse: string }>("POST", "/v2/upgrade/start", { password, registrationRequest: reg.registrationRequest }, session.accessToken);
    const fin = opaque.client.finishRegistration({
      clientRegistrationState: reg.clientRegistrationState, registrationResponse: s.registrationResponse, password, keyStretching,
    });
    const id = (await this.call<{ id: string }>("GET", "/v2/account", undefined, session.accessToken)).id;
    const keys = newAccountKeys();
    const res = await this.call<{ account: Account }>("POST", "/v2/upgrade/finish", {
      password, registrationRecord: fin.registrationRecord, ...signupKeys(keys, id, fin.exportKey),
    }, session.accessToken);
    return { account: res.account, accountKey: keys.accountKey, recoveryKey: recoveryKeyText(keys.recoveryKey) };
  }

  // ----- fresh password check (§4.4)

  async reauth(session: Session, password: string): Promise<string> {
    return (await this.reauthWithKey(session, password)).reauthToken;
  }

  /** The fresh check, plus OPAQUE's export key, which reopens the password slot on this device. */
  private async reauthWithKey(session: Session, password: string): Promise<{ reauthToken: string; exportKey: string }> {
    await opaque.ready;
    const c = opaque.client.startLogin({ password });
    const s = await this.call<{ loginId: string; loginResponse: string }>("POST", "/v2/reauth/start", { startLoginRequest: c.startLoginRequest }, session.accessToken);
    const r = opaque.client.finishLogin({ clientLoginState: c.clientLoginState, loginResponse: s.loginResponse, password, keyStretching });
    if (!r) throw new AccountError(401, "login_failed", "Wrong password.");
    const { reauthToken } = await this.call<{ reauthToken: string }>("POST", "/v2/reauth/finish", { loginId: s.loginId, finishLoginRequest: r.finishLoginRequest }, session.accessToken);
    return { reauthToken, exportKey: r.exportKey };
  }

  private async register(base: string, auth: Record<string, string>, accountId: string, accountKey: Uint8Array, password: string, token?: string, extra: Record<string, unknown> = {}) {
    const reg = opaque.client.startRegistration({ password });
    const s = await this.call<{ registrationResponse: string }>("POST", `${base}/start`, { ...auth, registrationRequest: reg.registrationRequest }, token);
    const fin = opaque.client.finishRegistration({
      clientRegistrationState: reg.clientRegistrationState, registrationResponse: s.registrationResponse, password, keyStretching,
    });
    return this.call<Record<string, unknown>>("POST", `${base}/finish`, {
      ...auth, ...extra, registrationRecord: fin.registrationRecord, passwordSlot: seal(encKey(fin.exportKey), accountKey, aad.password(accountId)),
    }, token);
  }

  /** New password; the account key, and everything under it, stays. Signs other devices out. */
  async changePassword(signedIn: { session: Session; account: Account }, currentPassword: string, newPassword: string): Promise<Session> {
    const { reauthToken, exportKey } = await this.reauthWithKey(signedIn.session, currentPassword);
    // Opened again from the current password, so this works after a reload too
    const accountKey = this.unlock(signedIn.account, exportKey);
    const res = await this.register("/v2/password", { reauthToken }, signedIn.account.id, accountKey, newPassword, signedIn.session.accessToken);
    return { accessToken: res.accessToken as string, refreshToken: res.refreshToken as string };
  }

  // ----- product keys (§5.4)

  /** Seals a product's root key (Pass's account key, say) under the account key, so the recovery key reaches it too. */
  async setProductKey(signedIn: SignedIn, product: Product, key: Uint8Array): Promise<Account> {
    const envelope = seal(signedIn.accountKey, key, aad.product(product, signedIn.account.id));
    await this.call("PUT", `/v2/product-keys/${product}`, { envelope }, signedIn.session.accessToken);
    return { ...signedIn.account, productKeys: { ...signedIn.account.productKeys, [product]: envelope } };
  }

  /** The product's root key, or null if it was never stored. Throws if it was sealed under another account key. */
  openProductKey(signedIn: { account: Account; accountKey: Uint8Array }, product: Product): Uint8Array | null {
    const envelope = signedIn.account.productKeys?.[product];
    return envelope ? open(signedIn.accountKey, envelope, aad.product(product, signedIn.account.id)) : null;
  }

  /** Whether this Cloud has version 2 accounts turned on (its /v2 routes exist). */
  async available(): Promise<boolean> {
    try {
      const res = await this.fetcher(`${this.base}/v2/signup/challenge`, { method: "GET" });
      // A page served in its place (an app's fallback HTML, say) doesn't count
      return res.ok && typeof (await res.json().catch(() => null))?.challenge === "string";
    } catch {
      return false;
    }
  }

  // ----- recovery with the recovery key (§4.5)

  /**
   * Checks the recovery key. With a confirmed recovery address the first call emails a code ("code_sent"); call
   * again with it. Then choose a new password with [finishRecovery].
   */
  async startRecovery(name: string, recoveryKey: string, code?: string) {
    const key = parseRecoveryKey(recoveryKey);
    if (!key) throw new AccountError(400, "recovery_key_invalid", "That isn't a recovery key. Check it and try again.");
    const res = await this.call<{ status: "code_sent" | "verified"; accountId?: string; recoverySlot?: Envelope; recoveryToken?: string }>(
      "POST", "/v2/recover/start", { name, recoveryAuthKey: b64(recoveryAuthKey(key)), code },
    );
    if (res.status === "code_sent") return { status: "code_sent" as const };
    let accountKey: Uint8Array;
    try {
      accountKey = open(key, res.recoverySlot!, aad.recovery(res.accountId!));
    } catch {
      throw new AccountError(400, "recovery_failed", "That recovery key doesn't match this account.");
    }
    return { status: "verified" as const, accountId: res.accountId!, recoveryToken: res.recoveryToken!, accountKey };
  }

  async finishRecovery(recovery: { accountId: string; recoveryToken: string; accountKey: Uint8Array }, newPassword: string): Promise<SignedIn> {
    const res = await this.register("/v2/recover/password", { recoveryToken: recovery.recoveryToken }, recovery.accountId, recovery.accountKey, newPassword, undefined, this.who());
    return { session: { accessToken: res.accessToken as string, refreshToken: res.refreshToken as string }, account: res.account as Account, accountKey: recovery.accountKey };
  }

  // ----- account settings

  getAccount(session: Session): Promise<Account> {
    return this.call("GET", "/v2/account", undefined, session.accessToken);
  }

  async claimUsername(session: Session, name: string, domain: Domain): Promise<Account> {
    return (await this.call<{ account: Account }>("POST", "/v2/username", { name, domain }, session.accessToken)).account;
  }

  async addAddress(session: Session, name: string, domain: Domain): Promise<Address[]> {
    return (await this.call<{ addresses: Address[] }>("POST", "/v2/addresses", { name, domain }, session.accessToken)).addresses;
  }

  async setMainAddress(session: Session, id: string): Promise<Address[]> {
    return (await this.call<{ addresses: Address[] }>("POST", `/v2/addresses/${id}/main`, {}, session.accessToken)).addresses;
  }

  async turnOffAddress(session: Session, id: string): Promise<Address[]> {
    return (await this.call<{ addresses: Address[] }>("DELETE", `/v2/addresses/${id}`, undefined, session.accessToken)).addresses;
  }

  async setRecoveryEmail(session: Session, password: string, email: string): Promise<void> {
    const reauthToken = await this.reauth(session, password);
    await this.call("POST", "/v2/recovery-email", { reauthToken, email }, session.accessToken);
  }

  async verifyRecoveryEmail(session: Session, code: string): Promise<Account> {
    return (await this.call<{ account: Account }>("POST", "/v2/recovery-email/verify", { code }, session.accessToken)).account;
  }

  async deleteAccount(session: Session, password: string): Promise<void> {
    const reauthToken = await this.reauth(session, password);
    await this.call("DELETE", "/v2/account", { reauthToken }, session.accessToken);
  }

  async refresh(session: Session): Promise<Session> {
    return this.call("POST", "/v1/auth/refresh", { refreshToken: session.refreshToken });
  }

  async signOut(session: Session): Promise<void> {
    await this.call("POST", "/v1/auth/logout", { refreshToken: session.refreshToken }).catch(() => undefined);
  }
}

export { canonical };
