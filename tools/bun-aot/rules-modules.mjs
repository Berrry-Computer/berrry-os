// CopyAllDataProperties reads its target and source even when the caller
// passes one through directly in an incoming register.
export function moduleStubReads(name) {
  return /^CopyAllDataProperties(\.|$)/.test(name) ? ['x1', 'x2'] : [];
}

// AOTModuleEmitter::generateRequireModule and operationAOTRequireModule.
// CallOperation passes (instance, module ID, referrer ID) and returns in x0.
// The register-preserving convention is handled separately.
export function moduleRule(raiser, name, { F, set, st, fail, emitting }) {
  if (!/^CallOperation(?:\.\w+)*->RequireModule$/.test(name)) return false;

  const unit = F.x1?.k === 'c' ? Number(F.x1.v & 0xffffffffn) : null;
  const records = raiser.moduleRecords();
  const record = records?.[unit];
  if (!record) {
    fail('stub:RequireModule-unit');
    return true;
  }

  const programs = raiser.modulePrograms();
  const hasProgram = !!(programs && unit < programs.n && programs.prog(unit).length);
  const hostModules = raiser.desc.hostModules?.modules;
  const mappedHost = hostModules?.[raiser.unitSource(unit + 1)] ?? hostModules?.[record.path];
  const host = mappedHost ?? (!hasProgram && /^node:[\w/]+$/.test(record.path) ? record.path : null);
  if (host) {
    set('x0', 'v', `$mod(${JSON.stringify(host)})`);
    return true;
  }

  // ModuleData: SourceText is kind 0, and its RequireResult is the high two
  // bits. Synchronous namespace and default-export cases share the same
  // live export rows as import().
  const kind = record.kindAndRequire & 7;
  const result = record.kindAndRequire >>> 6;
  const exports = raiser.moduleExports(unit);
  if (kind !== 0 || (record.flags & 1) || (result !== 0 && result !== 2) ||
      !exports || (result === 2 && !exports.some((row) => row.name === '"default"'))) {
    fail('stub:RequireModule-result');
    return true;
  }

  if (emitting && hasProgram) st(`$startModule(${unit});`);
  (raiser.nsUsed ??= new Set()).add(unit);
  const namespace = `$namespace(${unit})`;
  const value = result === 2 ? `${namespace}.default` :
    exports.some((row) => row.name === '"module.exports"') ?
      `(${namespace}["module.exports"] ?? ${namespace})` : namespace;
  set('x0', 'v', value);
  return true;
}
