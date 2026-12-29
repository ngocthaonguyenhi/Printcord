# Printcord

[
![Beta](https://img.shields.io/badge/Status-Beta-blue)](https://github.com/ngocthaonguyenhi/Printcord)
[![License](https://img.shields.io/github/license/ngocthaonguyenhi/Printcord)](https://github.com/ngocthaonguyenhi/Printcord/blob/main/LICENSE)
[![Stars](https://img.shields.io/github/stars/ngocthaonguyenhi/Printcord)](https://github.com/ngocthaonguyenhi/Printcord/stargazers)
[![Forks](https://img.shields.io/github/forks/ngocthaonguyenhi/Printcord)](https://github.com/ngocthaonguyenhi/Printcord/network/members)
[![Issues](https://img.shields.io/github/issues/ngocthaonguyenhi/Printcord)](https://github.com/ngocthaonguyenhi/Printcord/issues)
[![Last Commit](https://img.shields.io/github/last-commit/ngocthaonguyenhi/Printcord)](https://github.com/ngocthaonguyenhi/Printcord/commits/main)

---

![Browser Extension](https://img.shields.io/badge/Type-Browser%20Extension-blue)
![Local Only](https://img.shields.io/badge/Privacy-Local--Only-informational)
![Open Source](https://img.shields.io/badge/Open%20Source-Yes-success)
![Browsers](https://img.shields.io/badge/Browsers-Chrome%20%7C%20Edge%20%7C%20Brave%20%7C%20Firefox%20%7C%20Safari-orange
)

An open-source (MPL-2.0), local-only **Chrome / Edge / Brave / Firefox / Safari** WebExtension that exports messages, **attachments** (images, videos, audio, files), and **chat snapshots (screenshots)** from a Discord channel or DM to **HTML**, **JSON**, **CSV**, **TXT**, **Google Docs / Word (`.docx`)**, **PNG Snapshot Archives (`.zip`)**, and **Offline ZIP Bundles**.

- **100% local & zero telemetry**: no build step, no external dependencies, no accounts, no analytics, no paywall.
- **Minimal permissions**: only `storage` (remember your preferences) and `activeTab` (for optional 100% live screen snapshot capture) plus `discord.com` and Discord's media CDNs (`cdn.discordapp.com`, `media.discordapp.net`) to archive attachments directly on your machine.
- **Memory-only token handling**: your session token stays in isolated memory and is never written to the DOM or sent anywhere other than `discord.com`.
- **Independent project**: original clean-room codebase and visual identity (graphite + teal/sky palette). Not affiliated with or endorsed by Discord Inc.

> [!WARNING]
> Exporting uses your own Discord session to call Discord's API. Automating a user account may violate
> [Discord's Terms of Service](https://discord.com/terms) and could get your account limited or banned.
> Use it at your own risk and only on conversations you are allowed to archive.

## Features

- **Quick Popup**: auto-detects the open server/channel or DM (with icon & name), format & snapshot tiles (`HTML`, `JSON`, `CSV`, `TXT`, `DOCX`, `PNG`), snapshot capture mode (`API Dark UI` or `Live Screen 100%`), segmented time-range presets (`All`, `24h`, `7 days`, `30 days`, `Custom`), message limit, attachment archiver filters (**Images**, **Videos**, **Audio**, **Files**, **Embeds & Stickers**), and auto-download toggle.
- **Live Export Dashboard**:
  - **Pause / Resume** and **Stop** (save partial export at any point).
  - Live progress bar, elapsed timer, and real-time counters (**Messages**, **Attachments + total size**, **Participants**, **Messages/sec**).
  - **Chat Snapshots (`.docx` for Google Docs / Word + `.zip` PNG strips)**:
    - **API Dark UI**: renders Retina (`2x`) Discord Dark (`#313338`) chat screenshot strips directly from fetched API data in the background — pre-fetching & embedding avatars, clan tags, system welcome messages (*"Wave to say hi!"*), stickers, emojis, attachments, and rich embeds, sliced cleanly between message boundaries with zero scrollbar.
    - **Live Screen 100%**: auto-scrolls the open Discord tab (`Newest → older` auto-ordered chronologically, or `Current view ↓`), hides floating *"Jump to Present"* bars and hover toolbars, and crops `captureVisibleTab` frames strictly along message boundaries for 100% pixel-identical screenshots.
    - Packages frames into **`Google Docs (.docx)`** (6.5" stacked rows ready to upload/open directly in Google Docs or Word) and/or **`Snapshots (.zip)`** (`snapshots/snapshot_0001.png`, … + `_index.tsv`), plus an interactive **Snapshots** preview sheet right inside the dashboard.
  - **Attachment & Offline Archiver (`.zip`)**: built-in pure-JS PKZIP/ZIP64 archiver downloads images, videos, audio, and files concurrently into **`Attachments (.zip)`** or a self-contained **`Offline Bundle (.zip)`** where HTML/JSON/CSV/TXT automatically reference local `attachments/...` paths so media works offline forever even after Discord CDN links expire.
  - Instant snapshot downloads in any format + **Attachment links (`.txt`)** export, even while fetching is still running or paused.
  - Built-in **Live Preview** pane and **Dark / Light** theme switcher.
- **Standalone HTML Archive**:
  - Zero JavaScript (`Content-Security-Policy: default-src 'none'`) for safe offline viewing.
  - Sticky glassmorphic top bar with **Jump to date** menu, `↑ Top` / `↓ End` shortcuts, and a pure-CSS **Dark / Light** theme toggle.
  - Hero summary card with server/channel icon, topic, date span, stat chips, and collapsible **Participants** breakdown.
  - Rich rendering for replies, markdown, code blocks, mentions, custom/jumbo emojis, spoilers, polls, forwarded messages, embeds, attachments, stickers, reactions, and print-ready styles.

## Install (Chrome / Edge / Brave, Firefox & Safari)

### Chrome / Edge / Brave (`.zip`, unpacked, or `.crx`)
1. Run `bash scripts/package.sh` (or clone this repository).
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select this repository folder (or unzip `dist/latest/chromium/discord-message-exporter-<version>-chromium.zip`).
5. *(Optional `.crx`)*: `dist/latest/chromium/discord-message-exporter-<version>-chromium.crx` is a signed **CRX3** package suitable for Chromium / Linux / Brave / enterprise policy self-hosting (note: Chrome Stable on Windows/macOS restricts `.crx` installs outside the Web Store; use **Load unpacked** there).
6. Reload any open Discord tabs.

### Firefox (`.xpi`)
1. Run `bash scripts/package.sh` to generate `dist/latest/firefox/discord-message-exporter-<version>-firefox.xpi` (Firefox 128+ MV3).
2. **Temporary / Developer load**: open `about:debugging` → **This Firefox** → **Load Temporary Add-on…** → pick `dist/latest/firefox/discord-message-exporter-<version>-firefox.xpi`.
3. **Permanent install**: on Firefox Developer Edition / Nightly / ESR / LibreWolf / Waterfox (with `xpinstall.signatures.required` set to `false` in `about:config`), open the `.xpi` directly in Firefox — or upload the `.xpi` to [AMO](https://addons.mozilla.org/developers/) for free self-distributed signing.

### Safari on macOS (`.app`)
1. Run `bash scripts/package.sh` (or `bash scripts/build_safari_macos.sh` on macOS with Xcode Command Line Tools installed) to produce **`dist/latest/safari/Message Exporter for Discord.app`**.
   - When run on **macOS**, `package.sh` automatically compiles the native `AppKit` + `SafariServices` Mach-O binaries (`swiftc`) and ad-hoc signs (`codesign`) the `.app` & `.appex` bundles.
   - When run on **Linux/Windows**, `package.sh` assembles the complete `.app` + `.appex` bundle directory (and `dist/latest/safari/discord-message-exporter-<version>-safari-app.zip`); opening it on a Mac with Xcode Command Line Tools or running `bash scripts/build_safari_macos.sh` compiles the native Mach-O binary in seconds (you can also pass `--xcode` to generate a full Xcode project via `xcrun safari-web-extension-converter`).
2. Launch **`Message Exporter for Discord.app`** once, enable **Safari → Settings → Developer → Allow unsigned extensions**, then turn on **Message Exporter for Discord** in **Safari → Settings → Extensions**.

## Packaging & Testing

No Python or third-party packages are needed to package — only standard Unix/macOS shell utilities (`bash`, `zip`, `openssl`, `awk`, `od`):

```sh
bash scripts/package.sh --check          # validate Chromium, Firefox & Safari manifests, HTML refs, ES imports & PNGs
bash scripts/package.sh                  # build dist/latest/{chromium,firefox,safari} (auto-archives previous latest)
bash scripts/package.sh --with-history   # also rebuild historical v0.1.0..v0.5.0 releases into dist/archive/
bash scripts/package.sh --key mykey.pem  # sign .crx with a custom persistent RSA-2048 PEM key
bash scripts/build_safari_macos.sh       # on macOS: compile & sign native Mach-O .app (add --xcode for Xcode project)
```

To run the 100-case test suite (markdown, XSS/CSP escaping, HTML/JSON/CSV/TXT/DOCX/Snapshot formatters):

```sh
node tests/run.mjs                   # with Node 18+ (also updates tests/output/sample.*)
# Or without Node.js: serve the repo (`python3 -m http.server`) and open /tests/browser.html
```

## Output formats

| Format | Contents |
| ------ | -------- |
| HTML   | Self-contained, zero-JS archive page with hero summary, date jumper, CSS theme switch, replies, media, embeds, polls, and reactions. |
| JSON   | Normalized messages plus channel, server, role, and range metadata (`local_path` included inside Offline Bundles). |
| CSV    | One row per message (UTF-8 with BOM, hardened against spreadsheet formula injection). |
| TXT    | Clean `<Name>: <Message> - (<Extras>) [<Time>]` transcript (plus optional attachment URL list `.txt`). |
| DOCX   | **`Google Docs (.docx)`**: OpenXML document with sequential PNG chat screenshot strips stacked row-by-row across 6.5" pages, ready to upload/open directly in Google Docs or Word. |
| PNG    | **`Snapshots (.zip)`**: numbered Retina PNG chat screenshot strips (`snapshots/snapshot_0001.png`, …) + `snapshots/_index.tsv` manifest. |
| ZIP    | **`Attachments (.zip)`** (downloaded images, videos, audio, files + `_index.tsv`) or **`Offline Bundle (.zip)`** (selected chat formats rewritten to local `attachments/...` paths + media files). |

Discord CDN URLs expire after ~24 hours; use **Offline Bundle (`.zip`)** or enable **Archive attachments** in the popup whenever you want permanent offline copies of images, videos, audio, and files.

## Architecture

```
discord.com page
  └─ src/inject.js   (MAIN world)  observes the Authorization header of Discord's own requests
        │ window.postMessage
  └─ src/content.js  (isolated)    keeps the token in memory + drives message-aligned live screen capture
        │ chrome.tabs.sendMessage
popup/      choose formats, snapshot modes, time range presets & attachment filters → opens export/export.html
export/     rate-limit-aware fetcher with pause/resume, live stats, snapshot generator, ZIP archiver & preview
src/lib/    api.js, normalize.js, markdown.js, html.js, formatters.js, snapshot.js, live_capture.js, docx.js, attachments.js, zip.js, util.js
src/ui/     theme.css (shared graphite + teal/sky design system), dom.js
icons/      extension icons (generated by scripts/make_icons.py)
scripts/    package.sh (pure-shell validator + multi-browser packager), build_safari_macos.sh — not shipped in the package
```

## License & Disclaimer

Released under the [Mozilla Public License 2.0 (MPL-2.0)](LICENSE).
This project is an independent open-source tool and is **not affiliated with, associated with, authorized by, or endorsed by Discord Inc.**

---

## Tiếng Việt

Tiện ích mã nguồn mở (MPL-2.0) chạy hoàn toàn cục bộ trên **Chrome / Edge / Brave / Firefox / Safari** để xuất tin nhắn, **tệp đính kèm** (ảnh, video, âm thanh, tài liệu) và **ảnh chụp đoạn chat (Chat Snapshots)** từ kênh hoặc DM trên Discord sang **HTML**, **JSON**, **CSV**, **TXT**, **Google Docs / Word (`.docx`)**, **bộ ảnh chụp PNG (`.zip`)** và **gói lưu trữ ngoại tuyến `.zip`**. Thiết kế giao diện và mã nguồn độc lập hoàn toàn (bảng màu Graphite + Teal/Sky), không liên kết hay trực thuộc Discord Inc.

- **Xuất Chat Snapshots (`.docx` cho Google Docs + `.zip` ảnh PNG)** với **2 cơ chế**:
  - **API Dark UI**: kết xuất ngầm các dải ảnh chụp giao diện Discord Dark (`#313338`, độ phân giải 2x sắc nét) trực tiếp từ dữ liệu API — nhúng đầy đủ avatar, clan tag, lời chào hệ thống (*"Wave to say hi!"*), sticker, custom emoji, ảnh đính kèm và rich embed; tự động cắt theo ranh giới tin nhắn (không dính thanh cuộn, không cắt đôi chữ hay ảnh).
  - **Live Screen 100%**: tự động cuộn tab Discord thật (`Newest → older` tự sắp theo thứ tự thời gian từ cũ đến mới, hoặc `Current view ↓` cuộn từ vị trí đang xem xuống), tự ẩn thanh nổi *"Jump to Present"* và thanh công cụ hover để chụp 100% pixel giao diện thật theo từng cụm tin nhắn.
  - Xuất trực tiếp thành file **`.docx`** (xếp các ảnh chụp nối hàng từ trên xuống dưới theo khổ lề chuẩn Google Docs, mở/upload thẳng lên Google Docs) kèm gói **`.zip`** chứa từng ảnh `.png` đánh số thứ tự và khung xem trước **Snapshots** ngay trên trang Export.

- **Lưu trữ Attachment đầy đủ (Ảnh, Video, Audio, File)**: bộ nén ZIP/ZIP64 thuần JS tải song song các tệp đính kèm về máy thành **`Attachments (.zip)`** hoặc **`Offline Bundle (.zip)`** (tự động đổi đường dẫn trong HTML/JSON/CSV/TXT sang thư mục cục bộ `attachments/...` để mở xem ảnh, phát video/âm thanh ngoại tuyến vĩnh viễn ngay cả khi link CDN của Discord hết hạn).
- **Giao diện Popup**: tự nhận diện tên & biểu tượng server/kênh ở tab hiện tại, chọn định dạng, mốc thời gian (`All`, `24h`, `7 days`, `30 days`, `Custom`), lọc loại tệp đính kèm (`Images`, `Videos`, `Audio`, `Files`, `Embeds & Stickers`), giới hạn số tin nhắn và tự động tải khi hoàn tất.
- **Trang Export trực quan**: hỗ trợ **Pause / Resume**, **Stop** (dừng và giữ phần đã tải), thanh tiến trình cho cả tin nhắn lẫn tệp đính kèm, bộ đếm thời gian thực (tin nhắn, tệp + tổng dung lượng, người tham gia, tốc độ tải), chuyển đổi giao diện **Dark / Light** và khung **Live Preview**.
- **File HTML xuất ra**: độc lập 100%, không dùng JavaScript (`CSP default-src 'none'`), có thanh điều hướng nhảy theo ngày (`Jump to date`), nút đổi giao diện Sáng/Tối thuần CSS, thẻ tổng quan kênh + danh sách người tham gia, hỗ trợ đầy đủ reply, embed, poll, spoiler, emoji, reaction và in ấn.

**Cài đặt trên các trình duyệt:**
- **Chrome / Edge / Brave (`dist/latest/chromium/`)**: mở `chrome://extensions` → bật *Developer mode* → *Load unpacked* → chọn thư mục dự án hoặc giải nén file `*-chromium.zip` (hoặc cài `*-chromium.crx` chuẩn CRX3 trên Chromium / Linux / Enterprise policy).
- **Firefox (`dist/latest/firefox/`)**: mở `about:debugging` → *This Firefox* → *Load Temporary Add-on…* → chọn `*-firefox.xpi` (hoặc cài vĩnh viễn trên Firefox Developer Edition / Nightly / ESR / LibreWolf hay ký miễn phí qua AMO).
- **Safari trên macOS (`dist/latest/safari/`)**: chạy `bash scripts/package.sh` hoặc `bash scripts/build_safari_macos.sh` trên máy Mac (có Xcode Command Line Tools) để biên dịch & ký Mach-O cho `Message Exporter for Discord.app`, mở app 1 lần rồi bật trong *Safari → Settings → Extensions* (bật *Allow unsigned extensions* trong tab *Developer*).

**Đóng gói & quản lý phiên bản (`dist/latest/` & `dist/archive/`):** chạy `bash scripts/package.sh` (thêm `--with-history` nếu muốn dựng lại toàn bộ các bản cũ từ Git) để xuất gọn gàng từng nhóm trình duyệt (`chromium/`, `firefox/`, `safari/`) cho bản mới nhất và các bản lưu trữ cũ.

**Lưu ý:** việc dùng phiên đăng nhập cá nhân để gọi API có thể vi phạm Điều khoản Dịch vụ của Discord. Hãy tự cân nhắc rủi ro và chỉ sao lưu các cuộc trò chuyện bạn được phép truy cập.
