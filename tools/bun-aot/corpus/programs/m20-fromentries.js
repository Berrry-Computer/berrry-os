// Object.fromEntries over an array a map() made, and a one-line arrow reading one property
const rows = JSON.parse('[{"id":"a","party":1},{"id":"b","party":0},{"id":"c","party":1}]');
const pick = (r) => r.party;
const byId = Object.fromEntries(rows.map((r) => [r.id, pick(r)]));
console.log(JSON.stringify(byId), rows.map(pick).join(""));
