use std::{
    io::Write,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
};
const CHECK: &str = r#"{"action_id":1,"op":"check","rect":{"x":32,"y":32,"w":160,"h":40}}"#;
fn exchange(input: &str) -> Vec<serde_json::Value> {
    // Standalone crate has no Tauri process wrapper. CREATE_NO_WINDOW.
    #[allow(clippy::disallowed_methods)]
    let mut child = Command::new(env!("CARGO_BIN_EXE_agenteam-cua-driver"))
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success() && output.stderr.is_empty());
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}
#[test]
fn disconnect_after_prepare() {
    assert_eq!(
        exchange(&format!("{CHECK}\n")),
        vec![
            serde_json::json!({"prepare":1}),
            serde_json::json!({"action_id":1,"status":"not_executed"})
        ]
    );
}
#[test]
fn never_echo() {
    assert_eq!(
        exchange("{\"text\":\"private\"}\n"),
        vec![serde_json::json!({"action_id":0,"status":"not_executed"})]
    );
}

#[test]
fn external_action_is_never_a_diagnostic_request() {
    let input = r#"{"generation":1,"seq":1,"layout":1,"hwnd":42,"op":"invoke","token":[1,2,3]}"#;
    assert_eq!(
        exchange(&format!("{input}\n")),
        vec![serde_json::json!({"action_id":0,"status":"not_executed"})]
    );
}
