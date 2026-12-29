//! Use Microsoft's redistributable ConPTY: older inbox hosts consume OSC
//! 10/11 instead of forwarding the queries and replies to/from xterm.js.
use conpty_bin_vendored as runtime;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::Path,
    sync::OnceLock,
};
use windows::{
    core::{w, HSTRING},
    Win32::System::LibraryLoader::{
        GetModuleHandleW, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    },
};

pub(super) fn initialize() -> Result<(), String> {
    // portable-pty resolves conpty.dll by basename once, on the first openpty.
    // Keep the verified pair read-locked for this process, including later tabs.
    static HOST: OnceLock<Result<[File; 2], String>> = OnceLock::new();
    HOST.get_or_init(|| load().map_err(|e| format!("Could not initialize ConPTY: {e}")))
        .as_ref()
        .map(|_| ())
        .map_err(Clone::clone)
}

fn load() -> io::Result<[File; 2]> {
    let directory = dirs::data_local_dir()
        .ok_or_else(|| io::Error::other("Local AppData is unavailable"))?
        .join("pnex")
        .join("conpty")
        .join(runtime::VERSION)
        .join(std::env::consts::ARCH);
    fs::create_dir_all(&directory)?;
    install(
        &directory,
        "LICENSE.txt",
        runtime::MICROSOFT_LICENSE.as_bytes(),
    )?;
    let host = install(&directory, "OpenConsole.exe", runtime::OPENCONSOLE_EXE)?;
    let dll = install(&directory, "conpty.dll", runtime::CONPTY_DLL)?;
    let path = HSTRING::from(directory.join("conpty.dll").as_os_str());

    // SAFETY: absolute path to the verified embedded DLL. Its dependencies
    // resolve only from System32. Retain the load reference for process life.
    unsafe {
        let module = LoadLibraryExW(&path, None, LOAD_LIBRARY_SEARCH_SYSTEM32)?;
        if GetModuleHandleW(w!("conpty.dll"))? != module {
            return Err(io::Error::other("A different ConPTY is already loaded"));
        }
    }
    Ok([dll, host])
}

fn install(directory: &Path, name: &str, bytes: &[u8]) -> io::Result<File> {
    let path = directory.join(name);
    // Publish complete files atomically even when two Pnex instances start together.
    if !path.try_exists()? {
        let mut temp = tempfile::NamedTempFile::new_in(directory)?;
        temp.write_all(bytes)?;
        if let Err(e) = temp.into_temp_path().persist_noclobber(&path) {
            if !path.try_exists()? {
                return Err(e.error);
            }
        }
    }
    let mut file = File::options()
        .read(true)
        .share_mode(1 /* FILE_SHARE_READ */)
        .open(&path)?;
    let mut actual = Vec::with_capacity(bytes.len());
    Read::by_ref(&mut file)
        .take(bytes.len() as u64 + 1)
        .read_to_end(&mut actual)?;
    if actual != bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "Unexpected file contents; remove {} and restart Pnex",
                path.display()
            ),
        ));
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::{read_conpty_start, TerminalCleanup, TerminalProcess};
    use std::{sync::Arc, time::Duration};

    #[test]
    fn rejects_modified_runtime_before_loading() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("host"), b"other").unwrap();
        let error = install(dir.path(), "host", b"expected").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn forwards_color_queries_and_replies_through_the_windows_pty() {
        let dir = tempfile::tempdir().unwrap();
        // Node is also the frontend build prerequisite. Run it inside cmd so
        // the normal prompt initializer goes to the shell, not the probe.
        fs::write(
            dir.path().join("colors.cjs"),
            r#"process.stdin.setRawMode(true);
let received = "";
process.stdin.on("data", data => {
  received += data;
  if (received.includes("\x1b]10;rgb:2424/2929/2e2e\x1b\\") &&
      received.includes("\x1b]11;rgb:ffff/ffff/ffff\x1b\\")) {
    console.log("COLORS_OK");
    process.exit(0);
  }
});
process.stdout.write("\x1b]10;?\x07\x1b]11;?\x07");
setTimeout(() => process.exit(1), 4000);"#,
        )
        .unwrap();
        let cleanup = TerminalCleanup::default();
        let (process, mut reader) = TerminalProcess::spawn(
            portable_pty::PtySize::default(),
            "cmd.exe /d /q",
            dir.path(),
            cleanup.clone(),
        )
        .unwrap();
        let weak = Arc::downgrade(&process);
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            let mut result = read_conpty_start(&mut *reader, &weak, &mut buf);
            while let Ok(n) = result {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
                result = reader.read(&mut buf);
            }
        });
        process.write(b"node colors.cjs\r").unwrap();
        let mut output = Vec::new();
        let mut wait_for = |marker: &[u8]| {
            while !output.windows(marker.len()).any(|part| part == marker) {
                let bytes = rx.recv_timeout(Duration::from_secs(6)).unwrap_or_else(|_| {
                    panic!(
                        "Missing {marker:?} in {:?}",
                        String::from_utf8_lossy(&output)
                    )
                });
                output.extend(bytes);
            }
        };
        wait_for(b"\x1b]10;?\x07");
        wait_for(b"\x1b]11;?\x07");
        process
            .write(b"\x1b]10;rgb:2424/2929/2e2e\x1b\\\x1b]11;rgb:ffff/ffff/ffff\x1b\\")
            .unwrap();
        wait_for(b"COLORS_OK");
        process.stop();
        assert!(cleanup.wait(Duration::from_secs(5)));
    }
}
