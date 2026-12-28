use super::random_hex;
use crate::pty::{drain_output, TerminalCleanup, TerminalProcess};
use axum::body::Bytes;
use portable_pty::PtySize;
use std::{
    collections::{HashMap, VecDeque},
    future,
    io::Read,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, watch, Notify, Semaphore},
    time::{self, Instant},
};

const DETACHED_TTL: Duration = Duration::from_secs(300);
const OUTPUT_CAPACITY: usize = 1024 * 1024;
const OUTPUT_CHUNK: usize = 16 * 1024;

pub(super) enum Input {
    Write(Bytes),
    Resize(PtySize),
}

pub(super) enum ConnectError {
    Missing,
    Attached,
    Capacity,
    Start,
}

#[derive(Clone, Copy)]
pub(super) enum End {
    Exited,
    Expired,
    Shutdown,
}

pub(super) enum Output {
    Data(Bytes),
    Gap(u64),
    End(End),
}

#[derive(Default)]
struct OutputLog {
    bytes: VecDeque<u8>,
    end: u64,
}

impl OutputLog {
    fn start(&self) -> u64 {
        self.end - self.bytes.len() as u64
    }

    fn append(&mut self, bytes: &[u8]) {
        self.end += bytes.len() as u64;
        let retained = &bytes[bytes.len().saturating_sub(OUTPUT_CAPACITY)..];
        let discard = (self.bytes.len() + retained.len()).saturating_sub(OUTPUT_CAPACITY);
        self.bytes.drain(..discard);
        self.bytes.extend(retained);
    }

    fn read(&self, offset: u64, limit: u64) -> Option<Output> {
        if offset < self.start() {
            return Some(Output::Gap(self.start()));
        }
        let length = (self.end.min(limit).saturating_sub(offset)).min(OUTPUT_CHUNK as u64) as usize;
        if length == 0 {
            return None;
        }
        let index = (offset - self.start()) as usize;
        let (first, second) = self.bytes.as_slices();
        let mut data = Vec::with_capacity(length);
        if index < first.len() {
            let end = (index + length).min(first.len());
            data.extend_from_slice(&first[index..end]);
            data.extend_from_slice(&second[..length - data.len()]);
        } else {
            let start = index - first.len();
            data.extend_from_slice(&second[start..start + length]);
        }
        Some(Output::Data(data.into()))
    }
}

#[derive(Clone, Copy)]
enum Life {
    Attached,
    Detached(Instant),
    Ended(End),
}

impl Life {
    fn attach(&mut self, now: Instant) -> Result<(), ConnectError> {
        match *self {
            Self::Attached => Err(ConnectError::Attached),
            Self::Detached(deadline) if now < deadline => {
                *self = Self::Attached;
                Ok(())
            }
            _ => Err(ConnectError::Missing),
        }
    }

    fn detach(&mut self, now: Instant) {
        if matches!(self, Self::Attached) {
            *self = Self::Detached(now + DETACHED_TTL);
        }
    }

    fn expire(&mut self, now: Instant) -> bool {
        if matches!(*self, Self::Detached(deadline) if now >= deadline) {
            *self = Self::Ended(End::Expired);
            return true;
        }
        false
    }
}

struct SessionState {
    life: Life,
    output: OutputLog,
}

struct Session {
    state: Mutex<SessionState>,
    output_changed: watch::Sender<()>,
    attachment_changed: Notify,
    input: mpsc::Sender<Input>,
}

pub(super) struct Attachment {
    pub(super) id: String,
    session: Arc<Session>,
    changed: watch::Receiver<()>,
}

impl Attachment {
    fn new(id: String, session: Arc<Session>) -> Self {
        let changed = session.output_changed.subscribe();
        Self {
            id,
            session,
            changed,
        }
    }

    pub(super) fn replay_range(&self, offset: u64) -> Option<(u64, u64)> {
        let state = self.session.state.lock().unwrap();
        (offset <= state.output.end).then(|| (offset.max(state.output.start()), state.output.end))
    }

    pub(super) fn input(&self, input: Input) -> bool {
        self.session.input.try_send(input).is_ok()
    }

    pub(super) async fn read(&mut self, offset: u64, limit: u64) -> Output {
        loop {
            {
                let state = self.session.state.lock().unwrap();
                if let Life::Ended(End::Shutdown) = state.life {
                    return Output::End(End::Shutdown);
                }
                if let Some(output) = state.output.read(offset, limit) {
                    return output;
                }
                if let Life::Ended(reason) = state.life {
                    return Output::End(reason);
                }
            }
            // watch remembers changes between checking the log and going to sleep.
            let _ = self.changed.changed().await;
        }
    }
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.session
            .state
            .lock()
            .unwrap()
            .life
            .detach(Instant::now());
        self.session.attachment_changed.notify_one();
    }
}

pub(super) struct Sessions {
    entries: Mutex<HashMap<String, Arc<Session>>>,
    pub(super) slots: Arc<Semaphore>,
}

impl Sessions {
    pub(super) fn new(limit: u32) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(limit as usize)),
        }
    }

    pub(super) fn attach(&self, id: String) -> Result<Attachment, ConnectError> {
        let session = self
            .entries
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or(ConnectError::Missing)?;
        session.state.lock().unwrap().life.attach(Instant::now())?;
        session.attachment_changed.notify_one();
        Ok(Attachment::new(id, session))
    }

    pub(super) async fn start(
        self: &Arc<Self>,
        size: PtySize,
        shell: Arc<str>,
        directory: Arc<PathBuf>,
        cleanup: TerminalCleanup,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<Attachment, ConnectError> {
        let slot = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| ConnectError::Capacity)?;
        let id = random_hex::<16>().map_err(|_| ConnectError::Start)?;
        let started = tokio::task::spawn_blocking(move || {
            TerminalProcess::spawn(size, &shell, &directory, cleanup)
        })
        .await;
        let Ok(Ok((process, mut reader))) = started else {
            return Err(ConnectError::Start);
        };
        let terminal = WebTerminal(process.clone());
        let (output_tx, mut output) = mpsc::channel(16);
        #[cfg(target_os = "windows")]
        let mut conpty_start = Some(Arc::downgrade(&process));
        std::thread::spawn(move || {
            let mut buffer = [0; OUTPUT_CHUNK];
            loop {
                #[cfg(target_os = "windows")]
                let result = match conpty_start.take() {
                    Some(process) => {
                        crate::pty::read_conpty_start(&mut *reader, &process, &mut buffer)
                    }
                    None => reader.read(&mut buffer),
                };
                #[cfg(not(target_os = "windows"))]
                let result = reader.read(&mut buffer);
                let count = match result {
                    Ok(0) => return,
                    Ok(count) => count,
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => return,
                };
                if output_tx
                    .blocking_send(Bytes::copy_from_slice(&buffer[..count]))
                    .is_err()
                {
                    // Closing ConPTY may block until its output is drained.
                    drain_output(&mut *reader);
                    return;
                }
            }
        });
        let (input, mut input_rx) = mpsc::channel(32);
        std::thread::spawn(move || {
            while let Some(message) = input_rx.blocking_recv() {
                let result = match message {
                    Input::Write(bytes) => process.write(&bytes),
                    Input::Resize(size) => process.resize(size),
                };
                if result.is_err() {
                    break;
                }
            }
        });
        let session = Arc::new(Session {
            state: Mutex::new(SessionState {
                life: Life::Attached,
                output: OutputLog::default(),
            }),
            output_changed: watch::channel(()).0,
            attachment_changed: Notify::new(),
            input,
        });
        let attachment = Attachment::new(id.clone(), session.clone());
        let registry = self.clone();
        {
            use std::collections::hash_map::Entry;
            let mut entries = registry.entries.lock().unwrap();
            let Entry::Vacant(entry) = entries.entry(id.clone()) else {
                return Err(ConnectError::Start);
            };
            entry.insert(session.clone());
        }
        tokio::spawn(async move {
            let status_interval = Duration::from_secs(1);
            let mut child_status =
                time::interval_at(Instant::now() + status_interval, status_interval);
            let mut draining = false;
            let reason = loop {
                if *shutdown.borrow_and_update() {
                    break End::Shutdown;
                }
                let deadline = {
                    let mut state = session.state.lock().unwrap();
                    if state.life.expire(Instant::now()) {
                        break End::Expired;
                    }
                    match state.life {
                        Life::Detached(deadline) => Some(deadline),
                        _ => None,
                    }
                };
                tokio::select! {
                    changed = shutdown.changed() => {
                        if changed.is_err() { break End::Shutdown; }
                    },
                    _ = session.attachment_changed.notified() => (),
                    _ = async {
                        match deadline {
                            Some(deadline) => time::sleep_until(deadline).await,
                            None => future::pending().await,
                        }
                    } => (),
                    _ = child_status.tick(), if !draining => {
                        if terminal.0.has_exited() {
                            // ConPTY keeps its output pipe open until the master is closed.
                            // Keep consuming output until that close yields EOF.
                            draining = true;
                            terminal.0.stop();
                        }
                    }
                    bytes = output.recv() => {
                        let Some(bytes) = bytes else { break End::Exited };
                        session.state.lock().unwrap().output.append(&bytes);
                        session.output_changed.send_replace(());
                    }
                }
            };
            session.state.lock().unwrap().life = Life::Ended(reason);
            session.output_changed.send_replace(());
            registry.entries.lock().unwrap().remove(&id);
            drop(output);
            drop(terminal);
            drop(slot);
        });
        Ok(attachment)
    }
}

struct WebTerminal(Arc<TerminalProcess>);

impl Drop for WebTerminal {
    fn drop(&mut self) {
        self.0.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reattachment_cancels_only_the_current_detachment() {
        let now = Instant::now();
        let mut life = Life::Attached;
        assert!(matches!(life.attach(now), Err(ConnectError::Attached)));
        life.detach(now);
        assert!(life.attach(now + Duration::from_secs(299)).is_ok());
        assert!(!life.expire(now + DETACHED_TTL));
        let second = now + Duration::from_secs(350);
        life.detach(second);
        assert!(!life.expire(second + Duration::from_secs(299)));
        assert!(matches!(
            life.attach(second + DETACHED_TTL),
            Err(ConnectError::Missing)
        ));
        assert!(life.expire(second + DETACHED_TTL));
        life.detach(second + DETACHED_TTL);
        assert!(matches!(life, Life::Ended(End::Expired)));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn conpty_starts_without_a_client_reply_and_ends_when_the_shell_exits() {
        let sessions = Arc::new(Sessions::new(1));
        let directory = tempfile::tempdir().unwrap();
        let cleanup = TerminalCleanup::default();
        let (shutdown, signal) = watch::channel(false);
        let mut terminal = sessions
            .start(
                PtySize {
                    cols: 80,
                    rows: 24,
                    pixel_width: 0,
                    pixel_height: 0,
                },
                "cmd.exe /d".into(),
                Arc::new(directory.path().to_path_buf()),
                cleanup.clone(),
                signal,
            )
            .await
            .ok()
            .expect("start ConPTY");
        let result = time::timeout(Duration::from_secs(8), async {
            let Output::Data(bytes) = terminal.read(0, u64::MAX).await else {
                return false;
            };
            if bytes.starts_with(b"\x1b[6n")
                || !terminal.input(Input::Write(Bytes::from_static(b"exit\r")))
            {
                return false;
            }
            let mut offset = bytes.len() as u64;
            loop {
                match terminal.read(offset, u64::MAX).await {
                    Output::Data(bytes) => offset += bytes.len() as u64,
                    Output::End(End::Exited) => return true,
                    _ => return false,
                }
            }
        })
        .await;
        let _ = shutdown.send(true);
        drop(terminal);
        let _ = time::timeout(Duration::from_secs(5), sessions.slots.acquire()).await;
        cleanup.wait(Duration::from_secs(5));
        assert!(matches!(result, Ok(true)));
    }

    #[test]
    fn output_log_preserves_order_across_wrap_and_reports_missing_bytes() {
        let mut log = OutputLog::default();
        log.append(&vec![b'a'; OUTPUT_CAPACITY - 1]);
        log.append(b"bcd");
        assert_eq!(log.end, OUTPUT_CAPACITY as u64 + 2);
        assert!(matches!(log.read(0, u64::MAX), Some(Output::Gap(2))));
        let offset = log.end - 4;
        assert!(
            matches!(log.read(offset, log.end - 1), Some(Output::Data(bytes)) if bytes == b"abc"[..])
        );
        assert!(
            matches!(log.read(offset, u64::MAX), Some(Output::Data(bytes)) if bytes == b"abcd"[..])
        );
        assert!(log.read(log.end, u64::MAX).is_none());
    }
}
