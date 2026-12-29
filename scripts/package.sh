#!/usr/bin/env bash
# Validate the extension and package clean per-browser distributions into dist/
# using 100% pure shell + standard Unix/macOS CLI tools (zip, openssl, awk, od).
#
# Directory layout generated in dist/:
#   dist/
#   ├── latest/                                            (Current version from workspace)
#   │   ├── chromium/
#   │   │   ├── discord-message-exporter-<ver>-chromium.zip
#   │   │   └── discord-message-exporter-<ver>-chromium.crx
#   │   ├── firefox/
#   │   │   ├── discord-message-exporter-<ver>-firefox.xpi
#   │   │   └── discord-message-exporter-<ver>-firefox.zip
#   │   └── safari/
#   │       ├── Message Exporter for Discord.app/
#   │       └── discord-message-exporter-<ver>-safari-app.zip
#   ├── archive/                                           (Previous versions v0.1.0 .. v0.5.0)
#   │   └── v<old_ver>/{chromium,firefox,safari}
#   ├── .keys/
#   │   └── crx-signing-key.pem                            (Persistent local CRX3 RSA-2048 key)
#   └── README.md
#
# Usage:
#   bash scripts/package.sh                   # validate + clean/build dist/latest (auto-archives older latest)
#   bash scripts/package.sh --with-history    # also build historical versions from git into dist/archive/
#   bash scripts/package.sh --check           # validate only
#   bash scripts/package.sh --key mykey.pem   # sign .crx with a custom RSA-2048 private key
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"
KEYS_DIR="$DIST/.keys"
LATEST_DIR="$DIST/latest"
ARCHIVE_DIR="$DIST/archive"

PACKAGE_NAME="discord-message-exporter"
APP_DISPLAY_NAME="Message Exporter for Discord"
BUNDLE_ID="local.exporter.discord-message-exporter"
GECKO_ADDON_ID="discord-message-exporter@exporter.local"
GECKO_MIN_VERSION="128.0"

CHECK_ONLY=0
WITH_HISTORY=0
CUSTOM_KEY=""

for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --with-history) WITH_HISTORY=1 ;;
    --key=*) CUSTOM_KEY="${arg#--key=}" ;;
    --help|-h)
      sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
  esac
done

# Support `--key path.pem` two-argument form
prev=""
for arg in "$@"; do
  if [ "$prev" = "--key" ]; then
    CUSTOM_KEY="$arg"
  fi
  prev="$arg"
done

# ---------------------------------------------------------------------------
# Helpers: path normalization, JSON extraction, PNG header check
# ---------------------------------------------------------------------------

norm_relpath() {
  awk -v p="$1" 'BEGIN {
    gsub(/\\/, "/", p)
    sub(/^\/+/, "", p)
    n = split(p, parts, "/")
    m = 0
    for (i = 1; i <= n; i++) {
      seg = parts[i]
      if (seg == "" || seg == ".") continue
      if (seg == "..") {
        if (m > 0) m--
      } else {
        out[++m] = seg
      }
    }
    res = ""
    for (i = 1; i <= m; i++) res = (i == 1 ? out[i] : res "/" out[i])
    print res
  }'
}

json_top_string() {
  local file="$1" key="$2"
  awk -v k="\"$key\"" '
    {
      pos = index($0, k)
      if (pos > 0) {
        rest = substr($0, pos + length(k))
        if (match(rest, /^[[:space:]]*:[[:space:]]*"[^"]*"/)) {
          val = substr(rest, RSTART, RLENGTH)
          sub(/^[[:space:]]*:[[:space:]]*"/, "", val)
          sub(/"$/, "", val)
          print val
          exit
        }
      }
    }
  ' "$file"
}

json_top_int() {
  local file="$1" key="$2"
  awk -v k="\"$key\"" '
    {
      pos = index($0, k)
      if (pos > 0) {
        rest = substr($0, pos + length(k))
        if (match(rest, /^[[:space:]]*:[[:space:]]*[0-9]+/)) {
          val = substr(rest, RSTART, RLENGTH)
          sub(/^[[:space:]]*:[[:space:]]*/, "", val)
          print val
          exit
        }
      }
    }
  ' "$file"
}

# Echoes "<width>x<height>" if valid PNG IHDR, otherwise empty string.
png_dimensions() {
  local file="$1"
  [ -f "$file" ] || return 0
  local hex
  hex="$(od -An -tx1 -N24 "$file" 2>/dev/null | tr -d ' \n\t')"
  if [ "${#hex}" -lt 48 ]; then
    return 0
  fi
  if [ "${hex:0:16}" != "89504e470d0a1a0a" ] || [ "${hex:24:8}" != "49484452" ]; then
    return 0
  fi
  local w=$(( 16#${hex:32:8} ))
  local h=$(( 16#${hex:40:8} ))
  if [ "$w" -gt 0 ] && [ "$h" -gt 0 ]; then
    echo "${w}x${h}"
  fi
}

# Collect shipped relative file paths from a source tree, sorted.
collect_packaged_files() {
  local src_root="$1"
  (
    cd "$src_root"
    for entry in manifest.json LICENSE icons popup export src; do
      [ -e "$entry" ] || continue
      if [ -f "$entry" ]; then
        echo "$entry"
      elif [ -d "$entry" ]; then
        find "$entry" -type f \
          ! -name '.DS_Store' \
          ! -name 'Thumbs.db' \
          ! -name 'desktop.ini' \
          ! -name '.*' \
          ! -path '*/.*' \
          ! -name '*.map' \
          ! -name '*.pem' \
          ! -name '*.zip' \
          ! -name '*.crx' \
          ! -name '*.xpi'
      fi
    done
  ) | LC_ALL=C sort -u
}

# ---------------------------------------------------------------------------
# Browser-tailored manifest generators (Firefox Gecko & Safari)
# ---------------------------------------------------------------------------

write_firefox_manifest() {
  local src_manifest="$1" dest_manifest="$2"
  awk -v id="$GECKO_ADDON_ID" -v minv="$GECKO_MIN_VERSION" '
    /"minimum_chrome_version"[[:space:]]*:/ { next }
    { lines[++n] = $0 }
    END {
      last_close = 0
      for (i = n; i >= 1; i--) {
        if (lines[i] ~ /^[[:space:]]*}[[:space:]]*$/) {
          last_close = i
          break
        }
      }
      prev_code = last_close - 1
      while (prev_code >= 1 && lines[prev_code] ~ /^[[:space:]]*$/) prev_code--
      if (prev_code >= 1 && lines[prev_code] !~ /,[[:space:]]*$/) {
        lines[prev_code] = lines[prev_code] ","
      }
      for (i = 1; i < last_close; i++) print lines[i]
      print "  \"browser_specific_settings\": {"
      print "    \"gecko\": {"
      print "      \"id\": \"" id "\","
      print "      \"strict_min_version\": \"" minv "\""
      print "    }"
      print "  }"
      for (i = last_close; i <= n; i++) print lines[i]
    }
  ' "$src_manifest" > "$dest_manifest"
}

write_safari_manifest() {
  local src_manifest="$1" dest_manifest="$2"
  awk '
    /"minimum_chrome_version"[[:space:]]*:/ { next }
    { print }
  ' "$src_manifest" > "$dest_manifest"
}

# ---------------------------------------------------------------------------
# Validation: manifest fields, icon PNG sizes, HTML refs, ES module imports
# ---------------------------------------------------------------------------

validate_source_tree() {
  local src_root="$1"
  local manifest="$src_root/manifest.json"
  local problems=()

  if [ ! -f "$manifest" ]; then
    echo "Found 1 problem(s):" >&2
    echo "  - manifest.json is missing" >&2
    return 1
  fi

  local file_list_tmp
  file_list_tmp="$(mktemp)"
  collect_packaged_files "$src_root" > "$file_list_tmp"

  is_packaged() {
    grep -Fxq "$1" "$file_list_tmp"
  }

  local mv name version
  mv="$(json_top_int "$manifest" "manifest_version")"
  name="$(json_top_string "$manifest" "name")"
  version="$(json_top_string "$manifest" "version")"

  [ "$mv" = "3" ] || problems+=("manifest_version must be 3 (got '${mv:-missing}')")
  [ -n "$name" ] || problems+=("manifest is missing 'name'")
  if ! printf '%s' "$version" | grep -Eq '^[0-9]{1,5}(\.[0-9]{1,5}){0,3}$'; then
    problems+=("invalid version '$version' (expected e.g. 1.2.3)")
  fi

  # Validate icon files and exact pixel dimensions
  local has_128=0
  while IFS='|' read -r size icon_path; do
    [ -n "$size" ] || continue
    [ "$size" = "128" ] && has_128=1
    local rel
    rel="$(norm_relpath "$icon_path")"
    if [ ! -f "$src_root/$rel" ]; then
      problems+=("manifest icon $size: file not found: $icon_path")
    elif ! is_packaged "$rel"; then
      problems+=("manifest icon $size: $icon_path is not included in package")
    else
      local dims
      dims="$(png_dimensions "$src_root/$rel")"
      if [ -z "$dims" ]; then
        problems+=("manifest icon $size: $icon_path is not a valid PNG")
      elif [ "$dims" != "${size}x${size}" ]; then
        problems+=("manifest icon $size: $icon_path is $dims, expected ${size}x${size}")
      fi
    fi
  done < <(
    awk '
      /"icons"[[:space:]]*:/ || /"default_icon"[[:space:]]*:/ { in_icons = 1; next }
      in_icons && /}/ { in_icons = 0; next }
      in_icons && match($0, /"[0-9]+"[[:space:]]*:[[:space:]]*"[^"]+"/) {
        line = substr($0, RSTART, RLENGTH)
        sz = line; sub(/^"/, "", sz); sub(/".*$/, "", sz)
        p = line; sub(/^[^:]*:[[:space:]]*"/, "", p); sub(/"$/, "", p)
        print sz "|" p
      }
    ' "$manifest"
  )
  [ "$has_128" -eq 1 ] || problems+=("manifest 'icons' must include a 128px icon")

  # Validate popup, content_scripts, and web_accessible_resources paths referenced in manifest.json
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    case "$ref" in
      *\**) continue ;;
    esac
    local rel
    rel="$(norm_relpath "$ref")"
    if [ ! -f "$src_root/$rel" ]; then
      problems+=("manifest reference not found: $ref")
    elif ! is_packaged "$rel"; then
      problems+=("manifest reference not packaged: $ref")
    fi
  done < <(
    awk '
      /"default_popup"[[:space:]]*:/ || /"service_worker"[[:space:]]*:/ || /"options_page"[[:space:]]*:/ {
        if (match($0, /:[[:space:]]*"[^"]+"/)) {
          v = substr($0, RSTART, RLENGTH)
          sub(/^:[[:space:]]*"/, "", v); sub(/"$/, "", v)
          print v
        }
      }
      /"js"[[:space:]]*:[[:space:]]*\[/ || /"css"[[:space:]]*:[[:space:]]*\[/ || /"resources"[[:space:]]*:[[:space:]]*\[/ {
        in_arr = 1
      }
      in_arr {
        s = $0
        while (match(s, /"[^"]+\.(js|mjs|css|html|png|json)"/)) {
          item = substr(s, RSTART + 1, RLENGTH - 2)
          if (item != "js" && item != "css" && item != "resources") print item
          s = substr(s, RSTART + RLENGTH)
        }
        if ($0 ~ /\]/) in_arr = 0
      }
    ' "$manifest"
  )

  # Validate HTML <script src>, <link href>, <img src> and JS/MJS relative imports
  while IFS= read -r rel_file; do
    [ -n "$rel_file" ] || continue
    local dir
    dir="$(dirname "$rel_file")"
    [ "$dir" = "." ] && dir=""

    case "$rel_file" in
      *.html)
        while IFS= read -r href; do
          [ -n "$href" ] || continue
          case "$href" in
            http:*|https:*|data:*|blob:*|mailto:*|chrome-extension:*|moz-extension:*|\#*//*|\#*) continue ;;
          esac
          local clean_href="${href%%\?*}"
          clean_href="${clean_href%%\#*}"
          [ -n "$clean_href" ] || continue
          local target
          if [[ "$clean_href" == /* ]]; then
            target="$(norm_relpath "$clean_href")"
          elif [ -n "$dir" ]; then
            target="$(norm_relpath "$dir/$clean_href")"
          else
            target="$(norm_relpath "$clean_href")"
          fi
          is_packaged "$target" || problems+=("$rel_file: references missing file $href")
        done < <(
          awk '
            {
              s = $0
              while (match(s, /<(script|link|img)[^>]*[[:space:]](src|href)[[:space:]]*=[[:space:]]*["\047][^"\047]+["\047]/)) {
                tag = substr(s, RSTART, RLENGTH)
                s = substr(s, RSTART + RLENGTH)
                if (match(tag, /(src|href)[[:space:]]*=[[:space:]]*["\047][^"\047]+["\047]/)) {
                  kv = substr(tag, RSTART, RLENGTH)
                  sub(/^(src|href)[[:space:]]*=[[:space:]]*["\047]/, "", kv)
                  sub(/["\047]$/, "", kv)
                  print kv
                }
              }
            }
          ' "$src_root/$rel_file"
        )
        ;;
      *.js|*.mjs)
        while IFS= read -r imp; do
          [ -n "$imp" ] || continue
          local target
          if [ -n "$dir" ]; then
            target="$(norm_relpath "$dir/$imp")"
          else
            target="$(norm_relpath "$imp")"
          fi
          is_packaged "$target" || problems+=("$rel_file: imports missing module $imp")
        done < <(
          awk '
            {
              s = $0
              while (match(s, /(import|export)[[:space:]][^;"\047]*["\047]\.\.?\/[^"\047]+["\047]/) ||
                     match(s, /import[[:space:]]*\([[:space:]]*["\047]\.\.?\/[^"\047]+["\047]/)) {
                stmt = substr(s, RSTART, RLENGTH)
                s = substr(s, RSTART + RLENGTH)
                if (match(stmt, /["\047]\.\.?\/[^"\047]+["\047]/)) {
                  m = substr(stmt, RSTART + 1, RLENGTH - 2)
                  print m
                }
              }
            }
          ' "$src_root/$rel_file"
        )
        ;;
    esac
  done < "$file_list_tmp"

  local count
  count="$(wc -l < "$file_list_tmp" | tr -d ' ')"
  rm -f "$file_list_tmp"

  if [ "${#problems[@]}" -gt 0 ]; then
    echo "Found ${#problems[@]} problem(s):" >&2
    for p in "${problems[@]}"; do
      echo "  - $p" >&2
    done
    return 1
  fi

  VALIDATED_COUNT="$count"
  VALIDATED_VERSION="$version"
  return 0
}

# ---------------------------------------------------------------------------
# Pure-Bash Protobuf & CRX3 Binary Packager + Verifier (OpenSSL)
# ---------------------------------------------------------------------------

write_le32() {
  local v="$1"
  printf "\\$(printf '%03o' $(( v & 255 )))\\$(printf '%03o' $(( (v >> 8) & 255 )))\\$(printf '%03o' $(( (v >> 16) & 255 )))\\$(printf '%03o' $(( (v >> 24) & 255 )))"
}

write_varint() {
  local v="$1"
  while [ "$v" -gt 127 ]; do
    printf "\\$(printf '%03o' $(( (v & 127) | 128 )))"
    v=$(( v >> 7 ))
  done
  printf "\\$(printf '%03o' $(( v & 127 )))"
}

write_pb_bytes_file() {
  local field="$1" file="$2" size
  size="$(wc -c < "$file" | tr -d ' ')"
  write_varint $(( (field << 3) | 2 ))
  write_varint "$size"
  cat "$file"
}

hex_to_chrome_id() {
  awk -v h="$1" 'BEGIN {
    alphabet = "abcdefghijklmnop"
    out = ""
    for (i = 1; i <= length(h); i++) {
      c = tolower(substr(h, i, 1))
      idx = index("0123456789abcdef", c)
      out = out substr(alphabet, idx, 1)
    }
    print out
  }'
}

build_crx3_package() {
  local zip_file="$1" out_crx="$2" key_file="$3"
  command -v openssl >/dev/null 2>&1 || {
    echo "Error: 'openssl' is required to sign CRX3 packages." >&2
    return 1
  }

  if [ ! -f "$key_file" ]; then
    mkdir -p "$(dirname "$key_file")"
    openssl genrsa -out "$key_file" 2048 >/dev/null 2>&1
    chmod 600 "$key_file"
  fi

  local tmp
  tmp="$(mktemp -d)"

  openssl rsa -in "$key_file" -pubout -outform DER -out "$tmp/pub.der" >/dev/null 2>&1
  openssl rsa -pubin -inform DER -in "$tmp/pub.der" -out "$tmp/pub.pem" >/dev/null 2>&1

  local sha_hex crx_id_hex i byte_hex
  sha_hex="$(openssl dgst -sha256 -binary "$tmp/pub.der" | od -An -tx1 | tr -d ' \n\t')"
  crx_id_hex="${sha_hex:0:32}"
  CRX_CHROME_ID="$(hex_to_chrome_id "$crx_id_hex")"

  : > "$tmp/crx_id.bin"
  i=0
  while [ "$i" -lt 32 ]; do
    byte_hex="${crx_id_hex:$i:2}"
    printf "\\$(printf '%03o' $(( 16#$byte_hex )))" >> "$tmp/crx_id.bin"
    i=$(( i + 2 ))
  done

  write_pb_bytes_file 1 "$tmp/crx_id.bin" > "$tmp/signed_data.bin"

  local signed_len
  signed_len="$(wc -c < "$tmp/signed_data.bin" | tr -d ' ')"
  {
    printf 'CRX3 SignedData\000'
    write_le32 "$signed_len"
    cat "$tmp/signed_data.bin"
    cat "$zip_file"
  } > "$tmp/to_sign.bin"

  openssl dgst -sha256 -sign "$key_file" -out "$tmp/sig.bin" "$tmp/to_sign.bin"
  # Self-verify the RSA-SHA256 signature before writing the CRX3 output
  openssl dgst -sha256 -verify "$tmp/pub.pem" -signature "$tmp/sig.bin" "$tmp/to_sign.bin" >/dev/null

  {
    write_pb_bytes_file 1 "$tmp/pub.der"
    write_pb_bytes_file 2 "$tmp/sig.bin"
  } > "$tmp/proof.bin"

  {
    write_pb_bytes_file 2 "$tmp/proof.bin"
    write_pb_bytes_file 10000 "$tmp/signed_data.bin"
  } > "$tmp/header.bin"

  local header_len
  header_len="$(wc -c < "$tmp/header.bin" | tr -d ' ')"
  {
    printf 'Cr24'
    write_le32 3
    write_le32 "$header_len"
    cat "$tmp/header.bin"
    cat "$zip_file"
  } > "$out_crx"

  rm -rf "$tmp"
}

# ---------------------------------------------------------------------------
# Archive & macOS Safari .app Bundle Builders
# ---------------------------------------------------------------------------

stage_extension_files() {
  local src_root="$1" stage_dir="$2"
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    mkdir -p "$stage_dir/$(dirname "$rel")"
    cp "$src_root/$rel" "$stage_dir/$rel"
  done < <(collect_packaged_files "$src_root")
}

zip_directory_contents() {
  local dir="$1" out_archive="$2"
  rm -f "$out_archive"
  (cd "$dir" && zip -X -9 -q -r "$out_archive" .)
}

build_safari_app_into_dir() {
  local safari_dir="$1" src_root="$2" version="$3"
  mkdir -p "$safari_dir"
  local app_dir="$safari_dir/$APP_DISPLAY_NAME.app"
  local appex_name="$APP_DISPLAY_NAME Extension"
  local contents="$app_dir/Contents"
  local macos_dir="$contents/MacOS"
  local res_dir="$contents/Resources"
  local swift_dir="$res_dir/SafariSources"
  local appex_contents="$contents/PlugIns/$appex_name.appex/Contents"
  local appex_macos="$appex_contents/MacOS"
  local appex_res="$appex_contents/Resources"

  rm -rf "$app_dir"
  mkdir -p "$macos_dir" "$res_dir" "$swift_dir" "$appex_macos" "$appex_res"

  printf 'APPL????' > "$contents/PkgInfo"

  cat <<EOF > "$contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>$APP_DISPLAY_NAME</string>
	<key>CFBundleExecutable</key>
	<string>$APP_DISPLAY_NAME</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon.png</string>
	<key>CFBundleIdentifier</key>
	<string>$BUNDLE_ID</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>$APP_DISPLAY_NAME</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>13.3</string>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
EOF

  cat <<EOF > "$appex_contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>$APP_DISPLAY_NAME</string>
	<key>CFBundleExecutable</key>
	<string>$appex_name</string>
	<key>CFBundleIdentifier</key>
	<string>$BUNDLE_ID.Extension</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>$appex_name</string>
	<key>CFBundlePackageType</key>
	<string>XPC!</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>13.3</string>
	<key>NSExtension</key>
	<dict>
		<key>NSExtensionPointIdentifier</key>
		<string>com.apple.Safari.web-extension</string>
		<key>NSExtensionPrincipalClass</key>
		<string>SafariWebExtensionHandler</string>
	</dict>
</dict>
</plist>
EOF

  cp "$src_root/icons/icon128.png" "$res_dir/AppIcon.png"

  cat <<EOF > "$swift_dir/HostApp.swift"
import AppKit
import SafariServices

let extensionBundleIdentifier = "$BUNDLE_ID.Extension"

class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let rect = NSRect(x: 0, y: 0, width: 460, height: 240)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.center()
        window.title = "$APP_DISPLAY_NAME"

        let content = NSView(frame: rect)
        let title = NSTextField(labelWithString: "$APP_DISPLAY_NAME")
        title.font = NSFont.boldSystemFont(ofSize: 18)
        title.frame = NSRect(x: 28, y: 176, width: 404, height: 28)

        let body = NSTextField(wrappingLabelWithString: "1. Click the button below to open Safari Extensions settings.\n2. Enable '$APP_DISPLAY_NAME' and allow access to discord.com.\n3. Open Discord in Safari and click the toolbar icon to export messages & chat snapshots.")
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
    }

    @objc func openSafariPrefs() {
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
EOF

  cat <<'EOF' > "$swift_dir/SafariWebExtensionHandler.swift"
import Foundation
import SafariServices

@objc(SafariWebExtensionHandler)
class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        context.completeRequest(returningItems: nil, completionHandler: nil)
    }
}
EOF

  stage_extension_files "$src_root" "$appex_res"
  write_safari_manifest "$src_root/manifest.json" "$appex_res/manifest.json"

  local host_bin="$macos_dir/$APP_DISPLAY_NAME"
  local appex_bin="$appex_macos/$appex_name"
  SAFARI_NATIVE_MACHO="false"

  if [ "$(uname -s)" = "Darwin" ] && command -v swiftc >/dev/null 2>&1; then
    if swiftc -O "$swift_dir/HostApp.swift" -framework AppKit -framework SafariServices -o "$host_bin" &&
       swiftc -O -parse-as-library -application-extension "$swift_dir/SafariWebExtensionHandler.swift" \
         -framework Foundation -framework SafariServices -Xlinker -e -Xlinker _NSExtensionMain -o "$appex_bin"; then
      chmod 755 "$host_bin" "$appex_bin"
      if command -v codesign >/dev/null 2>&1; then
        codesign --force --deep --sign - "$app_dir" >/dev/null 2>&1 || true
      fi
      SAFARI_NATIVE_MACHO="true"
    fi
  fi

  if [ "$SAFARI_NATIVE_MACHO" != "true" ]; then
    cat <<EOF > "$host_bin"
#!/bin/sh
# Cross-platform launcher stub generated on a non-macOS host.
# When run on macOS with Xcode Command Line Tools installed, compiles the native Mach-O binaries in-place.
set -e
APP_DIR="\$(cd "\$(dirname "\$0")/../.." && pwd)"
SRC_DIR="\$APP_DIR/Contents/Resources/SafariSources"
APPEX_DIR="\$APP_DIR/Contents/PlugIns/$appex_name.appex"

if [ "\$(uname -s)" = "Darwin" ] && command -v swiftc >/dev/null 2>&1; then
  TMP_HOST="\$APP_DIR/Contents/MacOS/.host_bin"
  TMP_EXT="\$APPEX_DIR/Contents/MacOS/$appex_name"
  swiftc -O "\$SRC_DIR/HostApp.swift" -framework AppKit -framework SafariServices -o "\$TMP_HOST"
  swiftc -O -parse-as-library -application-extension "\$SRC_DIR/SafariWebExtensionHandler.swift" \\
    -framework Foundation -framework SafariServices -Xlinker -e -Xlinker _NSExtensionMain -o "\$TMP_EXT"
  mv "\$TMP_HOST" "\$APP_DIR/Contents/MacOS/$APP_DISPLAY_NAME"
  chmod 755 "\$APP_DIR/Contents/MacOS/$APP_DISPLAY_NAME" "\$TMP_EXT"
  codesign --force --deep --sign - "\$APP_DIR" >/dev/null 2>&1 || true
  exec "\$APP_DIR/Contents/MacOS/$APP_DISPLAY_NAME"
fi

if [ "\$(uname -s)" = "Darwin" ] && command -v osascript >/dev/null 2>&1; then
  osascript -e 'display alert "$APP_DISPLAY_NAME" message "Install Xcode Command Line Tools (xcode-select --install) and re-open this app (or run scripts/build_safari_macos.sh) to compile and register the Safari Web Extension."'
fi
exit 0
EOF
    cat <<'EOF' > "$appex_bin"
#!/bin/sh
# Compiled to native Mach-O on macOS via scripts/build_safari_macos.sh or first launch.
exit 0
EOF
    chmod 755 "$host_bin" "$appex_bin"
  fi

  local safari_zip="$safari_dir/$PACKAGE_NAME-$version-safari-app.zip"
  rm -f "$safari_zip"
  (cd "$safari_dir" && zip -X -9 -q -r "$safari_zip" "$APP_DISPLAY_NAME.app")
}

build_three_browsers_into() {
  local target_dir="$1" src_root="$2" key_file="$3"
  local version
  version="$(json_top_string "$src_root/manifest.json" "version")"

  rm -rf "$target_dir"
  local chromium_dir="$target_dir/chromium"
  local firefox_dir="$target_dir/firefox"
  local safari_dir="$target_dir/safari"
  mkdir -p "$chromium_dir" "$firefox_dir" "$safari_dir"

  local stage_tmp
  stage_tmp="$(mktemp -d)"

  # 1. Chromium (.zip + .crx)
  local chr_stage="$stage_tmp/chromium"
  mkdir -p "$chr_stage"
  stage_extension_files "$src_root" "$chr_stage"
  local chr_zip="$chromium_dir/$PACKAGE_NAME-$version-chromium.zip"
  local chr_crx="$chromium_dir/$PACKAGE_NAME-$version-chromium.crx"
  zip_directory_contents "$chr_stage" "$chr_zip"
  build_crx3_package "$chr_zip" "$chr_crx" "$key_file"

  # 2. Firefox (.xpi + .zip)
  local ff_stage="$stage_tmp/firefox"
  mkdir -p "$ff_stage"
  stage_extension_files "$src_root" "$ff_stage"
  write_firefox_manifest "$src_root/manifest.json" "$ff_stage/manifest.json"
  local ff_xpi="$firefox_dir/$PACKAGE_NAME-$version-firefox.xpi"
  local ff_zip="$firefox_dir/$PACKAGE_NAME-$version-firefox.zip"
  zip_directory_contents "$ff_stage" "$ff_xpi"
  cp "$ff_xpi" "$ff_zip"

  rm -rf "$stage_tmp"

  # 3. Safari (.app + -safari-app.zip)
  build_safari_app_into_dir "$safari_dir" "$src_root" "$version"

  cat <<EOF > "$target_dir/VERSION.json"
{
  "version": "$version",
  "chrome_extension_id": "$CRX_CHROME_ID",
  "gecko_addon_id": "$GECKO_ADDON_ID",
  "safari_bundle_id": "$BUNDLE_ID",
  "safari_native_macho": $SAFARI_NATIVE_MACHO
}
EOF
}

# ---------------------------------------------------------------------------
# dist/ Cleanup, Auto-Archive & Git History Builder
# ---------------------------------------------------------------------------

clean_loose_dist_root() {
  local key_file="$1"
  mkdir -p "$DIST"
  if [ -f "$DIST/crx-signing-key.pem" ] && [ ! -f "$key_file" ]; then
    mkdir -p "$(dirname "$key_file")"
    mv "$DIST/crx-signing-key.pem" "$key_file"
    chmod 600 "$key_file"
  fi
  for entry in "$DIST"/*; do
    [ -e "$entry" ] || continue
    local base
    base="$(basename "$entry")"
    case "$base" in
      latest|archive|README.md|safari-xcode) ;;
      *) rm -rf "$entry" ;;
    esac
  done
}

auto_archive_previous_latest() {
  local current_version="$1"
  local meta="$LATEST_DIR/VERSION.json"
  [ -f "$meta" ] || return 0
  local old_ver
  old_ver="$(json_top_string "$meta" "version")"
  if [ -n "$old_ver" ] && [ "$old_ver" != "$current_version" ]; then
    mkdir -p "$ARCHIVE_DIR"
    rm -rf "$ARCHIVE_DIR/v$old_ver"
    mv "$LATEST_DIR" "$ARCHIVE_DIR/v$old_ver"
  fi
}

build_history_from_git() {
  local current_version="$1" key_file="$2"
  command -v git >/dev/null 2>&1 || return 0
  [ -d "$ROOT/.git" ] || return 0

  local seen_file
  seen_file="$(mktemp)"

  while IFS= read -r commit; do
    [ -n "$commit" ] || continue
    local tmp_manifest
    tmp_manifest="$(mktemp)"
    if git -C "$ROOT" show "$commit:manifest.json" > "$tmp_manifest" 2>/dev/null; then
      local ver
      ver="$(json_top_string "$tmp_manifest" "version")"
      if [ -n "$ver" ] && [ "$ver" != "$current_version" ] && ! grep -Fxq "$ver" "$seen_file"; then
        echo "$ver" >> "$seen_file"
        local work_tmp
        work_tmp="$(mktemp -d)"
        git -C "$ROOT" archive --format=tar "$commit" | (cd "$work_tmp" && tar -xf -)
        mkdir -p "$ARCHIVE_DIR"
        build_three_browsers_into "$ARCHIVE_DIR/v$ver" "$work_tmp" "$key_file"
        echo "Archived v$ver -> dist/archive/v$ver/ (chromium, firefox, safari)"
        rm -rf "$work_tmp"
      fi
    fi
    rm -f "$tmp_manifest"
  done < <(git -C "$ROOT" rev-list --all)

  rm -f "$seen_file"
}

write_dist_readme() {
  local latest_version="$1"
  local arch_rows=""

  if [ -d "$ARCHIVE_DIR" ]; then
    while IFS= read -r vdir; do
      [ -n "$vdir" ] || continue
      local v="${vdir#v}"
      arch_rows="${arch_rows}| \`archive/$vdir/\` | Bản cũ \`$vdir\` (chia sẵn \`chromium/\`, \`firefox/\`, \`safari/\`) |"$'\n'
    done < <(cd "$ARCHIVE_DIR" && ls -1d v* 2>/dev/null | sort -t. -k1,1nr -k2,2nr -k3,3nr)
  fi

  if [ -z "$arch_rows" ]; then
    arch_rows="| \`archive/\` | Chưa có bản lưu trữ cũ (chạy \`bash scripts/package.sh --with-history\` để dựng từ lịch sử Git) |"$'\n'
  fi

  cat <<EOF > "$DIST/README.md"
# Thư mục phân phối (\`dist/\`) — Message Exporter for Discord

Cấu trúc được phân tách rõ giữa **bản mới nhất (\`latest/\` — v$latest_version)** và **các bản cũ (\`archive/\`)**, mỗi phiên bản chia riêng cho **3 nhóm trình duyệt**:

\`\`\`text
dist/
├── latest/                  # Bản mới nhất (v$latest_version)
│   ├── chromium/            # Chrome, Edge, Brave, Opera (.zip + .crx)
│   ├── firefox/             # Firefox, LibreWolf, Waterfox, Zen (.xpi + .zip)
│   └── safari/              # macOS Safari (.app + -safari-app.zip)
└── archive/                 # Các phiên bản cũ
    └── v<version>/
        ├── chromium/
        ├── firefox/
        └── safari/
\`\`\`

## Phiên bản hiện có

| Thư mục | Mô tả |
| ------- | ----- |
| \`latest/\` | **Bản mới nhất \`v$latest_version\`** — hỗ trợ đầy đủ Chromium, Firefox, Safari + Chat Snapshots (\`.docx\` Google Docs & \`.zip\` PNG) |
${arch_rows%$'\n'}

## Cài đặt theo từng trình duyệt

- **Chromium (\`latest/chromium/\`)**:
  - Giải nén \`*-chromium.zip\` (hoặc chọn thư mục gốc repo) qua \`chrome://extensions\` → *Developer mode* → *Load unpacked*.
  - Hoặc dùng \`*-chromium.crx\` (CRX3 đã ký RSA-2048) trên Chromium / Linux / Enterprise Policy.
- **Firefox (\`latest/firefox/\`)**:
  - Mở \`about:debugging\` → *This Firefox* → *Load Temporary Add-on…* → chọn \`*-firefox.xpi\` (hoặc cài trực tiếp trên Firefox Developer Edition / Nightly / ESR / LibreWolf).
- **Safari (\`latest/safari/\`)**:
  - Trên máy Mac có Xcode Command Line Tools (\`xcode-select --install\`), chạy \`bash scripts/build_safari_macos.sh\` (hoặc mở \`Message Exporter for Discord.app\`) để biên dịch nhị phân Mach-O & \`codesign\`, sau đó bật trong *Safari → Settings → Extensions*.
EOF
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

VALIDATED_COUNT=0
VALIDATED_VERSION=""
validate_source_tree "$ROOT"
echo "OK: $VALIDATED_COUNT files validated across Chromium, Firefox, and Safari manifests."

if [ "$CHECK_ONLY" -eq 1 ]; then
  exit 0
fi

KEY_FILE="${CUSTOM_KEY:-$KEYS_DIR/crx-signing-key.pem}"
clean_loose_dist_root "$KEY_FILE"
auto_archive_previous_latest "$VALIDATED_VERSION"

CRX_CHROME_ID=""
SAFARI_NATIVE_MACHO="false"
build_three_browsers_into "$LATEST_DIR" "$ROOT" "$KEY_FILE"

echo "Built latest (v$VALIDATED_VERSION):"
echo "  [Chromium] dist/latest/chromium/$PACKAGE_NAME-$VALIDATED_VERSION-chromium.zip & $PACKAGE_NAME-$VALIDATED_VERSION-chromium.crx (id=$CRX_CHROME_ID)"
echo "  [Firefox ] dist/latest/firefox/$PACKAGE_NAME-$VALIDATED_VERSION-firefox.xpi & $PACKAGE_NAME-$VALIDATED_VERSION-firefox.zip"
echo "  [Safari  ] dist/latest/safari/$APP_DISPLAY_NAME.app/ & $PACKAGE_NAME-$VALIDATED_VERSION-safari-app.zip"

if [ "$WITH_HISTORY" -eq 1 ]; then
  build_history_from_git "$VALIDATED_VERSION" "$KEY_FILE"
fi

write_dist_readme "$VALIDATED_VERSION"
