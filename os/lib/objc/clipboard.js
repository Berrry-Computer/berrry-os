// objc/clipboard.js -- env.clipboard over env.objc: a JS port of the
// clipboard.get/clipboard.set lines in hosts/ios/NativeServices.m, same API
// and results.
//
//   var CB = require('objc/clipboard').get(env)   null without env.objc
//   CB.get()          the pasteboard text, '' when none
//   CB.set(text)      replace it (a non-string sets '') -> true
//   CB.hasStrings()   text is there, without reading it (no paste prompt)
//   CB.changeCount()  bumps on every pasteboard change
//
// UIPasteboard is UIKit: every call goes through main(). get() on text another
// app copied raises the system "Allow Paste" prompt, as env.clipboard.get does.

var Objc = require('_objc');

function create(env) {
  if (!Objc.available(env)) return null;
  var pb = env.objc.cls('UIPasteboard').main('generalPasteboard');
  return {
    get: function () { var s = pb.main('string'); return s == null ? '' : s; },
    set: function (text) { pb.main('setString:', typeof text === 'string' ? text : ''); return true; },
    hasStrings: function () { return pb.main('hasStrings'); },
    changeCount: function () { return pb.main('changeCount'); }
  };
}

var inst = null;
function get(env) { return inst || (inst = create(env)); }

module.exports = { available: Objc.available, create: create, get: get };
