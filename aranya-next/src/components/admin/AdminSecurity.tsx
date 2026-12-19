"use client";

import * as React from "react";
import { AIcon } from "./AdminPrimitives";
import { confirmTwoFactor, me, startTwoFactorSetup, turnOffTwoFactor, type TwoFactorSetup } from "@/lib/api/auth";

// Aranya Ceylon — ADMIN "Security": the signed-in admin's own two-step
// verification (pre-production audit #41). Built only from the console's
// existing classes (ad-pagehd, ad-card, ad-field, ad-btn, pill).

type Phase =
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "confirm-password"; purpose: "enable" | "disable" }
  | { kind: "scan"; setup: TwoFactorSetup }
  | { kind: "codes"; codes: string[] };

const errorText = (e: unknown) => (e as Error)?.message || "Something went wrong. Please try again.";
const groups = (secret: string) => secret.replace(/(.{4})/g, "$1 ").trim();
const mono: React.CSSProperties = { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", letterSpacing: ".06em" };
const linkBtn: React.CSSProperties = { background: "none", border: 0, padding: 0, cursor: "pointer", fontSize: 13, fontWeight: 600, color: "var(--ad-muted)" };

function ErrorNote({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--neg)", background: "rgba(192,73,47,.08)", border: "1px solid rgba(192,73,47,.25)", borderRadius: 9, padding: "9px 12px" }}>
      <AIcon name="alert" size={15} stroke="var(--neg)" />{text}
    </div>
  );
}

export function AdminSecurity({ demo = false }: { demo?: boolean }) {
  const [phase, setPhase] = React.useState<Phase>({ kind: "loading" });
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [password, setPassword] = React.useState("");
  const [code, setCode] = React.useState("");
  const [useRecovery, setUseRecovery] = React.useState(false);
  const [copied, setCopied] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (demo) { setPhase({ kind: "off" }); return; }
    let alive = true;
    me()
      .then((u) => { if (alive) setPhase({ kind: u?.twoFactorEnabled ? "on" : "off" }); })
      .catch((e) => { if (alive) { setError(errorText(e)); setPhase({ kind: "off" }); } });
    return () => { alive = false; };
  }, [demo]);

  const reset = (next: Phase) => { setPhase(next); setPassword(""); setCode(""); setUseRecovery(false); setError(null); };
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const copy = async (label: string, text: string) => {
    try { await navigator.clipboard.writeText(text); setCopied(label); window.setTimeout(() => setCopied(null), 1800); } catch { /* clipboard blocked: the text stays selectable */ }
  };
  const second = () => (useRecovery ? { recoveryCode: code.trim() } : { totpCode: code.replace(/\s/g, "") });

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (phase.kind !== "confirm-password") return;
    void run(async () => {
      if (phase.purpose === "enable") {
        const setup = await startTwoFactorSetup(password);
        setPassword(""); setCode("");
        setPhase({ kind: "scan", setup });
      } else {
        await turnOffTwoFactor(password, second());
        reset({ kind: "off" });
      }
    });
  };
  const submitCode = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const { recoveryCodes } = await confirmTwoFactor(code.replace(/\s/g, ""));
      setCode("");
      setPhase({ kind: "codes", codes: recoveryCodes });
    });
  };

  const enabled = phase.kind === "on" || phase.kind === "codes" || (phase.kind === "confirm-password" && phase.purpose === "disable");
  const codeInput = (recovery: boolean) => (
    <input
      key={recovery ? "recovery" : "totp"}
      className="ad-input" value={code} onChange={(e) => setCode(e.target.value)} required style={mono}
      {...(recovery
        ? { placeholder: "XXXX-XXXX-XXXX-XXXX", autoComplete: "off", autoCapitalize: "characters", spellCheck: false, maxLength: 40 }
        : { placeholder: "123 456", inputMode: "numeric" as const, autoComplete: "one-time-code", pattern: "[0-9 ]{6,7}", maxLength: 7 })}
    />
  );

  return (
    <div>
      <div className="ad-pagehd">
        <div>
          <div className="ad-eyebrow">Account</div>
          <h1 className="ad-title" style={{ marginTop: 6 }}>Security</h1>
          <p className="ad-sub">Protect your console sign-in with a code from an authenticator app.</p>
        </div>
      </div>

      <div className="ad-card" style={{ maxWidth: 640 }}>
        <div className="ad-card-h">
          <div className="ad-card-t">Two-step verification</div>
          {phase.kind !== "loading" && <span className={"pill " + (enabled ? "active" : "draft")}>{enabled ? "On" : "Off"}</span>}
        </div>
        <div className="ad-card-b" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {phase.kind === "loading" && <p className="ad-hint">Checking your account…</p>}

          {demo && phase.kind !== "loading" && (
            <p style={{ fontSize: 13.5, color: "var(--ad-muted)" }}>Two-step verification is available once you sign in with a real admin account.</p>
          )}

          {!demo && phase.kind === "off" && (<>
            <p style={{ fontSize: 13.5, color: "var(--ad-muted)", lineHeight: 1.6 }}>
              When this is on, signing in to the console needs your password <b>and</b> a 6-digit code from an authenticator app such as Google Authenticator, 1Password or Authy, so a stolen password alone is not enough.
            </p>
            <ErrorNote text={error} />
            <div><button className="ad-btn ad-btn-green" onClick={() => reset({ kind: "confirm-password", purpose: "enable" })}>Turn on two-step verification</button></div>
          </>)}

          {phase.kind === "on" && (<>
            <p style={{ fontSize: 13.5, color: "var(--ad-muted)", lineHeight: 1.6 }}>
              Signing in needs your password and a code from your authenticator app. If you lose your phone, sign in with one of your recovery codes, or ask another SUPERADMIN to reset it.
            </p>
            <ErrorNote text={error} />
            <div><button className="ad-btn ad-btn-ghost" onClick={() => reset({ kind: "confirm-password", purpose: "disable" })}>Turn off</button></div>
          </>)}

          {phase.kind === "confirm-password" && (
            <form onSubmit={submitPassword} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ fontSize: 13.5, color: "var(--ad-muted)" }}>
                {phase.purpose === "enable" ? "Confirm it's you before setting up a new authenticator." : "Confirm it's you to turn off two-step verification."}
              </p>
              <div className="ad-field">
                <label className="ad-label">Your password</label>
                <input className="ad-input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" autoFocus required />
              </div>
              {phase.purpose === "disable" && (
                <div className="ad-field">
                  <label className="ad-label">{useRecovery ? "Recovery code" : "Authenticator code"}</label>
                  {codeInput(useRecovery)}
                  <button type="button" style={{ ...linkBtn, alignSelf: "flex-start", marginTop: 6 }} onClick={() => { setUseRecovery((v) => !v); setCode(""); }}>
                    {useRecovery ? "Use authenticator code" : "Use a recovery code instead"}
                  </button>
                </div>
              )}
              <ErrorNote text={error} />
              <div style={{ display: "flex", gap: 10 }}>
                <button type="submit" className={"ad-btn " + (phase.purpose === "enable" ? "ad-btn-green" : "ad-btn-danger")} disabled={busy} style={{ opacity: busy ? 0.7 : 1 }}>
                  {busy ? "Checking…" : phase.purpose === "enable" ? "Continue" : "Turn off two-step verification"}
                </button>
                <button type="button" className="ad-btn ad-btn-ghost" onClick={() => reset({ kind: phase.purpose === "enable" ? "off" : "on" })}>Cancel</button>
              </div>
            </form>
          )}

          {phase.kind === "scan" && (
            <form onSubmit={submitCode} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ fontSize: 13.5, color: "var(--ad-muted)", lineHeight: 1.6 }}>
                <b>1.</b> In your authenticator app, add an account and enter this setup key (time-based). On a phone with the app installed you can tap <i>Open in authenticator app</i> instead.
              </p>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", background: "var(--ad-soft)", border: "1px solid var(--ad-line)", borderRadius: 10, padding: "12px 14px" }}>
                <span style={{ ...mono, fontSize: 15, fontWeight: 700, color: "var(--ad-ink)", wordBreak: "break-all", flex: 1, minWidth: 200 }}>{groups(phase.setup.secret)}</span>
                <button type="button" className="ad-btn ad-btn-ghost ad-btn-sm" onClick={() => copy("key", phase.setup.secret)}>
                  <AIcon name={copied === "key" ? "check" : "copy"} size={14} stroke="var(--ad-muted)" />{copied === "key" ? "Copied" : "Copy key"}
                </button>
                <a className="ad-btn ad-btn-ghost ad-btn-sm" href={phase.setup.otpauthUri} style={{ textDecoration: "none" }}>
                  <AIcon name="external" size={14} stroke="var(--ad-muted)" />Open in authenticator app
                </a>
              </div>
              <p style={{ fontSize: 13.5, color: "var(--ad-muted)" }}><b>2.</b> Enter the 6-digit code the app now shows.</p>
              <div className="ad-field">
                <label className="ad-label">Authenticator code</label>
                {codeInput(false)}
              </div>
              <ErrorNote text={error} />
              <div style={{ display: "flex", gap: 10 }}>
                <button type="submit" className="ad-btn ad-btn-green" disabled={busy} style={{ opacity: busy ? 0.7 : 1 }}>{busy ? "Checking…" : "Turn on"}</button>
                <button type="button" className="ad-btn ad-btn-ghost" onClick={() => reset({ kind: "off" })}>Cancel</button>
              </div>
            </form>
          )}

          {phase.kind === "codes" && (<>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600, color: "var(--ad-ink)" }}>
              <AIcon name="check" size={16} stroke="#1D9E75" />Two-step verification is on.
            </div>
            <p style={{ fontSize: 13.5, color: "var(--ad-muted)", lineHeight: 1.6 }}>
              Save these recovery codes somewhere safe, such as your password manager. Each one signs you in once if you lose your phone. <b>They will not be shown again.</b>
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 8, background: "var(--ad-soft)", border: "1px solid var(--ad-line)", borderRadius: 10, padding: "12px 14px" }}>
              {phase.codes.map((c) => <span key={c} style={{ ...mono, fontSize: 13.5, fontWeight: 600, color: "var(--ad-ink)" }}>{c}</span>)}
            </div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button className="ad-btn ad-btn-ghost ad-btn-sm" onClick={() => copy("codes", phase.codes.join("\n"))}>
                <AIcon name={copied === "codes" ? "check" : "copy"} size={14} stroke="var(--ad-muted)" />{copied === "codes" ? "Copied" : "Copy codes"}
              </button>
              <button className="ad-btn ad-btn-green ad-btn-sm" onClick={() => reset({ kind: "on" })}>I&apos;ve saved them</button>
            </div>
          </>)}
        </div>
      </div>
    </div>
  );
}
