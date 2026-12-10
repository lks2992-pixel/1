#!/data/data/com.termux/files/usr/bin/bash
# 이거 하나만 치면 됨: adb 연결 → 꺼짐 방지 → 서버 → 터널 → 커넥터 주소 출력
cd "$(dirname "$0")" || exit 1

SERIAL="127.0.0.1:5555"
G='\033[1;32m'; Y='\033[1;33m'; R='\033[1;31m'; N='\033[0m'
say()  { echo -e "${G}▶ $*${N}"; }
warn() { echo -e "${Y}! $*${N}"; }
die()  { echo -e "${R}✖ $*${N}"; exit 1; }

ok() { adb devices 2>/dev/null | grep -q "^${SERIAL}[[:space:]]*device$"; }

termux-wake-lock 2>/dev/null

# ---- 1. adb 연결 ----
say "adb 연결 확인 중..."
adb start-server >/dev/null 2>&1
adb connect "$SERIAL" >/dev/null 2>&1
sleep 1

if ! ok; then
  warn "5555 연결 안 됨 (재부팅했거나 와이파이 바뀐 듯). 다시 연결함."
  echo "  1) 설정 → 개발자 옵션 → 무선 디버깅 ON"
  echo "  2) 무선 디버깅 안에 'IP 주소 및 포트' 의 콜론(:) 뒤 숫자 확인"
  echo
  for try in 1 2 3; do
    read -rp "  포트 번호 입력: " PORT
    PORT="${PORT##*:}"   # 192.168.x.x:12345 통째로 넣어도 됨
    [[ "$PORT" =~ ^[0-9]+$ ]] || { warn "숫자만 넣으셈"; continue; }
    if adb connect "127.0.0.1:$PORT" 2>&1 | grep -q "connected to"; then
      sleep 1
      say "포트 5555로 고정하는 중..."
      adb -s "127.0.0.1:$PORT" tcpip 5555 >/dev/null 2>&1
      sleep 3
      adb disconnect >/dev/null 2>&1
      for i in 1 2 3 4 5; do
        adb connect "$SERIAL" >/dev/null 2>&1
        sleep 1
        ok && break
      done
      ok && break
      warn "5555 고정 실패. 다시 해봄."
    else
      warn "연결 실패. 무선 디버깅 켜져 있는지, 포트 맞는지 확인하셈."
      echo "  (페어링 자체가 풀렸으면: 분할화면에서 adb pair 127.0.0.1:페어링포트 코드 다시 해야 함)"
    fi
  done
fi

ok || die "adb 연결 실패. 위 메시지 스샷 찍어서 물어보셈."

# 남아있는 옛날 연결(offline) 정리
for d in $(adb devices | awk 'NR>1 && $1!="" && $1!="'"$SERIAL"'" {print $1}'); do
  adb disconnect "$d" >/dev/null 2>&1
done
say "adb 연결 OK ($SERIAL)"

# ---- 2. 꺼짐 방지 (재부팅하면 풀려서 매번 해줌) ----
adb -s "$SERIAL" shell device_config put activity_manager max_phantom_processes 2147483647 >/dev/null 2>&1 \
  && say "꺼짐 방지 설정 OK"

# ---- 3. 서버 ----
pkill -f "node server.js" 2>/dev/null
pkill -f "cloudflared tunnel" 2>/dev/null
sleep 1
ADB_SERIAL="$SERIAL" node server.js >server.log 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; pkill -f "cloudflared tunnel" 2>/dev/null; echo; say "꺼짐"; exit 0' INT TERM
sleep 2
kill -0 $SERVER 2>/dev/null || { cat server.log; die "서버 실행 실패"; }
say "서버 켜짐"

# ---- 4. 터널 + 주소 출력 ----
TOKEN=$(cat .token)
[ -f config.env ] && . ./config.env

show() {
  echo
  echo "=============================================="
  echo " Claude 앱 커넥터에 넣을 주소:"
  echo " $1/mcp/$TOKEN"
  echo "=============================================="
  [ -n "$2" ] && echo " $2"
  echo " 끄기: CTRL + c"
  echo
}

if [ -n "$CF_TUNNEL_TOKEN" ] && [ -n "$CF_HOSTNAME" ]; then
  # 고정 주소 모드 (Cloudflare 네임드 터널)
  say "고정 주소 터널 연결 중... ($CF_HOSTNAME)"
  show "https://$CF_HOSTNAME" "고정 주소라 커넥터에 한 번만 넣어두면 됨"
  cloudflared tunnel --no-autoupdate run --token "$CF_TUNNEL_TOKEN" 2>&1 | while read -r line; do
    case "$line" in
      *"Registered tunnel connection"*) say "터널 연결됨 → 이제 Claude에서 쓰면 됨" ;;
      *ERR*) warn "$line" ;;
    esac
  done
else
  # 임시 주소 모드 (켤 때마다 주소 바뀜)
  say "임시 외부 주소 만드는 중... (10초쯤 걸림)"
  cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8787 2>&1 | while read -r line; do
    url=$(echo "$line" | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com')
    [ -n "$url" ] && show "$url" "복사: 화면 길게 누르기 → More... → Select URL (주소 매번 바뀜)"
  done
fi
kill $SERVER 2>/dev/null
