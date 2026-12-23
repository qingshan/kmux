//! One connection to a machine's backend, behind one set of operations.
//!
//! `Link` owns the transport: a child process, its reply channel, and change
//! events. Each submodule holds everything specific to one backend.
mod herdr;
mod rex;
mod tmux;

use crate::{config::Config, hosts::Host};
use kmuxd::api::{Backend, Pane, Selection, Session, Tab};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::FromRawFd;
use std::process::{Child, Command, Stdio};
use std::sync::{
    mpsc::{self, Receiver},
    Arc,
};
use std::time::{Duration, Instant};

const REPLY_TIMEOUT: Duration = Duration::from_secs(8);
/// Refresh an event-backed inventory this often in case an event was missed.
const INVENTORY_TTL: Duration = Duration::from_secs(10);

#[derive(Clone, Default, serde::Deserialize)]
pub struct Inventory {
    pub sessions: Vec<Session>,
    pub tabs: Vec<Tab>,
    pub panes: Vec<Pane>,
}
impl Inventory {
    fn with_agents(mut self) -> Self {
        for session in &mut self.sessions {
            session.agents = kmuxd::agents::summarize(
                self.panes
                    .iter()
                    .filter(|p| p.session == session.id)
                    .filter_map(|p| p.agent.as_ref()),
            );
        }
        for tab in &mut self.tabs {
            tab.agents = kmuxd::agents::summarize(
                self.panes
                    .iter()
                    .filter(|p| p.session == tab.session && p.tab == tab.id)
                    .filter_map(|p| p.agent.as_ref()),
            );
        }
        self
    }
}

pub struct Link {
    child: Child,
    input: Box<dyn Write + Send>,
    replies: Receiver<Result<String, String>>,
    host: Host,
    pub events: Arc<crate::events::Events>,
    inventory_cache: Option<(u64, Instant, Inventory)>,
    cols: u16,
    rows: u16,
    /// Sized Herdr client and its pty master, once one is needed.
    herdr_ui: Option<(Child, i32)>,
    /// Rex pane already claimed at cols×rows; cleared to claim it again.
    rex_fitted: Option<String>,
    /// Cursor (x, y, pane rows) from the latest Rex capture.
    rex_cursor: Option<(usize, usize, usize)>,
}
impl Drop for Link {
    fn drop(&mut self) {
        self.events.signal(false);
        if let Some((mut ui, master)) = self.herdr_ui.take() {
            let _ = ui.kill();
            let _ = ui.wait();
            unsafe { libc::close(master) };
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Turns transport lines into command replies. `None` means "not yet".
trait ReplyParser: Send {
    fn line(&mut self, line: &str) -> Option<Result<String, String>>;
}

/// The Python bridges answer with one JSON line per request, and interleave
/// `kmux_event` lines that announce inventory changes.
struct BridgeLines {
    machine: String,
    events: Arc<crate::events::Events>,
}
impl ReplyParser for BridgeLines {
    fn line(&mut self, line: &str) -> Option<Result<String, String>> {
        if let Ok(value) = serde_json::from_str::<Value>(line) {
            if let Some(event) = value["kmux_event"].as_str() {
                self.events.signal(event != "offline");
                crate::catalog::invalidate(&self.machine);
                return None;
            }
        }
        Some(Ok(line.to_string()))
    }
}

fn send_command(input: &mut dyn Write, command: &str) -> Result<(), String> {
    // Any failed write means the child transport is gone. The request layer
    // drops links with this error so the next snapshot opens a fresh one.
    writeln!(input, "{command}").map_err(|e| format!("backend disconnected: {e}"))?;
    input
        .flush()
        .map_err(|e| format!("backend disconnected: {e}"))
}

impl Link {
    pub fn open(cfg: &Config, host: &Host) -> Result<Self, String> {
        Self::open_in_mode(cfg, host, "events")
    }

    /// `mode` is passed to the bridges: "events" also subscribes to changes,
    /// "metadata" only answers requests. tmux has no bridge and ignores it.
    fn open_in_mode(cfg: &Config, host: &Host, mode: &str) -> Result<Self, String> {
        let events = Arc::new(crate::events::Events::default());
        let bridge = |remote: String| {
            let (child, input, output) = spawn_bridge(host, &remote)?;
            let parser = BridgeLines {
                machine: host.id.clone(),
                events: events.clone(),
            };
            Ok::<_, String>((child, input, output, Box::new(parser) as Box<_>))
        };
        type Transport = (
            Child,
            Box<dyn Write + Send>,
            Box<dyn Read + Send>,
            Box<dyn ReplyParser>,
        );
        let (child, input, output, mut parser): Transport = match host.backend {
            Backend::Tmux => {
                let (child, fd) = crate::pty::spawn_tmux(cfg, host)?;
                // SAFETY: spawn_tmux hands over the only copy of the pty master.
                let input = unsafe { std::fs::File::from_raw_fd(fd) };
                let output = input.try_clone().map_err(|e| e.to_string())?;
                let parser = tmux::Blocks::default();
                (child, Box::new(input), Box::new(output), Box::new(parser))
            }
            Backend::Herdr => bridge(herdr::bridge_command(host, mode))?,
            Backend::Rex => bridge(rex::bridge_command(host, mode))?,
        };
        let (tx, replies) = mpsc::channel();
        let reader_events = events.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(output).lines() {
                let Ok(line) = line else { break };
                if let Some(reply) = parser.line(&line) {
                    if tx.send(reply).is_err() {
                        break;
                    }
                }
            }
            reader_events.signal(false);
        });
        let mut link = Self {
            child,
            input,
            replies,
            host: host.clone(),
            events,
            inventory_cache: None,
            cols: cfg.cols,
            rows: cfg.rows,
            herdr_ui: None,
            rex_fitted: None,
            rex_cursor: None,
        };
        match host.backend {
            Backend::Tmux => link.tmux_start()?,
            // Both bridges answer ping once their server is reachable.
            Backend::Herdr | Backend::Rex => {
                link.rpc("ping", json!({}))?;
            }
        }
        Ok(link)
    }

    /// Bring the selected terminal to cols×rows if it is another size.
    pub fn fit(&mut self, selection: &Selection) -> Result<(), String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_fit(selection),
            Backend::Herdr => self.herdr_fit(&selection.pane),
            Backend::Rex => self.rex_fit(selection),
        }
    }

    /// An explicit selection claims a Rex pane again after another client took it.
    pub fn forget_fit(&mut self) {
        self.rex_fitted = None;
    }

    fn receive(&mut self) -> Result<String, String> {
        // The request layer matches "disconnected" and "timed out" to drop the link.
        self.replies.recv_timeout(REPLY_TIMEOUT).map_err(|_| {
            "backend disconnected or timed out; reconnect before retrying input".to_string()
        })?
    }

    fn command(&mut self, command: &str) -> Result<String, String> {
        send_command(&mut self.input, command)?;
        self.receive()
    }

    fn rpc(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let reply =
            self.command(&json!({"id":"kmux","method":method,"params":params}).to_string())?;
        let mut value: Value = serde_json::from_str(&reply).map_err(|e| e.to_string())?;
        if let Some(error) = value.get("error") {
            return Err(match self.host.backend {
                Backend::Rex => string(error, "message"),
                // Herdr errors carry a code that identifies the failure.
                _ => error.to_string(),
            });
        }
        value
            .get_mut("result")
            .map(Value::take)
            .ok_or("missing backend result".into())
    }

    pub fn inventory(&mut self) -> Result<Inventory, String> {
        if self.host.backend == Backend::Tmux {
            return self.tmux_inventory();
        }
        // Cache under the pre-fetch revision: an event during the RPC must
        // force another read, not be lost when the snapshot is installed.
        let stamp = self.events.stamp();
        if let Some((revision, fetched, inventory)) = &self.inventory_cache {
            if stamp.connected && *revision == stamp.revision && fetched.elapsed() < INVENTORY_TTL {
                return Ok(inventory.clone());
            }
        }
        let inventory = if self.host.backend == Backend::Rex {
            self.rex_inventory()?
        } else {
            self.herdr_inventory()?
        };
        self.inventory_cache = Some((stamp.revision, Instant::now(), inventory.clone()));
        Ok(inventory)
    }

    pub fn invalidate_inventory(&mut self) {
        self.inventory_cache = None;
    }

    /// Recent history plus the live screen, with ANSI attributes.
    pub fn capture(&mut self, selection: &Selection) -> Result<String, String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_capture(&selection.pane),
            Backend::Herdr => self.herdr_capture(&selection.pane),
            Backend::Rex => self.rex_capture(selection),
        }
    }

    /// Cursor (x, y, pane rows) for the capture just taken, when known.
    pub fn cursor(&mut self, pane: &str) -> Result<Option<(usize, usize, usize)>, String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_cursor(pane),
            // Herdr's public read API doesn't expose the cursor. Don't invent one.
            Backend::Herdr => Ok(None),
            Backend::Rex => Ok(self.rex_cursor),
        }
    }

    pub fn text(&mut self, selection: &Selection, text: &str, paste: bool) -> Result<(), String> {
        let wrapped;
        let text = if paste {
            wrapped = kmuxd::bracketed_paste_text(text);
            &wrapped
        } else {
            text
        };
        match self.host.backend {
            Backend::Tmux => self.tmux_text(&selection.pane, text),
            Backend::Herdr => self.herdr_text(&selection.pane, text),
            Backend::Rex => self.rex_text(selection, text),
        }
    }

    pub fn key(&mut self, selection: &Selection, key: &str) -> Result<(), String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_key(&selection.pane, key),
            Backend::Herdr => self.herdr_key(&selection.pane, key),
            Backend::Rex => self.rex_key(selection, key),
        }
    }

    pub fn create_session(&mut self, name: &str) -> Result<String, String> {
        if name.trim().is_empty() || name.chars().any(char::is_control) {
            return Err("invalid session name".into());
        }
        match self.host.backend {
            Backend::Tmux => self.tmux_create_session(name),
            Backend::Herdr => self.herdr_create_session(name),
            Backend::Rex => self.rex_create_session(name),
        }
    }

    pub fn create_tab(&mut self, session: &str, cwd: Option<&str>) -> Result<String, String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_create_tab(session, cwd),
            Backend::Herdr => self.herdr_create_tab(session, cwd),
            Backend::Rex => self.rex_create_tab(session, cwd),
        }
    }

    pub fn close_tab(&mut self, selection: &Selection) -> Result<(), String> {
        match self.host.backend {
            Backend::Tmux => self.tmux_close_tab(selection),
            Backend::Herdr => self.herdr_close_tab(selection),
            Backend::Rex => self.rex_close_tab(selection),
        }
    }
}

type Pipes = (Child, Box<dyn Write + Send>, Box<dyn Read + Send>);

fn spawn_bridge(host: &Host, remote: &str) -> Result<Pipes, String> {
    let mut child = remote_command(host, remote)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let input = child.stdin.take().ok_or("missing input")?;
    let output = child.stdout.take().ok_or("missing output")?;
    Ok((child, Box::new(input), Box::new(output)))
}

/// A string field, or "" when it is missing or another type.
fn string(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or("").into()
}

/// Metadata-only queries must not attach, resize panes, or create tmux sessions.
pub fn discover_inventory(cfg: &Config, host: &Host) -> Result<Inventory, String> {
    match host.backend {
        Backend::Tmux => tmux::discover(host),
        Backend::Herdr | Backend::Rex => Link::open_in_mode(cfg, host, "metadata")?.inventory(),
    }
}

/// A shell command on the machine, without a terminal: SSH, or `sudo` for a
/// `local:<user>` target.
pub fn remote_command(host: &Host, remote: &str) -> Command {
    if let Some(user) = host.target.strip_prefix("local:") {
        let mut c = Command::new("sudo");
        c.args(["-n", "-H", "-u", user, "sh", "-c", remote]);
        c
    } else {
        let mut c = Command::new("ssh");
        c.args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=8",
            "-o",
            "ServerAliveInterval=5",
            "-o",
            "ServerAliveCountMax=2",
        ]);
        c.arg("--").arg(&host.target).arg(remote);
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    #[test]
    fn closed_backend_pipe_requests_reconnect() {
        let (mut input, child_end) = UnixStream::pair().unwrap();
        drop(child_end);
        let error = send_command(&mut input, "snapshot").unwrap_err();
        assert!(error.starts_with("backend disconnected:"), "{error}");
        assert!(error.contains("Broken pipe"), "{error}");
    }

    #[test]
    fn bridge_events_never_reach_the_reply_channel() {
        let events = Arc::new(crate::events::Events::default());
        let mut lines = BridgeLines {
            machine: "fixture".into(),
            events: events.clone(),
        };
        assert_eq!(lines.line(r#"{"kmux_event":"ready"}"#), None);
        assert!(events.stamp().connected);
        let reply = r#"{"result":{}}"#;
        assert_eq!(lines.line(reply), Some(Ok(reply.to_string())));
        assert_eq!(lines.line(r#"{"kmux_event":"offline"}"#), None);
        assert!(!events.stamp().connected);
    }
}
