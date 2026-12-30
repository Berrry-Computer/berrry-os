#!/bin/sh
set -eu
. "$(dirname -- "$0")/env.sh"
name=${1:?usage: run.sh NAME [ARGS...]}
shift
aot_name "$name"
umask 077
mkdir -p "$AOT_OUT"
out=$AOT_OUT/$name
program=${AOT_PROGRAM:-${R26_CHUNKS:-$out.chunks}}
[ -r "$program" ] || { echo "Missing raise: $program" >&2; exit 1; }
scratch=$(mktemp -d "$AOT_OUT/.run.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/home"
os=$(uname -s)

run() {
    mode=$1 profile=$2 log=$3
    shift 3
    set -- "$CLAUDE_QJS" --host-dir "$AOT_HOST" --cli "$program" -- "$@"
    # Round 28 ran on a host without /proc. Keep that filesystem view in the
    # offline comparison without changing the box's mounts or the host bridge.
    if [ "$os" = Linux ] && [ "${AOT_PROCFS:-round28}" = round28 ]; then
        set -- unshare -Um --map-current-user --keep-caps --propagation private sh -ec '
            mount -t tmpfs -o ro tmpfs /proc
            exec setpriv --ambient-caps -all --inh-caps -all "$@"
        ' sh "$@"
    fi
    if [ "$mode" = 1 ]; then
        set -- "AOT_KG_OUT=$out.kg.json" "AOT_KG_MAX=${AOT_KG_MAX:-1000}" "$@"
    fi
    start=$(date +%s)
    status=0
    /usr/bin/time "$AOT_TIME_FLAG" "$AOT_TIMEOUT" --foreground "${TMO:-300}" env -i PATH="$PATH" \
        HOME="$scratch/home" USER="$(id -un)" SHELL=/bin/sh TMPDIR="$scratch" \
        BUNAOT_BUNFS="$AOT_PRIVATE/bunfs" AOT_KEEP_GOING="$mode" BUNAOT_PROFILE="$profile" \
        BUNAOT_TRACE=1 "$@" > "$log" 2>&1 || status=$?
    echo "run mode=$mode rc=$status $(( $(date +%s) - start ))s"
    # A raised fallback can exit nonzero after emitting the profile.
    if [ "$status" -ge 124 ] || [ ! -s "$profile" ]; then
        echo "Run failed. See $log" >&2
        return 1
    fi
}

rm -f "$out.kprof" "$out.kg.json"
run 1 "$out.kprof" "$AOT_OUT/run-$name.kg.log" "$@"
if [ "${AOT_KG_ONLY:-0}" != 1 ]; then
    rm -f "$out.prof"
    run 0 "$out.prof" "$AOT_OUT/run-$name.log" "$@"
fi
{
    if [ "${AOT_KG_ONLY:-0}" != 1 ]; then
        awk '!/^c/' "$out.prof" > "$out.ent"
        printf 'strict: '
        node "$AOT_W/modcount.mjs" "$AOT_BIN" "$out.ent"
        grep -m1 '^Error: raise' "$AOT_OUT/run-$name.log" || :
    fi
    awk '!/^c/' "$out.kprof" > "$out.kent"
    printf 'keep-going: '
    node "$AOT_W/modcount.mjs" "$AOT_BIN" "$out.kent"
    grep '^\[kg\]' "$AOT_OUT/run-$name.kg.log" || :
    node -e '
        const { stops } = JSON.parse(require("node:fs").readFileSync(process.argv[1]));
        const reasons = new Map();
        for (const stop of stops) {
            const key = stop.why.replace(/\d+/g, "N").replace(/ \(.*$/, "");
            if (!reasons.has(key)) reasons.set(key, []);
            reasons.get(key).push(stop);
        }
        for (const [key, rows] of [...reasons].sort((a, b) => b[1].length - a[1].length)) {
            console.log(rows.length + "\t" + key + "\tfirst f" + rows[0].f);
        }
    ' "$out.kg.json"
} > "$out.sum"
cat "$out.sum"
