// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(windows, debug_assertions, feature = "mail-m0-qa"))]
fn main() {
    if std::env::args_os()
        .skip(1)
        .eq([std::ffi::OsStr::new("--mail-m0-qa")])
    {
        app_lib::mail_qa::run();
    } else {
        eprintln!("AgenTeam M0 QA: --mail-m0-qa");
        std::process::exit(2);
    }
}

#[cfg(not(all(windows, debug_assertions, feature = "mail-m0-qa")))]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--mail-m0-qa") {
        eprintln!("mail_m0_qa_unavailable");
        std::process::exit(2);
    }

    // CLI mode: the canonical HOME launcher supplies a private marker; known
    // app-binary subcommands/flags remain backwards-compatible.
    // This avoids starting the GUI, running cleanup_stale_sidecars (which kills
    // running sidecars), and triggering the single-instance window focus.
    if app_lib::is_cli_mode(&args) {
        std::process::exit(app_lib::run_cli(&args));
    }

    // GUI mode: normal Tauri app
    app_lib::run();
}
