const o = JSON.parse('{"k":[1,2,{"z":true}]}');
o.k.push("x");
console.log(JSON.stringify(o));
