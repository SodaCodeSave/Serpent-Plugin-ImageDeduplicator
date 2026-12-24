#!/usr/bin/env python3</arg_key:6124c78e><arg_value:6124c78e>"""Package the finished plugin into a flat Serpent Release ZIP and SHA256SUMS."""

import hashlib
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
TOP_FILES = ("serpent-plugin.json", "README.md", "README.zh-CN.md", "README.en.md", "LICENSE")
ENTRY_DIR = "entry"


def main() -> int:
    manifest = json.loads((ROOT / "serpent-plugin.json").read_text(encoding="utf-8"))
    plugin_id = manifest["id"]
    version = manifest["version"]
    entry = manifest["runtime"]["entry"]
    if not entry.startswith(ENTRY_DIR + "/"):
        raise ValueError(f"runtime.entry must live under {ENTRY_DIR}/: {entry}")

    DIST.mkdir(exist_ok=True)
    zip_path = DIST / f"{plugin_id}-{version}-any.zip"
    files = [(ROOT / name, name) for name in TOP_FILES]
    files += [
        (path, path.relative_to(ROOT).as_posix())
        for path in sorted((ROOT / ENTRY_DIR).rglob("*"))
        if path.is_file() and not path.is_symlink()
    ]
    if not any(rel == entry for _, rel in files):
        raise ValueError(f"runtime.entry not packaged: {entry}")

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, rel in files:
            if rel.startswith(("./", "/")) or "\\" in rel or ".." in rel.split("/"):
                raise ValueError(f"invalid ZIP entry path: {rel}")
            archive.write(path, rel)

    digest = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    (DIST / "SHA256SUMS").write_text(f"{digest}  {zip_path.name}\n", encoding="utf-8")
    print(f"PACKED {zip_path.name} ({zip_path.stat().st_size} bytes, {len(files)} files)")
    print(f"SHA256 {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
