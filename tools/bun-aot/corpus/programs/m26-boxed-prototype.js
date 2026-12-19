function makeInstaller(label) {
  let target;
  return [
    (object, prototype) => {
      target = object;
      return Object.setPrototypeOf(object, prototype);
    },
    () => label + ":" + target.value,
  ];
}

const [install, read] = makeInstaller("value");
const object = {};
console.log(install(object, { value: 42 }).value, read());
console.log(install(object, null).value, read());
