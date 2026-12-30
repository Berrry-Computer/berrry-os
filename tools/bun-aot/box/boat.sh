# shellcheck shell=bash disable=SC2034
# Shared by the Mac-side Bash entry points.
BOX_API=https://ascii.dev/api/box/v1
BOAT_API=https://boat.dev/api/v1
BOX_SSH_KEY=${BOX_SSH_KEY:-$HOME/.ssh/box_id_ed25519}
BOX_KNOWN_HOSTS=${BOX_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}

box_api() (
    set +x
    if [[ -z ${BOX_API_KEY:-} && -r $HOME/.box-env ]]; then
        # shellcheck source=/dev/null
        . "$HOME/.box-env"
    fi
    : "${BOX_API_KEY:?Set BOX_API_KEY or configure ~/.box-env}"
    printf 'header = "Authorization: Bearer %s"\n' "$BOX_API_KEY" |
        curl -fsS --connect-timeout 10 --max-time 60 --config - "$@"
)

box_id() {
    if [[ ! $1 =~ ^bx_[[:alnum:]]+$ ]]; then
        echo "Invalid box id: $1" >&2
        return 2
    fi
}

box_info() {
    local info
    info=$(box_api "$BOX_API/boxes/$1") || return
    node -e '
        const res = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        const box = res.box ?? res.sandbox ?? res;
        if (!box.name?.startsWith("bun-aot-")) throw new Error("Expected a bun-aot box");
        if (process.argv[1] === "endpoint" && box.sshEndpoint) console.log(box.sshEndpoint);
    ' "$2" <<< "$info"
}

box_connect() {
    local endpoint
    endpoint=$(box_info "$1" endpoint) || return
    if [[ ! $endpoint =~ ^([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]+$ ]]; then
        echo "No SSH endpoint for $1" >&2
        return 1
    fi
    local host=${endpoint%:*}
    local port=${endpoint##*:}
    BOX_REMOTE=user@$host
    host=${host#[}
    host=${host%]}
    BOX_SSH_REMOTE=user@$host
    BOX_SSH=(ssh -i "$BOX_SSH_KEY" -p "$port" -o IdentitiesOnly=yes -o BatchMode=yes
        -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$BOX_KNOWN_HOSTS"
        -o ConnectTimeout=5 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
}

box_install_key() {
    local key body
    if [[ -r $BOX_SSH_KEY.pub ]]; then
        key=$(<"$BOX_SSH_KEY.pub")
    else
        key=$(ssh-keygen -y -f "$BOX_SSH_KEY") || return
    fi
    body=$(node -p 'JSON.stringify({key: process.argv[1]})' "$key") || return
    box_api "$BOX_API/boxes/$1/sshkey" -H 'Content-Type: application/json' --data "$body" >/dev/null
}
