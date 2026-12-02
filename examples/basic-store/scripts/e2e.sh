#!/usr/bin/env bash
# End to end against a running example store with mock providers (pnpm dev):
# sign in, import the catalogue, cart, rates, checkout, pay at the mock gateway (signed webhook), book the courier,
# read the label data. Prints PASS or FAIL per step; never prints tokens. Resets stock to the seed file's counts.
set -u
BASE=${BASE:-http://localhost:4410}
DIR=$(mktemp -d)
ADMIN=$DIR/admin.jar BUYER=$DIR/buyer.jar
P=$BASE/_emdash/api/plugins/niaga-commerce
A=$BASE/api/niaga
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1"; else echo "FAIL  $1 (got '$2', want '$3')"; fails=$((fails + 1)); fi; }
jq_() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const d=JSON.parse(s);console.log(String((${1})(d)))}catch(e){console.log('ERR')}})"; }
admin() { curl -s -b "$ADMIN" -H "X-EmDash-Request: 1" "$@"; }
act() { admin -H "content-type: application/json" -d "$(printf '{"action":"%s","ids":[%s]}' "$1" "$2")" "$P/orders/action" | jq_ 'd=>d.data.results[0].ok'; }

curl -s -c "$ADMIN" -b "$ADMIN" -o /dev/null "$BASE/_emdash/api/setup/dev-bypass"
curl -s -c "$ADMIN" -b "$ADMIN" -o /dev/null "$BASE/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin"
check "signed in as super admin" "$(admin "$P/me" | jq_ 'd=>d.data.role')" superadmin
check "catalogue import" "$(admin -H "content-type: application/json" --data @"$(dirname "$0")/../seed/catalog.json" "$P/import?stock=set" | jq_ 'd=>d.data.errors.length')" 0
check "mock providers registered" "$(admin "$P/me" | jq_ 'd=>d.data.providers.payments.map(p=>p.id).join()+"/"+d.data.providers.shipping.map(p=>p.id).join()')" "mock-payment/mock-shipping"

VARIANT=$(curl -s "$A/products/kaos-polos-katun" | jq_ 'd=>d.variants.find(v=>v.sku==="KPK-HTM-M").id')
BEFORE=$(curl -s "$A/products/kaos-polos-katun" | jq_ 'd=>d.variants.find(v=>v.sku==="KPK-HTM-M").available')
ADD=$(printf '{"action":"add","variantId":%s,"qty":2}' "$VARIANT")
check "add to cart" "$(curl -s -c "$BUYER" -b "$BUYER" -H "content-type: application/json" -d "$ADD" "$A/cart" | jq_ 'd=>d.count')" 2
check "rates for Coblong" "$(curl -s -c "$BUYER" -b "$BUYER" -H "content-type: application/json" -d '{"areaId":"MOCK-40132","postalCode":"40132"}' "$A/rates" | jq_ 'd=>d.rates.some(r=>r.courierCode==="jne"&&r.serviceCode==="reg")')" true
curl -s -c "$BUYER" -b "$BUYER" -H "content-type: application/json" -o "$DIR/order.json" \
	-d '{"name":"Siti Aminah","phone":"081234567890","address":{"line1":"Jl. Dago No. 12","areaId":"MOCK-40132","areaLabel":"Coblong, Bandung, Jawa Barat. 40132","postalCode":"40132"},"courier":{"code":"jne","service":"reg"}}' "$A/checkout"
CODE=$(jq_ 'd=>d.code' < "$DIR/order.json")
PAY=$(jq_ 'd=>d.paymentUrl' < "$DIR/order.json")
TOKEN=$(jq_ 'd=>d.token' < "$DIR/order.json")
check "checkout placed an order" "$(jq_ 'd=>/^TC-/.test(d.code)' < "$DIR/order.json")" true
check "stock held for the unpaid order" "$(curl -s "$A/products/kaos-polos-katun" | jq_ 'd=>d.variants.find(v=>v.sku==="KPK-HTM-M").available')" "$((BEFORE - 2))"
check "mock payment page" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE$PAY")" 200
check "pay -> webhook -> back to the order" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "origin: $BASE" "$BASE$PAY")" 303
check "order paid" "$(curl -s "$A/orders/$CODE?t=$TOKEN" | jq_ 'd=>d.status+"/"+d.paymentStatus')" "paid/paid"
ID=$(admin "$P/orders?tab=needs_courier&q=$CODE" | jq_ 'd=>d.data.rows[0].id')
check "order waits in Needs courier" "$([ "$ID" != ERR ] && echo yes)" yes
check "book courier" "$(act book "$ID")" true
check "next step is print" "$(admin "$P/order?id=$ID" | jq_ 'd=>d.data.next')" print
check "label data from the carrier" "$(admin "$P/order/label?id=$ID" | jq_ 'd=>Boolean(d.data.label.waybill&&d.data.label.routingCode)')" true
check "mark printed" "$(act printed "$ID")" true
check "hand over" "$(act handover "$ID")" true
check "order shipped" "$(admin "$P/order?id=$ID" | jq_ 'd=>d.data.order.status')" shipped
rm -rf "$DIR"
echo "$fails failed"
exit $fails
