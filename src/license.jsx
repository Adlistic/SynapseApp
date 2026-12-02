// Microsoft Store licence: HyperVoice Code is a paid Store app ($19.99 once)
// with a free trial, and free for anyone with an active HyperVoice
// subscription (Pro, or a Lifetime licence).
//
// Rust (store_license.rs) reads the Store licence; the direct installer and dev
// builds always report "full". When the Store says trial or expired, a linked
// HyperVoice account with suite access unlocks it (hv_auth.rs). Shared by the
// trial chip in the top bar and the "trial ended" screen in AuthGate.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";

const STORE_PAGE = "https://apps.microsoft.com/detail/9P5JSGT2GS4X";
const HV_PRICING = "https://hypervoice.app/#pricing";
const FULL = { state: "full", days_left: null, price: null };

let current = null; // null = not read yet
const subs = new Set();
const set = (v) => { current = v; subs.forEach((f) => f()); };
let inflight = null;
let bought = false; // a purchase this session wins over a stale licence read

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
// Active Pro (incl. cancelled-but-paid-up, resolved server-side) or Lifetime.
// HyperVoice's own free trial doesn't count: it would just chain two trials.
// Newer servers say so directly (suite_paid / lifetime); older ones only give
// the status, where a Pro trial reads "on_trial".
const hvUnlocks = (e) => {
  if (!e || !e.suite_access) return false;
  // Only a token linked through HyperVoice Code's own sign-in (which shows the
  // matching code) counts; one from another app's sign-in doesn't.
  if (typeof e.token_app === "string" && e.token_app !== "synapse") return false;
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

// The HyperVoice check is a network call: on window focus it runs at most
// every 10 minutes (launch, sign-in and "I've already bought it" always run it).
let hvCheckedAt = 0;
let lastHv = null;
export function refreshLicense({ throttle = false } = {}) {
  inflight ??= (async () => {
    let l;
    try { l = await withTimeout(invoke("get_license"), 10_000); } catch { l = current || FULL; }
    if (bought || !l || !l.state) { set(FULL); return; }
    if (l.state === "full") { set({ ...l }); return; }
    const price = current?.price ?? l.price ?? null;
    // The cache only counts while an account is actually linked on this PC.
    const linked = await invoke("auth_is_linked").catch(() => false);
    const cached = linked ? readHvCache() : null;
    if (cached) set(viaHv(cached.email));
    else set({ ...l, price, hvChecking: linked && l.state === "expired" });
    let hv;
    if (!linked) hv = { r: "unlinked" };
    else if (throttle && lastHv && Date.now() - hvCheckedAt < 10 * 60_000) hv = lastHv;
    else { hv = await checkHv(); hvCheckedAt = Date.now(); lastHv = hv; }
    if (hv.r === "ok") set(viaHv(hv.email));
    else if (hv.r === "unknown" && cached) set(viaHv(cached.email)); // offline: keep the grace
    else set({ ...l, price, hvChecking: false });
  })().finally(() => { inflight = null; });
  return inflight;
}

// The Store's localised price, fetched separately (it's a network call).
let priceAsked = false;
function fetchPrice() {
  if (priceAsked) return;
  priceAsked = true;
  invoke("get_store_price")
    .then((p) => { if (p && current) set({ ...current, price: p }); else priceAsked = false; })
    .catch(() => { priceAsked = false; }); // retry on the next focus
}

export function useLicense() {
  const lic = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => current);
  useEffect(() => {
    if (current === null) refreshLicense();
    // Buying in the Store app, a licence sync or a new HyperVoice subscription
    // lands while we're in the background; re-read when the window comes back.
    const onFocus = () => { refreshLicense({ throttle: true }); if (current && current.state !== "full") fetchPrice(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (lic && (lic.state === "trial" || lic.state === "expired")) fetchPrice();
  }, [lic?.state]);
  return lic;
}

// Opens the Store's purchase dialog. Returns null on success or cancel, or an
// error message to show (with the Store-page fallback).
export async function buyApp() {
  try {
    const r = await invoke("buy_app"); // "purchased", "already" or "cancelled"
    if (r === "purchased" || r === "already") {
      // The Store's licence cache can lag the purchase: let them in now.
      bought = true;
      set(FULL);
    }
    return null;
  } catch (e) {
    return typeof e === "string" ? e : "The Microsoft Store couldn't open the purchase.";
  }
}

const openUrl = (url) => invoke("open_external", { url }).catch(() => {});
export const openStorePage = () => openUrl(STORE_PAGE);

const priceText = (lic) => (lic?.price ? lic.price : "$19.99");
const daysText = (d) => (d == null ? "Free trial" : d <= 0 ? "Trial ends today" : `Trial: ${d} ${d === 1 ? "day" : "days"} left`);

// Sign in with HyperVoice: opens the browser, polls until linked (10 min max).
function useHvSignIn() {
  const [phase, setPhase] = useState("idle"); // idle | waiting | checking | no | expired | error
  const [email, setEmail] = useState(null);
  const [errText, setErrText] = useState(null);
  const [code, setCode] = useState(null);
  const timer = useRef(null);
  const stop = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => () => { stop(); invoke("hv_link_cancel").catch(() => {}); }, []);
  const start = async () => {
    stop();
    setErrText(null);
    try { setCode(await invoke("hv_link_start")); } catch { setPhase("error"); return; }
    setPhase("waiting");
    const until = Date.now() + 10 * 60_000;
    const tick = async () => {
      let r = "pending";
      try { r = await invoke("hv_link_poll"); } catch (e) { r = "error"; setErrText(typeof e === "string" ? e : null); }
      if (r === "linked") {
        setPhase("checking");
        const hv = await checkHv();
        setEmail(hv.email || null);
        if (hv.r === "ok") { set(viaHv(hv.email)); setPhase("idle"); }
        else setPhase(hv.r === "no" ? "no" : "error");
        return;
      }
      if (r === "expired" || r === "error" || Date.now() > until) { setPhase(r === "error" ? "error" : "expired"); return; }
      timer.current = setTimeout(tick, 2000);
    };
    timer.current = setTimeout(tick, 2000);
  };
  const cancel = () => { stop(); invoke("hv_link_cancel").catch(() => {}); setPhase("idle"); };
  return { phase, email, errText, code, start, cancel };
}

// The buy / sign-in card. mode "ended" fills the window; "trial" is a dialog.
function LicenseCard({ mode, onClose }) {
  const lic = useLicense();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [checking, setChecking] = useState(false);
  const [stillTrial, setStillTrial] = useState(false);
  const hv = useHvSignIn();
  const ended = mode === "ended";
  return (
    <div className="trial-card" role="dialog" aria-modal={ended ? undefined : "true"} aria-labelledby="trial-title" onClick={(e) => e.stopPropagation()}>
      <div className="trial-card-head">
        <div className="logo"><span className="logo-mark">◆</span> HyperVoice Code</div>
        {onClose && <button className="tab-x" onClick={onClose} title="Close (Esc)" aria-label="Close">✕</button>}
      </div>
      <h1 id="trial-title">{ended ? "Your free trial has ended" : daysText(lic?.days_left)}</h1>
      <p>{ended ? "Buy HyperVoice Code to keep using it. " : ""}It's one payment of {priceText(lic)}, with no subscription, and every update included.</p>
      {ended && <p className="trial-sub">Your sessions, conversations and settings are all still here.</p>}
      <button
        className="trial-primary"
        disabled={busy}
        onClick={async () => { setBusy(true); setErr(await buyApp()); setBusy(false); }}
      >{busy ? "Opening the Store…" : `Buy for ${priceText(lic)}`}</button>
      {err && (
        <p className="trial-err" role="alert">
          {err} <button className="link-btn" onClick={openStorePage}>Open the Store page</button>
        </p>
      )}

      <div className="trial-hv">
        <div className="trial-hv-title">Have a HyperVoice subscription?</div>
        <p className="trial-sub">HyperVoice Code is included free with HyperVoice Pro and Lifetime. Sign in to use it.</p>
        {lic?.hvChecking ? (
          <p className="trial-sub" role="status">Checking your HyperVoice subscription…</p>
        ) : hv.phase === "waiting" ? (
          <div className="trial-sub" role="status">
            <p>Finish signing in in your browser. The page will show this code: check it matches, then click Link this PC.</p>
            {hv.code && <div className="trial-code">{hv.code}</div>}
            <p>This updates by itself. <button className="link-btn" onClick={hv.cancel}>Cancel</button></p>
          </div>
        ) : hv.phase === "checking" ? (
          <p className="trial-sub" role="status">Signed in. Checking your subscription…</p>
        ) : (
          <>
            <button className="trial-secondary" onClick={hv.start}>Sign in with HyperVoice</button>
            {hv.phase === "no" && (
              <p className="trial-err" role="alert">
                {hv.email ? `${hv.email} doesn't` : "That account doesn't"} have an active HyperVoice subscription. <button className="link-btn" onClick={() => openUrl(HV_PRICING)}>See HyperVoice plans</button>
              </p>
            )}
            {hv.phase === "expired" && <p className="trial-err" role="alert">The sign-in timed out. Try again.</p>}
            {hv.phase === "error" && <p className="trial-err" role="alert">{hv.errText || "Couldn't reach HyperVoice. Check your connection and try again."}</p>}
          </>
        )}
      </div>

      {ended && (
        <>
          <button
            className="link-btn trial-recheck"
            disabled={checking}
            onClick={async () => { setChecking(true); await refreshLicense(); setChecking(false); setStillTrial(true); }}
          >{checking ? "Checking…" : "I've already bought it"}</button>
          {stillTrial && !checking && lic?.state === "expired" && (
            <p className="trial-sub" role="status">
              The Store doesn't show a purchase on this Windows account yet. If you bought it with a different Microsoft account, sign in to the Store with that one. <button className="link-btn" onClick={openStorePage}>Open the Store page</button>
            </p>
          )}
        </>
      )}
    </div>
  );
}

// Top-bar chip while the trial runs: opens the buy / HyperVoice dialog.
export function TrialChip() {
  const lic = useLicense();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (!lic || lic.state !== "trial") return null;
  const d = lic.days_left;
  return (
    <>
      <button
        className={"usage-chip trial-chip" + (d != null && d <= 2 ? " warn" : "")}
        onClick={() => setOpen(true)}
        title={`${daysText(d)}. Buy HyperVoice Code for ${priceText(lic)} once, or use it free with a HyperVoice subscription.`}
      >
        <span className="trial-left">{daysText(d)} · </span>
        {d != null && d > 0 && <span className="trial-left-short">{d}d · </span>}
        <span className="trial-buy">Buy</span>
      </button>
      {open && createPortal(
        // Portaled: the topbar's backdrop-filter would trap a fixed overlay.
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <LicenseCard mode="trial" onClose={() => setOpen(false)} />
        </div>,
        document.body,
      )}
    </>
  );
}

// Full-window screen once the trial has ended.
export function TrialEnded() {
  return (
    <div className="trial-ended">
      <LicenseCard mode="ended" />
    </div>
  );
}
