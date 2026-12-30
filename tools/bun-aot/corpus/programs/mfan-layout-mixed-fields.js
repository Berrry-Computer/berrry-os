// Public and private fields can share an allocation and its paired stores.
class Reading {
  #notes;
  constructor(sequence) {
    this.sequence = sequence;
    this.#notes = new Map();
  }
  static ownsNotes(value) {
    return #notes in value;
  }
}

const first = new Reading(17);
const second = new Reading(23);
first.sequence = 29;
console.log(Object.keys(first).join(","), first.sequence, second.sequence, Reading.ownsNotes(first), Reading.ownsNotes({ sequence: 29 }));
