#!/data/data/com.termux/files/usr/bin/bash
# 서버 켜고 cloudflared로 HTTPS 주소 만들어서 커넥터 URL 출력함
cd "$(dirname "$0")"
termux-wake-lock 2>/dev/null
adb connect 127.0.0.1:5555 >/dev/null 2>&1  # adb tcpip 5555 해뒀으면 자동 재연결
node server.js &
SERVER=$!
sleep 2
TOKEN=$(cat .token)
cloudflared tunnel --url http://127.0.0.1:8787 2>&1 | while read -r line; do
  url=$(echo "$line" | grep -o 'https://[a-z0-9-]*\.trycloudflare\.com')
  if [ -n "$url" ]; then
    echo
    echo "=============================================="
    echo " Claude 앱 커넥터에 넣을 주소:"
    echo " $url/mcp/$TOKEN"
    echo "=============================================="
    echo
  fi
done
kill $SERVER
