//! Serialized WAF commands, configuration updates, and pane selection.
use super::{state::*, Op, COMPOSE_PATH, CONFIG_PATH, PLACES_PATH};
use kmuxd::api::{Action, Snapshot};
use kmuxd::{compose, config, places};
use std::path::Path;
use std::sync::{atomic::Ordering, mpsc};

pub(crate) fn dispatch(rx: mpsc::Receiver<Op>) {
    let proxy = kmuxd::proxy::Client::new(Path::new(CONFIG_PATH));
    let mut selected_pane = None;
    for op in rx {
        let name = op["op"].as_str().unwrap_or("");
        let mut cfg = config::load(Path::new(CONFIG_PATH));
        match name {
            "draft_set" => {
                if let Some(draft) = op["text"].as_str().filter(|s| compose::valid_draft(s)) {
                    let mut store = compose_store();
                    store.draft = draft.into();
                    match compose::save(Path::new(COMPOSE_PATH), &store) {
                        Ok(()) => set_status(|s| s.compose_draft = draft.into()),
                        Err(error) => set_status(|s| s.last_error = Some(error)),
                    }
                } else {
                    set_status(|s| s.last_error = Some("Compose draft is too long".into()));
                }
                continue;
            }
            "draft_clear" => {
                let store = compose::Store::default();
                match compose::save(Path::new(COMPOSE_PATH), &store) {
                    Ok(()) => set_status(|s| {
                        s.compose_draft.clear();
                        s.compose_receipt = None;
                    }),
                    Err(error) => set_status(|s| s.last_error = Some(error)),
                }
                continue;
            }
            "compose_send" => {
                let id = op["id"].as_str().unwrap_or("");
                let text = op["text"].as_str().unwrap_or("");
                let enter = op["enter"].as_bool().unwrap_or(false);
                if !compose::valid_id(id)
                    || !compose::valid_draft(text)
                    || (text.is_empty() && !enter)
                {
                    set_status(|s| s.last_error = Some("invalid Compose send".into()));
                    continue;
                }
                if compose_store().receipt.as_ref().is_some_and(|r| r.id == id) {
                    continue; // Duplicate LIPC delivery must never resend remote input.
                }
                let mut store = compose::Store {
                    draft: text.into(),
                    receipt: Some(compose::Receipt {
                        id: id.into(),
                        state: "sending".into(),
                        detail: String::new(),
                    }),
                };
                if let Err(error) = compose::save(Path::new(COMPOSE_PATH), &store) {
                    store.receipt.as_mut().unwrap().state = "rejected".into();
                    store.receipt.as_mut().unwrap().detail =
                        format!("could not save draft: {error}");
                    set_status(|s| {
                        s.compose_draft = text.into();
                        s.compose_receipt = store.receipt;
                    });
                    continue; // Never send input before the draft is durable.
                }
                set_status(|s| {
                    s.compose_draft = text.into();
                    s.compose_receipt = store.receipt.clone();
                });
                let expected_machine = op["expected_machine"].as_str().unwrap_or("");
                let expected_pane = op["expected_pane"].as_str().unwrap_or("");
                let (active_machine, in_copy_mode) = {
                    let s = status_mutex().lock().unwrap();
                    (s.active_host.clone().unwrap_or_default(), s.copy_mode)
                };
                let local_error = if expected_machine.is_empty()
                    || expected_machine != active_machine
                    || expected_pane.is_empty()
                {
                    Some("pane or machine changed; refresh before sending input")
                } else if in_copy_mode {
                    Some("leave copy mode before sending Compose text")
                } else if cfg.proxy_url.is_empty() || cfg.token.is_empty() {
                    Some("configure the proxy before sending Compose text")
                } else {
                    None
                };
                let result = if let Some(error) = local_error {
                    Err(error.to_string())
                } else {
                    compose::send_actions(
                        text,
                        enter,
                        |action| proxy.request(&cfg, action, Some(expected_pane.into())),
                        |snapshot| apply_snapshot(snapshot.clone(), &mut selected_pane),
                    )
                };
                match result {
                    Ok(snapshot) => {
                        apply_snapshot(snapshot, &mut selected_pane);
                        store.draft.clear();
                        store.receipt.as_mut().unwrap().state = "sent".into();
                        if let Err(error) = compose::save(Path::new(COMPOSE_PATH), &store) {
                            store.draft = text.into();
                            store.receipt.as_mut().unwrap().state = "uncertain".into();
                            store.receipt.as_mut().unwrap().detail = error;
                        } else if let Some(clip) = kmuxd::normalize_clipboard_text(text) {
                            set_status(|s| {
                                kmuxd::remember_clipboard(&mut s.clipboard_history, clip)
                            });
                        }
                    }
                    Err(error) => {
                        store.receipt.as_mut().unwrap().state = if local_error.is_some() {
                            "rejected"
                        } else {
                            "uncertain"
                        }
                        .into();
                        store.receipt.as_mut().unwrap().detail = error;
                        let _ = compose::save(Path::new(COMPOSE_PATH), &store);
                    }
                }
                set_status(|s| {
                    s.compose_draft = store.draft;
                    s.compose_receipt = store.receipt;
                });
                continue;
            }
            "place_toggle" => {
                let place = serde_json::from_value::<places::SavedPlace>(op.clone());
                let result = place.map_err(|e| e.to_string()).and_then(|place| {
                    let mut saved = status_mutex().lock().unwrap().saved_places.clone();
                    places::toggle(&mut saved, place)?;
                    places::save(Path::new(PLACES_PATH), &saved)?;
                    Ok(saved)
                });
                match result {
                    Ok(saved) => set_status(|s| s.saved_places = saved),
                    Err(error) => set_status(|s| s.last_error = Some(error)),
                }
                continue;
            }
            "clipboard_remember" => {
                if let Some(t) = op["text"]
                    .as_str()
                    .and_then(kmuxd::normalize_clipboard_text)
                {
                    set_status(|s| kmuxd::remember_clipboard(&mut s.clipboard_history, t));
                }
                continue;
            }
            "config_set" => {
                if let Some(value) = op["proxy_url"].as_str() {
                    cfg.proxy_url = value.into();
                }
                // An empty token means “keep the saved token” in the WAF.
                if let Some(value) = op["token"].as_str().filter(|v| !v.is_empty()) {
                    cfg.token = value.into();
                }
                if let Some(value) = op["socks5"].as_str() {
                    cfg.socks5 = value.into();
                }
                if let Err(e) = config::save(Path::new(CONFIG_PATH), &cfg) {
                    set_status(|s| s.last_error = Some(e));
                }
                set_status(|s| {
                    s.configured = !cfg.proxy_url.is_empty() && !cfg.token.is_empty();
                    s.proxy_url = cfg.proxy_url.clone();
                    s.socks5 = cfg.socks5.clone();
                });
                selected_pane = None;
                continue;
            }
            "host" | "host_session" | "host_pane" => {
                if name == "host_pane" {
                    if let Err(error) = kmuxd::client::action(&op) {
                        set_status(|s| s.last_error = Some(error));
                        continue;
                    }
                }
                cfg.active_host = op["id"].as_str().unwrap_or("").into();
                if let Err(e) = config::save(Path::new(CONFIG_PATH), &cfg) {
                    set_status(|s| s.last_error = Some(e));
                    continue;
                }
                selected_pane = None;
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
            }
            "watch_start" => {
                WATCHING.store(true, Ordering::SeqCst);
            }
            "watch_stop" | "detach" => {
                WATCHING.store(false, Ordering::SeqCst);
                let _ = proxy.request(&cfg, Action::Detach, None);
                set_status(|s| {
                    s.connected = false;
                    s.copy_mode = false;
                });
                continue;
            }
            "scroll_to" => {
                let offset = op["offset"].as_u64().unwrap_or(0) as usize;
                set_status(|s| s.scroll_offset = offset.min(s.scrollback.len()));
                continue;
            }
            "scroll_page" => {
                let rows = (op["rows"].as_u64().unwrap_or(24) as usize).clamp(1, 72);
                set_status(|s| s.scroll_page = rows);
                continue;
            }
            "diagnose" => {
                if cfg.proxy_url.is_empty() || cfg.token.is_empty() {
                    set_status(|s| {
                        s.diagnose = Some(kmuxd::api::DiagnoseReport {
                            running: false,
                            proxy: kmuxd::api::DiagnoseCheck {
                                ok: false,
                                detail: "Configure the proxy URL and token first".into(),
                            },
                            hosts: Vec::new(),
                        });
                    });
                    continue;
                }
                set_status(|s| {
                    s.diagnose = Some(kmuxd::api::DiagnoseReport {
                        running: true,
                        proxy: kmuxd::api::DiagnoseCheck {
                            ok: true,
                            detail: "checking…".into(),
                        },
                        hosts: Vec::new(),
                    });
                });
                match proxy.request_timed(&cfg, Action::Diagnose, None, "25") {
                    Ok(snapshot) => set_status(|s| {
                        s.diagnose = snapshot.terminal.diagnose;
                    }),
                    Err(error) => set_status(|s| {
                        s.diagnose = Some(kmuxd::api::DiagnoseReport {
                            running: false,
                            proxy: kmuxd::api::DiagnoseCheck {
                                ok: false,
                                detail: error,
                            },
                            hosts: Vec::new(),
                        });
                    }),
                }
                continue;
            }
            "key" if !copy_mode() => match op["key"].as_str().unwrap_or("") {
                "ScrollUp" => {
                    scroll_by(page_rows());
                    continue;
                }
                "ScrollDown" => {
                    scroll_down(page_rows());
                    continue;
                }
                "ScrollBottom" => {
                    scroll_down(usize::MAX);
                    continue;
                }
                _ => {}
            },
            "poll" => {
                POLL_PENDING.store(false, Ordering::SeqCst);
                if !WATCHING.load(Ordering::SeqCst) {
                    continue;
                }
            }
            _ => {}
        }
        if cfg.proxy_url.is_empty() || cfg.token.is_empty() {
            set_status(|s| {
                s.configured = false;
                s.last_error = Some("Configure the proxy URL and token in Settings".into());
            });
            continue;
        }
        let action = if name == "poll" || name == "host" {
            Ok(Action::Snapshot)
        } else {
            kmuxd::client::action(&op)
        };
        let result = action.and_then(|action| {
            if let Some(machine) = op["expected_machine"].as_str().filter(|m| !m.is_empty()) {
                let active = status_mutex()
                    .lock()
                    .unwrap()
                    .active_host
                    .clone()
                    .unwrap_or_default();
                if machine != active {
                    return Err("machine changed; refresh before sending input".into());
                }
            }
            let expected = if matches!(
                action,
                Action::Text { .. }
                    | Action::Key { .. }
                    | Action::CloseTab
                    | Action::CopyEnter
                    | Action::CopySearch { .. }
            ) {
                op["expected_pane"]
                    .as_str()
                    .map(String::from)
                    .or_else(|| selected_pane.clone())
            } else {
                None
            };
            proxy.request(&cfg, action, expected)
        });
        match result {
            Ok(snapshot) => {
                apply_snapshot(snapshot, &mut selected_pane);
            }
            Err(e) => {
                log_line(&format!("proxy: {e}"));
                set_status(|s| {
                    s.last_error = Some(e);
                    if name == "poll" || name == "host" || name == "watch_start" {
                        s.connected = false;
                    }
                });
            }
        }
    }
}

fn compose_store() -> compose::Store {
    let s = status_mutex().lock().unwrap();
    compose::Store {
        draft: s.compose_draft.clone(),
        receipt: s.compose_receipt.clone(),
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
