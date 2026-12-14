function makeCache() {
  return { entries: new Map() };
}

function remember(cache, key, value) {
  const entries = cache.entries;
  if (entries.size >= 2) entries.clear();
  entries.set(key, value);
  return entries.size;
}

const first = makeCache();
const second = makeCache();
console.log(remember(first, "a", 1), remember(first, "b", 2), remember(first, "c", 3),
  first.entries.has("a"), first.entries.get("c"), second.entries.size);
