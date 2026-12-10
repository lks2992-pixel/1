#!/usr/bin/env node
// 안드로이드 폰 조작용 원격 MCP 서버
// Termux 안에서 돌리고, ADB(무선 디버깅)로 폰 자기 자신을 조작함.
// Claude 앱의 "맞춤 커넥터"에 HTTPS 주소를 넣어서 연결함.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const ADB = process.env.ADB_BIN || "adb";
const SERIAL = process.env.ADB_SERIAL || ""; // 기기 여러 개 붙었을 때만 지정

// ---- 비밀 토큰: URL에 들어가서 아무나 못 들어오게 막음 ----
const TOKEN_FILE = join(HERE, ".token");
let TOKEN = process.env.MCP_TOKEN;
if (!TOKEN) {
  if (existsSync(TOKEN_FILE)) TOKEN = readFileSync(TOKEN_FILE, "utf8").trim();
  else {
    TOKEN = randomBytes(24).toString("hex");
    writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 });
  }
}

// ---- adb 실행 헬퍼 ----
function run(bin, args, { binary = false, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: binary ? "buffer" : "utf8", maxBuffer: 64 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr || ""}`.trim()));
        else resolve(stdout);
      },
    );
  });
}
const adb = (args, opts) => run(ADB, SERIAL ? ["-s", SERIAL, ...args] : args, opts);
const sh = (cmd, opts) => adb(["shell", cmd], opts);
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // 쉘 인자 따옴표 처리

const text = (t) => ({ content: [{ type: "text", text: String(t).trim() || "(출력 없음)" }] });
const fail = (e) => ({ content: [{ type: "text", text: `에러: ${e.message}` }], isError: true });
const wrap = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(e);
  }
};

const KEYS = {
  home: "KEYCODE_HOME",
  back: "KEYCODE_BACK",
  recent: "KEYCODE_APP_SWITCH",
  enter: "KEYCODE_ENTER",
  delete: "KEYCODE_DEL",
  power: "KEYCODE_POWER",
  volume_up: "KEYCODE_VOLUME_UP",
  volume_down: "KEYCODE_VOLUME_DOWN",
  menu: "KEYCODE_MENU",
  tab: "KEYCODE_TAB",
};

// ---- 화면 UI 구조를 텍스트로 요약 ----
async function uiDump() {
  const xml = await sh("uiautomator dump /sdcard/.mcp_ui.xml >/dev/null && cat /sdcard/.mcp_ui.xml");
  const out = [];
  const re = /<node ([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const a = {};
    for (const [, k, v] of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[k] = v;
    const label = a.text || a["content-desc"];
    const clickable = a.clickable === "true";
    if (!label && !clickable) continue;
    const b = (a.bounds || "").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    const cx = Math.round((+b[1] + +b[3]) / 2);
    const cy = Math.round((+b[2] + +b[4]) / 2);
    const cls = (a.class || "").split(".").pop();
    out.push(`(${cx},${cy}) ${cls}${clickable ? " [탭가능]" : ""}${label ? ` "${label}"` : ""}`);
  }
  return out.length ? out.join("\n") : "화면에서 읽을 요소가 없음 (게임이나 보안 화면일 수 있음)";
}

// ---- 스크린샷 (ImageMagick 있으면 줄여서 보냄) ----
async function screenshot(scale) {
  const png = await adb(["exec-out", "screencap", "-p"], { binary: true });
  for (const bin of ["magick", "convert"]) {
    try {
      const args = ["png:-", "-resize", `${Math.round(scale * 100)}%`, "-quality", "70", "jpg:-"];
      const jpg = await new Promise((resolve, reject) => {
        const p = execFile(bin, args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (e, so) =>
          e ? reject(e) : resolve(so),
        );
        p.stdin.end(png);
      });
      return { data: jpg.toString("base64"), mimeType: "image/jpeg" };
    } catch {
      /* 없으면 다음 */
    }
  }
  return { data: png.toString("base64"), mimeType: "image/png" };
}

// ---- 시간 처리: 폰 시간대 기준 "2026-12-11T15:00" → epoch ms ----
let PHONE_TZ;
async function phoneTz() {
  if (!PHONE_TZ) PHONE_TZ = (await sh("getprop persist.sys.timezone")).trim() || "Asia/Seoul";
  return PHONE_TZ;
}
function tzOffsetMs(tz, date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
async function localToMs(str) {
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?$/);
  if (!m) throw new Error(`시간 형식이 이상함: ${str} (예: 2026-12-11T15:00)`);
  const tz = await phoneTz();
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  return guess - tzOffsetMs(tz, new Date(guess));
}
async function msToLocal(ms) {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: await phoneTz(), month: "2-digit", day: "2-digit", weekday: "short",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(ms));
}

const WEEKDAYS = { sun: 1, mon: 2, tue: 3, wed: 4, thu: 5, fri: 6, sat: 7 };

function buildServer() {
  const server = new McpServer({ name: "android-phone", version: "1.0.0" });

  server.registerTool(
    "screen_elements",
    {
      title: "화면 요소 읽기",
      description:
        "지금 폰 화면에 있는 버튼/글자를 좌표와 함께 텍스트로 돌려줌. 스크린샷보다 가볍고 빠르니 먼저 이걸 써라. 좌표는 tap에 그대로 쓰면 됨.",
      inputSchema: {},
    },
    wrap(async () => text(await uiDump())),
  );

  server.registerTool(
    "screenshot",
    {
      title: "스크린샷",
      description: "폰 화면을 이미지로 찍어서 돌려줌. scale로 크기 줄일 수 있음(ImageMagick 설치 시).",
      inputSchema: { scale: z.number().min(0.1).max(1).default(0.5).describe("축소 비율 0.1~1") },
    },
    wrap(async ({ scale }) => {
      const img = await screenshot(scale ?? 0.5);
      return { content: [{ type: "image", ...img }] };
    }),
  );

  server.registerTool(
    "tap",
    {
      title: "탭",
      description: "화면 좌표 (x,y)를 탭함. 좌표는 원본 해상도 기준.",
      inputSchema: { x: z.number().int(), y: z.number().int() },
    },
    wrap(async ({ x, y }) => {
      await sh(`input tap ${x} ${y}`);
      return text(`탭함: (${x},${y})`);
    }),
  );

  server.registerTool(
    "long_press",
    {
      title: "길게 누르기",
      description: "좌표를 길게 누름.",
      inputSchema: { x: z.number().int(), y: z.number().int(), ms: z.number().int().default(800) },
    },
    wrap(async ({ x, y, ms }) => {
      await sh(`input swipe ${x} ${y} ${x} ${y} ${ms ?? 800}`);
      return text(`길게 누름: (${x},${y})`);
    }),
  );

  server.registerTool(
    "swipe",
    {
      title: "스와이프",
      description: "(x1,y1)에서 (x2,y2)로 밀기. 스크롤할 때 씀.",
      inputSchema: {
        x1: z.number().int(),
        y1: z.number().int(),
        x2: z.number().int(),
        y2: z.number().int(),
        ms: z.number().int().default(300),
      },
    },
    wrap(async ({ x1, y1, x2, y2, ms }) => {
      await sh(`input swipe ${x1} ${y1} ${x2} ${y2} ${ms ?? 300}`);
      return text("스와이프 완료");
    }),
  );

  server.registerTool(
    "drag",
    {
      title: "드래그",
      description:
        "(x1,y1)을 꾹 누른 채로 (x2,y2)까지 끌어다 놓음. 홈 화면 앱 아이콘 옮기기, 아이콘을 다른 아이콘 위에 놓아서 폴더 만들기 등에 씀. 끝나면 screen_elements로 결과 확인할 것.",
      inputSchema: {
        x1: z.number().int(),
        y1: z.number().int(),
        x2: z.number().int(),
        y2: z.number().int(),
        ms: z.number().int().min(300).max(10000).default(1500).describe("끄는 데 걸리는 시간"),
      },
    },
    wrap(async ({ x1, y1, x2, y2, ms }) => {
      const d = ms ?? 1500;
      try {
        // 안드 7+ : 꾹 누름 → 이동 → 놓기
        await sh(`input draganddrop ${x1} ${y1} ${x2} ${y2} ${d}`);
      } catch {
        // 구형: 느린 스와이프로 대체
        await sh(`input swipe ${x1} ${y1} ${x2} ${y2} ${d + 1000}`);
      }
      return text(`드래그: (${x1},${y1}) → (${x2},${y2})`);
    }),
  );

  server.registerTool(
    "set_alarm",
    {
      title: "알람 맞추기",
      description:
        "시계 앱에 알람 바로 생성. days 주면 반복 알람(예: [\"mon\",\"wed\"]). 같은 시간 알람이 이미 있으면 기기에 따라 그걸 켜기만 할 수 있음.",
      inputSchema: {
        hour: z.number().int().min(0).max(23),
        minute: z.number().int().min(0).max(59),
        label: z.string().optional().describe("알람 이름"),
        days: z.array(z.enum(Object.keys(WEEKDAYS))).optional().describe("반복 요일"),
        vibrate: z.boolean().default(true),
      },
    },
    wrap(async ({ hour, minute, label, days, vibrate }) => {
      let cmd =
        `am start -a android.intent.action.SET_ALARM` +
        ` --ei android.intent.extra.alarm.HOUR ${hour}` +
        ` --ei android.intent.extra.alarm.MINUTES ${minute}` +
        ` --ez android.intent.extra.alarm.SKIP_UI true` +
        ` --ez android.intent.extra.alarm.VIBRATE ${vibrate ?? true}`;
      if (label) cmd += ` --es android.intent.extra.alarm.MESSAGE ${q(label)}`;
      if (days?.length) cmd += ` --eial android.intent.extra.alarm.DAYS ${days.map((d) => WEEKDAYS[d]).join(",")}`;
      const out = await sh(cmd);
      if (/Error|not found|unable/i.test(out)) throw new Error(out);
      const hm = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
      return text(`알람 맞춤: ${hm}${label ? ` "${label}"` : ""}${days?.length ? ` (반복: ${days.join(",")})` : ""}`);
    }),
  );

  server.registerTool(
    "set_timer",
    {
      title: "타이머",
      description: "N초 타이머 바로 시작.",
      inputSchema: {
        seconds: z.number().int().min(1).max(86400),
        label: z.string().optional(),
      },
    },
    wrap(async ({ seconds, label }) => {
      let cmd =
        `am start -a android.intent.action.SET_TIMER` +
        ` --ei android.intent.extra.alarm.LENGTH ${seconds}` +
        ` --ez android.intent.extra.alarm.SKIP_UI true`;
      if (label) cmd += ` --es android.intent.extra.alarm.MESSAGE ${q(label)}`;
      const out = await sh(cmd);
      if (/Error|not found|unable/i.test(out)) throw new Error(out);
      return text(`타이머 시작: ${seconds}초${label ? ` "${label}"` : ""}`);
    }),
  );

  server.registerTool(
    "read_calendar",
    {
      title: "일정 읽기",
      description:
        "폰 캘린더에 저장된 일정 읽기 (구글 캘린더 동기화된 것 포함). 날짜는 폰 시간대 기준 YYYY-MM-DD. 권한 때문에 실패하면 캘린더 앱을 열고 screen_elements로 화면을 읽을 것.",
      inputSchema: {
        from: z.string().describe("시작 날짜, 예: 2026-12-11"),
        days: z.number().int().min(1).max(31).default(1).describe("며칠치"),
      },
    },
    wrap(async ({ from, days }) => {
      const begin = await localToMs(from);
      const end = begin + (days ?? 1) * 86400000;
      const out = await sh(
        `content query --uri content://com.android.calendar/instances/when/${begin}/${end}` +
          ` --projection title:begin:end:allDay:eventLocation`,
      );
      if (/Error|Exception|denied/i.test(out)) throw new Error(`캘린더 읽기 막힘: ${out.slice(0, 300)}`);
      const rows = [];
      for (const line of out.split("\n")) {
        if (!line.startsWith("Row:")) continue;
        const get = (k) => (line.match(new RegExp(`${k}=(.*?)(?:, \\w+=|$)`)) || [])[1];
        const b = +get("begin");
        rows.push({
          b,
          s: `${get("allDay") === "1" ? "(종일)" : `${await msToLocal(b)} ~ ${(await msToLocal(+get("end"))).split(" ").pop()}`} ${get("title") || "(제목 없음)"}${
            get("eventLocation") && get("eventLocation") !== "NULL" ? ` @ ${get("eventLocation")}` : ""
          }`,
        });
      }
      rows.sort((a, b) => a.b - b.b);
      return text(rows.length ? rows.map((r) => r.s).join("\n") : "그 기간엔 일정 없음");
    }),
  );

  server.registerTool(
    "add_calendar_event",
    {
      title: "일정 추가",
      description:
        "캘린더 앱에 일정 추가 화면을 내용 채워서 띄움. 저장 버튼은 화면에서 눌러야 함(screen_elements로 '저장' 찾아서 tap). 시간은 폰 시간대 기준 'YYYY-MM-DDTHH:MM'.",
      inputSchema: {
        title: z.string(),
        start: z.string().describe("예: 2026-12-11T15:00"),
        end: z.string().optional().describe("없으면 시작+1시간"),
        location: z.string().optional(),
        description: z.string().optional(),
        all_day: z.boolean().default(false),
      },
    },
    wrap(async ({ title, start, end, location, description, all_day }) => {
      const b = await localToMs(start);
      const e = end ? await localToMs(end) : b + 3600000;
      let cmd =
        `am start -a android.intent.action.INSERT -d content://com.android.calendar/events` +
        ` --el beginTime ${b} --el endTime ${e} --es title ${q(title)}`;
      if (all_day) cmd += ` --ez allDay true`;
      if (location) cmd += ` --es eventLocation ${q(location)}`;
      if (description) cmd += ` --es description ${q(description)}`;
      const out = await sh(cmd);
      if (/Error|not found|unable/i.test(out)) throw new Error(out);
      return text(`일정 추가 화면 띄움: "${title}" ${await msToLocal(b)}. 이제 화면에서 저장 눌러야 함.`);
    }),
  );

  server.registerTool(
    "type_text",
    {
      title: "글자 입력",
      description:
        "현재 포커스된 입력칸에 글자 입력. 먼저 입력칸을 tap 해서 포커스할 것. 한글은 폰에 ADBKeyBoard 앱이 설치돼 있으면 자동으로 키보드를 잠깐 바꿔서 입력함.",
      inputSchema: { text: z.string() },
    },
    wrap(async ({ text: t }) => {
      if (/[^\x20-\x7e]/.test(t)) {
        // 한글 등: 잠깐 ADBKeyBoard로 바꿔서 입력하고 원래 키보드로 되돌림
        const IME = "com.android.adbkeyboard/.AdbIME";
        const installed = await sh("ime list -a -s");
        if (!installed.includes("com.android.adbkeyboard"))
          throw new Error(
            "한글 입력하려면 폰에 ADBKeyBoard 앱이 깔려 있어야 함 (github.com/senzhk/ADBKeyBoard 릴리스에서 apk 설치). 설치 전엔 영어/숫자만 입력 가능.",
          );
        const prev = (await sh("settings get secure default_input_method")).trim();
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        try {
          if (prev !== IME) {
            await sh(`ime enable ${IME}`);
            await sh(`ime set ${IME}`);
            await sleep(700);
          }
          const b64 = Buffer.from(t, "utf8").toString("base64");
          await sh(`am broadcast -a ADB_INPUT_B64 --es msg ${q(b64)}`);
          await sleep(300);
        } finally {
          if (prev && prev !== "null" && prev !== IME) await sh(`ime set ${q(prev)}`).catch(() => {});
        }
        return text(`입력함: ${t}`);
      }
      await sh(`input text ${q(t.replace(/ /g, "%s"))}`);
      return text(`입력함: ${t}`);
    }),
  );

  server.registerTool(
    "press_key",
    {
      title: "버튼 누르기",
      description: "홈, 뒤로가기, 최근앱, 엔터 등 버튼 누르기.",
      inputSchema: { key: z.enum(Object.keys(KEYS)) },
    },
    wrap(async ({ key }) => {
      await sh(`input keyevent ${KEYS[key]}`);
      return text(`눌렀음: ${key}`);
    }),
  );

  server.registerTool(
    "list_apps",
    {
      title: "앱 목록",
      description: "설치된 앱 패키지 이름 목록. filter로 걸러서 볼 수 있음 (예: kakao).",
      inputSchema: { filter: z.string().optional() },
    },
    wrap(async ({ filter }) => {
      const out = await sh("pm list packages -3");
      let pk = out.split("\n").map((l) => l.replace("package:", "").trim()).filter(Boolean);
      if (filter) pk = pk.filter((p) => p.toLowerCase().includes(filter.toLowerCase()));
      return text(pk.sort().join("\n"));
    }),
  );

  server.registerTool(
    "open_app",
    {
      title: "앱 열기",
      description: "패키지 이름으로 앱 실행 (예: com.kakao.talk, com.google.android.youtube).",
      inputSchema: { package: z.string().regex(/^[\w.]+$/) },
    },
    wrap(async ({ package: p }) => {
      await sh(`monkey -p ${p} -c android.intent.category.LAUNCHER 1`);
      return text(`실행함: ${p}`);
    }),
  );

  server.registerTool(
    "open_url",
    {
      title: "링크 열기",
      description: "웹 주소나 앱 링크(intent URI)를 폰에서 엶.",
      inputSchema: { url: z.string() },
    },
    wrap(async ({ url }) => {
      await sh(`am start -a android.intent.action.VIEW -d ${q(url)}`);
      return text(`열었음: ${url}`);
    }),
  );

  server.registerTool(
    "list_files",
    {
      title: "파일 목록",
      description: "폰 저장소 폴더 내용 보기. 기본은 /sdcard (사진은 /sdcard/DCIM, 다운로드는 /sdcard/Download).",
      inputSchema: { path: z.string().default("/sdcard") },
    },
    wrap(async ({ path }) => text(await sh(`ls -la ${q(path || "/sdcard")}`))),
  );

  server.registerTool(
    "read_text_file",
    {
      title: "텍스트 파일 읽기",
      description: "폰에 있는 텍스트 파일 내용 읽기 (최대 200KB).",
      inputSchema: { path: z.string() },
    },
    wrap(async ({ path }) => text(await sh(`head -c 200000 ${q(path)}`))),
  );

  server.registerTool(
    "find_files",
    {
      title: "파일 찾기",
      description: "이름으로 파일 검색 (예: *.pdf). 기본 위치 /sdcard.",
      inputSchema: { pattern: z.string(), path: z.string().default("/sdcard") },
    },
    wrap(async ({ pattern, path }) =>
      text(await sh(`find ${q(path || "/sdcard")} -iname ${q(pattern)} 2>/dev/null | head -200`)),
    ),
  );

  server.registerTool(
    "device_info",
    {
      title: "기기 정보",
      description: "기종, 안드로이드 버전, 배터리, 화면 해상도, 저장공간.",
      inputSchema: {},
    },
    wrap(async () =>
      text(
        await sh(
          "echo 모델: $(getprop ro.product.model); echo 안드로이드: $(getprop ro.build.version.release); " +
            "wm size; dumpsys battery | grep -E 'level|status'; df -h /sdcard | tail -1",
        ),
      ),
    ),
  );

  if (process.env.ALLOW_SHELL === "1") {
    server.registerTool(
      "shell",
      {
        title: "adb 쉘 명령",
        description: "폰에서 adb shell 명령을 그대로 실행함. 위험할 수 있으니 조심.",
        inputSchema: { command: z.string() },
      },
      wrap(async ({ command }) => text(await sh(command, { timeout: 60000 }))),
    );
  }

  return server;
}

// ---- HTTP 서버 ----
const app = express();
app.use(express.json({ limit: "4mb" }));

app.get("/", (_req, res) => res.send("phone-mcp 살아있음"));

app.post(`/mcp/${TOKEN}`, async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent)
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "서버 에러" }, id: null });
  }
});
app.all(`/mcp/${TOKEN}`, (_req, res) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }),
);

app.listen(PORT, "127.0.0.1", () => {
  console.log(`phone-mcp 켜짐: http://127.0.0.1:${PORT}`);
  console.log(`커넥터 경로: /mcp/${TOKEN}`);
  console.log(`→ 터널 주소 뒤에 위 경로 붙여서 Claude 앱 커넥터 URL에 넣으면 됨`);
});
