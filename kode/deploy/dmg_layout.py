"""Write and check the single-leaf Finder DS_Store used by the Kode DMG."""
import io
import os
from pathlib import Path
import plistlib
import struct
import subprocess
import sys

BACKGROUND = ".background/background.png"
ICON = ".VolumeIcon.icns"
FINDER_INFO = "com.apple.FinderInfo"
CUSTOM_ICON = 0x0400
PAGE_SIZE = 4096
WINDOW = {
    "WindowBounds": "{{100, 100}, {660, 420}}",
    "ShowToolbar": False, "ShowSidebar": False, "ContainerShowSidebar": False,
    "ShowStatusBar": False, "ShowPathbar": False, "ShowTabView": False,
}
ICON_VIEW = {
    "viewOptionsVersion": 1, "backgroundType": 2, "arrangeBy": "none",
    "iconSize": 96.0, "textSize": 13.0, "labelOnBottom": True,
    "showIconPreview": True, "showItemInfo": False,
    "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0,
    "scrollPositionX": 0.0, "scrollPositionY": 0.0,
}
POSITIONS = {"Applications": (480, 205), "Kode.app": (180, 205)}


def integers(*values):
    return struct.pack(f">{len(values)}I", *values)


def records(alias):
    result = {
        (".", b"bwsp"): (b"blob", plistlib.dumps(WINDOW, fmt=plistlib.FMT_BINARY)),
        (".", b"icvl"): (b"type", b"icnv"),
        (".", b"icvp"): (b"blob", plistlib.dumps(
            dict(ICON_VIEW, backgroundImageAlias=alias), fmt=plistlib.FMT_BINARY)),
        (".", b"vSrn"): (b"long", integers(1)),
    }
    for name, (x, y) in POSITIONS.items():
        result[name, b"Iloc"] = b"blob", integers(x, y, 0xFFFFFFFF, 0xFFFF0000)
    return result


def encode_store(alias):
    entries = records(alias)
    leaf = bytearray(integers(0, len(entries)))
    for (name, key), (kind, value) in sorted(entries.items()):
        encoded = name.encode("utf-16-be")
        leaf += integers(len(encoded) // 2) + encoded + key + kind
        if kind == b"blob":
            leaf += integers(len(value))
        leaf += value
    if len(leaf) > PAGE_SIZE:
        raise ValueError("DMG layout exceeds a single DS_Store leaf")

    # Buddy allocator addresses are relative to byte 4. Block addresses
    # encode log2(size) in their low five bits. See ds-store.readthedocs.io.
    directory, superblock, page = 2048, 32, 4096
    allocator = integers(3, 0, directory | 11, superblock | 5, page | 12)
    allocator += bytes(253 * 4)
    allocator += integers(1) + b"\x04DSDB" + integers(1)
    for width in range(32):
        if 6 <= width <= 30 and width not in (11, 12):
            allocator += integers(1, 1 << width)
        else:
            allocator += integers(0)

    data = bytearray(4 + page + PAGE_SIZE)
    data[:36] = struct.pack(
        ">I4sIII16s", 1, b"Bud1", directory, len(allocator), directory,
        bytes.fromhex("0000100c000000870000200b00000000"),
    )
    data[4 + directory:4 + directory + len(allocator)] = allocator
    data[4 + superblock:4 + superblock + 20] = integers(2, 0, len(entries), 1, PAGE_SIZE)
    data[4 + page:4 + page + len(leaf)] = leaf
    return data


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_store(data):
    """Follow the allocator and DSDB pointers and decode the generated leaf."""
    version, magic, root, size, duplicate = struct.unpack_from(">I4sIII", data)
    require((version, magic, root) == (1, b"Bud1", duplicate), "Invalid DS_Store header")
    directory = io.BytesIO(data[4 + root:4 + root + size])

    def number(stream):
        return struct.unpack(">I", stream.read(4))[0]

    count = number(directory)
    require(count == 3, "Unexpected DS_Store block count")
    directory.read(4)
    addresses = [number(directory) for _ in range(count)]
    directory.read((256 - count) * 4)
    require(number(directory) == 1 and directory.read(5) == b"\x04DSDB",
            "Missing DS_Store DSDB superblock")

    def block(index):
        address = addresses[index]
        start = 4 + (address & ~31)
        return data[start:start + (1 << (address & 31))]

    page, depth, count, pages, page_size = struct.unpack_from(">5I", block(number(directory)))
    require((depth, pages, page_size) == (0, 1, PAGE_SIZE), "Unexpected DS_Store tree")
    leaf = io.BytesIO(block(page))
    require(number(leaf) == 0 and number(leaf) == count, "Invalid DS_Store leaf")
    entries = {}
    for _ in range(count):
        name = leaf.read(2 * number(leaf)).decode("utf-16-be")
        key, kind = leaf.read(4), leaf.read(4)
        require(kind in (b"blob", b"long", b"type"), "Unexpected DS_Store record type")
        length = number(leaf) if kind == b"blob" else 4
        value = leaf.read(length)
        require(len(value) == length and (name, key) not in entries, "Invalid DS_Store record")
        entries[name, key] = kind, value
    return entries


def check_store(data):
    entries = read_store(data)
    view = plistlib.loads(entries[".", b"icvp"][1])
    alias = view["backgroundImageAlias"]
    require(isinstance(alias, bytes) and len(alias) >= 150, "Invalid Finder background alias")
    for key, expected in records(alias).items():
        require(entries.get(key) == expected, f"Unexpected DMG layout record {key}")
    return alias


def write_layout(volume, alias_tool):
    background = volume / BACKGROUND
    alias = subprocess.check_output([alias_tool, "create", volume, background])
    (volume / ".DS_Store").write_bytes(encode_store(alias))
    result = subprocess.run(["xattr", "-px", FINDER_INFO, volume], capture_output=True, text=True)
    if result.returncode and "No such xattr" not in result.stderr:
        raise ValueError(result.stderr.strip())
    info = bytearray.fromhex(result.stdout) if result.returncode == 0 else bytearray(32)
    struct.pack_into(">H", info, 8, struct.unpack_from(">H", info, 8)[0] | CUSTOM_ICON)
    subprocess.run(["xattr", "-wx", FINDER_INFO, info.hex(), volume], check=True)


def check_layout(volume, alias_tool):
    require((volume / "Kode.app").is_dir(), "Missing Kode.app")
    applications = volume / "Applications"
    require(applications.is_symlink() and os.readlink(applications) == "/Applications",
            "Invalid Applications symlink")
    background = volume / BACKGROUND
    image = subprocess.check_output(["sips", "-g", "format", "-g", "pixelWidth", "-g",
                                     "pixelHeight", str(background)], text=True)
    properties = {line.strip() for line in image.splitlines()[1:]}
    require({"format: png", "pixelWidth: 1320", "pixelHeight: 840"} <= properties,
            "Expected a 1320 × 840 PNG background")
    icon = (volume / ICON).read_bytes()
    require(icon[:8] == b"icns" + integers(len(icon)) and len(icon) > 8, "Invalid volume icon")
    info = bytes.fromhex(subprocess.check_output(["xattr", "-px", FINDER_INFO, volume], text=True))
    require(struct.unpack_from(">H", info, 8)[0] & CUSTOM_ICON, "Missing HasCustomIcon flag")
    alias = check_store((volume / ".DS_Store").read_bytes())
    subprocess.run([alias_tool, "verify", volume, background], input=alias, check=True)


if __name__ == "__main__":
    action, volume, alias_tool = sys.argv[1:]
    {"write": write_layout, "verify": check_layout}[action](Path(volume), alias_tool)
