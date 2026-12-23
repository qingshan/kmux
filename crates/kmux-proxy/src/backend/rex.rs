//! Rex through `rex_bridge.py`, which runs the documented `rex` CLI.
use super::{string, Inventory, Link};
use crate::hosts::Host;
use kmuxd::api::{Agent, AgentState, Selection};
use kmuxd::tmux_keys::tmux_quote as quote;
use serde_json::{json, Value};

pub(super) fn bridge_command(host: &Host, mode: &str) -> String {
    format!(
        "python3 -u -c {} {} {mode}",
        quote(include_str!("../rex_bridge.py")),
        quote(&host.rex_server)
    )
}

impl Link {
    /// Rex sizes a terminal for the client that owns it. Claim the pane once
    /// per selection, so a desktop client can still take it back.
    pub(super) fn rex_fit(&mut self, selection: &Selection) -> Result<(), String> {
        if selection.pane.is_empty() || self.rex_fitted.as_ref() == Some(&selection.pane) {
            return Ok(());
        }
        self.rpc(
            "fit",
            json!({"session":selection.session,"pane":selection.pane,
                "cols":self.cols,"rows":self.rows}),
        )?;
        self.rex_fitted = Some(selection.pane.clone());
        Ok(())
    }

    pub(super) fn rex_inventory(&mut self) -> Result<Inventory, String> {
        inventory(self.rpc("inventory", json!({}))?)
    }

    pub(super) fn rex_capture(&mut self, selection: &Selection) -> Result<String, String> {
        let reply = self.rpc(
            "capture",
            json!({"session":selection.session,"pane":selection.pane}),
        )?;
        let cell = |v: &Value| v.as_u64().map(|n| n as usize);
        self.rex_cursor = cell(&reply["cursor"]["x"])
            .zip(cell(&reply["cursor"]["y"]))
            .zip(cell(&reply["rows"]))
            .map(|((x, y), rows)| (x, y, rows));
        Ok(string(&reply, "text"))
    }

    pub(super) fn rex_text(&mut self, selection: &Selection, text: &str) -> Result<(), String> {
        self.rpc(
            "text",
            json!({"session":selection.session,"pane":selection.pane,"text":text}),
        )?;
        Ok(())
    }

    pub(super) fn rex_key(&mut self, selection: &Selection, key: &str) -> Result<(), String> {
        match parse_key(key).ok_or("unsupported key")? {
            Key::Text(text) => self.rex_text(selection, &text),
            Key::Named(key) => {
                self.rpc(
                    "key",
                    json!({"session":selection.session,"pane":selection.pane,"key":key}),
                )?;
                Ok(())
            }
        }
    }

    pub(super) fn rex_create_session(&mut self, name: &str) -> Result<String, String> {
        let reply = self.rpc("create_session", json!({"name":name}))?;
        Ok(string(&reply, "id"))
    }

    pub(super) fn rex_create_tab(
        &mut self,
        session: &str,
        cwd: Option<&str>,
    ) -> Result<String, String> {
        let reply = self.rpc("create_tab", json!({"session":session,"cwd":cwd}))?;
        Ok(string(&reply, "id"))
    }

    pub(super) fn rex_close_tab(&mut self, selection: &Selection) -> Result<(), String> {
        self.rpc(
            "close_tab",
            json!({"session":selection.session,"tab":selection.tab}),
        )?;
        Ok(())
    }
}

/// The Rex bridge already uses kmux names; only agent status needs mapping.
fn inventory(mut value: Value) -> Result<Inventory, String> {
    for pane in value["panes"].as_array_mut().into_iter().flatten() {
        let command = string(pane, "command");
        pane["agent"] = json!(agent(&pane["status"], &command));
    }
    let inventory: Inventory = serde_json::from_value(value).map_err(|e| e.to_string())?;
    Ok(inventory.with_agents())
}

/// Status a program reported to Rex (OSC 7501), else identity from its name.
fn agent(status: &Value, command: &str) -> Option<kmuxd::api::Agent> {
    let Some(state) = status["state"].as_str() else {
        return kmuxd::agents::from_command(command);
    };
    let name = [
        &status["effective_app"],
        &status["app"],
        &status["owner"]["name"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .chain([command])
    .find(|name| !name.is_empty())?;
    Some(Agent {
        name: name.into(),
        state: match state {
            "working" => AgentState::Working,
            // A failed program needs the user as much as a waiting one.
            "blocked" | "error" => AgentState::Blocked,
            "done" => AgentState::Done,
            // Rex: treat a state you don't know as idle.
            _ => AgentState::Idle,
        },
        source: "rex".into(),
    })
}

#[derive(Debug, PartialEq, Eq)]
enum Key {
    /// A `rex send-key` name, encoded for the terminal's current modes.
    Named(String),
    /// Symbols `send-key` has no name for are typed as text.
    Text(String),
}

fn parse_key(key: &str) -> Option<Key> {
    let (mut mods, mut alt, mut ctrl, mut base) = (String::new(), false, false, key);
    loop {
        let (name, rest) = if let Some(rest) = base.strip_prefix("C-") {
            ctrl = true;
            ("ctrl+", rest)
        } else if let Some(rest) = base.strip_prefix("M-") {
            alt = true;
            ("alt+", rest)
        } else if let Some(rest) = base.strip_prefix("S-") {
            ("shift+", rest)
        } else {
            break;
        };
        if rest.is_empty() {
            return None;
        }
        mods.push_str(name);
        base = rest;
    }
    let mut chars = base.chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        if c.is_control() {
            return None;
        }
        return Some(if c.is_ascii_alphanumeric() || ctrl {
            Key::Named(format!("{mods}{c}"))
        } else {
            Key::Text(format!("{}{c}", if alt { "\x1b" } else { "" }))
        });
    }
    let name = match base {
        "Enter" => "enter",
        "Escape" | "Esc" => "escape",
        "Tab" => "tab",
        "Space" => "space",
        "Backspace" | "BSpace" => "backspace",
        "Delete" | "DC" => "delete",
        "Up" => "up",
        "Down" => "down",
        "Left" => "left",
        "Right" => "right",
        "Home" => "home",
        "End" => "end",
        "PageUp" | "PPage" => "page_up",
        "PageDown" | "NPage" => "page_down",
        _ => return None,
    };
    Some(Key::Named(format!("{mods}{name}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rex_status_maps_to_agent_states() {
        let state_of = |state: &str| {
            agent(&json!({"state":state,"app":"claude-code"}), "claude")
                .unwrap()
                .state
        };
        assert_eq!(state_of("working"), AgentState::Working);
        assert_eq!(state_of("blocked"), AgentState::Blocked);
        assert_eq!(state_of("error"), AgentState::Blocked);
        assert_eq!(state_of("done"), AgentState::Done);
        assert_eq!(state_of("future"), AgentState::Idle);
        let unnamed = agent(&json!({"state":"idle"}), "make").unwrap();
        assert_eq!(
            (unnamed.name.as_str(), unnamed.source.as_str()),
            ("make", "rex")
        );
        // Without a report, fall back to conservative identity detection.
        assert_eq!(agent(&Value::Null, "codex").unwrap().source, "command");
        assert!(agent(&Value::Null, "fish").is_none());
    }

    #[test]
    fn rex_inventory_rolls_agents_up() {
        let inventory = inventory(json!({
            "sessions":[{"id":"s","name":"work"}],
            "tabs":[{"id":"t","session":"s","name":"api"}],
            "panes":[{"id":"p","tab":"t","session":"s","command":"claude","cwd":"/tmp",
                "status":{"state":"blocked","app":"claude-code"}}]
        }))
        .unwrap();
        assert_eq!(
            inventory.panes[0].agent.as_ref().unwrap().name,
            "claude-code"
        );
        assert_eq!(
            inventory.tabs[0].agents.as_ref().unwrap().state,
            AgentState::Blocked
        );
    }

    #[test]
    fn rex_keys_use_send_key_names() {
        let named = |key: &str, want: &str| {
            assert_eq!(parse_key(key), Some(Key::Named(want.into())), "{key}");
        };
        named("Enter", "enter");
        named("PageUp", "page_up");
        named("C-c", "ctrl+c");
        named("C-M-z", "ctrl+alt+z");
        named("S-Tab", "shift+tab");
        named("G", "G");
        assert_eq!(parse_key("|"), Some(Key::Text("|".into())));
        assert_eq!(parse_key("M-:"), Some(Key::Text("\x1b:".into())));
        assert_eq!(parse_key("-"), Some(Key::Text("-".into())));
        for key in ["", "C-", "K:C-b Up", "Bogus"] {
            assert_eq!(parse_key(key), None, "{key}");
        }
    }
}
