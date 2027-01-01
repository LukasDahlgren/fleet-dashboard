# Starts PowerShell on a Windows pseudo console and relays bytes on named pipes.
# PowerShell's own stdin is unreliable when Node starts this helper, so keys and output
# use FLEET_TERM_IN and FLEET_TERM_OUT. Resize arrives on FLEET_TERM_CTRL as JSON lines.
$ErrorActionPreference = 'Stop'
$cols = [int]($(if ($env:FLEET_TERM_COLS) { $env:FLEET_TERM_COLS } else { 80 }))
$rows = [int]($(if ($env:FLEET_TERM_ROWS) { $env:FLEET_TERM_ROWS } else { 24 }))
$cwd = if ($env:FLEET_TERM_CWD) { $env:FLEET_TERM_CWD } else { $HOME }
$ctrlName = $env:FLEET_TERM_CTRL
$inName = $env:FLEET_TERM_IN
$outName = $env:FLEET_TERM_OUT
if (-not $inName -or -not $outName) { throw 'terminal pipes are missing' }

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class FleetConPty {
  [StructLayout(LayoutKind.Sequential)]
  public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_ATTRIBUTES {
    public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize;
    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
    public int dwFlags; public short wShowWindow; public short cbReserved2;
    public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo; public IntPtr lpAttributeList;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern int ResizePseudoConsole(IntPtr hPC, COORD size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern void ClosePseudoConsole(IntPtr hPC);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, int nNumberOfBytesToRead, out int lpNumberOfBytesRead, IntPtr lpOverlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, int nNumberOfBytesToWrite, out int lpNumberOfBytesWritten, IntPtr lpOverlapped);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  public const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  public static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = new IntPtr(0x00020016);

  public static PROCESS_INFORMATION Start(int cols, int rows, string cwd, out IntPtr hPC, out IntPtr inWrite, out IntPtr outRead) {
    var sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(sa);
    sa.bInheritHandle = 1;
    IntPtr inRead, outWrite;
    if (!CreatePipe(out inRead, out inWrite, ref sa, 0) || !CreatePipe(out outRead, out outWrite, ref sa, 0)) {
      throw new InvalidOperationException("pipe " + Marshal.GetLastWin32Error());
    }
    var size = new COORD { X = (short)cols, Y = (short)rows };
    int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);
    if (hr != 0) throw new InvalidOperationException("CreatePseudoConsole " + hr);
    CloseHandle(inRead);
    CloseHandle(outWrite);

    IntPtr bytes = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
    IntPtr attr = Marshal.AllocHGlobal(bytes);
    if (!InitializeProcThreadAttributeList(attr, 1, 0, ref bytes)) {
      throw new InvalidOperationException("attr " + Marshal.GetLastWin32Error());
    }
    if (!UpdateProcThreadAttribute(attr, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) {
      throw new InvalidOperationException("attr update " + Marshal.GetLastWin32Error());
    }

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    // Without STARTF_USESTDHANDLES the child ignores the pseudo console, prints to this helper's stdout, and exits on the first write.
    si.StartupInfo.dwFlags = 0x00000100;
    si.lpAttributeList = attr;
    string shell = Environment.SystemDirectory + @"\WindowsPowerShell\v1.0\powershell.exe";
    var cmd = new StringBuilder("\"" + shell + "\" -NoLogo -NoExit");
    PROCESS_INFORMATION pi;
    if (!CreateProcess(shell, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi)) {
      throw new InvalidOperationException("CreateProcess " + Marshal.GetLastWin32Error());
    }
    return pi;
  }

  public static void Run(int cols, int rows, string cwd, string inName, string outName, string ctrlName) {
    IntPtr hPC, inWrite, outRead;
    var pi = Start(cols, rows, cwd, out hPC, out inWrite, out outRead);
    try {
      Relay(outRead, inWrite, pi.hProcess, hPC, inName, outName, ctrlName);
    } finally {
      ClosePseudoConsole(hPC);
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
      CloseHandle(inWrite);
      CloseHandle(outRead);
    }
  }

  public static void Relay(IntPtr output, IntPtr input, IntPtr process, IntPtr console, string inName, string outName, string ctrlName) {
    var stdout = new NamedPipeClientStream(".", outName, PipeDirection.Out);
    stdout.Connect(5000);
    var stdin = new NamedPipeClientStream(".", inName, PipeDirection.In);
    stdin.Connect(5000);
    var reader = new Thread(() => {
      var buf = new byte[4096];
      int n;
      try {
        while (ReadFile(output, buf, buf.Length, out n, IntPtr.Zero) && n > 0) {
          stdout.Write(buf, 0, n);
          stdout.Flush();
        }
      } catch {}
    });
    reader.IsBackground = true;
    reader.Start();

    if (!string.IsNullOrEmpty(ctrlName)) {
      var resize = new Thread(() => {
        try {
          using (var pipe = new NamedPipeClientStream(".", ctrlName, PipeDirection.In)) {
            pipe.Connect(3000);
            using (var text = new StreamReader(pipe, Encoding.UTF8)) {
              string line;
              while ((line = text.ReadLine()) != null) {
                int cols = 80, rows = 24;
                int a = line.IndexOf('[');
                int b = line.IndexOf(']');
                if (a < 0 || b < a) continue;
                var parts = line.Substring(a + 1, b - a - 1).Split(',');
                if (parts.Length < 2) continue;
                int.TryParse(parts[0], out cols);
                int.TryParse(parts[1], out rows);
                var size = new COORD { X = (short)cols, Y = (short)rows };
                ResizePseudoConsole(console, size);
              }
            }
          }
        } catch {}
      });
      resize.IsBackground = true;
      resize.Start();
    }

    var inBuf = new byte[4096];
    try {
      while (WaitForSingleObject(process, 0) != 0) {
        int n = stdin.Read(inBuf, 0, inBuf.Length);
        if (n <= 0) break;
        int wrote;
        WriteFile(input, inBuf, n, out wrote, IntPtr.Zero);
      }
    } catch {}
    WaitForSingleObject(process, 5000);
    try { stdin.Dispose(); } catch {}
    try { stdout.Dispose(); } catch {}
  }
}
"@

[FleetConPty]::Run($cols, $rows, $cwd, $inName, $outName, $ctrlName)
