function readOptional(value, includeValue) {
  const record = { name: "entry" };
  if (includeValue) record.optional = value;
  return record.optional;
}

console.log(readOptional(0, true), readOptional(null, true));
console.log(readOptional("present", true), readOptional("ignored", false));
