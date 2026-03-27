package com.vibe.os;

/**
 * Separate Service for WPE NetworkProcess.
 * Runs in android:process=":wpe1" (different from WebProcess in :wpe0).
 * Same logic as WPEProcessService — just a distinct class for manifest binding.
 */
public class WPENetworkService extends WPEProcessService {
}
