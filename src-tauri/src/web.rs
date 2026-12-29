use crate::{
    config::{
        ConfigStore, CursorAnimation, HeaderLoadingSettings, KeyboardFeedbackSettings,
        LiquidCursorSettings, TerminalMotionSettings, TerminalTextureSettings,
    },
    pty::{resolve_start_directory, sanitize_size, TerminalCleanup, TerminalSize},
};
use axum::{
    body::Bytes,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use portable_pty::PtySize;
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tauri::{utils::assets::AssetKey, Assets, Wry};
use tokio::{
    net::TcpListener,
    sync::{watch, Semaphore},
    time::{self, Instant},
};

mod session;
use session::{Attachment, ConnectError, End, Input, Output, Sessions};

const ADDRESS: &str = "0.0.0.0:8092";
const TERMINAL_PATH: &str = "/_pnex/terminal";
const COOKIE_NAME: &str = "pnex_web_access";
const TOKEN_FILE: &str = "pnex-web.json";
const MAX_SESSIONS: u32 = 4;
const MAX_INPUT: usize = 32 * 1024;
const PING_INTERVAL: Duration = Duration::from_secs(15);
type WebAssets = Arc<dyn Assets<Wry>>;

#[derive(Clone)]
struct WebState {
    assets: WebAssets,
    token: Arc<str>,
    shell: Arc<str>,
    directory: Arc<PathBuf>,
    appearance: Arc<TerminalAppearance>,
    pending: Arc<Semaphore>,
    sessions: Arc<Sessions>,
    cleanup: TerminalCleanup,
    shutdown: watch::Receiver<bool>,
}

#[derive(Deserialize)]
struct Login {
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalAppearance {
    font_family: String,
    font_size: u16,
    font_weight: u16,
    font_weight_bold: u16,
    theme: serde_json::Value,
    cursor_animation: CursorAnimation,
    liquid_cursor: LiquidCursorSettings,
    header_loading: HeaderLoadingSettings,
    terminal_motion: TerminalMotionSettings,
    keyboard_feedback: KeyboardFeedbackSettings,
    terminal_texture: TerminalTextureSettings,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    #[serde(flatten)]
    size: TerminalSize,
    session_id: Option<String>,
    #[serde(default)]
    offset: u64,
}

impl Hello {
    fn valid_session(&self) -> bool {
        match &self.session_id {
            Some(id) => is_lower_hex(id.as_bytes(), 32),
            None => self.offset == 0,
        }
    }
}

pub(crate) fn run(assets: WebAssets) -> Result<(), String> {
    attach_console()?;
    if read_asset(&assets, "index.html").is_none() {
        return Err("Web assets are missing. Run pnpm build before starting a dev binary.".into());
    }
    let token = if std::env::args_os().nth(2).as_deref()
        == Some(std::ffi::OsStr::new("--web-token-stdin"))
    {
        Some(read_existing_token(std::io::stdin().lock())?)
    } else {
        None
    };
    tokio::runtime::Runtime::new()
        .map_err(|error| error.to_string())?
        .block_on(serve(assets, token))
}

fn read_existing_token(mut input: impl Read) -> Result<Arc<str>, String> {
    let mut bytes = [0; 64];
    input.read_exact(&mut bytes).map_err(|_| {
        "Provide the existing 64-character access token on standard input.".to_owned()
    })?;
    if !is_lower_hex(&bytes, 64) {
        return Err("The existing access token must be lowercase hexadecimal.".to_owned());
    }
    String::from_utf8(bytes.to_vec())
        .map(Arc::from)
        .map_err(|_| "The existing access token must be lowercase hexadecimal.".to_owned())
}

fn is_lower_hex(bytes: &[u8], length: usize) -> bool {
    bytes.len() == length
        && bytes
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn random_hex<const N: usize>() -> Result<String, String> {
    let mut random = [0_u8; N];
    getrandom::fill(&mut random).map_err(|error| error.to_string())?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[derive(Deserialize, Serialize)]
struct StoredToken {
    token: String,
}

fn web_token(path: &Path, override_token: Option<Arc<str>>) -> Result<Arc<str>, String> {
    if let Some(token) = override_token {
        return Ok(token);
    }
    let read = |file: File| {
        let stored: StoredToken = serde_json::from_reader(file)
            .map_err(|_| format!("Invalid web token file: {}", path.display()))?;
        if !is_lower_hex(stored.token.as_bytes(), 64) {
            return Err(format!("Invalid web token file: {}", path.display()));
        }
        Ok(Arc::from(stored.token))
    };
    match File::open(path) {
        Ok(file) => return read(file),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(format!("Could not read {}: {error}", path.display())),
    }
    let stored = StoredToken {
        token: random_hex::<32>()?,
    };
    let save_error = |error: io::Error| format!("Could not save {}: {error}", path.display());
    // NamedTempFile is owner-only on Unix and inherits the user profile ACL on Windows.
    let parent = path.parent().ok_or("Web token path has no parent.")?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(save_error)?;
    serde_json::to_writer_pretty(&mut file, &stored)
        .map_err(|error| format!("Could not write {}: {error}", path.display()))?;
    file.write_all(b"\n").map_err(save_error)?;
    file.as_file().sync_all().map_err(save_error)?;
    match file.persist_noclobber(path) {
        Ok(_) => Ok(Arc::from(stored.token)),
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => read(
            File::open(path)
                .map_err(|error| format!("Could not read {}: {error}", path.display()))?,
        ),
        Err(error) => Err(save_error(error.error)),
    }
}

#[cfg(target_os = "windows")]
fn attach_console() -> Result<(), String> {
    use windows::Win32::System::Console::{
        AttachConsole, GetConsoleProcessList, GetStdHandle, SetConsoleCtrlHandler,
        ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE,
    };
    // The Release binary keeps its GUI subsystem. Attach only in --web mode,
    // preserving redirected stdout when pnex is managed by another process.
    let has_stdout =
        || unsafe { GetStdHandle(STD_OUTPUT_HANDLE).is_ok_and(|handle| !handle.is_invalid()) };
    let mut console_process = [0];
    if unsafe { GetConsoleProcessList(&mut console_process) } == 0 {
        if let Err(error) = unsafe { AttachConsole(ATTACH_PARENT_PROCESS) } {
            // Services and tests may intentionally use pipes without a console.
            if !has_stdout() {
                return Err(error.to_string());
            }
        }
    }
    if unsafe { GetConsoleProcessList(&mut console_process) } != 0 {
        // A GUI process can inherit the parent's ignore-Ctrl+C setting.
        unsafe { SetConsoleCtrlHandler(None, false) }.map_err(|error| error.to_string())?;
    }
    if has_stdout() {
        Ok(())
    } else {
        Err("Start pnex --web from a console to receive the access token.".into())
    }
}

#[cfg(not(target_os = "windows"))]
fn attach_console() -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn shutdown_signal() -> std::io::Result<impl std::future::Future<Output = ()>> {
    let mut interrupt = tokio::signal::windows::ctrl_c()?;
    let mut ctrl_break = tokio::signal::windows::ctrl_break()?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => (),
            _ = ctrl_break.recv() => (),
        }
    })
}

#[cfg(unix)]
fn shutdown_signal() -> std::io::Result<impl std::future::Future<Output = ()>> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => (),
            _ = terminate.recv() => (),
        }
    })
}
async fn serve(assets: WebAssets, override_token: Option<Arc<str>>) -> Result<(), String> {
    let home = std::env::home_dir().ok_or("Could not find the home directory.")?;
    let config = ConfigStore::load(home.clone())?.get()?;
    let directory = resolve_start_directory(&config.start_directory, &home);
    let listener = TcpListener::bind(ADDRESS)
        .await
        .map_err(|error| format!("Could not listen on {ADDRESS}: {error}"))?;
    let token = web_token(&home.join(TOKEN_FILE), override_token)?;
    let signal = shutdown_signal()
        .map_err(|error| format!("Could not register shutdown signal: {error}"))?;
    {
        let mut output = std::io::stdout().lock();
        writeln!(output, "PNEX Web: http://localhost:8092 (listening on {ADDRESS})\nAccess token: {token}\nUse only on a trusted network; HTTP is not encrypted. Ctrl+C to stop.")
            .and_then(|()| output.flush())
            .map_err(|error| format!("Could not display the access token: {error}"))?;
    }

    let (shutdown_tx, shutdown) = watch::channel(false);
    let sessions = Arc::new(Sessions::new(MAX_SESSIONS));
    let cleanup = TerminalCleanup::default();
    let app = Router::new()
        .route("/", get(index))
        .route("/assets/{name}", get(asset))
        .route(TERMINAL_PATH, get(upgrade))
        .route("/_pnex/terminal/commands", axum::routing::post(commands))
        .route(
            "/_pnex/terminal/access",
            get(check_access)
                .post(login)
                .layer(DefaultBodyLimit::max(256)),
        )
        .with_state(WebState {
            assets,
            token,
            shell: config.shell.into(),
            directory: Arc::new(directory),
            appearance: Arc::new(TerminalAppearance {
                font_family: config.font_family,
                font_size: config.font_size,
                font_weight: config.font_weight,
                font_weight_bold: config.font_weight_bold,
                theme: config.theme,
                cursor_animation: config.cursor_animation,
                liquid_cursor: config.liquid_cursor,
                header_loading: config.header_loading,
                terminal_motion: config.terminal_motion,
                keyboard_feedback: config.keyboard_feedback,
                terminal_texture: config.terminal_texture,
            }),
            pending: Arc::new(Semaphore::new(8)),
            sessions: sessions.clone(),
            cleanup: cleanup.clone(),
            shutdown,
        });
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            signal.await;
            let _ = shutdown_tx.send(true);
        })
        .await;
    let _ = time::timeout(
        Duration::from_secs(3),
        sessions.slots.acquire_many(MAX_SESSIONS),
    )
    .await;
    cleanup.wait(Duration::from_secs(3));
    result.map_err(|error| error.to_string())
}

fn read_asset(assets: &WebAssets, path: &str) -> Option<Vec<u8>> {
    assets
        .get(&AssetKey::from(path))
        .map(|bytes| bytes.into_owned())
        .or_else(|| {
            if tauri::is_dev() {
                std::fs::read(
                    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                        .join("../dist")
                        .join(path),
                )
                .ok()
            } else {
                None
            }
        })
}

async fn index(State(state): State<WebState>) -> Response {
    asset_response(&state.assets, "index.html", "text/html; charset=utf-8")
}

async fn asset(
    State(state): State<WebState>,
    axum::extract::Path(name): axum::extract::Path<String>,
) -> Response {
    let Some(content_type) = asset_content_type(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    asset_response(&state.assets, &format!("assets/{name}"), content_type)
}

fn asset_content_type(name: &str) -> Option<&'static str> {
    // Only serve Vite's flat asset output, never arbitrary paths on disk.
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return None;
    }
    match name.rsplit_once('.')? {
        (_, "js") => Some("text/javascript; charset=utf-8"),
        (_, "wasm") => Some("application/wasm"),
        (_, "css") => Some("text/css; charset=utf-8"),
        (_, "png") => Some("image/png"),
        (_, "woff2") => Some("font/woff2"),
        (_, "svg") => Some("image/svg+xml"),
        _ => None,
    }
}

fn asset_response(assets: &WebAssets, path: &str, content_type: &'static str) -> Response {
    let Some(bytes) = read_asset(assets, path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    ([
        (header::CONTENT_TYPE, content_type),
        (header::CACHE_CONTROL, "no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"),
    ], bytes).into_response()
}

fn same_origin(headers: &HeaderMap) -> bool {
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<Uri>().ok())
    else {
        return false;
    };
    matches!(origin.scheme_str(), Some("http" | "https"))
        && origin.path() == "/"
        && origin.query().is_none()
        && origin
            .authority()
            .is_some_and(|authority| authority.as_str().eq_ignore_ascii_case(host))
}

fn has_access(headers: &HeaderMap, token: &str) -> bool {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .any(|(name, value)| {
            name == COOKIE_NAME && bool::from(value.as_bytes().ct_eq(token.as_bytes()))
        })
}

async fn commands(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !has_access(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let names = crate::pty::command_names(&state.shell).await;
    ([(header::CACHE_CONTROL, "no-store")], Json(names)).into_response()
}

async fn check_access(State(state): State<WebState>, headers: HeaderMap) -> Response {
    if !has_access(&headers, &state.token) {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response();
    }
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(state.appearance.as_ref()),
    )
        .into_response()
}

async fn login(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(login): Json<Login>,
) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !bool::from(state.token.as_bytes().ct_eq(login.token.as_bytes())) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let secure = if headers
        .get(header::ORIGIN)
        .is_some_and(|value| value.as_bytes().starts_with(b"https://"))
    {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{COOKIE_NAME}={}; Path={TERMINAL_PATH}; HttpOnly; SameSite=Strict{secure}",
        state.token
    );
    (
        [(header::CACHE_CONTROL, "no-store")],
        [(header::SET_COOKIE, cookie)],
        Json(state.appearance.as_ref()),
    )
        .into_response()
}
async fn upgrade(
    State(state): State<WebState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !same_origin(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !has_access(&headers, &state.token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(pending) = state.pending.clone().try_acquire_owned() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    ws.max_message_size(MAX_INPUT)
        .max_frame_size(MAX_INPUT)
        .on_upgrade(move |socket| async move {
            let mut socket = socket;
            let mut shutdown = state.shutdown.clone();
            if *shutdown.borrow() {
                return;
            }
            let first = tokio::select! {
                _ = shutdown.changed() => return,
                first = time::timeout(Duration::from_secs(5), socket.recv()) => first,
            };
            let hello = match first {
                Ok(Some(Ok(Message::Text(text)))) if text.len() <= 128 => {
                    serde_json::from_str::<Hello>(text.as_str()).ok()
                }
                _ => None,
            };
            let Some((hello, size)) = hello
                .filter(Hello::valid_session)
                .and_then(|hello| web_size(hello.size).map(|size| (hello, size)))
            else {
                close(&mut socket, 1008, "Invalid terminal handshake.").await;
                return;
            };
            let resumed = hello.session_id.is_some();
            let bash_windows = crate::pty::bash_windows(&state.shell);
            let attachment = match hello.session_id {
                Some(id) => state.sessions.attach(id),
                None => {
                    state
                        .sessions
                        .start(
                            size,
                            state.shell,
                            state.directory,
                            state.cleanup,
                            shutdown.clone(),
                        )
                        .await
                }
            };
            drop(pending);
            let attachment = match attachment {
                Ok(attachment) => attachment,
                Err(error) => {
                    let (code, reason) = match error {
                        ConnectError::Missing => (4404, "Terminal session is no longer available."),
                        ConnectError::Attached => (4409, "Terminal session is still connected."),
                        ConnectError::Capacity => (4429, "All terminal sessions are in use."),
                        ConnectError::Start => (1011, "Could not start the terminal."),
                    };
                    close(&mut socket, code, reason).await;
                    return;
                }
            };
            if resumed && !attachment.input(Input::Resize(size)) {
                close(&mut socket, 1013, "Terminal input is busy.").await;
                return;
            }
            run_terminal(socket, attachment, shutdown, hello.offset, bash_windows).await;
        })
}

fn web_size(size: TerminalSize) -> Option<PtySize> {
    (size.cols <= 500 && size.rows <= 300)
        .then(|| sanitize_size(size).ok())
        .flatten()
}

async fn run_terminal(
    mut socket: WebSocket,
    mut attachment: Attachment,
    mut shutdown: watch::Receiver<bool>,
    requested_offset: u64,
    bash_windows: Option<bool>,
) {
    let Some((mut offset, replay_end)) = attachment.replay_range(requested_offset) else {
        close(&mut socket, 1008, "Invalid terminal output position.").await;
        return;
    };
    let ready = serde_json::json!({
        "type": "ready", "sessionId": attachment.id, "offset": offset, "bashWindows": bash_windows
    });
    if !send(&mut socket, Message::Text(ready.to_string().into())).await {
        return;
    }
    let mut replaying = true;
    let mut ping = time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
    let mut last_received = Instant::now();
    loop {
        if replaying && offset >= replay_end {
            if !send(&mut socket, Message::Text("synced".into())).await {
                return;
            }
            replaying = false;
        }
        tokio::select! {
            _ = shutdown.changed() => {
                close(&mut socket, 1012, "Server is stopping.").await;
                return;
            }
            _ = ping.tick() => {
                if last_received.elapsed() >= PING_INTERVAL * 3
                    || !send(&mut socket, Message::Ping(Bytes::new())).await
                    || !send(&mut socket, Message::Text("heartbeat".into())).await
                {
                    return;
                }
            }
            output = attachment.read(offset, if replaying { replay_end } else { u64::MAX }) => {
                match output {
                    Output::Data(data) => {
                        offset += data.len() as u64;
                        if !send(&mut socket, Message::Binary(data)).await { return; }
                    }
                    Output::Gap(next) => {
                        let gap = serde_json::json!({ "type": "gap", "offset": next });
                        offset = next;
                        if !send(&mut socket, Message::Text(gap.to_string().into())).await { return; }
                    }
                    Output::End(reason) => {
                        let (code, message) = match reason {
                            End::Exited => (4400, "Terminal exited."),
                            End::Expired => (4404, "Terminal session expired."),
                            End::Shutdown => (1012, "Server is stopping."),
                        };
                        close(&mut socket, code, message).await;
                        return;
                    }
                }
            }
            received = socket.recv() => {
                last_received = Instant::now();
                let message = match received {
                    Some(Ok(Message::Binary(data))) => Input::Write(data),
                    Some(Ok(Message::Text(text))) if text.len() <= 128 => {
                        let size = serde_json::from_str::<TerminalSize>(text.as_str()).ok().and_then(web_size);
                        let Some(size) = size else {
                            close(&mut socket, 1008, "Invalid terminal size.").await;
                            return;
                        };
                        Input::Resize(size)
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => return,
                };
                if !attachment.input(message) {
                    close(&mut socket, 1013, "Terminal input is busy.").await;
                    return;
                }
            }
        }
    }
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        time::timeout(Duration::from_secs(3), socket.send(message)).await,
        Ok(Ok(()))
    )
}

async fn close(socket: &mut WebSocket, code: u16, reason: &'static str) {
    send(
        socket,
        Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })),
    )
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_only_a_complete_existing_token_from_stdin() {
        let valid = "a1".repeat(32);
        assert_eq!(
            read_existing_token(format!("{valid}\n").as_bytes())
                .unwrap()
                .as_ref(),
            valid.as_str()
        );
        assert!(read_existing_token(&b"123"[..]).is_err());
        assert!(read_existing_token(&[b'x'; 64][..]).is_err());
    }

    #[test]
    fn creates_and_reuses_a_private_token_without_persisting_overrides() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(TOKEN_FILE);
        let explicit: Arc<str> = "42".repeat(32).into();
        assert_eq!(web_token(&path, Some(explicit.clone())).unwrap(), explicit);
        assert!(!path.exists());
        let generated = web_token(&path, None).unwrap();
        assert!(is_lower_hex(generated.as_bytes(), 64));
        let stored: StoredToken = serde_json::from_reader(File::open(&path).unwrap()).unwrap();
        assert_eq!(stored.token, generated.as_ref());
        assert_eq!(web_token(&path, Some(explicit.clone())).unwrap(), explicit);
        assert_eq!(web_token(&path, None).unwrap(), generated);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        std::fs::write(&path, "{}").unwrap();
        assert!(web_token(&path, None).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{}");
    }

    #[test]
    fn accepts_only_well_formed_resume_handshakes() {
        let id = "01".repeat(16);
        let parse = |value: serde_json::Value| {
            serde_json::from_value::<Hello>(value)
                .unwrap()
                .valid_session()
        };
        assert!(parse(serde_json::json!({ "cols": 80, "rows": 24 })));
        assert!(parse(
            serde_json::json!({ "cols": 80, "rows": 24, "sessionId": id, "offset": 30 })
        ));
        assert!(!parse(
            serde_json::json!({ "cols": 80, "rows": 24, "offset": 30 })
        ));
        assert!(!parse(
            serde_json::json!({ "cols": 80, "rows": 24, "sessionId": "invalid" })
        ));
    }

    #[test]
    fn accepts_only_a_matching_browser_origin() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "192.168.0.10:8092".parse().unwrap());
        assert!(!same_origin(&headers));
        for (origin, allowed) in [
            ("http://192.168.0.10:8092", true),
            ("https://192.168.0.10:8092", true),
            ("http://192.168.0.10", false),
            ("http://example.com:8092", false),
            ("http://192.168.0.10:8092/path", false),
            ("http://192.168.0.10:8092/?foo=1", false),
            ("null", false),
        ] {
            headers.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(allowed, same_origin(&headers), "{origin}");
        }
    }

    #[test]
    fn serves_only_named_frontend_assets() {
        assert!(asset_content_type("web-123.js").is_some());
        assert_eq!(
            asset_content_type("bash-123.wasm"),
            Some("application/wasm")
        );
        assert_eq!(asset_content_type("../secret.wasm"), None);
        assert_eq!(
            asset_content_type("JetBrainsMonoNerdFont-Regular-123.woff2"),
            Some("font/woff2")
        );
        for path in [
            "../secret.js",
            "..\\secret.css",
            "%2E%2E%2Fsecret.js",
            "a.js:other.js",
            "test.env",
        ] {
            assert!(asset_content_type(path).is_none(), "{path}");
        }
    }

    #[test]
    fn rejects_terminal_sizes_outside_web_limits() {
        assert!(web_size(TerminalSize {
            cols: 500,
            rows: 300
        })
        .is_some());
        assert!(web_size(TerminalSize { cols: 1, rows: 24 }).is_none());
        assert!(web_size(TerminalSize {
            cols: 80,
            rows: 301
        })
        .is_none());
    }
}
