#[cfg(target_os = "windows")]
mod conpty;

use crate::terminal_output::TerminalOutput;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Emitter, EventTarget, WebviewWindow};

const TERMINAL_EXIT_EVENT: &str = "terminal:exit";
const TERMINAL_ERROR_EVENT: &str = "terminal:error";

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct TerminalSize {
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalStarted {
    pub session_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) startup_command: Option<String>,
    pub(crate) output_mode: String,
    pub(crate) heated: bool,
    bash_windows: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalExit {
    session_id: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalError {
    session_id: u64,
    message: String,
}

#[derive(Clone, Default)]
pub(crate) struct TerminalCleanup {
    pending: Arc<AtomicUsize>,
}

impl TerminalCleanup {
    fn spawn(&self, work: impl FnOnce() + Send + 'static) {
        self.pending.fetch_add(1, Ordering::AcqRel);
        let task = CleanupTask(self.pending.clone());
        thread::spawn(move || {
            let _task = task;
            work();
        });
    }

    pub(crate) fn wait(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while self.pending.load(Ordering::Acquire) != 0 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
        true
    }
}

struct CleanupTask(Arc<AtomicUsize>);

impl Drop for CleanupTask {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct TerminalIo {
    // Release the input pipe before the master closes the Windows pseudoconsole.
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
}

pub(crate) struct TerminalProcess {
    io: Mutex<Option<TerminalIo>>,
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
    stopping: AtomicBool,
    cleanup: TerminalCleanup,
}

impl TerminalProcess {
    pub(crate) fn spawn(
        size: PtySize,
        shell: &str,
        directory: &Path,
        cleanup: TerminalCleanup,
    ) -> Result<(Arc<Self>, Box<dyn Read + Send>), String> {
        #[cfg(target_os = "windows")]
        conpty::initialize()?;
        let pair = native_pty_system().openpty(size).map_err(display_error)?;
        let reader = pair.master.try_clone_reader().map_err(display_error)?;
        let writer = pair.master.take_writer().map_err(display_error)?;
        let mut command = shell_command(shell);
        command.env("TERM", "xterm-256color");
        command.env("PNEX", "1");
        command.cwd(directory);
        let child = pair.slave.spawn_command(command).map_err(display_error)?;
        let process = Arc::new(Self {
            io: Mutex::new(Some(TerminalIo {
                writer,
                master: pair.master,
            })),
            child: Mutex::new(Some(child)),
            stopping: AtomicBool::new(false),
            cleanup,
        });
        process.write(prompt_initializer(shell).as_bytes())?;
        Ok((process, reader))
    }

    pub(crate) fn write(&self, data: &[u8]) -> Result<(), String> {
        let mut io = self.io.lock().map_err(session_lock_error)?;
        let io = io.as_mut().ok_or("The terminal is closing.")?;
        io.writer
            .write_all(data)
            .and_then(|_| io.writer.flush())
            .map_err(display_error)
    }

    pub(crate) fn resize(&self, size: PtySize) -> Result<(), String> {
        let io = self.io.lock().map_err(session_lock_error)?;
        let io = io.as_ref().ok_or("The terminal is closing.")?;
        if io.master.get_size().is_ok_and(|current| current == size) {
            return Ok(());
        }
        io.master.resize(size).map_err(display_error)
    }

    pub(crate) fn has_exited(&self) -> bool {
        self.child.lock().is_ok_and(|mut child| {
            child
                .as_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))))
        })
    }

    pub(crate) fn stop(self: &Arc<Self>) {
        if self.stopping.swap(true, Ordering::AcqRel) {
            return;
        }
        let process = self.clone();
        self.cleanup.spawn(move || {
            let child = process
                .child
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take();
            terminate_child(child);
            let io = process
                .io
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take();
            // ClosePseudoConsole can wait for output to drain on older Windows.
            // Never drop the master from the window callback or the output reader.
            drop(io);
        });
    }
}

fn terminate_child(child: Option<Box<dyn Child + Send + Sync>>) {
    if let Some(mut child) = child {
        if !matches!(child.try_wait(), Ok(Some(_))) {
            let _ = child.kill();
        }
    }
}

impl Drop for TerminalProcess {
    fn drop(&mut self) {
        let child = self
            .child
            .get_mut()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let io = self
            .io
            .get_mut()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if child.is_some() || io.is_some() {
            self.cleanup.spawn(move || {
                terminate_child(child);
                drop(io);
            });
        }
    }
}

struct ActiveTerminal {
    id: u64,
    process: Arc<TerminalProcess>,
    output: TerminalOutput,
}

#[derive(Clone)]
struct Attachment {
    window: WebviewWindow,
    output: TerminalOutput,
    session_id: u64,
}

const MAX_HEATED_OUTPUT: usize = 128 * 1024;

// Only the reader writes to the buffer. The attachment takes the same lock
// while replaying it, so live output cannot overtake the startup bytes.
enum HeatedOutput<T = Attachment> {
    Buffer(Vec<u8>),
    Attached(T),
    Closed,
}

struct HeatedTerminal {
    shell: String,
    directory: PathBuf,
    process: Arc<TerminalProcess>,
    output: Arc<Mutex<HeatedOutput>>,
}

impl HeatedTerminal {
    fn spawn(
        size: PtySize,
        shell: &str,
        directory: PathBuf,
        cleanup: TerminalCleanup,
    ) -> Result<(Self, Box<dyn Read + Send>), String> {
        let (process, reader) = TerminalProcess::spawn(size, shell, &directory, cleanup)?;
        Ok((
            Self {
                shell: shell.to_owned(),
                directory,
                process,
                output: Arc::new(Mutex::new(HeatedOutput::Buffer(Vec::new()))),
            },
            reader,
        ))
    }

    fn matches(&self, shell: &str, directory: &Path) -> bool {
        self.shell == shell
            && self.directory == directory
            && self
                .output
                .lock()
                .is_ok_and(|output| matches!(*output, HeatedOutput::Buffer(_)))
    }
}

#[derive(Default)]
struct Heating {
    enabled: bool,
    spare: Option<HeatedTerminal>,
}

enum ReaderTarget {
    Live(Attachment),
    Heating(Arc<Mutex<HeatedOutput>>, Weak<TerminalProcess>),
}

#[derive(Clone, Default)]
pub struct PtyState {
    active: Arc<Mutex<HashMap<String, Arc<ActiveTerminal>>>>,
    next_session_id: Arc<AtomicU64>,
    heating: Arc<Mutex<Heating>>,
    latest_heat_request: Arc<AtomicU64>,
    shutting_down: Arc<AtomicBool>,
    cleanup: TerminalCleanup,
}

impl PtyState {
    pub fn set_heating(&self, enabled: bool) -> Result<(), String> {
        let spare = {
            let mut heating = self.heating.lock().map_err(lock_error)?;
            heating.enabled = enabled;
            if enabled {
                None
            } else {
                self.next_heat_request();
                heating.spare.take()
            }
        };
        if let Some(spare) = spare {
            spare.process.stop();
        }
        Ok(())
    }

    pub fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::Release);
        let state = self.clone();
        self.cleanup.spawn(move || {
            let terminals = {
                let mut active = state
                    .active
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                std::mem::take(&mut *active)
            };
            for terminal in terminals.into_values() {
                terminal.stop();
            }
            let _ = state.set_heating(false);
        });
    }

    pub fn wait_for_cleanup(&self, timeout: Duration) -> bool {
        self.cleanup.wait(timeout)
    }

    pub fn next_heat_request(&self) -> u64 {
        self.latest_heat_request.fetch_add(1, Ordering::Relaxed) + 1
    }

    // Called on a blocking worker, never from the window construction path.
    pub fn heat(
        &self,
        shell: &str,
        directory: PathBuf,
        size: TerminalSize,
        request: u64,
    ) -> Result<(), String> {
        if !is_bash(shell) {
            return Ok(());
        }
        let size = sanitize_size(size)?;
        let mut heating = self.heating.lock().map_err(lock_error)?;
        if !heating.enabled
            || self.shutting_down.load(Ordering::Acquire)
            || self.latest_heat_request.load(Ordering::Relaxed) != request
            || heating
                .spare
                .as_ref()
                .is_some_and(|spare| spare.matches(shell, &directory))
        {
            return Ok(());
        }

        if let Some(spare) = heating.spare.take() {
            spare.process.stop();
        }
        let (spare, reader) = HeatedTerminal::spawn(size, shell, directory, self.cleanup.clone())?;
        self.spawn_reader(
            ReaderTarget::Heating(spare.output.clone(), Arc::downgrade(&spare.process)),
            reader,
        );
        heating.spare = Some(spare);
        Ok(())
    }

    fn take_heated(&self, shell: &str, directory: &Path) -> Option<HeatedTerminal> {
        // A gesture never waits for the standby worker to finish spawning.
        let mut heating = self.heating.try_lock().ok()?;
        if heating.enabled
            && heating
                .spare
                .as_ref()
                .is_some_and(|spare| spare.matches(shell, directory))
        {
            heating.spare.take()
        } else {
            None
        }
    }

    pub fn start(
        &self,
        window: WebviewWindow,
        output: TerminalOutput,
        size: TerminalSize,
        shell: &str,
        directory: &Path,
        use_heating: bool,
    ) -> Result<TerminalStarted, String> {
        let size = sanitize_size(size)?;
        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed) + 1;
        let started = TerminalStarted {
            session_id,
            startup_command: None,
            output_mode: output.mode().to_owned(),
            heated: false,
            bash_windows: bash_windows(shell),
        };
        let target = Attachment {
            window,
            output,
            session_id,
        };

        if let Some(spare) = use_heating
            .then(|| self.take_heated(shell, directory))
            .flatten()
        {
            let mut buffered = spare.output.lock().map_err(session_lock_error)?;
            if let HeatedOutput::Buffer(bytes) = &*buffered {
                if spare.process.resize(size).is_ok() {
                    self.register(&target, spare.process)?;
                    if !bytes.is_empty() {
                        if let Err(error) = target.output.send(bytes) {
                            Self::clear_if_current(&self.active, target.window.label(), session_id);
                            return Err(error);
                        }
                    }
                    *buffered = HeatedOutput::Attached(target);
                    return Ok(TerminalStarted {
                        heated: true,
                        ..started
                    });
                }
            }
        }

        let (process, reader) =
            TerminalProcess::spawn(size, shell, directory, self.cleanup.clone())?;
        self.register(&target, process)?;
        self.spawn_reader(ReaderTarget::Live(target), reader);
        Ok(started)
    }

    fn register(&self, target: &Attachment, process: Arc<TerminalProcess>) -> Result<(), String> {
        let mut active = self.active.lock().map_err(lock_error)?;
        if self.shutting_down.load(Ordering::Acquire) {
            return Err("The app is closing.".to_owned());
        }
        let label = target.window.label();
        if active.contains_key(label) {
            return Err("A terminal session is already running in this window.".to_owned());
        }
        active.insert(
            label.to_owned(),
            Arc::new(ActiveTerminal {
                id: target.session_id,
                process,
                output: target.output.clone(),
            }),
        );
        Ok(())
    }

    pub fn write(&self, window_label: &str, data: &[u8]) -> Result<(), String> {
        self.terminal(window_label)?.process.write(data)
    }

    pub fn resize(&self, window_label: &str, size: TerminalSize) -> Result<(), String> {
        self.terminal(window_label)?
            .process
            .resize(sanitize_size(size)?)
    }

    pub fn stop(&self, window_label: &str) {
        let terminal = self
            .active
            .lock()
            .ok()
            .and_then(|mut active| active.remove(window_label));
        if let Some(terminal) = terminal {
            terminal.stop();
        }
    }

    fn terminal(&self, window_label: &str) -> Result<Arc<ActiveTerminal>, String> {
        self.active
            .lock()
            .map_err(lock_error)?
            .get(window_label)
            .cloned()
            .ok_or_else(|| "No terminal session is running.".to_owned())
    }

    fn spawn_reader(&self, target: ReaderTarget, mut reader: Box<dyn Read + Send>) {
        let active = Arc::downgrade(&self.active);
        std::thread::spawn(move || {
            let mut buffer = [0_u8; 65_536];
            let (target, mut result) = match target {
                ReaderTarget::Live(target) => (target, reader.read(&mut buffer)),
                ReaderTarget::Heating(output, process) => {
                    let Some(attached) =
                        buffer_detached_output(&mut *reader, &output, &process, &mut buffer)
                    else {
                        return;
                    };
                    attached
                }
            };

            let Some(active) = active.upgrade() else {
                drain_output(&mut *reader);
                return;
            };
            let Attachment {
                window,
                output,
                session_id,
            } = target;
            let label = window.label();
            while Self::is_current(&active, label, session_id) {
                let sent = match result {
                    Ok(0) => break,
                    Ok(len) => output.send(&buffer[..len]),
                    Err(error) => Err(error.to_string()),
                };
                if let Err(message) = sent {
                    if Self::is_current(&active, label, session_id) {
                        let _ = window.emit_to(
                            EventTarget::webview_window(label),
                            TERMINAL_ERROR_EVENT,
                            TerminalError {
                                session_id,
                                message,
                            },
                        );
                    }
                    break;
                }
                result = reader.read(&mut buffer);
            }

            if Self::clear_if_current(&active, label, session_id) {
                let _ = window.emit_to(
                    EventTarget::webview_window(label),
                    TERMINAL_EXIT_EVENT,
                    TerminalExit { session_id },
                );
            }
            // The UI no longer consumes this session. Discard any final output
            // so ConPTY can finish closing even when its pipe was full.
            drain_output(&mut *reader);
        });
    }

    fn is_current(
        active: &Mutex<HashMap<String, Arc<ActiveTerminal>>>,
        window_label: &str,
        session_id: u64,
    ) -> bool {
        active
            .lock()
            .ok()
            .and_then(|active| {
                active
                    .get(window_label)
                    .map(|terminal| terminal.id == session_id)
            })
            .unwrap_or(false)
    }

    fn clear_if_current(
        active: &Mutex<HashMap<String, Arc<ActiveTerminal>>>,
        window_label: &str,
        session_id: u64,
    ) -> bool {
        let Ok(mut active) = active.lock() else {
            return false;
        };

        if active
            .get(window_label)
            .is_none_or(|terminal| terminal.id != session_id)
        {
            return false;
        }
        let terminal = active.remove(window_label);
        drop(active);
        if let Some(terminal) = terminal {
            terminal.stop();
            true
        } else {
            false
        }
    }
}

impl ActiveTerminal {
    fn stop(&self) {
        self.output.close();
        self.process.stop();
    }
}

pub(crate) fn drain_output(reader: &mut dyn Read) {
    let _ = std::io::copy(reader, &mut std::io::sink());
}

fn buffer_detached_output<T: Clone>(
    reader: &mut dyn Read,
    output: &Mutex<HeatedOutput<T>>,
    process: &Weak<TerminalProcess>,
    buffer: &mut [u8],
) -> Option<(T, std::io::Result<usize>)> {
    #[cfg(target_os = "windows")]
    let mut result = read_conpty_start(reader, process, buffer);
    #[cfg(not(target_os = "windows"))]
    let mut result = reader.read(buffer);

    loop {
        let mut output = output.lock().ok()?;
        match &mut *output {
            HeatedOutput::Attached(target) => return Some((target.clone(), result)),
            HeatedOutput::Closed => {
                drop(output);
                drain_output(reader);
                return None;
            }
            HeatedOutput::Buffer(bytes) => match result {
                Ok(len) if len > 0 && bytes.len() + len <= MAX_HEATED_OUTPUT => {
                    bytes.extend_from_slice(&buffer[..len]);
                }
                _ => {
                    *output = HeatedOutput::Closed;
                    drop(output);
                    if let Some(process) = process.upgrade() {
                        process.stop();
                    }
                    drain_output(reader);
                    return None;
                }
            },
        }
        drop(output);
        result = reader.read(buffer);
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn read_conpty_start(
    reader: &mut dyn Read,
    process: &Weak<TerminalProcess>,
    buffer: &mut [u8],
) -> std::io::Result<usize> {
    // Detached terminals have no xterm yet. Only answer the host's initial
    // CPR and DA1 (as xterm.js would), never a later application's queries.
    let prefix = &mut buffer[..4];
    reader.read_exact(prefix)?;
    if prefix == b"\x1b[1t" {
        // OpenConsole may announce a restored window before INHERIT_CURSOR.
        reader.read_exact(prefix)?;
    }
    if prefix != b"\x1b[6n" {
        return Ok(prefix.len());
    }
    let process = process.upgrade().ok_or(std::io::ErrorKind::BrokenPipe)?;
    process.write(b"\x1b[1;1R").map_err(std::io::Error::other)?;
    let da1 = &mut buffer[..3];
    reader.read_exact(da1)?;
    if da1 != b"\x1b[c" {
        return Ok(da1.len());
    }
    process
        .write(b"\x1b[?1;2c")
        .map_err(std::io::Error::other)?;
    drop(process);
    reader.read(buffer)
}

pub(crate) fn bash_windows(shell: &str) -> Option<bool> {
    is_bash(shell).then_some(cfg!(windows))
}

fn is_bash(shell: &str) -> bool {
    bash_program(shell).is_some()
}

fn bash_program(shell: &str) -> Option<PathBuf> {
    let (program, _) = parse_shell(shell);
    let name = program.rsplit(['/', '\\']).next()?;
    (name.eq_ignore_ascii_case("bash") || name.eq_ignore_ascii_case("bash.exe"))
        .then(|| PathBuf::from(program))
}

pub(crate) async fn command_names(shell: &str) -> Option<Vec<String>> {
    let program = bash_program(shell)?;
    // Serialize cold starts, not PTY I/O. Only host configuration supplies keys.
    static CACHE: std::sync::LazyLock<tokio::sync::Mutex<HashMap<PathBuf, Vec<String>>>> =
        std::sync::LazyLock::new(Default::default);
    let mut cache = CACHE.lock().await;
    if let Some(names) = cache.get(&program) {
        return Some(names.clone());
    }
    let path = program.clone();
    let names = tokio::task::spawn_blocking(move || {
        if cfg!(windows) && !path.is_absolute() {
            // Never launch a probe relative to the working directory.
            return Some(crate::bash_commands::scan(&std::env::var_os("PATH")?));
        }
        crate::bash_commands::discover(&path).ok()
    })
    .await
    .ok()??;
    cache.insert(program, names.clone());
    Some(names)
}

pub(crate) fn sanitize_size(size: TerminalSize) -> Result<PtySize, String> {
    if size.cols < 2 || size.rows < 2 {
        return Err("Terminal dimensions must be at least 2 columns by 2 rows.".to_owned());
    }

    Ok(PtySize {
        cols: size.cols,
        rows: size.rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn shell_command(shell: &str) -> CommandBuilder {
    let (program, arguments) = parse_shell(shell);
    let mut command = CommandBuilder::new(program);
    command.args(arguments);
    command
}

fn parse_shell(shell: &str) -> (String, Vec<String>) {
    let shell = shell.trim();
    if shell.is_empty() {
        return (default_shell(), Vec::new());
    }

    if let Some(rest) = shell.strip_prefix('"') {
        if let Some((program, arguments)) = rest.split_once('"') {
            return (
                program.to_owned(),
                arguments.split_whitespace().map(str::to_owned).collect(),
            );
        }
    }

    let mut parts = shell.split_whitespace();
    let program = parts.next().unwrap_or_default().to_owned();
    (program, parts.map(str::to_owned).collect())
}

fn prompt_initializer(shell: &str) -> &'static str {
    let shell = if shell.trim().is_empty() {
        default_shell()
    } else {
        shell.to_owned()
    };
    let shell = shell.to_ascii_lowercase();
    if shell.contains("powershell") || shell.contains("pwsh") {
        "$global:__pnex_prompt_id = 0; function prompt { $code = if ($?) { 0 } else { 1 }; $cwd = (Get-Location).Path; $global:__pnex_prompt_id += 1; Write-Host -NoNewline (\"$([char]27)]7777;anchor=$($global:__pnex_prompt_id)$([char]7)$([char]27)]7777;exit=${code}$([char]7)$([char]27)]7777;cwd=${cwd}$([char]7)$([char]27)[8m$([char]0xE000)$($global:__pnex_prompt_id)$([char]0xE001)$([char]27)[28m\"); \"`n  \" }; cls\r\r"
    } else if shell.contains("cmd.exe") || shell.trim() == "cmd" {
        "cls\r"
    } else if is_bash(shell.as_str()) {
        "printf '\\033]0;Welcome to Pnex\\007'; __pnex_prompt_id=0; __pnex_prompt_context(){ __pnex_exit_code=\"$?\"; __pnex_cwd=\"$PWD\"; __pnex_prompt_id=$((__pnex_prompt_id + 1)); }; PROMPT_COMMAND=__pnex_prompt_context; PS1='\\[\\e]7777;anchor=${__pnex_prompt_id}\\a\\e]7777;exit=${__pnex_exit_code}\\a\\e]7777;cwd=${__pnex_cwd}\\a\\e[8m\\]\u{e000}${__pnex_prompt_id}\u{e001}\\[\\e[28m\\]\\n  '; if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then PS0=$'\\e]7777;exec=start\\a'\"${PS0-}\"; printf '\\033]7777;exec=enabled\\007'; fi; clear\r"
    } else {
        "__pnex_prompt_id=0; __pnex_prompt_context(){ __pnex_exit_code=\"$?\"; __pnex_cwd=\"$PWD\"; __pnex_prompt_id=$((__pnex_prompt_id + 1)); }; PROMPT_COMMAND=__pnex_prompt_context; PS1='\\[\\e]7777;anchor=${__pnex_prompt_id}\\a\\e]7777;exit=${__pnex_exit_code}\\a\\e]7777;cwd=${__pnex_cwd}\\a\\e[8m\\]\u{e000}${__pnex_prompt_id}\u{e001}\\[\\e[28m\\]\\n  '; clear\r"
    }
}

fn default_shell() -> String {
    #[cfg(target_os = "windows")]
    {
        "powershell.exe".to_owned()
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_owned())
    }
}

pub(crate) fn resolve_start_directory(start_directory: &str, home_directory: &Path) -> PathBuf {
    let start_directory = start_directory.trim();
    if start_directory.is_empty() || start_directory == "~" {
        return home_directory.to_owned();
    }

    let expanded = start_directory
        .strip_prefix("~/")
        .or_else(|| start_directory.strip_prefix("~\\"))
        .map(|suffix| home_directory.join(suffix))
        .unwrap_or_else(|| PathBuf::from(start_directory));

    match fs::metadata(&expanded) {
        Ok(metadata) if metadata.is_dir() => expanded,
        _ => home_directory.to_owned(),
    }
}

fn display_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn lock_error<T>(_: std::sync::PoisonError<T>) -> String {
    "The terminal session registry is unavailable.".to_owned()
}

fn session_lock_error<T>(_: std::sync::PoisonError<T>) -> String {
    "The terminal session lock is unavailable.".to_owned()
}

#[cfg(test)]
mod tests {
    use super::{prompt_initializer, sanitize_size, TerminalSize};

    #[test]
    fn accepts_usable_terminal_dimensions() {
        let size = sanitize_size(TerminalSize { cols: 80, rows: 24 }).expect("valid size");

        assert_eq!(size.cols, 80);
        assert_eq!(size.rows, 24);
    }

    #[test]
    fn rejects_collapsed_terminal_dimensions() {
        assert!(sanitize_size(TerminalSize { cols: 1, rows: 24 }).is_err());
        assert!(sanitize_size(TerminalSize { cols: 80, rows: 1 }).is_err());
    }

    #[test]
    fn prompt_initializer_does_not_block_on_git_metadata() {
        let prompt = prompt_initializer("powershell.exe");

        assert!(prompt.contains("exit=${code}"));
        assert!(prompt.contains("cwd=${cwd}"));
        assert!(!prompt.contains("git "));
    }

    #[test]
    fn cmd_receives_only_valid_cmd_syntax() {
        assert_eq!(prompt_initializer("cmd.exe"), "cls\r");
    }

    #[test]
    fn only_bash_uses_heating() {
        assert!(super::is_bash("/bin/bash"));
        assert!(super::is_bash(
            r#""C:\Program Files\Git\bin\bash.exe" --login -i"#
        ));
        assert!(!super::is_bash("pwsh.exe"));
        assert!(!super::is_bash("my-bash-wrapper"));
        assert_eq!(super::bash_windows("pwsh.exe"), None);
        assert_eq!(super::bash_windows("bash -i"), Some(cfg!(windows)));
        assert_eq!(
            super::bash_program(r#""C:\Program Files\Git\bin\bash.exe" --login -i"#),
            Some(std::path::PathBuf::from(
                r"C:\Program Files\Git\bin\bash.exe"
            ))
        );
    }

    #[test]
    fn heats_a_real_bash_prompt_without_a_window_when_bash_is_installed() {
        check_detached_bash_shutdown(false);
    }

    #[test]
    fn drains_a_real_bash_terminal_when_stopped_during_output() {
        check_detached_bash_shutdown(true);
    }

    fn check_detached_bash_shutdown(busy: bool) {
        use super::{buffer_detached_output, HeatedOutput, TerminalProcess};
        use std::{
            sync::{mpsc, Arc, Mutex},
            time::{Duration, Instant},
        };

        let directory = tempfile::tempdir().expect("working directory");
        #[cfg(target_os = "windows")]
        let shell = {
            let config = crate::config::ConfigStore::load(directory.path().to_owned()).unwrap();
            let (exe, _) = super::parse_shell(&config.get().unwrap().shell);
            format!("\"{exe}\" --noprofile --norc -i")
        };
        #[cfg(not(target_os = "windows"))]
        let shell = if std::path::Path::new("/bin/bash").is_file() {
            "/bin/bash --noprofile --norc -i".to_owned()
        } else {
            return;
        };
        if !super::is_bash(&shell) {
            eprintln!("Bash is not installed; skipping PTY smoke test.");
            return;
        }

        let size = sanitize_size(TerminalSize { cols: 80, rows: 24 }).unwrap();
        let cleanup = super::TerminalCleanup::default();
        let (process, mut reader) =
            TerminalProcess::spawn(size, &shell, directory.path(), cleanup.clone())
                .expect("start detached Bash");
        let output = Arc::new(Mutex::new(HeatedOutput::<()>::Buffer(Vec::new())));
        let thread_output = output.clone();
        let weak_process = Arc::downgrade(&process);
        let (finished, reader_done) = mpsc::channel();
        std::thread::spawn(move || {
            buffer_detached_output(&mut *reader, &thread_output, &weak_process, &mut [0; 4096]);
            finished.send(()).unwrap();
        });

        let has_marker = |marker: &[u8]| match &*output.lock().unwrap() {
            HeatedOutput::Buffer(bytes) => {
                bytes.windows(marker.len()).any(|window| window == marker)
            }
            _ => panic!("Detached Bash stopped before the prompt"),
        };
        let wait_for_marker = |marker: &[u8]| {
            let deadline = Instant::now() + Duration::from_secs(8);
            while !has_marker(marker) {
                assert!(
                    Instant::now() < deadline,
                    "Detached Bash did not emit {:?}",
                    String::from_utf8_lossy(marker),
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        wait_for_marker(b"\x1b]7777;cwd=");
        if cfg!(target_os = "windows") || has_marker(b"\x1b]7777;exec=enabled") {
            wait_for_marker(b"\x1b]7777;exec=enabled");
            process
                .write(b"echo pnex-test\r")
                .expect("submit a command");
            wait_for_marker(b"\x1b]7777;exec=start");
        }

        if busy {
            process
                .write(b"while :; do printf '%080d\\n' 0; sleep 0.02; done\r")
                .expect("start continuous output");
            wait_for_marker(b"00000000000000000000000000000000");
            process.stop();
            assert!(
                cleanup.wait(Duration::from_secs(5)),
                "the cleanup worker stopped"
            );
            assert!(process.write(b"echo unexpected\r").is_err());
        }
        drop(process);
        reader_done
            .recv_timeout(Duration::from_secs(5))
            .expect("detached reader stops when its PTY closes");
        assert!(cleanup.wait(Duration::from_secs(5)));
    }

    #[test]
    fn shutdown_wait_is_bounded_if_cleanup_is_stalled() {
        use std::{sync::mpsc, time::Duration};

        let cleanup = super::TerminalCleanup::default();
        let (resume, paused) = mpsc::channel();
        cleanup.spawn(move || paused.recv().unwrap());
        assert!(!cleanup.wait(Duration::from_millis(20)));
        resume.send(()).unwrap();
        assert!(cleanup.wait(Duration::from_secs(2)));
    }

    #[test]
    fn prompt_initializer_reserves_the_line_after_the_hud() {
        let powershell = prompt_initializer("powershell.exe");
        assert!(powershell.contains("Write-Host -NoNewline (\"$([char]27)]7777;"));
        assert!(powershell.contains("anchor=$($global:__pnex_prompt_id)"));
        assert!(powershell.contains("$([char]0xE000)$($global:__pnex_prompt_id)$([char]0xE001)"));
        assert!(powershell.contains("; \"`n  \" };"));

        let bash = prompt_initializer("/bin/bash");
        assert!(bash.contains("printf '\\033]0;Welcome to Pnex\\007'"));
        assert!(bash.contains("__pnex_prompt_context(){ __pnex_exit_code=\"$?\";"));
        assert!(bash.contains("PROMPT_COMMAND=__pnex_prompt_context"));
        assert!(bash.contains("PS1='\\[\\e]7777;anchor=${__pnex_prompt_id}"));
        assert!(bash.contains("\u{e000}${__pnex_prompt_id}\u{e001}"));
        assert!(bash.contains("\\[\\e[28m\\]\\n  '"));
    }
}
