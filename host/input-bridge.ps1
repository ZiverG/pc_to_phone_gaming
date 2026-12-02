<#
  Reads newline-delimited JSON commands from stdin and injects keyboard/mouse
  input into the interactive Windows desktop with SendInput.

  It does not listen on any port itself. It is started as a child process by
  host/bridge-process.js, either from server.js (native Windows runs, only for
  host pages opened on this PC) or from host/input-agent.js (loopback-only agent).

  Output, one JSON object per line:
    {"t":"monitors","dryRun":false,"target":0,"list":[...]}  at startup (also
        tells the parent the bridge is ready) and after each {"t":"monitors"}
    {"t":"problem","level":"error|warning","message":"..."}  injection problems
    {"t":"nudge","ok":true,"message":"..."}                   self-test result

  -DryRun prints each input that would be injected instead of injecting it.
#>
[CmdletBinding()]
param(
  [switch]$DryRun
)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class NativeInput {
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

  [StructLayout(LayoutKind.Explicit)]
  struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

  [StructLayout(LayoutKind.Sequential)]
  struct INPUT { public uint type; public INPUTUNION u; }

  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct MONITORINFOEX {
    public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
  }

  delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, IntPtr rect, IntPtr data);

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, out int info, int length, out int returned);

  const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  const uint KEYEVENTF_EXTENDEDKEY = 0x1, KEYEVENTF_KEYUP = 0x2, KEYEVENTF_UNICODE = 0x4, KEYEVENTF_SCANCODE = 0x8;
  const uint MOUSEEVENTF_MOVE = 0x1, MOUSEEVENTF_LEFTDOWN = 0x2, MOUSEEVENTF_LEFTUP = 0x4;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x8, MOUSEEVENTF_RIGHTUP = 0x10, MOUSEEVENTF_WHEEL = 0x800;
  const uint MOUSEEVENTF_VIRTUALDESK = 0x4000, MOUSEEVENTF_ABSOLUTE = 0x8000;
  const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x8;
  const int TOKEN_ELEVATION_CLASS = 20;

  public static bool DryRun;

  public class Monitor {
    public string Name; public int Left; public int Top; public int Width; public int Height; public bool Primary;
  }

  // --- Output to the parent process --------------------------------------------

  static string JsonString(string value) {
    StringBuilder sb = new StringBuilder("\"");
    foreach (char c in value ?? "") {
      if (c == '"') sb.Append("\\\"");
      else if (c == '\\') sb.Append("\\\\");
      else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.Append('"').ToString();
  }

  static void WriteLine(string line) {
    Console.Out.WriteLine(line);
    Console.Out.Flush();
  }

  static readonly Dictionary<string, DateTime> lastReported = new Dictionary<string, DateTime>();

  /// Reports a problem to the parent; the same message at most once every 5 seconds.
  static void ReportProblem(string level, string message) {
    DateTime last;
    if (lastReported.TryGetValue(message, out last) && (DateTime.UtcNow - last).TotalSeconds < 5) return;
    lastReported[message] = DateTime.UtcNow;
    WriteLine("{\"t\":\"problem\",\"level\":" + JsonString(level) + ",\"message\":" + JsonString(message) + "}");
  }

  // --- DPI, monitors and elevation -------------------------------------------------

  /// Per-monitor DPI awareness so monitor bounds and cursor coordinates are physical pixels.
  public static void EnableDpiAwareness() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; // PER_MONITOR_AWARE_V2
    } catch (EntryPointNotFoundException) { }
    try { SetProcessDPIAware(); } catch (EntryPointNotFoundException) { }
  }

  /// Primary monitor first, then the rest left-to-right, top-to-bottom.
  public static List<Monitor> GetMonitors() {
    List<Monitor> list = new List<Monitor>();
    MonitorEnumProc proc = delegate(IntPtr monitor, IntPtr hdc, IntPtr rect, IntPtr data) {
      MONITORINFOEX info = new MONITORINFOEX();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (GetMonitorInfo(monitor, ref info)) {
        Monitor m = new Monitor();
        m.Name = info.szDevice;
        m.Left = info.rcMonitor.Left;
        m.Top = info.rcMonitor.Top;
        m.Width = info.rcMonitor.Right - info.rcMonitor.Left;
        m.Height = info.rcMonitor.Bottom - info.rcMonitor.Top;
        m.Primary = (info.dwFlags & 1) != 0;
        list.Add(m);
      }
      return true;
    };
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, proc, IntPtr.Zero);
    GC.KeepAlive(proc);
    list.Sort(delegate(Monitor a, Monitor b) {
      if (a.Primary != b.Primary) return a.Primary ? -1 : 1;
      if (a.Left != b.Left) return a.Left.CompareTo(b.Left);
      return a.Top.CompareTo(b.Top);
    });
    return list;
  }

  /// 1 = elevated, 0 = not elevated, -1 = could not be determined (access denied).
  static int TokenElevation(IntPtr process) {
    IntPtr token;
    if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return -1;
    try {
      int elevated, returned;
      if (!GetTokenInformation(token, TOKEN_ELEVATION_CLASS, out elevated, 4, out returned)) return -1;
      return elevated != 0 ? 1 : 0;
    } finally { CloseHandle(token); }
  }

  static int selfElevation = -2;
  static IntPtr lastForeground = IntPtr.Zero;

  /// Windows silently drops injected input aimed at a window that runs with
  /// higher rights than this process (UIPI). Warn once per foreground window.
  static void CheckForegroundRights() {
    IntPtr hwnd = GetForegroundWindow();
    if (hwnd == IntPtr.Zero || hwnd == lastForeground) return;
    lastForeground = hwnd;
    if (selfElevation == -2) selfElevation = TokenElevation(GetCurrentProcess());
    if (selfElevation == 1) return;
    uint pid;
    GetWindowThreadProcessId(hwnd, out pid);
    if (pid == 0) return;
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    int elevation = -1;
    if (process != IntPtr.Zero) {
      try { elevation = TokenElevation(process); } finally { CloseHandle(process); }
    }
    if (elevation == 0) return;
    string name = "pid " + pid;
    try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
    ReportProblem("warning", "The active window (" + name + ") " + (elevation == 1 ? "runs" : "appears to run") +
      " as administrator, so Windows blocks phone input to it. Start the input agent (or server) from an administrator terminal to control it.");
  }

  // --- Injection ---------------------------------------------------------------------

  static void Send(INPUT[] inputs, string description) {
    if (DryRun) {
      WriteLine("DRY " + description);
      return;
    }
    CheckForegroundRights();
    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    if (sent != inputs.Length) {
      int error = Marshal.GetLastWin32Error();
      string reason = error == 5
        ? "access denied: the PC may be locked or showing an administrator (UAC) prompt"
        : "Windows error " + error;
      ReportProblem("error", "Windows rejected injected input (" + reason + ").");
    }
  }

  static INPUT KeyboardInput(ushort vk, ushort scan, uint flags) {
    INPUT input = new INPUT();
    input.type = INPUT_KEYBOARD;
    input.u.ki.wVk = vk;
    input.u.ki.wScan = scan;
    input.u.ki.dwFlags = flags;
    return input;
  }

  static INPUT MouseInput(int dx, int dy, int data, uint flags) {
    INPUT input = new INPUT();
    input.type = INPUT_MOUSE;
    input.u.mi.dx = dx;
    input.u.mi.dy = dy;
    input.u.mi.mouseData = data;
    input.u.mi.dwFlags = flags;
    return input;
  }

  /// Sends a key by hardware scan code so games using DirectInput/raw input see it.
  public static void Key(int vk, bool down, bool extended) {
    ushort scan = (ushort)MapVirtualKey((uint)vk, 0); // MAPVK_VK_TO_VSC
    uint flags = down ? 0u : KEYEVENTF_KEYUP;
    if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
    INPUT input = scan != 0
      ? KeyboardInput((ushort)vk, scan, flags | KEYEVENTF_SCANCODE)
      : KeyboardInput((ushort)vk, 0, flags);
    Send(new INPUT[] { input }, "key vk=0x" + vk.ToString("X2") + " scan=0x" + scan.ToString("X2") + (extended ? " ext" : "") + (down ? " down" : " up"));
  }

  /// Types arbitrary text (any language, capitals, punctuation) as Unicode characters.
  public static void Text(string text) {
    List<INPUT> inputs = new List<INPUT>();
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n' || c == '\t') {
        ushort vk = (ushort)(c == '\n' ? 0x0D : 0x09);
        inputs.Add(KeyboardInput(vk, 0, 0));
        inputs.Add(KeyboardInput(vk, 0, KEYEVENTF_KEYUP));
      } else {
        inputs.Add(KeyboardInput(0, c, KEYEVENTF_UNICODE));
        inputs.Add(KeyboardInput(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
      }
    }
    if (inputs.Count > 0) Send(inputs.ToArray(), "text " + text.Length + " chars");
  }

  /// Moves the cursor to physical virtual-desktop coordinates.
  public static void MoveTo(int x, int y) {
    int left = GetSystemMetrics(SM_XVIRTUALSCREEN), top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int width = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN)), height = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));
    int nx = (int)Math.Round((x - left) * 65535.0 / (width - 1));
    int ny = (int)Math.Round((y - top) * 65535.0 / (height - 1));
    Send(new INPUT[] { MouseInput(nx, ny, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK) }, "move " + x + "," + y);
  }

  public static void Button(string button, bool down) {
    uint flags;
    if (button == "left") flags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    else if (button == "right") flags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    else return;
    Send(new INPUT[] { MouseInput(0, 0, 0, flags) }, "mouse " + button + (down ? " down" : " up"));
  }

  /// mouseData is a signed int in the struct, so negative (downward) deltas are sent as-is.
  public static void Wheel(int delta) {
    Send(new INPUT[] { MouseInput(0, 0, delta, MOUSEEVENTF_WHEEL) }, "wheel " + delta);
  }

  /// Self-test: moves the cursor 5px, checks that it really moved, and moves it back.
  public static void Nudge() {
    string result;
    bool ok;
    if (DryRun) {
      WriteLine("DRY nudge");
      ok = true;
      result = "Dry run: no input was injected.";
    } else {
      POINT start;
      if (!GetCursorPos(out start)) {
        ok = false;
        result = "Could not read the cursor position (is the PC locked?).";
      } else {
        int right = GetSystemMetrics(SM_XVIRTUALSCREEN) + GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1;
        int bottom = GetSystemMetrics(SM_YVIRTUALSCREEN) + GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1;
        int dx = start.X + 5 <= right ? 5 : -5;
        int dy = start.Y + 5 <= bottom ? 5 : -5;
        MoveTo(start.X + dx, start.Y + dy);
        POINT moved = start;
        for (int i = 0; i < 6; i++) {
          Thread.Sleep(50);
          GetCursorPos(out moved);
          if (moved.X != start.X || moved.Y != start.Y) break;
        }
        MoveTo(start.X, start.Y);
        ok = moved.X == start.X + dx && moved.Y == start.Y + dy;
        result = ok
          ? "The cursor moved and came back: Windows input works."
          : "Windows did not move the cursor (the PC may be locked, or the active window runs as administrator).";
      }
    }
    WriteLine("{\"t\":\"nudge\",\"ok\":" + (ok ? "true" : "false") + ",\"message\":" + JsonString(result) + "}");
  }
}
'@

[NativeInput]::DryRun = [bool]$DryRun
[NativeInput]::EnableDpiAwareness()

$keys = @{
  'KeyA'=0x41; 'KeyB'=0x42; 'KeyC'=0x43; 'KeyD'=0x44; 'KeyE'=0x45; 'KeyF'=0x46; 'KeyG'=0x47; 'KeyH'=0x48; 'KeyI'=0x49; 'KeyJ'=0x4A; 'KeyK'=0x4B; 'KeyL'=0x4C; 'KeyM'=0x4D; 'KeyN'=0x4E; 'KeyO'=0x4F; 'KeyP'=0x50; 'KeyQ'=0x51; 'KeyR'=0x52; 'KeyS'=0x53; 'KeyT'=0x54; 'KeyU'=0x55; 'KeyV'=0x56; 'KeyW'=0x57; 'KeyX'=0x58; 'KeyY'=0x59; 'KeyZ'=0x5A;
  'Digit0'=0x30; 'Digit1'=0x31; 'Digit2'=0x32; 'Digit3'=0x33; 'Digit4'=0x34; 'Digit5'=0x35; 'Digit6'=0x36; 'Digit7'=0x37; 'Digit8'=0x38; 'Digit9'=0x39;
  'Space'=0x20; 'Enter'=0x0D; 'Escape'=0x1B; 'Tab'=0x09; 'Backspace'=0x08;
  'ArrowLeft'=0x25; 'ArrowUp'=0x26; 'ArrowRight'=0x27; 'ArrowDown'=0x28;
  'Insert'=0x2D; 'Delete'=0x2E; 'Home'=0x24; 'End'=0x23; 'PageUp'=0x21; 'PageDown'=0x22;
  'F1'=0x70; 'F2'=0x71; 'F3'=0x72; 'F4'=0x73; 'F5'=0x74; 'F6'=0x75; 'F7'=0x76; 'F8'=0x77; 'F9'=0x78; 'F10'=0x79; 'F11'=0x7A; 'F12'=0x7B;
  'ShiftLeft'=0x10; 'ControlLeft'=0x11; 'AltLeft'=0x12
}
# These keys share scan codes with the numpad and need the extended-key flag.
$extendedKeys = @('ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown')

# --- Held-input tracking ----------------------------------------------------
# Each target ("key:KeyQ", "mouse:left") keeps the set of sources holding it.
# The OS sees "down" when the first source presses and "up" when the last one
# releases, so X and LB (both mapped to Q) cannot release each other.
$holds = @{}

function Invoke-HoldTarget([string]$target, [bool]$down) {
  $kind, $name = $target -split ':', 2
  if ($kind -eq 'key') {
    [NativeInput]::Key([int]$keys[$name], $down, ($extendedKeys -contains $name))
  } else {
    [NativeInput]::Button($name, $down)
  }
}

function Set-Hold([string]$target, [string]$holder, [bool]$down) {
  $set = $holds[$target]
  if ($null -eq $set) {
    $set = New-Object 'System.Collections.Generic.HashSet[string]'
    $holds[$target] = $set
  }
  if ($down) {
    if ($set.Add($holder) -and $set.Count -eq 1) { Invoke-HoldTarget $target $true }
  } elseif ($set.Remove($holder) -and $set.Count -eq 0) {
    Invoke-HoldTarget $target $false
  }
}

function Set-KeyHold([string]$code, [string]$holder, [bool]$down) {
  if ($keys.ContainsKey($code)) { Set-Hold "key:$code" $holder $down }
}

function Set-ButtonHold([string]$button, [string]$holder, [bool]$down) {
  if ($button -eq 'left' -or $button -eq 'right') { Set-Hold "mouse:$button" $holder $down }
}

# --- Gamepad mapping ----------------------------------------------------------
$gameState = @{}
$arrowMode = $false
$gameMapping = @{
  'up'='KeyW'; 'down'='KeyS'; 'left'='KeyA'; 'right'='KeyD';
  'a'='Space'; 'b'='Escape'; 'x'='KeyQ'; 'y'='KeyE';
  'lb'='KeyQ'; 'rb'='KeyE'; 'menu'='Enter'; 'view'='Tab'
}

function Reset-All {
  foreach ($target in @($holds.Keys)) {
    $set = $holds[$target]
    if ($set.Count -gt 0) {
      $set.Clear()
      Invoke-HoldTarget $target $false
    }
  }
  $gameState.Clear()
}

function Update-GameKey([string]$name, [bool]$pressed) {
  if ([bool]$gameState[$name] -eq $pressed) { return }
  $gameState[$name] = $pressed
  $code = $gameMapping[$name]
  if ($code) { Set-KeyHold $code "pad:$name" $pressed }
}

function Update-GameButton([string]$name, [string]$button, [bool]$pressed) {
  if ([bool]$gameState[$name] -eq $pressed) { return }
  $gameState[$name] = $pressed
  Set-ButtonHold $button "pad:$name" $pressed
}

function Update-Gamepad($msg) {
  $buttons = $msg.buttons
  $wantArrows = [bool]$msg.arrows
  if ($wantArrows -ne $script:arrowMode) {
    # Release directional keys using the old mapping before swapping it.
    foreach ($direction in @('up', 'down', 'left', 'right')) { Update-GameKey $direction $false }
    $script:arrowMode = $wantArrows
    if ($wantArrows) {
      $gameMapping['up'] = 'ArrowUp'; $gameMapping['down'] = 'ArrowDown'; $gameMapping['left'] = 'ArrowLeft'; $gameMapping['right'] = 'ArrowRight'
    } else {
      $gameMapping['up'] = 'KeyW'; $gameMapping['down'] = 'KeyS'; $gameMapping['left'] = 'KeyA'; $gameMapping['right'] = 'KeyD'
    }
  }
  foreach ($name in @('a', 'b', 'x', 'y', 'lb', 'rb', 'menu', 'view')) {
    Update-GameKey $name ([bool]$buttons.$name)
  }
  $threshold = 0.45
  Update-GameKey 'left' ([double]$msg.lx -lt -$threshold -or [bool]$buttons.left)
  Update-GameKey 'right' ([double]$msg.lx -gt $threshold -or [bool]$buttons.right)
  Update-GameKey 'up' ([double]$msg.ly -lt -$threshold -or [bool]$buttons.up)
  Update-GameKey 'down' ([double]$msg.ly -gt $threshold -or [bool]$buttons.down)
  # Triggers act only when they cross the threshold, not on every packet.
  Update-GameButton 'lt' 'left' ([double]$msg.lt -gt 0.6)
  Update-GameButton 'rt' 'right' ([double]$msg.rt -gt 0.6)
}

# --- Monitors and pointer -------------------------------------------------------
$monitors = @()
$targetMonitor = 0

function Publish-Monitors {
  $script:monitors = @([NativeInput]::GetMonitors())
  if ($script:targetMonitor -ge $script:monitors.Count) { $script:targetMonitor = 0 }
  $list = @()
  for ($i = 0; $i -lt $script:monitors.Count; $i++) {
    $m = $script:monitors[$i]
    $list += [ordered]@{ index = $i; name = $m.Name; left = $m.Left; top = $m.Top; width = $m.Width; height = $m.Height; primary = $m.Primary }
  }
  $json = ConvertTo-Json -InputObject ([ordered]@{ t = 'monitors'; dryRun = [bool]$DryRun; target = $script:targetMonitor; list = $list }) -Compress -Depth 4
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Set-Pointer([double]$x, [double]$y) {
  if ($script:monitors.Count -eq 0) { return }
  $m = $script:monitors[$script:targetMonitor]
  $cx = [Math]::Max(0.0, [Math]::Min(1.0, $x))
  $cy = [Math]::Max(0.0, [Math]::Min(1.0, $y))
  $px = $m.Left + [int][Math]::Round($cx * ($m.Width - 1))
  $py = $m.Top + [int][Math]::Round($cy * ($m.Height - 1))
  [NativeInput]::MoveTo($px, $py)
}

# --- Main loop --------------------------------------------------------------------
Publish-Monitors
# The parent writes UTF-8; [Console]::In would decode with the OEM code page
# and garble non-ASCII text.
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding $false))
try {
  while ($null -ne ($line = $stdin.ReadLine())) {
    try {
      $msg = $line | ConvertFrom-Json
      switch ([string]$msg.t) {
        'key' { Set-KeyHold ([string]$msg.code) 'key' ([string]$msg.action -eq 'down') }
        'text' { [NativeInput]::Text([string]$msg.text) }
        'pointer' { Set-Pointer ([double]$msg.x) ([double]$msg.y) }
        'mouse' { Set-ButtonHold ([string]$msg.button) 'mouse' ([string]$msg.action -eq 'down') }
        'wheel' { [NativeInput]::Wheel([int]$msg.delta) }
        'gamepad' { Update-Gamepad $msg }
        'target' {
          $index = [int]$msg.monitor
          if ($index -ge 0 -and $index -lt $monitors.Count) { $targetMonitor = $index }
        }
        'monitors' { Publish-Monitors }
        'reset' { Reset-All }
        'nudge' { [NativeInput]::Nudge() }
      }
    } catch {
      # One malformed or stale event must not stop the bridge.
      [Console]::Error.WriteLine("Ignored input event: $($_.Exception.Message)")
    }
  }
} finally {
  # stdin closed (parent stopped or crashed): never leave keys or buttons held.
  Reset-All
}
