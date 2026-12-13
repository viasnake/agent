use std::{env, path::PathBuf, process::Command};

fn git(args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .output()
        .expect("Git is required");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let mut refs = vec!["HEAD".to_owned()];
    let head = git(&["rev-parse", "--symbolic-full-name", "HEAD"]);
    if head != "HEAD" {
        refs.push(head);
    }
    for name in refs {
        let path = git(&["rev-parse", "--git-path", &name]);
        if std::path::Path::new(&path).exists() {
            println!("cargo:rerun-if-changed={path}");
        } else {
            println!(
                "cargo:rerun-if-changed={}",
                git(&["rev-parse", "--git-path", "packed-refs"])
            );
        }
    }
    let revision = git(&["rev-parse", "HEAD"]);
    println!("cargo:rustc-env=AGENT_REVISION={revision}");
    let archive = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("agent.tar.gz");
    git(&[
        "-c",
        "core.autocrlf=false",
        "-C",
        "..",
        "archive",
        "--format=tar.gz",
        "-o",
        archive.to_str().unwrap(),
        &revision,
        "--",
        "build.mjs",
        "install",
        "package.json",
        "package-lock.json",
        "src",
        "tsconfig.json",
        "tsconfig.build.json",
        "web",
    ]);
}
