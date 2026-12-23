//! Atomic replacement of the small JSON files under the package's `var/`.
use std::{fs, path::Path};

/// Write `value` beside `path`, then rename it into place, so a reader or a
/// power loss sees either the old file or the new one.
pub(crate) fn replace(
    path: &Path,
    value: &[u8],
    write: impl FnOnce(&Path, &[u8]) -> std::io::Result<()>,
) -> Result<(), String> {
    let error = |step: &str, e: std::io::Error| format!("{step} {}: {e}", path.display());
    let parent = path.parent().ok_or("invalid storage path")?;
    fs::create_dir_all(parent).map_err(|e| error("mkdir for", e))?;
    let tmp = path.with_extension("json.tmp");
    write(&tmp, value).map_err(|e| error("write", e))?;
    fs::rename(&tmp, path).map_err(|e| error("replace", e))
}
