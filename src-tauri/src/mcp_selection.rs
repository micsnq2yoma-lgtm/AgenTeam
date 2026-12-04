// Desired-state list policy shared with src/shared/mcpSelection.ts. Keep the
// fixture parity test in sync; mcpServersJson remains a serialized JSON string.

/// Product-owned MCP ids that were renamed (`RENAMED_MCP_SERVER_IDS` in
/// src/shared/mcpSelection.ts). Stored selections move to the new id.
const RENAMED_MCP_SERVER_IDS: &[(&str, &str)] = &[("myagents-browser", "agenteam-browser")];

/// Map renamed ids and drop duplicates, keeping order. Returns None when the
/// list holds no renamed id so callers can tell nothing changed.
pub(crate) fn canonicalize_mcp_server_ids(ids: &[String]) -> Option<Vec<String>> {
    let renamed = |id: &str| {
        RENAMED_MCP_SERVER_IDS
            .iter()
            .find(|(old, _)| *old == id)
            .map(|(_, new)| *new)
    };
    if !ids.iter().any(|id| renamed(id).is_some()) {
        return None;
    }
    let mut out: Vec<String> = Vec::with_capacity(ids.len());
    for id in ids {
        let next = renamed(id).unwrap_or(id).to_string();
        if !out.contains(&next) {
            out.push(next);
        }
    }
    Some(out)
}
pub(crate) fn normalize_mcp_selection_field(value: &mut serde_json::Value) -> bool {
    use serde_json::Value;
    let Some(obj) = value.as_object_mut() else {
        return false;
    };
    let Some(current) = obj.get("mcpEnabledServers") else {
        return false;
    };
    if current.is_null() {
        obj.remove("mcpEnabledServers");
        return true;
    }
    let parsed = if let Some(text) = current.as_str() {
        let text = text.trim();
        match serde_json::from_str::<Value>(text) {
            Ok(parsed) => parsed,
            // JSON.parse accepts overflowing numbers as Infinity; those arrays
            // fail the string-only check in TypeScript. Validate syntax without
            // materializing numbers so Rust never reinterprets them as IDs.
            Err(_) if serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok() => {
                serde_json::json!([])
            }
            Err(_) => {
                let ids = text
                    .strip_prefix('[')
                    .and_then(|text| text.strip_suffix(']'))
                    .map(|inner| inner.split(',').map(str::trim).collect::<Vec<_>>());
                match ids {
                    Some(ids)
                        if ids.iter().all(|id| {
                            !id.is_empty()
                                && id
                                    .bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b"_./:@+-".contains(&b))
                        }) =>
                    {
                        serde_json::json!(ids)
                    }
                    _ => serde_json::json!([]),
                }
            }
        }
    } else {
        current.clone()
    };
    let normalized = match parsed.as_array() {
        Some(ids) if ids.iter().all(Value::is_string) => {
            let ids: Vec<String> = ids
                .iter()
                .filter_map(|id| id.as_str().map(str::to_string))
                .collect();
            match canonicalize_mcp_server_ids(&ids) {
                Some(next) => serde_json::json!(next),
                None => parsed,
            }
        }
        _ => serde_json::json!([]),
    };
    if *current == normalized {
        return false;
    }
    obj.insert("mcpEnabledServers".to_string(), normalized);
    true
}

pub(crate) fn normalize_config_mcp_selections(value: &mut serde_json::Value) -> bool {
    let mut changed = normalize_mcp_selection_field(value);
    for key in ["agents", "projects", "imBotConfigs"] {
        if let Some(holders) = value.get_mut(key).and_then(serde_json::Value::as_array_mut) {
            for holder in holders {
                changed |= normalize_mcp_selection_field(holder);
            }
        }
    }
    for key in ["launcherLastUsed", "imBotConfig"] {
        if let Some(holder) = value.get_mut(key) {
            changed |= normalize_mcp_selection_field(holder);
        }
    }
    changed
}
