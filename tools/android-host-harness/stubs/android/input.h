/* The constants and getters host_android.c and input.c use, with the NDK's
 * values. The keycode enum is the NDK's own header (NDK_KEYCODES_H). */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <android/keycodes.h>

typedef struct AInputEvent AInputEvent;

enum { AINPUT_EVENT_TYPE_KEY = 1, AINPUT_EVENT_TYPE_MOTION = 2 };
enum { AKEY_EVENT_ACTION_DOWN = 0, AKEY_EVENT_ACTION_UP = 1, AKEY_EVENT_ACTION_MULTIPLE = 2 };
enum {
    AMOTION_EVENT_ACTION_MASK = 0xff,
    AMOTION_EVENT_ACTION_DOWN = 0,
    AMOTION_EVENT_ACTION_UP = 1,
    AMOTION_EVENT_ACTION_MOVE = 2,
    AMOTION_EVENT_ACTION_CANCEL = 3,
    AMOTION_EVENT_ACTION_POINTER_DOWN = 5,
    AMOTION_EVENT_ACTION_POINTER_UP = 6,
    AMOTION_EVENT_ACTION_HOVER_MOVE = 7,
    AMOTION_EVENT_ACTION_HOVER_ENTER = 9,
    AMOTION_EVENT_ACTION_HOVER_EXIT = 10,
    AMOTION_EVENT_ACTION_POINTER_INDEX_MASK = 0xff00,
    AMOTION_EVENT_ACTION_POINTER_INDEX_SHIFT = 8,
};
enum {
    AMETA_NONE = 0,
    AMETA_ALT_ON = 0x02,
    AMETA_ALT_LEFT_ON = 0x10,
    AMETA_ALT_RIGHT_ON = 0x20,
    AMETA_SHIFT_ON = 0x01,
    AMETA_SHIFT_LEFT_ON = 0x40,
    AMETA_SHIFT_RIGHT_ON = 0x80,
    AMETA_SYM_ON = 0x04,
    AMETA_FUNCTION_ON = 0x08,
    AMETA_CTRL_ON = 0x1000,
    AMETA_CTRL_LEFT_ON = 0x2000,
    AMETA_CTRL_RIGHT_ON = 0x4000,
    AMETA_META_ON = 0x10000,
    AMETA_META_LEFT_ON = 0x20000,
    AMETA_META_RIGHT_ON = 0x40000,
    AMETA_CAPS_LOCK_ON = 0x100000,
    AMETA_NUM_LOCK_ON = 0x200000,
    AMETA_SCROLL_LOCK_ON = 0x400000,
};

int32_t AInputEvent_getType(const AInputEvent *event);
int32_t AKeyEvent_getAction(const AInputEvent *event);
int32_t AKeyEvent_getKeyCode(const AInputEvent *event);
int32_t AKeyEvent_getScanCode(const AInputEvent *event);
int32_t AKeyEvent_getMetaState(const AInputEvent *event);
int32_t AKeyEvent_getRepeatCount(const AInputEvent *event);
int32_t AMotionEvent_getAction(const AInputEvent *event);
int64_t AMotionEvent_getEventTime(const AInputEvent *event);
int64_t AKeyEvent_getEventTime(const AInputEvent *event);
size_t AMotionEvent_getPointerCount(const AInputEvent *event);
int32_t AMotionEvent_getPointerId(const AInputEvent *event, size_t pointer_index);
float AMotionEvent_getX(const AInputEvent *event, size_t pointer_index);
float AMotionEvent_getY(const AInputEvent *event, size_t pointer_index);
