// Test cases shared by the Node runner (tests/run.mjs) and the browser runner (tests/browser.html).
import {
  classifyAttachment,
  collectAttachments,
  summarizeAttachments,
} from "../src/lib/attachments.js";
import {
  buildSnapshotsDocxSync,
  buildSnapshotsZipSync,
  computeDocxImageExtent,
  readPngDimensions,
} from "../src/lib/docx.js";
import { ext } from "../src/lib/ext.js";
import { escapeHtml, isJumboable, renderMarkdown, toPlainText } from "../src/lib/markdown.js";
import { FORMATS, normalizeMessage } from "../src/lib/formatters.js";
import { buildRenderContext } from "../src/lib/normalize.js";
import {
  buildDiscordDarkDividerHtml,
  buildDiscordDarkMessageHtml,
  cleanReplyPreviewText,
  fitImageBox,
  planMessageSlices,
  sanitizeXmlText,
} from "../src/lib/snapshot.js";
import { crc32Update, ZipWriter } from "../src/lib/zip.js";

/** Runs every check. Returns { passed, failed, log: string[], outputs: { [ext]: string } }. */
export function runTests() {
  const log = [];
  let passed = 0;
  let failed = 0;

  function check(name, actual, { has = [], not = [], equals } = {}) {
    const problems = [];
    if (equals !== undefined && actual !== equals) problems.push(`expected ${JSON.stringify(equals)}`);
    for (const h of has) if (!actual.includes(h)) problems.push(`missing ${JSON.stringify(h)}`);
    for (const n of not) if (actual.includes(n)) problems.push(`unexpected ${JSON.stringify(n)}`);
    if (problems.length) {
      failed++;
      log.push(`✗ ${name}\n    got: ${JSON.stringify(actual)}\n    ${problems.join("\n    ")}`);
    } else {
      passed++;
    }
  }

  const ctx = {
    users: { "111111111111111111": "Alice", "222222222222222222": "Bob" },
    roles: {
      "333333333333333333": { name: "Moderator", color: 0x3498db },
      "444444444444444444": { name: "@everyone", color: 0 },
    },
    channels: { "555555555555555555": "general" },
    now: Date.UTC(2026, 10, 23),
  };
  const md = (s, o) => renderMarkdown(s, ctx, o);

  // --- Mentions (blue) -------------------------------------------------------
  check("user mention", md("hi <@111111111111111111>!"), { has: ['<span class="mention" title="111111111111111111">@Alice</span>'] });
  check("user mention (nick)", md("<@!222222222222222222>"), { has: [">@Bob</span>"] });
  check("unknown user", md("<@999999999999999999>"), { has: ["@unknown-user"] });
  check("role mention colored", md("<@&333333333333333333>"), { has: ["color:#3498db", "rgba(52,152,219,0.1)", "@Moderator"] });
  check("@everyone role", md("<@&444444444444444444>"), { has: [">@everyone</span>"], not: ["@@everyone"] });
  check("channel mention", md("see <#555555555555555555>"), { has: ['<span class="mention channel">#general</span>'] });
  check("@here", md("@here look"), { has: ['<span class="mention">@here</span>'] });
  check("slash command", md("</ban:123456789012345678>"), { has: ['<span class="mention command">/ban</span>'] });

  // --- Formatting -------------------------------------------------------------
  check("bold", md("**b**"), { equals: "<strong>b</strong>" });
  check("italic *", md("*i*"), { equals: "<em>i</em>" });
  check("italic _", md("_i_"), { equals: "<em>i</em>" });
  check("snake_case not italic", md("snake_case_word"), { equals: "snake_case_word" });
  check("bold italic", md("***x***"), { equals: "<strong><em>x</em></strong>" });
  check("underline", md("__u__"), { equals: "<u>u</u>" });
  check("underline italic", md("__*x*__"), { equals: "<u><em>x</em></u>" });
  check("strike", md("~~s~~"), { equals: "<s>s</s>" });
  check("inline code keeps markdown raw", md("`**x** <b>`"), { equals: '<code class="inline">**x** &lt;b&gt;</code>' });
  check("code block", md("```js\nconst a = 1 < 2;\n```"), { has: ['<pre class="codeblock"><code data-lang="js">const a = 1 &lt; 2;</code></pre>'] });
  check("spoiler", md("||secret||"), { has: ['<label class="spoiler"><input type="checkbox"><span class="spoiler-text">secret</span></label>'] });
  check("escape", md("\\*not italic\\*"), { equals: "*not italic*" });
  check("newline", md("a\nb"), { equals: "a<br>b" });
  check("heading", md("# Title\ntext"), { equals: "<h1>Title</h1>text" });
  check("heading needs line start", md("a # b"), { equals: "a # b" });
  check("subtext", md("-# small"), { has: ['<span class="subtext">small</span>'] });
  check("quote", md("> q1\n> q2\nafter"), { equals: "<blockquote>q1<br>q2</blockquote>after" });
  check("block quote", md(">>> all\nof this"), { equals: "<blockquote>all<br>of this</blockquote>" });
  check("list", md("- a\n- **b**"), { equals: "<ul><li>a</li><li><strong>b</strong></li></ul>" });
  check("ordered list", md("3. x\n4. y"), { equals: '<ol start="3"><li>x</li><li>y</li></ol>' });
  check("not a list", md("-5 degrees"), { equals: "-5 degrees" });

  // --- Links / emoji / timestamps --------------------------------------------
  check("bare url", md("go https://example.com/a?b=1&c=2."), {
    has: ['<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1&amp;c=2</a>.'],
  });
  check("masked link", md("[**docs**](https://example.com)"), { has: ['href="https://example.com/"', "<strong>docs</strong>"] });
  check("angle link", md("<https://example.com>"), { has: ['href="https://example.com/"'] });
  check("custom emoji", md("<:blob:123456789012345678>"), { has: ["cdn.discordapp.com/emojis/123456789012345678.png", 'alt=":blob:"'] });
  check("animated emoji", md("<a:dance:123456789012345678>"), { has: ["123456789012345678.gif"] });
  check("timestamp", md("<t:1700000000:D>"), { has: ['<span class="timestamp" title="'] });
  check("relative timestamp", md("<t:1700000000:R>"), { has: ["ago"] });

  // --- Security ---------------------------------------------------------------
  check("html escaped", md("<img src=x onerror=alert(1)>"), { not: ["<img src=x"], has: ["&lt;img"] });
  check("javascript: link rejected", md("[x](javascript:alert(1))"), { not: ["href=\"javascript"] });
  check("attr injection", md('https://e.com/"onmouseover="x'), { not: ['"onmouseover="'] });
  check("escapeHtml", escapeHtml(`<>&"'`), { equals: "&lt;&gt;&amp;&quot;&#39;" });
  check("deep nesting terminates", md("**".repeat(200) + "x" + "**".repeat(200)), { has: ["x"] });

  // --- Plain text / jumbo -----------------------------------------------------
  check("plain text", toPlainText("<@111111111111111111> in <#555555555555555555> <@&333333333333333333> <:wave:123456789012345678>", ctx), {
    equals: "@Alice in #general @Moderator :wave:",
  });
  check("jumbo emoji", String(isJumboable("😀 <:blob:123456789012345678>")), { equals: "true" });
  check("jumbo emoji ZWJ", String(isJumboable("👨‍👩‍👧")), { equals: "true" });
  check("not jumbo", String(isJumboable("hi 😀")), { equals: "false" });
  check("digit not jumbo", String(isJumboable("1")), { equals: "false" });

  // --- Full export from raw API objects --------------------------------------
  const alice = { id: "111111111111111111", username: "alice", global_name: "Alice", avatar: null };
  const bob = { id: "222222222222222222", username: "bob", global_name: null, avatar: "abc" };
  const bot = { id: "666666666666666666", username: "helper", bot: true, avatar: null };
  const raw = [
    { id: "1000000000000000001", type: 7, timestamp: "2026-11-20T08:00:00Z", author: bob, content: "", mentions: [] },
    {
      id: "1000000000000000002", type: 0, timestamp: "2026-11-20T08:01:00Z", author: alice,
      content: "Hello <@222222222222222222>, read the **rules** in <#555555555555555555> ||spoiler||\n> quoted", mentions: [bob],
      reactions: [{ emoji: { name: "👍" }, count: 3 }, { emoji: { id: "123456789012345678", name: "blob" }, count: 1 }],
    },
    { id: "1000000000000000003", type: 0, timestamp: "2026-11-20T08:02:00Z", author: alice, content: "😀😀", edited_timestamp: "2026-11-20T08:03:00Z" },
    {
      id: "1000000000000000004", type: 19, timestamp: "2026-11-20T08:05:00Z", author: bob, content: "replying",
      message_reference: { message_id: "1000000000000000002" },
      referenced_message: { id: "1000000000000000002", author: alice, content: "Hello <@222222222222222222>", mentions: [bob] },
      attachments: [
        { id: "1", filename: "cat.png", url: "https://cdn.discordapp.com/attachments/1/1/cat.png", size: 2048, content_type: "image/png" },
        { id: "2", filename: "SPOILER_x.png", url: "https://cdn.discordapp.com/attachments/1/2/x.png", size: 10, content_type: "image/png" },
        { id: "3", filename: "notes.txt", url: "https://cdn.discordapp.com/attachments/1/3/notes.txt", size: 5000, content_type: "text/plain" },
      ],
    },
    {
      id: "1000000000000000005", type: 20, timestamp: "2026-11-20T08:06:00Z", author: bot, content: "",
      interaction: { name: "stats", user: alice },
      embeds: [{
        type: "rich", title: "Server **stats**", url: "https://example.com/stats", description: "Line with <@111111111111111111> and [link](https://example.com)",
        color: 0x57f287, timestamp: "2026-11-20T08:06:00Z",
        author: { name: "Stats Bot", icon_url: "https://example.com/i.png" },
        fields: [
          { name: "Members", value: "120", inline: true },
          { name: "Online", value: "42", inline: true },
          { name: "Note", value: "`code` here", inline: false },
        ],
        thumbnail: { url: "https://example.com/t.png" },
        image: { url: "https://example.com/big.png" },
        footer: { text: "Updated" },
      }],
    },
    {
      id: "1000000000000000006", type: 0, timestamp: "2026-11-21T09:00:00Z", author: alice, content: "https://example.com/funny.gif",
      embeds: [{ type: "gifv", url: "https://example.com/funny.gif", video: { url: "https://example.com/funny.mp4" } }],
    },
    {
      id: "1000000000000000007", type: 0, timestamp: "2026-11-21T09:01:00Z", author: bob, content: "",
      poll: {
        question: { text: "Best color?" }, allow_multiselect: false,
        answers: [{ answer_id: 1, poll_media: { text: "Blue", emoji: { name: "🔵" } } }, { answer_id: 2, poll_media: { text: "Red" } }],
        results: { is_finalized: true, answer_counts: [{ id: 1, count: 3 }, { id: 2, count: 1 }] },
      },
    },
    {
      id: "1000000000000000008", type: 0, timestamp: "2026-11-21T09:02:00Z", author: alice, content: "",
      message_reference: { type: 1, message_id: "9" },
      message_snapshots: [{ message: { content: "forwarded **text**", timestamp: "2026-11-01T00:00:00Z", attachments: [], embeds: [] } }],
    },
    { id: "1000000000000000009", type: 6, timestamp: "2026-11-21T09:03:00Z", author: bob, content: "", message_reference: { message_id: "1000000000000000002" } },
    { id: "1000000000000000010", type: 0, timestamp: "2026-11-21T09:04:00Z", author: bob, content: "<script>alert(1)</script>", embeds: [{ type: "rich", title: "x", url: "javascript:alert(1)" }] },
  ];

  const messages = raw.map(normalizeMessage);
  const exportCtx = {
    exportedAt: "2026-11-23T05:00:00Z",
    partial: false,
    guild: { id: "777777777777777777", name: "Test Server" },
    channel: { id: "555555555555555555", type: 0, name: "general", topic: "Talk about **anything**" },
    roles: ctx.roles,
    channels: ctx.channels,
    range: { after: null, before: null },
  };

  const html = FORMATS.html.render(messages, exportCtx);
  check("html: join system message", html, { has: ["joined the server."] });
  check("html: blue user mention", html, { has: ['<span class="mention" title="222222222222222222">@bob</span>'] });
  check("html: channel mention", html, { has: ['class="mention channel">#general</span>'] });
  check("html: mention css", html, { has: [".mention { background: var(--mention-bg); color: var(--mention-fg);", "--mention-bg: rgba(56,189,248,.16); --mention-fg: #7dd3fc;"] });
  check("html: hero header", html, { has: ['class="hero"', "Test Server", '<span class="hash">#</span>general', "https://discord.com/channels/777777777777777777/555555555555555555", "participants", "attachments"] });
  check("html: theme switch (CSS only)", html, { has: ['id="theme"', ":root:has(#theme:checked)", "prefers-color-scheme: light"] });
  check("html: jump to date", html, { has: ['class="tb-menu"', 'href="#d-'] });
  check("html: participants list", html, { has: ['class="people"', "Participants (3)"] });
  const embedded = FORMATS.html.render(messages.slice(0, 3), exportCtx, { embedded: true });
  check("html: embedded preview", embedded, { has: ['class="embedded"', 'class="msg'], not: ['class="hero"', 'class="topbar"', "<script"] });
  const empty = FORMATS.html.render([], exportCtx);
  check("html: empty export", empty, { has: ["No messages in this export."] });
  check("html: grouped message + jumbo + edited", html, { has: ['class="msg cont"', 'class="content jumbo"', "(edited)"] });
  check("html: reply bar", html, { has: ['class="reply"', 'href="#m1000000000000000002"', "Hello @bob"] });
  check("html: attachments", html, { has: ['class="att-img"', "spoiler-media", "notes.txt", "4.88 KB"] });
  check("html: slash command bar", html, { has: ["used <span class=\"mention command\">/stats</span>", "bot-tag"] });
  check("html: rich embed", html, {
    has: ["border-left-color:#57f287", "embed-author", "Server <strong>stats</strong>", "embed-fields", "grid-column:1 / 7", "grid-column:7 / 13", "grid-column:1 / 13", "embed-image", "embed-footer", "Updated • "],
  });
  check("html: embed thumbnail hidden when image present", html, { not: ["embed-thumbnail\" src=\"https://example.com/t.png"] });
  check("html: gifv embed, link hidden", html, { has: ["gifv", "autoplay loop muted"], not: [">https://example.com/funny.gif</a>"] });
  check("html: poll", html, { has: ["Best color?", "poll-answer winner", "75%", "4 votes", "Poll closed"] });
  check("html: forwarded", html, { has: ["Forwarded", "forwarded <strong>text</strong>"] });
  check("html: pin system message", html, { has: ["pinned a message to this channel.", "See message"] });
  check("html: date dividers", html, { has: ['class="divider"'] });
  check("html: topic", html, { has: ["Talk about <strong>anything</strong>"] });
  check("html: XSS escaped", html, { not: ["<script>alert(1)</script>", 'href="javascript:'], has: ["&lt;script&gt;"] });
  check("html: no scripts allowed by CSP", html, { has: ["default-src 'none'"], not: ["<script"] });

  const txt = FORMATS.txt.render(messages, exportCtx);
  check("txt", txt, {
    has: [
      "* bob joined the server. [",
      "Alice: Hello @bob, read the **rules** in #general ||spoiler||\n> quoted - (Reactions: 👍 3, :blob: 1) [",
      "Alice: 😀😀 - (edited) [",
      "bob: replying - (Reply to Alice: Hello @bob) - (Attachments: cat.png <https://cdn.discordapp.com/attachments/1/1/cat.png>, [spoiler] SPOILER_x.png <https://cdn.discordapp.com/attachments/1/2/x.png>, notes.txt <https://cdn.discordapp.com/attachments/1/3/notes.txt>) [",
      "helper [APP]: (Command: Alice used /stats) - (Embed: Stats Bot | Server **stats** <https://example.com/stats> — Line with @Alice and [link](https://example.com) | Members: 120; Online: 42; Note: `code` here | Updated) [",
      "bob: (Poll: Best color? [closed] — 🔵 Blue: 3, Red: 1) [",
      "Alice: (Forwarded: forwarded **text**) [",
      "* bob pinned a message to this channel. [",
    ],
  });

  const extraTxtMessages = [
    {
      id: "2000000000000000001",
      type: 0,
      timestamp: "2026-11-22T10:00:00Z",
      author: alice,
      content: "Simple message",
    },
    {
      id: "2000000000000000002",
      type: 19,
      timestamp: "2026-11-22T10:01:00Z",
      author: bob,
      content: "Where did it go?",
      message_reference: { message_id: "9999999999999999999" },
      referenced_message: null,
    },
    {
      id: "2000000000000000003",
      type: 0,
      timestamp: "2026-11-22T10:02:00Z",
      author: alice,
      content: "Pinned note",
      pinned: true,
      sticker_items: [{ id: "777", name: "wave", format_type: 1 }],
      thread: { id: "888", name: "Discussion", message_count: 5 },
    },
  ].map(normalizeMessage);
  const extraTxt = FORMATS.txt.render(extraTxtMessages, exportCtx);
  check("txt: simple, deleted reply, sticker, thread, pinned", extraTxt, {
    has: [
      "Alice: Simple message [",
      "bob: Where did it go? - (Reply: Original message was deleted) [",
      "Alice: Pinned note - (Sticker: wave) - (Thread: Discussion, 5 messages) - (pinned) [",
    ],
  });
  const csv = FORMATS.csv.render(messages, exportCtx);
  check("csv", csv, { has: ['"Hello @bob, read the **rules** in #general', '"bob joined the server."'] });
  const json = JSON.parse(FORMATS.json.render(messages, exportCtx));
  check("json", String(json.message_count === raw.length && json.messages[4].embeds[0].fields.length === 3 && json.roles["333333333333333333"].name === "Moderator"), { equals: "true" });

  // --- Attachments & Offline Local Rewriting --------------------------------
  check("classifyAttachment: mime + extension fallback", [
    classifyAttachment({ content_type: "image/webp", filename: "a.bin" }),
    classifyAttachment({ content_type: null, filename: "clip.MP4" }),
    classifyAttachment({ content_type: null, filename: "voice.ogg" }),
    classifyAttachment({ content_type: "application/pdf", filename: "doc.pdf" }),
  ].join(","), { equals: "image,video,audio,file" });

  const sum = summarizeAttachments(messages);
  check("summarizeAttachments", `${sum.total}:${sum.byCategory.image}:${sum.byCategory.file}:${sum.bytes}`, {
    equals: "3:2:1:7058",
  });

  const collisionMessages = [
    {
      id: "3000000000000000001",
      type: 0,
      timestamp: "2026-11-22T10:00:00Z",
      author: alice,
      content: "",
      attachments: [{ id: "10", filename: "cat.png", url: "https://cdn.discordapp.com/attachments/1/10/cat.png", size: 100 }],
    },
    {
      id: "3000000000000000002",
      type: 0,
      timestamp: "2026-11-22T10:01:00Z",
      author: bob,
      content: "",
      attachments: [{ id: "11", filename: "cat.png", url: "https://cdn.discordapp.com/attachments/1/11/cat.png", size: 200 }],
    },
  ].map(normalizeMessage);
  const collected = collectAttachments(collisionMessages, { categories: ["image"] });
  check("collectAttachments: unique collision paths", collected.map((i) => i.localPath).join("|"), {
    equals: "attachments/cat.png|attachments/cat (2).png",
  });
  const onlyVideos = collectAttachments(messages, { categories: ["video"] });
  check("collectAttachments: category filter", String(onlyVideos.length), { equals: "0" });

  const localAssets = new Map([
    ["https://cdn.discordapp.com/attachments/1/1/cat.png", "attachments/cat.png"],
    ["https://cdn.discordapp.com/attachments/1/2/x.png", "attachments/SPOILER x.png"],
    ["https://cdn.discordapp.com/attachments/1/3/notes.txt", "attachments/notes.txt"],
    ["javascript:alert(1)", "../evil.js"],
  ]);
  const offlineCtx = { ...exportCtx, localAssets };
  const offlineHtml = FORMATS.html.render(messages, offlineCtx);
  check("offline html: local paths + URI encoding + path-traversal blocked + CSP self", offlineHtml, {
    has: [
      "img-src 'self' https: data: blob:",
      "media-src 'self' https: blob:",
      'src="attachments/cat.png"',
      'src="attachments/SPOILER%20x.png"',
      'href="attachments/notes.txt"',
    ],
    not: ["evil.js"],
  });
  const offlineJson = JSON.parse(FORMATS.json.render(messages, offlineCtx));
  check("offline json: local_path added without mutating source", String(
    offlineJson.messages[3].attachments[0].local_path === "attachments/cat.png" &&
    messages[3].attachments[0].local_path === undefined
  ), { equals: "true" });
  const offlineTxt = FORMATS.txt.render(messages, offlineCtx);
  check("offline txt: local attachment path", offlineTxt, { has: ["cat.png <attachments/cat.png>"] });

  // Standard IEEE 802.3 CRC-32 test vector: "123456789" -> 0xCBF43926
  const crcCheck = crc32Update(0, new TextEncoder().encode("123456789"));
  check("zip: crc32 standard vector", crcCheck.toString(16), { equals: "cbf43926" });

  // End-to-end synchronous PKZIP verification (including UTF-8 Vietnamese filename + binary PNG header + offline HTML/JSON/TXT)
  const zip = new ZipWriter();
  zip.addBytes("Test Server - general.html", offlineHtml, new Date("2026-11-23T05:00:00Z"));
  zip.addBytes("Test Server - general.json", FORMATS.json.render(messages, offlineCtx), new Date("2026-11-23T05:00:00Z"));
  zip.addBytes("Test Server - general.txt", offlineTxt, new Date("2026-11-23T05:00:00Z"));
  zip.addBytes("attachments/cat.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), new Date("2026-11-20T08:05:00Z"));
  zip.addBytes("attachments/ảnh_mẫu_tiếng_việt.txt", "Xin chào Discord! 🎉");
  const zipBytes = zip.toUint8Array();
  const zView = new DataView(zipBytes.buffer);
  check(
    "zip: valid local header + EOCD + 5 entries",
    `${zView.getUint32(0, true).toString(16)}:${zView.getUint32(zipBytes.length - 22, true).toString(16)}:${zView.getUint16(zipBytes.length - 12, true)}`,
    { equals: "4034b50:6054b50:5" }
  );

  // --- Chat Snapshots: Discord Dark Renderer, Slicing, DOCX & PNG ZIP --------
  // Build a real valid 1600x600 IHDR header + minimal valid 1x1 PNG test payload
  function makeValidTinyPng(width = 1600, height = 600) {
    // Minimal 1x1 RGBA PNG bytes with custom IHDR width/height for header parsing tests
    const ihdr = new Uint8Array(13);
    const iv = new DataView(ihdr.buffer);
    iv.setUint32(0, width, false);
    iv.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const chunk = (typeStr, data) => {
      const type = new TextEncoder().encode(typeStr);
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      out.set(type, 4);
      out.set(data, 8);
      const crcInput = new Uint8Array(4 + data.length);
      crcInput.set(type, 0);
      crcInput.set(data, 4);
      dv.setUint32(8 + data.length, crc32Update(0, crcInput), false);
      return out;
    };
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // zlib store block for 1x1 RGBA (5 raw bytes: 00 31 33 38 ff) when 1x1
    const idatData = new Uint8Array([0x78, 0x01, 0x01, 0x05, 0x00, 0xfa, 0xff, 0x00, 0x31, 0x33, 0x38, 0xff, 0x02, 0x76, 0x01, 0x9c]);
    const cIhdr = chunk("IHDR", ihdr);
    const cIdat = chunk("IDAT", idatData);
    const cIend = chunk("IEND", new Uint8Array(0));
    const total = sig.length + cIhdr.length + cIdat.length + cIend.length;
    const png = new Uint8Array(total);
    let p = 0;
    for (const part of [sig, cIhdr, cIdat, cIend]) {
      png.set(part, p);
      p += part.length;
    }
    return png;
  }

  const pngA = makeValidTinyPng(1600, 640);
  const pngB = makeValidTinyPng(1600, 480);
  const dimsA = readPngDimensions(pngA);
  check("snapshot: readPngDimensions parses IHDR", `${dimsA.width}x${dimsA.height}`, { equals: "1600x640" });
  check("snapshot: readPngDimensions rejects non-PNG", String(readPngDimensions(new Uint8Array([1, 2, 3]))), { equals: "null" });

  const extNormal = computeDocxImageExtent(1600, 800);
  check("docx: 6.5in EMU extent 2:1 aspect", `${extNormal.cx}:${extNormal.cy}`, { equals: "5943600:2971800" });
  const extTall = computeDocxImageExtent(800, 4000);
  check("docx: tall slice capped to 9.5in page height", String(extTall.cy <= 8686800 && extTall.cx < 5943600), { equals: "true" });

  // Explicit image box sizing & 2-column grid + reply markdown stripping regression checks
  const boxFit = fitImageBox(1200, 1600, 480, 320);
  check("snapshot: fitImageBox deterministic pixel dimensions", `${boxFit.width}x${boxFit.height}`, { equals: "240x320" });
  check(
    "snapshot: cleanReplyPreviewText strips masked links & formatting",
    cleanReplyPreviewText("[Tiktok](<https://vt.tiktok.com/ZStMLTdpC>) • **bold** ||secret||", ctx),
    { equals: "Tiktok • bold ░░░" }
  );

  const multiImgReplyMsg = normalizeMessage({
    id: "4000000000000000099",
    type: 19,
    timestamp: "2026-12-29T07:56:00Z",
    author: {
      id: "111111111111111111",
      username: "both",
      global_name: "Both",
      avatar: "abc",
      primary_guild: { tag: "VIE", identity_guild_id: "999999999999999999", badge: "vh" },
    },
    member: { roles: ["333333333333333333"] },
    content: "nice",
    message_reference: { message_id: "4000000000000000098" },
    referenced_message: {
      id: "4000000000000000098",
      author: {
        id: "222222222222222222",
        username: "fixtweet",
        global_name: "FixTweet",
        primary_guild: { tag: "FX", identity_guild_id: "999999999999999999", badge: "fx" },
      },
      content: "[Tiktok](<https://vt.tiktok.com/ZStMLTdpC>) <:LilithStare:123456789012345678>",
      mentions: [],
    },
    attachments: [
      { id: "1", filename: "a.png", url: "https://cdn.discordapp.com/attachments/1/1/a.png", width: 1000, height: 800, content_type: "image/png" },
      { id: "2", filename: "b.png", url: "https://cdn.discordapp.com/attachments/1/2/b.png", width: 800, height: 800, content_type: "image/png" },
    ],
  });
  const sizedAssetResolver = () => ({ src: "data:image/png;base64,iVBORw0KGgo=", width: 1000, height: 800 });
  const multiHtml = buildDiscordDarkMessageHtml(multiImgReplyMsg, {
    rc: buildRenderContext([multiImgReplyMsg], exportCtx),
    resolveImg: sizedAssetResolver,
  });
  check(
    "snapshot dark UI: explicit img dimensions, 2-col grid, role color, clean reply + emoji + @author",
    multiHtml,
    {
      has: [
        'class="snap-img-grid"',
        'width="238" height="190" style="width:238px;height:190px"',
        'style="color:#3498db"',
        "@FixTweet",
        "snap-clan in-reply",
        "snap-reply-emoji",
        "Tiktok",
      ],
      not: ["vt.tiktok.com", "[Tiktok]"],
    }
  );

  // Clan tag normalization + Discord Dark snapshot XHTML rendering
  const clanMsg = normalizeMessage({
    id: "4000000000000000001",
    type: 0,
    timestamp: "2024-02-10T08:46:00Z",
    author: {
      id: "111111111111111111",
      username: "scarlet",
      global_name: "Scarlet F.",
      avatar: "abc",
      primary_guild: { tag: "NUFC", identity_guild_id: "999999999999999999", badge: "badgehash" },
    },
    content: "senor por favor\u0007 ||secret||",
    sticker_items: [{ id: "555", name: "wumpus_leaf", format_type: 1 }],
  });
  check("normalize: clan tag & badge url", `${clanMsg.author.clan_tag}|${clanMsg.author.clan_badge_url}`, {
    equals: "NUFC|https://cdn.discordapp.com/clan-badges/999999999999999999/badgehash.png?size=32",
  });

  const joinMsg = normalizeMessage({
    id: "4000000000000000002",
    type: 7,
    timestamp: "2024-02-10T10:11:00Z",
    author: { id: "222222222222222222", username: "afterinsanity", global_name: "afterinsanity", avatar: null },
    content: "",
  });

  const snapRc = buildRenderContext([clanMsg, joinMsg], exportCtx);
  const fakeDataImg = () => "data:image/png;base64,iVBORw0KGgo=";
  const darkClanHtml = buildDiscordDarkMessageHtml(clanMsg, { rc: snapRc, resolveImg: fakeDataImg });
  check("snapshot dark UI: clan badge, data: sticker, spoiler sanitized, control char stripped", darkClanHtml, {
    has: [
      'class="snap-clan"',
      "NUFC",
      'class="snap-sticker" src="data:image/png;base64,iVBORw0KGgo="',
      'class="spoiler-box">secret</span>',
    ],
    not: ["\u0007", "<input", "cdn.discordapp.com"],
  });

  const darkJoinHtml = buildDiscordDarkMessageHtml(joinMsg, { rc: snapRc, resolveImg: fakeDataImg });
  check("snapshot dark UI: system join welcome + Wave to say hi! button", darkJoinHtml, {
    has: ["afterinsanity", "Wave to say hi!", "snap-wave-btn"],
  });

  const divHtml = buildDiscordDarkDividerHtml("2024-02-10T08:46:00Z");
  check("snapshot dark UI: date divider", divHtml, { has: ["10 February 2024", "snap-divider"] });
  check("snapshot: sanitizeXmlText strips ANSI escape", sanitizeXmlText("hi\u001b[31mred\u0000"), { equals: "hi[31mred" });

  // Smart slice planner: prevents orphaned bottom divider & promotes slice-leading continuation message
  const planned = planMessageSlices(
    [
      { kind: "divider", index: 0, height: 30 },
      { kind: "message", index: 1, height: 220, heightAsGroupStart: 220, isContinuation: false },
      { kind: "message", index: 2, height: 200, heightAsGroupStart: 230, isContinuation: true },
      { kind: "message", index: 3, height: 180, heightAsGroupStart: 210, isContinuation: true }, // overflows 500 -> new slice & promoted!
      { kind: "divider", index: 4, height: 30 }, // divider + next msg (200) overflows 210+30+200 <= 500 (fits: 440)
      { kind: "message", index: 5, height: 300, heightAsGroupStart: 300, isContinuation: false }, // 210 + 30 + 300 = 540 > 500 -> divider moves to slice 3!
    ],
    500
  );
  check(
    "snapshot: planMessageSlices promotes continuation & prevents orphaned divider",
    planned.map((s) => s.map((x) => `${x.index}${x.promoteToGroupStart ? "*" : ""}`).join(",")).join(" | "),
    { equals: "0,1,2 | 3* | 4,5" }
  );

  // OpenXML .docx & snapshots .zip generation
  const sampleFrames = [
    {
      bytes: makeValidTinyPng(1, 1),
      width: 1600,
      height: 640,
      messageCount: 4,
      firstTimestamp: "2024-02-10T08:46:00Z",
      lastTimestamp: "2024-02-10T10:26:00Z",
    },
    {
      bytes: makeValidTinyPng(1, 1),
      width: 1600,
      height: 480,
      messageCount: 3,
      firstTimestamp: "2024-02-10T13:32:00Z",
      lastTimestamp: "2024-02-10T15:55:00Z",
    },
  ];
  const docxBytes = buildSnapshotsDocxSync(sampleFrames, exportCtx, { modeLabel: "Discord Dark UI" });
  const dView = new DataView(docxBytes.buffer);
  const docxText = new TextDecoder("utf-8", { fatal: false }).decode(docxBytes);
  check(
    "docx: valid PKZIP + 9 OpenXML entries (7 XML + 2 PNGs) + Google Docs DrawingML",
    `${dView.getUint32(0, true).toString(16)}:${dView.getUint32(docxBytes.length - 22, true).toString(16)}:${dView.getUint16(docxBytes.length - 12, true)}`,
    { equals: "4034b50:6054b50:9" }
  );
  check("docx: contains Content_Types, document.xml, rels, and snapshot PNGs", docxText, {
    has: [
      "[Content_Types].xml",
      "word/document.xml",
      "word/_rels/document.xml.rels",
      "word/media/snapshot_0001.png",
      "word/media/snapshot_0002.png",
      "Test Server / #general (snapshot ver.)",
      'r:embed="rIdImg1"',
      'r:embed="rIdImg2"',
      'cx="5943600"',
    ],
  });

  const snapZipBytes = buildSnapshotsZipSync(sampleFrames, exportCtx);
  const szText = new TextDecoder("utf-8", { fatal: false }).decode(snapZipBytes);
  check("snapshots zip: numbered PNGs + _index.tsv", szText, {
    has: ["snapshots/snapshot_0001.png", "snapshots/snapshot_0002.png", "snapshots/_index.tsv", "1600\t640"],
  });

  // Cross-browser WebExtension wrapper safe defaults in non-extension test environments
  check("ext wrapper: safe manifest & getURL fallbacks", `${ext.runtime.getManifest().version}|${ext.runtime.getURL("export/export.html")}`, {
    has: ["export/export.html"],
  });

  const outputs = {};
  for (const fmt of Object.values(FORMATS)) outputs[fmt.ext] = fmt.render(messages, exportCtx);
  return { passed, failed, log, outputs, zipBytes, docxBytes };
}
