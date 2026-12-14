"""Exercise the Finder store and the same DMG assembly used by release."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import dmg_layout


class StoreTests(unittest.TestCase):
    def test_single_leaf_round_trip(self):
        alias = bytes(range(150))
        store = dmg_layout.encode_store(alias)
        self.assertEqual(store, dmg_layout.encode_store(alias))
        self.assertEqual(dmg_layout.check_store(store), alias)

    def test_rejects_incorrect_icon_location(self):
        store = dmg_layout.encode_store(bytes(150))
        original = dmg_layout.integers(180, 205, 0xFFFFFFFF, 0xFFFF0000)
        store = store.replace(original, dmg_layout.integers(181, 205, 0xFFFFFFFF, 0xFFFF0000))
        with self.assertRaisesRegex(ValueError, "Kode.app.*Iloc"):
            dmg_layout.check_store(store)

    def test_rejects_oversize_layout(self):
        with self.assertRaisesRegex(ValueError, "single DS_Store leaf"):
            dmg_layout.encode_store(bytes(4096))


@unittest.skipUnless(sys.platform == "darwin", "requires macOS disk image tools")
class DiskImageTests(unittest.TestCase):
    def test_build_and_remount_with_native_background_alias(self):
        script = Path(__file__).with_name("electron-dmg.sh")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app = root / "Kode.app"
            (app / "Contents").mkdir(parents=True)
            (app / "Contents" / "Info.plist").write_bytes(
                b'<?xml version="1.0"?><plist version="1.0"><dict/></plist>')
            image = root / "Kode installer.dmg"
            env = dict(os.environ, CI="true")
            subprocess.run(["bash", script, "build", app, image], env=env, check=True)
            # The verifier attaches the final image at a different mountpoint.
            subprocess.run(["bash", script, "verify", image], env=env, check=True)
            subprocess.run(["hdiutil", "verify", image], check=True)


if __name__ == "__main__":
    unittest.main()
