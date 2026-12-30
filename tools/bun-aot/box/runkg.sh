#!/bin/sh
# Select another raise with AOT_PROGRAM; NAME determines the output filenames.
AOT_KG_ONLY=1 exec sh "$(dirname -- "$0")/run.sh" "$@"
