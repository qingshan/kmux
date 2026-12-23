//! The single active backend link and the actions applied to it.
use crate::{
    backend::{Inventory, Link},
    config::Config,
    copy::CopyView,
    hosts,
};
use kmuxd::{
    api::*,
    screen::Screen,
    status::{FileInfo, Status},
    tmux_keys::shell_quote,
};
use std::sync::Mutex;
use std::time::Duration;

struct Active {
    machine: String,
    link: Link,
    selection: Selection,
    copy: Option<CopyView>,
    clipboard: Option<String>,
}
impl Active {
    /// Feed copy mode one key. Yanking or cancelling leaves copy mode.
    fn copy_key(&mut self, key: &str) -> Result<(), String> {
        let copy = self.copy.as_mut().ok_or("enter copy mode first")?;
        if let Some(yanked) = copy.key(key)? {
            if !yanked.is_empty() {
                self.clipboard = Some(yanked);
            }
            self.copy = None;
        }
        Ok(())
    }
}

/// One backend is active per proxy. Requests hold this lock while they run, so
/// input reaches the terminal in order.
static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);

pub fn changes(cfg: &Config, r: ChangesRequest) -> Result<Changes, String> {
    if r.version != VERSION {
        return Err("API version mismatch".into());
    }
    let host =
        hosts::resolve(&cfg.hosts, &cfg.default_host, &r.machine).map_err(|_| "unknown machine")?;
    let events = {
        let slot = ACTIVE.lock().map_err(|_| "backend lock poisoned")?;
        let active = slot
            .as_ref()
            .filter(|a| a.machine == host.id)
            .ok_or("machine changed; refresh first")?;
        active.link.events.clone()
    };
    // Input and host changes are free to proceed while this request waits.
    let stamp = events.wait(r.after, Duration::from_millis(r.timeout_ms.min(5000)));
    Ok(Changes {
        revision: stamp.revision,
        event_updates: stamp.connected,
    })
}

/// Replace each part of the selection that no longer exists with the first
/// one that does.
fn choose(inv: &Inventory, s: &mut Selection) {
    if !inv.sessions.iter().any(|v| v.id == s.session) {
        s.session = inv
            .sessions
            .first()
            .map(|v| v.id.clone())
            .unwrap_or_default();
    }
    if !inv
        .tabs
        .iter()
        .any(|v| v.id == s.tab && v.session == s.session)
    {
        s.tab = inv
            .tabs
            .iter()
            .find(|v| v.session == s.session)
            .map(|v| v.id.clone())
            .unwrap_or_default();
    }
    if !inv
        .panes
        .iter()
        .any(|v| v.id == s.pane && v.tab == s.tab && v.session == s.session)
    {
        s.pane = inv
            .panes
            .iter()
            .find(|v| v.tab == s.tab && v.session == s.session)
            .map(|v| v.id.clone())
            .unwrap_or_default();
    }
}

/// Apply explicit IDs to the selection, or change nothing if one is gone.
fn select(
    inv: &Inventory,
    current: &Selection,
    session: String,
    tab: String,
    pane: String,
) -> Result<Selection, String> {
    let mut next = current.clone();
    if !session.is_empty() {
        if !inv.sessions.iter().any(|s| s.id == session) {
            return Err("session no longer exists".into());
        }
        next.session = session;
    }
    if !tab.is_empty() {
        if !inv
            .tabs
            .iter()
            .any(|t| t.id == tab && t.session == next.session)
        {
            return Err("tab no longer exists".into());
        }
        next.tab = tab;
    }
    choose(inv, &mut next);
    if !pane.is_empty() {
        if !inv
            .panes
            .iter()
            .any(|p| p.id == pane && p.tab == next.tab && p.session == next.session)
        {
            return Err("pane no longer exists".into());
        }
        next.pane = pane;
    }
    Ok(next)
}

fn next_tab(inv: &Inventory, selection: &Selection, previous: bool) -> Option<String> {
    let tabs: Vec<_> = inv
        .tabs
        .iter()
        .filter(|t| t.session == selection.session)
        .collect();
    let i = tabs.iter().position(|t| t.id == selection.tab).unwrap_or(0);
    let step = if previous {
        tabs.len().checked_sub(1)?
    } else {
        1
    };
    tabs.get((i + step).checked_rem(tabs.len())?)
        .map(|t| t.id.clone())
}

#[derive(serde::Deserialize)]
struct Listing {
    files: Vec<FileInfo>,
    truncated: bool,
}

/// List a directory over a separate command, never through the user's pane.
fn list_files(host: &hosts::Host, path: &str) -> Result<Listing, String> {
    let command = format!(
        "python3 -c {} {}",
        shell_quote(include_str!("list_files.py")),
        shell_quote(path)
    );
    let out = crate::backend::remote_command(host, &command)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("directory listing failed".into());
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

pub fn request(cfg: &Config, r: Request) -> Result<Snapshot, String> {
    if r.version != VERSION {
        return Err("API version mismatch: upgrade proxy and Kindle together".into());
    }
    if matches!(r.action, Action::Diagnose) {
        return Ok(crate::diagnose::snapshot(cfg));
    }
    let host =
        hosts::resolve(&cfg.hosts, &cfg.default_host, &r.machine).map_err(|_| "unknown machine")?;
    let mut slot = ACTIVE.lock().map_err(|_| "backend lock poisoned")?;
    let switching = slot.as_ref().is_none_or(|a| a.machine != host.id);
    if switching {
        if !matches!(r.action, Action::Snapshot | Action::Select { .. }) {
            return Err("machine changed; refresh before sending input".into());
        }
        let mut link = Link::open(cfg, host)?;
        let inventory = link.inventory()?;
        let mut selection = Selection::default();
        if host.backend == Backend::Tmux {
            selection.session = inventory
                .sessions
                .iter()
                .find(|s| s.name == host.session)
                .map(|s| s.id.clone())
                .unwrap_or_default();
        }
        choose(&inventory, &mut selection);
        *slot = Some(Active {
            machine: host.id.clone(),
            link,
            selection,
            copy: None,
            clipboard: None,
        });
    }
    let detach = matches!(r.action, Action::Detach);
    let mut result = execute(cfg, r, slot.as_mut().unwrap());
    if detach {
        if let Ok(s) = result.as_mut() {
            s.terminal.connected = false;
        }
        *slot = None;
    }
    // The link cannot be trusted after either; the next snapshot opens another.
    if result
        .as_ref()
        .is_err_and(|e| e.contains("disconnected") || e.contains("timed out"))
    {
        *slot = None;
    }
    result
}

fn execute(cfg: &Config, r: Request, a: &mut Active) -> Result<Snapshot, String> {
    let mutating = !matches!(r.action, Action::Snapshot);
    if mutating {
        // Before input, revalidate the expected pane against a fresh inventory.
        a.link.invalidate_inventory();
        a.link.events.signal(a.link.events.stamp().connected);
    }
    let stamp = a.link.events.stamp();
    let mut inv = a.link.inventory()?;
    let old_pane = a.selection.pane.clone();
    choose(&inv, &mut a.selection);
    if old_pane != a.selection.pane {
        a.copy = None;
    }
    if let Some(expected) = r.expected_pane {
        if expected != a.selection.pane {
            return Err("pane changed; refresh before sending input".into());
        }
    }
    let mut files = Vec::new();
    let mut cwd = None;
    let mut truncated = false;
    match r.action {
        // `request` answers Diagnose without touching the active link.
        Action::Snapshot | Action::Diagnose => {}
        Action::Select { session, tab, pane } => {
            a.selection = select(&inv, &a.selection, session, tab, pane)?;
            a.link.forget_fit();
            a.copy = None;
        }
        Action::Text { text, paste } => {
            if a.copy.is_none() {
                a.link.text(&a.selection, &text, paste)?;
            } else {
                for ch in text.chars() {
                    a.copy_key(&ch.to_string())?;
                    if a.copy.is_none() {
                        break; // Text after a yank or cancel is dropped.
                    }
                }
            }
        }
        Action::Key { key } if a.copy.is_none() => a.link.key(&a.selection, &key)?,
        Action::Key { key } | Action::CopyKey { key } => a.copy_key(&key)?,
        Action::CopyEnter => {
            a.copy = Some(CopyView::new(&a.link.capture(&a.selection)?));
        }
        Action::CopySearch { query, backwards } => {
            a.copy
                .as_mut()
                .ok_or("enter copy mode first")?
                .search(&query, backwards)?;
        }
        Action::CreateSession { name } => {
            a.selection.session = a.link.create_session(&name)?;
            a.copy = None;
        }
        Action::CreateTab { cwd } => {
            a.selection.tab = a.link.create_tab(&a.selection.session, cwd.as_deref())?;
            a.copy = None;
        }
        Action::CloseTab => {
            a.link.close_tab(&a.selection)?;
            a.selection.tab.clear();
            a.copy = None;
        }
        Action::NextTab { previous } => {
            if let Some(tab) = next_tab(&inv, &a.selection, previous) {
                a.selection.tab = tab;
            }
            a.copy = None;
        }
        Action::Detach => {
            a.copy = None;
        }
        Action::ListFiles { path } => {
            let path = path
                .or_else(|| {
                    inv.panes
                        .iter()
                        .find(|p| p.id == a.selection.pane)
                        .map(|p| p.cwd.clone())
                })
                .ok_or("pane directory unavailable")?;
            let host = cfg.hosts.iter().find(|h| h.id == a.machine).unwrap();
            let listing = list_files(host, &path)?;
            files = listing.files;
            truncated = listing.truncated;
            cwd = Some(path);
        }
    }
    if a.copy.is_none() {
        let _ = a.link.fit(&a.selection);
    }
    if mutating {
        a.link.invalidate_inventory();
    }
    inv = a.link.inventory()?;
    choose(&inv, &mut a.selection);
    let mut screen = if let Some(copy) = a.copy.as_ref() {
        copy.screen()
    } else {
        let mut s = Screen::new(80, 24);
        if !a.selection.pane.is_empty() {
            s.load_snapshot(&a.link.capture(&a.selection)?);
        }
        s
    };
    if a.copy.is_none() {
        // Row 24 is off screen: no cursor is drawn when its position is unknown.
        screen.cursor_y = 24;
        if !a.selection.pane.is_empty() {
            if let Some((x, y, pane_rows)) = a.link.cursor(&a.selection.pane)? {
                screen.cursor_x = x;
                screen.cursor_y = y.saturating_sub(pane_rows.saturating_sub(24));
            }
        }
    }
    let (rows, attrs) = screen.render();
    let terminal = Status {
        event_updates: a.link.events.stamp().connected,
        event_revision: stamp.revision,
        session_catalog: crate::catalog::snapshot(cfg, &a.machine, &inv),
        connected: true,
        configured: true,
        screen: rows,
        attrs,
        scrollback: screen.scrollback,
        cursor_x: screen.cursor_x,
        cursor_y: screen.cursor_y,
        copy_mode: a.copy.is_some(),
        clipboard: a.clipboard.clone(),
        cwd,
        files,
        files_truncated: truncated,
        updated_at: kmuxd::now_epoch(),
        ..Status::default()
    };
    Ok(Snapshot {
        version: VERSION,
        machine: a.machine.clone(),
        machines: cfg.machines(),
        sessions: inv.sessions,
        tabs: inv.tabs,
        panes: inv.panes,
        selection: a.selection.clone(),
        terminal,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inventory() -> Inventory {
        serde_json::from_value(serde_json::json!({
            "sessions":[{"id":"s1","name":"one"},{"id":"s2","name":"two"}],
            "tabs":[{"id":"a","session":"s1","name":"a"},{"id":"b","session":"s1","name":"b"},
                {"id":"c","session":"s2","name":"c"}],
            "panes":[{"id":"pa","session":"s1","tab":"a","cwd":"/","command":"sh"},
                {"id":"pc","session":"s2","tab":"c","cwd":"/","command":"sh"}]
        }))
        .unwrap()
    }
    fn at(session: &str, tab: &str, pane: &str) -> Selection {
        Selection {
            session: session.into(),
            tab: tab.into(),
            pane: pane.into(),
        }
    }
    fn ids(s: &Selection) -> (&str, &str, &str) {
        (&s.session, &s.tab, &s.pane)
    }

    #[test]
    fn select_fills_in_defaults_and_rejects_stale_targets() {
        let (inv, current) = (inventory(), at("s1", "a", "pa"));
        let go = |s: &str, t: &str, p: &str| select(&inv, &current, s.into(), t.into(), p.into());
        assert_eq!(ids(&go("s2", "", "").unwrap()), ("s2", "c", "pc"));
        assert_eq!(ids(&go("", "b", "").unwrap()), ("s1", "b", ""));
        // A known session with a stale tab must not move the selection at all.
        assert!(go("s2", "gone", "").unwrap_err().contains("tab no longer"));
        assert!(go("s2", "c", "pa").unwrap_err().contains("pane no longer"));
    }

    #[test]
    fn next_tab_wraps_within_the_session() {
        let inv = inventory();
        let next = |tab: &str, previous| next_tab(&inv, &at("s1", tab, ""), previous);
        assert_eq!(next("a", false).as_deref(), Some("b"));
        assert_eq!(next("b", false).as_deref(), Some("a"));
        assert_eq!(next("a", true).as_deref(), Some("b"));
        for previous in [false, true] {
            assert_eq!(next_tab(&inv, &at("none", "", ""), previous), None);
        }
    }
}
