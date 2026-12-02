"""Regenerate CUA_COMPONENT_NOTICES from the pinned Cargo.lock and verified registry archives.

Run with Python 3.11+ and a directory for cached .crate files:
    python3 scripts/generate-cua-component-notices.py /tmp/cua-crates [Cargo.lock]
Review the resulting notice and refresh its digest in native/CUA_PIN.json before staging.
"""

import hashlib
import io
import json
import re
import sys
import tarfile
import tomllib
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

NATIVE = Path(__file__).resolve().parents[1] / "packages/experimental/desktop-operation/native"
LOCK_SHA256 = "ef3c145f2739efeff6d289511813aa92a544c1aea538fc5e5583481402cecf25"
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"
NOTICE_NAME = re.compile(r"^(licen[cs]e|copying|copyright|notice)(?:$|[-._])", re.I)


def download(url):
    with urllib.request.urlopen(url, timeout=60) as response:
        return response.read()


def check_digest(data, expected, name):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"Digest mismatch for {name}")


def read_component(package, cache):
    """Read packaged license metadata without extracting files onto the host."""
    name, version = package["name"], package["version"]
    if "source" not in package:
        return name, version, "workspace", {}, []
    if package["source"] != REGISTRY:
        raise ValueError(f"Unrecognized source for {name} {version}")
    basename = f"{name}-{version}"
    path = cache / f"{basename}.crate"
    raw = path.read_bytes() if path.exists() else download(f"https://static.crates.io/crates/{name}/{path.name}")
    check_digest(raw, package["checksum"], basename)
    if not path.exists():
        path.write_bytes(raw)
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
        manifest = tomllib.loads(archive.extractfile(f"{basename}/Cargo.toml").read().decode())["package"]
        if (manifest["name"], manifest["version"]) != (name, version):
            raise ValueError(f"Manifest mismatch for {basename}")
        notices = {}
        license_file = manifest.get("license-file")
        for entry in archive:
            rel = entry.name.removeprefix(f"{basename}/")
            if not entry.isfile():
                continue
            if rel == license_file or rel.startswith("LICENSES/") or ("/" not in rel and NOTICE_NAME.match(rel)):
                text = archive.extractfile(entry).read().decode("utf-8-sig")
                notices[rel] = "\n".join(line.rstrip() for line in text.splitlines()).strip()
        license_id = manifest.get("license") or license_file
        if not license_id:
            raise ValueError(f"Missing license declaration for {basename}")
        return name, version, license_id, notices, manifest.get("authors", [])


def main(cache, lock_file=None):
    cache.mkdir(parents=True, exist_ok=True)
    tag = json.loads((NATIVE / "CUA_PIN.json").read_text())["releaseTag"]
    source = f"https://github.com/trycua/cua/tree/{tag}/libs/cua-driver/rust"
    lock_url = f"https://raw.githubusercontent.com/trycua/cua/{tag}/libs/cua-driver/rust/Cargo.lock"
    lock = lock_file.read_bytes() if lock_file else download(lock_url)
    check_digest(lock, LOCK_SHA256, "Cargo.lock")
    packages = sorted(tomllib.loads(lock.decode())["package"], key=lambda item: (item["name"], item["version"]))
    with ThreadPoolExecutor(max_workers=8) as pool:
        components = list(pool.map(lambda p: read_component(p, cache), packages))

    lines = [
        f"Cua Driver component notices | {tag}", "",
        f"Upstream source and lockfile: {source}", f"Cargo.lock SHA-256: {LOCK_SHA256}",
        f"This inventory covers all {len(packages)} locked Rust packages across targets and build configurations.",
        "The Cua workspace uses the accompanying CUA_LICENSE. Registry component terms and notices follow.", "",
        "MPL-2.0 components and corresponding source",
        "Source for each unmodified version is available from its linked registry archive.",
        "License: https://www.mozilla.org/MPL/2.0/", "",
    ]
    for name, version, license_id, _, _ in components:
        if license_id == "MPL-2.0":
            lines.append(f"{name} {version}  https://static.crates.io/crates/{name}/{name}-{version}.crate")
    lines.extend(["", "Locked components", ""])
    texts = {}
    for package, (name, version, license_id, notices, authors) in zip(packages, components, strict=True):
        if license_id == "workspace":
            lines.append(f"{name} {version} | Cua workspace | {source}")
            continue
        lines.extend([f"{name} {version} | {license_id}", f"https://crates.io/crates/{name}/{version}",
                      f"Archive SHA-256: {package['checksum']}"])
        if authors:
            lines.append("Authors: " + ", ".join(authors))
        for filename, text in sorted(notices.items()):
            index = texts.setdefault(text, len(texts) + 1)
            lines.append(f"{filename}: [{index}]")
        lines.append("")
    for text, index in texts.items():
        lines.extend([f"[{index}]", text, ""])
    (NATIVE / "CUA_COMPONENT_NOTICES").write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
