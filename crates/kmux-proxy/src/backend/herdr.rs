//! Herdr through `herdr_bridge.py`, a JSON-lines relay for its socket API.
use super::{string, Inventory, Link};
use crate::hosts::Host;
use kmuxd::api::{Agent, Pane, Selection, Session, Tab};
use kmuxd::tmux_keys::shell_quote as quote;
use serde_json::{json, Value};

pub(super) fn bridge_command(host: &Host, mode: &str) -> String {
    // A socket override may refer to an externally managed server; only
    // auto-start when the configured/default session is known.
    let (socket, start_session) = match (&*host.herdr_socket, &*host.herdr_session) {
        ("", "") => ("~/.config/herdr/herdr.sock".into(), "default"),
        ("", session) => (
            format!("~/.config/herdr/sessions/{session}/herdr.sock"),
            session,
        ),
        (socket, _) => (socket.into(), ""),
    };
    format!(
        "python3 -u -c {} {} {mode} {}",
        quote(include_str!("../herdr_bridge.py")),
        kmuxd::tmux_keys::tmux_quote(&socket),
        quote(start_session)
    )
}

impl Link {
    /// Herdr has no RPC that sets a pane's cell size, so attach a sized TUI
    /// client for the life of this link and zoom a split pane to fill it.
    pub(super) fn herdr_fit(&mut self, pane: &str) -> Result<(), String> {
        if pane.is_empty() {
            return Ok(());
        }
        let reply = self.rpc("pane.layout", json!({"pane_id": pane}))?;
        let layout = reply.get("layout").unwrap_or(&reply);
        if json_cells(&layout["area"]) != Some((self.cols, self.rows)) {
            self.attach_herdr_ui();
        }
        let zoomed = layout["zoomed"].as_bool().unwrap_or(false);
        let panes = layout["panes"].as_array().map_or(0, Vec::len);
        if !zoomed && panes > 1 {
            let _ = self.rpc("pane.zoom", json!({"pane_id": pane, "mode": "on"}));
        }
        Ok(())
    }

    fn attach_herdr_ui(&mut self) {
        if self.herdr_ui.is_none() {
            self.herdr_ui = crate::pty::spawn_herdr_ui(&self.host, self.cols, self.rows).ok();
        }
    }

    pub(super) fn herdr_inventory(&mut self) -> Result<Inventory, String> {
        let reply = self.rpc("session.snapshot", json!({}))?;
        let snapshot = reply.get("snapshot").unwrap_or(&reply);
        let list = |key: &str| snapshot[key].as_array().into_iter().flatten();
        Ok(Inventory {
            sessions: list("workspaces")
                .map(|v| Session {
                    id: string(v, "workspace_id"),
                    name: string(v, "label"),
                    agents: None,
                })
                .collect(),
            tabs: list("tabs")
                .map(|v| Tab {
                    id: string(v, "tab_id"),
                    session: string(v, "workspace_id"),
                    name: string(v, "label"),
                    agents: None,
                })
                .collect(),
            panes: list("panes")
                .map(|v| Pane {
                    id: string(v, "pane_id"),
                    tab: string(v, "tab_id"),
                    session: string(v, "workspace_id"),
                    command: string(v, "agent"),
                    agent: agent(v),
                    cwd: v["foreground_cwd"]
                        .as_str()
                        .or(v["cwd"].as_str())
                        .unwrap_or("")
                        .into(),
                })
                .collect(),
        }
        .with_agents())
    }

    pub(super) fn herdr_capture(&mut self, pane: &str) -> Result<String, String> {
        let reply = self.rpc(
            "pane.read",
            json!({"pane_id":pane,"source":"recent","lines":524,"format":"ansi","strip_ansi":false}),
        )?;
        Ok(string(&reply["read"], "text"))
    }

    pub(super) fn herdr_text(&mut self, pane: &str, text: &str) -> Result<(), String> {
        self.rpc("pane.send_text", json!({"pane_id":pane,"text":text}))?;
        Ok(())
    }

    pub(super) fn herdr_key(&mut self, pane: &str, key: &str) -> Result<(), String> {
        self.rpc(
            "pane.send_keys",
            json!({"pane_id":pane,"keys":[key_name(key)]}),
        )?;
        Ok(())
    }

    pub(super) fn herdr_create_session(&mut self, name: &str) -> Result<String, String> {
        let reply = self.rpc("workspace.create", json!({"label":name,"focus":false}))?;
        Ok(string(&reply["workspace"], "workspace_id"))
    }

    pub(super) fn herdr_create_tab(
        &mut self,
        session: &str,
        cwd: Option<&str>,
    ) -> Result<String, String> {
        let reply = self.rpc(
            "tab.create",
            json!({"workspace_id":session,"cwd":cwd,"focus":false}),
        )?;
        Ok(string(&reply["tab"], "tab_id"))
    }

    pub(super) fn herdr_close_tab(&mut self, selection: &Selection) -> Result<(), String> {
        self.rpc("tab.close", json!({"tab_id":selection.tab}))?;
        Ok(())
    }
}

fn agent(v: &Value) -> Option<Agent> {
    let name = v["display_agent"]
        .as_str()
        .filter(|name| !name.is_empty())
        .or_else(|| v["agent"].as_str().filter(|name| !name.is_empty()))?;
    Some(Agent {
        name: name.into(),
        state: serde_json::from_value(v["agent_status"].clone()).unwrap_or_default(),
        source: "herdr".into(),
    })
}

fn key_name(key: &str) -> String {
    key.replace("C-", "ctrl+")
        .replace("M-", "alt+")
        .replace("S-", "shift+")
        .to_lowercase()
        .replace("escape", "esc")
}

fn json_cells(value: &Value) -> Option<(u16, u16)> {
    Some((
        value.get("width")?.as_u64()? as u16,
        value.get("height")?.as_u64()? as u16,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kmuxd::api::AgentState;

    #[test]
    fn bridge_starts_only_known_sessions() {
        let tail = |session: &str, socket: &str| {
            let command = bridge_command(
                &Host {
                    herdr_session: session.into(),
                    herdr_socket: socket.into(),
                    ..Host::default()
                },
                "events",
            );
            command[command.rfind('\n').unwrap()..]
                .rsplit_once("' '")
                .unwrap()
                .1
                .to_string()
        };
        assert_eq!(tail("", ""), "~/.config/herdr/herdr.sock' events default");
        assert_eq!(
            tail("work", ""),
            "~/.config/herdr/sessions/work/herdr.sock' events work"
        );
        assert_eq!(tail("work", "/run/h.sock"), "/run/h.sock' events ''");
    }

    #[test]
    fn json_cells_need_both_dimensions() {
        assert_eq!(json_cells(&json!({"width":80,"height":24})), Some((80, 24)));
        assert_eq!(json_cells(&json!({"width":80})), None);
    }

    #[test]
    fn herdr_labels_and_future_states_are_safe() {
        let labelled = agent(
            &json!({"agent":"codex","display_agent":"Review <project>","agent_status":"blocked"}),
        )
        .unwrap();
        assert_eq!(labelled.name, "Review <project>");
        assert_eq!(labelled.state, AgentState::Blocked);
        assert_eq!(labelled.source, "herdr");
        assert_eq!(
            agent(&json!({"agent":"codex","agent_status":"future"}))
                .unwrap()
                .state,
            AgentState::Unknown
        );
        assert!(agent(&json!({"agent":null,"agent_status":"idle"})).is_none());
    }
}
