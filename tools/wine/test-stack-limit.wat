;; Unbounded-recursion module for tools/wine/test-stack-limit.sh: native stack
;; overflow under -DWASM_RT_STACK_LIMIT_CHECK=1 (wabt-stack-limit.patch) must
;; be a wasm trap (WASM_RT_TRAP_EXHAUSTION), not a crash.
(module
  (import "env" "park" (func $park (param i32)))
  (type $t (func (param i32) (result i32)))
  (memory (export "mem") 1 1)
  (table 1 funcref)
  (elem (i32.const 0) $rec_ind)
  (global $depth (mut i32) (i32.const 0))
  (global $max (mut i32) (i32.const 0))

  (func $enter
    (global.set $depth (i32.add (global.get $depth) (i32.const 1)))
    (if (i32.gt_u (global.get $depth) (global.get $max))
      (then (global.set $max (global.get $depth))))
    (i32.store (i32.and (i32.shl (global.get $depth) (i32.const 2)) (i32.const 0xfffc))
               (global.get $depth)))

  ;; n < 0: unbounded. The work after the call keeps clang from turning the
  ;; recursion into a loop.
  (func $rec (param $n i32) (result i32)
    (local $r i32)
    (call $enter)
    (if (i32.eqz (local.get $n))
      (then (global.set $depth (i32.sub (global.get $depth) (i32.const 1)))
            (return (i32.const 0))))
    (local.set $r (i32.add (call $rec (i32.sub (local.get $n) (i32.const 1))) (i32.const 1)))
    (global.set $depth (i32.sub (global.get $depth) (i32.const 1)))
    (local.get $r))

  ;; the same through call_indirect
  (func $rec_ind (param $n i32) (result i32)
    (local $r i32)
    (call $enter)
    (if (i32.eqz (local.get $n))
      (then (global.set $depth (i32.sub (global.get $depth) (i32.const 1)))
            (return (i32.const 0))))
    (local.set $r (i32.add (call_indirect (type $t) (i32.sub (local.get $n) (i32.const 1)) (i32.const 0))
                           (i32.const 1)))
    (global.set $depth (i32.sub (global.get $depth) (i32.const 1)))
    (local.get $r))

  (func (export "rec") (param i32) (result i32) (call $rec (local.get 0)))
  (func (export "rec_ind") (param i32) (result i32)
    (call_indirect (type $t) (local.get 0) (i32.const 0)))
  ;; block in the host (another thread may enter this instance meanwhile),
  ;; then recurse
  (func (export "park_then_rec") (param i32) (result i32)
    (call $park (i32.const 0))
    (call $rec (local.get 0)))
  (func (export "max_depth") (result i32) (global.get $max))
  (func (export "reset")
    (global.set $depth (i32.const 0))
    (global.set $max (i32.const 0))))
