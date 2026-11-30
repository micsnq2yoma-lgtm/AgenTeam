#[cfg(test)]
mod mail_service {
    mod imap;
}
#[test]
fn dependency_is_private_to_mail_service() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let files = std::process::Command::new("git")
        .current_dir(root.join("../.."))
        .args(["ls-files", "-z", "--", "*.rs"])
        .output()
        .unwrap();
    assert!(files.status.success());
    for path in std::str::from_utf8(&files.stdout)
        .unwrap()
        .split('\0')
        .filter(|p| !p.is_empty())
    {
        if path != "qa/mail-m0/src/mail_service/imap.rs" {
            let code = std::fs::read_to_string(root.join("../..").join(path)).unwrap();
            assert!(
                !code.contains(concat!("io_", "imap")),
                "protocol dependency escaped: {path}"
            );
        }
    }
}
