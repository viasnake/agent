use crate::{
    Config,
    control::{self, Command, Timed},
    host, image, seed, storage,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::Child,
    thread::sleep,
    time::{Duration, Instant},
};

const SOCKET: &str = "socket,id=ops,path=agent.sock,server=on,wait=off";
const POLL: Duration = Duration::from_secs(2);

pub struct Qemu {
    pub bin: PathBuf,
    pub accel: &'static str,
    machine: &'static str,
    cpu: &'static str,
    img: PathBuf,
    data: Option<PathBuf>,
    firmware: Option<(PathBuf, PathBuf)>,
}

impl Qemu {
    pub fn find(home: &Path, arch: &str, report: &dyn Fn(&str)) -> Result<Self> {
        let system = format!("qemu-system-{arch}");
        let (bin, img, data) = match (host::executable(&system), host::executable("qemu-img")) {
            (Ok(bin), Ok(img)) => (bin, img, None),
            _ => {
                let root = image::qemu(home, arch, report)?;
                let exe = |name: &str| {
                    root.join("bin")
                        .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
                };
                (exe(&system), exe("qemu-img"), Some(root.join("share/qemu")))
            }
        };
        let arm = arch == "aarch64";
        let firmware = if arm {
            let real = bin.canonicalize()?;
            let files = [real.parent().unwrap(), bin.parent().unwrap()]
                .into_iter()
                .flat_map(|dir| ["../share/qemu", "share/qemu", "share", "."].map(|s| dir.join(s)))
                .map(|dir| {
                    (
                        dir.join("edk2-aarch64-code.fd"),
                        dir.join("edk2-arm-vars.fd"),
                    )
                })
                .find(|(code, vars)| code.is_file() && vars.is_file());
            Some(files.context(
                "QEMU ARM UEFI firmware missing (edk2-aarch64-code.fd, edk2-arm-vars.fd)",
            )?)
        } else {
            None
        };
        Ok(Self {
            bin,
            img,
            data,
            firmware,
            machine: if arm { "virt" } else { "q35" },
            accel: if cfg!(windows) { "whpx" } else { "hvf" },
            cpu: if cfg!(windows) { "qemu64" } else { "host" },
        })
    }

    fn base(&self) -> std::process::Command {
        let mut cmd = host::command(&self.bin);
        if let Some(data) = &self.data {
            cmd.arg("-L").arg(data);
        }
        cmd.args([
            "-machine",
            self.machine,
            "-accel",
            self.accel,
            "-cpu",
            self.cpu,
            "-display",
            "none",
            "-monitor",
            "none",
            "-chardev",
            SOCKET,
        ]);
        cmd
    }

    pub fn probe(&self, home: &Path) -> Result<()> {
        let dir = tempfile::tempdir_in(home)?;
        let log = dir.path().join("probe.log");
        let out = File::create_new(&log)?;
        let mut child = self
            .base()
            .args([
                "-S",
                "-nodefaults",
                "-netdev",
                "user,id=probe,restrict=on",
                "-device",
                "virtio-net-pci,netdev=probe",
                "-serial",
                "none",
                "-mon",
                "chardev=ops,mode=control",
            ])
            .current_dir(dir.path())
            .stdout(out.try_clone()?)
            .stderr(out)
            .spawn()
            .context("start QEMU probe")?;
        if let Err(err) = monitor(&mut child, dir.path()) {
            // This is the diskless process we just spawned, never the VM.
            let _ = child.kill();
            let _ = child.wait();
            let diagnostic = fs::read_to_string(log).unwrap_or_default();
            bail!("QEMU {} probe: {err:#}\n{}", self.accel, diagnostic.trim());
        }
        Ok(())
    }

    pub fn create(&self, home: &Path, config: &Config, report: &dyn Fn(&str)) -> Result<()> {
        config.check_port()?;
        self.probe(home)?;
        let base = image::fedora(home, &config.arch, report)?;
        let stage = tempfile::tempdir_in(home)?;
        let dir = stage.path();
        report("Creating VM disks");
        fs::write(dir.join("empty.raw"), seed::empty_disk(&config.id))?;
        for (source, format, disk, size) in [
            (base.as_path(), "qcow2", "system.qcow2", "32G"),
            (Path::new("empty.raw"), "raw", "data.qcow2", "100G"),
        ] {
            let mut convert = host::command(&self.img);
            convert
                .args(["convert", "-f", format, "-O", "qcow2"])
                .arg(source)
                .arg(disk);
            let mut resize = host::command(&self.img);
            resize.args(["resize", "-f", "qcow2", disk, size]);
            for mut cmd in [convert, resize] {
                let output = cmd.current_dir(dir).output()?;
                ensure!(
                    output.status.success(),
                    "qemu-img: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
        }
        if let Some((_, vars)) = &self.firmware {
            fs::copy(vars, dir.join("vars.fd"))?;
        }
        fs::remove_file(dir.join("empty.raw"))?;
        seed::create(dir, config)?;
        storage::save(&dir.join("config.json"), config)?;
        storage::publish(stage, &home.join("vm"))
    }

    fn boot(&self, dir: &Path, config: &Config, ssh_port: u16) -> std::process::Command {
        let mut cmd = self.base();
        let id = &config.id;
        let uuid = format!(
            "{}-{}-{}-{}-{}",
            &id[..8],
            &id[8..12],
            &id[12..16],
            &id[16..20],
            &id[20..]
        );
        let r = config.resources;
        cmd.current_dir(dir).args([
            "-name",
            &format!("agent-{id}"),
            "-uuid",
            &uuid,
            "-smp",
            &r.cpus.to_string(),
            "-m",
            &r.memory.to_string(),
            "-pidfile",
            "qemu.pid",
            "-chardev",
            "file,id=console,path=console.log",
            "-serial",
            "chardev:console",
        ]);
        if let Some((code, _)) = &self.firmware {
            cmd.args([
                "-drive",
                &format!(
                    "if=pflash,format=raw,readonly=on,file={}",
                    code.to_string_lossy().replace(',', ",,")
                ),
                "-drive",
                "if=pflash,format=raw,file=vars.fd",
            ]);
        }
        cmd.args([
            "-drive",
            "if=none,id=os,format=qcow2,file=system.qcow2",
            "-device",
            "virtio-blk-pci,drive=os,bootindex=0",
            "-drive",
            "if=none,id=data,format=qcow2,file=data.qcow2",
            "-device",
            "virtio-blk-pci,drive=data,serial=agentdata",
            "-drive",
            "if=none,id=seed,format=raw,readonly=on,file=seed.iso",
            "-device",
            "virtio-blk-pci,drive=seed",
            "-device",
            "virtio-rng-pci",
            "-device",
            "virtio-serial-pci",
            "-device",
            "virtserialport,chardev=ops,name=org.viasnake.agent",
            "-netdev",
            &format!(
                "user,id=net0,hostfwd=tcp:127.0.0.1:{}-:8080,hostfwd=tcp:127.0.0.1:{ssh_port}-:22",
                r.port
            ),
            "-device",
            "virtio-net-pci,netdev=net0",
        ]);
        cmd
    }

    fn launch(&self, dir: &Path, config: &Config) -> Result<()> {
        config.check_port()?;
        let log = File::create(dir.join("qemu.log"))?;
        let ssh_port = crate::editor::pick_port(config.resources.port)?;
        let mut cmd = self.boot(dir, config, ssh_port);
        cmd.stdout(log.try_clone()?).stderr(log);
        host::detach(&mut cmd);
        let marker = dir.join("launch.pid");
        fs::write(&marker, "starting")?;
        let mut child = cmd.spawn().inspect_err(|_| {
            let _ = fs::remove_file(&marker);
        })?;
        let pid = child.id();
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        fs::write(marker, pid.to_string())?;
        storage::save(&dir.join("editor.json"), &(pid, ssh_port))?;
        sleep(Duration::from_millis(500));
        Ok(())
    }
}

fn monitor(child: &mut Child, dir: &Path) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut socket = loop {
        ensure!(
            child.try_wait()?.is_none(),
            "QEMU exited before opening the control socket"
        );
        match host::connect(dir) {
            Ok(s) => break s,
            Err(e) if Instant::now() >= deadline => bail!("waiting for control socket: {e}"),
            Err(_) => sleep(Duration::from_millis(50)),
        }
    };
    negotiate(Timed {
        stream: &mut socket,
        deadline,
    })?;
    loop {
        if let Some(exit) = child.try_wait()? {
            ensure!(exit.success(), "exit after QMP quit: {exit}");
            return Ok(());
        }
        ensure!(Instant::now() < deadline, "QMP quit timed out");
        sleep(Duration::from_millis(50));
    }
}

fn negotiate(mut stream: impl Read + Write) -> Result<()> {
    let mut reader = BufReader::new((&mut stream).take(64 << 10));
    let read = |reader: &mut dyn Read| {
        Value::deserialize(&mut serde_json::Deserializer::from_reader(reader))
    };
    use serde::Deserialize;
    let hello = read(&mut reader).context("reading QMP greeting")?;
    ensure!(hello["QMP"]["version"].is_object(), "missing QMP greeting");
    reader
        .get_mut()
        .get_mut()
        .write_all(b"{\"execute\":\"qmp_capabilities\"}\n")?;
    let reply = read(&mut reader).context("waiting for QMP capabilities")?;
    ensure!(
        reply.get("error").is_none() && reply["return"].is_object(),
        "QMP capabilities: {}",
        reply["error"]["desc"]
    );
    stream.write_all(b"{\"execute\":\"quit\"}\n")?;
    Ok(())
}

pub fn running(dir: &Path) -> Result<bool> {
    for name in ["launch.pid", "qemu.pid"] {
        let path = dir.join(name);
        if storage::absent(&path)? {
            continue;
        }
        ensure!(storage::regular(&path)? <= 32, "invalid PID file");
        let pid: i32 = fs::read_to_string(&path)?
            .trim()
            .parse()
            .with_context(|| format!("unconfirmed launch, check {name} and qemu.log"))?;
        ensure!(pid >= 2, "invalid PID in {name}");
        if host::alive(pid)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn health(config: &Config) -> Option<bool> {
    let mut response = ureq::Agent::config_builder()
        .max_redirects(0)
        .proxy(None)
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(4)))
        .build()
        .new_agent()
        .get(format!("{}/healthz", config.url()))
        .call()
        .ok()?;
    let status = response.status().as_u16();
    let mime = response.headers().get("Content-Type")?.to_str().ok()?;
    if !mime
        .split(';')
        .next()?
        .trim()
        .eq_ignore_ascii_case("application/json")
    {
        return None;
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(4096)
        .read_to_vec()
        .ok()?;
    let ok = serde_json::from_slice::<Value>(&bytes).ok()?["ok"].as_bool()?;
    match (status, ok) {
        (200, true) | (503, false) => Some(ok),
        _ => None,
    }
}

pub fn start(dir: &Path, config: &Config, mut cmd: Command, report: &dyn Fn(&str)) -> Result<()> {
    if !running(dir)? {
        Qemu::find(
            dir.parent().context("missing VM home")?,
            &config.arch,
            report,
        )?
        .launch(dir, config)?;
    } else {
        ensure!(
            !config.port_pending,
            "ポート変更を反映するには VM を停止して起動し直してください。"
        );
    }
    report("Waiting for Fedora Cloud");
    let deadline = Instant::now() + Duration::from_secs(360);
    loop {
        ensure!(
            running(dir)?,
            "QEMU exited. Inspect {}",
            dir.join("qemu.log").display()
        );
        match control::request(dir, config, Command::Status) {
            Ok(_) => break,
            Err(e) if e.is::<io::Error>() && Instant::now() < deadline => sleep(POLL),
            Err(e) => return Err(e.context("VM management unavailable. Inspect console.log")),
        }
    }
    if cmd == Command::Start && control::request(dir, config, cmd)? == "INITIAL" {
        cmd = Command::Initial;
    }
    if cmd != Command::Start {
        report("Installing Agent");
        control::request(dir, config, cmd)?;
    }
    if config.port_pending {
        report("接続ポートを反映しています");
        control::request(dir, config, Command::Port(config.resources.port))?;
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    while health(config) != Some(true) {
        ensure!(
            Instant::now() < deadline && running(dir)?,
            "Agent did not become ready. Run agent logs"
        );
        sleep(POLL);
    }
    Ok(())
}

pub fn stop(dir: &Path, config: &Config) -> Result<()> {
    if !running(dir)? {
        return Ok(());
    }
    let ack = control::request(dir, config, Command::Stop);
    let deadline = Instant::now() + Duration::from_secs(90);
    while running(dir)? {
        ensure!(
            Instant::now() < deadline,
            "shutdown not confirmed. VM left intact ({ack:?})"
        );
        sleep(Duration::from_millis(500));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_diskless_qemu() -> Result<()> {
        let Ok(bin) = host::executable("qemu-system-x86_64") else {
            ensure!(std::env::var_os("CI").is_none(), "QEMU is required in CI");
            return Ok(());
        };
        let mut q = Qemu {
            bin,
            accel: "tcg",
            machine: "q35",
            cpu: "qemu64",
            img: PathBuf::new(),
            data: None,
            firmware: None,
        };
        let dir = tempfile::tempdir()?;
        q.probe(dir.path())?;
        q.cpu = "unknown-agent-test-cpu";
        assert!(q.probe(dir.path()).unwrap_err().to_string().contains(q.cpu));
        Ok(())
    }

    #[test]
    fn qemu_arguments() -> Result<()> {
        let mut c = Config::new("x86_64", Default::default())?;
        c.resources.port = 18081;
        for (accel, machine, cpu) in [
            ("hvf", "virt", "host"),
            ("hvf", "q35", "host"),
            ("whpx", "q35", "qemu64"),
        ] {
            let firmware =
                (machine == "virt").then(|| ("path,with spaces/code.fd".into(), "vars.fd".into()));
            let q = Qemu {
                bin: "qemu".into(),
                accel,
                machine,
                cpu,
                img: PathBuf::new(),
                data: None,
                firmware,
            };
            let dir = Path::new("path,with spaces");
            let cmd = q.boot(dir, &c, 2222);
            assert_eq!(cmd.get_current_dir(), Some(dir));
            let args: Vec<_> = cmd.get_args().map(|arg| arg.to_str().unwrap()).collect();
            assert_eq!(
                args.iter()
                    .copied()
                    .filter(|a| a.contains("hostfwd="))
                    .collect::<Vec<_>>(),
                ["user,id=net0,hostfwd=tcp:127.0.0.1:18081-:8080,hostfwd=tcp:127.0.0.1:2222-:22"]
            );
            assert!(args.contains(&"virtio-blk-pci,drive=data,serial=agentdata"));
            assert!(args.contains(&"if=none,id=data,format=qcow2,file=data.qcow2"));
            assert!(args.contains(&SOCKET));
            assert_eq!(
                args.iter()
                    .any(|arg| arg.contains("path,,with spaces/code.fd")),
                machine == "virt"
            );
            assert!(args.windows(2).any(|v| v == ["-accel", accel]));
        }
        Ok(())
    }
}
