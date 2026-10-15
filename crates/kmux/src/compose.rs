//! Durable Compose draft and the result of its last send attempt.
use crate::api::{Action, Snapshot};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
};

pub const DRAFT_LIMIT: usize = 64 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub id: String,
    pub state: String,
    #[serde(default)]
    pub detail: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    pub draft: String,
    #[serde(default)]
    pub receipt: Option<Receipt>,
}

pub fn valid_draft(draft: &str) -> bool {
    draft.len() <= DRAFT_LIMIT
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Send text and optional Enter in order. A failed step stops the sequence;
/// neither step is replayed because a timeout may mean it reached the pane.
pub fn send_actions(
    text: &str,
    enter: bool,
    mut send: impl FnMut(Action) -> Result<Snapshot, String>,
    mut after_text: impl FnMut(&Snapshot),
) -> Result<Snapshot, String> {
    let mut last = None;
    if !text.is_empty() {
        let snapshot = send(Action::Text {
            text: text.into(),
            paste: true,
        })?;
        after_text(&snapshot);
        last = Some(snapshot);
    }
    if enter {
        last = Some(send(Action::Key {
            key: "Enter".into(),
        })?);
    }
    last.ok_or_else(|| "empty Compose send".into())
}

pub fn load(path: &Path) -> Store {
    let Ok(bytes) = fs::read(path) else {
        return Store::default();
    };
    let Ok(mut store) = serde_json::from_slice::<Store>(&bytes) else {
        return Store::default();
    };
    if !valid_draft(&store.draft) {
        return Store::default();
    }
    if let Some(receipt) = &mut store.receipt {
        if !valid_id(&receipt.id) {
            store.receipt = None;
        } else if receipt.state == "sending" {
            receipt.state = "uncertain".into();
            receipt.detail = "kmux restarted during Send; delivery is uncertain".into();
        }
    }
    store
}

pub fn save(path: &Path, store: &Store) -> Result<(), String> {
    let parent = path.parent().ok_or("invalid compose path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    file.write_all(&serde_json::to_vec(store).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_send_keeps_draft_and_becomes_uncertain() {
        let dir = std::env::temp_dir().join(format!("kmux-compose-{}", std::process::id()));
        let path = dir.join("compose.json");
        let store = Store {
            draft: "run this".into(),
            receipt: Some(Receipt {
                id: "123-a".into(),
                state: "sending".into(),
                detail: String::new(),
            }),
        };
        save(&path, &store).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let loaded = load(&path);
        assert_eq!(loaded.draft, "run this");
        assert_eq!(loaded.receipt.unwrap().state, "uncertain");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn timeout_after_text_does_not_replay_or_send_extra_keys() {
        let mut calls = Vec::new();
        let mut text_acked = false;
        let result = send_actions(
            "hello",
            true,
            |action| {
                calls.push(action);
                if calls.len() == 1 {
                    Ok(Snapshot {
                        version: crate::api::VERSION,
                        machine: "host".into(),
                        machines: vec![],
                        sessions: vec![],
                        tabs: vec![],
                        panes: vec![],
                        selection: Default::default(),
                        terminal: Default::default(),
                    })
                } else {
                    Err("backend timed out".into())
                }
            },
            |_| text_acked = true,
        );
        assert_eq!(result.unwrap_err(), "backend timed out");
        assert!(text_acked);
        assert_eq!(calls.len(), 2);
        assert!(matches!(calls[0], Action::Text { paste: true, .. }));
        assert!(matches!(calls[1], Action::Key { .. }));
    }
}
