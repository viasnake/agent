use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Write},
    net::TcpListener,
    path::Path,
};
use time::{OffsetDateTime, macros::format_description};

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq)]
pub struct Resources {
    #[serde(rename = "CPUs")]
    pub cpus: u16,
    #[serde(rename = "MemoryMiB")]
    pub memory: u32,
    #[serde(rename = "Port")]
    pub port: u16,
}

impl Default for Resources {
    fn default() -> Self {
        Self {
            cpus: 4,
            memory: 8192,
            port: 8080,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct Config {
    #[serde(rename = "ID")]
    pub(crate) id: String,
    #[serde(rename = "Arch")]
    pub arch: String,
    #[serde(
        rename = "PortPending",
        default,
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub(crate) port_pending: bool,
    #[serde(flatten)]
    pub resources: Resources,
}

impl Config {
    pub(crate) fn new(arch: &str, resources: Resources) -> Result<Self> {
        let c = Self {
            id: crate::random::<16>()?,
            arch: arch.into(),
            port_pending: false,
            resources,
        };
        c.validate(arch)?;
        Ok(c)
    }

    pub(crate) fn validate(&self, arch: &str) -> Result<()> {
        ensure!(
            matches!(arch, "x86_64" | "aarch64") && self.arch == arch,
            "wrong VM architecture"
        );
        ensure!(
            self.id.len() == 32
                && self
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "invalid instance ID"
        );
        let Resources { cpus, memory, port } = self.resources;
        ensure!(
            port >= 1024 && !(3000..4000).contains(&port),
            "choose a port 1024–65535, excluding 3000–3999"
        );
        ensure!(
            (1..=64).contains(&cpus) && (2048..=262144).contains(&memory),
            "choose 1–64 CPUs and 2048–262144 MiB"
        );
        Ok(())
    }

    pub(crate) fn check_port(&self) -> Result<()> {
        TcpListener::bind(("127.0.0.1", self.resources.port)).context("cannot bind Agent port")?;
        Ok(())
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.resources.port)
    }

    fn files(&self) -> Vec<&'static str> {
        let mut names = vec!["config.json", "seed.iso", "system.qcow2", "data.qcow2"];
        if self.arch == "aarch64" {
            names.push("vars.fd");
        }
        names
    }
}

pub fn absent(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e.into()),
        Ok(_) => Ok(false),
    }
}

pub fn directory(path: &Path) -> Result<()> {
    let info = path.symlink_metadata()?;
    ensure!(
        info.is_dir() && !crate::host::reparse(&info),
        "unsafe directory {}",
        path.display()
    );
    Ok(())
}

pub fn regular(path: &Path) -> Result<u64> {
    let info = path
        .symlink_metadata()
        .with_context(|| path.display().to_string())?;
    ensure!(
        info.is_file() && !crate::host::reparse(&info),
        "unsafe file {}",
        path.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(info.nlink() == 1, "unexpected hard link {}", path.display());
    }
    Ok(info.len())
}

pub fn lock(path: &Path) -> Result<File> {
    if !absent(path)? {
        regular(path)?;
    }
    let f = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    f.try_lock()?;
    Ok(f)
}

pub fn save(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut out = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    serde_json::to_writer_pretty(&mut out, value)?;
    writeln!(out)?;
    out.as_file().sync_all()?;
    out.persist(path)?;
    Ok(())
}

fn validate_entries(dir: &Path, allowed: Option<&[&str]>) -> Result<()> {
    directory(dir)?;
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .context("invalid VM filename")?;
        if name == "agent.sock" {
            ensure!(crate::host::is_socket(&path)?, "invalid control socket");
            continue;
        }
        regular(&path)?;
        if let Some(files) = allowed {
            ensure!(files.contains(&name), "unexpected VM entry: {name}");
        }
    }
    Ok(())
}

pub fn read_vm(dir: &Path, arch: &str) -> Result<Config> {
    validate_entries(dir, None)?;
    let config = dir.join("config.json");
    ensure!(regular(&config)? <= 4096, "oversized config");
    let c: Config = serde_json::from_slice(&fs::read(config)?)?;
    c.validate(arch)?;
    for name in c.files() {
        ensure!(
            regular(&dir.join(name))? > 0,
            "empty {name}. Restore a backup"
        );
    }
    Ok(c)
}

pub fn backup_id() -> Result<String> {
    Ok(OffsetDateTime::now_utc().format(format_description!(
        "backup-[year][month][day]-[hour][minute][second]"
    ))?)
}

pub fn backup_name(s: &str) -> bool {
    let Some((date, time)) = s.strip_prefix("backup-").and_then(|s| s.split_once('-')) else {
        return false;
    };
    date.len() == 8
        && time.len() == 6
        && date.bytes().chain(time.bytes()).all(|b| b.is_ascii_digit())
}

const MANIFEST: &str = "SHA256.json";

#[derive(Debug, Clone, PartialEq)]
pub struct Backup {
    pub name: String,
    pub bytes: u64,
    manifest: String,
    modified: Vec<std::time::SystemTime>,
}

impl Backup {
    pub(crate) fn inspect(home: &Path, name: &str, arch: &str) -> Result<Self> {
        ensure!(backup_name(name), "invalid backup name");
        let dir = home.join(name);
        let config = read_vm(&dir, arch)?;
        let files = config.files();
        let manifest = dir.join(MANIFEST);
        let mut bytes = regular(&manifest)?;
        ensure!(bytes <= 4096, "oversized manifest");
        let hashes: BTreeMap<String, String> = serde_json::from_slice(&fs::read(&manifest)?)?;
        ensure!(
            hashes.len() == files.len()
                && files.iter().all(|name| hashes
                    .get(*name)
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))),
            "invalid backup manifest"
        );
        ensure!(
            fs::read_dir(&dir)?.count() == files.len() + 1,
            "unexpected backup contents"
        );
        let mut modified = Vec::with_capacity(files.len());
        for file in files {
            modified.push(dir.join(file).symlink_metadata()?.modified()?);
            bytes = bytes
                .checked_add(regular(&dir.join(file))?)
                .context("backup too large")?;
        }
        Ok(Self {
            name: name.into(),
            bytes,
            manifest: crate::digest(&manifest)?,
            modified,
        })
    }

    pub(crate) fn delete(&self, home: &Path, arch: &str) -> Result<()> {
        ensure!(
            *self == Self::inspect(home, &self.name, arch)?,
            "バックアップが変更されました。"
        );
        let dir = home.join(&self.name);
        let config = read_vm(&dir, arch)?;
        // No recursive deletion: unexpected files are never removed.
        for file in config.files().into_iter().chain([MANIFEST]) {
            fs::remove_file(dir.join(file))?;
        }
        fs::remove_dir(dir)?;
        Ok(())
    }
}

pub fn snapshot(src: &Path, dst: &Path, arch: &str, restore: bool) -> Result<()> {
    ensure!(
        absent(dst)?,
        "destination must not exist: {}",
        dst.display()
    );
    let c = read_vm(src, arch)?;
    let stage = tempfile::tempdir_in(dst.parent().unwrap())?;
    let mut actual = BTreeMap::new();
    for name in c.files() {
        let path = stage.path().join(name);
        fs::copy(src.join(name), &path)?;
        File::options().write(true).open(&path)?.sync_all()?;
        actual.insert(name.to_owned(), crate::digest(&path)?);
    }
    if restore {
        let manifest = src.join(MANIFEST);
        ensure!(regular(&manifest)? <= 4096, "oversized manifest");
        let expected: BTreeMap<String, String> = serde_json::from_slice(&fs::read(manifest)?)?;
        ensure!(expected == actual, "incomplete or damaged backup");
    } else {
        save(&stage.path().join(MANIFEST), &actual)?;
    }
    publish(stage, dst)
}

pub fn publish(stage: tempfile::TempDir, dst: &Path) -> Result<()> {
    ensure!(absent(dst)?, "destination already exists");
    fs::rename(stage.path(), dst)?;
    let _ = stage.keep();
    Ok(())
}

pub fn destroy(dir: &Path, config: &Config) -> Result<()> {
    let mut known = config.files();
    known.extend([
        "console.log",
        "qemu.log",
        "launch.pid",
        "qemu.pid",
        "editor.json",
    ]);
    validate_entries(dir, Some(&known))?;
    fs::remove_dir_all(dir)?;
    Ok(())
}
