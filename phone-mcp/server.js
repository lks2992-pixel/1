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
    "type_text",
    {
      title: "글자 입력",
      description:
        "현재 포커스된 입력칸에 글자 입력. adb 기본 입력은 영어/숫자만 됨. 한글은 폰에 ADBKeyBoard 앱 깔고 기본 키보드로 설정해야 됨.",
      inputSchema: { text: z.string() },
    },
    wrap(async ({ text: t }) => {
      if (/[^\x20-\x7e]/.test(t)) {
        // 한글 등: ADBKeyBoard 브로드캐스트 시도
        const b64 = Buffer.from(t, "utf8").toString("base64");
        await sh(`am broadcast -a ADB_INPUT_B64 --es msg ${q(b64)}`);
        return text("ADBKeyBoard로 입력 시도함 (ADBKeyBoard가 기본 키보드 아니면 안 들어감)");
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
