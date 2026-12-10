# phone-mcp

안드로이드 폰을 Claude 앱에서 조종하게 해주는 MCP 서버.
폰의 Termux 안에서 돌고, ADB(무선 디버깅)로 폰 자기 자신을 조작함.

```
Claude 앱 ──HTTPS──▶ cloudflared 터널 ──▶ Termux의 phone-mcp ──adb──▶ 폰
```

## 되는 거
| 도구 | 설명 |
|---|---|
| screen_elements | 화면 버튼/글자를 좌표랑 같이 텍스트로 읽음 |
| screenshot | 화면 캡처 |
| tap / long_press / swipe | 터치 조작 |
| drag | 꾹 눌러서 끌어다 놓기 (앱 아이콘 옮기기, 폴더 만들기) |
| set_alarm / set_timer | 시계 앱에 알람, 타이머 바로 생성 (반복 요일 가능) |
| read_calendar | 폰 캘린더 일정 읽기 (구글 캘린더 동기화분 포함) |
| add_calendar_event | 일정 추가 화면을 내용 채워서 띄움 (저장은 화면에서 탭) |
| type_text | 글자 입력 (한글은 ADBKeyBoard 필요) |
| press_key | 홈, 뒤로, 최근앱, 엔터 등 |
| list_apps / open_app / open_url | 앱 목록, 실행, 링크 열기 |
| list_files / find_files / read_text_file | /sdcard 파일 보기 |
| device_info | 기종, 배터리, 해상도 |
| shell | adb 쉘 명령 (`ALLOW_SHELL=1`일 때만 켜짐) |

## 설치 (폰에서)

1. **F-Droid에서 Termux 설치** (플레이스토어 버전 말고)
2. Termux에서:
   ```bash
   pkg update
   pkg install nodejs android-tools cloudflared git imagemagick
   git clone -b claude/gifted-allen-fdf3im https://github.com/lks2992-pixel/1.git   # 비공개 레포면 pkg install gh 하고 gh auth login 먼저
   cd 1/phone-mcp
   npm install
   ```
3. **무선 디버깅으로 폰 자기 자신 연결**
   - 설정 → 휴대전화 정보 → 소프트웨어 정보 → 빌드번호 7번 탭 (개발자 옵션 켜기)
   - 개발자 옵션 → **무선 디버깅** ON → "페어링 코드로 기기 페어링"
   - 화면 분할로 Termux 띄우고:
     ```bash
     adb pair 127.0.0.1:<페어링포트>     # 6자리 코드 입력
     adb connect 127.0.0.1:<무선디버깅 화면의 포트>
     adb devices                         # device 라고 뜨면 성공
     ```
4. **실행** (앞으로는 이것만 치면 됨)
   ```bash
   ./start.sh
   ```
   5555 연결이 살아 있으면 바로 서버가 켜지고, 재부팅해서 끊겼으면 무선 디버깅 포트만 물어본 뒤 알아서 다시 연결함.
   `https://xxxx.trycloudflare.com/mcp/긴토큰` 이런 주소가 뜸.
5. **Claude 앱 → 설정 → 커넥터 → 맞춤 커넥터 추가**
   - 이름: 아무거나
   - MCP 서버 URL: 위에서 나온 주소 통째로
   - 계속 → 연결

## 주의
- URL 안의 토큰이 비밀번호 역할임. 남한테 보여주지 마셈. 털렸으면 `.token` 지우고 다시 켜면 새로 생김.
- trycloudflare 주소는 껐다 켜면 바뀜 → 커넥터 URL도 다시 넣어야 함.
- Termux 켜져 있는 동안만 작동함. 배터리 최적화에서 Termux 빼두는 거 추천.
- 무선 디버깅은 와이파이 끊기거나 재부팅하면 `adb connect` 다시 해야 됨.
- Claude가 읽은 화면/파일 내용은 Anthropic 서버로 감. 은행 앱 같은 건 시키지 마셈.
- 한글 입력하려면 [ADBKeyBoard](https://github.com/senzhk/ADBKeyBoard) 설치만 해두면 됨. 입력할 때만 자동으로 키보드를 바꿨다가 원래대로 돌려놓음.

## 고정 주소 (선택)
기본은 켤 때마다 `trycloudflare.com` 주소가 바뀜. 도메인이 있으면 고정 가능:

1. 도메인을 Cloudflare에 추가 (Cloudflare에서 사거나, 다른 데서 산 도메인의 네임서버를 Cloudflare로 변경)
2. Cloudflare 대시보드 → **Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared**
3. 이름 아무거나 → 설치 명령에 나오는 `eyJ...` 로 시작하는 **토큰** 복사
4. **Public hostname** 추가: 서브도메인 `phone`, 도메인 선택, Service `HTTP` / `localhost:8787`
5. Termux에서:
   ```bash
   cp config.env.example config.env
   nano config.env     # CF_TUNNEL_TOKEN=토큰, CF_HOSTNAME=phone.내도메인.com
   ./start.sh
   ```
   이후로는 주소가 `https://phone.내도메인.com/mcp/토큰` 으로 고정됨.
