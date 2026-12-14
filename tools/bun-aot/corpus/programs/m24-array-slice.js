function copy(array) {
  return array.slice();
}

const input = 'two,three,four'.split(',');
const output = copy(input);
input.push('seven');
console.log(output.join('/'), input.length, copy(Array(0)).length, output !== input);
