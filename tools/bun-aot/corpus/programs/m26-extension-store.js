function makeRecord(includeOptional) {
  const record = { fixed: 1 };
  if (includeOptional) {
    record.optional = { count: 2 };
    record.optional = { count: record.optional.count + 3 };
  }
  return record;
}

const populated = makeRecord(true);
const sparse = makeRecord(false);
console.log(populated.fixed, populated.optional.count, Object.keys(populated).join(","));
console.log(sparse.fixed, sparse.optional, Object.keys(sparse).join(","));
