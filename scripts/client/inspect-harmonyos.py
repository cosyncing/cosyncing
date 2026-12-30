"""Verify the entry module and retain the actual HAP nested in the APP."""

import json
import shutil
import sys
from pathlib import Path
from zipfile import ZipFile


def inspect_entry(path: Path, version: str, build: int) -> None:
    with ZipFile(path) as hap:
        manifest = json.loads(hap.read("module.json"))
        app = manifest["app"]
        if (app["bundleName"], app["versionName"], app["versionCode"]) != (
            "com.cosyncing.client", version, build
        ):
            raise ValueError("Unexpected HarmonyOS app identity or version")
        module = manifest["module"]
        if module["type"] != "entry" or module["name"] != "entry":
            raise ValueError("Missing HarmonyOS entry module")
        if not hap.getinfo("ets/modules.abc").file_size:
            raise ValueError("Missing compiled ArkTS")
        for lib in ("app", "flutter", "sqlite3", "pdfium"):
            name = f"libs/arm64-v8a/lib{lib}.so"
            with hap.open(name) as binary:
                header = binary.read(20)
            # ELF64, little endian, ET_DYN, EM_AARCH64.
            if header[:6] != b"\x7fELF\x02\x01" or header[16:20] != b"\x03\x00\xb7\x00":
                raise ValueError(f"Expected an ARM64 shared object in {name}")
            print(f"Verified {name}")
        print(f"Verified {app['bundleName']} {version} ({build}) and compiled entry module")


def inspect_package(package: Path, version: str, build: int) -> None:
    if package.suffix == ".hap":
        inspect_entry(package, version, build)
        return
    with ZipFile(package) as bundle:
        entries = [item for item in bundle.infolist() if item.filename.endswith(".hap")]
        if len(entries) != 1:
            raise ValueError("Expected one HAP in the HarmonyOS APP")
        entry = package.with_suffix(".hap")
        with bundle.open(entries[0]) as source, entry.open("wb") as target:
            shutil.copyfileobj(source, target)
    inspect_entry(entry, version, build)


if __name__ == "__main__":
    inspect_package(Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]))
