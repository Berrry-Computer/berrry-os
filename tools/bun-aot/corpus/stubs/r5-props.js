// stub rules round 5: ReadSizeOfTableAtSite (o.size), ConvertAndConcatenate.AddendBetweenStrings
// ("a" + v + "b") on properties read by name.
function label(o) {
  const n = String(o.name);
  const k = String(o.kind);
  return n + ":" + k + ":" + o.size + ":" + o.owner.name + ":" + o.owner.kind;
}
const D = JSON.parse('[{"name":"a","kind":"file","size":3,"owner":{"name":"root","kind":"user"}},' +
  '{"name":"b","kind":"dir","size":0,"owner":{"name":"me","kind":"user"}}]');
console.log(D.map(label).join(" "));
