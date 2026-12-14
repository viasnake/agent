use anyhow::{Context, Result, ensure};
#[cfg(unix)]
use std::fs;
use std::{
    env, io,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;

pub fn arch() -> Result<&'static str> {
    if cfg!(windows) {
        ensure!(
            cfg!(target_arch = "x86_64")
                && !["PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432"]
                    .iter()
                    .any(|s| env::var(s).is_ok_and(|v| v.eq_ignore_ascii_case("ARM64"))),
            "Windows x86-64 required"
        );
        return Ok("x86_64");
    }
    ensure!(
        cfg!(target_os = "macos"),
        "supported hosts: Windows x86-64 and macOS"
    );
    let arm = cfg!(target_arch = "aarch64")
        || Command::new("/usr/sbin/sysctl")
            .args(["-n", "hw.optional.arm64"])
            .output()
            .is_ok_and(|v| v.stdout.starts_with(b"1"));
    Ok(if arm { "aarch64" } else { "x86_64" })
}

pub fn executable(name: &str) -> Result<PathBuf> {
    let mut paths: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect();
    if cfg!(windows) {
        if let Some(base) = env::var_os("ProgramFiles") {
            paths.push(PathBuf::from(base).join("qemu"));
        }
    } else {
        paths.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
    }
    paths
        .iter()
        .filter(|p| p.is_absolute())
        .map(|p| p.join(format!("{name}{}", env::consts::EXE_SUFFIX)))
        .find(|p| p.is_file())
        .with_context(|| format!("{name} not found. Check QEMU installation and PATH"))
}

pub fn command(path: &Path) -> Command {
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    cmd.stdin(std::process::Stdio::null());
    cmd
}

pub fn browse(url: &str) -> Result<()> {
    let mut cmd = if cfg!(windows) {
        let bin = PathBuf::from(env::var_os("SystemRoot").context("missing SystemRoot")?)
            .join("System32/rundll32.exe");
        let mut cmd = command(&bin);
        cmd.arg("url.dll,FileProtocolHandler");
        cmd
    } else {
        command(Path::new("/usr/bin/open"))
    };
    ensure!(cmd.arg(url).status()?.success(), "opening browser failed");
    Ok(())
}

#[cfg(unix)]
pub use std::os::unix::net::UnixStream;
#[cfg(windows)]
pub use uds_windows::UnixStream;

pub fn connect(dir: &Path) -> io::Result<UnixStream> {
    let path = dir.join("agent.sock");
    if path.as_os_str().len() < 100 {
        return UnixStream::connect(path);
    }
    // QEMU also uses a relative socket name for long profile paths. Only
    // the serialized VM worker changes cwd, and all host paths are absolute.
    static CWD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = CWD.lock().unwrap();
    let prev = env::current_dir()?;
    env::set_current_dir(dir)?;
    let result = UnixStream::connect("agent.sock");
    env::set_current_dir(prev)?;
    result
}

#[cfg(unix)]
pub fn reparse(_: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
pub fn is_socket(path: &Path) -> Result<bool> {
    use std::os::unix::fs::FileTypeExt;
    Ok(path.symlink_metadata()?.file_type().is_socket())
}

#[cfg(unix)]
pub fn protect(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    Ok(fs::set_permissions(
        path,
        fs::Permissions::from_mode(0o700),
    )?)
}

#[cfg(unix)]
pub fn alive(pid: i32) -> Result<bool> {
    // Signal 0 only checks process existence and permissions.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return Ok(true);
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        return Ok(false);
    }
    Err(err.into())
}

#[cfg(unix)]
pub fn detach(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    // Only async-signal-safe calls may run between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}
