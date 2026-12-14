function makeRecord(text) {
  return { amount: text === "missing" ? undefined : Number(text) };
}

function describe(record) {
  const amount = record.amount;
  if (amount === undefined) return "absent";
  if (Number.isNaN(amount)) return "nan";
  return String(amount * 2);
}

console.log(describe(makeRecord(process.argv[2])), describe(makeRecord(process.argv[3])),
  describe(makeRecord(process.argv[4])));
