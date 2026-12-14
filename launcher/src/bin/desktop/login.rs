use anyhow::Result;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Login {
    #[default]
    Off,
    Tray,
    Vm,
}

impl Login {
    #[cfg(any(windows, target_os = "macos", test))]
    pub fn argument(self) -> &'static str {
        match self {
            Self::Off => "",
            Self::Tray => "--login",
            Self::Vm => "--login-vm",
        }
    }

    pub fn from_arg(arg: &str) -> Self {
        match arg {
            "--login" => Self::Tray,
            "--login-vm" => Self::Vm,
            _ => Self::Off,
        }
    }
}

#[cfg(windows)]
mod registration {
    use super::*;
    use std::io::ErrorKind;
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE},
    };
    const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const NAME: &str = "ViasnakeAgent";

    fn entry(login: Login) -> Result<String> {
        let s = format!(
            "\"{}\" {}",
            std::env::current_exe()?.display(),
            login.argument()
        );
        anyhow::ensure!(
            s.encode_utf16().count() < 260,
            "自動起動に登録するパスが長すぎます。"
        );
        Ok(s)
    }

    pub fn get() -> Result<Login> {
        let current: std::io::Result<String> = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(KEY, KEY_READ)
            .and_then(|k| k.get_value(NAME));
        let value = match current {
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Login::Off),
            other => other?,
        };
        for login in [Login::Tray, Login::Vm] {
            if value == entry(login)? {
                return Ok(login);
            }
        }
        anyhow::bail!("別の実行ファイルが自動起動に登録されています。")
    }

    pub fn set(login: Login) -> Result<()> {
        if get()? == login {
            return Ok(());
        }
        let (key, _) =
            RegKey::predef(HKEY_CURRENT_USER).create_subkey_with_flags(KEY, KEY_SET_VALUE)?;
        if login == Login::Off {
            key.delete_value(NAME)?;
        } else {
            key.set_value(NAME, &entry(login)?)?;
        }
        Ok(())
    }
}

#[cfg(any(target_os = "macos", test))]
fn plist(exe: &str, login: Login) -> String {
    let path = exe
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.viasnake.agent.launcher</string>
<key>ProgramArguments</key><array><string>{path}</string><string>{}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
"#,
        login.argument()
    )
}

#[cfg(target_os = "macos")]
mod registration {
    use super::*;
    use anyhow::Context;
    use std::{
        env, fs,
        io::{ErrorKind, Write},
        path::PathBuf,
    };

    fn file() -> Result<PathBuf> {
        let home = PathBuf::from(env::var_os("HOME").context("missing HOME")?);
        anyhow::ensure!(home.is_absolute(), "invalid HOME");
        Ok(home.join("Library/LaunchAgents/com.viasnake.agent.launcher.plist"))
    }

    fn entry(login: Login) -> Result<String> {
        Ok(plist(
            env::current_exe()?
                .to_str()
                .context("invalid executable path")?,
            login,
        ))
    }

    pub fn get() -> Result<Login> {
        let path = file()?;
        match path.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Login::Off),
            info => anyhow::ensure!(
                info?.is_file(),
                "自動起動の設定ファイルを確認してください。"
            ),
        }
        let value = fs::read_to_string(path)?;
        for login in [Login::Tray, Login::Vm] {
            if value == entry(login)? {
                return Ok(login);
            }
        }
        anyhow::bail!("別の実行ファイルが自動起動に登録されています。")
    }

    pub fn set(login: Login) -> Result<()> {
        if get()? == login {
            return Ok(());
        }
        let path = file()?;
        if login == Login::Off {
            fs::remove_file(path)?;
        } else {
            let parent = path.parent().unwrap();
            fs::create_dir_all(parent)?;
            let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
            tmp.write_all(entry(login)?.as_bytes())?;
            tmp.as_file().sync_all()?;
            tmp.persist(path)?;
        }
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod registration {
    use super::*;
    pub fn get() -> Result<Login> {
        Ok(Login::Off)
    }
    pub fn set(_: Login) -> Result<()> {
        anyhow::bail!("Windows または macOS が必要です。")
    }
}
pub use registration::{get, set};

#[test]
fn explicit_login_only() {
    assert_eq!(Login::from_arg("--start"), Login::Off);
    for mode in [Login::Tray, Login::Vm] {
        assert_eq!(Login::from_arg(mode.argument()), mode);
        let xml = plist("/A & B/<app>", mode);
        assert!(xml.contains("/A &amp; B/&lt;app&gt;"));
        assert!(xml.contains(mode.argument()));
        assert!(!xml.contains("KeepAlive"));
    }
}
