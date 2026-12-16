// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    #[cfg(windows)]
    if args.first().map(String::as_str) == Some("--release-updater-selfcheck") {
        if let Err(error) = app_lib::run_updater_selfcheck(&args[1..]) {
            eprintln!("Release updater selfcheck failed: {error}");
            std::process::exit(1);
        }
        println!("AGENTEAM_RELEASE_UPDATER_OK");
        return;
    }

    // ISS-022 Q-01: Freeze `--qa-sandbox` at the very earliest entry point
    // before CLI dispatch, stderr redirection, or Tauri builder init.
    // Fail-closed: invalid sandbox arguments abort immediately without ever
    // touching the real `~/.agenteam` directory.
    if let Err(error) = app_lib::init_qa_sandbox_from_args(&args) {
        eprintln!("[qa-sandbox] fatal: {error}");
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
    #[cfg(all(windows, not(debug_assertions)))]
    app_lib::init_windows_gui_stderr_redirect();
    app_lib::run();
}
