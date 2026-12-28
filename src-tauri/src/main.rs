#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--web")) {
        if let Err(error) = pnex_lib::run_web() {
            eprintln!("pnex --web: {error}");
            std::process::exit(1);
        }
        return;
    }
    pnex_lib::run();
}
