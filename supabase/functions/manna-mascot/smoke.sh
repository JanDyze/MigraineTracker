#!/usr/bin/env bash
# Smoke tests for manna-mascot against the local stack with real Claude (about 8 messages).
# Needs: `npx supabase functions serve --env-file supabase/functions/.env` running, the test user
# test@example.com / manna-test-123, and receipts from make-receipts.ps1 in $RECEIPTS.
set -euo pipefail
KJ=$(mktemp); command -v cygpath >/dev/null && KJ=$(cygpath -m "$KJ") # a path both curl and native python can open
API=${API:-http://127.0.0.1:54321}
ANON=${ANON:?set ANON to the local anon key}
RECEIPTS=${RECEIPTS:?set RECEIPTS to the folder with receipt1.png and receipt2.png}
TOK=$(curl -s -X POST "$API/auth/v1/token?grant_type=password" -H "apikey: $ANON" -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","password":"manna-test-123"}' | python -c "import sys,json;print(json.load(sys.stdin)['access_token'])")
UID_=$(python -c "import sys,json,base64;p=sys.argv[1].split('.')[1];p+='='*(-len(p)%4);print(json.loads(base64.urlsafe_b64decode(p))['sub'])" "$TOK")
CTX='{"today":"2026-11-30","tithePercent":10,
 "accounts":[{"id":"a-wallet","name":"Wallet","kind":"cash","usualFor":["expense"]},{"id":"a-gcash","name":"GCash","kind":"ewallet","usualFor":[]},{"id":"a-bdo","name":"BDO","kind":"bank","usualFor":["income","giving"]}],
 "categories":[{"id":"c-food","name":"Food","kind":"expense"},{"id":"c-groc","name":"Groceries","kind":"expense"},{"id":"c-trans","name":"Transport","kind":"expense"},{"id":"c-family","name":"Family","kind":"expense"},{"id":"c-shop","name":"Shopping","kind":"expense"},{"id":"c-other","name":"Other","kind":"expense"},{"id":"c-salary","name":"Salary","kind":"income"},{"id":"c-tithe","name":"Tithe","kind":"giving"}],
 "people":[{"name":"Mama"}],"places":[{"name":"Puregold"}],"bills":[],"notes":[],"recent":[]}'
call() { # $1 = JSON body
  curl -s -m 120 -o $KJ -w "%{http_code}" -X POST "$API/functions/v1/manna-mascot" \
    -H "apikey: $ANON" -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" --data-binary @- <<<"$1"
}
check() { # $1 = name, $2 = python expression over r (the response)
  if python -c "import json,sys;r=json.load(open('$KJ'));sys.exit(0 if ($2) else 1)"; then echo "PASS $1"; else echo "FAIL $1"; cat $KJ; echo; exit 1; fi
}
body() { python -c "import json,sys;print(json.dumps({'message':sys.argv[1],'images':json.loads(sys.argv[2]),'history':[],'drafts':json.loads(sys.argv[3]),'context':json.loads(sys.argv[4])}))" "$1" "${2:-[]}" "${3:-[]}" "$CTX"; }
img() { python -c "import base64,sys,json;print(json.dumps([{'media_type':'image/png','data':base64.b64encode(open(p,'rb').read()).decode()} for p in sys.argv[1:]]))" "$@"; }

code=$(call "$(body 'lunch 180 gcash')"); [ "$code" = 200 ]
check "complete message is ready" "r['entries'][0]['status']=='ready' and r['entries'][0]['amount']==180 and r['entries'][0]['account_id']=='a-gcash' and r['usage']['used']>=1"

code=$(call "$(body 'bought groceries at puregold')"); [ "$code" = 200 ]
check "missing amount asks" "r['entries'] and r['entries'][0]['status']=='needs' and r['entries'][0].get('missing')=='amount' and r['entries'][0].get('question')"
# the app gives every card its own d- ref and sends open drafts with it
REF=d-smoke001
DRAFT=$(python -c "import json;e=json.load(open('$KJ'))['entries'][0];e['ref']='$REF';print(json.dumps([e]))")
code=$(call "$(body '850' '[]' "$DRAFT")"); [ "$code" = 200 ]
check "answer completes the draft" "r['entries'][0]['ref']=='$REF' and r['entries'][0]['status']=='ready' and r['entries'][0]['amount']==850"

code=$(call "$(body 'jeep 26, coffee 150, sent mama 2000 gcash')"); [ "$code" = 200 ]
check "several entries in one message" "len(r['entries'])>=3 and any(e.get('person')=='Mama' for e in r['entries'])"

code=$(call "$(body 'moved 3000 from BDO')"); [ "$code" = 200 ]
check "transfer without a destination asks" "r['entries'][0]['kind']=='transfer' and r['entries'][0]['status']=='needs' and r['entries'][0].get('missing')=='to_account'"

code=$(call "$(body '' "$(img "$RECEIPTS/receipt1.png" "$RECEIPTS/receipt2.png")")"); [ "$code" = 200 ]
check "two receipts give two entries with places and items" "len([e for e in r['entries'] if e['kind']=='expense'])==2 and all(e.get('place') and len(e.get('items') or [])>=2 for e in r['entries']) and r['usage']['used']>=3"

CTX=$(python -c "import json,sys;c=json.loads(sys.argv[1]);c['recent']=[{'kind':'expense','amount':180,'occurred_on':'2026-11-30','place':None,'category_id':'c-food'}];print(json.dumps(c))" "$CTX")
code=$(call "$(body 'lunch 180 gcash')"); [ "$code" = 200 ]
check "same entry again is a duplicate draft" "r['entries'][0]['status']=='needs' and r['entries'][0].get('missing')=='duplicate'"

# over the limit: refused before Claude, with the reset date
docker exec -i supabase_db_MigraineTracker psql -U postgres -q -c "insert into manna.ai_usage (user_id, month, units) values ('$UID_', (date_trunc('month', now() at time zone 'Asia/Manila'))::date, 100000) on conflict (user_id, month) do update set units = 100000" >/dev/null
code=$(call "$(body 'lunch 180')")
docker exec -i supabase_db_MigraineTracker psql -U postgres -q -c "delete from manna.ai_usage where user_id = '$UID_'" >/dev/null
[ "$code" = 429 ] || { echo "FAIL limit: expected 429, got $code"; cat $KJ; exit 1; }
check "over the limit is refused" "r.get('resetsOn')=='2026-12-01' or len(r.get('resetsOn',''))==10"
echo "smoke: all passed"
