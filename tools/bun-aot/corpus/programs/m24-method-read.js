function take(receiver, argument) {
  return receiver.slice(argument());
}

const calls = [];
const receiver = {
  label: "object",
  get slice() {
    calls.push("get");
    return function (index) {
      calls.push(this.label);
      return index + 10;
    };
  }
};

const text = take("abcdef", () => 2);
const number = take(receiver, () => {
  calls.push("argument");
  return 3;
});
console.log(text, number, calls.join(","));
