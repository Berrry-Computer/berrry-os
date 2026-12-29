'use strict';
// A JS runtime library for the AOT runtime operations (operationAOT<Name> in oven-sh/WebKit
// Source/JavaScriptCore/aot, the `runtime` lines of ir/schema/*.def; signatures in aotops-sigs.json).
// The raiser (raise.mjs) calls `$rt.<Name>(...)` for a CallOperation / CallOperationPreservingRegisters /
// TailCallOperation stub that has no rule of its own (RAISE_RTLIB=0 turns that off).
//
// Written from public sources only: the WebKit C++ bodies of the operations and the ECMAScript spec.
// Arguments are the operation's own parameters after Instance*, in order, as JS values:
//   EncodedJSValue / JSCell*  -> the value (a JSCell* passed as null pointer arrives as 0)
//   integer parameters        -> a number
//   double                    -> a number
//   uint32 `key` / `name`     -> the identifier's text (identifierAt), `binding` -> the global's name
//   `const EncodedJSValue*`   -> an array of the values the count before it names
// Results: EncodedJSValue / JSCell* -> the value; size_t / bool -> a number (1 / 0, -1 for notFound); double -> a number.
//
// The operations here do the whole job of the JS operation. Where the C++ returns 0 / empty for "take the
// slow path" (CodeURIOfAnyValue, Try*, CopyElements of a non-array, ...), the function does the slow path's
// work instead or answers the value the slow path would have produced, so the raised `cbz` to that path is
// never taken. Engine internals (barriers, structure caches, polls, prefetches) are no-ops where nothing in
// JS can observe them; everything else is listed in UNSUPPORTED with the reason.

const isObj = (v) => (typeof v === 'object' && v !== null) || typeof v === 'function';
const cellOrAbsent = (v) => (v === 0 || v === null || v === undefined ? undefined : v);
const bit = (b) => (b ? 1 : 0);
const RESOLVERS = new WeakMap();   // CreatePromise -> its resolve function
const toObject = (v, what) => {
  if (v === null || v === undefined) throw new TypeError(what || `${v} is not an object`);
  return Object(v);
};
const toLength = (v) => {
  const n = Number(v);
  if (!(n > 0)) return 0;
  return Math.min(Math.trunc(n), Number.MAX_SAFE_INTEGER);
};
const toKey = (v) => (typeof v === 'symbol' ? v : '' + v);
const isCallable = (v) => typeof v === 'function';
const isConstructor = (v) => {
  if (typeof v !== 'function') return false;
  try { Reflect.construct(String, [], v); return true; } catch { return false; }
};
const listOf = (arrayLike) => {   // CreateListFromArrayLike
  if (!isObj(arrayLike)) throw new TypeError('second argument to Function.prototype.apply must be an Array-like object');
  const n = toLength(arrayLike.length), out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = arrayLike[i];
  return out;
};
const defineData = (o, k, value) => {
  if (!Reflect.defineProperty(o, k, { value, writable: true, enumerable: true, configurable: true }))
    throw new TypeError(`Attempting to define property on object that is not extensible.`);
};
const utf8Length = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
    else n += 3;
  }
  return n;
};
const isUtf8Name = (e) => e === undefined || /^utf-?8$/i.test(String(e));
const codePointCompare = (a, b) => {   // WTF codePointCompare: by code point, not by UTF-16 unit
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n;) {
    const x = a.codePointAt(i), y = b.codePointAt(i);
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
};
const ERRORS = ['Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'];   // JSC ErrorType order
const ITERATION_KIND = ['keys', 'values', 'entries'];   // JSC IterationKind { Keys, Values, Entries }
const METHOD_KIND = ['', 'get ', 'set '];   // program-records.def enum MethodKind { Method Getter Setter }
const view = (v) => ArrayBuffer.isView(v) && !(v instanceof DataView);

const ops = {
  // ---------------------------------------------------------------- object / property
  GetById: (base, key) => toObject(base, `Cannot read properties of ${base} (reading '${String(key)}')`)[key],
  GetByIdAndCache: (base, key) => ops.GetById(base, key),
  GetByVal: (base, property) => toObject(base, `Cannot read properties of ${base}`)[toKey(property)],
  GetByValAndCache: (base, property) => ops.GetByVal(base, property),
  GetByValOfPlainList: (list, property) => ops.GetByVal(list, property),
  GetByValWithThis: (base, thisValue, property) => Reflect.get(toObject(base), toKey(property), thisValue),
  GetOwnProperty: (object, key) => {
    const o = toObject(object), d = Reflect.getOwnPropertyDescriptor(o, key);
    if (!d) return undefined;
    return 'value' in d ? d.value : d.get ? d.get.call(object) : undefined;
  },
  PutById: (base, key, value) => { toObject(base)[key] = value; },
  PutByIdSloppy: (base, key, value) => { if (base === null || base === undefined) toObject(base); Reflect.set(Object(base), key, value, base); },
  PutByVal: (base, property, value, isStrict) => (isStrict ? ops.PutByValAndCache : ops.PutByValAndCacheSloppy)(base, property, value),
  PutByValAndCache: (base, property, value) => { toObject(base)[toKey(property)] = value; },
  PutByValAndCacheSloppy: (base, property, value) => { if (base === null || base === undefined) toObject(base); Reflect.set(Object(base), toKey(property), value, base); },
  DeleteById: (base, key) => { if (!Reflect.deleteProperty(toObject(base), key)) throw new TypeError(`Unable to delete property.`); return 1; },
  DeleteByIdSloppy: (base, key) => bit(Reflect.deleteProperty(toObject(base), key)),
  DeleteByVal: (base, property) => ops.DeleteById(base, toKey(property)),
  DeleteByValSloppy: (base, property) => ops.DeleteByIdSloppy(base, toKey(property)),
  InByIdAndCache: (base, key) => { if (!isObj(base)) throw new TypeError(`'in' cannot be used on a non-object`); return bit(key in base); },
  InByValAndCache: (base, property) => ops.InByIdAndCache(base, toKey(property)),
  HasOwnByIdAndCache: (base, key) => bit(Object.prototype.hasOwnProperty.call(base, key)),
  HasOwnByValAndCache: (base, property) => bit(Object.prototype.hasOwnProperty.call(base, property)),
  ReflectSet: (target, property, value, receiver) => bit(Reflect.set(target, toKey(property), value, receiver)),
  DefineById: (object, key, value) => { defineData(object, key, value); },
  DefineField: (object, property, value) => { if (!isObj(object)) throw new TypeError('Cannot define a field on a non-object'); defineData(object, toKey(property), value); },
  // DefineAccessors (AOTDefinitionOperations.cpp): key i and function i from the list; bit i of `getters`
  // says getter (else setter), bit i of `enumerable` the attribute; accessors are configurable
  DefineAccessors: (object, count, getters, enumerable, keysAndFunctions) => {
    for (let i = 0; i < count; i++) {
      const key = toKey(keysAndFunctions[2 * i]), fn = keysAndFunctions[2 * i + 1];
      const old = Reflect.getOwnPropertyDescriptor(object, key), d = { enumerable: !!((enumerable >>> i) & 1), configurable: true };
      if ((getters >>> i) & 1) { d.get = fn; if (old && old.set) d.set = old.set; }
      else { d.set = fn; if (old && old.get) d.get = old.get; }
      Object.defineProperty(object, key, d);
    }
  },
  SetFunctionName: (fn, name, methodKind) => {
    let s = typeof name === 'symbol' ? (name.description === undefined ? '' : `[${name.description}]`) : String(name);
    s = (METHOD_KIND[methodKind] || '') + s;
    Object.defineProperty(fn, 'name', { value: s, writable: false, enumerable: false, configurable: true });
  },
  SetLiteralPrototype: (object, prototype) => { if (isObj(prototype) || prototype === null) Object.setPrototypeOf(object, prototype); },
  GetSuperPropertyById: (base, receiver, key) => Reflect.get(toObject(base, `super is ${base}`), key, receiver),
  GetSuperPropertyOfClassById: (classObject, receiver, key) => {
    // baseOfSuper(classObject, HomeObjectKind::ClassPrototype): the [[Prototype]] of the class's prototype
    const base = Object.getPrototypeOf(classObject.prototype);
    return Reflect.get(toObject(base, `super is ${base}`), key, receiver);
  },
  SuperGet: (base, property, receiver) => Reflect.get(toObject(base, `super is ${base}`), toKey(property), receiver),
  SuperSet: (base, property, value, receiver, mode) => {   // mode: program-records.def ECMAMode { Strict Sloppy }
    if (!Reflect.set(toObject(base, `super is ${base}`), toKey(property), value, receiver) && mode === 0) throw new TypeError('Attempted to assign to readonly property.');
  },
  PropertyIsEnumerable: (object, property) => bit(Object.prototype.propertyIsEnumerable.call(object, property)),
  IsPrototypeOf: (prototype, value) => bit(Object.prototype.isPrototypeOf.call(prototype, value)),
  GetOwnPropertyDescriptor: (object, property) => Object.getOwnPropertyDescriptor(object, property),
  ObjectDefineProperty: (object, property, descriptor) => Object.defineProperty(object, property, descriptor),
  ObjectAssignWithoutCode: (target, source) => { Object.assign(target, source); return 1; },
  ObjectAssignWithoutGetters: (target, source) => { Object.assign(target, source); return 1; },
  ObjectCreate: (prototype) => Object.create(cellOrAbsent(prototype) === undefined ? null : prototype),
  ObjectValues: (object) => Object.values(object),
  ObjectEntries: (object) => Object.entries(object),
  NewDictionary: () => ({}),
  // tryCopyTwoObjects: the object `{ ...first, ...second }` builds (CopyDataProperties twice into a new object)
  TryCopyTwoObjects: (first, second) => {
    const o = {};
    for (const src of [first, second]) {
      if (src === null || src === undefined) continue;
      const from = Object(src);
      for (const k of Reflect.ownKeys(from)) {
        const d = Reflect.getOwnPropertyDescriptor(from, k);
        if (d && d.enumerable) defineData(o, k, from[k]);
      }
    }
    return o;
  },
  HasDefaultHasInstance: (constructor) => bit(constructor[Symbol.hasInstance] === Function.prototype[Symbol.hasInstance]),
  DefaultHasInstance: (value, prototype) => {   // OrdinaryHasInstance after the callee's .prototype was read
    if (!isObj(value)) return 0;
    if (!isObj(prototype)) throw new TypeError('instanceof called on an object with an invalid prototype property.');
    for (let p = Object.getPrototypeOf(value); p !== null; p = Object.getPrototypeOf(p)) if (p === prototype) return 1;
    return 0;
  },
  InstanceOfAndCache: (value, constructor) => bit(value instanceof constructor),
  IsConstructor: (value) => bit(isConstructor(value)),
  IsCallable: (cell) => bit(isCallable(cell)),
  CreateThis: (constructor, newTarget) => { const p = newTarget.prototype; return Object.create(isObj(p) ? p : Object.prototype); },

  // getGlobalBinding(instance, binding, true): a missing global is a ReferenceError; the raiser passes `quiet`
  // for a binding read for typeof or through globalThis (its table's flags), which gives undefined instead
  GetGlobalBinding: (name, quiet) => {
    if (!quiet && !(name in globalThis)) throw new ReferenceError(name + ' is not defined');
    return globalThis[name];
  },
  GetGlobalObjectBinding: (name, quiet) => ops.GetGlobalBinding(name, quiet),
  CopyBigIntToHeap: (value) => value,

  // ---------------------------------------------------------------- calls
  Apply: (callee, thisValue, list) => Reflect.apply(callee, thisValue, listOf(list)),
  ConstructWithArray: (callee, newTarget, list) => Reflect.construct(callee, listOf(list), newTarget),
  SuperConstructList: (parent, newTarget, list) => {
    if (!isConstructor(parent)) throw new TypeError('Super constructor is not a constructor');
    return Reflect.construct(parent, listOf(list), newTarget);
  },
  Construct: (callee, newTarget, count, args) => Reflect.construct(callee, args.slice(0, count), newTarget),
  SuperConstruct: (parent, newTarget, count, args) => ops.SuperConstructList(parent, newTarget, args.slice(0, count)),
  NewArgumentList: (arrayLike) => listOf(arrayLike),
  ThrowUnlessCallable: (callee) => { if (!isCallable(callee)) throw new TypeError(`${typeof callee === 'symbol' ? 'Symbol()' : String(callee)} is not a function`); },
  ThrowUnlessForwardedCallCanBeMade: (callee) => ops.ThrowUnlessCallable(callee),

  // ---------------------------------------------------------------- number / math / operators
  ValueAdd: (a, b) => a + b, ValueSub: (a, b) => a - b, ValueMul: (a, b) => a * b, ValueDiv: (a, b) => a / b,
  ValueMod: (a, b) => a % b, ValuePow: (a, b) => a ** b, ValueBitAnd: (a, b) => a & b, ValueBitOr: (a, b) => a | b,
  ValueBitXor: (a, b) => a ^ b, ValueLShift: (a, b) => a << b, ValueRShift: (a, b) => a >> b, ValueURShift: (a, b) => a >>> b,
  ValueNegate: (a) => -a, ValueBitNot: (a) => ~a,
  Increment: (a) => { let x = typeof a === 'bigint' ? a : +a; return ++x; },
  Decrement: (a) => { let x = typeof a === 'bigint' ? a : +a; return --x; },
  ToNumeric: (a) => (typeof a === 'bigint' ? a : +a),
  ToNumber: (a) => +a,
  ToKey: (a) => toKey(a),
  ToString: (a) => '' + a,
  ToBoolean: (a) => bit(a),
  ToObject: (value, message) => toObject(value, typeof message === 'string' && message ? message : undefined),
  ToThis: (value) => (value === null || value === undefined ? globalThis : Object(value)),
  TypeOf: (a) => typeof a,
  CompareLess: (a, b) => bit(a < b), CompareLessEq: (a, b) => bit(a <= b),
  CompareGreater: (a, b) => bit(a > b), CompareGreaterEq: (a, b) => bit(a >= b),
  CompareEq: (a, b) => bit(a == b), CompareStrictEq: (a, b) => bit(a === b),   // eslint-disable-line eqeqeq
  Fmod: (a, b) => a % b,
  Pow: (a, b) => Math.pow(a, b),
  ToInt32: (d) => d | 0,
  ToLength: (v) => toLength(v),
  NumberOfAnyValue: (v) => Number(v),
  StringOfAnyValue: (v) => String(v),
  ParseIntNumber: (n) => parseInt(String(n)),
  NumberToStringWithRadix: (value, radix) => value.toString(radix),
  Int32ToStringWithRadix: (value, radix) => value.toString(radix),
  DoubleToString: (d) => String(d),
  IntToString: (n) => String(n),
  CharToString: (c) => String.fromCharCode(c),
  DateNow: () => Date.now(),
  DateToISOString: (t) => new Date(t).toISOString(),
  MathSin: Math.sin, MathSinh: Math.sinh, MathCos: Math.cos, MathCosh: Math.cosh, MathTan: Math.tan, MathTanh: Math.tanh,
  MathASin: Math.asin, MathASinh: Math.asinh, MathACos: Math.acos, MathACosh: Math.acosh, MathATan: Math.atan, MathATanh: Math.atanh,
  MathLog: Math.log, MathLog10: Math.log10, MathLog2: Math.log2, MathCbrt: Math.cbrt, MathExp: Math.exp, MathExpm1: Math.expm1,
  MathLog1p: Math.log1p, MathATan2: (y, x) => Math.atan2(y, x), MathHypot: (x, y) => Math.hypot(x, y), MathHypot3: (x, y, z) => Math.hypot(x, y, z),
  MathF16Round: (x) => (Math.f16round ? Math.f16round(x) : (() => { throw new TypeError('Math.f16round is not supported here'); })()),

  // ---------------------------------------------------------------- string
  Concat: (l, r) => l + r,
  ConcatThree: (a, b, c) => a + b + c,
  ConcatenateStringsAndInteger: (a, b, n) => a + b + (n | 0),
  ConcatenateInteger: (first, n, last) => (cellOrAbsent(first) ?? '') + (n | 0) + (cellOrAbsent(last) ?? ''),
  ConcatenateIntegersAroundString: (a, s, b) => (a | 0) + s + (b | 0),
  Substring: (s, from, to) => s.slice(from, to),
  CompareStrings: (l, r) => codePointCompare(l, r),
  CompareStringsInPlace: (l, r) => codePointCompare(l, r),
  StringsAreEqual: (a, b) => bit(a === b),
  StringHasAt: (s, other, position) => bit(position >= 0 && s.startsWith(other, position)),
  StringIndexOfFrom: (s, other, position) => s.indexOf(other, position),
  StringLastIndexOf: (s, other, position) => s.lastIndexOf(other, position),
  StringIndexOfCharacter: (s, character, position) => s.indexOf(String.fromCharCode(character), position),
  StringIncludes: (s, other) => s.includes(other),
  StringEndsWith: (s, other) => s.endsWith(other),
  StringLocaleCompare: (s, other) => Math.sign(s.localeCompare(other)),
  StringToLowerCase: (s) => s.toLowerCase(),
  StringToUpperCase: (s) => s.toUpperCase(),
  StringRepeat: (s, count) => s.repeat(count),
  StringPad: (s, length, filler, isAtStart) => (isAtStart ? s.padStart(length, filler) : s.padEnd(length, filler)),
  StringTrim: (s, ends) => (ends === 0 ? s.trimStart() : ends === 1 ? s.trimEnd() : s.trim()),   // TrimmedEnds { Start, End, Both } (canary probe)
  StringCodeUnitAt: (s, index) => s.charCodeAt(index),
  TryResolveRope: () => 1,
  StringReplaceString: (s, search, replacement) => s.replace(search, replacement),
  StringReplaceAllString: (s, search, replacement) => s.replaceAll(search, replacement),
  StringReplaceRegExp: (s, regExp, replacement) => s.replace(regExp, replacement),
  StringReplaceAllRegExp: (s, regExp, replacement) => s.replaceAll(regExp, replacement),
  StringReplaceRegExpString: (s, regExp, replacement) => s.replace(regExp, replacement),
  StringReplaceRegExpWithFunction: (s, regExp, replacement) => s.replace(regExp, replacement),
  StringSplitString: (s, separator, limit) => s.split(separator, limit >>> 0),
  StringSplitWithOwnStorage: (s, separator, limit) => s.split(separator, limit >>> 0),
  StringSplitRegExp: (s, regExp, limit) => s.split(regExp, limit >>> 0),
  StringMatchRegExp: (s, regExp) => s.match(regExp),
  StringSearchRegExp: (s, regExp) => s.search(regExp),
  JSONStringifyPrimitive: (v) => JSON.stringify(v),
  NewStringObject: (s) => Object(s),
  // URICoding { DecodeURI, DecodeURIComponent, EncodeURI, EncodeURIComponent } (the C++ switch order; canary probe)
  CodeURIOfAnyValue: (value, coding) => [decodeURI, decodeURIComponent, encodeURI, encodeURIComponent][coding](value),
  ObjectToStringOfAnyValue: (v) => Object.prototype.toString.call(v),
  SymbolDescription: (sym) => sym.description,
  SymbolToString: (sym) => sym.toString(),
  ByteLengthOfAnyValue: (value, encoding) => {
    if (typeof value === 'string' && isUtf8Name(encoding)) return utf8Length(value);
    if (typeof Buffer !== 'undefined') return Buffer.byteLength(value, encoding);
    if (typeof value === 'string' && /^(latin1|binary|ascii)$/i.test(String(encoding))) return value.length;
    if (typeof value === 'string' && /^(ucs-?2|utf-?16le)$/i.test(String(encoding))) return 2 * value.length;
    if (value && typeof value.byteLength === 'number') return value.byteLength;
    throw new TypeError('byteLength: unsupported encoding here');
  },
  TextOfBytes: (receiver, encoding, start, end) => {
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(receiver)) return receiver.toString(encoding, start, end);
    const b = receiver.subarray(start === undefined ? 0 : start, end === undefined ? receiver.length : end);
    if (/^(latin1|binary|ascii)$/i.test(String(encoding))) return String.fromCharCode.apply(null, b);
    return new TextDecoder().decode(b);
  },

  // ---------------------------------------------------------------- regexp
  RegExpExec: (regExp, s) => regExp.exec(s),
  RegExpTest: (regExp, s) => bit(regExp.test(s)),
  RegExpTestBoxed: (regExp, s) => regExp.test(s),
  RegExpTestOfObject: (regExp, operand) => regExp.test(operand),
  RegExpFlags: (regExp) => regExp.flags,
  RegExpSource: (regExp) => regExp.source,
  StepMatchIterator: (iterator) => { const r = iterator.next(); return r.done ? null : r.value; },

  // ---------------------------------------------------------------- array
  ArrayPush: (a, v) => a.push(v),
  ArrayPushTwo: (a, x, y) => a.push(x, y),
  ArrayPushThree: (a, x, y, z) => a.push(x, y, z),
  ArrayPushFour: (a, x, y, z, w) => a.push(x, y, z, w),
  ArrayUnshift: (a, v) => a.unshift(v),
  ArrayUnshiftGeneric: (a, v) => Array.prototype.unshift.call(a, v),
  ArrayUnshiftTwo: (a, x, y) => a.unshift(x, y),
  ArrayUnshiftThree: (a, x, y, z) => a.unshift(x, y, z),
  ArrayUnshiftFour: (a, x, y, z, w) => a.unshift(x, y, z, w),
  ArraySlice: (a, from, to) => Array.prototype.slice.call(a, from, to),
  ArrayCopy: (a) => Array.prototype.slice.call(a),
  ArraySplice: (a, start, deleteCount, count, items) => a.splice(start, deleteCount, ...(items || []).slice(0, count)),
  ArraySpliceDiscarding: (a, start, deleteCount, count, items) => { a.splice(start, deleteCount, ...(items || []).slice(0, count)); return 1; },
  ArraySpliceGeneric: (a, start, deleteCount) => Array.prototype.splice.call(a, start, deleteCount),
  ArraySpliceItemGeneric: (a, start, deleteCount, item) => Array.prototype.splice.call(a, start, deleteCount, item),
  ArraySpliceTwoItemsGeneric: (a, start, deleteCount, x, y) => Array.prototype.splice.call(a, start, deleteCount, x, y),
  ArrayIndexOfDouble: (a, d) => a.indexOf(d),
  ArrayIndexOfInt32: (a, v) => a.indexOf(v),
  ArrayIndexOfString: (a, s, start) => a.indexOf(s, start),
  ArraySearchOfAnyValue: (receiver, searched, fromIndex, answersIndex) => (answersIndex
    ? Array.prototype.indexOf.call(receiver, searched, fromIndex) : Array.prototype.includes.call(receiver, searched, fromIndex)),
  ArrayJoin: (a, separator) => a.join(separator),
  ArrayJoinOfAnyReceiver: (receiver, separator) => Array.prototype.join.call(receiver, separator),
  ArrayToStringOfAnyReceiver: (receiver) => Array.prototype.toString.call(receiver),
  ArraySortInDefaultOrder: (a) => a.sort(),
  ArrayAtGeneric: (a, position) => Array.prototype.at.call(a, position),
  ArrayConcatGeneric: (a, v) => Array.prototype.concat.call(a, v),
  ArrayPopGeneric: (a) => Array.prototype.pop.call(a),
  ArrayShiftGeneric: (a) => Array.prototype.shift.call(a),
  ArrayOfLengthOrElement: (x) => new Array(x),   // constructArrayWithSizeQuirk
  NewArrayOfGiven: (x) => new Array(x),
  NewArray: (count, values) => values.slice(0, count),
  AppendElements: (array, source) => { for (let i = 0; i < source.length; i++) array.push(source[i]); },
  AppendValuesOfMap: (array, map) => { for (const v of map.values()) array.push(v); },
  AppendHole: (array) => { array.length += 1; return array; },
  SetArrayLength: (array, length) => { array.length = length; },
  SetArrayLengthInSloppyCode: (array, length) => { try { array.length = length; } catch { /* sloppy: a failed set is quiet */ } },
  TruncateNewArray: (array, length) => { array.length = length; return array; },
  ArrayPutAtIndex: (array, value, position) => { array[position] = value; },
  ArrayPutAtIndexInSloppyCode: (array, value, position) => { Reflect.set(array, position, value); },
  ArrayPutNumberAtIndex: (array, value, position) => { array[position] = value; },
  ArrayPutAtNumber: (array, value, position) => { array[position] = value; },
  TypedArrayPut: (v, position, value) => { v[position] = value; },
  TypedArrayLength: (v) => v.length,
  ThrowIfTypedArrayIsDetached: (v) => { if (v.buffer && v.buffer.detached) throw new TypeError('Underlying ArrayBuffer has been detached from the view'); },
  TypedArraySubarrayOfAnyValue: (receiver, begin, end) => receiver.subarray(begin, end),
  TypedArraySetOfAnyValue: (receiver, source, offset) => receiver.set(source, offset),
  // CopyElements / CopyElementsDown / FillElements (AOTArrayOperations.cpp): arrays and views of numbers only, at
  // most the source's length past sourceIndex; the answer is the count done (0: the caller's own loop does it)
  CopyElements: (target, source, ti, si, count) => {
    if (!(Array.isArray(source) || view(source)) || !(Array.isArray(target) || view(target)) || count <= 0) return 0;
    const n = Math.max(0, Math.min(count, source.length - si));
    for (let i = 0; i < n; i++) target[ti + i] = source[si + i];
    return n;
  },
  CopyElementsDown: (target, source, ti, si, count) => {
    if (!(Array.isArray(source) || view(source)) || !(Array.isArray(target) || view(target)) || count <= 0) return 0;
    const n = Math.max(0, Math.min(count, source.length - si));
    for (let i = n - 1; i >= 0; i--) target[ti + i] = source[si + i];
    return n;
  },
  FillElements: (target, value, ti, count) => {
    if (Array.isArray(target)) { for (let i = 0; i < count; i++) target[ti + i] = value; return count; }
    if (!view(target) || typeof value !== 'number' || ti >= target.length) return 0;
    const n = Math.min(count, target.length - ti);
    target.fill(value, ti, ti + n);
    return n;
  },
  SortNumbers: (array, direction) => {
    for (let i = 0; i < array.length; i++) if (typeof array[i] !== 'number' || array[i] !== array[i]) return 0;   // eslint-disable-line no-self-compare
    array.sort(direction < 0 ? (a, b) => b - a : (a, b) => a - b);
    return 1;
  },
  ArraySpeciesCreate: (length, original) => {   // ArraySpeciesCreate (ECMA-262 10.4.2.3)
    if (!Array.isArray(original)) return new Array(length);
    let C = original.constructor;
    if (isObj(C)) { C = C[Symbol.species]; if (C === null) C = undefined; }
    if (C === undefined) return new Array(length);
    if (!isConstructor(C)) throw new TypeError('species is not a constructor');
    return new C(length);
  },
  NewArrayIterator: (array, kind) => array[ITERATION_KIND[kind]](),
  ListOfIterable: (iterable) => [...iterable],
  AppendIterable: (array, iterable) => { for (const v of iterable) array.push(v); },
  ThrowNotIterable: (iterable) => { throw new TypeError(`${typeof iterable === 'symbol' ? 'Symbol()' : String(iterable)} is not iterable`); },
  ThrowIfTooLongForList: (source) => { if (source && source.length > 0xffffffff) throw new RangeError('Invalid array length'); },

  // ---------------------------------------------------------------- map / set
  NewMap: () => new Map(), NewSet: () => new Set(), NewWeakMap: () => new WeakMap(), NewWeakSet: () => new WeakSet(),
  MapGet: (m, k) => m.get(k), MapHas: (m, k) => m.has(k), MapSet: (m, k, v) => m.set(k, v), SetAdd: (s, k) => s.add(k),
  WeakMapSet: (m, k, v) => m.set(k, v), WeakSetAdd: (s, k) => s.add(k),
  MapDelete: (m, k) => m.delete(k), SetDelete: (s, k) => s.delete(k),
  MapClear: (m) => { m.clear(); }, SetClear: (s) => { s.clear(); },
  MapClearGeneric: (m) => Map.prototype.clear.call(m), SetClearGeneric: (s) => Set.prototype.clear.call(s),
  NewMapIterator: (m, kind) => m[ITERATION_KIND[kind]](), NewSetIterator: (s, kind) => s[ITERATION_KIND[kind]](),
  TryNewSetFromIterable: (iterable) => new Set(iterable), NewSetFromIterable: (iterable) => new Set(iterable),
  TryNewMapFromEntries: (iterable) => new Map(iterable), NewMapFromEntries: (iterable) => new Map(iterable),

  // ---------------------------------------------------------------- iterator / async
  // promises (ECMA-262 27.2): CreatePromise keeps the new promise's resolving functions so a later PromiseThen
  // with it as the derived promise (PerformPromiseThen with a result capability) can settle it; a derived
  // promise this library did not make cannot be settled from JS and throws
  CreatePromise: (constructor) => {
    let resolve, reject;
    const C = isConstructor(constructor) ? constructor : Promise;
    const p = new C((a, b) => { resolve = a; reject = b; });
    RESOLVERS.set(p, resolve);
    return p;
  },
  PromiseThen: (promise, onFulfilled, onRejected, derived) => {
    const r = Promise.prototype.then.call(promise, isCallable(onFulfilled) ? onFulfilled : undefined, isCallable(onRejected) ? onRejected : undefined);
    const d = cellOrAbsent(derived);
    if (d === undefined) return r;
    const resolve = RESOLVERS.get(d);
    if (!resolve) throw new TypeError('PromiseThen: a derived promise the runtime library did not create');
    resolve(r);
    return d;
  },

  // CreateAsyncFromSyncIterator (ECMA-262 27.1.6.1): next / return / throw answer promises of the sync steps
  CreateAsyncFromSyncIterator: (iterator, next) => {
    const step = (r) => Promise.resolve(r.value).then((value) => ({ value, done: !!r.done }));
    const call = (m, args) => { try { return step(m.apply(iterator, args)); } catch (e) { return Promise.reject(e); } };
    return {
      next: (...a) => call(next, a.slice(0, 1)),
      return(...a) { const m = iterator.return; return m == null ? Promise.resolve({ value: a[0], done: true }) : call(m, a.slice(0, 1)); },
      throw(...a) { const m = iterator.throw; return m == null ? Promise.reject(a[0]) : call(m, a.slice(0, 1)); },
      [Symbol.asyncIterator]() { return this; },
    };
  },

  // ---------------------------------------------------------------- errors / URI
  NewError: (errorKind, message, options) => new globalThis[ERRORS[errorKind] || 'Error'](message, options),
  NewSuppressedError: (error, suppressed) => (typeof SuppressedError === 'function'
    ? new SuppressedError(error, suppressed) : Object.assign(new Error('An error was suppressed'), { name: 'SuppressedError', error, suppressed })),

  // ---------------------------------------------------------------- engine internals that JS cannot observe
  BarrierSlow: () => {}, RememberElement: () => {}, RememberObjects: () => {}, BarrierAfterKeyedStore: () => {},
  ReserveArrayCapacity: () => {}, GrowFilledArray: () => {}, ReserveTableCapacity: () => {}, ConvertToDoubleStorage: () => {},
  TryFinishBirth: () => {}, ReviewArraySite: () => {}, PollSlow: () => {}, CountExecution: () => {},
  PrepareBoundFunctionAllocation: () => {}, PrepareProxyAllocation: () => {},
  // a structure the runtime declines to remember: the code keeps to its generic path
  RememberStructureOfClass: () => 0,
};

// names whose semantics need a value the library cannot get (raw memory, image tables, frames, enum orders
// not in the public sources yet). Only these and names absent from `ops` are refused.
const UNSUPPORTED = {
  'raw-memory': /^(StackStringBuilder|StringBuilder|String(Find|ReverseFind)|StringUTF8Length|StringToNumber|ParseInt(8|16)|FindCharacters|CharactersEqual|StringImpl|CompareStringImpls|HashStringImpl|NarrowSubject|NarrowCharacters|MoveBytes|Flatten|RegExpMatchFlatProgram|CopyRegExpMatch|ClaimReadGroupRow)/,
  'int64-sentinel': /^(TryConvertToInteger|RoundToIntegerBound|AddToCheckedSum|NewBigInt64)$/,
  'control-flow': /^(Throw|ThrowToHandlerInFunction|ThrowAfterCleanup|AddressOfThrow|Catch|CatchException|CatchValueAndException|ThrowAtSite|ThrowStackOverflowError|Stop|Poll|Check|Enter|SaveFrame|Await|Resume|Take|SettleAwaited|NewHeapFrame|NewGenerator|NewAsyncGenerator)/,
  'module-table': /Module|Require|Import|Mock|Namespace|Linked|LoaderFunctions|ReExport|LiveBinding|OriginalArgument|KeepsOriginalNames|HasNameInMock|ResumeLoad|StopLoading/,
  'image-table': /^(StringConstant|KeyConstant|BuiltinCell|MethodCalledBoxed|FunctionOfBuiltinAsBuilt|FillBuiltinValue|FillWatchedBuiltinValue|BigIntConstant|SingletonClosure|NewTemplateObject|LinkTimeConstant|NewFromData|NewSetFromData|NewMapFromData|NewClass|NewClassToken|NewRegExpLiteral|SharedRegExpLiteral|RegExpMatchLiteral|CopyByteLiteral|NativeBinding|StringEqualsLiteral|String(Last)?IndexOfLiteral|FormatWithPattern|NewFormatterWithPattern|DirectEval)/,
  'layout-internal': /^(Allocate|GetHeaderOfAllocation|ReadField|StoreField|CreateField|AddPropertyBySlot|DidCreateField|EnsureExtension|Own(Named)?PropertyAddress|OwnValue|FillSite|ReadRunningNoCode|(Read|Has|Getter|Setter)BeforeLoop|MovedStaticField|GetFieldOutsideSlot|MaterializeDeferredClosure|HasExtraProperty|AreHeldFieldsFilled|AreStoresPassedAbove|BeginMemberGuards|SetConstructPrototype|NewArrayWithHoles|SortKeyArray|NewArray(At|WithLengthAt)ReviewedSite|PrefetchElements|RefreshViewMirror|DigestForEffectsNet|CollectionsForEffectsNet|PoisonCell|ValueHasType|NewClosureSlow|MoveClosureToHeap|NewGetterSetter|CallGetterOfSlot|CallSetterOfSlot|ShiftArrayStart|StringSwitchCase)/,
};

function $status(name) {
  if (Object.prototype.hasOwnProperty.call(ops, name)) return 'supported';
  for (const [why, re] of Object.entries(UNSUPPORTED)) if (re.test(name)) return 'unsupported:' + why;
  return 'unsupported:not-written';
}

module.exports = Object.assign(Object.create(null), ops, { $status });
