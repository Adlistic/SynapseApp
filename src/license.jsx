// HyperVoice Code licence: a 7-day free trial, then a one-time purchase of
// $19.99 on hypervoice.app (Lemon Squeezy), or free with an active HyperVoice
// subscription (Pro, or a Lifetime licence).
//
// Rust (trial.rs) keeps the trial clock; only the Store build is ever gated.
// Ownership lives on the HyperVoice account: buying goes through the same
// "Sign in with HyperVoice" link (with the matching code), then on to the
// checkout, so the purchase lands on the account this PC is linked to.
// Shared by the trial chip in the top bar and the "trial ended" screen.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";

const HV_PRICING = "https://hypervoice.app/#pricing";
const PRICE = "$19.99";
const FULL = { state: "full", days_left: null };

// This person had HyperVoice Code while it was free (before 0.3.7), and keeps
// it: the last version the app saw is older than 0.3.7 (or, from builds that
// predate that key, they finished the welcome tour). The Rust side records
// them as "legacy" once, on the first run of a paid version; after that the
// version key says 0.3.7+, so clearing the trial record doesn't make anyone
// legacy.
const PAID_SINCE = [0, 3, 7];
const olderThanPaid = (v) => {
  const p = String(v).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((p[i] || 0) !== PAID_SINCE[i]) return (p[i] || 0) < PAID_SINCE[i];
  return false;
};
const hadPriorUse = () => {
  try {
    const v = localStorage.getItem("synapse2.lastVersion");
    if (v) return olderThanPaid(v);
    return localStorage.getItem("synapse2.toured.v1") != null;
  } catch { return false; }
};

let current = null; // null = not read yet
const subs = new Set();
const set = (v) => { current = v; subs.forEach((f) => f()); };
let inflight = null;

// A read that hangs gives up, so the buttons never spin forever. Can't read
// it: never lock anyone out.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

// ── HyperVoice subscription ────────────────────────────────────────────────
// The last good answer is cached for 14 days so an offline launch, or a
// HyperVoice outage, doesn't lock a subscriber out.
const HV_CACHE = "hvc.hvunlock.v1";
const HV_GRACE_MS = 14 * 24 * 3600_000;
const readHvCache = () => {
  try {
    const c = JSON.parse(localStorage.getItem(HV_CACHE) || "null");
    const age = Date.now() - (c?.ts || 0);
    // A timestamp from the future is a hand-edited cache: ignore it.
    return c && c.ok && age < HV_GRACE_MS && age > -5 * 60_000 ? c : null;
  } catch { return null; }
};
const writeHvCache = (v) => { try { v ? localStorage.setItem(HV_CACHE, JSON.stringify(v)) : localStorage.removeItem(HV_CACHE); } catch { /* ignore */ } };
// Unlocks: HyperVoice Code bought on this account, or an active Pro
// (incl. cancelled-but-paid-up, resolved server-side) or Lifetime. HyperVoice's
// own free trial doesn't count: it would just chain two trials. Newer servers
// say so directly (suite_paid / lifetime); older ones only give the status,
// where a Pro trial reads "on_trial".
const hvUnlocks = (e) => {
  if (!e) return false;
  // Only a token linked through HyperVoice Code's own sign-in (which shows the
  // matching code) counts; one from another app's sign-in doesn't.
  if (typeof e.token_app === "string" && e.token_app !== "synapse") return false;
  if (e.hvcode_owned === true) return true;
  if (!e.suite_access) return false;
  if (typeof e.suite_paid === "boolean") return e.suite_paid;
  return e.lifetime === true || e.status !== "on_trial";
};

// "ok" | "no" (authoritative: linked, but no subscription) | "unlinked" | "unknown"
async function checkHv() {
  try {
    const e = await withTimeout(invoke("get_entitlement"), 10_000);
    if (!e || e.linked === false) { writeHvCache(null); return { r: "unlinked" }; }
    if (hvUnlocks(e)) {
      writeHvCache({ ok: true, ts: Date.now() });
      return { r: "ok", email: e.email || null };
    }
    if (e.http_status === 200 && e.parsed) { writeHvCache(null); return { r: "no", email: e.email || null }; }
    return { r: "unknown" };
  } catch { return { r: "unknown" }; }
}
const viaHv = (email) => ({ ...FULL, via: "hypervoice", email });
// The account this PC is linked to, when known (for "no purchase on x" messages).
let linkedEmail = null;

// The HyperVoice check is a network call: on window focus it runs at most
// every 10 minutes (launch, sign-in and "I've already bought it" always run it).
let hvCheckedAt = 0;
let lastHv = null;
export function refreshLicense({ throttle = false } = {}) {
  inflight ??= (async () => {
    let l;
    try { l = await withTimeout(invoke("get_license", { priorUse: hadPriorUse() }), 10_000); } catch { l = current || FULL; }
    if (!l || !l.state || l.state === "full") { set({ ...(l || FULL) }); return; }
    // The cache only counts while an account is actually linked on this PC.
    const linked = await invoke("auth_is_linked").catch(() => false);
    const cached = linked ? readHvCache() : null;
    if (cached) set(viaHv(cached.email));
    else set({ ...l, linked, hvChecking: linked && l.state === "expired" });
    let hv;
    if (!linked) hv = { r: "unlinked" };
    else if (throttle && lastHv && Date.now() - hvCheckedAt < 10 * 60_000) hv = lastHv;
    else { hv = await checkHv(); hvCheckedAt = Date.now(); lastHv = hv; }
    if (hv.email) linkedEmail = hv.email;
    if (hv.r === "ok") set(viaHv(hv.email));
    else if (hv.r === "unknown" && cached) set(viaHv(cached.email)); // offline: keep the grace
    else set({ ...l, linked, hvChecking: false, checked: hv.r });
  })().finally(() => { inflight = null; });
  return inflight;
}

export function useLicense() {
  const lic = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => current);
  useEffect(() => {
    if (current === null) refreshLicense();
    // A purchase or a new HyperVoice subscription lands while we're in the
    // background; re-check when the window comes back.
    const onFocus = () => refreshLicense({ throttle: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  return lic;
}

const openUrl = (url) => invoke("open_external", { url }).catch(() => {});
const daysText = (d) => (d == null ? "Free trial" : d <= 0 ? "Trial ends today" : `Trial: ${d} ${d === 1 ? "day" : "days"} left`);

// Sign in with HyperVoice: opens the browser, polls until linked (10 min max).
// With buy, the browser goes on to the checkout once linked, and the app then
// waits for the purchase to show up on the account (30 min max).
function useHvSignIn() {
  // idle | waiting | checking | paying | no | expired | error
  const [phase, setPhase] = useState("idle");
  const [intent, setIntent] = useState(null); // "buy" | "signin"
  const [email, setEmail] = useState(null);
  const [errText, setErrText] = useState(null);
  const [code, setCode] = useState(null);
  const timer = useRef(null);
  const stop = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => () => { stop(); invoke("hv_link_cancel").catch(() => {}); }, []);
  const waitForPurchase = () => {
    setPhase("paying");
    const until = Date.now() + 30 * 60_000;
    const tick = async () => {
      const hv = await checkHv();
      if (hv.r === "ok") { set(viaHv(hv.email)); setPhase("idle"); return; }
      if (Date.now() > until) { setPhase("no"); return; }
      timer.current = setTimeout(tick, 5000);
    };
    timer.current = setTimeout(tick, 5000);
  };
  const start = async (buy = false) => {
    stop();
    setErrText(null);
    setIntent(buy ? "buy" : "signin");
    try { setCode(await invoke("hv_link_start", { buy })); } catch { setPhase("error"); return; }
    setPhase("waiting");
    const until = Date.now() + 10 * 60_000;
    const tick = async () => {
      let r = "pending";
      try { r = await invoke("hv_link_poll"); } catch (e) { r = "error"; setErrText(typeof e === "string" ? e : null); }
      if (r === "linked") {
        setPhase("checking");
        const hv = await checkHv();
        setEmail(hv.email || null);
        if (hv.email) linkedEmail = hv.email;
        if (hv.r === "ok") { set(viaHv(hv.email)); setPhase("idle"); }
        else if (buy && hv.r !== "unlinked") waitForPurchase();
        else setPhase(hv.r === "no" ? "no" : "error");
        return;
      }
      if (r === "expired" || r === "error" || Date.now() > until) { setPhase(r === "error" ? "error" : "expired"); return; }
      timer.current = setTimeout(tick, 2000);
    };
    timer.current = setTimeout(tick, 2000);
  };
  const cancel = () => { stop(); invoke("hv_link_cancel").catch(() => {}); setPhase("idle"); };
  return { phase, intent, email, errText, code, start, cancel };
}

// The buy / sign-in card. mode "ended" fills the window; "trial" is a dialog.
// The sign-in state (hv) lives in the caller, so closing the dialog (a click
// outside it while switching back from the browser) doesn't drop a sign-in or
// purchase in progress; only Cancel stops it.
function LicenseCard({ mode, onClose, hv }) {
  const lic = useLicense();
  const [checking, setChecking] = useState(false);
  const [rechecked, setRechecked] = useState(false);
  const ended = mode === "ended";
  const cardRef = useRef(null);
  // Keep Tab inside the dialog.
  const onKeyDown = (e) => {
    if (e.key !== "Tab" || ended) return;
    const f = [...(cardRef.current?.querySelectorAll("button:not([disabled])") || [])];
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  useEffect(() => {
    if (ended) return;
    const c = cardRef.current;
    const b = c?.querySelector(".trial-primary") || c?.querySelector("button.link-btn") || c?.querySelector(".modal-x");
    b?.focus();
  }, []);
  const who = hv.email || linkedEmail;
  const recheck = async () => {
    setChecking(true); await refreshLicense(); setChecking(false); setRechecked(true);
  };
  return (
    <div className="trial-card" ref={cardRef} role="dialog" aria-modal={ended ? undefined : "true"} aria-labelledby="trial-title" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
      <div className="trial-card-head">
        <div className="logo"><span className="logo-mark">◆</span> HyperVoice Code</div>
        {onClose && <button className="modal-x" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>}
      </div>
      <h1 id="trial-title">{ended ? "Your free trial has ended" : daysText(lic?.days_left)}</h1>
      <p>{ended ? "Buy HyperVoice Code to keep using it. " : ""}It's one payment of {PRICE}, with no subscription, and every update included. It's free with a HyperVoice Pro or Lifetime plan.</p>
      {ended && <p className="trial-sub">Your sessions, conversations and settings are all still here.</p>}

      {lic?.hvChecking ? (
        <p className="trial-sub" role="status">Checking your HyperVoice account…</p>
      ) : hv.phase === "waiting" ? (
        <div className="trial-sub" role="status">
          <p>{hv.intent === "buy"
            ? "Sign in or create your HyperVoice account in your browser. The page will show this code: check it matches, click Link this PC, and you'll go on to payment."
            : "Finish signing in in your browser. The page will show this code: check it matches, then click Link this PC."}</p>
          {hv.code && <div className="trial-code">{hv.code}</div>}
          <p><span className="trial-spin" aria-hidden="true" /> This updates by itself. <button className="link-btn" onClick={() => hv.start(hv.intent === "buy")}>Open the page again</button> · <button className="link-btn" onClick={hv.cancel}>Cancel</button></p>
        </div>
      ) : hv.phase === "checking" ? (
        <p className="trial-sub" role="status">Signed in. Checking your account…</p>
      ) : hv.phase === "paying" ? (
        <div className="trial-sub" role="status">
          <p><span className="trial-spin" aria-hidden="true" /> Signed in{who ? ` as ${who}` : ""}. Finish paying in your browser: HyperVoice Code unlocks by itself a few seconds after.</p>
          <p><button className="link-btn" onClick={() => hv.start(true)}>Start again</button> · <button className="link-btn" onClick={hv.cancel}>Cancel</button></p>
        </div>
      ) : (
        <>
          <button className="trial-primary" onClick={() => hv.start(true)}>Buy for {PRICE}</button>
          <div className="trial-hv">
            <div className="trial-hv-title">Bought it already, or have HyperVoice Pro?</div>
            <p className="trial-sub">Sign in with the HyperVoice account you bought it with, or the one with your Pro or Lifetime plan.</p>
            <button className="trial-secondary" onClick={() => hv.start(false)}>Sign in with HyperVoice</button>
            {hv.phase === "no" && (
              <p className="trial-err" role="alert">
                {hv.intent === "buy"
                  ? `We haven't seen a payment on ${who || "that account"} yet. If you paid, sign in again in a minute.`
                  : `${who || "That account"} hasn't bought HyperVoice Code and has no active HyperVoice plan.`}{" "}
                <button className="link-btn" onClick={() => openUrl(HV_PRICING)}>See HyperVoice plans</button>
              </p>
            )}
            {hv.phase === "expired" && <p className="trial-err" role="alert">The sign-in timed out. Try again.</p>}
            {hv.phase === "error" && <p className="trial-err" role="alert">{hv.errText || "Couldn't reach HyperVoice. Check your connection and try again."}</p>}
          {ended && lic?.linked && (
            <>
              <button className="link-btn trial-recheck" disabled={checking} onClick={recheck}>{checking ? "Checking…" : "Bought it just now? Check again"}</button>
              {rechecked && !checking && lic?.state === "expired" && (
                <p className="trial-sub" role="status">
                  {lic?.checked === "unknown"
                    ? "Couldn't reach HyperVoice. Check your connection and try again."
                    : `We don't see a purchase on ${linkedEmail || "the account this PC is signed in to"}. If you bought it with another account, sign in with that one.`}
                </p>
              )}
            </>
          )}
          </div>
        </>
      )}
    </div>
  );
}

// Top-bar chip while the trial runs: opens the buy / HyperVoice dialog.
export function TrialChip() {
  const lic = useLicense();
  const hv = useHvSignIn();
  const [open, setOpen] = useState(false);
  const chipRef = useRef(null);
  const close = () => { setOpen(false); chipRef.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (!lic || lic.state !== "trial") return null;
  const d = lic.days_left;
  return (
    <>
      <button
        ref={chipRef}
        className={"usage-chip trial-chip" + (d != null && d <= 2 ? " warn" : "")}
        onClick={() => setOpen(true)}
        title={`${daysText(d)}. Buy HyperVoice Code for ${PRICE} once, or use it free with a HyperVoice Pro or Lifetime plan.`}
      >
        <span className="trial-left">{daysText(d)} · </span>
        {d != null && <span className="trial-left-short">{d > 0 ? `${d}d` : "Last day"} · </span>}
        <span className="trial-buy">Buy</span>
      </button>
      {open && createPortal(
        // Portaled: the topbar's backdrop-filter would trap a fixed overlay.
        <div className="modal-backdrop" onClick={close}>
          <LicenseCard mode="trial" onClose={close} hv={hv} />
        </div>,
        document.body,
      )}
    </>
  );
}

// Full-window screen once the trial has ended.
export function TrialEnded() {
  const hv = useHvSignIn();
  return (
    <div className="trial-ended">
      <LicenseCard mode="ended" hv={hv} />
    </div>
  );
}
