"""Bundle only command registrations whose frameworks Berrry actually ships."""
import os
import plistlib
from pathlib import Path

root = Path(__file__).resolve().parents[2]
source = root / "build/ios-system/Resources"
target = root / "build/ios-resources/commands"
target.mkdir(parents=True, exist_ok=True)
frameworks = {"SELF", "files.framework/files", "shell.framework/shell", "text.framework/text", "awk.framework/awk"}
commands = {}
for name in ("commandDictionary", "extraCommandsDictionary"):
    entries = plistlib.loads((source / (name + ".plist")).read_bytes())
    commands.update({key: value for key, value in entries.items() if value[0] in frameworks})
commands["wasm3"] = ["shell.framework/shell", "wasm3", "", "file"]
commands["printf"] = ["shell.framework/shell", "printf_main", "", "no"]
# Optional lg2 (tools/ios/build-lg2-framework.sh); `git` is an alias, as in
# a-Shell. Registered only when the framework was built, so a build without it
# has no dangling command. BERRRY_LG2=0 leaves it out.
if os.environ.get("BERRRY_LG2", "1") != "0" and any((root / "build/ios-lg2-products").glob("Debug-*/lg2.framework/lg2")):
    for name in ("lg2", "git"):
        commands[name] = ["lg2.framework/lg2", "lg2_main", "", "file"]
    # Ed25519-only ssh-keygen built into the same dylib, for git over SSH.
    commands["ssh-keygen"] = ["lg2.framework/lg2", "ssh_keygen_main", "", "file"]
(target / "commandDictionary.plist").write_bytes(plistlib.dumps(commands))
(target / "extraCommandsDictionary.plist").write_bytes(plistlib.dumps({}))
# Preserve printf's individual copyright and license in the built application.
printf_source = root / "build/ios-system/shell_cmds/printf/printf.c"
printf_license = printf_source.read_text().split("*/", 1)[0] + "*/\n"
(target / "printf-LICENSE.txt").write_text(printf_license)
awk_source = root / "build/ios-system/awk-awk-35/src/main.c"
(target / "awk-LICENSE.txt").write_text(awk_source.read_text().split("*/", 1)[0] + "*/\n")
