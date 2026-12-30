#!/bin/bash
set -euo pipefail
. "$(dirname -- "$0")/boat.sh"
id=${1:?usage: delete.sh BOX_ID}
box_id "$id"
box_info "$id" name
box_api -X DELETE -H "X-Ascii-Confirm-Delete: $id" "$BOX_API/boxes/$id" >/dev/null
echo "Deleted $id"
