use super::{
    cua_pilot_installer::VerifiedImage, Ack, Action, Engine, Gate, Lease, Observation, PrepareStep,
};
use std::{
    io::{self, PipeReader, PipeWriter, Read, Write},
    mem::{size_of, zeroed},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr::{null, null_mut},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
};
use windows_sys::Win32::{
    Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT},
    System::{JobObjects::*, Threading::*},
};

struct Attributes(LPPROC_THREAD_ATTRIBUTE_LIST);
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0) }
    }
}
fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
pub(super) fn job() -> io::Result<OwnedHandle> {
    // Null security attributes make the job non-inheritable. Never duplicate this handle.
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let owned = OwnedHandle::from_raw_handle(handle);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = 1;
        check(SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ))?;
        Ok(owned)
    }
}

struct Control {
    job: OwnedHandle,
    process: OwnedHandle,
    revoked: AtomicBool,
    _lease: Lease,
    gate: Mutex<Gate>,
}
impl Control {
    fn stop(&self) {
        self.revoked.store(true, Ordering::Release);
        unsafe {
            TerminateJobObject(self.job.as_raw_handle(), 1);
        }
        if let Ok(mut gate) = self.gate.lock() {
            gate.pause()
        }
    }
}
impl Drop for Control {
    fn drop(&mut self) {
        self.stop();
        // Keep the lease until this single-process job is drained.
        unsafe {
            WaitForSingleObject(self.process.as_raw_handle(), INFINITE);
        }
    }
}
pub(super) struct Driver {
    control: Arc<Control>,
    commands: PipeWriter,
}
impl Drop for Driver {
    fn drop(&mut self) {
        self.control.stop()
    }
}
impl Driver {
    pub(super) fn launch(
        lease: Lease,
        gate: Gate,
        image: VerifiedImage,
        mut event: impl FnMut(u8) -> bool + Send + 'static,
    ) -> io::Result<Self> {
        if lease.engine != Engine::Pilot {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let job = job()?;
        let (input, commands) = io::pipe()?;
        let (events, output) = io::pipe()?;
        let (stop, emergency) = io::pipe()?;
        let handles = [
            input.as_raw_handle(),
            output.as_raw_handle(),
            emergency.as_raw_handle(),
        ];
        let process = spawn(&image, &job, handles)?;
        drop((input, output, emergency));
        let control = Arc::new(Control {
            job,
            process,
            revoked: AtomicBool::new(false),
            _lease: lease,
            gate: Mutex::new(gate),
        });
        let driver = Self {
            control: control.clone(),
            commands,
        };
        // A byte or EOF on the independent stop channel revokes without waiting for an action.
        let cancel = control.clone();
        thread::Builder::new().spawn(move || {
            let mut stop = stop;
            let _ = stop.read_exact(&mut [0]);
            cancel.stop()
        })?;
        thread::Builder::new().spawn(move || {
            let mut events: PipeReader = events;
            let mut byte = [0];
            while events.read_exact(&mut byte).is_ok()
                && !control.revoked.load(Ordering::Acquire)
                && event(byte[0])
            {}
            control.stop()
        })?;
        Ok(driver)
    }
}
fn spawn(
    image: &VerifiedImage,
    job: &OwnedHandle,
    handles: [HANDLE; 3],
) -> io::Result<OwnedHandle> {
    let path: Vec<_> = image.path.as_os_str().encode_wide().chain([0]).collect();
    let mut command: Vec<_> = format!(
        "cua-pilot.exe --requests {} --events {} --stop {}\0",
        handles[0] as usize, handles[1] as usize, handles[2] as usize
    )
    .encode_utf16()
    .collect();
    // Windows retains pointers to values until DeleteProcThreadAttributeList. Backing
    // storage and both arrays outlive the list. JOB_LIST binds before the first instruction.
    unsafe {
        let jobs = [job.as_raw_handle()];
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut backing = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = backing.as_mut_ptr().cast();
        check(InitializeProcThreadAttributeList(list, 2, 0, &mut bytes))?;
        let attrs = Attributes(list);
        for (key, values) in [
            (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles[..]),
            (PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs[..]),
        ] {
            check(UpdateProcThreadAttribute(
                attrs.0,
                0,
                key as usize,
                values.as_ptr().cast(),
                std::mem::size_of_val(values),
                null_mut(),
                null(),
            ))?;
        }
        let mut si: STARTUPINFOEXW = zeroed();
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = attrs.0;
        let mut pi: PROCESS_INFORMATION = zeroed();
        for handle in handles {
            check(SetHandleInformation(
                handle,
                HANDLE_FLAG_INHERIT,
                HANDLE_FLAG_INHERIT,
            ))?
        }
        check(CreateProcessW(
            path.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null(),
            null(),
            &si.StartupInfo,
            &mut pi,
        ))?;
        drop(OwnedHandle::from_raw_handle(pi.hThread));
        Ok(OwnedHandle::from_raw_handle(pi.hProcess))
    }
}

impl Driver {
    // Native observation and overlay work never hold the gate lock. The watchdog
    // can revoke independently even when the window thread stops responding.
    pub(super) fn prepare(&self, action: Action, obs: Observation) -> Option<PrepareStep> {
        let control = &self.control;
        let step = control
            .gate
            .lock()
            .ok()?
            .prepare(action, obs, std::time::Instant::now())?;
        let weak = Arc::downgrade(control);
        if thread::Builder::new()
            .spawn(move || {
                thread::sleep(
                    step.deadline
                        .saturating_duration_since(std::time::Instant::now()),
                );
                if let Some(c) = weak.upgrade() {
                    let expired = c
                        .gate
                        .lock()
                        .map(|mut g| {
                            g.expire(std::time::Instant::now());
                            g.paused
                        })
                        .unwrap_or(true);
                    if expired {
                        c.stop()
                    }
                }
            })
            .is_err()
        {
            control.stop();
            return None;
        }
        Some(step)
    }
    pub(super) fn observe(&self, obs: Observation) {
        if !self.control.gate.lock().is_ok_and(|mut g| g.observe(obs)) {
            self.control.stop()
        }
    }
    // Only acknowledge a previously staged operation. No arbitrary writer escapes.
    pub(super) fn acknowledge(&mut self, step: PrepareStep, ack: Ack, obs: Observation) -> bool {
        let c = &self.control;
        let admitted = c
            .gate
            .lock()
            .is_ok_and(|mut g| g.consume(step, ack, obs, std::time::Instant::now()));
        if !admitted
            || c.revoked.load(Ordering::Acquire)
            || std::time::Instant::now() >= step.deadline
        {
            c.stop();
            return false;
        }
        let mut frame = [0u8; 25];
        frame[..8].copy_from_slice(&step.generation.to_le_bytes());
        frame[8..16].copy_from_slice(&step.seq.to_le_bytes());
        frame[16..24].copy_from_slice(&step.layout_version.to_le_bytes());
        frame[24] = match ack {
            Ack::Clear => 1,
            Ack::Moved => 2,
            Ack::Hidden => 3,
        };
        if self.commands.write_all(&frame).is_err() {
            c.stop();
            return false;
        }
        true
    }
}
