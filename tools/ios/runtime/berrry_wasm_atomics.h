// berrry_wasm_atomics.h: the WebAssembly threads proposal's 0xFE opcodes for
// wasm3, with single-threaded semantics.
//
// WASIX toolchains (wasix-libc, Wasmer's registry packages) build everything
// with +atomics, so even a single-threaded WASIX program contains atomic
// loads, stores, read-modify-writes and cmpxchg. wasm3 runs one thread per
// module instance, so each atomic op is its plain counterpart: loads/stores
// compile to the ordinary ops, RMW/cmpxchg get small exec ops below,
// memory.atomic.notify wakes nobody (0), memory.atomic.wait returns
// "not-equal" (1) or "timed-out" (2) instead of blocking forever, and
// atomic.fence is a no-op. Shared memories (limits flag 0x02) already parse.
//
// #included by wasm3's source/m3_compile.c just before the op tables; copied
// into the wasm3 checkout by tools/ios/build-command-frameworks.sh.

#define BA_OPERAND(I, K, TYPE)  ((I) == (K) ? (TYPE) _r0 : slot (TYPE))

#define BA_MEMORY(MT, ADDR, OFFSET, PTR)                                \
    u64 PTR##_at = (u64) (u32) (ADDR) + (OFFSET);                       \
    if (M3_UNLIKELY (PTR##_at + sizeof (MT) > _mem->length)) newTrap (m3Err_trapOutOfBoundsMemoryAccess); \
    u8 * PTR = m3MemData (_mem) + PTR##_at;

// Read-modify-write: operand 0 = value, operand 1 = address. K is the operand
// already in _r0 (2 = both in slots). Result: the old value, zero-extended.
#define BA_RMW_OP(NAME, EXPR, T, MT, K)                                 \
d_m3Op (BA_##NAME##_##T##_##MT##_##K)                                   \
{                                                                       \
    T value = BA_OPERAND (0, K, T);                                     \
    u32 address = BA_OPERAND (1, K, u32);                               \
    u32 offset = immediate (u32);                                       \
    BA_MEMORY (MT, address, offset, cell)                               \
    MT old, arg = (MT) value, updated;                                  \
    memcpy (& old, cell, sizeof (old));                                 \
    updated = (MT) (EXPR);                                              \
    memcpy (cell, & updated, sizeof (updated));                         \
    _r0 = (T) old;                                                      \
    nextOp ();                                                          \
}

#define BA_RMW_OPS(NAME, EXPR, T, MT)                                   \
    BA_RMW_OP (NAME, EXPR, T, MT, 0)                                    \
    BA_RMW_OP (NAME, EXPR, T, MT, 1)                                    \
    BA_RMW_OP (NAME, EXPR, T, MT, 2)

#define BA_RMW_WIDTHS(NAME, EXPR)                                       \
    BA_RMW_OPS (NAME, EXPR, i32, u32)                                   \
    BA_RMW_OPS (NAME, EXPR, i64, u64)                                   \
    BA_RMW_OPS (NAME, EXPR, i32, u8)                                    \
    BA_RMW_OPS (NAME, EXPR, i32, u16)                                   \
    BA_RMW_OPS (NAME, EXPR, i64, u8)                                    \
    BA_RMW_OPS (NAME, EXPR, i64, u16)                                   \
    BA_RMW_OPS (NAME, EXPR, i64, u32)

BA_RMW_WIDTHS (Add,  old + arg)
BA_RMW_WIDTHS (Sub,  old - arg)
BA_RMW_WIDTHS (And,  old & arg)
BA_RMW_WIDTHS (Or,   old | arg)
BA_RMW_WIDTHS (Xor,  old ^ arg)
BA_RMW_WIDTHS (Xchg, arg)

// cmpxchg: operand 0 = replacement, 1 = expected, 2 = address (3 = all slots).
#define BA_CMPXCHG_OP(T, MT, K)                                         \
d_m3Op (BA_Cmpxchg_##T##_##MT##_##K)                                    \
{                                                                       \
    T replacement = BA_OPERAND (0, K, T);                               \
    T expected = BA_OPERAND (1, K, T);                                  \
    u32 address = BA_OPERAND (2, K, u32);                               \
    u32 offset = immediate (u32);                                       \
    BA_MEMORY (MT, address, offset, cell)                               \
    MT old;                                                             \
    memcpy (& old, cell, sizeof (old));                                 \
    if (old == (MT) expected) {                                         \
        MT updated = (MT) replacement;                                  \
        memcpy (cell, & updated, sizeof (updated));                     \
    }                                                                   \
    _r0 = (T) old;                                                      \
    nextOp ();                                                          \
}

#define BA_CMPXCHG_OPS(T, MT)                                           \
    BA_CMPXCHG_OP (T, MT, 0) BA_CMPXCHG_OP (T, MT, 1)                   \
    BA_CMPXCHG_OP (T, MT, 2) BA_CMPXCHG_OP (T, MT, 3)

BA_CMPXCHG_OPS (i32, u32)
BA_CMPXCHG_OPS (i64, u64)
BA_CMPXCHG_OPS (i32, u8)
BA_CMPXCHG_OPS (i32, u16)
BA_CMPXCHG_OPS (i64, u8)
BA_CMPXCHG_OPS (i64, u16)
BA_CMPXCHG_OPS (i64, u32)

// memory.atomic.wait32/64: operand 0 = timeout (i64), 1 = expected, 2 = address.
// No other thread can change the value, so a match can only time out.
#define BA_WAIT_OP(T, MT, K)                                            \
d_m3Op (BA_Wait_##T##_##K)                                              \
{                                                                       \
    i64 timeout = BA_OPERAND (0, K, i64);                               \
    T expected = BA_OPERAND (1, K, T);                                  \
    u32 address = BA_OPERAND (2, K, u32);                               \
    u32 offset = immediate (u32);                                       \
    (void) timeout;                                                     \
    BA_MEMORY (MT, address, offset, cell)                               \
    MT current;                                                         \
    memcpy (& current, cell, sizeof (current));                         \
    _r0 = (i32) (current == (MT) expected ? 2 : 1);                     \
    nextOp ();                                                          \
}

BA_WAIT_OP (i32, u32, 0) BA_WAIT_OP (i32, u32, 1) BA_WAIT_OP (i32, u32, 2) BA_WAIT_OP (i32, u32, 3)
BA_WAIT_OP (i64, u64, 0) BA_WAIT_OP (i64, u64, 1) BA_WAIT_OP (i64, u64, 2) BA_WAIT_OP (i64, u64, 3)

// memory.atomic.notify: operand 0 = count, 1 = address. Nobody is waiting.
#define BA_NOTIFY_OP(K)                                                 \
d_m3Op (BA_Notify_##K)                                                  \
{                                                                       \
    u32 count = BA_OPERAND (0, K, u32);                                 \
    u32 address = BA_OPERAND (1, K, u32);                               \
    u32 offset = immediate (u32);                                       \
    (void) count;                                                       \
    BA_MEMORY (u32, address, offset, cell)                              \
    (void) cell;                                                        \
    _r0 = 0;                                                            \
    nextOp ();                                                          \
}

BA_NOTIFY_OP (0) BA_NOTIFY_OP (1) BA_NOTIFY_OP (2)

#define BA_LIST3(PREFIX)  { op_##PREFIX##_0, op_##PREFIX##_1, op_##PREFIX##_2 }
#define BA_RMW_ROW(NAME)  {                                             \
    BA_LIST3 (BA_##NAME##_i32_u32), BA_LIST3 (BA_##NAME##_i64_u64),     \
    BA_LIST3 (BA_##NAME##_i32_u8),  BA_LIST3 (BA_##NAME##_i32_u16),     \
    BA_LIST3 (BA_##NAME##_i64_u8),  BA_LIST3 (BA_##NAME##_i64_u16),     \
    BA_LIST3 (BA_##NAME##_i64_u32) }

static const IM3Operation c_baRmwOps [6][7][3] = {
    BA_RMW_ROW (Add), BA_RMW_ROW (Sub), BA_RMW_ROW (And),
    BA_RMW_ROW (Or),  BA_RMW_ROW (Xor), BA_RMW_ROW (Xchg)
};

#define BA_LIST4(PREFIX)  { op_##PREFIX##_0, op_##PREFIX##_1, op_##PREFIX##_2, op_##PREFIX##_3 }
static const IM3Operation c_baCmpxchgOps [7][4] = {
    BA_LIST4 (BA_Cmpxchg_i32_u32), BA_LIST4 (BA_Cmpxchg_i64_u64),
    BA_LIST4 (BA_Cmpxchg_i32_u8),  BA_LIST4 (BA_Cmpxchg_i32_u16),
    BA_LIST4 (BA_Cmpxchg_i64_u8),  BA_LIST4 (BA_Cmpxchg_i64_u16),
    BA_LIST4 (BA_Cmpxchg_i64_u32)
};
static const IM3Operation c_baWaitOps [2][4] = { BA_LIST4 (BA_Wait_i32), BA_LIST4 (BA_Wait_i64) };
static const IM3Operation c_baNotifyOps [3] = { op_BA_Notify_0, op_BA_Notify_1, op_BA_Notify_2 };

// Pops i_count int operands (top first), at most one of which may sit in the
// register, and emits ops[index of the register operand, or i_count].
static
M3Result  BA_EmitOperands  (IM3Compilation o, const IM3Operation * i_ops, u32 i_count, u8 i_resultType, u32 i_offset)
{
    M3Result result = m3Err_none;
    u16 slots [3] = { c_slotUnused, c_slotUnused, c_slotUnused };

    bool anyInRegister = IsStackTopInRegister (o) or
                         (i_count > 1 and IsStackTopMinus1InRegister (o)) or
                         (i_count > 2 and IsStackTopMinus2InRegister (o));
    if (not anyInRegister)
_       (PreserveRegisterIfOccupied (o, i_resultType));

    u32 opIndex = i_count;
    for (u32 i = 0; i < i_count; ++i)
    {
        if (IsStackTopInRegister (o))
            opIndex = i;
        else
            slots [i] = GetStackTopSlotNumber (o);
_       (Pop (o));
    }

_   (EmitOp (o, i_ops [opIndex]));
    for (u32 i = 0; i < i_count; ++i)
    {
        if (i != opIndex)
            EmitSlotOffset (o, slots [i]);
    }
    EmitConstant32 (o, i_offset);
_   (PushRegister (o, i_resultType));

    _catch: return result;
}

static
M3Result  Compile_BerrryAtomic  (IM3Compilation o, m3opcode_t i_opcode)
{
_try {
    u8 sub;
    if (i_opcode == 0xfe)
_       (Read_u8 (& sub, & o->wasm, o->wasmEnd))
    else
        sub = (u8) (i_opcode & 0xff);

    if (sub == 0x03)            // atomic.fence: one reserved zero byte
    {
        u8 reserved;
_       (Read_u8 (& reserved, & o->wasm, o->wasmEnd));
    }
    else if (sub >= 0x10 and sub <= 0x1d)
    {
        // Atomic loads and stores are the plain ones.
        static const u8 plain [14] = {
            0x28, 0x29, 0x2d, 0x2f, 0x31, 0x33, 0x35,   // i32/i64 loads, 8u/16u/32u
            0x36, 0x37, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e    // i32/i64 stores, 8/16/32
        };
_       (Compile_Load_Store (o, plain [sub - 0x10]));
    }
    else
    {
        u32 alignHint, offset;
_       (ReadLEB_u32 (& alignHint, & o->wasm, o->wasmEnd));
_       (ReadLEB_u32 (& offset, & o->wasm, o->wasmEnd));

        if (sub == 0x00)
_           (BA_EmitOperands (o, c_baNotifyOps, 2, c_m3Type_i32, offset))
        else if (sub == 0x01 or sub == 0x02)
_           (BA_EmitOperands (o, c_baWaitOps [sub - 0x01], 3, c_m3Type_i32, offset))
        else if (sub >= 0x1e and sub <= 0x47)
        {
            u32 kind = (sub - 0x1e) / 7, width = (sub - 0x1e) % 7;
            u8 type = (width == 0 or width == 2 or width == 3) ? c_m3Type_i32 : c_m3Type_i64;
_           (BA_EmitOperands (o, c_baRmwOps [kind][width], 2, type, offset));
        }
        else if (sub >= 0x48 and sub <= 0x4e)
        {
            u32 width = sub - 0x48;
            u8 type = (width == 0 or width == 2 or width == 3) ? c_m3Type_i32 : c_m3Type_i64;
_           (BA_EmitOperands (o, c_baCmpxchgOps [width], 3, type, offset));
        }
        else _throw (m3Err_unknownOpcode);
    }
}
    _catch: return result;
}
// Registered as c_operations[0xfe] (cascaded opcode builds, wasm3's default
// and what the iOS frameworks use).


// Bulk-memory segment ops (0xFC 0x08 memory.init, 0xFC 0x09 data.drop) and
// passive data segments. A -pthread WASIX binary (curl from the Wasmer
// registry, for one) imports a shared memory and fills it from passive
// segments in __wasm_init_memory, guarded by an atomic flag. wasm3 parses
// the segment flags (m3_parse.c) and skips passive ones at instantiation
// (m3_env.c); these ops copy them in on demand. Each command instantiates its
// module afresh, so a segment's dropped state can live on the segment.

d_m3Op (BerrryMemoryInit)
{
    u32 size = (u32) _r0;
    u64 source = slot (u32);
    u64 destination = slot (u32);
    M3DataSegment * segment = immediate (M3DataSegment *);
    u32 available = segment->dropped ? 0 : segment->size;
    if (M3_UNLIKELY (source + size > available or destination + size > _mem->length))
        newTrap (m3Err_trapOutOfBoundsMemoryAccess);
    if (size) memcpy (m3MemData (_mem) + destination, segment->data + source, size);
    nextOp ();
}

d_m3Op (BerrryDataDrop)
{
    M3DataSegment * segment = immediate (M3DataSegment *);
    segment->dropped = true;
    nextOp ();
}

static
M3Result  Compile_BerrryDataSegmentOp  (IM3Compilation o, m3opcode_t i_opcode)
{
_try {
    u32 index;
_   (ReadLEB_u32 (& index, & o->wasm, o->wasmEnd));
    _throwif ("data segment index out of range", index >= o->module->numDataSegments);
    M3DataSegment * segment = & o->module->dataSegments [index];
    if (i_opcode == 0xfc08)
    {
        u32 memoryIndex;
_       (ReadLEB_u32 (& memoryIndex, & o->wasm, o->wasmEnd));
        // Same operand shape as memory.copy: n in _r0, s and d in slots.
_       (CopyStackTopToRegister (o, false));
_       (EmitOp (o, op_BerrryMemoryInit));
_       (PopType (o, c_m3Type_i32));
_       (EmitSlotNumOfStackTopAndPop (o));
_       (EmitSlotNumOfStackTopAndPop (o));
        EmitPointer (o, segment);
    }
    else
    {
_       (EmitOp (o, op_BerrryDataDrop));
        EmitPointer (o, segment);
    }
}
    _catch: return result;
}
