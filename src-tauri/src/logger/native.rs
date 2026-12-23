//! Native Tauri log targets. Never report sink failures through log or stderr:
//! fern 0.7.1 panics if both the original write and its stderr diagnostic fail.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri_plugin_log::fern;

// Fixed-size telemetry only, even during a sustained disk outage.
static IO_FAILURES: AtomicU64 = AtomicU64::new(0);

pub(super) fn failed() {
    IO_FAILURES.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn dispatch(path: Option<PathBuf>) -> fern::Dispatch {
    let dispatch = fern::Dispatch::new().chain(output(io::stdout()));
    match path {
        Some(path) => dispatch.chain(output(NativeFile { path, active: None })),
        None => {
            failed();
            dispatch
        }
    }
}

fn output(writer: impl Write + Send + 'static) -> fern::Output {
    let writer = Mutex::new(writer);
    fern::Output::call(move |record| {
        // Format outside the lock. Each attempt owns just one record, so a
        // failed flush can't accumulate an unbounded backlog.
        let line = format!("{}\n", record.args());
        let mut writer = writer.lock().unwrap_or_else(|e| e.into_inner());
        if writer
            .write_all(line.as_bytes())
            .and_then(|_| writer.flush())
            .is_err()
        {
            failed();
        }
    })
}

// Match tauri-plugin-log 2.8's private RotatingFile defaults (KeepOne).
const MAX_BYTES: u64 = 40_000;
struct NativeFile {
    path: PathBuf,
    active: Option<(File, u64)>,
}

impl Write for NativeFile {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        // Take the handle so any failure (including a partial write) forces
        // reopen and size reconciliation on the next record.
        let (mut file, mut size) = match self.active.take() {
            Some(active) => active,
            None => {
                if let Some(parent) = self.path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let file = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)?;
                let size = file.metadata()?.len();
                (file, size)
            }
        };
        if size != 0 && size.saturating_add(bytes.len() as u64) > MAX_BYTES {
            drop(file);
            fs::remove_file(&self.path)?;
            file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)?;
            size = 0;
        }
        file.write_all(bytes)?;
        self.active = Some((file, size + bytes.len() as u64));
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some((mut file, size)) = self.active.take() {
            file.flush()?;
            self.active = Some((file, size));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::logger::{recent_rust_logs_snapshot, unified_log, LogLevel, RUST_LOG_RING_CAPACITY};
    use std::sync::{atomic::AtomicBool, Arc};

    struct Fault {
        offline: Arc<AtomicBool>,
        kind: io::ErrorKind,
        recovered: Arc<Mutex<Vec<u8>>>,
    }
    impl Write for Fault {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.offline.load(Ordering::Relaxed) {
                if self.kind == io::ErrorKind::PermissionDenied {
                    return Ok(bytes.len()); // exercise a flush-only failure
                }
                return Err(self.kind.into());
            }
            self.recovered.lock().unwrap().write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            if self.offline.load(Ordering::Relaxed) {
                return Err(self.kind.into());
            }
            Ok(())
        }
    }

    #[test]
    fn full_disk_with_unwritable_stderr() {
        const CHILD: &str = "AGENTEAM_LOG_FAILURE_CHILD";
        if std::env::var_os(CHILD).is_none() {
            // Isolate stderr and the global logger from parallel tests.
            let exe = std::env::current_exe().unwrap();
            // Unix stdio silently accepts EBADF from a read-only fd. Use a
            // real ENOSPC on Linux and a disconnected stream on other Unix.
            #[cfg(target_os = "linux")]
            let stderr = std::fs::OpenOptions::new()
                .write(true)
                .open("/dev/full")
                .unwrap();
            #[cfg(all(unix, not(target_os = "linux")))]
            let stderr =
                std::os::fd::OwnedFd::from(std::os::unix::net::UnixStream::pair().unwrap().0);
            #[cfg(not(unix))]
            let stderr = std::fs::File::open(&exe).unwrap();
            let result = crate::process_cmd::new(&exe)
                .args(["full_disk_with_unwritable_stderr", "--nocapture"])
                .env(CHILD, "1")
                .stderr(stderr)
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&result.stdout);
            assert!(
                result.status.success() && stdout.contains("1 passed"),
                "{stdout}"
            );
            return;
        }
        std::panic::set_hook(Box::new(|info| {
            let _ = writeln!(io::stdout(), "{info}");
        }));
        assert!(io::stderr().write_all(b"probe").is_err());
        let offline = Arc::new(AtomicBool::new(true));
        let recovered = Arc::new(Mutex::new(Vec::new()));
        let mut dispatch = fern::Dispatch::new().level(log::LevelFilter::Debug);
        for kind in [
            io::ErrorKind::StorageFull,
            io::ErrorKind::BrokenPipe,
            io::ErrorKind::PermissionDenied,
        ] {
            dispatch = dispatch.chain(output(Fault {
                offline: offline.clone(),
                kind,
                recovered: recovered.clone(),
            }));
        }
        dispatch.apply().unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..100 {
                        for level in [
                            LogLevel::Warn,
                            LogLevel::Info,
                            LogLevel::Error,
                            LogLevel::Debug,
                        ] {
                            unified_log(level, "im-health".into());
                        }
                    }
                });
            }
        });
        assert_eq!(IO_FAILURES.load(Ordering::Relaxed), 8 * 100 * 4 * 3);
        let ring = recent_rust_logs_snapshot();
        assert_eq!(ring.len(), RUST_LOG_RING_CAPACITY);
        assert!(ring.iter().all(|entry| entry.message == "im-health"));
        offline.store(false, Ordering::Relaxed);
        unified_log(LogLevel::Info, "back".into());
        assert_eq!(*recovered.lock().unwrap(), b"back\nback\nback\n");
    }

    #[test]
    fn native_file_retries_open_and_rotates_whole_records() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().join("blocked");
        fs::write(&parent, b"not a directory").unwrap();
        let path = parent.join("app.log");
        let (_, logger) = dispatch(Some(path.clone())).into_log();
        let emit = |message: &str| {
            logger.log(
                &log::Record::builder()
                    .args(format_args!("{message}"))
                    .build(),
            );
        };
        emit("lost");
        fs::remove_file(&parent).unwrap();
        fs::create_dir(&parent).unwrap();
        fs::write(&path, vec![b'x'; MAX_BYTES as usize - 3]).unwrap();
        emit("ok");
        assert_eq!(fs::metadata(&path).unwrap().len(), MAX_BYTES);
        emit("next");
        assert_eq!(fs::read(path).unwrap(), b"next\n");
    }
}
