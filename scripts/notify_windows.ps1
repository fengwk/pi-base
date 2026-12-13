param(
  [ValidateSet('notify', 'jump')]
  [string]$Mode = 'notify',

  [string]$TitleBase64 = '',

  [string]$BodyBase64 = '',

  [string]$IconPathBase64 = '',

  [string]$WslDistroBase64 = '',

  [string]$WslNotifyScriptBase64 = '',

  [string]$TmuxTargetBase64 = '',

  [string]$TmuxClientTtyBase64 = '',

  [string]$TmuxContextBase64 = '',

  [string]$WtSessionBase64 = '',

  [string]$TargetHwndBase64 = '',

  [string]$TargetPidBase64 = '',

  [string]$TargetProcessNameBase64 = '',

  [string]$TargetProcessStartTicksBase64 = '',

  [string]$TargetClassNameBase64 = ''
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies @('System.Windows.Forms', 'System.Drawing') @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class PiWindowsNotify {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct NOTIFYICONDATA {
    public uint cbSize;
    public IntPtr hWnd;
    public uint uID;
    public uint uFlags;
    public uint uCallbackMessage;
    public IntPtr hIcon;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
    public string szTip;
    public uint dwState;
    public uint dwStateMask;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
    public string szInfo;
    public uint uTimeoutOrVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
    public string szInfoTitle;
    public uint dwInfoFlags;
    public Guid guidItem;
    public IntPtr hBalloonIcon;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern bool Shell_NotifyIcon(uint dwMessage, ref NOTIFYICONDATA lpData);

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")]
  public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("user32.dll")]
  public static extern bool SwitchToThisWindow(IntPtr hWnd, bool fAltTab);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();

  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll", CharSet = CharSet.Auto)]
  public static extern bool DestroyIcon(IntPtr handle);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public const uint NIM_ADD = 0x00000000;
  public const uint NIM_MODIFY = 0x00000001;
  public const uint NIM_DELETE = 0x00000002;
  public const uint NIM_SETVERSION = 0x00000004;

  public const uint NIF_MESSAGE = 0x00000001;
  public const uint NIF_ICON = 0x00000002;
  public const uint NIF_TIP = 0x00000004;
  public const uint NIF_INFO = 0x00000010;

  public const uint NIIF_USER = 0x00000004;
  public const uint NIIF_LARGE_ICON = 0x00000020;

  public const uint NOTIFYICON_VERSION_4 = 4;
  public const uint GA_ROOT = 2;
  public const uint GW_OWNER = 4;
  public const int GWL_EXSTYLE = -20;
  public const int WS_EX_TOOLWINDOW = 0x00000080;
  public const uint TH32CS_SNAPPROCESS = 0x00000002;
  public static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);
  public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  public static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  public const uint SWP_NOSIZE = 0x0001;
  public const uint SWP_NOMOVE = 0x0002;
  public const uint SWP_SHOWWINDOW = 0x0040;
  public const uint WM_USER = 0x0400;
  public const uint WM_APP = 0x8000;
  public const int NIN_SELECT = 0x0400;
  public const int NIN_BALLOONUSERCLICK = 0x0405;

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern void SetCurrentProcessExplicitAppUserModelID(string AppID);

  public const string AppUserModelId = "Pi.Notify.Notifier";

  [DllImport("kernel32.dll")]
  public static extern IntPtr GetConsoleWindow();

  [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  public const uint WM_SETICON = 0x0080;
  public static readonly IntPtr ICON_BIG = new IntPtr(1);
  public static readonly IntPtr ICON_SMALL = new IntPtr(0);

  public static string GetWindowClassName(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) {
      return string.Empty;
    }
    StringBuilder sb = new StringBuilder(256);
    int length = GetClassName(hWnd, sb, sb.Capacity);
    return length > 0 ? sb.ToString() : string.Empty;
  }

  public static uint[] GetAncestorProcessIds(uint startPid) {
    List<uint> ancestors = new List<uint>();
    IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == IntPtr.Zero || snapshot == INVALID_HANDLE_VALUE) {
      return ancestors.ToArray();
    }
    try {
      Dictionary<uint, uint> parentByPid = new Dictionary<uint, uint>();
      PROCESSENTRY32 entry = new PROCESSENTRY32();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32FirstW(snapshot, ref entry)) {
        do {
          parentByPid[entry.th32ProcessID] = entry.th32ParentProcessID;
        } while (Process32NextW(snapshot, ref entry));
      }
      HashSet<uint> visited = new HashSet<uint>();
      visited.Add(startPid);
      uint current = startPid;
      for (int depth = 0; depth < 32; depth++) {
        uint parentPid;
        if (!parentByPid.TryGetValue(current, out parentPid) || parentPid == 0 || !visited.Add(parentPid)) {
          break;
        }
        ancestors.Add(parentPid);
        current = parentPid;
      }
    } finally {
      CloseHandle(snapshot);
    }
    return ancestors.ToArray();
  }

  public static IntPtr[] GetVisibleTopLevelWindows(uint[] filterPids, string requiredClassName) {
    List<IntPtr> matched = new List<IntPtr>();
    HashSet<uint> pidSet = null;
    if (filterPids != null && filterPids.Length > 0) {
      pidSet = new HashSet<uint>(filterPids);
    }
    bool requireClass = !string.IsNullOrEmpty(requiredClassName);
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (!IsWindowVisible(hWnd)) {
        return true;
      }
      if (GetAncestor(hWnd, GA_ROOT) != hWnd) {
        return true;
      }
      if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) {
        return true;
      }
      if ((GetWindowLong(hWnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) {
        return true;
      }
      uint windowPid = 0;
      GetWindowThreadProcessId(hWnd, out windowPid);
      if (windowPid == 0) {
        return true;
      }
      if (pidSet != null && !pidSet.Contains(windowPid)) {
        return true;
      }
      if (requireClass && !string.Equals(GetWindowClassName(hWnd), requiredClassName, StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
      matched.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return matched.ToArray();
  }
}

public class PiNotifyWindow : Form {
  public int CallbackMessage;
  public bool Clicked;

  protected override void WndProc(ref Message m) {
    if (m.Msg == CallbackMessage) {
      int callbackCode = (int)(m.LParam.ToInt64() & 0xFFFF);
      if (callbackCode == PiWindowsNotify.NIN_BALLOONUSERCLICK || callbackCode == PiWindowsNotify.NIN_SELECT) {
        Clicked = true;
      }
    }

    base.WndProc(ref m);
  }
}
"@

function Encode-Base64Utf8([string]$Value) {
  if ([string]::IsNullOrEmpty($Value)) {
    return ''
  }

  return [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($Value))
}

function Decode-Base64Utf8([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) {
    return ''
  }

  try {
    return [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($Value))
  } catch {
    return ''
  }
}

function Limit-Text([string]$Value, [int]$MaxLength) {
  if ([string]::IsNullOrEmpty($Value)) {
    return ''
  }

  if ($Value.Length -le $MaxLength) {
    return $Value
  }

  return $Value.Substring(0, $MaxLength)
}

function Get-RootWindow([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) {
    return [IntPtr]::Zero
  }

  return [PiWindowsNotify]::GetAncestor($Handle, [PiWindowsNotify]::GA_ROOT)
}

function Get-ForegroundRootWindow() {
  return Get-RootWindow ([PiWindowsNotify]::GetForegroundWindow())
}

function Test-IsForegroundWindow([IntPtr]$ExpectedHandle) {
  if ($ExpectedHandle -eq [IntPtr]::Zero) {
    return $false
  }

  return (Get-ForegroundRootWindow) -eq $ExpectedHandle
}

function Wait-ForegroundWindow([IntPtr]$ExpectedHandle, [int]$TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (Test-IsForegroundWindow $ExpectedHandle) {
      return $true
    }
    Start-Sleep -Milliseconds 50
  }

  return (Test-IsForegroundWindow $ExpectedHandle)
}

function Get-ProcessMetadata([uint32]$ProcessId) {
  if ($ProcessId -eq 0) {
    return $null
  }

  try {
    $proc = Get-Process -Id ([int]$ProcessId) -ErrorAction Stop
    $startTicks = ''
    try {
      $startTicks = $proc.StartTime.ToUniversalTime().Ticks.ToString()
    } catch {
      $startTicks = ''
    }
    return @{
      Pid = $ProcessId
      ProcessName = [string]$proc.ProcessName
      StartTicks = $startTicks
    }
  } catch {
    return $null
  }
}

function New-WindowTargetIdentity([IntPtr]$WindowHandle) {
  if ($WindowHandle -eq [IntPtr]::Zero -or -not [PiWindowsNotify]::IsWindow($WindowHandle) -or -not [PiWindowsNotify]::IsWindowVisible($WindowHandle)) {
    return $null
  }

  $rootHandle = Get-RootWindow $WindowHandle
  if ($rootHandle -eq [IntPtr]::Zero) {
    return $null
  }

  $targetPid = [uint32]0
  $targetThread = [PiWindowsNotify]::GetWindowThreadProcessId($rootHandle, [ref]$targetPid)
  if ($targetThread -eq 0 -or $targetPid -eq 0) {
    return $null
  }

  $meta = Get-ProcessMetadata $targetPid
  if ($meta -eq $null) {
    return $null
  }

  return @{
    Hwnd = $rootHandle.ToInt64().ToString()
    Pid = $targetPid.ToString()
    ProcessName = $meta.ProcessName
    StartTicks = $meta.StartTicks
    ClassName = [PiWindowsNotify]::GetWindowClassName($rootHandle)
  }
}

function Resolve-OriginTerminalWindow([string]$WtSession) {
  # Identify the originating terminal window at notification creation time without trusting
  # whatever application happens to be in the foreground. If multiple candidate windows exist,
  # return $null so jump mode avoids stealing focus from the wrong window.
  try {
    $ancestors = [PiWindowsNotify]::GetAncestorProcessIds([uint32]$PID)
    foreach ($ancestorPid in $ancestors) {
      $meta = Get-ProcessMetadata $ancestorPid
      if ($meta -eq $null) {
        continue
      }
      $requiredClass = if ([string]::Equals($meta.ProcessName, 'WindowsTerminal', [System.StringComparison]::OrdinalIgnoreCase)) {
        'CASCADIA_HOSTING_WINDOW_CLASS'
      } else {
        ''
      }
      $ancestorWindows = @([PiWindowsNotify]::GetVisibleTopLevelWindows(@([uint32]$ancestorPid), $requiredClass))
      if ($ancestorWindows.Count -eq 1) {
        return New-WindowTargetIdentity $ancestorWindows[0]
      }
      if ($ancestorWindows.Count -gt 1) {
        return $null
      }
    }
  } catch {
    # continue to attached console / WT resolution
  }

  try {
    $consoleRoot = Get-RootWindow ([PiWindowsNotify]::GetConsoleWindow())
    if ($consoleRoot -ne [IntPtr]::Zero -and [PiWindowsNotify]::IsWindowVisible($consoleRoot)) {
      $consolePid = [uint32]0
      $consoleThread = [PiWindowsNotify]::GetWindowThreadProcessId($consoleRoot, [ref]$consolePid)
      if ($consoleThread -ne 0 -and $consolePid -ne 0 -and $consolePid -ne [uint32]$PID) {
        $consoleMeta = Get-ProcessMetadata $consolePid
        $requiredClass = if ($consoleMeta -ne $null -and [string]::Equals($consoleMeta.ProcessName, 'WindowsTerminal', [System.StringComparison]::OrdinalIgnoreCase)) {
          'CASCADIA_HOSTING_WINDOW_CLASS'
        } else {
          ''
        }
        $consoleWindows = @([PiWindowsNotify]::GetVisibleTopLevelWindows(@([uint32]$consolePid), $requiredClass))
        if ($consoleWindows.Count -eq 1 -and $consoleWindows[0] -eq $consoleRoot) {
          return New-WindowTargetIdentity $consoleRoot
        }
        if ($consoleWindows.Count -gt 1) {
          return $null
        }
      }
    }
  } catch {
    # continue to WT resolution
  }

  if (-not [string]::IsNullOrWhiteSpace($WtSession)) {
    try {
      $wtPids = @((Get-Process -Name WindowsTerminal -ErrorAction Stop) | ForEach-Object { [uint32]$_.Id })
      if ($wtPids.Count -gt 0) {
        $wtWindows = @([PiWindowsNotify]::GetVisibleTopLevelWindows([uint32[]]$wtPids, 'CASCADIA_HOSTING_WINDOW_CLASS'))
        if ($wtWindows.Count -eq 1) {
          return New-WindowTargetIdentity $wtWindows[0]
        }
      }
    } catch {
      # no verifiable single WT window
    }
  }

  return $null
}

function Test-VerifiedTargetWindow(
  [IntPtr]$ExpectedHwnd,
  [uint32]$ExpectedPid,
  [string]$ExpectedProcessName,
  [string]$ExpectedStartTicks,
  [string]$ExpectedClassName
) {
  if ($ExpectedHwnd -eq [IntPtr]::Zero -or $ExpectedPid -eq 0) {
    return $null
  }
  if (-not [PiWindowsNotify]::IsWindow($ExpectedHwnd)) {
    return $null
  }
  if ((Get-RootWindow $ExpectedHwnd) -ne $ExpectedHwnd) {
    return $null
  }
  if (-not [PiWindowsNotify]::IsWindowVisible($ExpectedHwnd)) {
    return $null
  }

  $actualPid = [uint32]0
  $actualThread = [PiWindowsNotify]::GetWindowThreadProcessId($ExpectedHwnd, [ref]$actualPid)
  if ($actualThread -eq 0 -or $actualPid -ne $ExpectedPid) {
    return $null
  }

  $meta = Get-ProcessMetadata $actualPid
  if ($meta -eq $null) {
    return $null
  }
  if (-not [string]::IsNullOrEmpty($ExpectedProcessName) -and -not [string]::Equals($meta.ProcessName, $ExpectedProcessName, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $null
  }
  if (-not [string]::IsNullOrEmpty($ExpectedStartTicks) -and $meta.StartTicks -ne $ExpectedStartTicks) {
    return $null
  }
  if (-not [string]::IsNullOrEmpty($ExpectedClassName)) {
    $actualClass = [PiWindowsNotify]::GetWindowClassName($ExpectedHwnd)
    if (-not [string]::Equals($actualClass, $ExpectedClassName, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $null
    }
  }

  return @{
    Hwnd = $ExpectedHwnd
    Pid = $actualPid
    Thread = $actualThread
  }
}

function Invoke-WindowActivation([IntPtr]$WindowHandle, [uint32]$TargetPid, [uint32]$TargetThread) {
  if ($WindowHandle -eq [IntPtr]::Zero -or -not [PiWindowsNotify]::IsWindow($WindowHandle)) {
    return $false
  }

  $shell = $null
  try {
    $shell = New-Object -ComObject WScript.Shell
  } catch {
    $shell = $null
  }

  $foregroundWindow = [PiWindowsNotify]::GetForegroundWindow()
  $foregroundPid = [uint32]0
  $foregroundThread = [uint32]0
  if ($foregroundWindow -ne [IntPtr]::Zero) {
    $foregroundThread = [PiWindowsNotify]::GetWindowThreadProcessId($foregroundWindow, [ref]$foregroundPid)
  }

  $currentThread = [PiWindowsNotify]::GetCurrentThreadId()
  $attachedForeground = $false
  $attachedTarget = $false

  try {
    if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread) {
      $attachedForeground = [PiWindowsNotify]::AttachThreadInput($currentThread, $foregroundThread, $true)
    }

    if ($TargetThread -ne 0 -and $TargetThread -ne $currentThread) {
      $attachedTarget = [PiWindowsNotify]::AttachThreadInput($currentThread, $TargetThread, $true)
    }

    if ([PiWindowsNotify]::IsIconic($WindowHandle)) {
      [PiWindowsNotify]::ShowWindowAsync($WindowHandle, 9) | Out-Null
    } else {
      [PiWindowsNotify]::ShowWindowAsync($WindowHandle, 5) | Out-Null
    }

    [PiWindowsNotify]::BringWindowToTop($WindowHandle) | Out-Null
    [PiWindowsNotify]::SetWindowPos(
      $WindowHandle,
      [PiWindowsNotify]::HWND_TOPMOST,
      0,
      0,
      0,
      0,
      [PiWindowsNotify]::SWP_NOMOVE -bor [PiWindowsNotify]::SWP_NOSIZE -bor [PiWindowsNotify]::SWP_SHOWWINDOW
    ) | Out-Null
    [PiWindowsNotify]::SetWindowPos(
      $WindowHandle,
      [PiWindowsNotify]::HWND_NOTOPMOST,
      0,
      0,
      0,
      0,
      [PiWindowsNotify]::SWP_NOMOVE -bor [PiWindowsNotify]::SWP_NOSIZE -bor [PiWindowsNotify]::SWP_SHOWWINDOW
    ) | Out-Null

    if ($shell -ne $null) {
      $shell.SendKeys('%')
      Start-Sleep -Milliseconds 60
    }

    [PiWindowsNotify]::SetForegroundWindow($WindowHandle) | Out-Null
    if (Wait-ForegroundWindow $WindowHandle 300) {
      return $true
    }

    if ($shell -ne $null -and $TargetPid -ne 0) {
      try {
        $shell.AppActivate([int]$TargetPid) | Out-Null
        if (Wait-ForegroundWindow $WindowHandle 500) {
          return $true
        }
      } catch {
        # ignore and continue fallback flow
      }
    }

    [PiWindowsNotify]::SwitchToThisWindow($WindowHandle, $true) | Out-Null
    return (Wait-ForegroundWindow $WindowHandle 500)
  } finally {
    if ($attachedTarget) {
      [PiWindowsNotify]::AttachThreadInput($currentThread, $TargetThread, $false) | Out-Null
    }
    if ($attachedForeground) {
      [PiWindowsNotify]::AttachThreadInput($currentThread, $foregroundThread, $false) | Out-Null
    }
  }
}

function Invoke-WslJumpCallback([string]$Distro, [string]$NotifyScript, [string]$TmuxTarget, [string]$TmuxClientTty, [string]$TmuxContextBase64) {
  if ([string]::IsNullOrWhiteSpace($Distro) -or [string]::IsNullOrWhiteSpace($NotifyScript) -or [string]::IsNullOrWhiteSpace($TmuxTarget)) {
    return 0
  }

  try {
    # Do not pass stable targets (which contain '$') through a Linux shell.
    $wslArgs = @(
      '-d', $Distro, '--exec', '/usr/bin/env',
      ("PI_NOTIFY_TMUX_TARGET={0}" -f $TmuxTarget),
      ("PI_NOTIFY_TMUX_CLIENT_TTY={0}" -f $TmuxClientTty),
      ("PI_NOTIFY_TMUX_CONTEXT_BASE64={0}" -f $TmuxContextBase64),
      'bash', $NotifyScript, 'jump'
    )
    & wsl.exe @wslArgs | Out-Null
    return $LASTEXITCODE
  } catch {
    return 1
  }
}

function Start-JumpWorker(
  [string]$WslDistroBase64,
  [string]$WslNotifyScriptBase64,
  [string]$TmuxTargetBase64,
  [string]$TmuxClientTtyBase64,
  [string]$TmuxContextBase64,
  [string]$WtSessionBase64,
  [string]$TargetHwndBase64,
  [string]$TargetPidBase64,
  [string]$TargetProcessNameBase64,
  [string]$TargetProcessStartTicksBase64,
  [string]$TargetClassNameBase64
) {
  if ([string]::IsNullOrWhiteSpace($PSCommandPath)) {
    return 1
  }

  try {
    $workerArgs = @(
      '-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass',
      '-File', ('"{0}"' -f $PSCommandPath), '-Mode', 'jump'
    )
    $payload = @{
      WslDistroBase64 = $WslDistroBase64
      WslNotifyScriptBase64 = $WslNotifyScriptBase64
      TmuxTargetBase64 = $TmuxTargetBase64
      TmuxClientTtyBase64 = $TmuxClientTtyBase64
      TmuxContextBase64 = $TmuxContextBase64
      WtSessionBase64 = $WtSessionBase64
      TargetHwndBase64 = $TargetHwndBase64
      TargetPidBase64 = $TargetPidBase64
      TargetProcessNameBase64 = $TargetProcessNameBase64
      TargetProcessStartTicksBase64 = $TargetProcessStartTicksBase64
      TargetClassNameBase64 = $TargetClassNameBase64
    }
    foreach ($item in $payload.GetEnumerator()) {
      # Start-Process flattens the array into a command line; omit empty optional values.
      if ($item.Value) {
        $workerArgs += @(('-' + $item.Key), $item.Value)
      }
    }
    Start-Process -FilePath 'powershell.exe' -ArgumentList $workerArgs -WindowStyle Hidden | Out-Null
    return 0
  } catch {
    return 1
  }
}

if ($Mode -eq 'jump') {
  $wslDistro = (Decode-Base64Utf8 $WslDistroBase64).Trim()
  $wslNotifyScript = (Decode-Base64Utf8 $WslNotifyScriptBase64).Trim()
  $tmuxTarget = (Decode-Base64Utf8 $TmuxTargetBase64).Trim()
  $tmuxClientTty = (Decode-Base64Utf8 $TmuxClientTtyBase64).Trim()

  $parsedHwndValue = [int64]0
  $parsedPidValue = [uint32]0
  $hasTargetHwnd = [int64]::TryParse((Decode-Base64Utf8 $TargetHwndBase64).Trim(), [ref]$parsedHwndValue) -and $parsedHwndValue -ne 0
  $hasTargetPid = [uint32]::TryParse((Decode-Base64Utf8 $TargetPidBase64).Trim(), [ref]$parsedPidValue) -and $parsedPidValue -ne 0

  if ($hasTargetHwnd -and $hasTargetPid) {
    $expectedHwnd = New-Object System.IntPtr ($parsedHwndValue)
    $expectedProcessName = (Decode-Base64Utf8 $TargetProcessNameBase64).Trim()
    $expectedStartTicks = (Decode-Base64Utf8 $TargetProcessStartTicksBase64).Trim()
    $expectedClassName = (Decode-Base64Utf8 $TargetClassNameBase64).Trim()
    $verified = Test-VerifiedTargetWindow $expectedHwnd $parsedPidValue $expectedProcessName $expectedStartTicks $expectedClassName
    if ($verified -ne $null) {
      Invoke-WindowActivation $verified.Hwnd $verified.Pid $verified.Thread | Out-Null
    }
  }

  exit (Invoke-WslJumpCallback $wslDistro $wslNotifyScript $tmuxTarget $tmuxClientTty $TmuxContextBase64)
}

$title = Limit-Text (Decode-Base64Utf8 $TitleBase64).Trim() 63
$body = Limit-Text (Decode-Base64Utf8 $BodyBase64).Trim() 255
$iconPath = (Decode-Base64Utf8 $IconPathBase64).Trim()
$wtSession = (Decode-Base64Utf8 $WtSessionBase64).Trim()

# Capture originating terminal window identity BEFORE showing the toast so click handling
# can verify the exact window/process without stealing focus from unrelated foreground apps.
$originTarget = Resolve-OriginTerminalWindow $wtSession
$capturedTargetHwndBase64 = if ($originTarget -ne $null) { Encode-Base64Utf8 $originTarget.Hwnd } else { '' }
$capturedTargetPidBase64 = if ($originTarget -ne $null) { Encode-Base64Utf8 $originTarget.Pid } else { '' }
$capturedTargetProcessNameBase64 = if ($originTarget -ne $null) { Encode-Base64Utf8 $originTarget.ProcessName } else { '' }
$capturedTargetProcessStartTicksBase64 = if ($originTarget -ne $null) { Encode-Base64Utf8 $originTarget.StartTicks } else { '' }
$capturedTargetClassNameBase64 = if ($originTarget -ne $null) { Encode-Base64Utf8 $originTarget.ClassName } else { '' }

$titleIconHandle = [IntPtr]::Zero

# Rewrite the parent PowerShell window's title bar so it shows "Pi" + the pi logo instead of
# inheriting the default "Windows PowerShell" identity. Dispose the temporary Bitmap immediately
# and release the HICON in the top-level finally block; degrade cleanly if the icon is missing.
try {
  [Console]::Title = 'Pi'
  $consoleHwnd = [PiWindowsNotify]::GetConsoleWindow()
  $titleIconPath = Join-Path $PSScriptRoot 'assets/title-icon.png'
  if ($consoleHwnd -ne [IntPtr]::Zero -and (Test-Path -LiteralPath $titleIconPath)) {
    $titleBitmap = $null
    try {
      $titleBitmap = [System.Drawing.Bitmap]::FromFile($titleIconPath)
      $titleIconHandle = $titleBitmap.GetHicon()
    } finally {
      if ($titleBitmap -ne $null) {
        $titleBitmap.Dispose()
      }
    }
    if ($titleIconHandle -ne [IntPtr]::Zero) {
      [PiWindowsNotify]::SendMessage($consoleHwnd, [PiWindowsNotify]::WM_SETICON, [PiWindowsNotify]::ICON_BIG, $titleIconHandle) | Out-Null
      [PiWindowsNotify]::SendMessage($consoleHwnd, [PiWindowsNotify]::WM_SETICON, [PiWindowsNotify]::ICON_SMALL, $titleIconHandle) | Out-Null
    }
  }
} catch { }

# Self-register the pi AUMID so Windows attributes the Shell_NotifyIcon
# toast to "Pi" with the pi logo as source-app icon, instead of
# inheriting an AUMID from the calling context. HKCU writes are cheap and idempotent.
try {
  $aumidKey = "HKCU:\Software\Classes\AppUserModelId\$([PiWindowsNotify]::AppUserModelId)"
  if (-not (Test-Path -LiteralPath $aumidKey)) {
    New-Item -Path $aumidKey -Force | Out-Null
  }
  Set-ItemProperty -LiteralPath $aumidKey -Name 'DisplayName' -Value 'Pi'
  $aumidIcon = Join-Path $PSScriptRoot 'assets/title-icon.png'
  if (-not (Test-Path -LiteralPath $aumidIcon)) {
    $aumidIcon = $iconPath
  }
  if (-not [string]::IsNullOrWhiteSpace($aumidIcon) -and (Test-Path -LiteralPath $aumidIcon)) {
    Set-ItemProperty -LiteralPath $aumidKey -Name 'DisplayIcon' -Value "$aumidIcon,0"
  }
  Set-ItemProperty -LiteralPath $aumidKey -Name 'IconBackgroundColor' -Value '0'
  Set-ItemProperty -LiteralPath $aumidKey -Name 'ShowInSettings' -Value 0 -Type DWord
} catch {
  # Best-effort: fall through if HKCU is unavailable.
}

# Bind this PowerShell process to the AUMID so Shell_NotifyIcon
# attributes the toast to Pi.Notify.Notifier.
[PiWindowsNotify]::SetCurrentProcessExplicitAppUserModelID([PiWindowsNotify]::AppUserModelId) | Out-Null

$form = $null
$bitmap = $null
$iconHandle = [IntPtr]::Zero
$nid = New-Object PiWindowsNotify+NOTIFYICONDATA

try {
  $form = New-Object PiNotifyWindow
  $form.ShowInTaskbar = $false
  $form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
  $form.Opacity = 0
  $form.CallbackMessage = [int]([PiWindowsNotify]::WM_APP + 101)
  $form.Show()
  [System.Windows.Forms.Application]::DoEvents()

  $nid.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type][PiWindowsNotify+NOTIFYICONDATA])
  $nid.hWnd = $form.Handle
  $nid.uID = 4097
  $nid.uFlags = [PiWindowsNotify]::NIF_MESSAGE -bor [PiWindowsNotify]::NIF_ICON -bor [PiWindowsNotify]::NIF_TIP
  $nid.uCallbackMessage = [uint32]$form.CallbackMessage
  $nid.szTip = 'Pi'

  if (-not [string]::IsNullOrWhiteSpace($iconPath) -and (Test-Path -LiteralPath $iconPath)) {
    try {
      $bitmap = [System.Drawing.Bitmap]::FromFile($iconPath)
      $iconHandle = $bitmap.GetHicon()
      $nid.hIcon = $iconHandle
    } catch {
      if ($bitmap -ne $null) {
        $bitmap.Dispose()
        $bitmap = $null
      }
      if ($iconHandle -ne [IntPtr]::Zero) {
        [PiWindowsNotify]::DestroyIcon($iconHandle) | Out-Null
        $iconHandle = [IntPtr]::Zero
      }
      $nid.hIcon = [System.Drawing.SystemIcons]::Application.Handle
    }
  } else {
    $nid.hIcon = [System.Drawing.SystemIcons]::Application.Handle
  }

  if (-not [PiWindowsNotify]::Shell_NotifyIcon([PiWindowsNotify]::NIM_ADD, [ref]$nid)) {
    throw 'Shell_NotifyIcon NIM_ADD failed.'
  }

  $nid.uTimeoutOrVersion = [PiWindowsNotify]::NOTIFYICON_VERSION_4
  [PiWindowsNotify]::Shell_NotifyIcon([PiWindowsNotify]::NIM_SETVERSION, [ref]$nid) | Out-Null

  $nid.uFlags = [PiWindowsNotify]::NIF_INFO
  $nid.szInfoTitle = $title
  $nid.szInfo = $body
  $nid.dwInfoFlags = [PiWindowsNotify]::NIIF_USER -bor [PiWindowsNotify]::NIIF_LARGE_ICON
  $nid.hBalloonIcon = $nid.hIcon

  if (-not [PiWindowsNotify]::Shell_NotifyIcon([PiWindowsNotify]::NIM_MODIFY, [ref]$nid)) {
    throw 'Shell_NotifyIcon NIM_MODIFY failed.'
  }

  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while (-not $form.Clicked -and [DateTime]::UtcNow -lt $deadline) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 100
  }

  if (-not $form.Clicked) {
    exit 0
  }

  exit (Start-JumpWorker `
    $WslDistroBase64 `
    $WslNotifyScriptBase64 `
    $TmuxTargetBase64 `
    $TmuxClientTtyBase64 `
    $TmuxContextBase64 `
    $WtSessionBase64 `
    $capturedTargetHwndBase64 `
    $capturedTargetPidBase64 `
    $capturedTargetProcessNameBase64 `
    $capturedTargetProcessStartTicksBase64 `
    $capturedTargetClassNameBase64)
} catch {
  exit 1
} finally {
  if ($nid.hWnd -ne [IntPtr]::Zero) {
    [PiWindowsNotify]::Shell_NotifyIcon([PiWindowsNotify]::NIM_DELETE, [ref]$nid) | Out-Null
  }
  if ($form -ne $null) {
    $form.Close()
    $form.Dispose()
  }
  if ($bitmap -ne $null) {
    $bitmap.Dispose()
  }
  if ($iconHandle -ne [IntPtr]::Zero) {
    [PiWindowsNotify]::DestroyIcon($iconHandle) | Out-Null
  }
  if ($titleIconHandle -ne [IntPtr]::Zero) {
    [PiWindowsNotify]::DestroyIcon($titleIconHandle) | Out-Null
  }
}
