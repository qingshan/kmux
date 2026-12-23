//! HTTP framing, authentication, and routing for the versioned proxy API.
use crate::{config::Config, unified};
use kmuxd::api::{Action, ChangesRequest, Request, VERSION};
use serde::{de::DeserializeOwned, Serialize};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const MAX_BODY: usize = 1 << 20;

fn token_ok(cfg: &Config, given: &str) -> bool {
    !given.is_empty() && given == cfg.token
}

type Response = (&'static str, serde_json::Value);

fn error(status: &'static str, message: impl ToString) -> Response {
    (status, serde_json::json!({"error": message.to_string()}))
}

pub(crate) fn handle(mut stream: TcpStream, cfg: &Config) {
    set_timeouts(&stream, 10);
    let (status, value) = match read_request(&mut stream) {
        Ok((method, path, body)) => route(&stream, cfg, &method, &path, &body),
        Err(e) => error("400 Bad Request", e),
    };
    let body = value.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn set_timeouts(stream: &TcpStream, seconds: u64) {
    let timeout = Some(Duration::from_secs(seconds));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
}

fn route(stream: &TcpStream, cfg: &Config, method: &str, path: &str, body: &[u8]) -> Response {
    match (method, path) {
        ("GET", "/health") => ("200 OK", serde_json::json!({"ok":true,"version":VERSION})),
        ("POST", "/v1/changes") => api(
            cfg,
            body,
            |r: &ChangesRequest| &r.token,
            |r| unified::changes(cfg, r),
        ),
        ("POST", "/v1/action") => api(
            cfg,
            body,
            |r: &Request| &r.token,
            |r| {
                if matches!(r.action, Action::Diagnose) {
                    set_timeouts(stream, 25); // Probes every machine over SSH.
                }
                unified::request(cfg, r)
            },
        ),
        _ => error("404 Not Found", "use POST /v1/action with API version 1"),
    }
}

/// Parse, authenticate, and run one API request.
fn api<T: DeserializeOwned, R: Serialize>(
    cfg: &Config,
    body: &[u8],
    token: impl Fn(&T) -> &str,
    run: impl FnOnce(T) -> Result<R, String>,
) -> Response {
    let request = match serde_json::from_slice::<T>(body) {
        Ok(request) => request,
        Err(e) => return error("400 Bad Request", e),
    };
    if !token_ok(cfg, token(&request)) {
        return error("401 Unauthorized", "unauthorized");
    }
    match run(request) {
        Ok(value) => ("200 OK", serde_json::to_value(value).unwrap()),
        Err(e) => error("409 Conflict", e),
    }
}

fn read_request(stream: &mut impl Read) -> Result<(String, String, Vec<u8>), String> {
    let mut head = Vec::new();
    let mut byte = [0; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 16384 {
            return Err("headers too large".into());
        }
        stream.read_exact(&mut byte).map_err(|e| e.to_string())?;
        head.push(byte[0]);
    }
    let text = std::str::from_utf8(&head).map_err(|e| e.to_string())?;
    let mut lines = text.split("\r\n");
    let parts: Vec<_> = lines.next().unwrap_or("").split_whitespace().collect();
    if parts.len() != 3 {
        return Err("invalid request".into());
    }
    let mut length = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding") {
                return Err("chunked requests unsupported".into());
            }
            if name.eq_ignore_ascii_case("content-length") {
                if length.is_some() {
                    return Err("duplicate content-length".into());
                }
                length = Some(
                    value
                        .trim()
                        .parse::<usize>()
                        .map_err(|_| "bad content length")?,
                );
            }
        }
    }
    let length = length.unwrap_or(0);
    if length > MAX_BODY {
        return Err("request too large".into());
    }
    let mut body = vec![0; length];
    stream.read_exact(&mut body).map_err(|e| e.to_string())?;
    Ok((parts[0].into(), parts[1].into(), body))
}
#[cfg(test)]
mod http_tests {
    use super::*;
    #[test]
    fn reads_full_unicode_body_even_when_fragmented() {
        struct Fragmented(std::io::Cursor<Vec<u8>>);
        impl Read for Fragmented {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = buf.len().min(2);
                self.0.read(&mut buf[..n])
            }
        }
        let body = r#"{"text":"λ\nquotes"}"#;
        let bytes = format!(
            "POST /v1/action HTTP/1.1\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .into_bytes();
        let (method, path, actual) =
            read_request(&mut Fragmented(std::io::Cursor::new(bytes))).unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/action");
        assert_eq!(actual, body.as_bytes());
    }
    #[test]
    fn rejects_ambiguous_or_oversized_bodies() {
        for header in [
            "Content-Length: 0\r\nContent-Length: 1",
            "Content-Length: 1048577",
            "Transfer-Encoding: chunked",
        ] {
            let bytes = format!("POST /v1/action HTTP/1.1\r\n{header}\r\n\r\n");
            assert!(read_request(&mut bytes.as_bytes()).is_err());
        }
    }
}
