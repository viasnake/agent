use crate::{Config, storage};
use anyhow::{Result, ensure};
use libmkiso::{FilenamePolicy, IsoOptions, write_iso9660_with_options};
use std::{fs, path::Path};

pub fn empty_disk(id: &str) -> [u8; 1536] {
    let mut data = [0; 1536];
    let marker = format!("agent-empty-{id}");
    data[1024..1024 + marker.len()].copy_from_slice(marker.as_bytes());
    data
}

pub fn create(dir: &Path, config: &Config) -> Result<()> {
    let iso = dir.join("seed.iso");
    ensure!(storage::absent(&iso)?, "seed already exists");
    let source = tempfile::tempdir_in(dir)?;
    let block = |s: &str| s.trim().replace('\n', "\n      ");
    let user = include_str!("../guest/cloud-init.yaml")
        .replace(
            "@VOLUME@",
            &block(include_str!("../guest/data.sh")).replace("@ID@", &config.id),
        )
        .replace(
            "@CONTROL@",
            &block(include_str!("../guest/control.sh"))
                .replace("@PORT@", &config.resources.port.to_string()),
        );
    fs::write(source.path().join("user-data"), user)?;
    fs::write(
        source.path().join("meta-data"),
        format!("instance-id: {}\nlocal-hostname: agent\n", config.id),
    )?;
    write_iso9660_with_options(
        source.path(),
        &iso,
        &IsoOptions {
            volume_label: "CIDATA".into(),
            filename_policy: FilenamePolicy::Mangle,
            rock_ridge: true,
            joliet: true,
            ..Default::default()
        },
    )?;
    Ok(())
}

#[test]
fn seed_identity_and_volume() -> Result<()> {
    use libmkiso::{IsoNamespace, IsoReadOptions, IsoReader};
    let dir = tempfile::tempdir()?;
    let mut config = Config::new("aarch64", Default::default())?;
    config.resources.port = 18081;
    create(dir.path(), &config)?;
    let path = dir.path().join("seed.iso");
    let iso = fs::read(&path)?;
    assert_eq!(&iso[16 * 2048 + 40..16 * 2048 + 46], b"CIDATA");
    let mut reader = IsoReader::open_with_options(
        std::io::Cursor::new(&iso),
        IsoReadOptions {
            namespace: IsoNamespace::RockRidge,
            ..Default::default()
        },
    )?;
    let mut read = |name| {
        let pos = reader
            .entries()
            .iter()
            .position(|e| e.name == name)
            .unwrap();
        String::from_utf8(reader.read_entry(pos, 65536).unwrap()).unwrap()
    };
    assert!(read("meta-data").contains(&format!("instance-id: {}\n", config.id)));
    let user = read("user-data");
    let marker = format!("agent-empty-{}", config.id);
    assert!(user.contains(&marker) && user.contains("ui=18081\n"));
    assert_eq!(
        &empty_disk(&config.id)[1024..1024 + marker.len()],
        marker.as_bytes()
    );
    assert!(create(dir.path(), &config).is_err());
    assert_eq!(fs::read(path)?, iso);
    Ok(())
}
