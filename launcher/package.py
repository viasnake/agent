"""Build the native desktop release from a clean checkout on Windows or macOS."""

import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import zipfile


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def notices(targets, destination):
    texts = {}
    packages = {}
    for target in targets:
        deps = subprocess.check_output(
            ["cargo", "tree", "--locked", "--target", target, "--prefix", "none",
             "--edges", "normal,build"], encoding="utf-8"
        )
        names = {line.split(" (")[0] for line in deps.splitlines()}
        metadata = subprocess.check_output(
            ["cargo", "metadata", "--locked", "--format-version", "1",
             "--filter-platform", target]
        )
        for package in json.loads(metadata)["packages"]:
            name = f"{package['name']} v{package['version']}"
            if name in names and package["source"]:
                packages[name] = package

    lines = ["Rust dependencies", ""]
    for name, package in sorted(packages.items()):
        lines.append(f"{name}  {package['license'] or package['license_file']}")
        for path in Path(package["manifest_path"]).parent.iterdir():
            if not path.name.lower().startswith(
                ("license", "licence", "copying", "copyright", "notice", "fonts")
            ):
                continue
            for file in [path] if path.is_file() else sorted(path.rglob("*")):
                if file.is_file() and file.suffix.lower() in (
                    "", ".txt", ".md", ".html", ".rst", ".apache", ".mit", ".unicode"
                ):
                    text = file.read_text(encoding="utf-8", errors="replace").strip()
                    if text:
                        texts.setdefault(text, []).append(f"{name}  {file.name}")
    for text, labels in texts.items():
        lines.extend(["", "-" * 60, *labels, "", text])
    destination.write_text("\n".join(lines) + "\n", encoding="utf-8")


def mac_app(root, targets, version):
    app = root / "Agent.app"
    contents = app / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    (contents / "Info.plist").write_bytes(plistlib.dumps(dict(
        CFBundleExecutable="agent-gui", CFBundleName="Agent",
        CFBundleIdentifier="com.viasnake.agent", CFBundlePackageType="APPL",
        CFBundleShortVersionString=version, CFBundleVersion=version,
        CFBundleDevelopmentRegion="ja", NSHighResolutionCapable=True,
    )))
    for binary in [root / "agent", contents / "MacOS/agent-gui"]:
        inputs = [Path("target", t, "release", binary.name) for t in targets]
        run("lipo", "-create", *inputs, "-output", binary)
        run("lipo", binary, "-verify_arch", "arm64", "x86_64")
    for path in [root / "agent", app]:
        run("codesign", "--force", "--sign", "-", path)
        run("codesign", "--verify", "--strict", "--all-architectures", path)


def smoke_test(cli, home):
    run(cli, "--help")
    env = dict(os.environ, HOME=str(home), LOCALAPPDATA=str(home), PATH="")
    if os.name == "nt":
        env["ProgramFiles"] = str(home)
    run(cli, "status", env=env)
    probe = subprocess.run([cli, "doctor"], env=env, capture_output=True, timeout=240)
    sys.stdout.buffer.write(probe.stdout + probe.stderr)
    # macOS runners without nested virtualization can only run the TCG check.
    if probe.returncode and not (
        sys.platform == "darwin" and b"HV_UNSUPPORTED" in probe.stderr
    ):
        probe.check_returncode()
    for runtime in home.rglob("qemu-portable-*"):
        if not runtime.is_dir():
            continue
        suffix = ".exe" if os.name == "nt" else ""
        run(runtime / "bin" / ("qemu-img" + suffix), "--version")
        if not probe.returncode:
            # Doctor already created a virtio NIC and shut down via QMP.
            continue
        arm = "arm64" in runtime.name
        system = "qemu-system-aarch64" if arm else "qemu-system-x86_64"
        run(runtime / "bin" / (system + suffix), "-L", runtime / "share/qemu",
            "-machine", "virt" if arm else "q35", "-accel", "tcg", "-S",
            "-display", "none", "-serial", "none", "-monitor", "stdio",
            "-netdev", "user,id=net0", "-device", "virtio-net-pci,netdev=net0",
            input=b"quit\n", timeout=30)


def main(tag):
    os.chdir(Path(__file__).resolve().parent)
    version = json.loads(Path("../package.json").read_bytes())["version"]
    manifest = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--format-version", "1", "--no-deps"]
    ))
    if tag != f"v{version}" or manifest["packages"][0]["version"] != version:
        sys.exit("The release tag and both package versions must match.")
    if sys.platform == "darwin":
        targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"]
        name = "Agent-macOS-Universal"
    elif sys.platform == "win32":
        targets = ["x86_64-pc-windows-msvc"]
        name = "Agent-Windows-x64"
    else:
        sys.exit("Run on Windows x64 or macOS.")
    run("rustup", "target", "add", *targets)
    run("cargo", "build", "--locked", "--release", *[f"--target={t}" for t in targets])
    output = Path("../dist")
    output.mkdir(exist_ok=True)
    archive = output / f"{name}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / name
        root.mkdir()
        if os.name == "nt":
            for exe in ["agent.exe", "agent-gui.exe"]:
                shutil.copy2(Path("target", targets[0], "release", exe), root)
        else:
            mac_app(root, targets, version)
        smoke_test(root / ("agent.exe" if os.name == "nt" else "agent"), Path(tmp))
        shutil.copyfile("../README.md", root / "README.md")
        notices(targets, root / "THIRD-PARTY-NOTICES.txt")
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as package:
            for path in sorted(root.rglob("*")):
                package.write(path, path.relative_to(tmp))
        with zipfile.ZipFile(archive) as package:
            if package.testzip() is not None:
                sys.exit("Archive verification failed.")


if __name__ == "__main__":
    main(sys.argv[1])
