//! Local diagnostic only. Never accept a caller-supplied HWND.
use super::*;
use windows::{
    Win32::{
        Foundation::{HANDLE, HWND, RECT},
        Security::*,
        System::{Com::*, StationsAndDesktops::*, Threading::*, Variant::VT_BOOL},
        UI::{Accessibility::*, WindowsAndMessaging::*},
    },
    core::w,
};

pub(super) fn ordinary() -> Option<()> {
    // SAFETY: handles are closed here, buffers are sized in bytes.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        let mut buf = [0usize; 64];
        let mut size = 0;
        let result = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            Some(buf.as_mut_ptr().cast()),
            std::mem::size_of_val(&buf) as u32,
            &mut size,
        );
        let _ = windows::Win32::Foundation::CloseHandle(token);
        result.ok()?;
        let sid = (*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL)).Label.Sid;
        if !IsValidSid(sid).as_bool()
            || *GetSidSubAuthorityCount(sid) != 1
            || *GetSidSubAuthority(sid, 0) != 8192
        {
            return None;
        }
        let desk = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS).ok()?;
        let active = default_desktop(desk);
        let _ = CloseDesktop(desk);
        active?;
        default_desktop(GetThreadDesktop(GetCurrentThreadId()).ok()?)
    }
}
fn default_desktop(d: HDESK) -> Option<()> {
    let mut name = [0u16; 64];
    unsafe {
        GetUserObjectInformationW(
            HANDLE(d.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            128,
            None,
        )
        .ok()?;
    }
    (name.split(|c| *c == 0).next()? == "Default".encode_utf16().collect::<Vec<_>>()).then_some(())
}

struct Edit(HWND);
impl Drop for Edit {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.0);
        }
    }
}
struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

// Do not use the default false returned by UIA for unsupported properties.
fn password(element: &IUIAutomationElement) -> Option<bool> {
    unsafe {
        let v = element
            .GetCurrentPropertyValueEx(UIA_IsPasswordPropertyId, true)
            .ok()?;
        if v.Anonymous.Anonymous.vt != VT_BOOL {
            return None;
        }
        let sensitive = bool::try_from(&v).ok()?;
        Some(sensitive || element.CurrentIsPassword().ok()?.as_bool())
    }
}

pub(super) const BOX: Rect = Rect {
    x: 32,
    y: 32,
    w: 160,
    h: 40,
};
pub(super) fn check(q: Request, ack: Option<Request>, protected: bool) -> Option<Status> {
    if ack != Some(q) || q.rect != BOX || !dpi::current_thread_uses_per_monitor_v2() {
        return None;
    }
    ordinary()?;
    // SAFETY: MTA and hidden EDIT are scoped to this thread. No input,
    // activation, message injection, value reads or external target handles.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok().ok()?;
        let _apt = Apartment;
        let style = if protected { ES_PASSWORD as u32 } else { 0 };
        let edit = Edit(
            CreateWindowExW(
                WS_EX_NOACTIVATE,
                w!("EDIT"),
                None,
                WS_POPUP | WINDOW_STYLE(style),
                BOX.x,
                BOX.y,
                BOX.w,
                BOX.h,
                None,
                None,
                None,
                None,
            )
            .ok()?,
        );
        let automation: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
        let elem = automation.ElementFromHandle(edit.0).ok()?;
        let sensitive = password(&elem);
        Some(run(q, ack, sensitive, || {
            let mut pid = 0;
            let mut r = RECT::default();
            if GetWindowThreadProcessId(edit.0, Some(&mut pid)) != GetCurrentThreadId()
                || pid != GetCurrentProcessId()
                || elem.CurrentProcessId().ok() != Some(pid as i32)
                || elem.CurrentNativeWindowHandle().ok() != Some(edit.0)
                || ordinary().is_none()
            {
                return Status::NotExecuted;
            }
            if GetWindowRect(edit.0, &mut r).is_err() {
                return Status::ResultUnknown;
            }
            if (r.left, r.top, r.right, r.bottom) == (BOX.x, BOX.y, BOX.x + BOX.w, BOX.y + BOX.h) {
                Status::Verified
            } else {
                Status::ResultUnknown
            }
        }))
    }
}
