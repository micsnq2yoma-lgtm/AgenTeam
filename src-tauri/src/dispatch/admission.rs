use super::*;
pub(super) const GIB: u64 = 1 << 30;
pub(super) fn disk_ok(free: u64, reserved: u64, blocked: bool, heavy: bool) -> bool {
    free.saturating_sub(reserved)
        >= GIB
            * if heavy {
                20
            } else if blocked {
                15
            } else {
                10
            }
}
pub(super) fn volumes(paths: &[&Path]) -> Result<BTreeMap<PathBuf, u64>, String> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut out = BTreeMap::new();
    for path in paths {
        let canonical = path.canonicalize().map_err(|e| e.to_string())?;
        let path = Path::new(
            canonical
                .to_str()
                .ok_or("Invalid volume")?
                .trim_start_matches(r"\\?\"),
        );
        let d = disks
            .list()
            .iter()
            .filter(|d| path.starts_with(d.mount_point()))
            .max_by_key(|d| d.mount_point().as_os_str().len())
            .ok_or("Unknown volume")?;
        out.insert(d.mount_point().to_owned(), d.available_space());
    }
    Ok(out)
}
