//! HWND-backed UIA patterns. Requires an initialized MTA and PMv2.
//! The host tracks window lifetimes and interaction root changes independently.
use super::*;
use windows::Win32::{
    Foundation::{HWND, RECT},
    System::Variant::VT_BOOL,
    UI::{Accessibility::*, HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
};

pub struct NativeTarget {
    pub automation: IUIAutomation,
    pub element: IUIAutomationElement,
}
enum Prepared {
    Invoke(IUIAutomationInvokePattern),
    Scroll(IUIAutomationScrollPattern),
    Edit(IUIAutomationValuePattern, windows::core::BSTR),
}
impl NativeTarget {
    /// Pure reads only. Unsupported IsPassword never inherits UIA's false default.
    pub fn inspect(&self, mut o: Observation) -> Observation {
        o.password = None;
        if !dpi::current_thread_uses_per_monitor_v2() {
            return o;
        }
        let w = o.token.window;
        let h = HWND(w.hwnd as _);
        let mut pid = 0;
        let mut rect = RECT::default();
        // SAFETY: COM references owned by this MTA, handles queried only.
        unsafe {
            let e = &self.element;
            let Ok(v) = e.GetCurrentPropertyValueEx(UIA_IsPasswordPropertyId, true) else {
                return o;
            };
            if v.Anonymous.Anonymous.vt != VT_BOOL {
                return o;
            }
            let (Ok(flag), Ok(current)) = (bool::try_from(&v), e.CurrentIsPassword()) else {
                return o;
            };
            o.password = Some(flag || current.as_bool());
            if o.password != Some(false) || o.sensitive != Some(false) {
                return o;
            }
            let [x, y, width, height] = w.rect;
            if !w.valid()
                || e.CurrentProcessId().ok() != Some(w.pid as i32)
                || e.CurrentNativeWindowHandle().ok() != Some(h)
                || !self
                    .automation
                    .ElementFromHandle(h)
                    .and_then(|now| self.automation.CompareElements(e, &now))
                    .is_ok_and(|same| same.as_bool())
                || GetWindowThreadProcessId(h, Some(&mut pid)) == 0
                || pid != w.pid
                || GetAncestor(h, GA_ROOT).0 as isize != w.root
                || GetDpiForWindow(h) != w.dpi
                || GetWindowRect(h, &mut rect).is_err()
                || [rect.left, rect.top, rect.right, rect.bottom] != [x, y, x + width, y + height]
            {
                o.token.window.hwnd = 0;
            }
            o.visible &= IsWindowVisible(h).as_bool()
                && e.CurrentIsEnabled().is_ok_and(|v| v.as_bool())
                && !IsIconic(HWND(w.root as _)).as_bool();
            o.foreground = GetForegroundWindow().0 as isize;
        }
        o
    }
    fn prepare(&self, op: &Op) -> Option<Prepared> {
        // SAFETY: only query patterns on a previously screened element.
        unsafe {
            let e = &self.element;
            match op {
                Op::Invoke => Some(Prepared::Invoke(
                    e.GetCurrentPatternAs(UIA_InvokePatternId).ok()?,
                )),
                Op::Scroll => Some(Prepared::Scroll(
                    e.GetCurrentPatternAs(UIA_ScrollPatternId).ok()?,
                )),
                Op::ReplaceSelection(text) => {
                    // ValuePattern replaces the entire field. Require exactly that selection,
                    // never synthesize Ctrl+A or inspect text to reconstruct partial ranges.
                    if text.len() > 16384
                        || text.contains('\0')
                        || e.CurrentControlType().ok()? != UIA_EditControlTypeId
                    {
                        return None;
                    }
                    let t: IUIAutomationTextPattern =
                        e.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
                    let ranges = t.GetSelection().ok()?;
                    if ranges.Length().ok()? != 1 {
                        return None;
                    }
                    let selection = ranges.GetElement(0).ok()?;
                    let doc = t.DocumentRange().ok()?;
                    for endpoint in [TextPatternRangeEndpoint_Start, TextPatternRangeEndpoint_End] {
                        if selection.CompareEndpoints(endpoint, &doc, endpoint).ok()? != 0 {
                            return None;
                        }
                    }
                    let value: IUIAutomationValuePattern =
                        e.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
                    if value.CurrentIsReadOnly().ok()?.as_bool() {
                        return None;
                    }
                    Some(Prepared::Edit(value, text.as_str().into()))
                }
                _ => None,
            }
        }
    }
}
impl Engine {
    /// No physical fallback. A provider HRESULT only proves delivery at best.
    pub fn native(
        &mut self,
        a: &Action,
        g: Grant,
        target: &NativeTarget,
        mut host: impl FnMut() -> Observation,
    ) -> Receipt {
        let prepared = std::cell::RefCell::new(None);
        self.execute(
            a,
            g,
            || {
                let o = target.inspect(host());
                if o.token == a.target
                    && o.visible
                    && o.sensitive == Some(false)
                    && o.password == Some(false)
                {
                    *prepared.borrow_mut() = target.prepare(&a.op);
                    return target.inspect(host());
                }
                o
            },
            || {
                // SAFETY: prepared pattern belongs to the revalidated target on this thread.
                let result = unsafe {
                    match prepared.borrow_mut().take() {
                        Some(Prepared::Scroll(p)) => {
                            p.Scroll(ScrollAmount_NoAmount, ScrollAmount_SmallIncrement)
                        }
                        Some(Prepared::Invoke(p)) => p.Invoke(),
                        Some(Prepared::Edit(p, v)) => p.SetValue(&v),
                        None => return Delivery::Rejected(Error::Unsupported),
                    }
                };
                if result.is_ok() {
                    Delivery::Posted
                } else {
                    Delivery::Uncertain
                }
            },
        )
    }
}
