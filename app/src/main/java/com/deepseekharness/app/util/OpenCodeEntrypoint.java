package com.deepseekharness.app.util;

/**
 * The pinned OpenCode layout installed by the signed runtime overlay.
 *
 * <p>The binary is deliberately outside {@code /usr/local/bin}: that directory is the DSH symlink
 * namespace checked by cold-split extraction. Keeping the engine in its own share directory lets
 * the same APK carry DSH for recovery/trial while the live web engine is OpenCode.
 */
public final class OpenCodeEntrypoint {
  private OpenCodeEntrypoint() {}

  public static final String HOME = "/usr/local/share/dsha-opencode";
  public static final String BINARY = HOME + "/opencode";
  public static final String PROXY = HOME + "/proxy.cjs";
  public static final String MCP_SERVER = HOME + "/dsha-mcp.cjs";
  public static final String WORKDIR = "/root";

  /** Node + proxy invocation up to (but excluding) {@code --port}. */
  public static String exec() {
    return "/usr/local/bin/node "
        + PROXY
        + " --opencode "
        + BINARY
        + " --cwd "
        + WORKDIR
        + " --mcp-server "
        + MCP_SERVER;
  }
}
