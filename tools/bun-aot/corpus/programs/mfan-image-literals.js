// A mixed primitive array can use contiguous copy-on-write storage in the image.
function indexOfLiteral(value) {
  return [undefined, false, true, null].indexOf(value);
}

// Each call allocates a separate scope from the closure environment template.
function statePair() {
  let low = 45;
  let high = 100;
  return () => {
    console.log(low, high);
    low = 46;
    high = 107;
  };
}

console.log(indexOfLiteral(undefined), indexOfLiteral(false), indexOfLiteral(true), indexOfLiteral(null), indexOfLiteral(2));

const a = statePair(), b = statePair();
a();
a();
b();
a();
