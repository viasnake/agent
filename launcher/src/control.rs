use crate::{
    APP, Config,
    host::{self, UnixStream},
};
use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Command {
    Status,
    Start,
    Stop,
    Logs,
    Initial,
    Update,
    Port(u16),
    Editor([u8; 68]),
    Hot,
}

impl Command {
    fn name(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Logs => "logs",
            Self::Initial => "initial",
            Self::Update | Self::Port(_) => "update",
            Self::Hot | Self::Editor(_) => "hot",
        }
    }

    fn timeout(self) -> Duration {
        Duration::from_secs(match self {
            Self::Status => 15,
            Self::Start | Self::Port(_) | Self::Editor(_) => 120,
            Self::Stop => 20,
            Self::Logs => 30,
            _ => 45 * 60,
        })
    }

    fn deploy(self) -> bool {
        matches!(
            self,
            Self::Initial | Self::Update | Self::Hot | Self::Port(_) | Self::Editor(_)
        )
    }
}

// The installed controller unpacks verified cold updates and runs
// install/install.sh --update. A port change needs no application reinstall.
fn port_update(port: u16) -> Result<Vec<u8>> {
    ensure!(
        port >= 1024 && !(3000..4000).contains(&port),
        "invalid host port"
    );
    package(
        include_bytes!("../guest/port-update.sh"),
        "install/port",
        &port.to_string(),
    )
}

fn package(script: &[u8], filename: &str, data: &str) -> Result<Vec<u8>> {
    let compressed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut archive = tar::Builder::new(compressed);
    for (path, bytes) in [("install/install.sh", script), (filename, data.as_bytes())] {
        let mut header = tar::Header::new_ustar();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o600);
        archive.append_data(&mut header, path, bytes)?;
    }
    Ok(archive.into_inner()?.finish()?)
}

pub struct Timed<'a> {
    pub stream: &'a mut UnixStream,
    pub deadline: Instant,
}

impl Timed<'_> {
    fn remaining(&self) -> io::Result<Duration> {
        self.deadline
            .checked_duration_since(Instant::now())
            .ok_or(io::ErrorKind::TimedOut.into())
    }
}
impl Read for Timed<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream.set_read_timeout(Some(self.remaining()?))?;
        self.stream.read(buf)
    }
}
impl Write for Timed<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.stream.set_write_timeout(Some(self.remaining()?))?;
        self.stream.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

pub fn request(dir: &Path, config: &Config, command: Command) -> Result<String> {
    let mut socket = host::connect(dir)?;
    request_on(&mut socket, config, command)
}

fn request_on(socket: &mut UnixStream, config: &Config, command: Command) -> Result<String> {
    let mut call = |cmd: Command| {
        let mut stream = Timed {
            stream: socket,
            deadline: Instant::now() + cmd.timeout(),
        };
        exchange(&mut stream, &config.id, &crate::random::<8>()?, cmd)
    };
    if let Some(result) = call(command)? {
        return Ok(result);
    }
    // Only an explicit ERROR permits a follow-up. Never replay an upload.
    if command.deploy() || command == Command::Start {
        let logs = call(Command::Logs)
            .ok()
            .flatten()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Run agent logs before retrying".into());
        bail!(
            "guest operation failed ({})\n{}",
            command.name(),
            logs.trim()
        );
    }
    bail!("guest operation failed ({})", command.name())
}

fn exchange(
    stream: &mut (impl Read + Write),
    vm: &str,
    id: &str,
    command: Command,
) -> Result<Option<String>> {
    let update;
    let archive = if let Command::Port(port) = command {
        update = port_update(port)?;
        update.as_slice()
    } else if let Command::Editor(key) = command {
        let public = std::str::from_utf8(&key)?;
        crate::editor::key(public)?;
        update = package(
            include_bytes!("../guest/editor.sh"),
            "install/editor-key",
            &format!("{id} {public}\n"),
        )?;
        update.as_slice()
    } else {
        APP
    };
    let mut upload = command.deploy();
    let mut host_key = None;
    let mut header = format!("{vm} {id} {}", command.name());
    if upload {
        ensure!(
            (1..100_000_000).contains(&archive.len()),
            "invalid archive length"
        );
        header.push_str(&format!(" {} {:x}", archive.len(), Sha256::digest(archive)));
    }
    stream.write_all(format!("{header}\n").as_bytes())?;
    let mut reader = BufReader::new(stream.take(1 << 20));
    let prefix = format!("{id} ");
    let mut logs = String::new();
    let mut line = String::new();
    loop {
        line.clear();
        reader.read_line(&mut line)?;
        if !line.ends_with('\n') {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        let Some(body) = line.strip_prefix(&prefix) else {
            continue;
        };
        if command == Command::Logs
            && let Some(text) = body.strip_prefix("LOG ")
        {
            logs.extend(
                text.chars()
                    .filter(|c| !c.is_control() || matches!(c, '\n' | '\t')),
            );
            continue;
        }
        if let Command::Editor(_) = command
            && let Some(key) = body.strip_prefix("HOSTKEY ")
        {
            ensure!(!upload && host_key.is_none(), "unexpected SSH host key");
            let public = key.trim_end();
            crate::editor::key(public)?;
            host_key = Some(public.to_owned());
            continue;
        }
        match (command, body.trim()) {
            (_, "SEND") if upload => {
                reader.get_mut().get_mut().write_all(archive)?;
                upload = false;
            }
            // Only SEND confirms the controller has truncated the previous setup log.
            (Command::Editor(_), "ERROR") if upload => bail!("guest rejected editor upload"),
            (_, "ERROR") => return Ok(None),
            (_, "MISMATCH") => bail!("incorrect VM instance ID"),
            (_, "INVALID") => bail!("check Fedora Cloud 45, cloud-init, SELinux and data mount"),
            (Command::Logs, "END") => return Ok(Some(logs)),
            (Command::Status, "READY")
            | (Command::Start, "INITIAL" | "OK")
            | (Command::Stop, "STOPPING") => return Ok(Some(body.trim().into())),
            (Command::Editor(_), "OK") if !upload => {
                return Ok(Some(host_key.context("SSH ホスト鍵を取得できません。")?));
            }
            (_, "OK") if command.deploy() && !upload => return Ok(Some("OK".into())),
            _ => bail!("unexpected guest response to {}", command.name()),
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use Command::*;

    #[test]
    fn port_change_only_deploys_the_managed_origin_update() -> Result<()> {
        assert!(port_update(80).is_err());
        assert!(port_update(3999).is_err());
        let bytes = port_update(18081)?;
        let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
        let mut entries = archive.entries()?;
        for (name, expected) in [
            (
                "install/install.sh",
                include_str!("../guest/port-update.sh"),
            ),
            ("install/port", "18081"),
        ] {
            let mut file = entries.next().unwrap()?;
            assert_eq!(file.path()?.as_ref(), Path::new(name));
            let mut contents = String::new();
            file.read_to_string(&mut contents)?;
            assert_eq!(contents, expected);
        }
        assert!(entries.next().is_none());
        Ok(())
    }

    #[test]
    fn editor_guest_replies_on_the_control_descriptor_without_a_private_key() -> Result<()> {
        let dir = tempfile::tempdir()?;
        std::fs::create_dir(dir.path().join("install"))?;
        let input = dir.path().join("install/editor-key");
        let public = format!("AAAAC3NzaC1lZDI1NTE5AAAAI{}", "A".repeat(43));
        let request = "0123456789abcdef";
        // Parse the privileged portion without executing it. Substitute a public host key.
        let run = |host_key: &str| {
            std::process::Command::new("bash")
                .args([
                    "-c",
                    r#"
                sudo() {
                    case "$2" in
                        /usr/bin/bash) [[ "$5" == "$PUBLIC" ]] && bash -n ;;
                        /usr/bin/ssh-keygen) echo "ssh-ed25519 $HOST_KEY" ;;
                        *) return 1 ;;
                    esac
                }
                exec 3>&1
                . "$1" --hot-update
            "#,
                    "editor-test",
                    concat!(env!("CARGO_MANIFEST_DIR"), "/guest/editor.sh"),
                ])
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("PUBLIC", &public)
                .env("HOST_KEY", host_key)
                .current_dir(dir.path())
                .output()
        };
        std::fs::write(&input, format!("{request} {public}\n"))?;
        let out = run(&public)?;
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(
            out.stdout,
            format!("{request} HOSTKEY {public}\n").as_bytes()
        );
        let out = run("invalid")?;
        assert!(!out.status.success() && out.stdout.is_empty());
        assert_eq!(out.stderr, b"agent-editor:host-key\n");
        for invalid in [
            format!("{request} {public} extra"),
            format!("invalid {public}"),
        ] {
            std::fs::write(&input, format!("{invalid}\n"))?;
            let out = run(&public)?;
            assert!(!out.status.success() && out.stdout.is_empty());
        }
        Ok(())
    }

    #[test]
    fn editor_requires_a_valid_host_key_over_the_same_private_channel() -> Result<()> {
        let vm = "0123456789abcdef0123456789abcdef";
        let request = "0123456789abcdef";
        let public = format!("AAAAC3NzaC1lZDI1NTE5AAAAI{}", "A".repeat(43));
        let cmd = Editor(crate::editor::key(&public)?);
        let replies = [
            ("ERROR\n".to_owned(), false),
            ("SEND\nOK\n".to_owned(), false),
            ("SEND\nHOSTKEY invalid\nOK\n".to_owned(), false),
            (format!("HOSTKEY {public}\nSEND\nOK\n"), false),
            (
                format!("SEND\nHOSTKEY {public}\nHOSTKEY {public}\nOK\n"),
                false,
            ),
            (format!("SEND\nHOSTKEY {public}\nOK\n"), true),
        ];
        for (replies, valid) in replies {
            let (mut host, mut guest) = UnixStream::pair()?;
            for line in replies.lines() {
                writeln!(guest, "{request} {line}")?;
            }
            guest.shutdown(std::net::Shutdown::Write)?;
            let result = exchange(&mut host, vm, request, cmd);
            drop(host);
            if !valid {
                assert!(result.is_err());
                continue;
            }
            assert_eq!(result?.as_deref(), Some(public.as_str()));
            let mut reader = BufReader::new(guest);
            let mut header = String::new();
            reader.read_line(&mut header)?;
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes)?;
            assert_eq!(
                header,
                format!(
                    "{vm} {request} hot {} {:x}\n",
                    bytes.len(),
                    Sha256::digest(&bytes)
                )
            );
            let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
            let mut entries = archive.entries()?;
            for (path, expected) in [
                (
                    "install/install.sh",
                    include_str!("../guest/editor.sh").to_owned(),
                ),
                ("install/editor-key", format!("{request} {public}\n")),
            ] {
                let mut file = entries.next().unwrap()?;
                assert_eq!(file.path()?.as_ref(), Path::new(path));
                let mut content = String::new();
                file.read_to_string(&mut content)?;
                assert_eq!(content, expected);
            }
            assert!(entries.next().is_none());
        }
        Ok(())
    }

    #[test]
    fn bounded_exchange_and_no_duplicate_upload() -> Result<()> {
        let config = Config::new("x86_64", Default::default())?;
        for (command, replies, expected, sent) in [
            (Start, "INITIAL\n", "INITIAL", false),
            (Start, "OK\n", "OK", false),
            (Stop, "STOPPING\n", "STOPPING", false),
            (Status, "READY\n", "READY", false),
            (
                Logs,
                "LOG first\nLOG second\nEND\n",
                "first\nsecond\n",
                false,
            ),
            (Initial, "SEND\nOK\n", "OK", true),
            (Port(18081), "SEND\nOK\n", "OK", true),
            (Port(18081), "SEND\nSEND\n", "", true),
            (Hot, "SEND\nOK\n", "OK", true),
            (Update, "SEND\nSEND\nOK\n", "", true),
            (Hot, "SEND\nOK", "", true),
            (Initial, "OK\n", "", false),
            (Start, "MISMATCH\n", "", false),
            (Status, "INVALID\n", "", false),
            (Stop, "SEND\n", "", false),
            (Stop, "READY\n", "", false),
        ] {
            let (mut host, mut guest) = UnixStream::pair()?;
            let id = "0123456789abcdef";
            let task = std::thread::spawn(move || -> Result<()> {
                let mut reader = BufReader::new(&mut guest);
                let mut header = String::new();
                reader.read_line(&mut header)?;
                let mut fields = header.split_whitespace();
                assert_eq!(fields.next().unwrap().len(), 32);
                assert_eq!(fields.next(), Some(id));
                assert_eq!(fields.next(), Some(command.name()));
                let update;
                let expected = if let Port(port) = command {
                    assert_eq!(command.name(), "update");
                    update = port_update(port)?;
                    update.as_slice()
                } else {
                    APP
                };
                if command.deploy() {
                    assert_eq!(fields.next().unwrap(), expected.len().to_string());
                    assert_eq!(
                        fields.next().unwrap(),
                        format!("{:x}", Sha256::digest(expected))
                    );
                }
                writeln!(reader.get_mut(), "deadbeefdeadbeef SEND")?;
                for line in replies.split_inclusive('\n') {
                    write!(reader.get_mut(), "{id} {line}")?;
                }
                reader.get_mut().shutdown(std::net::Shutdown::Write)?;
                let mut body = Vec::new();
                reader.read_to_end(&mut body)?;
                assert_eq!(body, if sent { expected } else { &[] });
                Ok(())
            });
            let result = exchange(&mut host, &config.id, id, command);
            // A rejected second SEND can leave the guest's final OK unread.
            // Signal EOF without resetting the guest while it checks the upload.
            host.shutdown(std::net::Shutdown::Write)?;
            task.join().unwrap()?;
            if expected.is_empty() {
                assert!(result.is_err());
            } else {
                assert_eq!(result?.unwrap(), expected);
            }
        }
        Ok(())
    }

    #[test]
    fn failed_install_reads_only_matching_logs() -> Result<()> {
        let config = Config::new("x86_64", Default::default())?;
        let (mut host, guest) = UnixStream::pair()?;
        let task = std::thread::spawn(move || -> Result<()> {
            guest.set_read_timeout(Some(Duration::from_secs(3)))?;
            let mut reader = BufReader::new(guest);
            let mut line = String::new();
            reader.read_line(&mut line)?;
            let id = line.split_whitespace().nth(1).unwrap().to_string();
            writeln!(reader.get_mut(), "{id} SEND")?;
            reader.read_exact(&mut vec![0; APP.len()])?;
            writeln!(reader.get_mut(), "{id} ERROR")?;
            line.clear();
            reader.read_line(&mut line)?;
            assert!(line.ends_with(" logs\n"));
            let log = line.split_whitespace().nth(1).unwrap();
            writeln!(
                reader.get_mut(),
                "{id} LOG stale\n{log} LOG nft: invalid\x1b rule\n{log} END"
            )?;
            Ok(())
        });
        let err = request_on(&mut host, &config, Initial)
            .unwrap_err()
            .to_string();
        task.join().unwrap()?;
        assert!(err.contains("nft: invalid rule") && !err.contains("stale"));
        Ok(())
    }
}
