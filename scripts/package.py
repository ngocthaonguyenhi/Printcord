#!/usr/bin/env python3
"""Validate the extension and package clean per-browser distributions into dist/:

Directory layout generated in dist/:
  dist/
  ├── latest/                                            (Current version from workspace)
  │   ├── chromium/
  │   │   ├── discord-message-exporter-<ver>-chromium.zip
  │   │   └── discord-message-exporter-<ver>-chromium.crx
  │   ├── firefox/
  │   │   ├── discord-message-exporter-<ver>-firefox.xpi
  │   │   └── discord-message-exporter-<ver>-firefox.zip
  │   └── safari/
  │       ├── Message Exporter for Discord.app/
  │       └── discord-message-exporter-<ver>-safari-app.zip
  ├── archive/                                           (Previous versions v0.1.0 .. v0.4.0)
  │   └── v<old_ver>/
  │       ├── chromium/
  │       ├── firefox/
  │       └── safari/
  ├── .keys/
  │   └── crx-signing-key.pem                            (Persistent local CRX3 RSA-2048 key)
  └── README.md

Usage:
    python3 scripts/package.py                   # validate + clean/build dist/latest (auto-archives older latest)
    python3 scripts/package.py --with-history    # also build historical versions from git into dist/archive/
    python3 scripts/package.py --check           # validate only
    python3 scripts/package.py --key mykey.pem   # sign .crx with a custom RSA private key
"""
import copy
import hashlib
import io
import json
import os
import pathlib
import plistlib
import posixpath
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
KEYS_DIR = DIST / ".keys"
LATEST_DIR = DIST / "latest"
ARCHIVE_DIR = DIST / "archive"

PACKAGE_NAME = "discord-message-exporter"
APP_DISPLAY_NAME = "Message Exporter for Discord"
BUNDLE_ID = "local.exporter.discord-message-exporter"
GECKO_ADDON_ID = "discord-message-exporter@exporter.local"
GECKO_MIN_VERSION = "128.0"

# Files/directories (relative to source root) that make up the shipped extension.
INCLUDE = ["manifest.json", "LICENSE", "icons", "popup", "export", "src"]
EXCLUDE_NAMES = {".DS_Store", "Thumbs.db", "desktop.ini"}
EXCLUDE_SUFFIXES = {".map", ".pem", ".zip", ".crx", ".xpi"}

HTML_REF_RE = re.compile(r"""<(?:script|link|img)\b[^>]*?\b(?:src|href)\s*=\s*["']([^"']+)["']""", re.I)
JS_IMPORT_RE = re.compile(
    r"""(?:\bimport\s*(?:[\w*{}\s,]+\s*from\s*)?|\bexport\s*[\w*{}\s,]+\s*from\s*|\bimport\s*\(\s*)["'](\.{1,2}/[^"']+)["']"""
)
VERSION_RE = re.compile(r"^\d{1,5}(\.\d{1,5}){0,3}$")
CRX3_SIG_CONTEXT = b"CRX3 SignedData\x00"


class Problems(list):
    def add(self, msg):
        self.append(msg)


def collect_files(src_root=ROOT):
    files = []
    for entry in INCLUDE:
        path = src_root / entry
        if not path.exists():
            continue
        candidates = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
        for p in candidates:
            if p.name in EXCLUDE_NAMES or p.suffix in EXCLUDE_SUFFIXES:
                continue
            if any(part.startswith(".") for part in p.relative_to(src_root).parts):
                continue
            files.append(p.relative_to(src_root).as_posix())
    return sorted(set(files))


def manifest_refs(m):
    refs = []
    for key, value in (m.get("icons") or {}).items():
        refs.append(("icons." + key, value))
    action = m.get("action") or {}
    if action.get("default_popup"):
        refs.append(("action.default_popup", action["default_popup"]))
    icon = action.get("default_icon")
    if isinstance(icon, str):
        refs.append(("action.default_icon", icon))
    elif isinstance(icon, dict):
        refs += [("action.default_icon." + k, v) for k, v in icon.items()]
    background = m.get("background") or {}
    if background.get("service_worker"):
        refs.append(("background.service_worker", background["service_worker"]))
    for s in background.get("scripts") or []:
        refs.append(("background.scripts", s))
    for i, cs in enumerate(m.get("content_scripts") or []):
        refs += [(f"content_scripts[{i}].js", p) for p in cs.get("js", [])]
        refs += [(f"content_scripts[{i}].css", p) for p in cs.get("css", [])]
    for i, war in enumerate(m.get("web_accessible_resources") or []):
        refs += [(f"web_accessible_resources[{i}]", p) for p in war.get("resources", []) if "*" not in p]
    if m.get("options_page"):
        refs.append(("options_page", m["options_page"]))
    return refs


def normalize(path):
    return posixpath.normpath(path.lstrip("/"))


def png_size(data):
    if data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", data[16:24])


def is_external(ref):
    return re.match(r"^(?:[a-z][a-z0-9+.-]*:|//|#)", ref, re.I) is not None


# ---------------------------------------------------------------------------
# Browser-tailored manifests (Chromium, Firefox Gecko, Safari)
# ---------------------------------------------------------------------------


def build_firefox_manifest(base_manifest):
    m = copy.deepcopy(base_manifest)
    m.pop("minimum_chrome_version", None)
    m["browser_specific_settings"] = {
        "gecko": {
            "id": GECKO_ADDON_ID,
            "strict_min_version": GECKO_MIN_VERSION,
        }
    }
    return m


def build_safari_manifest(base_manifest):
    m = copy.deepcopy(base_manifest)
    m.pop("minimum_chrome_version", None)
    return m


def validate(files, src_root=ROOT):
    problems = Problems()
    packaged = set(files)

    manifest_path = src_root / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        problems.add("manifest.json is missing")
        return problems, None
    except json.JSONDecodeError as err:
        problems.add(f"manifest.json is not valid JSON: {err}")
        return problems, None

    if manifest.get("manifest_version") != 3:
        problems.add("manifest_version must be 3")
    if not manifest.get("name"):
        problems.add("manifest is missing 'name'")
    if not VERSION_RE.match(str(manifest.get("version", ""))):
        problems.add(f"invalid version {manifest.get('version')!r} (expected e.g. 1.2.3)")
    if "128" not in (manifest.get("icons") or {}):
        problems.add("manifest 'icons' must include a 128px icon (required by Chrome/Firefox/Safari stores)")
    if str(manifest.get("name", "")).startswith("__MSG_") and "_locales" not in INCLUDE:
        problems.add("manifest uses __MSG_ placeholders but _locales is not packaged")

    for variant_name, variant in [
        ("chromium", manifest),
        ("firefox", build_firefox_manifest(manifest)),
        ("safari", build_safari_manifest(manifest)),
    ]:
        for field, ref in manifest_refs(variant):
            rel = normalize(ref)
            if not (src_root / rel).is_file():
                problems.add(f"{variant_name} manifest {field}: file not found: {ref}")
            elif rel not in packaged:
                problems.add(f"{variant_name} manifest {field}: {ref} exists but is NOT included in the package")
            if variant_name == "chromium" and field.startswith(("icons.", "action.default_icon.")) and (src_root / rel).is_file():
                size = png_size((src_root / rel).read_bytes())
                expected = field.rsplit(".", 1)[-1]
                if size is None:
                    problems.add(f"manifest {field}: {ref} is not a valid PNG")
                elif expected.isdigit() and size != (int(expected), int(expected)):
                    problems.add(f"manifest {field}: {ref} is {size[0]}x{size[1]}, expected {expected}x{expected}")

    for rel in files:
        if rel.endswith(".html"):
            text = (src_root / rel).read_text(encoding="utf-8")
            for ref in HTML_REF_RE.findall(text):
                if is_external(ref):
                    continue
                ref_path = ref.split("?")[0].split("#")[0]
                target = (
                    normalize(ref_path)
                    if ref_path.startswith("/")
                    else normalize(posixpath.join(posixpath.dirname(rel), ref_path))
                )
                if target not in packaged:
                    problems.add(f"{rel}: references missing file {ref}")
        elif rel.endswith((".js", ".mjs")):
            text = (src_root / rel).read_text(encoding="utf-8")
            for ref in JS_IMPORT_RE.findall(text):
                target = normalize(posixpath.join(posixpath.dirname(rel), ref))
                if target not in packaged:
                    problems.add(f"{rel}: imports missing module {ref}")

    return problems, manifest


# ---------------------------------------------------------------------------
# Archive builders: .zip and .xpi
# ---------------------------------------------------------------------------


def build_extension_archive_bytes(files, src_root=ROOT, manifest_override=None):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in files:
            info = zipfile.ZipInfo(rel, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            if rel == "manifest.json" and manifest_override is not None:
                payload = (json.dumps(manifest_override, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
            else:
                payload = (src_root / rel).read_bytes()
            zf.writestr(info, payload)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# CRX3 builder & cryptographic verifier (.crx)
# ---------------------------------------------------------------------------


def pb_varint(value):
    if value < 0:
        raise ValueError("Protobuf varint must be non-negative")
    out = bytearray()
    while value > 0x7F:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value & 0x7F)
    return bytes(out)


def pb_bytes(field_number, payload):
    tag = (field_number << 3) | 2
    return pb_varint(tag) + pb_varint(len(payload)) + payload


def crx_id_to_chrome_id(crx_id_16):
    return "".join(chr(ord("a") + nibble) for b in crx_id_16 for nibble in (b >> 4, b & 0x0F))


def rsa_key_and_sign(data_to_sign, key_path):
    openssl = shutil.which("openssl")
    if openssl:
        if not key_path.is_file():
            key_path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                [openssl, "genrsa", "-out", str(key_path), "2048"],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            os.chmod(key_path, 0o600)

        pub_der = subprocess.run(
            [openssl, "rsa", "-in", str(key_path), "-pubout", "-outform", "DER"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ).stdout

        sig = subprocess.run(
            [openssl, "dgst", "-sha256", "-sign", str(key_path), "-binary"],
            input=data_to_sign,
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ).stdout
        return pub_der, sig

    node = shutil.which("node")
    if node:
        key_path.parent.mkdir(parents=True, exist_ok=True)
        script = """
        const crypto = require("node:crypto");
        const fs = require("node:fs");
        const keyPath = process.argv[1];
        let pem;
        if (fs.existsSync(keyPath)) {
          pem = fs.readFileSync(keyPath, "utf8");
        } else {
          const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
          pem = pair.privateKey.export({ type: "pkcs1", format: "pem" });
          fs.writeFileSync(keyPath, pem, { mode: 0o600 });
        }
        const priv = crypto.createPrivateKey(pem);
        const pubDer = crypto.createPublicKey(priv).export({ type: "spki", format: "der" });
        const chunks = [];
        process.stdin.on("data", (c) => chunks.push(c));
        process.stdin.on("end", () => {
          const sig = crypto.sign("sha256", Buffer.concat(chunks), priv);
          process.stdout.write(JSON.stringify({
            pub: pubDer.toString("base64"),
            sig: sig.toString("base64"),
          }));
        });
        """
        res = subprocess.run(
            [node, "-e", script, str(key_path)],
            input=data_to_sign,
            check=True,
            stdout=subprocess.PIPE,
        )
        import base64

        parsed = json.loads(res.stdout.decode("utf-8"))
        return base64.b64decode(parsed["pub"]), base64.b64decode(parsed["sig"])

    raise RuntimeError("Neither 'openssl' nor 'node' is available to sign CRX3 package.")


def parse_pb_fields(buf):
    pos = 0
    fields = []
    while pos < len(buf):
        tag = 0
        shift = 0
        while True:
            b = buf[pos]
            pos += 1
            tag |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        field_num = tag >> 3
        wire_type = tag & 0x07
        if wire_type != 2:
            raise ValueError(f"Unexpected protobuf wire type {wire_type}")
        length = 0
        shift = 0
        while True:
            b = buf[pos]
            pos += 1
            length |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
        fields.append((field_num, buf[pos : pos + length]))
        pos += length
    return fields


def verify_crx3_bytes(crx_bytes):
    if crx_bytes[:4] != b"Cr24":
        raise ValueError("Invalid CRX magic (expected Cr24)")
    version, header_len = struct.unpack("<II", crx_bytes[4:12])
    if version != 3:
        raise ValueError(f"Expected CRX version 3, got {version}")
    header = crx_bytes[12 : 12 + header_len]
    zip_payload = crx_bytes[12 + header_len :]

    header_fields = dict(parse_pb_fields(header))
    if 2 not in header_fields or 10000 not in header_fields:
        raise ValueError("CRX3 header missing sha256_with_rsa (2) or signed_header_data (10000)")

    proof_fields = dict(parse_pb_fields(header_fields[2]))
    pub_der = proof_fields[1]
    signature = proof_fields[2]
    signed_data = header_fields[10000]
    signed_fields = dict(parse_pb_fields(signed_data))
    crx_id = signed_fields[1]

    if crx_id != hashlib.sha256(pub_der).digest()[:16]:
        raise ValueError("CRX3 crx_id does not match SHA-256(public_key)[:16]")

    with zipfile.ZipFile(io.BytesIO(zip_payload)) as zf:
        if zf.testzip() is not None:
            raise ValueError("Embedded ZIP inside CRX3 failed CRC integrity check")

    openssl = shutil.which("openssl")
    if openssl:
        signed_stream = CRX3_SIG_CONTEXT + struct.pack("<I", len(signed_data)) + signed_data + zip_payload
        with tempfile.TemporaryDirectory() as tmp:
            pub_file = pathlib.Path(tmp) / "pub.der"
            pub_pem = pathlib.Path(tmp) / "pub.pem"
            sig_file = pathlib.Path(tmp) / "sig.bin"
            pub_file.write_bytes(pub_der)
            sig_file.write_bytes(signature)
            subprocess.run(
                [openssl, "rsa", "-pubin", "-inform", "DER", "-in", str(pub_file), "-out", str(pub_pem)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            subprocess.run(
                [openssl, "dgst", "-sha256", "-verify", str(pub_pem), "-signature", str(sig_file)],
                input=signed_stream,
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
    return crx_id_to_chrome_id(crx_id)


def build_crx3_bytes(zip_bytes, key_file):
    pub_der, _ = rsa_key_and_sign(b"probe", key_file)
    crx_id = hashlib.sha256(pub_der).digest()[:16]
    signed_header_data = pb_bytes(1, crx_id)

    to_sign = CRX3_SIG_CONTEXT + struct.pack("<I", len(signed_header_data)) + signed_header_data + zip_bytes
    pub_der, signature = rsa_key_and_sign(to_sign, key_file)

    asymmetric_proof = pb_bytes(1, pub_der) + pb_bytes(2, signature)
    crx_header = pb_bytes(2, asymmetric_proof) + pb_bytes(10000, signed_header_data)
    crx_bytes = b"Cr24" + struct.pack("<II", 3, len(crx_header)) + crx_header + zip_bytes
    ext_id = verify_crx3_bytes(crx_bytes)
    return crx_bytes, ext_id


# ---------------------------------------------------------------------------
# macOS Safari Web Extension .app bundle builder
# ---------------------------------------------------------------------------

SAFARI_HOST_SWIFT = f"""import AppKit
import SafariServices

let extensionBundleIdentifier = "{BUNDLE_ID}.Extension"

class AppDelegate: NSObject, NSApplicationDelegate {{
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {{
        let rect = NSRect(x: 0, y: 0, width: 460, height: 240)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "{APP_DISPLAY_NAME}"

        let content = NSView(frame: rect)
        let title = NSTextField(labelWithString: "{APP_DISPLAY_NAME}")
        title.font = NSFont.boldSystemFont(ofSize: 18)
        title.frame = NSRect(x: 28, y: 176, width: 404, height: 28)

        let body = NSTextField(wrappingLabelWithString: "1. Click the button below to open Safari Extensions settings.\\n2. Enable '{APP_DISPLAY_NAME}' and allow access to discord.com.\\n3. Open Discord in Safari and click the toolbar icon to export messages & chat snapshots.")
        body.font = NSFont.systemFont(ofSize: 13)
        body.frame = NSRect(x: 28, y: 84, width: 404, height: 80)

        let btn = NSButton(title: "Open Safari Extensions Settings…", target: self, action: #selector(openSafariPrefs))
        btn.bezelStyle = .rounded
        btn.frame = NSRect(x: 28, y: 32, width: 260, height: 32)

        content.addSubview(title)
        content.addSubview(body)
        content.addSubview(btn)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }}

    @objc func openSafariPrefs() {{
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) {{ _ in }}
    }}

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {{
        return true
    }}
}}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
"""

SAFARI_APPEX_SWIFT = """import Foundation
import SafariServices

@objc(SafariWebExtensionHandler)
class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        context.completeRequest(returningItems: nil, completionHandler: nil)
    }
}
"""

MACOS_STUB_LAUNCHER = f"""#!/bin/sh
# Cross-platform launcher stub generated on a non-macOS host.
# When run on macOS with Xcode Command Line Tools installed, this script compiles
# the native Mach-O Safari Web Extension binaries in-place so Safari PlugInKit loads the extension.
set -e
APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
SRC_DIR="$APP_DIR/Contents/Resources/SafariSources"
APPEX_DIR="$APP_DIR/Contents/PlugIns/{APP_DISPLAY_NAME} Extension.appex"

if [ "$(uname -s)" = "Darwin" ] && command -v swiftc >/dev/null 2>&1; then
  TMP_HOST="$APP_DIR/Contents/MacOS/.host_bin"
  TMP_EXT="$APPEX_DIR/Contents/MacOS/{APP_DISPLAY_NAME} Extension"
  swiftc -O "$SRC_DIR/HostApp.swift" -framework AppKit -framework SafariServices -o "$TMP_HOST"
  swiftc -O -parse-as-library -application-extension "$SRC_DIR/SafariWebExtensionHandler.swift" \\
    -framework Foundation -framework SafariServices -Xlinker -e -Xlinker _NSExtensionMain -o "$TMP_EXT"
  mv "$TMP_HOST" "$APP_DIR/Contents/MacOS/{APP_DISPLAY_NAME}"
  chmod 755 "$APP_DIR/Contents/MacOS/{APP_DISPLAY_NAME}" "$TMP_EXT"
  codesign --force --deep --sign - "$APP_DIR" >/dev/null 2>&1 || true
  exec "$APP_DIR/Contents/MacOS/{APP_DISPLAY_NAME}"
fi

if [ "$(uname -s)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
  osascript -e 'display alert "{APP_DISPLAY_NAME}" message "Install Xcode Command Line Tools (xcode-select --install) and re-open this app (or run scripts/build_safari_macos.sh) to compile and register the Safari Web Extension."'
fi
exit 0
"""


def build_safari_app_into_dir(safari_dir, files, base_manifest, version, src_root=ROOT):
    safari_dir.mkdir(parents=True, exist_ok=True)
    app_dir = safari_dir / f"{APP_DISPLAY_NAME}.app"
    if app_dir.exists():
        shutil.rmtree(app_dir)

    contents = app_dir / "Contents"
    macos_dir = contents / "MacOS"
    res_dir = contents / "Resources"
    src_dir = res_dir / "SafariSources"
    appex_name = f"{APP_DISPLAY_NAME} Extension"
    appex_contents = contents / "PlugIns" / f"{appex_name}.appex" / "Contents"
    appex_macos = appex_contents / "MacOS"
    appex_res = appex_contents / "Resources"

    for d in (macos_dir, res_dir, src_dir, appex_macos, appex_res):
        d.mkdir(parents=True, exist_ok=True)

    (contents / "PkgInfo").write_bytes(b"APPL????")

    app_plist = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": APP_DISPLAY_NAME,
        "CFBundleExecutable": APP_DISPLAY_NAME,
        "CFBundleIconFile": "AppIcon.png",
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": APP_DISPLAY_NAME,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSMinimumSystemVersion": "13.3",
        "NSHighResolutionCapable": True,
    }
    (contents / "Info.plist").write_bytes(plistlib.dumps(app_plist))

    appex_plist = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": APP_DISPLAY_NAME,
        "CFBundleExecutable": appex_name,
        "CFBundleIdentifier": f"{BUNDLE_ID}.Extension",
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": appex_name,
        "CFBundlePackageType": "XPC!",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSMinimumSystemVersion": "13.3",
        "NSExtension": {
            "NSExtensionPointIdentifier": "com.apple.Safari.web-extension",
            "NSExtensionPrincipalClass": "SafariWebExtensionHandler",
        },
    }
    (appex_contents / "Info.plist").write_bytes(plistlib.dumps(appex_plist))

    shutil.copy2(src_root / "icons/icon128.png", res_dir / "AppIcon.png")
    host_swift = src_dir / "HostApp.swift"
    ext_swift = src_dir / "SafariWebExtensionHandler.swift"
    host_swift.write_text(SAFARI_HOST_SWIFT, encoding="utf-8")
    ext_swift.write_text(SAFARI_APPEX_SWIFT, encoding="utf-8")

    safari_manifest = build_safari_manifest(base_manifest)
    for rel in files:
        dest = appex_res / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        if rel == "manifest.json":
            dest.write_text(json.dumps(safari_manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        else:
            shutil.copy2(src_root / rel, dest)

    host_bin = macos_dir / APP_DISPLAY_NAME
    appex_bin = appex_macos / appex_name
    native_compiled = False

    if sys.platform == "darwin" and shutil.which("swiftc"):
        try:
            subprocess.run(
                [
                    "swiftc",
                    "-O",
                    str(host_swift),
                    "-framework",
                    "AppKit",
                    "-framework",
                    "SafariServices",
                    "-o",
                    str(host_bin),
                ],
                check=True,
            )
            subprocess.run(
                [
                    "swiftc",
                    "-O",
                    "-parse-as-library",
                    "-application-extension",
                    str(ext_swift),
                    "-framework",
                    "Foundation",
                    "-framework",
                    "SafariServices",
                    "-Xlinker",
                    "-e",
                    "-Xlinker",
                    "_NSExtensionMain",
                    "-o",
                    str(appex_bin),
                ],
                check=True,
            )
            os.chmod(host_bin, 0o755)
            os.chmod(appex_bin, 0o755)
            if shutil.which("codesign"):
                subprocess.run(["codesign", "--force", "--deep", "--sign", "-", str(app_dir)], check=True)
            native_compiled = True
        except subprocess.CalledProcessError:
            native_compiled = False

    if not native_compiled:
        host_bin.write_text(MACOS_STUB_LAUNCHER, encoding="utf-8")
        appex_bin.write_text(
            "#!/bin/sh\n# Compiled to native Mach-O on macOS via scripts/build_safari_macos.sh or first launch.\nexit 0\n",
            encoding="utf-8",
        )
        os.chmod(host_bin, 0o755)
        os.chmod(appex_bin, 0o755)

    safari_zip = safari_dir / f"{PACKAGE_NAME}-{version}-safari-app.zip"
    with zipfile.ZipFile(safari_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for p in sorted(app_dir.rglob("*")):
            if p.is_dir():
                continue
            arcname = p.relative_to(safari_dir).as_posix()
            info = zipfile.ZipInfo(arcname, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            is_exec = bool(p.stat().st_mode & stat.S_IXUSR)
            info.external_attr = (0o755 if is_exec else 0o644) << 16
            zf.writestr(info, p.read_bytes())

    return app_dir, safari_zip, native_compiled


# ---------------------------------------------------------------------------
# Full 3-browser suite builder for a given target directory & source tree
# ---------------------------------------------------------------------------


def build_three_browsers_into(target_dir, files, manifest, key_file, src_root=ROOT):
    version = manifest["version"]
    if target_dir.exists():
        shutil.rmtree(target_dir)

    chromium_dir = target_dir / "chromium"
    firefox_dir = target_dir / "firefox"
    safari_dir = target_dir / "safari"
    for d in (chromium_dir, firefox_dir, safari_dir):
        d.mkdir(parents=True, exist_ok=True)

    # 1. Chromium (Chrome / Edge / Brave / Opera) -> .zip + .crx
    chromium_zip_bytes = build_extension_archive_bytes(files, src_root=src_root)
    chromium_zip = chromium_dir / f"{PACKAGE_NAME}-{version}-chromium.zip"
    chromium_zip.write_bytes(chromium_zip_bytes)

    crx_bytes, chrome_id = build_crx3_bytes(chromium_zip_bytes, key_file)
    chromium_crx = chromium_dir / f"{PACKAGE_NAME}-{version}-chromium.crx"
    chromium_crx.write_bytes(crx_bytes)

    # 2. Firefox -> .xpi + .zip
    ff_manifest = build_firefox_manifest(manifest)
    ff_bytes = build_extension_archive_bytes(files, src_root=src_root, manifest_override=ff_manifest)
    firefox_xpi = firefox_dir / f"{PACKAGE_NAME}-{version}-firefox.xpi"
    firefox_zip = firefox_dir / f"{PACKAGE_NAME}-{version}-firefox.zip"
    firefox_xpi.write_bytes(ff_bytes)
    firefox_zip.write_bytes(ff_bytes)

    # 3. Safari -> .app + -safari-app.zip
    app_dir, safari_zip, native_macho = build_safari_app_into_dir(
        safari_dir, files, manifest, version, src_root=src_root
    )

    meta = {
        "version": version,
        "chrome_extension_id": chrome_id,
        "gecko_addon_id": GECKO_ADDON_ID,
        "safari_bundle_id": BUNDLE_ID,
        "safari_native_macho": native_macho,
    }
    (target_dir / "VERSION.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")

    return {
        "version": version,
        "chrome_id": chrome_id,
        "chromium_zip": chromium_zip,
        "chromium_crx": chromium_crx,
        "firefox_xpi": firefox_xpi,
        "firefox_zip": firefox_zip,
        "safari_app": app_dir,
        "safari_zip": safari_zip,
        "native_macho": native_macho,
    }


def clean_loose_dist_root(key_file):
    """Migrate any legacy loose files in dist/ root and remove clutter."""
    DIST.mkdir(exist_ok=True)
    legacy_key = DIST / "crx-signing-key.pem"
    if legacy_key.is_file() and not key_file.is_file():
        key_file.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(legacy_key), str(key_file))
        os.chmod(key_file, 0o600)

    allowed_root = {"latest", "archive", ".keys", "README.md", "safari-xcode"}
    for entry in DIST.iterdir():
        if entry.name in allowed_root:
            continue
        if entry.is_dir():
            shutil.rmtree(entry)
        else:
            entry.unlink()


def auto_archive_previous_latest(current_version):
    """If dist/latest holds an older version than current_version, move it to dist/archive/v<old>/."""
    meta_path = LATEST_DIR / "VERSION.json"
    if not meta_path.is_file():
        return
    try:
        old_ver = json.loads(meta_path.read_text(encoding="utf-8")).get("version")
    except Exception:
        return
    if not old_ver or old_ver == current_version:
        return
    dest = ARCHIVE_DIR / f"v{old_ver}"
    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest)
    shutil.move(str(LATEST_DIR), str(dest))


def discover_git_historical_commits(current_version):
    """Find the latest git commit for each historical manifest version < current_version."""
    if not shutil.which("git") or not (ROOT / ".git").exists():
        return []
    try:
        revs = (
            subprocess.run(
                ["git", "rev-list", "--all"],
                cwd=str(ROOT),
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            .stdout.decode("utf-8")
            .splitlines()
        )
    except subprocess.CalledProcessError:
        return []

    seen_versions = {}
    for commit in revs:
        try:
            raw = subprocess.run(
                ["git", "show", f"{commit}:manifest.json"],
                cwd=str(ROOT),
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            ).stdout.decode("utf-8")
            ver = json.loads(raw).get("version")
        except Exception:
            continue
        if ver and ver != current_version and ver not in seen_versions:
            seen_versions[ver] = commit

    def ver_key(v):
        return tuple(int(x) for x in v.split(".") if x.isdigit())

    return [(v, seen_versions[v]) for v in sorted(seen_versions.keys(), key=ver_key)]


def build_history_from_git(current_version, key_file):
    historical = discover_git_historical_commits(current_version)
    built = []
    for ver, commit in historical:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = pathlib.Path(tmp)
            tar_bytes = subprocess.run(
                ["git", "archive", "--format=zip", commit],
                cwd=str(ROOT),
                check=True,
                stdout=subprocess.PIPE,
            ).stdout
            with zipfile.ZipFile(io.BytesIO(tar_bytes)) as zf:
                zf.extractall(tmp_root)
            files = collect_files(tmp_root)
            manifest = json.loads((tmp_root / "manifest.json").read_text(encoding="utf-8"))
            dest = ARCHIVE_DIR / f"v{ver}"
            info = build_three_browsers_into(dest, files, manifest, key_file, src_root=tmp_root)
            built.append(info)
    return built


def write_dist_readme(latest_version, archived_versions):
    arch_rows = "\n".join(
        f"| `archive/v{v}/` | Bản cũ `v{v}` (chia sẵn `chromium/`, `firefox/`, `safari/`) |"
        for v in sorted(archived_versions, key=lambda s: tuple(int(x) for x in s.split(".") if x.isdigit()), reverse=True)
    )
    if not arch_rows:
        arch_rows = "| `archive/` | Chưa có bản lưu trữ cũ (chạy `python3 scripts/package.py --with-history` để dựng từ lịch sử Git) |"

    content = f"""# Thư mục phân phối (`dist/`) — Message Exporter for Discord

Cấu trúc được phân tách rõ giữa **bản mới nhất (`latest/` — v{latest_version})** và **các bản cũ (`archive/`)**, mỗi phiên bản chia riêng cho **3 nhóm trình duyệt**:

```text
dist/
├── latest/                  # Bản mới nhất (v{latest_version})
│   ├── chromium/            # Chrome, Edge, Brave, Opera (.zip + .crx)
│   ├── firefox/             # Firefox, LibreWolf, Waterfox, Zen (.xpi + .zip)
│   └── safari/              # macOS Safari (.app + -safari-app.zip)
└── archive/                 # Các phiên bản cũ (v0.1.0 → v0.4.0)
    └── v<version>/
        ├── chromium/
        ├── firefox/
        └── safari/
```

## Phiên bản hiện có

| Thư mục | Mô tả |
| ------- | ----- |
| `latest/` | **Bản mới nhất `v{latest_version}`** — hỗ trợ đầy đủ Chromium, Firefox, Safari + Chat Snapshots (`.docx` Google Docs & `.zip` PNG) |
{arch_rows}

## Cài đặt theo từng trình duyệt

- **Chromium (`latest/chromium/`)**:
  - Giải nén `*-chromium.zip` (hoặc chọn thư mục gốc repo) qua `chrome://extensions` → *Developer mode* → *Load unpacked*.
  - Hoặc dùng `*-chromium.crx` (CRX3 đã ký RSA-2048) trên Chromium / Linux / Enterprise Policy.
- **Firefox (`latest/firefox/`)**:
  - Mở `about:debugging` → *This Firefox* → *Load Temporary Add-on…* → chọn `*-firefox.xpi` (hoặc cài trực tiếp trên Firefox Developer Edition / Nightly / ESR / LibreWolf).
- **Safari (`latest/safari/`)**:
  - Trên máy Mac có Xcode Command Line Tools (`xcode-select --install`), chạy `bash scripts/build_safari_macos.sh` (hoặc mở `Message Exporter for Discord.app`) để biên dịch nhị phân Mach-O & `codesign`, sau đó bật trong *Safari → Settings → Extensions*.
"""
    (DIST / "README.md").write_text(content, encoding="utf-8")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def parse_key_arg(argv):
    for i, arg in enumerate(argv):
        if arg == "--key" and i + 1 < len(argv):
            return argv[i + 1]
        if arg.startswith("--key="):
            return arg.split("=", 1)[1]
    return None


def main(argv):
    check_only = "--check" in argv
    with_history = "--with-history" in argv
    key_arg = parse_key_arg(argv)

    files = collect_files(ROOT)
    problems, manifest = validate(files, ROOT)

    if problems:
        print(f"Found {len(problems)} problem(s):", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 1

    print(f"OK: {len(files)} files validated across Chromium, Firefox, and Safari manifests.")
    if check_only:
        return 0

    version = manifest["version"]
    key_file = pathlib.Path(key_arg) if key_arg else (KEYS_DIR / "crx-signing-key.pem")

    clean_loose_dist_root(key_file)
    auto_archive_previous_latest(version)

    latest_info = build_three_browsers_into(LATEST_DIR, files, manifest, key_file, src_root=ROOT)
    print(f"Built latest (v{version}):")
    print(f"  [Chromium] {latest_info['chromium_zip'].relative_to(ROOT)} & {latest_info['chromium_crx'].name} (id={latest_info['chrome_id']})")
    print(f"  [Firefox ] {latest_info['firefox_xpi'].relative_to(ROOT)} & {latest_info['firefox_zip'].name}")
    print(f"  [Safari  ] {latest_info['safari_app'].relative_to(ROOT)}/ & {latest_info['safari_zip'].name}")

    if with_history:
        hist = build_history_from_git(version, key_file)
        for h in hist:
            print(f"Archived v{h['version']} -> dist/archive/v{h['version']}/ (chromium, firefox, safari)")

    archived_versions = []
    if ARCHIVE_DIR.is_dir():
        for d in ARCHIVE_DIR.iterdir():
            if d.is_dir() and d.name.startswith("v"):
                archived_versions.append(d.name[1:])

    write_dist_readme(version, archived_versions)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
