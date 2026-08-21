package com.berrry.os.booklet;

import com.amazon.kindle.booklet.AbstractBooklet;
import com.amazon.kindle.booklet.BookletContext;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
import java.net.URI;
import java.util.Date;

public class BerrryBooklet extends AbstractBooklet {
    private static final long serialVersionUID = 1L;
    private static final String ROOT = "/mnt/us/extensions/berrry-os";
    private static final String CONTROL = ROOT + "/bin/berrry-os-control.sh";
    private static final String LOG = ROOT + "/reports/berrry-booklet.log";
    private static final String TARGET_FILE = ROOT + "/state/booklet-target.txt";
    private static final String SU = "/var/local/mkk/su";
    private static final String ASH = "/bin/ash";
    private static final String SH = "/bin/sh";

    private String target = "home";
    private boolean started;
    private String startedTarget;

    public BerrryBooklet() {
        log("construct");
    }

    public void a(BookletContext context) {
        super.a(context);
        target = targetFromFile();
        log("load context=" + safeName() + " target=" + target);
        startTarget("load");
    }

    public void b(URI uri) {
        super.b(uri);
        target = targetFromUri(uri);
        log("start uri=" + uri + " target=" + target);
        startTarget("start");
    }

    public void stop() {
        log("stop");
        runQuiet("kill");
        super.stop();
    }

    public void destroy() {
        log("destroy");
        runQuiet("kill");
        super.destroy();
    }

    private synchronized void startTarget(String reason) {
        if (started && target.equals(startedTarget)) {
            log("skip duplicate launch reason=" + reason + " target=" + target);
            return;
        }
        started = true;
        startedTarget = target;
        log("launch reason=" + reason + " target=" + target);
        runAsync("restart", target);
    }

    private String targetFromUri(URI uri) {
        String value = queryParam(uri, "target");
        if (isTarget(value)) {
            return value;
        }
        String raw = uri == null ? "" : uri.toString();
        int slash = raw.lastIndexOf('/');
        if (slash >= 0 && slash + 1 < raw.length()) {
            value = raw.substring(slash + 1);
            int q = value.indexOf('?');
            if (q >= 0) {
                value = value.substring(0, q);
            }
            if (isTarget(value)) {
                return value;
            }
        }
        return "home";
    }

    private String targetFromFile() {
        BufferedReader reader = null;
        try {
            reader = new BufferedReader(new FileReader(TARGET_FILE));
            String value = reader.readLine();
            if (isTarget(value)) {
                return value;
            }
        } catch (IOException ignored) {
        } finally {
            if (reader != null) {
                try {
                    reader.close();
                } catch (IOException ignored) {
                }
            }
        }
        return target;
    }

    private String queryParam(URI uri, String name) {
        if (uri == null || uri.getQuery() == null) {
            return "";
        }
        String[] parts = uri.getQuery().split("&");
        for (int i = 0; i < parts.length; i++) {
            int eq = parts[i].indexOf('=');
            if (eq > 0 && name.equals(parts[i].substring(0, eq))) {
                return parts[i].substring(eq + 1);
            }
        }
        return "";
    }

    private boolean isTarget(String value) {
        return "home".equals(value)
            || "notes".equals(value)
            || "clock-app".equals(value)
            || "stopwatch".equals(value)
            || "files".equals(value)
            || "terminal".equals(value)
            || "codex".equals(value)
            || "claude".equals(value)
            || "fx".equals(value)
            || "clock".equals(value)
            || "date".equals(value);
    }

    private void runAsync(final String action, final String arg) {
        new Thread(new Runnable() {
            public void run() {
                runControl(action, arg);
            }
        }, "BerrryBooklet-" + action).start();
    }

    private void runQuiet(String action) {
        try {
            runControl(action, null);
        } catch (Throwable t) {
            log("runQuiet failed " + throwable(t));
        }
    }

    private void runControl(String action, String arg) {
        File launcher = null;
        try {
            launcher = createLauncherScript(action, arg);
            String[] command;
            if (new File(SU).exists()) {
                command = new String[] { SU, "-s", ASH, "-c", launcher.getAbsolutePath() };
            } else {
                command = new String[] { SH, launcher.getAbsolutePath() };
            }
            log("exec " + join(command));
            Process process = Runtime.getRuntime().exec(command, null, new File(ROOT));
            Thread stdout = drainAsync(process.getInputStream());
            Thread stderr = drainAsync(process.getErrorStream());
            int rc = process.waitFor();
            stdout.join(1000);
            stderr.join(1000);
            log("exit rc=" + rc + " action=" + action);
        } catch (Throwable t) {
            log("runControl failed " + throwable(t));
        } finally {
            if (launcher != null) {
                launcher.delete();
            }
        }
    }

    private File createLauncherScript(String action, String arg) throws IOException, InterruptedException {
        File tmpDir = new File("/tmp");
        if (!tmpDir.isDirectory()) {
            tmpDir = new File("/var/tmp");
        }
        File script = File.createTempFile("berrry-booklet-", ".sh", tmpDir);
        PrintWriter writer = null;
        try {
            writer = new PrintWriter(new FileOutputStream(script));
            writer.println("#!/bin/ash");
            writer.println("cd '" + ROOT + "' || exit 1");
            writer.print("{ ");
            if (arg == null || arg.length() == 0) {
                writer.print("/bin/sh '" + CONTROL + "' " + action);
            } else {
                writer.print("/bin/sh '" + CONTROL + "' " + action + " " + arg);
            }
            writer.println("; } >> '" + LOG + "' 2>&1");
        } finally {
            if (writer != null) {
                writer.close();
            }
        }
        Runtime.getRuntime().exec(new String[] { "/bin/chmod", "+x", script.getAbsolutePath() }).waitFor();
        return script;
    }

    private Thread drainAsync(final InputStream stream) {
        Thread thread = new Thread(new Runnable() {
            public void run() {
                try {
                    byte[] buffer = new byte[256];
                    while (stream.read(buffer) >= 0) {
                    }
                } catch (IOException ignored) {
                } finally {
                    try {
                        stream.close();
                    } catch (IOException ignored) {
                    }
                }
            }
        }, "BerrryBooklet-drain");
        thread.start();
        return thread;
    }

    private String safeName() {
        try {
            return getName();
        } catch (Throwable t) {
            return "(unknown)";
        }
    }

    private String join(String[] command) {
        StringBuffer buffer = new StringBuffer();
        for (int i = 0; i < command.length; i++) {
            if (i > 0) {
                buffer.append(' ');
            }
            buffer.append(command[i]);
        }
        return buffer.toString();
    }

    private String throwable(Throwable t) {
        return t.getClass().getName() + ": " + t.getMessage();
    }

    private static synchronized void log(String msg) {
        PrintWriter writer = null;
        try {
            File file = new File(LOG);
            File parent = file.getParentFile();
            if (parent != null) {
                parent.mkdirs();
            }
            writer = new PrintWriter(new FileOutputStream(file, true));
            writer.println(new Date().toString() + " " + msg);
        } catch (IOException ignored) {
        } finally {
            if (writer != null) {
                writer.close();
            }
        }
    }
}
