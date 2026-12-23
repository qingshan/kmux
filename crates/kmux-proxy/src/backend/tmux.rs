//! tmux through one persistent control-mode (`tmux -CC`) client.
use super::{remote_command, Inventory, Link, ReplyParser};
use crate::hosts::Host;
use kmuxd::api::{Pane, Selection, Session, Tab};
use kmuxd::tmux_keys::{shell_quote, tmux_quote as quote};

/// Collects the lines between `%begin` and its matching `%end` or `%error`.
#[derive(Default)]
pub(super) struct Blocks {
    open: Option<(String, String)>,
}
impl ReplyParser for Blocks {
    fn line(&mut self, line: &str) -> Option<Result<String, String>> {
        let line = line.trim_start_matches("\u{1b}P1000p");
        let Some((id, text)) = self.open.as_mut() else {
            if let Some(id) = line.strip_prefix("%begin ") {
                self.open = Some((id.into(), String::new()));
            }
            return None;
        };
        let failed = if line.strip_prefix("%end ") == Some(id.as_str()) {
            false
        } else if line.strip_prefix("%error ") == Some(id.as_str()) {
            true
        } else {
            text.push_str(line);
            text.push('\n');
            return None;
        };
        let (_, text) = self.open.take()?;
        Some(if failed { Err(text) } else { Ok(text) })
    }
}

impl Link {
    pub(super) fn tmux_start(&mut self) -> Result<(), String> {
        // Attaching prints blocks of its own; skip them up to this marker.
        super::send_command(&mut self.input, "display-message -p KMUX_READY")?;
        while self.receive()?.trim() != "KMUX_READY" {}
        self.tmux_client_size()
    }

    fn tmux_client_size(&mut self) -> Result<(), String> {
        self.command(&format!("refresh-client -C {},{}", self.cols, self.rows))?;
        Ok(())
    }

    /// Move the control client onto the selection, then resize the window if
    /// it is still another size. `display-message -t` takes a pane: given a
    /// window id it reads the previously attached session.
    pub(super) fn tmux_fit(&mut self, selection: &Selection) -> Result<(), String> {
        if selection.session.is_empty() || selection.tab.is_empty() {
            return Ok(());
        }
        let tab = quote(&selection.tab);
        self.command(&format!("switch-client -t {}", quote(&selection.session)))?;
        self.command(&format!("select-window -t {tab}"))?;
        let mut size_target = tab.clone();
        if !selection.pane.is_empty() {
            size_target = quote(&selection.pane);
            self.command(&format!("select-pane -t {size_target}"))?;
        }
        self.tmux_client_size()?;
        let size = self.command(&format!(
            "display-message -p -t {size_target} '#{{window_width}} #{{window_height}}'"
        ))?;
        if parse_cells(&size) != Some((self.cols, self.rows)) {
            self.command(&format!(
                "resize-window -t {tab} -x {} -y {}",
                self.cols, self.rows
            ))?;
        }
        Ok(())
    }

    pub(super) fn tmux_inventory(&mut self) -> Result<Inventory, String> {
        let sessions = self
            .command("list-sessions -F '#{session_id}\t#{session_name}'")?
            .lines()
            .filter_map(fields)
            .map(|[id, name]| Session {
                id: id.into(),
                name: name.into(),
                agents: None,
            })
            .collect();
        let tabs = self
            .command("list-windows -a -F '#{session_id}\t#{window_id}\t#{window_name}'")?
            .lines()
            .filter_map(fields)
            .map(|[session, id, name]| Tab {
                id: id.into(),
                session: session.into(),
                name: name.into(),
                agents: None,
            })
            .collect();
        let panes = self
            .command(
                "list-panes -a -F '#{session_id}\t#{window_id}\t#{pane_id}\t\
                 #{pane_current_command}\t#{pane_current_path}'",
            )?
            .lines()
            .filter_map(fields)
            .map(|[session, tab, id, command, cwd]| Pane {
                id: id.into(),
                tab: tab.into(),
                session: session.into(),
                command: command.into(),
                cwd: cwd.into(),
                agent: kmuxd::agents::from_command(command),
            })
            .collect();
        Ok(Inventory {
            sessions,
            tabs,
            panes,
        }
        .with_agents())
    }

    pub(super) fn tmux_capture(&mut self, pane: &str) -> Result<String, String> {
        self.command(&format!("capture-pane -p -e -N -t {} -S -500", quote(pane)))
    }

    pub(super) fn tmux_cursor(
        &mut self,
        pane: &str,
    ) -> Result<Option<(usize, usize, usize)>, String> {
        let text = self.command(&format!(
            "display-message -p -t {} '#{{cursor_x}} #{{cursor_y}} #{{pane_height}}'",
            quote(pane)
        ))?;
        let n: Vec<usize> = text
            .split_whitespace()
            .filter_map(|v| v.parse().ok())
            .collect();
        Ok((n.len() == 3).then(|| (n[0], n[1], n[2])))
    }

    pub(super) fn tmux_text(&mut self, pane: &str, text: &str) -> Result<(), String> {
        self.command(&send_keys_literal(pane, text))?;
        Ok(())
    }

    pub(super) fn tmux_key(&mut self, pane: &str, key: &str) -> Result<(), String> {
        let command = kmuxd::tmux_keys::send_keys_command(key).ok_or("unsupported key")?;
        let rest = command
            .strip_prefix("send-keys ")
            .ok_or("unsupported key")?;
        if rest.starts_with("-K") {
            return Err("client prefix keys are not supported by the unified API".into());
        }
        self.command(&format!("send-keys -t {} {rest}", quote(pane)))?;
        Ok(())
    }

    pub(super) fn tmux_create_session(&mut self, name: &str) -> Result<String, String> {
        let id = self.command(&format!(
            "new-session -d -P -F '#{{session_id}}' -s {}",
            quote(name)
        ))?;
        Ok(id.trim().into())
    }

    pub(super) fn tmux_create_tab(
        &mut self,
        session: &str,
        cwd: Option<&str>,
    ) -> Result<String, String> {
        let id = self.command(&format!(
            "new-window -d -P -F '#{{window_id}}' -t {} {}",
            quote(&format!("{session}:")),
            cwd.map(|p| format!("-c {}", quote(p))).unwrap_or_default()
        ))?;
        Ok(id.trim().into())
    }

    pub(super) fn tmux_close_tab(&mut self, selection: &Selection) -> Result<(), String> {
        self.command(&format!(
            "kill-window -t {}",
            quote(&format!("{}:{}", selection.session, selection.tab))
        ))?;
        Ok(())
    }
}

/// List a machine's sessions with plain tmux commands. Opening a `Link` would
/// attach a client, and could create a session, on a machine nobody selected.
pub(super) fn discover(host: &Host) -> Result<Inventory, String> {
    let remote = format!(
        "python3 -c {} {}",
        shell_quote(include_str!("../tmux_inventory.py")),
        quote(&host.tmux_socket)
    );
    let out = remote_command(host, &remote)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("inventory discovery unavailable".into());
    }
    let mut inventory: Inventory =
        serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    for pane in &mut inventory.panes {
        pane.agent = kmuxd::agents::from_command(&pane.command);
    }
    Ok(inventory.with_agents())
}

/// Exactly `N` tab-separated fields; the last one may itself contain tabs.
fn fields<const N: usize>(line: &str) -> Option<[&str; N]> {
    line.splitn(N, '\t').collect::<Vec<_>>().try_into().ok()
}

/// `send-keys -l` argument for a control-mode command. Newlines and the
/// characters tmux's double-quoted parser treats specially are escaped.
fn send_keys_literal(pane: &str, text: &str) -> String {
    let literal = format!(
        "\"{}\"",
        text.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "\\$")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
    );
    format!("send-keys -l -t {} {literal}", quote(pane))
}

fn parse_cells(text: &str) -> Option<(u16, u16)> {
    let mut nums = text.split_whitespace().filter_map(|s| s.parse().ok());
    Some((nums.next()?, nums.next()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_match_their_own_end_and_report_errors() {
        let mut blocks = Blocks::default();
        assert_eq!(blocks.line("\u{1b}P1000p%begin 1 2 0"), None);
        assert_eq!(blocks.line("%end 9 9 0"), None, "pane text, not our end");
        assert_eq!(
            blocks.line("%end 1 2 0"),
            Some(Ok("%end 9 9 0\n".to_string()))
        );
        assert_eq!(blocks.line("%window-add @1"), None);
        assert_eq!(blocks.line("%begin 3 4 0"), None);
        assert_eq!(blocks.line("no such pane"), None);
        assert_eq!(
            blocks.line("%error 3 4 0"),
            Some(Err("no such pane\n".to_string()))
        );
    }

    #[test]
    fn fields_require_every_column() {
        assert_eq!(fields("$0\t@1\ta\tb"), Some(["$0", "@1", "a\tb"]));
        assert_eq!(fields::<3>("$0\t@1"), None);
    }

    #[test]
    fn parse_cells_reads_width_then_height() {
        assert_eq!(parse_cells("80 24\n"), Some((80, 24)));
        assert_eq!(parse_cells("120 40 extra"), Some((120, 40)));
        assert_eq!(parse_cells("80"), None);
    }

    #[test]
    fn tmux_literal_keeps_bracketed_paste_and_quotes() {
        let wrapped = kmuxd::bracketed_paste_text("printf '\\e[8;24;80t'");
        let cmd = send_keys_literal("%1", &wrapped);
        assert!(cmd.starts_with("send-keys -l -t '%1' \""));
        assert!(cmd.contains("\x1b[200~"));
        assert!(cmd.contains("\x1b[201~"));
        assert!(cmd.contains("printf '\\\\e[8;24;80t'"));
    }
}
