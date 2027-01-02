#!/bin/bash
# Builds the iOS developer commands (hosts/ios/CommandDevTools.h: checksums,
# sqlite3, patch, zip/unzip, nc, ping, dig/nslookup/host) for the Mac with
# ASan + UBSan and checks them against the Mac's own tools.
#   bash tools/ios/test-devtools-mac.sh        (NO_NET=1 skips DNS/ping off the Mac)
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/build/devtools-mac"
mkdir -p "$OUT"
( cd "$ROOT/hosts/ios" && clang -g -O1 -Wall -Wextra -Wno-unused-parameter -Wno-sign-compare \
    -fsanitize=address,undefined -DBERRRY_DEVTOOLS_HARNESS -I. \
    ../../tools/ios/devtools-harness.c CommandDevTools.m CommandPatch.c CommandZip.c CommandSqlite.c \
    CommandNetTools.c CommandDNS.c CommandIO.c \
    -framework Foundation -framework CFNetwork -lsqlite3 -lz -o "$OUT/devtools-harness" ) || exit 1
H="$OUT/devtools-harness"
export ASAN_OPTIONS=detect_leaks=0
W="$(mktemp -d "${TMPDIR:-/tmp}/devtools-test.XXXXXX")"
trap 'rm -rf "$W"' EXIT
cd "$W"
pass=0; fail=0
ok() { echo "ok   $1"; pass=$((pass + 1)); }
bad() { echo "FAIL $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | tail -8 | sed 's/^/     /'; fail=$((fail + 1)); }
same() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "want: $3
got:  $2"; fi; }
has() { if printf '%s' "$2" | tr '\n' ' ' | grep -Eq -- "$3"; then ok "$1"; else bad "$1" "$2"; fi; }

# --- checksums ---------------------------------------------------------------
printf 'hello\n' > a.txt; head -c 300000 /dev/urandom > b.bin; : > empty
for n in 1 224 256 384 512; do
  same "sha${n}sum = shasum -a $n" "$("$H" sha${n}sum a.txt b.bin empty)" "$(shasum -a $n a.txt b.bin empty)"
done
same "shasum -a 256" "$("$H" shasum -a 256 b.bin)" "$(shasum -a 256 b.bin)"
same "md5sum = md5 -r" "$("$H" md5sum b.bin | cut -d' ' -f1)" "$(md5 -q b.bin)"
same "stdin" "$(printf 'hello\n' | "$H" sha256sum)" "$(printf 'hello\n' | shasum -a 256)"
"$H" sha256sum a.txt b.bin > sums
out=$("$H" sha256sum -c sums); st=$?
same "check OK" "$out/$st" "a.txt: OK
b.bin: OK/0"
printf 'x' >> a.txt
out=$("$H" sha256sum -c sums 2>&1); st=$?
has "check FAILED exit 1" "$out/$st" 'a.txt: FAILED.*WARNING: 1 computed checksum did NOT match/1'
out=$("$H" sha256sum --status -c sums); st=$?; same "--status quiet" "$out/$st" "/1"
shasum -a 512 b.bin > sums512
out=$("$H" shasum -c sums512); same "shasum -c guesses SHA-512" "$out" "b.bin: OK"
out=$("$H" sha256sum missing 2>&1); st=$?; has "missing file" "$out/$st" 'No such file.*/1'

# --- sqlite3 -----------------------------------------------------------------
# Compared with Apple's sqlite3, not the first on PATH: a newer Homebrew build
# (CI runners) prints -column/-csv/-line differently.
SYS_SQLITE=${SYS_SQLITE:-/usr/bin/sqlite3}
"$H" sqlite3 t.db "CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT, score REAL)" \
  "INSERT INTO p(name, score) VALUES ('ann', 1.5), ('bob, jr', NULL), ('cé \"q\"', 3)"
same "list mode" "$("$H" sqlite3 t.db 'SELECT * FROM p')" "1|ann|1.5
2|bob, jr|
3|cé \"q\"|3.0"
same "json" "$("$H" sqlite3 -json t.db 'SELECT id, name, score FROM p WHERE id < 3')" '[{"id":1,"name":"ann","score":1.5},
{"id":2,"name":"bob, jr","score":null}]'
same "csv + header" "$("$H" sqlite3 -csv -header t.db 'SELECT name, score FROM p')" 'name,score
ann,1.5
"bob, jr",
"cé ""q""",3.0'
same "matches system sqlite3 (csv)" "$("$H" sqlite3 -csv t.db 'SELECT * FROM p')" "$("$SYS_SQLITE" -csv t.db 'SELECT * FROM p')"
same "matches system sqlite3 (line)" "$("$H" sqlite3 -line t.db 'SELECT * FROM p')" "$("$SYS_SQLITE" -line t.db 'SELECT * FROM p')"
out=$(printf "CREATE TABLE q(x);\nINSERT INTO q VALUES(1);\nINSERT INTO q\n VALUES(2);\n.tables\nSELECT sum(x) FROM q;\n" | "$H" sqlite3 t.db)
same "stdin script + .tables" "$out" "p
q
3"
same ".schema q" "$("$H" sqlite3 t.db '.schema q')" "CREATE TABLE q(x);"
"$H" sqlite3 t.db .dump | sqlite3 copy.db
same ".dump round trip (system sqlite3 loads it)" "$("$SYS_SQLITE" copy.db 'SELECT count(*), group_concat(name) FROM p')" "3|ann,bob, jr,cé \"q\""
printf 'city,pop\nOslo,700000\n"Rio, BR",6700000\n' > c.csv
"$H" sqlite3 t.db ".import --csv c.csv cities"
same ".import" "$("$H" sqlite3 t.db 'SELECT city FROM cities ORDER BY pop+0')" "Oslo
Rio, BR"
out=$("$H" sqlite3 t.db 'SELEC 1' 2>&1); st=$?; has "syntax error exit 1" "$out/$st" 'Error: .*syntax error.*/1'
same "column -header = system sqlite3" "$("$H" sqlite3 -column -header t.db 'SELECT id, name FROM p')" "$("$SYS_SQLITE" -column -header t.db 'SELECT id, name FROM p')"
same "markdown = system sqlite3" "$("$H" sqlite3 -markdown t.db 'SELECT * FROM p')" "$("$SYS_SQLITE" -markdown t.db 'SELECT * FROM p')"
same "table = system sqlite3" "$("$H" sqlite3 -table t.db 'SELECT * FROM p')" "$("$SYS_SQLITE" -table t.db 'SELECT * FROM p')"
same "column = system sqlite3" "$("$H" sqlite3 -column t.db 'SELECT * FROM p')" "$("$SYS_SQLITE" -column t.db 'SELECT * FROM p')"
has "-version" "$("$H" sqlite3 -version)" '^3\.'
same "-cmd .mode csv" "$("$H" sqlite3 -cmd '.mode csv' t.db "SELECT 'a,b', 2")" '"a,b",2'

# --- patch -------------------------------------------------------------------
mkdir -p p/src
seq 1 40 > p/src/f.txt
cp p/src/f.txt orig.txt
sed -e 's/^10$/ten/' -e 's/^30$/thirty/' -e '20a\
added' p/src/f.txt > new.txt
(cd p && cp ../new.txt /tmp/devtools-new.$$ ; diff -u src/f.txt /tmp/devtools-new.$$ | sed -e "1s|.*|--- a/src/f.txt|" -e "2s|.*|+++ b/src/f.txt|") > g.diff
rm -f /tmp/devtools-new.$$
out=$(cd p && "$H" patch -p1 --dry-run < ../g.diff); same "--dry-run leaves file" "$(cmp -s p/src/f.txt orig.txt && echo same)" "same"
out=$(cd p && "$H" patch -p1 < ../g.diff); st=$?
same "patch -p1 applies" "$(cmp -s p/src/f.txt new.txt && echo same)/$st" "same/0"
out=$(cd p && "$H" patch -p1 < ../g.diff); st=$?
has "already applied detected" "$out/$st" 'Reversed \(or previously applied\).*/1'
out=$(cd p && "$H" patch -p1 -R < ../g.diff); st=$?
same "patch -R restores" "$(cmp -s p/src/f.txt orig.txt && echo same)/$st" "same/0"
(echo 0; echo -1; echo -2; cat orig.txt) > p/src/f.txt
out=$(cd p && "$H" patch < ../g.diff); st=$?
has "offset (git default -p1)" "$out/$st" 'offset 3 lines.*/0'
sed -i '' 's/^7$/seven/' p/src/f.txt
cp p/src/f.txt before-fuzz.txt
out=$(cd p && "$H" patch -p1 -R < ../g.diff); st=$?
has "fuzz" "$out/$st" 'with fuzz.*/0'
# git: new file, deleted file, no newline at end of file
git init -q gr && cd gr && git config user.email t@t && git config user.name t
printf 'keep\n' > keep.txt; printf 'gone\n' > gone.txt; git add . && git commit -qm init
printf 'brand new\nno newline' > new.txt; rm gone.txt; printf 'keep\nmore' > keep.txt
git add -A && git diff --cached > ../git.diff && git reset -q --hard
cd ..
out=$(cd gr && "$H" patch -p1 < ../git.diff); st=$?
same "git diff: create/delete/no-newline" "$(cd gr && cat new.txt; echo '|'; cat keep.txt; echo '|'; test -e gone.txt && echo still || echo removed)/$st" "brand new
no newline|
keep
more|
removed/0"
printf '1\n2\n3\n' > h.txt
printf -- '--- h.txt\n+++ h.txt\n@@ -1,3 +1,3 @@\n 1\n-X\n+Y\n 3\n' > fail.diff
out=$("$H" patch h.txt fail.diff); st=$?
has "failed hunk -> .rej, exit 1" "$out/$st/$(test -f h.txt.rej && echo rej)" 'Hunk #1 FAILED.*/1/rej'
has "--help" "$("$H" patch --help)" 'usage: patch'

# --- zip / unzip -------------------------------------------------------------
mkdir -p z/dir/sub; printf 'one\n' > z/a.txt; head -c 200000 /dev/urandom > z/dir/r.bin
seq 1 5000 > z/dir/sub/n.txt; : > z/dir/empty.txt
(cd z && /usr/bin/zip -qr ../sys.zip .)
out=$("$H" unzip -l sys.zip); has "unzip -l" "$out" 'dir/sub/n.txt'
mkdir x1 && "$H" unzip -q sys.zip -d x1 && diff -r z x1 >/dev/null && ok "unzip -d of a system zip" || bad "unzip -d of a system zip"
same "unzip -p" "$("$H" unzip -p sys.zip a.txt)" "one"
out=$("$H" unzip -t sys.zip); has "unzip -t" "$out" 'No errors detected'
out=$("$H" unzip -q sys.zip -d x1 2>&1); st=$?; has "existing file skipped, exit 1" "$out/$st" 'exists, skipped.*/1'
"$H" unzip -qo sys.zip -d x1; same "-o overwrites" "$?" "0"
(cd z && "$H" zip -qr ../mine.zip .)
/usr/bin/unzip -tq mine.zip >/dev/null && ok "system unzip -t accepts our zip" || bad "system unzip -t accepts our zip"
mkdir x2 && (cd x2 && /usr/bin/unzip -q ../mine.zip) && diff -r z x2 >/dev/null && ok "zip -r round trip" || bad "zip -r round trip"
printf 'two\n' > z/a.txt; (cd z && "$H" zip -q ../mine.zip a.txt)
same "zip replaces an entry, keeps the rest" "$(/usr/bin/unzip -p mine.zip a.txt)|$(/usr/bin/unzip -l mine.zip | tail -1 | awk '{print $2}')" "two|$(/usr/bin/unzip -l sys.zip | tail -1 | awk '{print $2}')"
python3 -I -c "
import zipfile
with zipfile.ZipFile('evil.zip','w') as z:
    z.writestr('../escape.txt','x'); z.writestr('/abs.txt','y'); z.writestr('ok.txt','z')
"
mkdir x3; out=$("$H" unzip -q evil.zip -d x3 2>&1); st=$?
same "unsafe names refused" "$(test -e escape.txt && echo ESCAPED; ls x3 | tr '\n' ' ')/$st" "abs.txt ok.txt /2"

# --- nc ----------------------------------------------------------------------
PORT=$((20000 + RANDOM % 20000))
("$H" nc -l -w 10 "$PORT" < /dev/null > got.txt) & L=$!
sleep 1
printf 'hello over tcp\n' | nc -w 2 127.0.0.1 "$PORT"
wait $L; same "nc -l receives" "$(cat got.txt)" "hello over tcp"
python3 -I -c "
import socket,sys
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1',$PORT)); s.listen(1)
c,_=s.accept(); d=c.recv(100); c.sendall(d.upper()); c.close()
" & P=$!
sleep 0.5
same "nc connect + echo" "$(printf 'ping\n' | "$H" nc -w 3 127.0.0.1 "$PORT")" "PING"
wait $P
out=$("$H" nc -z 127.0.0.1 1 2>&1); st=$?; same "nc -z closed port exit 1" "$st" "1"
python3 -I -c "
import socket,time
s=socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1',$PORT)); s.listen(5); time.sleep(3)
" & P=$!
sleep 0.5
out=$("$H" nc -z -w 2 127.0.0.1 "$((PORT - 1))-$PORT" 2>&1); st=$?
has "nc -z range finds the open port" "$out/$st" "port \[tcp/.*\] succeeded!/0"
kill $P 2>/dev/null; wait $P 2>/dev/null

# --- ping / dig --------------------------------------------------------------
out=$("$H" ping -c 2 -i 0.2 127.0.0.1); st=$?
has "ping 127.0.0.1" "$out/$st" '2 packets transmitted, 2 packets received.*/0'
if [ -z "${NO_NET:-}" ]; then
  out=$("$H" ping -c 2 -i 0.3 1.1.1.1); st=$?; has "ping 1.1.1.1" "$out/$st" 'packets received.*round-trip.*/0'
  same "dig +short = system dig" "$("$H" dig +short one.one.one.one A | sort)" "$(dig +short one.one.one.one A | sort)"
  same "dig @1.1.1.1 AAAA" "$("$H" dig @1.1.1.1 +short one.one.one.one AAAA | sort)" "$(dig @1.1.1.1 +short one.one.one.one AAAA | sort)"
  has "dig MX" "$("$H" dig gmail.com MX)" 'gmail.com\.\s+[0-9]+\s+IN\s+MX\s+[0-9]+ .*google\.com\.'
  has "dig @server TXT" "$("$H" dig @8.8.8.8 google.com TXT)" 'status: NOERROR.*|IN\s+TXT\s+"v=spf1'
  has "dig -x" "$("$H" dig +short -x 1.1.1.1)" 'one\.one\.one\.one\.'
  has "host" "$("$H" host one.one.one.one)" 'has address 1\.(1\.1\.1|0\.0\.1)'
  out=$("$H" host no-such-name.invalid); st=$?; has "host: unknown name exit 1" "$out/$st" 'not found.*/1'
  out=$("$H" host no-such-name.invalid 1.1.1.1); st=$?; has "host NXDOMAIN via server exit 1" "$out/$st" 'not found: 3\(NXDOMAIN\)/1'
  has "nslookup" "$("$H" nslookup one.one.one.one)" 'Name:.one\.one\.one\.one\.? Address: 1\.'
  out=$("$H" dig @1.1.1.1 no-such-name.invalid); has "dig @server NXDOMAIN status" "$out" 'status: NXDOMAIN'
  has "dig CNAME" "$("$H" dig +short www.github.com CNAME)" 'github\.com\.'
fi

echo "devtools: $pass passed, $fail failed"
[ "$fail" = 0 ]
