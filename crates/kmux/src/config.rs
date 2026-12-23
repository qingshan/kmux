//! kmuxd settings at `/mnt/us/kmux/var/config.json`: proxy URL, shared
//! token, an optional SOCKS5 proxy, and the terminal size.
//!
//! Loading is lenient (defaults on a missing or corrupt file); saving is atomic.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default = "default_proxy_url")]
    pub proxy_url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default = "default_socks5")]
    pub socks5: String,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    /// Oasis page-turn buttons input device (gpio-keys). kmuxd reads it
    /// directly since the framework consumes the keys before the WebKit.
    #[serde(default = "default_buttons_device")]
    pub buttons_device: String,
    /// Last selected machine id. Empty means the proxy's default host.
    #[serde(default)]
    pub active_host: String,
}

fn default_buttons_device() -> String {
    "/dev/input/event3".to_string()
}

/// Empty, so a token is never sent to a server the user did not choose.
pub fn default_proxy_url() -> String {
    String::new()
}
pub fn default_socks5() -> String {
    String::new()
}
pub fn default_cols() -> u16 {
    80
}
pub fn default_rows() -> u16 {
    24
}

impl Config {
    /// Whether there is enough here to contact the proxy.
    pub fn is_complete(&self) -> bool {
        !self.proxy_url.is_empty() && !self.token.is_empty()
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            proxy_url: default_proxy_url(),
            token: String::new(),
            socks5: default_socks5(),
            cols: default_cols(),
            rows: default_rows(),
            buttons_device: default_buttons_device(),
            active_host: String::new(),
        }
    }
}

pub fn load(path: &Path) -> Config {
    let Ok(text) = fs::read_to_string(path) else {
        return Config::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

pub fn save(path: &Path, config: &Config) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
    crate::storage::replace(path, &json, |tmp, data| fs::write(tmp, data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults() {
        let c = Config::default();
        assert_eq!(c.cols, 80);
        assert_eq!(c.rows, 24);
        assert_eq!(c.socks5, "");
        assert_eq!(c.proxy_url, "");
        let token_only = Config {
            token: "t".into(),
            ..Config::default()
        };
        assert!(!token_only.is_complete());
    }

    #[test]
    fn roundtrip() {
        let dir = std::env::temp_dir().join(format!("kmux-config-{}", crate::now_epoch()));
        let path = dir.join("config.json");
        let c = Config {
            proxy_url: "http://x:1".into(),
            token: "t".into(),
            socks5: "".into(),
            cols: 100,
            rows: 40,
            buttons_device: "/dev/input/event3".into(),
            active_host: "home".into(),
        };
        save(&path, &c).unwrap();
        assert_eq!(load(&path), c);
        let _ = fs::remove_dir_all(&dir);
    }
}
