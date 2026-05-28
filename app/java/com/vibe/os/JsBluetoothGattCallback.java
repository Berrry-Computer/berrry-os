package com.vibe.os;

import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;

/** Routes BluetoothGattCallback (abstract class) into JS. */
public class JsBluetoothGattCallback extends BluetoothGattCallback {
    private final JsProxyHandler h;
    public JsBluetoothGattCallback(JsProxyHandler h) { this.h = h; }

    @Override
    public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
        h.dispatch("onConnectionStateChange", g, status, newState);
    }
    @Override
    public void onServicesDiscovered(BluetoothGatt g, int status) {
        h.dispatch("onServicesDiscovered", g, status);
    }
    @Override
    public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic c, int status) {
        h.dispatch("onCharacteristicRead", g, c, status);
    }
    @Override
    public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) {
        h.dispatch("onCharacteristicWrite", g, c, status);
    }
    @Override
    public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
        h.dispatch("onCharacteristicChanged", g, c);
    }
    @Override
    public void onDescriptorRead(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
        h.dispatch("onDescriptorRead", g, d, status);
    }
    @Override
    public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
        h.dispatch("onDescriptorWrite", g, d, status);
    }
    @Override
    public void onMtuChanged(BluetoothGatt g, int mtu, int status) {
        h.dispatch("onMtuChanged", g, mtu, status);
    }
    @Override
    public void onReadRemoteRssi(BluetoothGatt g, int rssi, int status) {
        h.dispatch("onReadRemoteRssi", g, rssi, status);
    }
}
