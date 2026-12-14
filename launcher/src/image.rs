use crate::{
    digest,
    storage::{absent, regular},
};
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use ureq::{
    Agent,
    tls::{RootCerts, TlsConfig, TlsProvider},
};

struct Image<'a> {
    size: u64,
    hash: &'a str,
}

pub fn fedora(home: &Path, arch: &str, report: &dyn Fn(&str)) -> Result<PathBuf> {
    // Fedora-Cloud-45-1.4-<arch>-CHECKSUM
    let image = match arch {
        "x86_64" => Image {
            size: 606732288,
            hash: "50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0",
        },
        "aarch64" => Image {
            size: 596705280,
            hash: "1632acc8bc14d45b6c9596a0acc71b070d3748d1abdcf1a519be5c983bb0286c",
        },
        _ => bail!("unsupported Fedora architecture"),
    };
    let name = format!("Fedora-Cloud-Base-Generic-45-1.4.{arch}.qcow2");
    let path = home.join(&name);
    if !absent(&path)? {
        ensure!(
            regular(&path)? == image.size && digest(&path)? == image.hash,
            "invalid cached image, review {}",
            path.display()
        );
        return Ok(path);
    }
    let suffix = format!("/pub/fedora/linux/releases/45/Cloud/{arch}/images/{name}");
    let primary = format!("https://dl.fedoraproject.org{suffix}");
    let mirror = format!("https://download.fedoraproject.org{suffix}");
    let client = Agent::config_builder()
        .https_only(true)
        .max_redirects(6)
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .new_agent();
    report(&format!("Downloading {name}"));
    image.download(
        &client,
        &path,
        &[&primary, &mirror, &primary, &mirror],
        report,
    )?;
    Ok(path)
}

impl Image<'_> {
    fn download(
        &self,
        client: &Agent,
        path: &Path,
        urls: &[&str],
        report: &dyn Fn(&str),
    ) -> Result<()> {
        let partial = path.with_added_extension("part");
        let deadline = Instant::now() + Duration::from_secs(1800);
        let mut last = anyhow::anyhow!("no image source");
        for (i, url) in urls.iter().enumerate() {
            let offset = if absent(&partial)? {
                0
            } else {
                regular(&partial)?
            };
            ensure!(
                offset <= self.size,
                "invalid partial image, review {}",
                partial.display()
            );
            if offset < self.size {
                if i > 0 {
                    report(&format!(
                        "Retrying Fedora download ({}/{}) after {last}",
                        i + 1,
                        urls.len()
                    ));
                    std::thread::sleep(Duration::from_secs(1 << (i - 1)));
                }
                let timeout = deadline
                    .checked_duration_since(Instant::now())
                    .context("download timed out")?;
                let req = client
                    .get(*url)
                    .config()
                    .timeout_global(Some(timeout))
                    .build()
                    .header("Accept-Encoding", "identity");
                let req = if offset > 0 {
                    req.header("Range", format!("bytes={offset}-"))
                } else {
                    req
                };
                let response = match req.call() {
                    Ok(v) => v,
                    Err(e) => {
                        last = e.into();
                        continue;
                    }
                };
                if let Err(e) = self.receive(response, &partial, offset, report) {
                    last = e;
                    continue;
                }
            }
            if digest(&partial)? == self.hash {
                ensure!(absent(path)?, "cached image already exists");
                fs::rename(&partial, path)?;
                return Ok(());
            }
            fs::remove_file(&partial)?;
            last = anyhow::anyhow!("Fedora SHA-256 mismatch, discarded partial image");
        }
        Err(last)
    }

    fn receive(
        &self,
        mut response: ureq::http::Response<ureq::Body>,
        path: &Path,
        offset: u64,
        report: &dyn Fn(&str),
    ) -> Result<()> {
        let mut received = match response.status().as_u16() {
            200 => 0,
            206 => {
                let range = format!("bytes {offset}-{}/{}", self.size - 1, self.size);
                ensure!(
                    response
                        .headers()
                        .get("Content-Range")
                        .is_some_and(|r| r == &range),
                    "wrong Content-Range, expected {range}"
                );
                offset
            }
            status => bail!("unexpected HTTP status {status}"),
        };
        if let Some(length) = response.headers().get("Content-Length") {
            ensure!(
                length.to_str()?.parse::<u64>()? == self.size - received,
                "incorrect Content-Length"
            );
        }
        let mut out = if received == 0 {
            if !absent(path)? {
                fs::remove_file(path)?;
            }
            File::create_new(path)?
        } else {
            File::options().append(true).open(path)?
        };
        let mut reader = response.body_mut().as_reader().take(self.size - received);
        let mut buf = [0; 65536];
        let mut previous = None;
        while received < self.size {
            let count = reader.read(&mut buf)?;
            if count == 0 {
                break;
            }
            out.write_all(&buf[..count])?;
            received += count as u64;
            let percent = 100 * received / self.size;
            if previous != Some(percent) {
                report(&format!("Fedora Cloud  {percent}%"));
                previous = Some(percent);
            }
        }
        out.sync_all()?;
        ensure!(
            received == self.size,
            "received {received} of {} bytes",
            self.size
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn resume_and_verify_downloads() -> Result<()> {
        let home = tempfile::tempdir()?;
        let path = home.path().join("disk.qcow2");
        let partial = path.with_added_extension("part");
        let hash = format!("{:x}", Sha256::digest(b"abcdefgh"));
        let image = Image {
            size: 8,
            hash: &hash,
        };
        let client = Agent::config_builder().proxy(None).build().new_agent();
        let download = |response, range| {
            let (url, server) = crate::tests::server(response);
            let result = image.download(&client, &path, &[&url], &|_| {});
            let request = server.join().unwrap().to_ascii_lowercase();
            assert_eq!(request.contains("range: bytes=3-"), range);
            result
        };
        assert!(download("200 OK\r\nContent-Length: 8\r\n\r\nabcdefgX", false).is_err());
        assert!(!partial.exists() && !path.exists());
        assert!(download("200 OK\r\nContent-Length: 8\r\n\r\nabc", false).is_err());
        assert_eq!(fs::read(&partial)?, b"abc");
        assert!(
            download(
                "206 Partial Content\r\nContent-Range: bytes 2-6/8\r\n\r\ncdefg",
                true
            )
            .is_err()
        );
        assert_eq!(fs::read(&partial)?, b"abc");
        download(
            "206 Partial Content\r\nContent-Range: bytes 3-7/8\r\n\r\ndefgh",
            true,
        )?;
        assert_eq!(fs::read(&path)?, b"abcdefgh");
        assert!(!partial.exists());
        fs::remove_file(&path)?;
        fs::write(&partial, "abc")?;
        download("200 OK\r\nContent-Length: 8\r\n\r\nabcdefgh", true)?;
        assert_eq!(fs::read(path)?, b"abcdefgh");
        Ok(())
    }

    #[test]
    fn bad_cache_stays_untouched() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir
            .path()
            .join("Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2");
        fs::write(&file, "bad")?;
        assert!(fedora(dir.path(), "x86_64", &|_| {}).is_err());
        assert_eq!(fs::read(file)?, b"bad");
        Ok(())
    }
}
