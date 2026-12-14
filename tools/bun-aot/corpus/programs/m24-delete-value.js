"use strict";

const values = 'two,three,four'.split(',');
const removed = delete values[1];
console.log(removed, values.length, values.join('/'));
