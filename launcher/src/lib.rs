mod control;
mod host;
mod image;
mod machine;
mod seed;
mod storage;

use anyhow::{Context, Result, bail, ensure};
use machine::Qemu;
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
};

pub use storage::{Backup, Config, Resources};
pub const REVISION: &str = env!("AGENT_REVISION");
const APP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/agent.tar.gz"));

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Doctor,
    Init(Resources),
    Start,
    Restart,
    Status,
    Logs,
    Stop,
    Update {
        hot: bool,
    },
    Backup,
    DeleteBackup(Backup),
    Restore(String),
    Resize {
        cpus: u16,
        memory: u32,
        port: Option<u16>,
    },
    Destroy,
}

#[derive(Debug, Clone)]
pub struct Overview {
    pub config: Option<Config>,
    pub running: bool,
    pub backups: Vec<Backup>,
    pub invalid_backups: usize,
    pub disk_bytes: u64,
}

pub struct Launcher {
    home: PathBuf,
    arch: &'static str,
    _lock: File,
}

pub fn data_dir() -> Result<PathBuf> {
    let base = if cfg!(windows) {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").context("missing LOCALAPPDATA")?)
    } else {
        PathBuf::from(std::env::var_os("HOME").context("missing HOME")?)
            .join("Library/Application Support")
    };
    ensure!(base.is_absolute(), "missing absolute user data directory");
    Ok(base.join("ViasnakeAgent"))
}

pub fn vm_running() -> Result<bool> {
    machine::running(&data_dir()?.join("vm"))
}

impl Launcher {
    pub fn check_guest(&self, config: &Config, verify_peer: bool) -> Result<()> {
        ensure!(
            self.config()?.as_ref() == Some(config) && machine::running(&self.dir())?,
            "VM の状態が変わりました。再接続してください。"
        );
        if verify_peer {
            control::request(&self.dir(), config, control::Command::Status)
                .context("VM への接続を確認できませんでした。")?;
        }
        Ok(())
    }

    pub fn open_diagnostics(&self) -> Result<()> {
        let config = self.config()?.context("VM が作成されていません。")?;
        self.check_guest(&config, true)?;
        ensure!(machine::web(&config), "診断ページに接続できません。");
        host::browse(&config.url()).context("ブラウザーを開けません。")
    }

    pub fn open() -> Result<Self> {
        Self::at(host::arch()?, data_dir()?)
    }

    fn at(arch: &'static str, home: PathBuf) -> Result<Self> {
        fs::create_dir_all(&home)?;
        storage::directory(&home)?;
        host::protect(&home)?;
        let lock = storage::lock(&home.join("agent.lock"))
            .context("VM operation in progress or lock unavailable")?;
        Ok(Self {
            home,
            arch,
            _lock: lock,
        })
    }

    fn dir(&self) -> PathBuf {
        self.home.join("vm")
    }

    fn config(&self) -> Result<Option<Config>> {
        let dir = self.dir();
        if storage::absent(&dir)? {
            return Ok(None);
        }
        Ok(Some(storage::read_vm(&dir, self.arch)?))
    }

    pub fn overview(&self) -> Result<Overview> {
        let config = self.config()?;
        let running = config.is_some() && machine::running(&self.dir())?;
        let mut backups = Vec::new();
        let mut invalid_backups = 0;
        for entry in fs::read_dir(&self.home)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if storage::backup_name(&name) && entry.file_type()?.is_dir() {
                match Backup::inspect(&self.home, &name, self.arch) {
                    Ok(info) => backups.push(info),
                    Err(_) => invalid_backups += 1,
                }
            }
        }
        backups.sort_unstable_by(|a, b| b.name.cmp(&a.name));
        let mut disk_bytes = 0;
        if config.is_some() {
            for name in ["system.qcow2", "data.qcow2"] {
                disk_bytes += fs::metadata(self.dir().join(name))?.len();
            }
        }
        Ok(Overview {
            config,
            running,
            backups,
            invalid_backups,
            disk_bytes,
        })
    }

    pub fn run(&self, action: Action, open: bool, report: &dyn Fn(&str)) -> Result<()> {
        let dir = self.dir();
        match &action {
            Action::Doctor => {
                let qemu = Qemu::find(self.arch)?;
                report(&format!(
                    "QEMU {} ({}, {})\nStorage {}",
                    qemu.bin.display(),
                    self.arch,
                    qemu.accel,
                    self.home.display()
                ));
                qemu.probe(&self.home)?;
                report("Acceleration available");
            }
            Action::DeleteBackup(backup) => {
                ensure!(
                    self.config()?.is_none() || !machine::running(&dir)?,
                    "VM を停止してから削除してください。"
                );
                backup.delete(&self.home, self.arch)?;
                report("バックアップを削除しました。");
                return Ok(());
            }
            Action::Restore(name) => {
                ensure!(
                    storage::backup_name(name),
                    "supply a backup name, e.g. backup-20261201-120000"
                );
                storage::snapshot(&self.home.join(name), &dir, self.arch, true)?;
                report("Restored");
                return Ok(());
            }
            Action::Init(resources) => {
                ensure!(storage::absent(&dir)?, "VM already exists. Run agent start");
                let config = Config::new(self.arch, *resources)?;
                let qemu = Qemu::find(self.arch)?;
                qemu.create(&self.home, &config, report)?;
            }
            _ => {}
        }
        let Some(mut config) = self.config()? else {
            if matches!(action, Action::Status | Action::Stop | Action::Doctor) {
                report("Not initialized. Run agent init");
                return Ok(());
            }
            bail!("VM not initialized. Run agent init");
        };
        match action {
            Action::Status | Action::Logs | Action::Doctor => {
                if !machine::running(&dir)? {
                    report("Stopped");
                    if action == Action::Doctor {
                        config.check_port()?;
                    }
                } else if action == Action::Logs {
                    report(&control::request(&dir, &config, control::Command::Logs)?);
                } else {
                    control::request(&dir, &config, control::Command::Status)?;
                    ensure!(machine::web(&config), "VM running, web service unavailable");
                    report(&format!("Running {}", config.url()));
                }
            }
            Action::Stop => machine::stop(&dir, &config)?,
            Action::Backup | Action::Destroy | Action::Resize { .. } => {
                ensure!(
                    !machine::running(&dir)?,
                    "stop the VM with agent stop first"
                );
                match action {
                    Action::Backup => {
                        let dst = self.home.join(storage::backup_id()?);
                        storage::snapshot(&dir, &dst, self.arch, false)?;
                        report(&format!(
                            "Private backup including credentials: {}",
                            dst.display()
                        ));
                    }
                    Action::Resize { cpus, memory, port } => {
                        config.resources.cpus = cpus;
                        config.resources.memory = memory;
                        let changed = port.is_some_and(|p| p != config.resources.port);
                        if let Some(port) = port {
                            config.resources.port = port;
                        }
                        config.validate(self.arch)?;
                        if changed {
                            config.check_port().with_context(|| {
                                format!("ポート {} を使用できません。", config.resources.port)
                            })?;
                            config.port_pending = true;
                        }
                        storage::save(&dir.join("config.json"), &config)?;
                    }
                    Action::Destroy => storage::destroy(&dir, &config)?,
                    _ => unreachable!(),
                }
            }
            Action::Init(_) | Action::Start | Action::Restart | Action::Update { .. } => {
                if action == Action::Restart {
                    machine::stop(&dir, &config)?;
                }
                let mode = match action {
                    Action::Update { hot: true } => control::Command::Hot,
                    Action::Update { hot: false } => control::Command::Update,
                    _ => control::Command::Start,
                };
                machine::start(&dir, &config, mode, report)?;
                if config.port_pending {
                    config.port_pending = false;
                    storage::save(&dir.join("config.json"), &config)?;
                }
                report(&config.url());
                if open && mode == control::Command::Start {
                    host::browse(&config.url()).context("Open the URL manually")?;
                }
            }
            Action::Restore(_) | Action::DeleteBackup(_) => unreachable!(),
        }
        Ok(())
    }
}

fn random<const N: usize>() -> Result<String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("OS random: {e}"))?;
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}

fn digest(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    std::io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Result<(tempfile::TempDir, Launcher)> {
        let home = tempfile::tempdir()?;
        let launcher = Launcher::at("aarch64", home.path().to_owned())?;
        let vm = launcher.dir();
        fs::create_dir(&vm)?;
        for name in ["seed.iso", "system.qcow2", "data.qcow2", "vars.fd"] {
            fs::write(vm.join(name), name)?;
        }
        fs::write(
            vm.join("config.json"),
            r#"{"ID":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","Arch":"aarch64","CPUs":4,"MemoryMiB":8192,"Port":8080}"#,
        )?;
        Ok((home, launcher))
    }

    #[test]
    fn config_and_restricted_ports() -> Result<()> {
        let (_home, l) = fixture()?;
        let mut config = l.config()?.unwrap();
        assert_eq!(config.resources, Resources::default());
        for port in [1024, 2999, 4000, 65535] {
            config.resources.port = port;
            config.validate(l.arch)?;
        }
        for port in [0, 1023, 3000, 3999] {
            config.resources.port = port;
            assert!(config.validate(l.arch).is_err());
        }
        config.resources.port = 8080;
        config.id = "A".repeat(32);
        assert!(config.validate(l.arch).is_err());
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        config.resources.port = occupied.local_addr()?.port();
        assert!(config.check_port().is_err());
        Ok(())
    }

    #[test]
    fn port_changes_are_validated_and_pending_until_start() -> Result<()> {
        let (_home, l) = fixture()?;
        let resize = |port| {
            l.run(
                Action::Resize {
                    cpus: 2,
                    memory: 4096,
                    port,
                },
                false,
                &|_| {},
            )
        };
        let initial = l.config()?.unwrap();
        assert!(!initial.port_pending);
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        let port = occupied.local_addr()?.port();
        for invalid in [80, 3012, port] {
            assert!(resize(Some(invalid)).is_err());
            assert_eq!(l.config()?.unwrap(), initial);
        }
        drop(occupied);
        resize(Some(initial.resources.port))?;
        assert!(!l.config()?.unwrap().port_pending);
        resize(Some(port))?;
        for next in [None, Some(port)] {
            resize(next)?;
            let saved = l.config()?.unwrap();
            assert!(saved.port_pending);
            assert_eq!(saved.url(), format!("http://127.0.0.1:{port}"));
        }
        Ok(())
    }

    #[test]
    fn exclusive_and_confirmed_shutdown_required() -> Result<()> {
        let (home, l) = fixture()?;
        assert!(Launcher::at(l.arch, home.path().to_owned()).is_err());
        let marker = l.dir().join("launch.pid");
        for pid in ["starting", "0", &std::process::id().to_string()] {
            fs::write(&marker, pid)?;
            for action in [
                Action::Backup,
                Action::Destroy,
                Action::Resize {
                    cpus: 1,
                    memory: 4096,
                    port: None,
                },
            ] {
                assert!(l.run(action, false, &|_| {}).is_err());
            }
        }
        fs::remove_file(marker)?;
        let unknown = l.dir().join("unknown");
        fs::write(&unknown, "preserve")?;
        assert!(l.run(Action::Destroy, false, &|_| {}).is_err());
        assert_eq!(fs::read_to_string(&unknown)?, "preserve");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(unknown, l.dir().join("agent.sock"))?;
            assert!(l.overview().is_err());
        }
        Ok(())
    }

    #[test]
    fn backup_and_verified_restore() -> Result<()> {
        let (home, mut l) = fixture()?;
        let run = |l: &Launcher, a| l.run(a, false, &|_| {});
        run(
            &l,
            Action::Resize {
                cpus: 2,
                memory: 4096,
                port: None,
            },
        )?;
        assert!(
            run(
                &l,
                Action::Resize {
                    cpus: 0,
                    memory: 8192,
                    port: None,
                }
            )
            .is_err()
        );
        let config = l.config()?.unwrap();
        assert_eq!((config.resources.cpus, config.resources.memory), (2, 4096));
        run(&l, Action::Backup)?;
        let name = l.overview()?.backups.pop().unwrap().name;
        let restore = Action::Restore(name.clone());
        fs::write(l.dir().join("data.qcow2"), "edited")?;
        assert!(run(&l, restore.clone()).is_err());
        run(&l, Action::Destroy)?;
        assert!(run(&l, Action::Restore(format!("../{name}"))).is_err());
        l.arch = "x86_64";
        assert!(run(&l, restore.clone()).is_err());
        l.arch = "aarch64";
        run(&l, restore.clone())?;
        assert_eq!(l.config()?, Some(config));
        assert_eq!(
            fs::read_to_string(l.dir().join("data.qcow2"))?,
            "data.qcow2"
        );
        run(&l, Action::Destroy)?;
        fs::write(home.path().join(name).join("data.qcow2"), "damaged")?;
        assert!(run(&l, restore).is_err());
        assert!(!l.dir().exists());
        Ok(())
    }

    #[test]
    fn delete_only_the_reviewed_backup_after_shutdown() -> Result<()> {
        let (home, l) = fixture()?;
        let run = |a| l.run(a, false, &|_| {});
        run(Action::Backup)?;
        let mut info = l.overview()?.backups.pop().unwrap();
        let remove = Action::DeleteBackup(info.clone());
        let dir = home.path().join(&info.name);
        let marker = l.dir().join("launch.pid");
        fs::write(&marker, std::process::id().to_string())?;
        assert!(run(remove.clone()).is_err());
        fs::remove_file(marker)?;
        info.name = format!("../{}", info.name);
        assert!(run(Action::DeleteBackup(info)).is_err());
        let extra = dir.join("keep");
        fs::write(&extra, "keep")?;
        assert_eq!(l.overview()?.invalid_backups, 1);
        assert!(run(remove.clone()).is_err());
        assert!(dir.join("config.json").is_file());
        fs::remove_file(extra)?;
        let manifest = dir.join("SHA256.json");
        let original = fs::read_to_string(&manifest)?;
        fs::write(&manifest, format!("{original} "))?;
        assert!(run(remove.clone()).is_err());
        fs::write(manifest, original)?;
        let other = home.path().join("backup-20200101-000001");
        storage::snapshot(&l.dir(), &other, l.arch, false)?;
        run(remove.clone())?;
        assert!(!dir.exists() && l.config()?.is_some() && other.is_dir());
        assert!(run(remove).is_err());
        let last = l.overview()?.backups.pop().unwrap();
        run(Action::Destroy)?;
        run(Action::DeleteBackup(last))?;
        assert!(l.overview()?.backups.is_empty());
        Ok(())
    }

    pub fn server(response: &str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let response = response.to_owned();
        let task = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = BufReader::new(&mut stream)
                .lines()
                .map(|line| line.unwrap())
                .take_while(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            write!(stream, "HTTP/1.1 {response}").unwrap();
            request
        });
        (url, task)
    }

    #[test]
    fn web_session_requires_valid_json_and_csrf() -> Result<()> {
        let mut c = Config::new("x86_64", Default::default())?;
        let body = r#"{"csrf":"token"}"#;
        for (status, mime, session, ok) in [
            (200, "application/json; charset=utf-8", body, true),
            (200, "application/json", "{}", false),
            (200, "application/json", r#"{"csrf":""}"#, false),
            (200, "application/json", &format!("{body}!"), false),
            (
                200,
                "application/json",
                &format!("{body}{}", " ".repeat(4096)),
                false,
            ),
            (200, "application/jsonp", body, false),
            (503, "application/json", body, false),
            (302, "application/json", body, false),
        ] {
            let (url, request) = server(&format!(
                "{status} Test\r\nContent-Type: {mime}\r\nLocation: /elsewhere\r\n\r\n{session}"
            ));
            c.resources.port = url.rsplit_once(':').unwrap().1.parse()?;
            assert_eq!(machine::web(&c), ok);
            assert!(request.join().unwrap().starts_with("GET /api/session "));
        }
        Ok(())
    }

    #[test]
    fn archive_contains_only_deployment_inputs() -> Result<()> {
        let list = std::process::Command::new("tar")
            .args(["-tzf", concat!(env!("OUT_DIR"), "/agent.tar.gz")])
            .output()?;
        assert!(list.status.success());
        let paths = String::from_utf8(list.stdout)?;
        for name in [
            "install/install.sh",
            "install/install.py",
            "install/policy/agent.sudoers",
            "src/main.ts",
            "src/execution/terminal-pty.py",
            "web/app.ts",
            "web/index.html",
            "web/style.css",
            "tsconfig.json",
            "tsconfig.build.json",
            "package-lock.json",
            "package.json",
            "build.mjs",
        ] {
            assert!(paths.lines().any(|p| p == name), "{name}");
        }
        for name in paths.lines() {
            if name.starts_with("web/") {
                assert!(
                    matches!(
                        name,
                        "web/" | "web/app.ts" | "web/index.html" | "web/style.css"
                    ),
                    "{name}"
                );
            }
            assert!(
                matches!(
                    name.split('/').next().unwrap(),
                    "install"
                        | "src"
                        | "web"
                        | "package.json"
                        | "package-lock.json"
                        | "tsconfig.json"
                        | "tsconfig.build.json"
                        | "build.mjs"
                ),
                "{name}"
            );
        }
        Ok(())
    }
}
