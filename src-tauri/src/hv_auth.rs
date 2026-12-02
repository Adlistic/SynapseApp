//! HyperVoice Suite membership: account sign-in + entitlement gating.
//!
//! Synapse ships as a suite app alongside HyperVoice. It does not have its own
//! accounts — it links to the user's HyperVoice account via the same deep-link
//! claim flow ClaudeConnect used, then checks the shared entitlement endpoint to
//! confirm the account has suite access (Pro / Lifetime).
//!
//! Flow:
//!   1. `auth_begin_signin` opens the browser to
//!      `https://hypervoice.app/auth/desktop?app=synapse&nonce=<uuid>`.
//!   2. The web page mints a `user_token` and bounces back to
//!      `synapse://claim?token=<user_token>` (handled in `lib.rs` via the
//!      deep-link / single-instance plugins), which calls `store_token`.
//!   3. `get_entitlement` reads the stored token and calls
//!      `GET /api/desktop/entitlements` with the `X-User-Token` header; the app
//!      gates itself on `suite_access`.

use serde_json::{json, Value};

const HV_BASE: &str = "https://hypervoice.app";
const APP: &str = "synapse";

// OS keyring slots for the linked HyperVoice user token + a stable device id.
const KEYRING_SERVICE: &str = "com.adlistic.synapse";
const KEYRING_USER: &str = "hypervoice_user_token";
const KEYRING_MACHINE: &str = "synapse_machine_id";

fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

/// A stable per-install device id (persisted in the OS keyring), required by
/// the `/api/claim` finalize call and the suite's per-device limit.
///
/// A new id is made only when none is stored. Any other keyring error fails
/// the request instead: inventing an id would break the server's binding of
/// the token to this PC (403 on every later check).
fn machine_id() -> Result<String, String> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_MACHINE).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(id) if !id.is_empty() => Ok(id),
        Ok(_) | Err(keyring::Error::NoEntry) => {
            let id = uuid::Uuid::new_v4().to_string();
            entry.set_password(&id).map_err(|e| e.to_string())?;
            Ok(id)
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Finalize the claim: bind the token to this device and stamp `claimed_at`
/// server-side. Until this runs, `/api/desktop/entitlements` returns 409
/// ("User token not linked"). Idempotent for the same machine.
async fn finalize_claim(client: &reqwest::Client, token: &str) -> Result<(), String> {
    let url = format!("{HV_BASE}/api/claim");
    let resp = client
        .post(&url)
        .json(&serde_json::json!({ "token": token, "machine_id": machine_id()? }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status().is_success() {
        return Ok(());
    }
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or_else(|e| {
        tracing::warn!(target: "synapse2", error = %e, "auth response was not JSON");
        json!({})
    });
    Err(format!(
        "claim {} {}",
        status,
        body.get("error").and_then(Value::as_str).unwrap_or("")
    ))
}

/// Persist the linked user token in the OS credential store.
pub fn store_token(token: &str) -> Result<(), String> {
    keyring_entry()?
        .set_password(token)
        .map_err(|e| e.to_string())
}

/// Read the linked user token, if any.
pub fn load_token() -> Option<String> {
    keyring_entry().ok()?.get_password().ok()
}

/// Start the web sign-in. Opens the HyperVoice desktop-link page in the browser;
/// the bounce-back `synapse://claim?token=...` is handled by the deep-link plugin.
#[tauri::command]
pub fn auth_begin_signin() -> Result<String, String> {
    let nonce = uuid::Uuid::new_v4().to_string();
    let url = format!("{HV_BASE}/auth/desktop?app={APP}&nonce={nonce}");
    open_browser(&url)?;
    Ok(nonce)
}

/// Whether an account token is currently stored.
#[tauri::command]
pub fn auth_is_linked() -> bool {
    load_token().is_some()
}

/// Forget the linked account (sign out).
#[tauri::command]
pub fn auth_sign_out() -> Result<(), String> {
    match keyring_entry()?.delete_credential() {
        Ok(()) => Ok(()),
        // Already gone is success for our purposes.
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Fetch the current suite entitlement for the linked account.
///
/// Returns a normalized object the frontend gate reads:
/// `{ linked, http_status, suite_access, plan, status, is_free_tier,
///    email, display_name, suite_updates_until, customer_portal_url, error }`.
#[tauri::command]
pub async fn get_entitlement() -> Result<Value, String> {
    let Some(token) = load_token() else {
        return Ok(json!({ "linked": false }));
    };

    // Bounded timeouts so a captive portal / half-open connection can't hang the
    // whole app on "Checking your account…" (reqwest has NO default timeout).
    let client = reqwest::Client::builder()
        .user_agent("HyperVoiceCode")
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let url = format!("{HV_BASE}/api/desktop/entitlements");
    let mid = machine_id()?;
    let fetch_ent = |client: &reqwest::Client, token: &str| {
        client
            .get(&url)
            .header("X-User-Token", token)
            // Binds the token to this PC server-side (a copied token is refused).
            .header("X-Machine-Id", mid.as_str())
            .send()
    };

    // Read a response as (status, body, parsed_ok). `parsed_ok` is false when the
    // body wasn't the expected JSON object — e.g. a captive-portal HTML page that
    // answers 200, or a 5xx error page. The frontend must NOT treat a non-parsed
    // response as an authoritative "not entitled" (that would lock out a paying
    // user during an outage); only a clean 200-with-JSON may downgrade to free.
    async fn read_ent(resp: reqwest::Response) -> (u16, Value, bool) {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        match serde_json::from_str::<Value>(&text) {
            Ok(v) if v.is_object() => (status, v, true),
            _ => {
                tracing::warn!(target: "synapse2", status, "auth response was not a JSON object");
                (status, json!({}), false)
            }
        }
    }

    let resp = fetch_ent(&client, &token).await.map_err(|e| e.to_string())?;
    let (mut status, mut body, mut parsed) = read_ent(resp).await;

    // 409 = the claim was never finalized (claimed_at null). Finalize once,
    // then retry — and ONLY then, so a healthy account never pays the extra
    // round-trip or logs expired-token noise on every launch.
    if status == 409 {
        if let Err(e) = finalize_claim(&client, &token).await {
            tracing::warn!(target: "synapse2", error = %e, "claim finalize failed");
        }
        if let Ok(resp2) = fetch_ent(&client, &token).await {
            let (s, b, p) = read_ent(resp2).await;
            status = s;
            body = b;
            parsed = p;
        }
    }

    // The server signals account-deleted / token-revoked via 404 / 410 — surface
    // it so the frontend can drop back to the sign-in screen.
    let revoked = status == 404 || status == 410;

    Ok(json!({
        "linked": !revoked,
        "http_status": status,
        // Whether the body was authoritative JSON (see read_ent).
        "parsed": parsed,
        "suite_access": body.get("suite_access").and_then(Value::as_bool).unwrap_or(false),
        // Optional, newer server fields: whether suite access is paid for
        // (Lifetime or a paid Pro), as opposed to HyperVoice's own trial.
        "suite_paid": body.get("suite_paid").cloned().unwrap_or(Value::Null),
        "lifetime": body.get("lifetime").cloned().unwrap_or(Value::Null),
        "token_app": body.get("token_app").cloned().unwrap_or(Value::Null),
        "hvcode_owned": body.get("hvcode_owned").cloned().unwrap_or(Value::Null),
        "plan": body.get("plan").cloned().unwrap_or(Value::Null),
        "status": body.get("status").cloned().unwrap_or(Value::Null),
        "is_free_tier": body.get("is_free_tier").and_then(Value::as_bool).unwrap_or(true),
        "email": body.get("email").cloned().unwrap_or(Value::Null),
        "display_name": body.get("display_name").cloned().unwrap_or(Value::Null),
        "suite_updates_until": body.get("suite_updates_until").cloned().unwrap_or(Value::Null),
        "customer_portal_url": body.get("customer_portal_url").cloned().unwrap_or(Value::Null),
        "error": body.get("error").cloned().unwrap_or(Value::Null),
    }))
}

// ── Linking a HyperVoice account by polling (no deep link) ─────────────────
//
// Used to unlock the Store build for HyperVoice subscribers. The app makes a
// 128-bit nonce, opens the browser at /auth/desktop?nonce=…, and polls
// /api/claim/poll?nonce=… until the signed-in web page has stamped a claim
// with it. The nonce never leaves this PC except to our own browser window, so
// unlike a `synapse://claim` deep link, no web page can plant a token. The deep
// link the page also tries stays ignored (handle_claim_url).

static LINK_NONCE: parking_lot::Mutex<Option<String>> = parking_lot::Mutex::new(None);

fn hv_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("HyperVoiceCode")
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())
}

/// The short code the sign-in page shows for this nonce ("ABCD-EFGH"): first
/// 40 bits of SHA-256, 8 chars of an unambiguous alphabet. Must match
/// nonceCode() in VoiceForge web/src/pages/auth/desktop.astro. The user checks
/// the two match, so a sign-in link someone else sent can't be confirmed blind.
pub fn link_code(nonce: &str) -> String {
    use sha2::{Digest, Sha256};
    const ALPHA: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let h = Sha256::digest(nonce.as_bytes());
    let bits = h[..5].iter().fold(0u64, |acc, b| (acc << 8) | u64::from(*b));
    let s: String = (0..8).rev().map(|i| ALPHA[((bits >> (i * 5)) & 31) as usize] as char).collect();
    format!("{}-{}", &s[..4], &s[4..])
}

/// Start linking: new nonce, open the HyperVoice sign-in page in the browser.
/// Returns the code the page will show, for the app to display alongside.
/// `buy`: after linking, the page goes on to the HyperVoice Code checkout, so
/// the purchase lands on the account this PC is linked to.
#[tauri::command]
pub fn hv_link_start(buy: Option<bool>) -> Result<String, String> {
    let nonce = uuid::Uuid::new_v4().simple().to_string(); // 32 hex chars
    let then = if buy.unwrap_or(false) { "&then=buy" } else { "" };
    let url = format!("{HV_BASE}/auth/desktop?app={APP}&nonce={nonce}{then}");
    let code = link_code(&nonce);
    *LINK_NONCE.lock() = Some(nonce);
    open_browser(&url)?;
    Ok(code)
}

/// Stop a pending link (the user cancelled).
#[tauri::command]
pub fn hv_link_cancel() {
    *LINK_NONCE.lock() = None;
}

/// One poll: "pending" (keep going), "linked" (token stored and claimed), or
/// "expired" (start again). Network errors count as "pending".
#[tauri::command]
pub async fn hv_link_poll() -> Result<&'static str, String> {
    let Some(nonce) = LINK_NONCE.lock().clone() else {
        return Ok("expired");
    };
    let client = hv_client()?;
    let resp = match client
        .get(format!("{HV_BASE}/api/claim/poll"))
        .query(&[("nonce", nonce.as_str())])
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return Ok("pending"),
    };
    match resp.status().as_u16() {
        200 => {}
        404 => return Ok("pending"),
        410 => {
            *LINK_NONCE.lock() = None;
            return Ok("expired");
        }
        _ => return Ok("pending"),
    }
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    let Some(token) = body.get("token").and_then(Value::as_str).filter(|t| t.len() >= 8) else {
        return Ok("pending");
    };
    // Still the flow we started? (cancelled or restarted meanwhile)
    if LINK_NONCE.lock().as_deref() != Some(nonce.as_str()) {
        return Ok("expired");
    }
    if let Err(e) = finalize_claim(&client, token).await {
        *LINK_NONCE.lock() = None;
        return Err(friendly_claim_error(&e));
    }
    store_token(token)?;
    *LINK_NONCE.lock() = None;
    tracing::info!("hypervoice account linked");
    Ok("linked")
}

/// finalize_claim's "claim <status> <server message>" as words for the card.
fn friendly_claim_error(e: &str) -> String {
    let msg = e.splitn(3, ' ').nth(2).unwrap_or("").trim();
    if !msg.is_empty() {
        format!("HyperVoice couldn't link this PC: {msg}")
    } else {
        "HyperVoice couldn't link this PC. Try again in a moment.".to_string()
    }
}

/// Open one of our own https URLs without a shell (`cmd /C start` would split
/// the URL at `&`).
fn open_browser(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    let r = {
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler").arg(url);
        synapse_core::runner::hide_window(&mut c);
        c.spawn()
    };
    #[cfg(not(windows))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

/// Must match FREE_FOR_ALL in src/AuthGate.jsx.
pub const FREE_FOR_ALL: bool = true;

/// Parse a `synapse://claim?token=...` deep-link URL and persist the token.
/// Returns the token on success so the caller can notify the frontend.
pub fn handle_claim_url(url: &str) -> Option<String> {
    // HyperVoice Code is free with no sign-in (mirrors FREE_FOR_ALL in
    // src/AuthGate.jsx). Ignore claim links entirely so a web page can't plant
    // a token. Before re-enabling: verify the nonce from auth_begin_signin and
    // stop emitting the raw token to the webview.
    if FREE_FOR_ALL {
        let _ = url;
        return None;
    }
    // Accept `synapse://claim?token=XXX` (and tolerate extra params).
    let after = url.split('?').nth(1)?;
    for pair in after.split('&') {
        let mut kv = pair.splitn(2, '=');
        if kv.next() == Some("token") {
            if let Some(tok) = kv.next() {
                let tok = urldecode(tok);
                if !tok.is_empty() {
                    // Only report success if the token actually persisted —
                    // otherwise the entitlement check would find nothing and
                    // the user would be silently stuck at sign-in.
                    match store_token(&tok) {
                        Ok(()) => return Some(tok),
                        Err(e) => {
                            tracing::error!(target: "synapse2", error = %e, "failed to store account token");
                            return None;
                        }
                    }
                }
            }
        }
    }
    None
}

/// Minimal percent-decode (tokens are URL-safe but may carry %XX just in case).
fn urldecode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        // Slice the BYTE array (never the &str): `&s[i+1..i+3]` panics when a
        // multibyte char follows a '%' (e.g. `%€`) because the slice lands off a
        // char boundary. Hostile deep links can reach this, so avoid str slicing.
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod link_code_tests {
    use super::link_code;
    // Same vectors as the website's nonceCode() (checked with Node).
    #[test]
    fn matches_the_website() {
        assert_eq!(link_code("0123456789abcdef0123456789abcdef"), "H425-4S63");
        assert_eq!(link_code("hello"), "FV3E-5QU9");
    }
}
