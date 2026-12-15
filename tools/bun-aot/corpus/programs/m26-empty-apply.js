"use strict";

function emptyArguments() {
  return arguments;
}

function initialize(first) {
  this.first = first;
  this.count = arguments.length;
}

const receiver = {};
initialize.apply(receiver, emptyArguments());
console.log(receiver.count, receiver.first);
initialize.apply(receiver, ["value"]);
console.log(receiver.count, receiver.first);
