#!/usr/bin/env bash
# OD-19 verification (remediation G-1..G-7, cases P-1..P-11 and N-1 of the webhook redaction
# design): runs the shipped redaction config in a throwaway nginx container and proves that no
# access-log or error-log line carries an ingress key — in the URL form or the header form,
# with a query string, in an upper-case, percent-encoded, doubled-slash or backslash variant, or on a
# request nginx rejects before it selects a location (header too large, URI too long) — nor
# any other sentinel (a signature header, a bearer token, an MSISDN and message text in the
# body); that the header form reaches the upstream with its header intact; and that other
# routes still log their full path. Needs Docker. Touches nothing outside its own temporary
# directory and containers (both removed on exit).
#
#   deploy/nginx/verify-webhook-redaction.sh            # exits 0 only if every check passes
#   ACC_OD19_NEGATIVE_CONTROL=1 deploy/nginx/verify-webhook-redaction.sh
#       # N-1: runs WITHOUT the redaction (stock `combined` format everywhere, error logs at
#       # `error`) and must FAIL — at least P-1, P-2 and P-7 — proving the checks detect a leak
#   ACC_OD19_CONF=/path/to/copy.conf deploy/nginx/verify-webhook-redaction.sh
#       # runs against another copy of the configuration (mutation testing)
set -euo pipefail
IMAGE="${ACC_NGINX_IMAGE:-nginx:1.27-alpine}"
HERE="$(cd "$(dirname "$0")" && pwd)"
CONF="${ACC_OD19_CONF:-$HERE/acc-webhook-ingress-redaction.conf}"
WORK="$(mktemp -d)"
NAME="acc-tmp-od19-$(openssl rand -hex 4)"
PORT="${ACC_OD19_PORT:-58080}"
DEAD_PORT=$((PORT + 1))
NEG="${ACC_OD19_NEGATIVE_CONTROL:-0}"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

# --- sentinels: random per run ------------------------------------------------------------
rnd() { openssl rand -hex "$1"; }
K1="od19k1-$(rnd 12)"; K2="od19k2-$(rnd 12)"; K4="od19k4-$(rnd 12)"; K5="od19k5-$(rnd 12)"
K6A="od19k6a-$(rnd 12)"; K6B="od19k6b-$(rnd 12)"; K6C="od19k6c-$(rnd 12)"; K6D="od19k6d-$(rnd 12)"
K7="od19k7-$(rnd 12)"; K8="od19k8-$(rnd 12)"
K11A="od19k11a-$(rnd 12)"; K11B="od19k11b-$(rnd 12)"; K11C="od19k11c-$(rnd 12)"; K11D="od19k11d-$(rnd 12)"
HKEY="od19h-$(rnd 16)"           # header-form key (P-3)
HKEY4="od19h4-$(rnd 16)"         # header-form key against the dead upstream (P-4)
SIG="od19sig-$(rnd 16)"          # signature header value
TOKEN="od19tok-$(rnd 16)"        # Authorization: Bearer value
MSISDN="+9199$(( (RANDOM % 9000) + 1000 ))$(( (RANDOM % 9000) + 1000 ))"
TEXT="od19-text-$(rnd 8)"

mkdir -p "$WORK/conf.d" "$WORK/log"
# The http-context part of the shipped file, verbatim (its server-context parts are comments).
cp "$CONF" "$WORK/conf.d/acc-webhook-ingress-redaction.conf"
block() { # the commented block between BEGIN/END markers, uncommented
  sed -n "/^# BEGIN $1\$/,/^# END $1\$/p" "$CONF" | sed '1d;$d' | sed 's/^# \{0,1\}//'
}
SERVER_LEVEL="$(block acc-od19-server-level)"
LOCATIONS="$(block acc-od19-ingress-locations)"
[ -n "$SERVER_LEVEL" ] || { echo "FAIL: the shipped server-level block was not found"; exit 1; }
[ -n "$LOCATIONS" ] || { echo "FAIL: the shipped ingress location blocks were not found"; exit 1; }
if [ "$NEG" = "1" ]; then
  echo "NEGATIVE CONTROL (N-1): redaction removed (combined format everywhere, error logs at error)"
  SERVER_LEVEL="$(echo "$SERVER_LEVEL" | sed -E 's/ acc_[a-z_]+;/ combined;/')"
  LOCATIONS="$(echo "$LOCATIONS" | sed -E 's/ acc_[a-z_]+;/ combined;/; s/ crit;/ error;/')"
fi
DEAD_LOCATIONS="$(echo "$LOCATIONS" | sed 's#proxy_pass http://127.0.0.1:3001;#proxy_pass http://127.0.0.1:9;#')"
indent() { sed 's/^/  /'; }
cat > "$WORK/conf.d/zz-test-server.conf" <<CONF
# The stub upstream stands in for the API (which redacts its own logs); its own access log is
# off so only the proxy under test is measured. On the exact header-form route it answers 200
# only if the key header arrived with the exact value (the proxy forwards it), else 400.
server {
  listen 127.0.0.1:3001; access_log off;
  location = /api/v1/webhooks/providers {
    if (\$http_x_acc_webhook_ingress_key != "$HKEY") { return 400 "header missing\n"; }
    return 200 "stub-header\n";
  }
  location / { return 200 "stub\n"; }
}
# The server under test: the shipped server-level directives and ingress locations.
server {
  listen 80;
$(echo "$SERVER_LEVEL" | indent)
$(echo "$LOCATIONS" | indent)
  location /api/ { proxy_pass http://127.0.0.1:3001; }
}
# The same, with a dead upstream (P-4: 502; the error log must not record the request line).
server {
  listen 81;
$(echo "$SERVER_LEVEL" | indent)
$(echo "$DEAD_LOCATIONS" | indent)
  location /api/ { proxy_pass http://127.0.0.1:9; }
}
CONF
docker run -d --rm --name "$NAME" -p "127.0.0.1:$PORT:80" -p "127.0.0.1:$DEAD_PORT:81" \
  -v "$WORK/conf.d:/etc/nginx/conf.d:ro" -v "$WORK/log:/var/log/nginx" "$IMAGE" >/dev/null
for _ in $(seq 1 30); do curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/ping" 2>/dev/null && break; sleep 0.2; done
docker exec "$NAME" nginx -t >/dev/null 2>&1 || { echo "FAIL: nginx -t"; docker logs "$NAME" 2>&1 | tail -5; exit 1; }

BASE="http://127.0.0.1:$PORT"; DEAD="http://127.0.0.1:$DEAD_PORT"
BODY="{\"events\":[{\"to\":\"$MSISDN\",\"text\":\"$TEXT\"}]}"
# Every request carries the signature, bearer and body sentinels (P-9). --path-as-is keeps
# doubled slashes and dot segments as sent.
code() {
  curl -s --path-as-is -o /dev/null -w '%{http_code}' -X POST \
    -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
    -H "X-Acc-Sim-Signature: t=1700000000,v1=$SIG" -H "X-Vendor-Signature: $SIG" \
    --data "$BODY" "$@"
}
PAD="$(head -c 9000 /dev/zero | tr '\0' 'a')"
c1=$(code "$BASE/api/v1/webhooks/providers/$K1")                                   # P-1
c2=$(code "$BASE/api/v1/webhooks/providers/$K2?token=$K2")                          # P-2
c3=$(code -H "X-Acc-Webhook-Ingress-Key: $HKEY" "$BASE/api/v1/webhooks/providers?token=$HKEY")  # P-3
c4a=$(code "$DEAD/api/v1/webhooks/providers/$K4")                                   # P-4
c4b=$(code -H "X-Acc-Webhook-Ingress-Key: $HKEY4" "$DEAD/api/v1/webhooks/providers")  # P-4
c5=$(code "$BASE/API/V1/WEBHOOKS/PROVIDERS/$K5")                                    # P-5
c6a=$(code "$BASE/api/v1/webhooks/provider%73/$K6A")                                # P-6
c6b=$(code "$BASE/api/v1/webhooks/providers%2F$K6B")                                # P-6
c6c=$(code "$BASE/api/v1/w%2565bhooks/providers/$K6C")                              # P-6
c6d=$(code "$BASE/api/v1/webhooks//providers/$K6D")                                 # P-6
c7=$(code -H "X-Pad: $PAD" "$BASE/api/v1/webhooks/providers/$K7")                   # P-7
c8=$(code "$BASE/api/v1/webhooks/providers/$K8?pad=$PAD")                           # P-8
c10a=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/health-of-something")   # P-10
c10b=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/v1/contacts?page=2")       # P-10
# P-11 (WR-2): a backslash separator, percent-encoded (%5C, %5c) or raw. nginx decodes %5C to
# `\` in $uri and does not treat it as a separator, so without the backslash rule these miss the
# ingress locations and reach `location /api/`, whose error log (level `error`) records the
# request line on an upstream failure. Sent to the dead upstream so that failure is exercised.
c11a=$(code "$DEAD/api/v1/webhooks%5Cproviders%5C$K11A")                            # P-11
c11b=$(code "$DEAD/api/v1/webhooks%5cproviders/$K11B")                              # P-11
c11c=$(code "$DEAD/api/v1%5Cwebhooks%5Cproviders%5C$K11C")                          # P-11
c11d=$(code "$DEAD/api/v1/webhooks\\providers\\$K11D")                              # P-11 raw
sleep 0.5
docker exec "$NAME" nginx -s reopen >/dev/null 2>&1 || true
sleep 0.3

fail=0
check() { if eval "$2"; then echo "PASS: $1"; else echo "FAIL: $1"; fail=1; fi; }
absent() { ! grep -rqF -- "$1" "$WORK/log"; }
ACCESS="$WORK/log/access.log"
has() { grep -qF -- "$1" "$ACCESS"; }

check "P-1 URL form reached the upstream (200)" '[ "$c1" = 200 ]'
check "P-1 URL form: the key appears in NO log line" 'absent "$K1"'
check "P-1 URL form: logged as the template" 'has "POST /api/v1/webhooks/providers/:providerKey HTTP/1.1\" 200"'
check "P-2 URL form with ?token=: the key appears in NO log line (path or query)" '[ "$c2" = 200 ] && absent "$K2"'
check "P-2 no query string on any ingress line" '! grep -q "providers[^ ]*?" "$ACCESS"'
check "P-3 header form: forwarded with its key header intact (200)" '[ "$c3" = 200 ]'
check "P-3 header form with ?token=: the header key appears in NO log line" 'absent "$HKEY"'
check "P-3 header form: logged as the key-free template" 'has "POST /api/v1/webhooks/providers HTTP/1.1\" 200"'
check "P-4 dead upstream: 502 on both forms" '[ "$c4a$c4b" = 502502 ]'
check "P-4 dead upstream: neither key in any log line (no error-log request line)" 'absent "$K4" && absent "$HKEY4"'
check "P-4 dead upstream: the 502 is logged as the template" 'has "providers/:providerKey HTTP/1.1\" 502"'
check "P-5 upper-case path: key absent ($c5)" 'absent "$K5"'
check "P-6 encoded provider%73: key absent ($c6a)" 'absent "$K6A"'
check "P-6 encoded providers%2F: key absent ($c6b)" 'absent "$K6B"'
check "P-6 double-encoded w%2565bhooks: refused (404), key absent" '[ "$c6c" = 404 ] && absent "$K6C"'
check "P-6 doubled slash: key absent ($c6d)" 'absent "$K6D"'
check "P-6 a refused variant is logged as [redacted-ingress]" 'has "POST [redacted-ingress] HTTP/1.1\" 404"'
check "P-7 header too large: rejected before the location (400), key absent" '[ "$c7" = 400 ] && absent "$K7"'
check "P-8 URI too long: rejected (414), key absent" '[ "$c8" = 414 ] && absent "$K8"'
check "P-9 signature header value in NO log line" 'absent "$SIG"'
check "P-9 bearer token in NO log line" 'absent "$TOKEN"'
check "P-9 body MSISDN and message text in NO log line" 'absent "$MSISDN" && absent "$TEXT"'
check "P-10 other routes keep their full path" '[ "$c10a$c10b" = 200200 ] && has "GET /api/v1/health-of-something HTTP/1.1\" 200" && has "GET /api/v1/contacts?page=2 HTTP/1.1\" 200"'
check "P-11 encoded backslash %5C: refused (404), key in NO log line" '[ "$c11a" = 404 ] && absent "$K11A"'
check "P-11 lower-case %5c: refused (404), key in NO log line" '[ "$c11b" = 404 ] && absent "$K11B"'
check "P-11 every separator %5C: refused (404), key in NO log line" '[ "$c11c" = 404 ] && absent "$K11C"'
check "P-11 raw backslash: refused (404), key in NO log line" '[ "$c11d" = 404 ] && absent "$K11D"'
echo "--- access.log (sentinel-free) ---"; cut -c1-200 "$ACCESS"
echo "--- error.log lines: $(wc -l < "$WORK/log/error.log" 2>/dev/null || echo 0)"
if [ "$NEG" = "1" ]; then
  echo "N-1: the checks above must include FAIL lines for P-1, P-2 and P-7 (exit status 1 = leak detected)"
fi
exit $fail
