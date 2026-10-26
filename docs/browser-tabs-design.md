# Browser Tabs Design

The Browser uses normal Android WebView, not a captured/offscreen renderer.
Canvas JS owns browser chrome; Java owns live WebView tab instances.

## Main UI

```text
+----------------------------------------------------------+
| <- | https://example.com/search                    | [2] |
+----------------------------------------------------------+
|                                                          |
|                                                          |
|                 active Android WebView                  |
|                                                          |
|     swipe up/down = PgDn/PgUp sized scroll steps         |
|                                                          |
+----------------------------------------------------------+
|  <        >        Current page title or URL             |
+----------------------------------------------------------+
```

Chrome behavior:

```text
top-left  <-     leaves Browser app
url bar          opens text input
top-right [n]    opens tab overview
bottom <         WebView back
bottom >         WebView forward
content swipe    scrolls about half a viewport per swipe
PgUp/PgDn        scrolls about half a viewport per keypress
```

## Tab Overview

```text
+----------------------------------------------------------+
| <-                         Tabs                      +   |
+----------------------------------------------------------+
| |  Current page title                              X     |
| |  https://example.com/...                               |
+----------------------------------------------------------+
|    Second tab title                                X     |
|    https://news.ycombinator.com                          |
+----------------------------------------------------------+
|    New tab                                        X      |
|    about:blank                                           |
+----------------------------------------------------------+
```

Overview behavior:

```text
<-       return to active browser tab
+        create blank tab, switch to it
row      switch to that tab
X        close that tab
```

## Architecture

```text
browser@full/index.js
  draws canvas chrome
  owns mode: browser | tabs
  calls env.web.* and env.web.tabs.*
        |
        v
host_android.c (was jsc_bridge.c)
  exposes env.web:
    load/show/hide/scroll/back/forward
    tabs.create/switch/close/list/active
    setChromeRects/consumeChromeAction
        |
        v
webview.c
  JNI wrapper for com.vibe.os.WebViewBridge
        |
        v
WebViewBridge.java
  ArrayList<Tab>
  activeTabId
  one LimitedWebView per tab
  PopupWindow for active WebView
  transparent PopupWindows for chrome touches over WebView layer
        |
        v
Android WebView
  real page rendering, forms, JS, navigation history
```

## Active Tab Flow

```text
create tab:
  JS env.web.tabs.create(url)
    -> Java allocates Tab{id, LimitedWebView}
    -> returns id

switch tab:
  JS env.web.tabs.switch(id)
    -> Java hides old WebView
    -> activeTabId = id
    -> active WebView popup content becomes selected tab.view

close tab:
  JS env.web.tabs.close(id)
    -> Java destroys that WebView
    -> if active tab closed, previous tab becomes active
    -> if last tab closed, Java creates a blank tab
```

## Touch Layering

The Android WebView is a real popup above the native canvas. When a page is
visible, normal canvas hit zones behind that popup are not reliable. The bridge
therefore creates transparent touch popups for chrome controls that must remain
available while WebView is visible.

```text
top window layer
  transparent chrome touch popups: [tabs] [back] [forward]
  active WebView PopupWindow
  native canvas: drawn browser chrome
bottom window layer
```

Those transparent touch popups only set a pending chrome action. The JS render
loop polls `env.web.consumeChromeAction()` and performs the matching browser
operation.
