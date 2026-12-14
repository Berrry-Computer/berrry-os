function parse(text) {
  if (text === "none") return null;
  return { text, amount: Number(text) };
}

function describe(text) {
  const record = parse(text);
  if (record === null) return "absent";
  return record.text + ":" + (record.amount * 2);
}

console.log(describe(process.argv[2]), describe(process.argv[3]), describe(process.argv[4]));
