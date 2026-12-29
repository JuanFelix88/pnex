//! Blocking snapshot for a trusted Bash installation. No terminal or IPC dependencies.
use std::{collections::BTreeSet, env, ffi::OsStr, fs, io, path::Path};

/// Call off the input thread. Only basenames leave this module.
pub fn discover(bash: &Path) -> io::Result<Vec<String>> {
    #[cfg(windows)]
    {
        let mut probe = git_path_probe(bash);
        let output = probe.output()?;
        if !output.status.success() {
            return Err(io::Error::other("Git Bash PATH conversion failed"));
        }
        let path = String::from_utf8(output.stdout)
            .map_err(|_| io::Error::other("invalid Git Bash PATH encoding"))?;
        Ok(scan(OsStr::new(path.trim_end_matches(['\r', '\n']))))
    }
    #[cfg(not(windows))]
    {
        let _ = bash;
        Ok(scan(&env::var_os("PATH").unwrap_or_default()))
    }
}

#[cfg(windows)]
fn git_path_probe(bash: &Path) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    // Git's bin/bash launcher imports the Windows PATH and adds its toolchain.
    // Include the standard MSYS login directories even for usr/bin/bash.
    // No profiles, BASH_ENV, inherited functions, user input or PATH lookup.
    let mut cmd = std::process::Command::new(bash);
    cmd.creation_flags(0x08000000) // CREATE_NO_WINDOW
        .args(["--noprofile", "--norc", "-p", "-c"])
        .arg(
            r#"
            prefix=
            case "$MSYSTEM" in
              MINGW64|MINGW32|UCRT64|CLANG64|CLANGARM64) prefix="/${MSYSTEM,,}/bin:" ;;
            esac
            exec /usr/bin/cygpath -wp "${prefix}/usr/local/bin:/usr/bin:/bin:$PATH"
        "#,
        );
    cmd
}

/// Also accepts an injected native PATH (semicolon-separated on Windows).
pub fn scan(path: &OsStr) -> Vec<String> {
    let mut directories = BTreeSet::new();
    let mut names = BTreeSet::new();
    for dir in env::split_paths(path).filter(|d| d.is_absolute()) {
        let Ok(dir) = dir.canonicalize() else {
            continue;
        };
        let key = if cfg!(windows) {
            dir.to_string_lossy().to_lowercase()
        } else {
            dir.to_string_lossy().into_owned()
        };
        if !directories.insert(key) {
            continue;
        }
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name.contains(['\r', '\n']) || names.contains(&name) {
                continue;
            }
            if executable(&entry) {
                names.insert(name);
            }
        }
    }
    names.into_iter().collect()
}

#[cfg(windows)]
fn executable(entry: &fs::DirEntry) -> bool {
    use io::Read;
    let Ok(kind) = entry.file_type() else {
        return false;
    };
    let path = entry.path();
    if !(kind.is_file() || kind.is_symlink() && path.is_file()) {
        return false;
    }
    let ext = path
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    match ext.as_str() {
        // Bash can fall back to reading a script even when MSYS test -x fails.
        "exe" | "cmd" | "bat" | "com" | "sh" | "bash" => true,
        // Avoid opening thousands of libraries and data files in System32.
        "dll" | "sys" | "cpl" | "ocx" | "drv" | "mui" | "mof" | "nls" | "png" => false,
        _ => {
            let mut magic = [0; 2];
            fs::File::open(path)
                .and_then(|mut f| f.read_exact(&mut magic))
                .is_ok()
                // MZ alone also matches drivers, shared objects and backups.
                && (matches!(&magic, b"#!" | b":\n")
                    || (&magic == b"MZ" && matches!(ext.as_str(), "" | "bin" | "scr")))
        }
    }
}

#[cfg(unix)]
fn executable(entry: &fs::DirEntry) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(entry.path()).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::{path::PathBuf, time::Instant};

    #[test]
    fn native_paths_formats_and_refresh() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("with spaces");
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("folder.exe")).unwrap();
        for name in [
            "one.EXE", "a.cmd", "b.BAT", "c.com", "d.sh", "e.bash", "plain", "file.txt", "no.ps1",
        ] {
            fs::write(dir.join(name), "echo fixture").unwrap();
        }
        for (name, content) in [
            ("script", "#!/bin/sh"),
            ("tool.py", "#!/usr/bin/python"),
            ("bin", "MZ"),
            ("lib.dll", "MZ"),
            ("legacy", ":\n"),
        ] {
            fs::write(dir.join(name), content).unwrap();
        }
        let path = env::join_paths([dir.clone(), dir.join("missing"), dir.join("."), dir.clone()])
            .unwrap();
        assert_eq!(
            scan(&path),
            [
                "a.cmd", "b.BAT", "bin", "c.com", "d.sh", "e.bash", "legacy", "one.EXE", "script",
                "tool.py"
            ]
        );
        fs::remove_file(dir.join("a.cmd")).unwrap();
        assert!(!scan(&path).iter().any(|n| n == "a.cmd"));
    }

    #[test]
    fn git_bash_resolution_without_running_commands() {
        let Some(bash) = ["ProgramFiles", "LocalAppData"]
            .into_iter()
            .filter_map(env::var_os)
            .flat_map(|p| {
                [
                    PathBuf::from(&p).join("Git"),
                    PathBuf::from(p).join("Programs/Git"),
                ]
            })
            .map(|p| p.join("bin/bash.exe"))
            .find(|p| p.is_file())
        else {
            eprintln!("Git Bash not installed; skipping probe");
            return;
        };
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("Probe Space");
        fs::create_dir(&dir).unwrap();
        for name in [
            "zx1.EXE", "zx2.cmd", "zx3.bat", "zx4.com", "zx5.sh", "zx6.bash", "zx7.txt",
        ] {
            fs::write(dir.join(name), "echo fixture").unwrap();
        }
        fs::write(dir.join("zx8"), "#!/bin/bash\n").unwrap();
        let output = std::process::Command::new(&bash)
            .env("PATH", &dir)
            .args(["--noprofile", "--norc", "-p", "-c"])
            .arg(
                r#"
                for n in ZX1 zx1.exe ZX2.CMD zx3.bat zx4.com zx5.sh zx6.bash zx7.txt zx8; do
                    [[ $(type -t -- "$n") == file ]] || exit 1
                done
                for n in zx2 zx3 zx4 zx5 zx6 zx7; do
                    command -v -- "$n" && exit 2
                done
                [[ -x $(type -P zx8) && ! -x $(type -P zx7.txt) ]]
            "#,
            )
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        let output = git_path_probe(&bash).env("PATH", &dir).output().unwrap();
        let path = String::from_utf8(output.stdout).unwrap();
        let files = scan(OsStr::new(path.trim_end()));
        for name in [
            "zx1.EXE", "zx2.cmd", "zx3.bat", "zx4.com", "zx5.sh", "zx6.bash", "zx8", "ls.exe",
            "git.exe",
        ] {
            assert!(files.iter().any(|f| f == name), "{name}");
        }
        assert!(!files.iter().any(|f| f == "zx7.txt"));
        let start = Instant::now();
        let files = discover(&bash).unwrap();
        eprintln!("Git Bash: {} names in {:?}", files.len(), start.elapsed());
        assert!(files.iter().any(|f| f.eq_ignore_ascii_case("ls.exe")));
    }
}
