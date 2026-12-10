// Reader for the map file Bun's AOT compiler writes when asked
// (BUN_JSC_aotMapFilePath=FILE bun build --compile --aot ...). Public Bun
// canary 1.4.6 writes it; it names every function and every shared stub
// entry, which makes it the ground truth for the stub table of an image we
// compiled ourselves.
//
// Records (tab-separated):
//   F  index off size module id role name kind ? source pos    a compiled function (id = FunctionID =
//      closure number, role = CodeRole: 0 Body, 1 GenericCallEntry, 4 CoroutineBody, 6 SlowBody, 7 ParameterGuard)
//   FO (op form count)*                               IR operations in it
//   FC (stub count)*                                  stub calls it makes
//   T  off name [to operationAOTX] [with arguments]   a shared stub entry
//   TN off                                            a stub that does not return
//   R  off                                            end of the shared code copy
import fs from 'fs';

export class BunMap {
  constructor(text) {
    this.functions = [];
    this.targets = new Map();      // code offset -> {name, family, variant, operation}
    this.noreturn = new Set();
    let cur = null;
    for (const ln of text.split('\n')) {
      if (!ln) continue;
      const c = ln.split('\t');
      switch (c[0]) {
        case 'F':
          cur = { index: +c[1], off: +c[2], size: +c[3], unit: +c[4], id: +c[5], role: +c[6], name: c[7], kind: c[8], source: c[10], pos: +c[11], ops: [], stubs: [] };
          this.functions.push(cur);
          break;
        case 'FO':
          for (let i = 1; i + 2 < c.length + 1 && c[i]; i += 3) cur.ops.push({ op: c[i], form: c[i + 1], count: +c[i + 2] });
          break;
        case 'FC':
          for (let i = 1; i + 1 < c.length + 1 && c[i]; i += 2) cur.stubs.push({ stub: c[i], count: +c[i + 1] });
          break;
        case 'T': {
          const m = /^(\S+?)(?: to (operationAOT\w+))?( with arguments)?$/.exec(c[2]);
          const name = m ? m[1] : c[2];
          const dot = name.indexOf('.');
          this.targets.set(+c[1], { name, family: (dot < 0 ? name : name.slice(0, dot)).replace(/#\d+$/, ''),
            variant: dot < 0 ? '' : name.slice(dot + 1), operation: m && m[2] ? m[2].replace(/^operationAOT/, '') : null,
            withArguments: !!(m && m[3]), index: /#(\d+)$/.test(name) ? +/#(\d+)$/.exec(name)[1] : null });
          break;
        }
        case 'TN': this.noreturn.add(+c[1]); break;
        case 'R': this.sharedEnd = +c[1]; break;
        default: break;
      }
    }
  }

  static open(file) { return fs.existsSync(file) ? new BunMap(fs.readFileSync(file, 'utf8')) : null; }

  target(off) { return this.targets.get(off) || null; }
}
