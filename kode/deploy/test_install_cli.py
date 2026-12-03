"""Unit and integration tests for deploy/install-cli.sh."""
import hashlib
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile
import unittest


SCRIPT_PATH = Path(__file__).with_name("install-cli.sh").resolve()


class InstallCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="kode-install-cli-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.release_dir = self.root / "release"
        self.install_dir = self.root / "bin"
        self.release_dir.mkdir()

    def build_mock_archive(self, target: str, version: str = "0.2.99") -> Path:
        staging = self.root / f"stage-{target}"
        staging.mkdir(parents=True, exist_ok=True)
        for name in ("kode", "kode-memory", "kode-memory-mcp"):
            binary = staging / name
            binary.write_text(
                f"#!/bin/sh\nif [ \"${{1:-}}\" = \"--version\" ]; then echo '{name} {version}'; exit 0; fi\necho '{name}-ok'\n"
            )
            binary.chmod(stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH)
        archive = self.release_dir / f"kode-cli-{target}.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            for name in ("kode", "kode-memory", "kode-memory-mcp"):
                tar.add(staging / name, arcname=name)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        checksums = self.release_dir / "kode-cli-sha256sums.txt"
        existing = checksums.read_text() if checksums.exists() else ""
        checksums.write_text(existing + f"{digest}  {archive.name}\n")
        return archive

    def run_installer(self, *args: str, env_extra: dict | None = None) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        env["KODE_RELEASE_BASE_URL"] = f"file://{self.release_dir}"
        if env_extra:
            env.update(env_extra)
        return subprocess.run(
            ["sh", str(SCRIPT_PATH), "--install-dir", str(self.install_dir), *args],
            env=env,
            capture_output=True,
            text=True,
        )

    def detect_host_target(self) -> str:
        probe = subprocess.run(
            ["sh", "-c", f". '{SCRIPT_PATH}' --help >/dev/null 2>&1 || true"],
            capture_output=True,
            text=True,
        )
        _ = probe
        uname_s = subprocess.check_output(["uname", "-s"], text=True).strip()
        uname_m = subprocess.check_output(["uname", "-m"], text=True).strip()
        if uname_s == "Darwin":
            if uname_m == "x86_64":
                arm64 = subprocess.run(
                    ["sysctl", "-n", "hw.optional.arm64"], capture_output=True, text=True
                )
                if arm64.returncode == 0 and arm64.stdout.strip() == "1":
                    uname_m = "arm64"
            return "aarch64-apple-darwin" if uname_m in ("arm64", "aarch64") else "x86_64-apple-darwin"
        return "aarch64-unknown-linux-gnu" if uname_m in ("arm64", "aarch64") else "x86_64-unknown-linux-gnu"

    def test_installs_verified_archive_and_prints_path_hint(self):
        target = self.detect_host_target()
        self.build_mock_archive(target, version="0.2.16")
        res = self.run_installer(env_extra={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"})
        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertIn("kode 0.2.16", res.stdout)
        self.assertIn(f'export PATH="{self.install_dir}:$PATH"', res.stdout)
        for name in ("kode", "kode-memory", "kode-memory-mcp"):
            installed = self.install_dir / name
            self.assertTrue(installed.is_file())
            out = subprocess.check_output([str(installed), "--version"], text=True).strip()
            self.assertEqual(out, f"{name} 0.2.16")

    def test_rejects_tampered_archive_checksum(self):
        target = self.detect_host_target()
        archive = self.build_mock_archive(target)
        archive.write_bytes(archive.read_bytes() + b"corrupted")
        res = self.run_installer()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("SHA-256 mismatch", res.stderr)
        self.assertFalse((self.install_dir / "kode").exists())

    def test_idempotent_upgrade_overwrites_existing_binaries(self):
        target = self.detect_host_target()
        self.build_mock_archive(target, version="0.2.15")
        first = self.run_installer()
        self.assertEqual(first.returncode, 0, msg=first.stderr)

        (self.release_dir / "kode-cli-sha256sums.txt").unlink()
        self.build_mock_archive(target, version="0.2.16")
        second = self.run_installer()
        self.assertEqual(second.returncode, 0, msg=second.stderr)
        out = subprocess.check_output([str(self.install_dir / "kode"), "--version"], text=True).strip()
        self.assertEqual(out, "kode 0.2.16")


if __name__ == "__main__":
    unittest.main()
