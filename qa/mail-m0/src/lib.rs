#[cfg(any(test, all(windows, feature = "desktop-qa")))]
mod mail_service {
    mod imap;
    #[cfg(all(windows, feature = "desktop-qa"))]
    pub use imap::run_desktop_acceptance;
}

#[cfg(all(windows, feature = "desktop-qa"))]
pub use mail_service::run_desktop_acceptance;

/// Explicit per-run input from the account holder. No paths or credentials.
#[cfg(all(windows, any(test, feature = "desktop-qa")))]
pub struct AcceptanceInput {
    pub provider: String,
    pub send_id: bool,
    pub subject: String,
    pub expected_sha256: String,
    pub append_consent: bool,
}

/// A true field denotes an observed result. An unset field is not evidence.
#[cfg(all(windows, any(test, feature = "desktop-qa")))]
#[derive(Default)]
pub struct AcceptanceReport {
    pub search_passed: bool,
    pub unread_after_peek: bool,
    pub attachment_sha256_match: bool,
    pub draft_acknowledged: bool,
    pub error_category: Option<&'static str>,
}
#[cfg(test)]
mod boundary {
    use std::{fs, path::Path, process::Command};

    const OWNER_MANIFEST: &str = "qa/mail-m0/Cargo.toml";
    const OWNER_MODULE: &str = "qa/mail-m0/src/mail_service/imap.rs";

    // Traverse parsed TOML so target-specific dependencies, workspace inheritance,
    // inline tables and [dependencies.alias] all receive the same check.
    fn check_manifest(value: &toml::Value, owner: bool) -> Result<(), &'static str> {
        if let Some(table) = value.as_table() {
            for (key, entry) in table {
                if key == "package" && entry.as_str() == Some("io-imap") {
                    return Err("explicit package override for io-imap");
                }
                if key == "io-imap" && !owner {
                    return Err("io-imap declared outside its owning manifest");
                }
                check_manifest(entry, owner)?;
            }
        }
        Ok(())
    }

    #[test]
    fn rejects_renamed_and_out_of_scope_dependencies() {
        for alias in [
            "[dependencies]\nx = { package = 'io-imap', version = '0.12' }",
            "[target.'cfg(windows)'.build-dependencies.x]\npackage = 'io-imap'",
            "[workspace.dependencies]\n'x'.'package' = 'io-imap'",
        ] {
            let manifest = toml::from_str(alias).unwrap();
            for owner in [true, false] {
                assert!(check_manifest(&manifest, owner).is_err());
            }
        }
        let direct = toml::from_str("[dev-dependencies]\nio-imap = '=0.12.0'").unwrap();
        assert!(check_manifest(&direct, true).is_ok());
        assert!(check_manifest(&direct, false).is_err());
    }

    #[test]
    fn dependency_is_private_to_mail_service() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let files = Command::new("git")
            .current_dir(&root)
            .args([
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                "Cargo.toml",
                "*/Cargo.toml",
                "*.rs",
            ])
            .output()
            .unwrap();
        assert!(files.status.success());
        let mut found_owner_manifest = false;
        let mut found_owner_module = false;
        for path in std::str::from_utf8(&files.stdout)
            .unwrap()
            .split('\0')
            .filter(|p| !p.is_empty())
        {
            let contents = fs::read_to_string(root.join(path)).unwrap();
            if Path::new(path).file_name().unwrap() == "Cargo.toml" {
                let owner = path == OWNER_MANIFEST;
                let manifest = toml::from_str(&contents).unwrap_or_else(|e| panic!("{path}: {e}"));
                check_manifest(&manifest, owner).unwrap_or_else(|e| panic!("{path}: {e}"));
                found_owner_manifest |= owner;
            } else if path == OWNER_MODULE {
                found_owner_module = true;
            } else {
                assert!(
                    !contents.contains(concat!("io_", "imap")),
                    "protocol dependency escaped: {path}"
                );
            }
        }
        assert!(
            found_owner_manifest && found_owner_module,
            "missing canonical dependency owners"
        );
    }
}
