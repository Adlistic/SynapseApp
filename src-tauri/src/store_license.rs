//! Microsoft Store licence: paid app with a free trial.
//!
//! The Store sells HyperVoice Code with a time-limited free trial. Windows does
//! not stop a desktop app when the trial runs out; the app reads its own licence
//! (`StoreContext::GetAppLicenseAsync`) and shows the "trial ended" screen.
//!
//! Only the Store (MSIX) build is ever gated. The direct installer, `tauri dev`
//! and a sideloaded test package (empty SkuStoreId) always count as full. Any
//! failure to read the licence also counts as full: a Store hiccup must never
//! lock out someone who paid.

use serde::Serialize;

/// The app's own Store product id (Partner Center → Product identity).
pub const STORE_ID: &str = "9P5JSGT2GS4X";

#[derive(Serialize, Clone, Debug)]
pub struct LicenseInfo {
    /// "full", "trial" or "expired".
    pub state: &'static str,
    /// Whole days left in the trial (rounded up), when in trial.
    pub days_left: Option<i64>,
    /// The Store's localised price, e.g. "$19.99", when known.
    pub price: Option<String>,
}

impl LicenseInfo {
    fn full() -> Self {
        LicenseInfo { state: "full", days_left: None, price: None }
    }
}

/// Days left, rounded up, from a remaining time in 100 ns ticks.
pub fn days_from_ticks(ticks: i64) -> i64 {
    const DAY: i64 = 24 * 60 * 60 * 10_000_000;
    if ticks <= 0 { 0 } else { (ticks + DAY - 1) / DAY }
}

#[tauri::command]
pub async fn get_license() -> LicenseInfo {
    if !crate::packaging::is_packaged() {
        return LicenseInfo::full();
    }
    tauri::async_runtime::spawn_blocking(read_license)
        .await
        .unwrap_or_else(|_| LicenseInfo::full())
}

#[cfg(windows)]
fn init_winrt() {
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
    // Already initialised (either mode) is fine; the calls below still work.
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
}

#[cfg(windows)]
fn read_license() -> LicenseInfo {
    match try_read_license() {
        Ok(l) => {
            tracing::info!(state = l.state, days_left = ?l.days_left, "store licence");
            l
        }
        Err(e) => {
            tracing::warn!("store licence unreadable, treating as full: {e}");
            LicenseInfo::full()
        }
    }
}

#[cfg(windows)]
fn try_read_license() -> windows::core::Result<LicenseInfo> {
    use windows::Services::Store::StoreContext;
    init_winrt();
    let ctx = StoreContext::GetDefault()?;
    let lic = ctx.GetAppLicenseAsync()?.get()?;
    // A sideloaded package has no Store SKU and reports a full licence.
    if lic.SkuStoreId()?.is_empty() {
        return Ok(LicenseInfo::full());
    }
    let active = lic.IsActive()?;
    let trial = lic.IsTrial()?;
    if !trial {
        // A paid licence that reports inactive is a licensing-service or sync
        // problem, not an ended trial: never wall a customer for it.
        if !active {
            tracing::warn!("store licence: paid but inactive, treating as full");
        }
        return Ok(LicenseInfo::full());
    }
    if !active {
        return Ok(LicenseInfo { state: "expired", days_left: Some(0), price: None });
    }
    let left = lic.TrialTimeRemaining().map(|t| days_from_ticks(t.Duration)).ok();
    Ok(LicenseInfo { state: "trial", days_left: left, price: None })
}

/// The Store's localised price ("$19.99", "£17.99"…). A network call, so it is
/// kept out of the licence read; the UI shows a default until it arrives.
#[tauri::command]
pub async fn get_store_price() -> Option<String> {
    if !crate::packaging::is_packaged() {
        return None;
    }
    tauri::async_runtime::spawn_blocking(read_price).await.ok().flatten()
}

#[cfg(windows)]
fn read_price() -> Option<String> {
    use windows::Services::Store::StoreContext;
    init_winrt();
    (|| -> windows::core::Result<String> {
        let r = StoreContext::GetDefault()?.GetStoreProductForCurrentAppAsync()?.get()?;
        Ok(r.Product()?.Price()?.FormattedPrice()?.to_string())
    })()
    .ok()
    .filter(|p| !p.is_empty())
}

#[cfg(not(windows))]
fn read_price() -> Option<String> {
    None
}

#[cfg(not(windows))]
fn read_license() -> LicenseInfo {
    LicenseInfo::full()
}

/// Opens the Store's own purchase dialog over the app window. Returns
/// "purchased", "already", "cancelled", or an error the UI shows with a link
/// to the Store page instead.
#[tauri::command]
pub async fn buy_app(window: tauri::WebviewWindow) -> Result<String, String> {
    if !crate::packaging::is_packaged() {
        return Err("Buying is only available in the Microsoft Store version.".into());
    }
    buy(window).await
}

#[cfg(windows)]
async fn buy(window: tauri::WebviewWindow) -> Result<String, String> {
    use windows::core::{Interface, HSTRING};
    use windows::Services::Store::{StoreContext, StorePurchaseStatus};
    use windows::Win32::UI::Shell::IInitializeWithWindow;

    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    // Start the dialog on the UI thread (it is parented to our window), then
    // wait for the result off it so the app keeps painting meanwhile.
    let (tx, rx) = std::sync::mpsc::channel();
    // If the waiter gives up, a late-running closure must not open a dialog
    // whose result nobody would see.
    let abandoned = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let abandoned_ui = abandoned.clone();
    window
        .run_on_main_thread(move || {
            if abandoned_ui.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            // No RoInitialize here: the UI thread's COM mode belongs to the
            // window toolkit and WebView2.
            let r = (|| -> windows::core::Result<_> {
                let ctx = StoreContext::GetDefault()?;
                let init: IInitializeWithWindow = ctx.cast()?;
                unsafe { init.Initialize(windows::Win32::Foundation::HWND(hwnd as *mut _))? };
                ctx.RequestPurchaseAsync(&HSTRING::from(STORE_ID))
            })();
            let _ = tx.send(r);
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        init_winrt();
        let op = rx
            .recv_timeout(std::time::Duration::from_secs(30))
            .map_err(|_| {
                abandoned.store(true, std::sync::atomic::Ordering::SeqCst);
                "The Microsoft Store purchase didn't start.".to_string()
            })?
            .map_err(|e| e.to_string())?;
        let res = op.get().map_err(|e| e.to_string())?;
        let status = res.Status().map_err(|e| e.to_string())?;
        tracing::info!(status = status.0, "store purchase");
        Ok(match status {
            StorePurchaseStatus::Succeeded => "purchased".to_string(),
            StorePurchaseStatus::AlreadyPurchased => "already".to_string(),
            StorePurchaseStatus::NotPurchased => "cancelled".to_string(),
            StorePurchaseStatus::NetworkError => return Err("Couldn't reach the Microsoft Store. Check your connection and try again.".into()),
            _ => return Err("The Microsoft Store couldn't complete the purchase.".into()),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(not(windows))]
async fn buy(_window: tauri::WebviewWindow) -> Result<String, String> {
    Err("Buying is only available on Windows.".into())
}

#[cfg(test)]
mod tests {
    use super::days_from_ticks;
    const DAY: i64 = 24 * 60 * 60 * 10_000_000;

    #[test]
    fn trial_days_round_up() {
        assert_eq!(days_from_ticks(0), 0);
        assert_eq!(days_from_ticks(-5), 0);
        assert_eq!(days_from_ticks(1), 1);
        assert_eq!(days_from_ticks(DAY), 1);
        assert_eq!(days_from_ticks(DAY + 1), 2);
        assert_eq!(days_from_ticks(7 * DAY), 7);
    }
}
