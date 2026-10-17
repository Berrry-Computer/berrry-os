"""Bundle only command registrations whose frameworks Berrry actually ships."""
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
(target / "commandDictionary.plist").write_bytes(plistlib.dumps(commands))
(target / "extraCommandsDictionary.plist").write_bytes(plistlib.dumps({}))
# Preserve printf's individual copyright and license in the built application.
printf_source = root / "build/ios-system/shell_cmds/printf/printf.c"
printf_license = printf_source.read_text().split("*/", 1)[0] + "*/\n"
(target / "printf-LICENSE.txt").write_text(printf_license)
awk_source = root / "build/ios-system/awk-awk-35/src/main.c"
(target / "awk-LICENSE.txt").write_text(awk_source.read_text().split("*/", 1)[0] + "*/\n")
