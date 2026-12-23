//! WAF key tokens as tmux `send-keys` names, plus shell and tmux quoting.

/// Map a WAF key token to a control-mode `send-keys` line.
///
/// `"K:…"` is `send-keys -K` (client key table). Super sends `"K:C-b Up"`
/// as one command so the prefix and the key cannot reorder across POSTs.
pub fn send_keys_command(key: &str) -> Option<String> {
    if let Some(rest) = key.strip_prefix("K:") {
        let mut parts = Vec::new();
        for tok in rest.split_whitespace() {
            parts.push(normalize_tmux_key(tok)?);
        }
        if parts.is_empty() {
            return None;
        }
        return Some(format!("send-keys -K {}", parts.join(" ")));
    }
    Some(format!("send-keys {}", normalize_tmux_key(key)?))
}

/// `C-a`, `M-x`, `C-M-z`, `C-Up`, or a named special after C-/M-/S- prefixes.
fn normalize_tmux_key(key: &str) -> Option<String> {
    let mut prefixes = String::new();
    let mut s = key;
    let mut n = 0;
    while n < 3 {
        if let Some(rest) = s.strip_prefix("C-") {
            prefixes.push_str("C-");
            s = rest;
            n += 1;
            continue;
        }
        if let Some(rest) = s.strip_prefix("M-") {
            prefixes.push_str("M-");
            s = rest;
            n += 1;
            continue;
        }
        if let Some(rest) = s.strip_prefix("S-") {
            prefixes.push_str("S-");
            s = rest;
            n += 1;
            continue;
        }
        break;
    }
    let base = match s {
        "Backspace" => "BSpace",
        "Delete" => "DC",
        "PageUp" => "PPage",
        "PageDown" => "NPage",
        "Esc" => "Escape",
        other => other,
    };
    if !tmux_base_ok(base) {
        return None;
    }
    Some(format!("{prefixes}{base}"))
}

/// Single-quote `s` for a tmux command argument. `'` becomes `'\''`.
pub fn tmux_quote(s: &str) -> String {
    shell_single_quote(s)
}

/// A shell word: unquoted when `s` is `[A-Za-z0-9._+/-]+`, otherwise
/// single-quoted (`'` → `'\''`).
pub fn shell_quote(s: &str) -> String {
    if is_safe_shell_word(s) {
        s.to_string()
    } else {
        shell_single_quote(s)
    }
}

fn is_safe_shell_word(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '+' | '-'))
}

fn shell_single_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for c in s.chars() {
        if c == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(c);
        }
    }
    out.push('\'');
    out
}

fn tmux_base_ok(s: &str) -> bool {
    matches!(
        s,
        "Enter"
            | "Escape"
            | "Tab"
            | "Space"
            | "Up"
            | "Down"
            | "Left"
            | "Right"
            | "Home"
            | "End"
            | "BSpace"
            | "NPage"
            | "PPage"
            | "DC"
            | "|"
            | "/"
            | "\\"
            | "~"
            | "-"
            | "_"
    ) || (s.len() == 1 && s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_specials() {
        assert_eq!(
            send_keys_command("Enter").as_deref(),
            Some("send-keys Enter")
        );
        assert_eq!(
            send_keys_command("Backspace").as_deref(),
            Some("send-keys BSpace")
        );
        assert_eq!(send_keys_command("Delete").as_deref(), Some("send-keys DC"));
        assert_eq!(
            send_keys_command("Esc").as_deref(),
            Some("send-keys Escape")
        );
    }

    #[test]
    fn page_keys_are_not_swapped() {
        assert_eq!(
            send_keys_command("PageUp").as_deref(),
            Some("send-keys PPage")
        );
        assert_eq!(
            send_keys_command("PageDown").as_deref(),
            Some("send-keys NPage")
        );
        assert_eq!(
            send_keys_command("C-PageUp").as_deref(),
            Some("send-keys C-PPage")
        );
    }

    #[test]
    fn modifiers() {
        assert_eq!(send_keys_command("C-c").as_deref(), Some("send-keys C-c"));
        assert_eq!(send_keys_command("M-x").as_deref(), Some("send-keys M-x"));
        assert_eq!(
            send_keys_command("C-M-z").as_deref(),
            Some("send-keys C-M-z")
        );
        assert_eq!(send_keys_command("C-Up").as_deref(), Some("send-keys C-Up"));
    }

    #[test]
    fn super_prefix_chord() {
        assert_eq!(
            send_keys_command("K:C-b Up").as_deref(),
            Some("send-keys -K C-b Up")
        );
        assert_eq!(
            send_keys_command("K:C-b C-c").as_deref(),
            Some("send-keys -K C-b C-c")
        );
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(send_keys_command("not a key"), None);
        assert_eq!(send_keys_command("K:"), None);
        assert_eq!(send_keys_command("C-"), None);
    }

    #[test]
    fn tmux_quote_single_quotes() {
        assert_eq!(tmux_quote("/tmp"), "'/tmp'");
        assert_eq!(tmux_quote("/tmp/foo bar"), "'/tmp/foo bar'");
        assert_eq!(tmux_quote("/tmp/it's"), "'/tmp/it'\\''s'");
    }

    #[test]
    fn shell_quote_safe_and_special() {
        assert_eq!(shell_quote("README.md"), "README.md");
        assert_eq!(shell_quote("src/main.rs"), "src/main.rs");
        assert_eq!(shell_quote("foo-bar_1+2.txt"), "foo-bar_1+2.txt");
        assert_eq!(shell_quote("file with space.txt"), "'file with space.txt'");
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
        assert_eq!(shell_quote("$HOME"), "'$HOME'");
        assert_eq!(shell_quote(""), "''");
    }
}
