// an async function's result: a plain value, a promise, and a thenable object (adopted, then() called)
async function plain(n) { return n * 2; }
async function viaPromise(n) { return Promise.resolve(n + 1); }
async function viaThenable(n) { return { then(res) { res('thenable ' + n); } }; }
async function maybe(n) { if (n > 2) return null; return n; }
(async () => {
  console.log(await plain(21), await viaPromise(41), await viaThenable(7));
  console.log(await maybe(1), await maybe(5), typeof (await maybe(9)));
})();
