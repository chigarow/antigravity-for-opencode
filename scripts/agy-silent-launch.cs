using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>
/// Tiny Windows GUI-subsystem (`winexe`) process launcher that runs `agy.exe`
/// (and its entire child/hook/MCP process tree) on a private, non-visible Win32
/// desktop (`OpenChamberAgyHidden`) with `CREATE_NO_WINDOW` + `SW_HIDE` and a
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object.
///
/// Why: even when Node spawns `agy.exe` with `windowsHide: true`, child commands
/// spawned inside `agy.exe` (such as `cmd /c` hooks, `conhost.exe` pseudo-consoles,
/// or `uvx.exe`/`python.exe` helpers) can briefly flash a console window on the
/// user's interactive desktop (`WinSta0\Default`). Assigning `lpDesktop` to a
/// hidden desktop makes it physically impossible for ANY process in the tree to
/// flash a visible window on the user's screen while keeping stdio pipes, files,
/// networking, MCP servers, and exit codes 100% intact.
/// </summary>
internal static class AgySilentLaunch
{
    private const string HiddenDesktopName = "OpenChamberAgyHidden";

    private const uint GENERIC_ALL = 0x10000000;
    private const uint STARTF_USESHOWWINDOW = 0x00000001;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const short SW_HIDE = 0;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint INFINITE = 0xFFFFFFFF;

    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateDesktop(
        string lpszDesktop,
        IntPtr lpszDevice,
        IntPtr pDevmode,
        uint dwFlags,
        uint dwDesiredAccess,
        IntPtr lpsa);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktop(
        string lpszDesktop,
        uint dwFlags,
        bool fInherit,
        uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    private static string QuoteArg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) == -1)
        {
            return arg;
        }
        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static string ResolveOnPath(string command)
    {
        if (string.IsNullOrEmpty(command)) return command;
        if (command.IndexOfAny(new[] { '\\', '/', ':' }) >= 0)
        {
            return command;
        }
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        string[] exts = command.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? new[] { "" }
            : new[] { ".exe", "" };
        foreach (string rawDir in pathEnv.Split(';'))
        {
            string dir = rawDir.Trim().Trim('"');
            if (string.IsNullOrEmpty(dir)) continue;
            foreach (string ext in exts)
            {
                try
                {
                    string candidate = Path.Combine(dir, command + ext);
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                }
            }
        }
        return command;
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0)
        {
            Console.Error.WriteLine("agy-silent-launch: missing target executable");
            return 2;
        }

        string target = ResolveOnPath(args[0]);
        var cmdLine = new StringBuilder();
        cmdLine.Append(QuoteArg(target));
        for (int i = 1; i < args.Length; i++)
        {
            cmdLine.Append(' ');
            cmdLine.Append(QuoteArg(args[i]));
        }

        IntPtr hDesktop = IntPtr.Zero;
        IntPtr hJob = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try
        {
            // Open or create a private non-visible desktop in the current window station.
            // If desktop creation is denied in a restricted sandbox, gracefully fall back to
            // CREATE_NO_WINDOW + SW_HIDE on the current desktop.
            hDesktop = OpenDesktop(HiddenDesktopName, 0, false, GENERIC_ALL);
            if (hDesktop == IntPtr.Zero)
            {
                hDesktop = CreateDesktop(HiddenDesktopName, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
            }

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
            si.wShowWindow = SW_HIDE;
            si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
            si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
            si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
            if (hDesktop != IntPtr.Zero)
            {
                si.lpDesktop = HiddenDesktopName;
            }

            uint flags = CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
            bool ok = CreateProcess(
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                flags,
                IntPtr.Zero,
                Environment.CurrentDirectory,
                ref si,
                out pi);

            if (!ok)
            {
                int winErr = Marshal.GetLastWin32Error();
                if (winErr == 2)
                {
                    Console.Error.WriteLine("agy: not found (CreateProcess error 2: " + new Win32Exception(winErr).Message + ")");
                    return 127;
                }
                Console.Error.WriteLine("agy-silent-launch: CreateProcess failed (" + winErr + "): " + new Win32Exception(winErr).Message);
                return 1;
            }

            // Attach child tree to a kill-on-close Job Object so terminating this launcher
            // cleanly terminates agy.exe and any child hooks/MCP servers.
            hJob = CreateJobObject(IntPtr.Zero, null);
            if (hJob != IntPtr.Zero)
            {
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if (SetInformationJobObject(
                    hJob,
                    JobObjectExtendedLimitInformation,
                    ref jeli,
                    (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                {
                    AssignProcessToJobObject(hJob, pi.hProcess);
                }
            }

            ResumeThread(pi.hThread);
            WaitForSingleObject(pi.hProcess, INFINITE);

            uint exitCode = 1;
            if (!GetExitCodeProcess(pi.hProcess, out exitCode))
            {
                exitCode = 1;
            }
            return unchecked((int)exitCode);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("agy-silent-launch: " + ex.Message);
            if (pi.hProcess != IntPtr.Zero)
            {
                try { TerminateProcess(pi.hProcess, 1); } catch { }
            }
            return 1;
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hJob != IntPtr.Zero) CloseHandle(hJob);
            if (hDesktop != IntPtr.Zero) CloseDesktop(hDesktop);
        }
    }
}
