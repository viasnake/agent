use crate::{Config, Launcher, control, host, storage};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    fs,
    io::Write,
    net::TcpListener,
    path::{Path, PathBuf},
};

pub(crate) fn pick_port(http: u16) -> Result<u16> {
    // The forward is fixed for the lifetime of this QEMU process.
    for candidate in [2222, 0, 0] {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", candidate)) {
            let port = listener.local_addr()?.port();
            if port != http {
                return Ok(port);
            }
        }
    }
    anyhow::bail!("SSH 用のローカルポートを確保できません。")
}

pub(crate) fn port(dir: &Path) -> Result<u16> {
    let file = dir.join("editor.json");
    ensure!(storage::regular(&file)? <= 64, "invalid editor endpoint");
    let (pid, port): (u32, u16) = serde_json::from_slice(&fs::read(file)?)?;
    let marker = dir.join("launch.pid");
    ensure!(
        storage::regular(&marker)? <= 32
            && fs::read_to_string(marker)?.trim() == pid.to_string()
            && pid > 1
            && port >= 1024,
        "stale editor endpoint"
    );
    Ok(port)
}

pub(crate) fn key(public: &str) -> Result<[u8; 68]> {
    let encoded: [u8; 68] = public
        .as_bytes()
        .try_into()
        .context("SSH 公開鍵の長さが不正です。")?;
    let bytes = STANDARD.decode(encoded)?;
    ensure!(
        bytes.len() == 51 && bytes.starts_with(b"\0\0\0\x0bssh-ed25519\0\0\0\x20"),
        "SSH 公開鍵の形式が不正です。"
    );
    Ok(encoded)
}

fn openssh(name: &str) -> Result<PathBuf> {
    #[cfg(windows)]
    let bin = PathBuf::from(std::env::var_os("SystemRoot").context("missing SystemRoot")?)
        .join("System32/OpenSSH")
        .join(format!("{name}.exe"));
    #[cfg(not(windows))]
    let bin = Path::new("/usr/bin").join(name);
    ensure!(
        bin.is_absolute() && bin.is_file(),
        "OpenSSH クライアントが見つかりません。"
    );
    Ok(bin)
}

fn identity(root: &Path) -> Result<[u8; 68]> {
    let private = root.join("identity");
    let tool = openssh("ssh-keygen")?;
    if storage::absent(&private)? {
        let output = host::command(&tool)
            .args(["-q", "-t", "ed25519", "-C", "agent-editor", "-N", "", "-f"])
            .arg(&private)
            .output()?;
        ensure!(
            output.status.success(),
            "VS Code 用の SSH 鍵を作成できません。"
        );
    }
    ensure!(
        storage::regular(&private)? <= 4096,
        "invalid editor identity"
    );
    let output = host::command(&tool)
        .args(["-y", "-P", "", "-f"])
        .arg(&private)
        .output()?;
    ensure!(
        output.status.success(),
        "VS Code 用の SSH 鍵を読み取れません。"
    );
    let mut fields = std::str::from_utf8(&output.stdout)?.split_whitespace();
    ensure!(
        fields.next() == Some("ssh-ed25519"),
        "Expected an Ed25519 editor key"
    );
    key(fields.next().unwrap_or_default())
}

fn ssh_path(path: &Path) -> Result<String> {
    let name = path
        .to_str()
        .context("SSH 設定のパスを確認してください。")?
        .replace('\\', "/");
    ensure!(
        path.is_absolute()
            && !name.contains(['"', '$', '%'])
            && !name.chars().any(char::is_control),
        "SSH 設定に使用できないパスです。"
    );
    Ok(name)
}

fn replace(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    file.write_all(bytes)?;
    file.persist(path)?;
    Ok(())
}

fn profile(root: &Path, alias: &str, port: u16, public: &str) -> Result<()> {
    key(public)?;
    let known = root.join("known_hosts");
    let config = root.join("config");
    replace(&known, format!("{alias} ssh-ed25519 {public}\n").as_bytes())?;
    let ssh = format!(
        r#"Host {alias}
    HostName 127.0.0.1
    Port {port}
    User agent-editor
    HostKeyAlias {alias}
    HostKeyAlgorithms ssh-ed25519
    IdentityFile "{}"
    IdentitiesOnly yes
    IdentityAgent none
    ForwardAgent no
    UserKnownHostsFile "{}"
    GlobalKnownHostsFile none
    StrictHostKeyChecking yes
    UpdateHostKeys no
    BatchMode yes
    ConnectTimeout 6
    ConnectionAttempts 2
"#,
        ssh_path(&root.join("identity"))?,
        ssh_path(&known)?
    );
    replace(&config, ssh.as_bytes())?;

    // Use a separate VS Code profile. Never rewrite the owner's SSH or Code settings.
    let user = root.join("code/User");
    fs::create_dir_all(&user)?;
    let settings = user.join("settings.json");
    if storage::absent(&settings)? {
        storage::save(
            &settings,
            &serde_json::json!({
                "remote.SSH.configFile": config,
                "remote.SSH.path": openssh("ssh")?,
                "remote.SSH.remotePlatform": {(alias): "linux"},
                "remote.SSH.useExecServer": false,
                "remote.SSH.serverPickPortsFromRange": {(alias): "3940-3999"}
            }),
        )?;
    }
    Ok(())
}

fn code_path() -> Result<PathBuf> {
    let windows = [
        ("LOCALAPPDATA", "Programs/Microsoft VS Code/Code.exe"),
        ("ProgramFiles", "Microsoft VS Code/Code.exe"),
    ];
    let code = if cfg!(windows) {
        windows
            .into_iter()
            .filter_map(|(base, path)| {
                std::env::var_os(base).map(|base| PathBuf::from(base).join(path))
            })
            .find(|exe| exe.is_absolute() && exe.is_file())
    } else {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        [Some(PathBuf::from("/")), home]
            .into_iter()
            .flatten()
            .map(|base| base.join("Applications/Visual Studio Code.app/Contents/MacOS/Electron"))
            .find(|exe| exe.is_absolute() && exe.is_file())
    };
    code.context("VS Code が見つかりません。VS Code と Remote - SSH をインストールしてください。")
}

// The installed controller includes setup and service logs on failure. Only
// translate complete markers, and never attach the guest output to the UI error.
fn preparation_error(error: anyhow::Error) -> anyhow::Error {
    let details = error.to_string();
    let stage = match details
        .lines()
        .find_map(|line| line.strip_prefix("agent-editor:"))
    {
        Some("service") => "VM のサービス状態の確認",
        Some("tools") => "SSH 関連コマンドの確認",
        Some("work") => "作業ユーザーと通信制限の確認",
        Some("account") => "接続用アカウントの準備",
        Some("keys") => "SSH 鍵の準備",
        Some("sudoers") => "作業ユーザーへの切り替え設定",
        Some("config") => "SSH サーバーの設定確認",
        Some("install") => "接続設定の配置",
        Some("start") => "SSH サービスの起動",
        Some("host-key") => "SSH ホスト鍵の取得",
        _ => {
            return anyhow::anyhow!(
                "Remote SSH を準備できません。「仮想マシン」のログを確認してください。"
            );
        }
    };
    anyhow::anyhow!("Remote SSH を準備できません。{stage}に失敗しました。")
}

impl Launcher {
    pub fn open_workspace(&self, config: &Config, id: uuid::Uuid) -> Result<()> {
        let code = code_path()?;
        self.check_guest(config, true)?;
        let dir = self.dir();
        let port = port(&dir).context("「仮想マシン」で再起動すると Remote SSH を使えます。")?;
        ensure!(port != config.resources.port, "invalid editor port");
        let root = self.home.join(format!("editor-{}", config.id));
        fs::create_dir_all(&root)?;
        storage::directory(&root)?;
        host::protect(&root)?;
        let public = identity(&root)?;
        let host_key = control::request(&dir, config, control::Command::Editor(public))
            .map_err(preparation_error)?;
        let alias = format!("agent-{}", config.id);
        profile(&root, &alias, port, &host_key)?;
        let folder = format!("/srv/agent-data/work/conversations/{id}");
        verify_workspace(&root, &alias, &folder)?;
        let mut child = editor_command(&code, &root, &alias, &folder)
            .spawn()
            .context("VS Code を開けません。")?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

fn verify_workspace(root: &Path, alias: &str, folder: &str) -> Result<()> {
    use std::{
        process::Stdio,
        time::{Duration, Instant},
    };

    // A missing forced command must not count as a successful connection.
    let check = format!("test \"$(id -un)\" = agent-work && cd {folder} && test -w . && pwd -P");
    let mut child = host::command(&openssh("ssh")?)
        .args(["-T", "-F"])
        .arg(root.join("config"))
        .arg(alias)
        .arg(check)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(20);
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("SSH の接続確認がタイムアウトしました。");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let result = child.wait_with_output()?;
    ensure!(
        result.status.success() && std::str::from_utf8(&result.stdout)?.trim() == folder,
        "SSH で作業フォルダーに接続できません。仮想マシンのログを確認してください。"
    );
    Ok(())
}

fn editor_command(code: &Path, root: &Path, alias: &str, folder: &str) -> std::process::Command {
    let mut cmd = host::command(code);
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    if let Some(home) = std::env::var_os(home) {
        let extensions = PathBuf::from(home).join(".vscode/extensions");
        if extensions.is_absolute() && extensions.is_dir() {
            cmd.arg("--extensions-dir").arg(extensions);
        }
    }
    cmd.arg("--user-data-dir")
        .arg(root.join("code"))
        .arg("--new-window")
        .arg("--folder-uri")
        .arg(format!("vscode-remote://ssh-remote+{alias}{folder}"));
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preparation_error_only_displays_known_stages() {
        let error = preparation_error(anyhow::anyhow!(
            "guest operation failed (hot)\nsecret\nagent-editor:config\nsecret"
        ));
        assert!(error.to_string().contains("SSH サーバーの設定確認"));
        assert!(!format!("{error:#}").contains("secret"));
        let fallback = preparation_error(anyhow::anyhow!("connection failed")).to_string();
        for line in [
            "agent-editor:config secret",
            "agent-editor:secret",
            "secret agent-editor:config",
        ] {
            let error = preparation_error(anyhow::anyhow!("{line}"));
            assert_eq!(format!("{error:#}"), fallback);
        }
    }

    #[test]
    fn endpoint_is_private_to_one_boot_and_never_uses_http() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path();
        assert!(port(path).is_err());
        let chosen = pick_port(2222)?;
        assert_ne!(chosen, 2222);
        storage::save(&path.join("editor.json"), &(123, chosen))?;
        fs::write(path.join("launch.pid"), "124")?;
        assert!(port(path).is_err());
        fs::write(path.join("launch.pid"), "123")?;
        assert_eq!(port(path)?, chosen);
        Ok(())
    }

    #[test]
    fn remote_ssh_uses_the_vm_key_and_an_exact_session_folder() -> Result<()> {
        let root = tempfile::Builder::new().prefix("Editor test ").tempdir()?;
        let root = root.path();
        host::protect(root)?;
        let auth = identity(root)?;
        assert_eq!(identity(root)?, auth);
        let server = tempfile::tempdir()?;
        host::protect(server.path())?;
        let public = identity(server.path())?;
        let public = std::str::from_utf8(&public)?;
        assert!(key(&"a".repeat(68)).is_err());
        assert!(key(&format!("{public}\nOther")).is_err());
        let alias = "agent-0123456789abcdef0123456789abcdef";
        profile(root, alias, 2222, public)?;
        let config = root.join("config");
        let settings: serde_json::Value =
            serde_json::from_slice(&fs::read(root.join("code/User/settings.json"))?)?;
        assert_eq!(settings["remote.SSH.configFile"], serde_json::json!(config));
        assert_eq!(settings["remote.SSH.remotePlatform"][alias], "linux");
        assert_eq!(
            settings["remote.SSH.serverPickPortsFromRange"][alias],
            "3940-3999"
        );
        assert_eq!(
            fs::read_to_string(root.join("known_hosts"))?,
            format!("{alias} ssh-ed25519 {public}\n")
        );
        let output = host::command(&openssh("ssh")?)
            .args(["-G", "-F"])
            .arg(config)
            .arg(alias)
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let actual = String::from_utf8(output.stdout)?;
        for setting in [
            "hostname 127.0.0.1",
            "user agent-editor",
            "port 2222",
            "hostkeyalias agent-0123456789abcdef0123456789abcdef",
            "identitiesonly yes",
        ] {
            assert!(actual.lines().any(|l| l == setting), "{setting}");
        }
        assert!(
            actual.contains("stricthostkeychecking true")
                || actual.contains("stricthostkeychecking yes")
        );
        let id = uuid::Uuid::new_v4();
        let path = format!("/srv/agent-data/work/conversations/{id}");
        let command = editor_command(Path::new("code"), root, alias, &path);
        let args = command.get_args().collect::<Vec<_>>();
        assert_eq!(args[args.len() - 2], "--folder-uri");
        assert_eq!(
            args.last().unwrap().to_str().unwrap(),
            format!("vscode-remote://ssh-remote+{alias}{path}")
        );
        Ok(())
    }
}
