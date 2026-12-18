using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

internal static class Program {
  [DllImport("user32.dll")]
  private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumProc callback, IntPtr param);
  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")]
  private static extern uint GetDpiForWindow(IntPtr hwnd);
  private delegate bool EnumProc(IntPtr window, IntPtr param);

  private static readonly object OutputLock = new object();

  private static void Emit(string json) {
    lock (OutputLock) {
      Console.WriteLine(json);
      Console.Out.Flush();
    }
  }

  [STAThread]
  private static void Main(string[] args) {
    Console.OutputEncoding = Encoding.UTF8;
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    if (args.Length > 0 && args[0] == "--worker") {
      // Rune does not reliably deliver UIA property-change events to a console client, and its JS
      // timers can be delayed during layout animation. Keep UIA on this STA thread and autonomously
      // sample cached rectangles at 30ms; stdin is read on a background thread only to queue requests.
      WorkerTarget target = new WorkerTarget();
      ConcurrentQueue<string> requests = new ConcurrentQueue<string>();
      bool running = true;
      double latestHintWinW = 0.0;
      string lastBounds = null;
      DateTime nextBounds = DateTime.UtcNow;
      DateTime nextLocate = DateTime.UtcNow;

      Thread input = new Thread(() => {
        try {
          while (running) {
            string line = Console.ReadLine();
            if (line == null) {
              running = false;
              break;
            }
            requests.Enqueue(line);
            if (line.Trim() == "exit") break;
          }
        } catch {
          running = false;
        }
      });
      input.IsBackground = true;
      input.Start();

      while (running) {
        string line;
        while (requests.TryDequeue(out line)) {
          string trimmed = line.Trim();
          if (trimmed == "exit") {
            running = false;
            break;
          }
          if (trimmed.Length == 0) continue;
          string[] parts = trimmed.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
          string id = parts[0];
          double hintWinW = 0.0;
          if (parts.Length > 1) {
            double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out hintWinW);
          }
          latestHintWinW = hintWinW;
          try {
            EnsureWorkerTarget(target);
            Emit("{\"id\":" + id + "," + WorkerSnapshot(target, hintWinW).Substring(1));
          } catch (Exception error) {
            Emit("{\"id\":" + id + ",\"error\":" + Quote(error.Message) + "}");
          }
        }
        if (!running) break;

        DateTime now = DateTime.UtcNow;
        if (target.Header == null && now >= nextLocate) {
          try { EnsureWorkerTarget(target); } catch { }
          nextLocate = now.AddSeconds(1.0);
        } else if (target.Header != null) {
          try { EnsureWorkerTarget(target); } catch { }
        }
        if (now >= nextBounds) {
          nextBounds = now.AddMilliseconds(30.0);
          if (target.Header != null) {
            try {
              string snapshot = WorkerSnapshot(target, latestHintWinW);
              if (snapshot != lastBounds) {
                lastBounds = snapshot;
                Emit("{\"event\":\"bounds\"," + snapshot.Substring(1));
              }
            } catch { /* transient invisible/remounted panel; retry next frame */ }
          }
        }
        Thread.Sleep(5);
      }
      return;
    }
    try {
      double hintWinW = 0.0;
      if (args.Length > 0) double.TryParse(args[0], NumberStyles.Float, CultureInfo.InvariantCulture, out hintWinW);
      Console.WriteLine(Snapshot(hintWinW));
    } catch (Exception error) {
      Console.WriteLine("{\"error\":" + Quote(error.Message) + "}");
    }
  }

  private sealed class WorkerTarget {
    public AutomationElement Root;
    public AutomationElement Header;
    public AutomationElement Panel;
    public AutomationElement Sidebar;
    public AutomationElement ScaleProbe;
  }

  private static bool WorkerTargetUsable(WorkerTarget target) {
    if (target.Root == null || target.Header == null) return false;
    try {
      var rootRect = target.Root.Current.BoundingRectangle;
      var headerRect = target.Header.Current.BoundingRectangle;
      return rootRect.Width > 100.0 && rootRect.Height > 100.0
        && !target.Header.Current.IsOffscreen && headerRect.Width > 100.0;
    } catch {
      return false;
    }
  }

  private static void EnsureWorkerTarget(WorkerTarget target) {
    // Fast path: two direct property reads, with no descendant-tree enumeration. Review animations
    // therefore remain cheap enough to track at the native 30ms sampling cadence.
    if (WorkerTargetUsable(target)) return;

    target.Root = null;
    target.Header = null;
    target.Panel = null;
    target.Sidebar = null;
    target.ScaleProbe = null;

    AutomationElement root = null;
    AutomationElement header = LocateConversationHeader(out root);
    if (root == null || header == null) return;

    // Descendant lookup happens only when the accessible header is first found or replaced.
    target.Root = root;
    target.Header = header;
    target.Panel = Find(root, "panel-body") ?? Find(root, "panel");
    target.Sidebar = Find(root, "sidebar");
    target.ScaleProbe = Find(root, "prompt-nav-scale") ?? Find(root, "polish-scale");
  }

  private static AutomationElement LocateConversationHeader(out AutomationElement selectedRoot) {
    selectedRoot = null;
    Process[] processes = Process.GetProcessesByName("opencode-desktop");
    foreach (Process proc in processes) {
      foreach (IntPtr handle in Windows((uint)proc.Id, proc)) {
        try {
          AutomationElement root = AutomationElement.FromHandle(handle);
          if (root == null) continue;
          AutomationElement header = Find(root, "session-header");
          if (header != null && !header.Current.IsOffscreen && header.Current.BoundingRectangle.Width > 100.0) {
            selectedRoot = root;
            return header;
          }
        } catch { }
      }
    }
    return null;
  }

  private static string WorkerSnapshot(WorkerTarget target, double hintWinW) {
    if (target.Root == null || target.Header == null) return Snapshot(hintWinW);
    try {
      return SnapshotElements(target.Root, target.ScaleProbe, target.Header, target.Panel, target.Sidebar, hintWinW);
    } catch {
      // A panel/session remount can invalidate any cached AutomationElement between requests.
      // Fall back to a fresh full lookup for this response; EnsureWorkerTarget rebinds next time.
      return Snapshot(hintWinW);
    }
  }

  private static string Snapshot(double hintWinW) {
    Process[] processes = Process.GetProcessesByName("opencode-desktop");
    if (processes.Length == 0) throw new InvalidOperationException("OpenCode Desktop process not found");

    IntPtr foreground = GetForegroundWindow();
    List<AutomationElement> withOwnProbe = new List<AutomationElement>();
    List<AutomationElement> withPanel = new List<AutomationElement>();

    foreach (Process proc in processes) {
      uint pid = (uint)proc.Id;
      foreach (IntPtr handle in Windows(pid, proc)) {
        try {
          AutomationElement root = AutomationElement.FromHandle(handle);
          if (root == null) continue;
          var rect = root.Current.BoundingRectangle;
          if (rect.Width <= 100 || rect.Height <= 100) continue;
          if (Find(root, "prompt-nav-scale") != null) {
            withOwnProbe.Add(root);
          } else if (Find(root, "session-header") != null || Find(root, "panel-body") != null || Find(root, "panel") != null) {
            withPanel.Add(root);
          }
        } catch {
          continue;
        }
      }
    }

    List<AutomationElement> pool = withOwnProbe.Count > 0 ? withOwnProbe : withPanel;
    if (pool.Count == 0) throw new InvalidOperationException("OpenCode Desktop window not found");

    AutomationElement selected = pool.Find(root => new IntPtr(root.Current.NativeWindowHandle) == foreground) ?? pool[0];
    AutomationElement scaleProbe = Find(selected, "prompt-nav-scale") ?? Find(selected, "polish-scale");
    AutomationElement header = Find(selected, "session-header");
    AutomationElement panel = Find(selected, "panel-body") ?? Find(selected, "panel");
    AutomationElement sidebar = Find(selected, "sidebar");
    return SnapshotElements(selected, scaleProbe, header, panel, sidebar, hintWinW);
  }

  private static string SnapshotElements(
    AutomationElement selected,
    AutomationElement scaleProbe,
    AutomationElement header,
    AutomationElement panel,
    AutomationElement sidebar,
    double hintWinW
  ) {
    IntPtr selectedHwnd = new IntPtr(selected.Current.NativeWindowHandle);
    var winRect = selected.Current.BoundingRectangle;

    double scale = 0.0;
    string scaleSource = "none";
    if (scaleProbe != null) {
      var pr = scaleProbe.Current.BoundingRectangle;
      if (pr.Width > 0) {
        scale = pr.Width / 800.0;
        scaleSource = "probe";
      }
    }
    if ((scale < 0.5 || scale > 4.0) && hintWinW > 100.0 && winRect.Width > 100.0) {
      scale = winRect.Width / hintWinW;
      scaleSource = "hint";
    }
    if (scale < 0.5 || scale > 4.0) {
      uint dpi = GetDpiForWindow(selectedHwnd);
      if (dpi >= 48 && dpi <= 480) {
        scale = dpi / 96.0;
        scaleSource = "dpi";
      }
    }
    if (scale < 0.5 || scale > 4.0) {
      throw new InvalidOperationException("Scale probe unavailable");
    }

    // Read each live rectangle once. Besides reducing cross-process UIA calls, this keeps the
    // width/height pair coherent while a Review-panel animation is advancing between frames.
    System.Windows.Rect headerRect = System.Windows.Rect.Empty;
    System.Windows.Rect panelRect = System.Windows.Rect.Empty;
    System.Windows.Rect sidebarRect = System.Windows.Rect.Empty;
    bool hasHeader = false;
    bool hasPanel = false;
    if (header != null) {
      headerRect = header.Current.BoundingRectangle;
      hasHeader = !header.Current.IsOffscreen && headerRect.Width > 100.0;
    }
    if (panel != null) {
      panelRect = panel.Current.BoundingRectangle;
      hasPanel = !panel.Current.IsOffscreen && panelRect.Width > 100.0 && panelRect.Height > 100.0;
    }
    if (!hasHeader && !hasPanel) {
      throw new InvalidOperationException("Conversation panel not visible");
    }

    var widthRect = hasHeader ? headerRect : panelRect;
    double paneW = widthRect.Width / scale;
    double paneH = hasPanel ? (panelRect.Height / scale) : 0.0;
    double paneLeft = (widthRect.Left - winRect.Left) / scale;
    string widthSource = hasHeader ? "session-header" : "panel-body";

    bool hasSidebar = false;
    if (sidebar != null) {
      sidebarRect = sidebar.Current.BoundingRectangle;
      hasSidebar = !sidebar.Current.IsOffscreen && (sidebarRect.Width / scale) > 24.0;
    }
    double insetEnd = hasSidebar ? 10.0 : 12.0;

    return "{\"scale\":" + Number(scale) +
      ",\"scaleSource\":" + Quote(scaleSource) +
      ",\"widthSource\":" + Quote(widthSource) +
      ",\"paneW\":" + Number(paneW) +
      ",\"paneH\":" + Number(paneH) +
      ",\"paneLeft\":" + Number(paneLeft) +
      ",\"insetEnd\":" + Number(insetEnd) + "}";
  }

  private static AutomationElement Find(AutomationElement root, string id) {
    return root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, id));
  }

  private static IntPtr[] Windows(uint processId, Process proc) {
    List<IntPtr> found = new List<IntPtr>();
    HashSet<long> seen = new HashSet<long>();
    try {
      IntPtr main = proc.MainWindowHandle;
      if (main != IntPtr.Zero && IsWindowVisible(main) && seen.Add(main.ToInt64())) {
        found.Add(main);
      }
    } catch {}
    EnumWindows(delegate(IntPtr window, IntPtr param) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner == processId && IsWindowVisible(window) && seen.Add(window.ToInt64())) {
        found.Add(window);
      }
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  private static string Number(double value) {
    return Math.Round(value, 2).ToString("0.##", CultureInfo.InvariantCulture);
  }

  private static string Quote(string value) {
    if (value == null) return "null";
    StringBuilder result = new StringBuilder("\"");
    foreach (char c in value) {
      switch (c) {
        case '\\': result.Append("\\\\"); break;
        case '\"': result.Append("\\\""); break;
        case '\b': result.Append("\\b"); break;
        case '\f': result.Append("\\f"); break;
        case '\n': result.Append("\\n"); break;
        case '\r': result.Append("\\r"); break;
        case '\t': result.Append("\\t"); break;
        default:
          if (c < 0x20) result.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
          else result.Append(c);
          break;
      }
    }
    return result.Append("\"").ToString();
  }
}
