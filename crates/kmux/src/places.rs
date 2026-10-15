//! Saved switcher destinations, stored separately from connection settings.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

pub const LIMIT: usize = 24;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPlace {
    pub kind: String,
    pub host: String,
    #[serde(default)]
    pub session: String,
    #[serde(default)]
    pub tab: String,
    #[serde(default)]
    pub pane: String,
}

impl SavedPlace {
    pub fn valid(&self) -> bool {
        let ids = [&self.host, &self.session, &self.tab, &self.pane];
        if ids
            .iter()
            .any(|id| id.len() > 160 || id.chars().any(char::is_control))
            || self.host.is_empty()
        {
            return false;
        }
        match self.kind.as_str() {
            "host" => self.session.is_empty() && self.tab.is_empty() && self.pane.is_empty(),
            "session" => !self.session.is_empty() && self.tab.is_empty() && self.pane.is_empty(),
            "pane" => !self.session.is_empty() && !self.tab.is_empty() && !self.pane.is_empty(),
            _ => false,
        }
    }
}

pub fn load(path: &Path) -> Vec<SavedPlace> {
    let Ok(bytes) = fs::read(path) else {
        return Vec::new();
    };
    let Ok(places) = serde_json::from_slice::<Vec<SavedPlace>>(&bytes) else {
        return Vec::new();
    };
    let mut clean = Vec::new();
    for place in places {
        if place.valid() && !clean.contains(&place) && clean.len() < LIMIT {
            clean.push(place);
        }
    }
    clean
}

pub fn toggle(places: &mut Vec<SavedPlace>, place: SavedPlace) -> Result<(), String> {
    if !place.valid() {
        return Err("invalid saved place".into());
    }
    if let Some(index) = places.iter().position(|item| item == &place) {
        places.remove(index);
    } else if places.len() < LIMIT {
        places.push(place);
    } else {
        return Err("saved places are full".into());
    }
    Ok(())
}

pub fn save(path: &Path, places: &[SavedPlace]) -> Result<(), String> {
    let parent = path.parent().ok_or("invalid saved places path")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec(places).map_err(|e| e.to_string())?;
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toggle_preserves_machine_scoped_ids_and_persists() {
        let dir = std::env::temp_dir().join(format!("kmux-places-{}", std::process::id()));
        let path = dir.join("places.json");
        let mut places = Vec::new();
        let first = SavedPlace {
            kind: "pane".into(),
            host: "one".into(),
            session: "s".into(),
            tab: "t".into(),
            pane: "p".into(),
        };
        let second = SavedPlace {
            host: "two".into(),
            ..first.clone()
        };
        toggle(&mut places, first.clone()).unwrap();
        toggle(&mut places, second.clone()).unwrap();
        save(&path, &places).unwrap();
        assert_eq!(load(&path), vec![first.clone(), second]);
        toggle(&mut places, first).unwrap();
        assert_eq!(places.len(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_malformed_targets() {
        let mut places = Vec::new();
        let bad = SavedPlace {
            kind: "pane".into(),
            host: "one".into(),
            session: "s".into(),
            tab: "".into(),
            pane: "p".into(),
        };
        assert!(toggle(&mut places, bad).is_err());
        assert!(places.is_empty());
    }
}
