use crate::{
    APP, Config,
    host::{self, UnixStream},
};
use anyhow::{Result, bail, ensure};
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
            Self::Update => "update",
            Self::Hot => "hot",
        }
    }

    fn timeout(self) -> Duration {
        Duration::from_secs(match self {
            Self::Status => 15,
            Self::Start => 120,
            Self::Stop => 20,
            Self::Logs => 30,
            _ => 45 * 60,
        })
    }

    fn deploy(self) -> bool {
        matches!(self, Self::Initial | Self::Update | Self::Hot)
    }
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
    let mut upload = command.deploy();
    let mut header = format!("{vm} {id} {}", command.name());
    if upload {
        ensure!(
            (1..100_000_000).contains(&APP.len()),
            "invalid archive length"
        );
        header.push_str(&format!(" {} {:x}", APP.len(), Sha256::digest(APP)));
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
        match (command, body.trim()) {
            (_, "SEND") if upload => {
                reader.get_mut().get_mut().write_all(APP)?;
                upload = false;
            }
            (_, "ERROR") => return Ok(None),
            (_, "MISMATCH") => bail!("incorrect VM instance ID"),
            (_, "INVALID") => bail!("check Fedora Cloud 45, cloud-init, SELinux and data mount"),
            (Command::Logs, "END") => return Ok(Some(logs)),
            (Command::Status, "READY")
            | (Command::Start, "INITIAL" | "OK")
            | (Command::Stop, "STOPPING") => return Ok(Some(body.trim().into())),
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
                if command.deploy() {
                    assert_eq!(fields.next().unwrap(), APP.len().to_string());
                    assert_eq!(fields.next().unwrap(), format!("{:x}", Sha256::digest(APP)));
                }
                writeln!(reader.get_mut(), "deadbeefdeadbeef SEND")?;
                for line in replies.split_inclusive('\n') {
                    write!(reader.get_mut(), "{id} {line}")?;
                }
                reader.get_mut().shutdown(std::net::Shutdown::Write)?;
                let mut body = Vec::new();
                reader.read_to_end(&mut body)?;
                assert_eq!(body, if sent { APP } else { &[] });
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
