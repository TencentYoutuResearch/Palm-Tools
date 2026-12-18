use anyhow::{ensure, Result};
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};

/// Stream either generation of runtime archives without expanding into RAM.
pub fn archive_reader(path: &Path) -> Result<Box<dyn Read>> {
    let file = File::open(path)?;
    if path.extension().is_some_and(|ext| ext == "zst") {
        Ok(Box::new(zstd::Decoder::new(file)?))
    } else {
        Ok(Box::new(file))
    }
}

pub(super) fn compress(path: &Path) -> Result<PathBuf> {
    let dest = path.with_extension("sqlite.zst");
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    let mut encoder = zstd::Encoder::new(tmp.as_file_mut(), 1)?;
    encoder.include_checksum(true)?;
    io::copy(&mut File::open(path)?, &mut encoder)?;
    encoder.finish()?.sync_all()?;
    let mut original = File::open(path)?;
    let mut decoded = zstd::Decoder::new(File::open(tmp.path())?)?;
    let mut a = [0; 32768];
    let mut b = [0; 32768];
    loop {
        let n = original.read(&mut a)?;
        if n == 0 {
            ensure!(decoded.read(&mut b)? == 0, "long archive");
            break;
        }
        decoded.read_exact(&mut b[..n])?;
        ensure!(a[..n] == b[..n], "archive verification failed");
    }
    tmp.persist_noclobber(&dest)?;
    #[cfg(unix)]
    File::open(path.parent().unwrap())?.sync_all()?;
    fs::remove_file(path)?;
    Ok(dest)
}

#[test]
fn roundtrip_both_formats() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("test.sqlite");
    let bytes = vec![7; 100001];
    fs::write(&path, &bytes)?;
    for compressed in [false, true] {
        let file = if compressed {
            compress(&path)?
        } else {
            path.clone()
        };
        let mut output = Vec::new();
        archive_reader(&file)?.read_to_end(&mut output)?;
        assert_eq!(output, bytes);
    }
    Ok(())
}
