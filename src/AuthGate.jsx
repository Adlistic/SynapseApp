import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { initUpdater } from "./updater.js";
import { useLicense, TrialEnded } from "./license.jsx";

// Synapse is a HyperVoice Suite app: it gates on the user's HyperVoice account
// having suite access (Pro / Lifetime). This wraps the whole app — children only
// render once entitlement is confirmed.
//
// States:
//   checking  — verifying the linked account (or first load)
//   signin    — no linked account; show "Sign in with HyperVoice"
//   free      — linked, but the account has no suite access (upsell)
//   ok        — entitled; render the app
//
// Offline grace: the last good entitlement is cached; if the network is
// unreachable we honor a recent cached "ok" so a connectivity blip doesn't lock
// the user out.

const ENT_CACHE_KEY = "synapse.ent.v1";
const GRACE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const PRICING_URL = "https://hypervoice.app/#pricing";

function readCache() {
  try {
    const raw = localStorage.getItem(ENT_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function writeCache(ent) {
  try {
    localStorage.setItem(ENT_CACHE_KEY, JSON.stringify({ ts: Date.now(), ent }));
  } catch {
    /* ignore */
  }
}

// No HyperVoice sign-in wall (2026-11-16 decision). Since Dec 2026 the app is
// sold on the Microsoft Store ($19.99 once, with a free trial); that licence is
// checked in FreeShell below (license.jsx). The sign-in gate is kept so
// HyperVoice-account extras can be gated later.
const FREE_FOR_ALL = true;

export default function AuthGate({ children }) {
  if (FREE_FOR_ALL) return <FreeShell>{children}</FreeShell>;
  return <SignInGate>{children}</SignInGate>;
}

function FreeShell({ children }) {
  const started = useRef(false);
  useEffect(() => {
    if (!started.current) {
      started.current = true;
      initUpdater();
    }
  }, []);
  // Store build only: a free trial that has run out shows the buy screen.
  // Decided once per launch: the app waits for the first licence read (it's
  // local and quick; 3 s at most), and a trial that ends while the app is open
  // never closes your running sessions. Buying from the screen lets you in.
  const lic = useLicense();
  const [timedOut, setTimedOut] = useState(false);
  const decided = useRef(null); // "app" | "wall"
  useEffect(() => { const t = setTimeout(() => setTimedOut(true), 3000); return () => clearTimeout(t); }, []);
  if (decided.current !== "app") {
    if (lic === null && !timedOut) return null;
    if (lic?.state === "expired") { decided.current = "wall"; return <TrialEnded />; }
    decided.current = "app";
  }
  return children;
}

function SignInGate({ children }) {
  const [phase, setPhase] = useState("checking");
  const [ent, setEnt] = useState(null);
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false); // sign-in opened in browser
  const checkedUpdates = useRef(false);

  const evaluate = useCallback(async () => {
    setPhase((p) => (p === "ok" ? "ok" : "checking"));
    try {
      const e = await invoke("get_entitlement");
      if (!e || e.linked === false) {
        setOffline(false);
        setPhase("signin");
        return;
      }
      if (e.suite_access) {
        setOffline(false);
        setEnt(e);
        writeCache(e);
        setWaiting(false);
        setPhase("ok");
        return;
      }
      // suite_access is false. Only an AUTHORITATIVE response (clean 200 with a
      // parsed JSON body) may downgrade the user to the upsell wall. A 5xx, a
      // captive-portal HTML page, or any unparsed/unexpected body is treated as
      // "unknown" — falling through to the cached-entitlement path below so a
      // transient HyperVoice outage can't lock a paying customer out of an app
      // they already own.
      if (e.http_status === 200 && e.parsed) {
        setOffline(false);
        setEnt(e);
        setPhase("free");
        return;
      }
      throw new Error(`indeterminate entitlement (status ${e.http_status})`);
    } catch {
      // Network/back-end unreachable — fall back to a recent cached "ok".
      const cached = readCache();
      if (cached && cached.ent && cached.ent.suite_access && Date.now() - cached.ts < GRACE_MS) {
        setEnt(cached.ent);
        setOffline(true);
        setPhase("ok");
      } else {
        // Distinguish "no account" from "couldn't reach the server" so a
        // previously signed-in user on a dead connection isn't told to sign in
        // with no explanation.
        setOffline(true);
        setPhase("signin");
      }
    }
  }, []);

  // Initial check.
  useEffect(() => {
    evaluate();
  }, [evaluate]);

  // Re-check when the deep-link claim lands (account just linked).
  useEffect(() => {
    const un = listen("hv-auth-claimed", () => {
      setWaiting(false);
      evaluate();
    });
    return () => {
      un.then((f) => f());
    };
  }, [evaluate]);

  // Re-check when the window regains focus (e.g. after finishing in the browser).
  useEffect(() => {
    const onFocus = () => {
      if (phase === "signin" || phase === "free") evaluate();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [phase, evaluate]);

  // Mirror the persisted "skip this version" choice into Rust once on mount,
  // regardless of auth state — the Rust-side checker (which runs even if a
  // sign-in bug blocks the gate, so a broken build can still self-heal via
  // update) waits a few seconds for exactly this.
  useEffect(() => {
    if (!checkedUpdates.current) {
      checkedUpdates.current = true;
      initUpdater();
    }
  }, []);

  const signIn = async () => {
    setBusy(true);
    try {
      await invoke("auth_begin_signin");
      setWaiting(true);
    } catch {
      /* ignore */
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    setBusy(true);
    try {
      await invoke("auth_sign_out");
    } catch {
      /* ignore */
    } finally {
      setBusy(false);
      setEnt(null);
      setPhase("signin");
    }
  };

  const openExternal = (url) => invoke("open_external", { url }).catch(() => {});

  if (phase === "ok") {
    return (
      <>
        {offline && <div className="gate-offline">Offline — using your last verified Suite access</div>}
        {children}
      </>
    );
  }

  return (
    <div className="gate">
      <div className="gate-card">
        <div className="gate-logo"><span className="logo-mark">◆</span> HyperVoice Code</div>
        <div className="gate-sub">Claude Code Workspace · HyperVoice Suite</div>

        {phase === "checking" && <div className="gate-msg">Checking your account…</div>}

        {phase === "signin" && (
          <>
            <div className="gate-msg">
              HyperVoice Code is part of the HyperVoice Suite. Sign in with your HyperVoice account to continue.
            </div>
            {offline && (
              <div className="gate-offline-note">
                ⚠ hypervoice.app couldn't be reached — if you've signed in before, this is
                likely just a connection problem.
              </div>
            )}
            <button className="gate-btn" onClick={signIn} disabled={busy}>
              {waiting ? "Waiting for the browser…" : "Sign in with HyperVoice"}
            </button>
            {offline && (
              <button className="gate-link" onClick={evaluate}>
                ↻ Retry connection
              </button>
            )}
            {waiting && (
              <button className="gate-link" onClick={evaluate}>
                I've finished signing in — re-check
              </button>
            )}
          </>
        )}

        {phase === "free" && (
          <>
            <div className="gate-msg">
              {ent?.email ? <>Signed in as <b>{ent.email}</b>. </> : null}
              Your plan doesn't include Suite access. Upgrade to HyperVoice Pro or Lifetime to use HyperVoice Code.
            </div>
            <button
              className="gate-btn"
              onClick={() => openExternal(ent?.customer_portal_url || PRICING_URL)}
            >
              Upgrade HyperVoice
            </button>
            <button className="gate-link" onClick={evaluate} disabled={busy}>
              I've upgraded — re-check
            </button>
            <button className="gate-link" onClick={signOut} disabled={busy}>
              Use a different account
            </button>
          </>
        )}
      </div>
    </div>
  );
}
