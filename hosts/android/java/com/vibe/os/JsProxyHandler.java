package com.vibe.os;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;

/**
 * Bridges a Java interface (or abstract-class shim) implementation through
 * to a JS callback. Construction is sync from native; invocations are queued
 * to the JS thread via nativeOnProxyInvoke (called from whatever thread the
 * Java caller is on — camera, Bluetooth, sensor, etc.).
 *
 * Returns immediately with a default value for the declared return type, so
 * the calling thread is not blocked on JS. Fire-and-forget only — see the
 * "Known limits" section of docs/jni-bridge-extensions.md.
 *
 * Object methods (hashCode/equals/toString) are handled here without going
 * out to JS, so Proxy.toString() etc. don't spin up callbacks.
 */
public class JsProxyHandler implements InvocationHandler {
    private final long id;

    public JsProxyHandler(long id) { this.id = id; }

    /** Native: enqueues {id, method, args} for jni_bridge_pump on the JS thread. */
    public static native void nativeOnProxyInvoke(long id, String method, Object[] args);

    @Override
    public Object invoke(Object proxy, Method method, Object[] args) {
        String name = method.getName();
        int argc = (args == null) ? 0 : args.length;
        if (argc == 0) {
            if ("hashCode".equals(name)) return System.identityHashCode(proxy);
            if ("toString".equals(name)) return "JsProxy@" + id;
        } else if (argc == 1 && "equals".equals(name)) {
            return proxy == args[0];
        }
        nativeOnProxyInvoke(id, name, args);
        return defaultReturn(method.getReturnType());
    }

    /** Abstract-class shims call this directly. */
    public void dispatch(String method, Object... args) {
        nativeOnProxyInvoke(id, method, args);
    }

    private static Object defaultReturn(Class<?> rt) {
        if (rt == void.class || !rt.isPrimitive()) return null;
        if (rt == boolean.class) return Boolean.FALSE;
        if (rt == int.class) return Integer.valueOf(0);
        if (rt == long.class) return Long.valueOf(0L);
        if (rt == short.class) return Short.valueOf((short) 0);
        if (rt == byte.class) return Byte.valueOf((byte) 0);
        if (rt == char.class) return Character.valueOf('\0');
        if (rt == float.class) return Float.valueOf(0f);
        if (rt == double.class) return Double.valueOf(0d);
        return null;
    }
}
