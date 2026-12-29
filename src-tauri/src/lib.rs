pub mod bash_commands;
mod config;
pub mod notification;
mod pty;
mod terminal_output;
mod web;

use config::{
    AppConfig, ConfigStore, CursorAnimation, HeaderLoadingSettings, KeyboardFeedbackSettings,
    LiquidCursorSettings, TerminalMotionSettings, TerminalTextureSettings,
};
use notification::{Notification, NotificationSystem};
use pty::{resolve_start_directory, PtyState, TerminalSize, TerminalStarted};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    process::Command,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
};
use tauri::{
    ipc::{Channel, InvokeBody, Request, Response},
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use terminal_output::{PendingTerminalOutputs, TerminalOutput};

static NEXT_WINDOW_ID: AtomicUsize = AtomicUsize::new(1);
const CLONED_WINDOW_CURSOR_OFFSET_X: f64 = 15.0;
const CLONED_WINDOW_CURSOR_OFFSET_Y: f64 = 5.0;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowDragPosition {
    x: f64,
    y: f64,
}

#[derive(Default)]
struct WindowStartDirectories(Mutex<HashMap<String, WindowStart>>);

#[derive(Debug, PartialEq, Eq)]
struct WindowStart {
    directory: String,
    command: Option<String>,
    use_heating: bool,
}

#[derive(Default)]
struct AppCloseState(Mutex<Option<HashSet<String>>>);

impl WindowStartDirectories {
    fn set(
        &self,
        window_label: String,
        directory: String,
        command: Option<String>,
        use_heating: bool,
    ) -> Result<(), String> {
        self.0
            .lock()
            .map_err(|_| "Window start state is unavailable.".to_owned())?
            .insert(
                window_label,
                WindowStart {
                    directory,
                    command,
                    use_heating,
                },
            );
        Ok(())
    }

    fn take(&self, window_label: &str) -> Result<Option<WindowStart>, String> {
        Ok(self
            .0
            .lock()
            .map_err(|_| "Window start state is unavailable.".to_owned())?
            .remove(window_label))
    }

    fn remove(&self, window_label: &str) {
        if let Ok(mut directories) = self.0.lock() {
            directories.remove(window_label);
        }
    }
}

#[tauri::command]
fn get_config(state: State<'_, ConfigStore>) -> Result<AppConfig, String> {
    state.get()
}

#[tauri::command]
async fn bash_command_names(state: State<'_, ConfigStore>) -> Result<Option<Vec<String>>, String> {
    Ok(pty::command_names(&state.get()?.shell).await)
}

#[tauri::command]
fn save_config(state: State<'_, ConfigStore>, config: AppConfig) -> Result<(), String> {
    state.save(config)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiquidCursorConfigChanged {
    source_window: String,
    cursor_animation: CursorAnimation,
    liquid_cursor: LiquidCursorSettings,
}

#[tauri::command]
fn save_liquid_cursor(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, ConfigStore>,
    cursor_animation: CursorAnimation,
    liquid_cursor: LiquidCursorSettings,
) -> Result<(), String> {
    state.save_liquid_cursor(cursor_animation.clone(), liquid_cursor.clone())?;
    app.emit(
        "liquid-cursor-config-changed",
        LiquidCursorConfigChanged {
            source_window: window.label().to_owned(),
            cursor_animation,
            liquid_cursor,
        },
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HeaderLoadingConfigChanged {
    source_window: String,
    header_loading: HeaderLoadingSettings,
}

#[tauri::command]
fn save_header_loading(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, ConfigStore>,
    header_loading: HeaderLoadingSettings,
) -> Result<(), String> {
    state.save_header_loading(header_loading.clone())?;
    app.emit(
        "header-loading-config-changed",
        HeaderLoadingConfigChanged {
            source_window: window.label().to_owned(),
            header_loading,
        },
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalMotionConfigChanged {
    source_window: String,
    terminal_motion: TerminalMotionSettings,
}

#[tauri::command]
fn save_terminal_motion(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, ConfigStore>,
    terminal_motion: TerminalMotionSettings,
) -> Result<(), String> {
    state.save_terminal_motion(terminal_motion.clone())?;
    app.emit(
        "terminal-motion-config-changed",
        TerminalMotionConfigChanged {
            source_window: window.label().to_owned(),
            terminal_motion,
        },
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyboardFeedbackConfigChanged {
    source_window: String,
    keyboard_feedback: KeyboardFeedbackSettings,
}

#[tauri::command]
fn save_keyboard_feedback(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, ConfigStore>,
    keyboard_feedback: KeyboardFeedbackSettings,
) -> Result<(), String> {
    state.save_keyboard_feedback(keyboard_feedback.clone())?;
    app.emit(
        "keyboard-feedback-config-changed",
        KeyboardFeedbackConfigChanged {
            source_window: window.label().to_owned(),
            keyboard_feedback,
        },
    )
    .map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalTextureConfigChanged {
    source_window: String,
    terminal_texture: TerminalTextureSettings,
}

#[tauri::command]
fn save_terminal_texture(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, ConfigStore>,
    terminal_texture: TerminalTextureSettings,
) -> Result<(), String> {
    state.save_terminal_texture(terminal_texture.clone())?;
    app.emit(
        "terminal-texture-config-changed",
        TerminalTextureConfigChanged {
            source_window: window.label().to_owned(),
            terminal_texture,
        },
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_window_loading(window: WebviewWindow, loading: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::{
            core::w,
            Win32::{
                Foundation::HANDLE,
                UI::WindowsAndMessaging::{RemovePropW, SetPropW},
            },
        };

        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        unsafe {
            if loading {
                SetPropW(
                    hwnd,
                    w!("WController.Loading"),
                    Some(HANDLE(1usize as *mut _)),
                )
                .map_err(|error| error.to_string())
            } else {
                let _ = RemovePropW(hwnd, w!("WController.Loading"));
                Ok(())
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, loading);
        Ok(())
    }
}

#[tauri::command]
fn open_config(app: AppHandle, state: State<'_, ConfigStore>) -> Result<(), String> {
    app.opener()
        .open_path(state.path().to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn show_notification(
    window: WebviewWindow,
    state: State<'_, NotificationSystem>,
    notification: Notification,
) -> Result<(), String> {
    let system = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if notification.should_activate_window_on_click() {
            system
                .notify_with_click_handler(notification, move || activate_window(&window))
                .map_err(|error| error.to_string())
        } else {
            system
                .notify(notification)
                .map_err(|error| error.to_string())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn prepare_terminal_output(window: WebviewWindow, token: String) -> Result<bool, String> {
    window
        .state::<PendingTerminalOutputs>()
        .remove(window.label(), None);
    match terminal_output::prepare_shared_terminal_output(window.clone(), token.clone()).await {
        Ok(Some(output)) => window
            .state::<PendingTerminalOutputs>()
            .insert(window.label().to_owned(), token, output)
            .map(|_| true),
        Ok(None) => Ok(false),
        Err(error) => {
            eprintln!("Shared terminal output unavailable: {error}");
            Ok(false)
        }
    }
}

#[tauri::command]
fn discard_terminal_output(
    window: WebviewWindow,
    outputs: State<'_, PendingTerminalOutputs>,
    token: String,
) {
    outputs.remove(window.label(), Some(&token));
}

#[tauri::command]
fn set_terminal_heating(
    app: AppHandle,
    config: State<'_, ConfigStore>,
    pty: State<'_, PtyState>,
    enabled: bool,
) -> Result<(), String> {
    config.save_terminal_heating(enabled)?;
    pty.set_heating(enabled)?;
    app.emit("terminal-heating-changed", enabled)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn warm_terminal(
    window: WebviewWindow,
    state: State<'_, PtyState>,
    config: State<'_, ConfigStore>,
    directory: String,
    size: TerminalSize,
) -> Result<(), String> {
    let config = config.get()?;
    if !config.terminal_heating || !window.is_focused().unwrap_or(false) {
        return Ok(());
    }
    let pty = state.inner().clone();
    let request = state.next_heat_request();
    tauri::async_runtime::spawn_blocking(move || {
        let directory = validate_directory(directory)?;
        pty.heat(&config.shell, directory.into(), size, request)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn start_terminal(
    window: WebviewWindow,
    state: State<'_, PtyState>,
    config_store: State<'_, ConfigStore>,
    directories: State<'_, WindowStartDirectories>,
    size: TerminalSize,
    output: Channel<Response>,
    output_transport_token: Option<String>,
) -> Result<TerminalStarted, String> {
    let config = config_store.get()?;
    let inherited = directories.take(window.label())?;
    let directory = resolve_start_directory(
        inherited
            .as_ref()
            .map(|start| start.directory.as_str())
            .unwrap_or(&config.start_directory),
        config_store.home_directory(),
    );
    let use_heating = inherited.as_ref().is_some_and(|start| start.use_heating);
    // The resolved cwd is enough to start a spare. A later prompt can retarget
    // it if the shell profile changed cwd; that newer request takes precedence.
    let heating_request = (config.terminal_heating
        && (use_heating || window.label() == "main" || window.is_focused().unwrap_or(false)))
    .then(|| state.next_heat_request());
    let terminal_output = TerminalOutput::channel(output);
    #[cfg(target_os = "windows")]
    let terminal_output = window
        .state::<PendingTerminalOutputs>()
        .take(window.label(), output_transport_token.as_deref())
        .map(TerminalOutput::shared)
        .unwrap_or(terminal_output);
    #[cfg(not(target_os = "windows"))]
    let _ = output_transport_token;
    let mut started = state.start(
        window,
        terminal_output,
        size,
        &config.shell,
        &directory,
        use_heating,
    )?;
    if let Some(request) = heating_request {
        let pty = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let result = canonical_shell_directory(directory)
                .and_then(|directory| pty.heat(&config.shell, directory.into(), size, request));
            if let Err(error) = result {
                eprintln!("Could not warm the terminal: {error}");
            }
        });
    }
    started.startup_command = inherited.and_then(|start| start.command);
    Ok(started)
}

#[tauri::command]
fn write_terminal(
    window: WebviewWindow,
    state: State<'_, PtyState>,
    request: Request<'_>,
) -> Result<(), String> {
    match request.body() {
        InvokeBody::Raw(data) => state.write(window.label(), data),
        InvokeBody::Json(value) => {
            let data = decode_json_terminal_input(value)?;
            state.write(window.label(), &data)
        }
    }
}

fn activate_window(window: &WebviewWindow) {
    if let Err(error) = window
        .unminimize()
        .and_then(|_| window.show())
        .and_then(|_| window.set_focus())
    {
        eprintln!("Could not activate notification source window: {error}");
    }
}

fn decode_json_terminal_input(value: &serde_json::Value) -> Result<Vec<u8>, String> {
    if let Some(data) = value.get("data").and_then(serde_json::Value::as_str) {
        return Ok(data.as_bytes().to_vec());
    }

    serde_json::from_value(value.clone())
        .map_err(|_| "Terminal input must be sent as bytes or a data string.".to_owned())
}

#[tauri::command]
fn resize_terminal(
    window: WebviewWindow,
    state: State<'_, PtyState>,
    size: TerminalSize,
) -> Result<(), String> {
    state.resize(window.label(), size)
}

#[tauri::command]
fn stop_terminal(window: WebviewWindow, state: State<'_, PtyState>) {
    state.stop(window.label());
}

#[tauri::command]
async fn new_window(
    app: AppHandle,
    window: WebviewWindow,
    directories: State<'_, WindowStartDirectories>,
    inherited_directory: Option<String>,
    inherited_command: Option<String>,
    drag_position: Option<WindowDragPosition>,
) -> Result<(), String> {
    let size = window.inner_size().map_err(|error| error.to_string())?;
    let scale_factor = window.scale_factor().map_err(|error| error.to_string())?;
    let width = f64::from(size.width) / scale_factor;
    let height = f64::from(size.height) / scale_factor;
    let id = NEXT_WINDOW_ID.fetch_add(1, Ordering::Relaxed);
    let label = format!("pnex-window-{id}");
    let directory = inherited_directory.map(validate_directory).transpose()?;
    let command = inherited_command.map(validate_command).transpose()?;
    if command.is_some() && directory.is_none() {
        return Err("An inherited command requires an inherited directory.".to_owned());
    }

    let corrected_position = drag_position.map(corrected_drag_position).transpose()?;

    if let Some(directory) = directory {
        directories.set(
            label.clone(),
            directory,
            command,
            corrected_position.is_some(),
        )?;
    }

    let builder =
        WebviewWindowBuilder::new(&app, label.clone(), WebviewUrl::App("index.html".into()))
            .title("pnex")
            .inner_size(width, height)
            .min_inner_size(260.0, 120.0)
            .resizable(true)
            .decorations(false);
    let builder = match corrected_position {
        Some((x, y)) => builder.position(x, y),
        None => builder.center(),
    };

    match builder.build() {
        Ok(created_window) => {
            if corrected_position.is_some() {
                created_window
                    .start_dragging()
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        }
        Err(error) => {
            directories.remove(&label);
            Err(error.to_string())
        }
    }
}

fn corrected_drag_position(position: WindowDragPosition) -> Result<(f64, f64), String> {
    if !position.x.is_finite() || !position.y.is_finite() {
        return Err("The drag position must contain finite coordinates.".to_owned());
    }

    Ok((
        position.x - CLONED_WINDOW_CURSOR_OFFSET_X,
        position.y - CLONED_WINDOW_CURSOR_OFFSET_Y,
    ))
}

fn validate_directory(directory: String) -> Result<String, String> {
    canonical_shell_directory(normalize_directory(&directory))
}

fn canonical_shell_directory(directory: impl AsRef<std::path::Path>) -> Result<String, String> {
    let directory = fs::canonicalize(directory)
        .map_err(|_| "The inherited directory is no longer available.".to_owned())?;
    if !directory.is_dir() {
        return Err("The inherited path is not a directory.".to_owned());
    }
    Ok(shell_directory(&directory))
}

fn validate_command(command: String) -> Result<String, String> {
    const MAX_COMMAND_BYTES: usize = 32_768;
    if command.trim().is_empty()
        || command.len() > MAX_COMMAND_BYTES
        || command
            .chars()
            .any(|character| character.is_control() && character != '\t')
    {
        return Err("The inherited command must be one non-empty line.".to_owned());
    }
    Ok(command)
}

#[cfg(target_os = "windows")]
fn shell_directory(directory: &std::path::Path) -> String {
    let directory = directory.to_string_lossy();
    if let Some(directory) = directory.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{directory}")
    } else {
        directory
            .strip_prefix(r"\\?\")
            .unwrap_or(&directory)
            .to_owned()
    }
}

#[cfg(not(target_os = "windows"))]
fn shell_directory(directory: &std::path::Path) -> String {
    directory.to_string_lossy().into_owned()
}

#[cfg(target_os = "windows")]
fn normalize_directory(directory: &str) -> String {
    let directory = directory.trim();
    let bytes = directory.as_bytes();
    let (drive, suffix) = match bytes {
        [b'/', drive] if drive.is_ascii_alphabetic() => (char::from(*drive), ""),
        [b'/', drive, b'/', suffix @ ..] if drive.is_ascii_alphabetic() => (
            char::from(*drive),
            std::str::from_utf8(suffix).unwrap_or_default(),
        ),
        [b'/', b'm', b'n', b't', b'/', drive, b'/', suffix @ ..] if drive.is_ascii_alphabetic() => {
            (
                char::from(*drive),
                std::str::from_utf8(suffix).unwrap_or_default(),
            )
        }
        [b'/', b'c', b'y', b'g', b'd', b'r', b'i', b'v', b'e', b'/', drive, b'/', suffix @ ..]
            if drive.is_ascii_alphabetic() =>
        {
            (
                char::from(*drive),
                std::str::from_utf8(suffix).unwrap_or_default(),
            )
        }
        _ => return directory.to_owned(),
    };

    let suffix = suffix.replace('/', "\\");
    if suffix.is_empty() {
        format!("{}:\\", drive.to_ascii_uppercase())
    } else {
        format!("{}:\\{suffix}", drive.to_ascii_uppercase())
    }
}

#[cfg(not(target_os = "windows"))]
fn normalize_directory(directory: &str) -> String {
    directory.to_owned()
}

#[tauri::command]
fn request_close_app(app: AppHandle, state: State<'_, AppCloseState>) -> Result<(), String> {
    let windows = app.webview_windows().into_keys().collect::<HashSet<_>>();
    if windows.is_empty() {
        app.exit(0);
        return Ok(());
    }

    *state
        .0
        .lock()
        .map_err(|_| "App close state is unavailable.")? = Some(windows);
    if let Err(error) = app.emit("app-close-requested", ()) {
        *state
            .0
            .lock()
            .map_err(|_| "App close state is unavailable.")? = None;
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
fn confirm_app_close(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppCloseState>,
) -> Result<(), String> {
    let should_exit = {
        let mut pending = state
            .0
            .lock()
            .map_err(|_| "App close state is unavailable.")?;
        let Some(windows) = pending.as_mut() else {
            return Ok(());
        };
        windows.remove(window.label());
        if windows.is_empty() {
            *pending = None;
            true
        } else {
            false
        }
    };
    if should_exit {
        app.exit(0);
    }
    Ok(())
}

#[cfg(debug_assertions)]
#[tauri::command]
fn toggle_devtools(window: WebviewWindow) {
    if window.is_devtools_open() {
        window.close_devtools();
    } else {
        window.open_devtools();
    }
}

#[derive(Default, Serialize)]
struct GitContext {
    branch: String,
    user: String,
}

#[tauri::command]
async fn get_git_context(cwd: String) -> GitContext {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(branch) = git_output(&cwd, &["branch", "--show-current"]) else {
            return GitContext::default();
        };
        let user = git_output(&cwd, &["config", "--local", "user.name"]).unwrap_or_default();
        GitContext { branch, user }
    })
    .await
    .unwrap_or_default()
}

fn git_output(cwd: &str, args: &[&str]) -> Option<String> {
    let mut command = Command::new("git");
    command.args(args).current_dir(cwd);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }

    let output = command.output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::WindowStartDirectories;

    #[cfg(target_os = "windows")]
    #[test]
    fn converts_msys_directories_for_windows() {
        assert_eq!(super::normalize_directory("/c/www/pnex"), "C:\\www\\pnex");
        assert_eq!(
            super::normalize_directory("/mnt/c/www/pnex"),
            "C:\\www\\pnex"
        );
        assert_eq!(
            super::normalize_directory("/cygdrive/c/www/pnex"),
            "C:\\www\\pnex"
        );
        assert_eq!(super::normalize_directory("/c"), "C:\\");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn removes_windows_verbatim_prefix_before_starting_the_shell() {
        assert_eq!(
            super::shell_directory(std::path::Path::new(r"\\?\C:\www\pnex")),
            r"C:\www\pnex"
        );
        assert_eq!(
            super::shell_directory(std::path::Path::new(r"\\?\UNC\server\share\pnex")),
            r"\\server\share\pnex"
        );
    }

    #[test]
    fn decodes_json_byte_input() {
        assert_eq!(
            super::decode_json_terminal_input(&serde_json::json!([112, 110, 101, 120]))
                .expect("byte input"),
            b"pnex"
        );
    }

    #[test]
    fn decodes_legacy_string_input() {
        assert_eq!(
            super::decode_json_terminal_input(&serde_json::json!({ "data": "pnex" }))
                .expect("legacy input"),
            b"pnex"
        );
    }

    #[test]
    fn inherited_directory_is_consumed_when_terminal_starts() {
        let directories = WindowStartDirectories::default();
        directories
            .set(
                "pnex-window-1".to_owned(),
                "C:\\workspace".to_owned(),
                Some("pnpm build".to_owned()),
                false,
            )
            .expect("window start state");

        assert_eq!(
            directories
                .take("pnex-window-1")
                .expect("window start state"),
            Some(super::WindowStart {
                directory: "C:\\workspace".to_owned(),
                command: Some("pnpm build".to_owned()),
                use_heating: false,
            })
        );
        assert_eq!(
            directories
                .take("pnex-window-1")
                .expect("window start state"),
            None
        );
    }

    #[test]
    fn inherited_commands_are_single_line() {
        assert_eq!(
            super::validate_command("  pnpm build  ".to_owned()).expect("command"),
            "  pnpm build  "
        );
        assert!(super::validate_command("echo one\necho two".to_owned()).is_err());
    }

    #[test]
    fn offsets_cloned_window_from_cursor() {
        assert_eq!(
            super::corrected_drag_position(super::WindowDragPosition { x: 100.0, y: 50.0 })
                .expect("drag position"),
            (85.0, 45.0)
        );
        assert!(super::corrected_drag_position(super::WindowDragPosition {
            x: f64::NAN,
            y: 50.0,
        })
        .is_err());
    }
}

pub fn run_web() -> Result<(), String> {
    web::run(app_context().assets.into())
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let home_directory = app.path().home_dir().map_err(|error| error.to_string())?;
            let app_name = app
                .config()
                .product_name
                .clone()
                .unwrap_or_else(|| env!("CARGO_PKG_NAME").to_owned());
            let notification_system =
                NotificationSystem::new(app_name, app.config().identifier.clone(), tauri::is_dev());
            let config_store = ConfigStore::load(home_directory)?;
            app.state::<PtyState>()
                .set_heating(config_store.get()?.terminal_heating)?;
            app.manage(config_store);
            app.manage(notification_system);
            if let Some(directory) = std::env::args().nth(1) {
                app.state::<WindowStartDirectories>().set(
                    "main".to_owned(),
                    validate_directory(directory)?,
                    None,
                    false,
                )?;
            }
            Ok(())
        })
        .manage(PtyState::default())
        .manage(PendingTerminalOutputs::default())
        .manage(WindowStartDirectories::default())
        .manage(AppCloseState::default())
        .invoke_handler(tauri::generate_handler![
            get_config,
            bash_command_names,
            save_config,
            save_liquid_cursor,
            save_header_loading,
            save_terminal_motion,
            save_keyboard_feedback,
            save_terminal_texture,
            set_window_loading,
            open_config,
            show_notification,
            prepare_terminal_output,
            discard_terminal_output,
            start_terminal,
            write_terminal,
            resize_terminal,
            stop_terminal,
            set_terminal_heating,
            warm_terminal,
            #[cfg(debug_assertions)]
            toggle_devtools,
            new_window,
            request_close_app,
            confirm_app_close,
            get_git_context
        ])
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                window.state::<PtyState>().stop(window.label());
                window
                    .state::<WindowStartDirectories>()
                    .remove(window.label());
                window
                    .state::<PendingTerminalOutputs>()
                    .remove(window.label(), None);
                let should_exit = window
                    .state::<AppCloseState>()
                    .0
                    .lock()
                    .ok()
                    .and_then(|mut pending| {
                        let windows = pending.as_mut()?;
                        windows.remove(window.label());
                        if windows.is_empty() {
                            *pending = None;
                            Some(true)
                        } else {
                            Some(false)
                        }
                    })
                    .unwrap_or(false);
                if should_exit {
                    window.app_handle().exit(0);
                }
            }
        })
        .build(app_context())
        .expect("error while building pnex")
        .run({
            let exit_ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let mut shutting_down = false;
            move |app, event| {
                if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                    if exit_ready.load(Ordering::Acquire) {
                        return;
                    }
                    api.prevent_exit();
                    if shutting_down {
                        return;
                    }
                    shutting_down = true;
                    let pty = app.state::<PtyState>().inner().clone();
                    let app = app.clone();
                    let exit_ready = exit_ready.clone();
                    pty.begin_shutdown();
                    std::thread::spawn(move || {
                        // The last window must not wait forever for a stuck console.
                        if !pty.wait_for_cleanup(std::time::Duration::from_secs(3)) {
                            eprintln!("Timed out while closing terminal sessions.");
                        }
                        exit_ready.store(true, Ordering::Release);
                        app.exit(code.unwrap_or(0));
                    });
                }
            }
        });
}
