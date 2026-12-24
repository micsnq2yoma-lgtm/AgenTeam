use std::process::Command;
#[test]
fn audited_graph() {
    let out = Command::new(env!("CARGO"))
        .args(["metadata", "--locked", "--offline", "--format-version=1"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let m: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let allowed = std::fs::read_to_string("dependencies.txt").unwrap();
    for p in m["packages"].as_array().unwrap() {
        let name = p["name"].as_str().unwrap();
        assert!(
            ![
                "uniffi",
                "cua-perception",
                "reqwest",
                "hyper",
                "http",
                "telemetry",
                "tokio",
                "socket",
                "sentry",
                "ureq",
                "curl"
            ]
            .iter()
            .any(|x| name.contains(x))
        );
        if name != "agenteam-cua-driver" {
            assert_eq!(
                p["source"],
                "registry+https://github.com/rust-lang/crates.io-index"
            );
        }
        let line = serde_json::json!([p["name"], p["version"], p["license"]]).to_string();
        assert!(allowed.lines().any(|l| l == line), "{line}");
        assert!(!line.contains("MPL") && !line.contains("AGPL"));
    }
}
