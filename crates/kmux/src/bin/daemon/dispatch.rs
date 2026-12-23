//! Serialized WAF commands, configuration updates, and pane selection.
//!
//! One thread runs every command in arrival order, so input is never reordered
//! and a snapshot is never applied over a newer one.
use super::{state::*, Op, COMPOSE_PATH, CONFIG_PATH, PLACES_PATH};
use kmuxd::api::{Action, DiagnoseCheck, DiagnoseReport, Snapshot};
use kmuxd::config::{self, Config};
use kmuxd::{compose, places};
use std::path::Path;
use std::sync::{atomic::Ordering, mpsc};

/// Seconds allowed for Diagnose, which probes every machine over SSH.
const DIAGNOSE_TIMEOUT: &str = "25";

pub(crate) fn dispatch(rx: mpsc::Receiver<Op>) {
    let mut dispatcher = Dispatcher {
        proxy: kmuxd::proxy::Client::new(Path::new(CONFIG_PATH)),
        selected_pane: None,
    };
    for op in rx {
        dispatcher.handle(&op);
    }
}

struct Dispatcher {
    proxy: kmuxd::proxy::Client<'static>,
    /// Pane in the last applied snapshot; guards input that names no pane.
    selected_pane: Option<String>,
}

impl Dispatcher {
    fn handle(&mut self, op: &Op) {
        let name = op["op"].as_str().unwrap_or("");
        let mut cfg = config::load(Path::new(CONFIG_PATH));
        // Commands that return here are finished locally or by their handler.
        // The rest fall through to one proxy action.
        match name {
            "draft_set" => return draft_set(op),
            "draft_clear" => return draft_clear(),
            "compose_send" => return self.compose_send(op, &cfg),
            "place_toggle" => return place_toggle(op),
            "clipboard_remember" => return clipboard_remember(op),
            "config_set" => return self.config_set(op, cfg),
            "host" | "host_session" | "host_pane" => {
                if let Err(error) = self.switch_host(op, &mut cfg) {
                    return report(error);
                }
            }
            "watch_start" => WATCHING.store(true, Ordering::SeqCst),
            "watch_stop" | "detach" => return self.detach(&cfg),
            "scroll_to" => {
                let offset = op["offset"].as_u64().unwrap_or(0) as usize;
                return set_status(|s| s.scroll_offset = offset.min(s.scrollback.len()));
            }
            "scroll_page" => {
                let rows = (op["rows"].as_u64().unwrap_or(24) as usize).clamp(1, 72);
                return set_status(|s| s.scroll_page = rows);
            }
            "diagnose" => return self.diagnose(&cfg),
            "key" if !copy_mode() => match op["key"].as_str().unwrap_or("") {
                "ScrollUp" => return scroll_by(page_rows()),
                "ScrollDown" => return scroll_down(page_rows()),
                "ScrollBottom" => return scroll_down(usize::MAX),
                _ => {}
            },
            "poll" => {
                POLL_PENDING.store(false, Ordering::SeqCst);
                if !WATCHING.load(Ordering::SeqCst) {
                    return;
                }
            }
            _ => {}
        }
        if !cfg.is_complete() {
            return set_status(|s| {
                s.configured = false;
                s.last_error = Some("Configure the proxy URL and token in Settings".into());
            });
        }
        match self.proxy_action(name, op, &cfg) {
            Ok(snapshot) => self.apply(snapshot),
            Err(e) => {
                log_line(&format!("proxy: {e}"));
                set_status(|s| {
                    s.last_error = Some(e);
                    if matches!(name, "poll" | "host" | "watch_start") {
                        s.connected = false;
                    }
                });
            }
        }
    }

    fn proxy_action(&self, name: &str, op: &Op, cfg: &Config) -> Result<Snapshot, String> {
        let action = match name {
            "poll" | "host" => Action::Snapshot,
            _ => kmuxd::client::action(op)?,
        };
        if let Some(machine) = op["expected_machine"].as_str().filter(|m| !m.is_empty()) {
            if machine != active_machine() {
                return Err("machine changed; refresh before sending input".into());
            }
        }
        let guarded = matches!(
            action,
            Action::Text { .. }
                | Action::Key { .. }
                | Action::CloseTab
                | Action::CopyEnter
                | Action::CopySearch { .. }
        );
        let expected = guarded
            .then(|| op["expected_pane"].as_str().map(String::from))
            .and_then(|pane| pane.or_else(|| self.selected_pane.clone()));
        self.proxy.request(cfg, action, expected)
    }

    fn apply(&mut self, snapshot: Snapshot) {
        apply_snapshot(snapshot, &mut self.selected_pane);
    }

    /// Send a Compose draft once, recording what is known about its delivery.
    ///
    /// The draft and a "sending" receipt are saved first, so a crash or a
    /// timeout leaves an "uncertain" receipt instead of a silent resend.
    fn compose_send(&mut self, op: &Op, cfg: &Config) {
        let id = op["id"].as_str().unwrap_or("");
        let text = op["text"].as_str().unwrap_or("");
        let enter = op["enter"].as_bool().unwrap_or(false);
        if !compose::valid_id(id) || !compose::valid_draft(text) || (text.is_empty() && !enter) {
            return report("invalid Compose send".into());
        }
        if compose_store().receipt.is_some_and(|r| r.id == id) {
            return; // Duplicate LIPC delivery must never resend remote input.
        }
        let store = |draft: &str, state: &str, detail: String| compose::Store {
            draft: draft.into(),
            receipt: Some(compose::Receipt {
                id: id.into(),
                state: state.into(),
                detail,
            }),
        };
        let sending = store(text, "sending", String::new());
        if let Err(error) = save_compose(&sending) {
            // Never send input before the draft is durable.
            let detail = format!("could not save draft: {error}");
            return publish_compose(store(text, "rejected", detail));
        }
        publish_compose(sending);

        let expected_pane = op["expected_pane"].as_str().unwrap_or("");
        if let Err(error) = compose_allowed(op, cfg) {
            let rejected = store(text, "rejected", error.into());
            let _ = save_compose(&rejected);
            return publish_compose(rejected);
        }
        let (proxy, selected_pane) = (&self.proxy, &mut self.selected_pane);
        let result = compose::send_actions(
            text,
            enter,
            |action| proxy.request(cfg, action, Some(expected_pane.into())),
            |snapshot| apply_snapshot(snapshot.clone(), selected_pane),
        );
        let outcome = match result {
            Ok(snapshot) => {
                self.apply(snapshot);
                let sent = store("", "sent", String::new());
                match save_compose(&sent) {
                    Ok(()) => {
                        remember_clipboard(text);
                        sent
                    }
                    Err(error) => store(text, "uncertain", error),
                }
            }
            Err(error) => {
                let uncertain = store(text, "uncertain", error);
                let _ = save_compose(&uncertain);
                uncertain
            }
        };
        publish_compose(outcome);
    }

    fn config_set(&mut self, op: &Op, mut cfg: Config) {
        if let Some(value) = op["proxy_url"].as_str() {
            cfg.proxy_url = value.into();
        }
        // An empty token means "keep the saved token" in the WAF.
        if let Some(value) = op["token"].as_str().filter(|v| !v.is_empty()) {
            cfg.token = value.into();
        }
        if let Some(value) = op["socks5"].as_str() {
            cfg.socks5 = value.into();
        }
        if let Err(e) = config::save(Path::new(CONFIG_PATH), &cfg) {
            report(e);
        }
        set_status(|s| {
            s.configured = cfg.is_complete();
            s.proxy_url = cfg.proxy_url;
            s.socks5 = cfg.socks5;
        });
        self.selected_pane = None;
    }

    /// Remember the new machine and clear everything shown from the old one.
    fn switch_host(&mut self, op: &Op, cfg: &mut Config) -> Result<(), String> {
        if op["op"] == "host_pane" {
            // Reject an incomplete target before leaving the current machine.
            kmuxd::client::action(op)?;
        }
        cfg.active_host = op["id"].as_str().unwrap_or("").into();
        config::save(Path::new(CONFIG_PATH), cfg)?;
        self.selected_pane = None;
        set_status(|s| {
            s.connected = false;
            s.event_updates = false;
            s.active_host = Some(cfg.active_host.clone());
            s.screen.clear();
            s.windows.clear();
            s.panes.clear();
            s.agent_panes.clear();
            s.tab_agents.clear();
            s.sessions.clear();
            s.scrollback.clear();
            s.copy_mode = false;
            s.cwd = None;
            s.files.clear();
        });
        WATCHING.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn detach(&self, cfg: &Config) {
        WATCHING.store(false, Ordering::SeqCst);
        let _ = self.proxy.request(cfg, Action::Detach, None);
        set_status(|s| {
            s.connected = false;
            s.copy_mode = false;
        });
    }

    fn diagnose(&self, cfg: &Config) {
        let publish = |running, ok, detail: &str| {
            let report = DiagnoseReport {
                running,
                proxy: DiagnoseCheck {
                    ok,
                    detail: detail.into(),
                },
                hosts: Vec::new(),
            };
            set_status(|s| s.diagnose = Some(report));
        };
        if !cfg.is_complete() {
            return publish(false, false, "Configure the proxy URL and token first");
        }
        publish(true, true, "checking…");
        match self
            .proxy
            .request_timed(cfg, Action::Diagnose, None, DIAGNOSE_TIMEOUT)
        {
            Ok(snapshot) => set_status(|s| s.diagnose = snapshot.terminal.diagnose),
            Err(error) => publish(false, false, &error),
        }
    }
}

fn report(error: String) {
    set_status(|s| s.last_error = Some(error));
}

fn active_machine() -> String {
    let s = status_mutex().lock().unwrap();
    s.active_host.clone().unwrap_or_default()
}

fn draft_set(op: &Op) {
    let Some(draft) = op["text"].as_str().filter(|s| compose::valid_draft(s)) else {
        return report("Compose draft is too long".into());
    };
    let mut store = compose_store();
    store.draft = draft.into();
    match save_compose(&store) {
        Ok(()) => set_status(|s| s.compose_draft = store.draft),
        Err(error) => report(error),
    }
}

fn draft_clear() {
    let empty = compose::Store::default();
    match save_compose(&empty) {
        Ok(()) => publish_compose(empty),
        Err(error) => report(error),
    }
}

/// Checks that need no network, so a refusal is certain and not "uncertain".
fn compose_allowed(op: &Op, cfg: &Config) -> Result<(), &'static str> {
    let machine = op["expected_machine"].as_str().unwrap_or("");
    let pane = op["expected_pane"].as_str().unwrap_or("");
    if machine.is_empty() || machine != active_machine() || pane.is_empty() {
        Err("pane or machine changed; refresh before sending input")
    } else if copy_mode() {
        Err("leave copy mode before sending Compose text")
    } else if !cfg.is_complete() {
        Err("configure the proxy before sending Compose text")
    } else {
        Ok(())
    }
}

fn compose_store() -> compose::Store {
    let s = status_mutex().lock().unwrap();
    compose::Store {
        draft: s.compose_draft.clone(),
        receipt: s.compose_receipt.clone(),
    }
}

fn save_compose(store: &compose::Store) -> Result<(), String> {
    compose::save(Path::new(COMPOSE_PATH), store)
}

fn publish_compose(store: compose::Store) {
    set_status(|s| {
        s.compose_draft = store.draft;
        s.compose_receipt = store.receipt;
    });
}

fn place_toggle(op: &Op) {
    let toggle = || {
        let place = serde_json::from_value(op.clone()).map_err(|e| e.to_string())?;
        let mut saved = status_mutex().lock().unwrap().saved_places.clone();
        places::toggle(&mut saved, place)?;
        places::save(Path::new(PLACES_PATH), &saved)?;
        Ok(saved)
    };
    match toggle() {
        Ok(saved) => set_status(|s| s.saved_places = saved),
        Err(error) => report(error),
    }
}

fn clipboard_remember(op: &Op) {
    remember_clipboard(op["text"].as_str().unwrap_or(""));
}

fn remember_clipboard(text: &str) {
    if let Some(text) = kmuxd::normalize_clipboard_text(text) {
        set_status(|s| kmuxd::remember_clipboard(&mut s.clipboard_history, text));
    }
}

fn apply_snapshot(snapshot: Snapshot, selected_pane: &mut Option<String>) {
    *selected_pane = Some(snapshot.selection.pane.clone());
    let old = status_mutex().lock().unwrap().clone();
    let mut new = kmuxd::client::status(snapshot, &old);
    set_status(|s| {
        // The foreground worker can update this after `old` was captured.
        new.ui_active = s.ui_active;
        *s = new;
    });
}
