param(
  [string]$KcoRoot = $env:KCO_ROOT,
  [int]$GamePort = 3022,
  [int]$KcpsPort = 65511,
  [string]$Token = "",
  [string]$WorkDir = "",
  [string]$SeedDb = "",
  [switch]$Chs,
  [switch]$Headless,
  [switch]$Offscreen,
  [switch]$WaitReady,
  [switch]$Stop
)

$ErrorActionPreference = "Stop"

$SandboxRoot = $PSScriptRoot
$ResolvedWorkDir = if ([string]::IsNullOrWhiteSpace($WorkDir)) {
  Join-Path $SandboxRoot ".runtime\default"
} else {
  [System.IO.Path]::GetFullPath($WorkDir)
}
$PidsFile = Join-Path $ResolvedWorkDir "pids.json"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Stop-ProcessTree {
  param([int]$TargetPid)
  if ($TargetPid -le 0) { return }
  $proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
  if (-not $proc) { return }
  try {
    & taskkill.exe /PID $TargetPid /T /F 2>$null | Out-Null
  } catch {}
  try {
    if (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) {
      Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}

function Stop-SandboxProcesses {
  if (-not (Test-Path -LiteralPath $PidsFile)) { return }
  try {
    $info = Get-Content -LiteralPath $PidsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in @($info.browserPid, $info.serverPid)) {
      if ($null -ne $p -and [int]$p -gt 0) {
        Stop-ProcessTree -TargetPid ([int]$p)
      }
    }
  } catch {}
  Remove-Item -LiteralPath $PidsFile -Force -ErrorAction SilentlyContinue
}

function Test-PathInside {
  param([string]$ChildPath, [string]$ParentPath)
  $childFull = [System.IO.Path]::GetFullPath($ChildPath).TrimEnd('\', '/') + '\'
  $parentFull = [System.IO.Path]::GetFullPath($ParentPath).TrimEnd('\', '/') + '\'
  return $childFull.StartsWith($parentFull, [System.StringComparison]::OrdinalIgnoreCase)
}

function Start-DetachedProcess {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string]$Arguments,
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [Parameter(Mandatory = $true)][string]$StdOutPath,
    [Parameter(Mandatory = $true)][string]$StdErrPath,
    [switch]$NoWindow
  )
  if (-not ("KcoSandbox.DetachedLauncher" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace KcoSandbox {
  public static class DetachedLauncher {
    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint FILE_SHARE_DELETE = 0x00000004;
    private const uint OPEN_EXISTING = 3;
    private const uint CREATE_ALWAYS = 2;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
    private static readonly IntPtr INVALID_HANDLE_VALUE = (IntPtr)(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES {
      public int nLength;
      public IntPtr lpSecurityDescriptor;
      [MarshalAs(UnmanagedType.Bool)]
      public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOW {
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

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOEXW {
      public STARTUPINFOW StartupInfo;
      public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(
      string lpFileName, uint dwDesiredAccess, uint dwShareMode,
      ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition,
      uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(
      IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(
      IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute,
      IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
      string lpApplicationName, string lpCommandLine,
      IntPtr lpProcessAttributes, IntPtr lpThreadAttributes,
      bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment,
      string lpCurrentDirectory, ref STARTUPINFOEXW lpStartupInfo,
      out PROCESS_INFORMATION lpProcessInformation);

    public static int Start(string filePath, string arguments, string workingDir, string stdoutPath, string stderrPath, bool noWindow) {
      var sa = new SECURITY_ATTRIBUTES {
        nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
        lpSecurityDescriptor = IntPtr.Zero,
        bInheritHandle = true
      };
      IntPtr hIn = INVALID_HANDLE_VALUE;
      IntPtr hOut = INVALID_HANDLE_VALUE;
      IntPtr hErr = INVALID_HANDLE_VALUE;
      IntPtr attrList = IntPtr.Zero;
      GCHandle pinnedHandles = default(GCHandle);
      bool attrInit = false;
      try {
        uint share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
        hIn = CreateFileW("NUL", GENERIC_READ, share, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hIn == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error());
        hOut = CreateFileW(stdoutPath, GENERIC_WRITE, share, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hOut == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error());
        hErr = CreateFileW(stderrPath, GENERIC_WRITE, share, ref sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hErr == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error());

        IntPtr lpSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
        attrList = Marshal.AllocHGlobal(lpSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        attrInit = true;

        IntPtr[] handleList = new IntPtr[] { hIn, hOut, hErr };
        pinnedHandles = GCHandle.Alloc(handleList, GCHandleType.Pinned);
        if (!UpdateProcThreadAttribute(
          attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
          pinnedHandles.AddrOfPinnedObject(), (IntPtr)(handleList.Length * IntPtr.Size),
          IntPtr.Zero, IntPtr.Zero)) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        var si = new STARTUPINFOEXW();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEXW));
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = hIn;
        si.StartupInfo.hStdOutput = hOut;
        si.StartupInfo.hStdError = hErr;
        si.lpAttributeList = attrList;

        string cmdLine = "\"" + filePath + "\"" + (string.IsNullOrEmpty(arguments) ? "" : " " + arguments);
        uint flags = EXTENDED_STARTUPINFO_PRESENT | (noWindow ? CREATE_NO_WINDOW : 0u);
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, workingDir, ref si, out pi)) {
          throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return pi.dwProcessId;
      } finally {
        if (pinnedHandles.IsAllocated) pinnedHandles.Free();
        if (attrInit) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (hIn != INVALID_HANDLE_VALUE) CloseHandle(hIn);
        if (hOut != INVALID_HANDLE_VALUE) CloseHandle(hOut);
        if (hErr != INVALID_HANDLE_VALUE) CloseHandle(hErr);
      }
    }
  }
}
"@
  }
  $childPid = [KcoSandbox.DetachedLauncher]::Start($FilePath, $Arguments, $WorkingDirectory, $StdOutPath, $StdErrPath, [bool]$NoWindow)
  return [System.Diagnostics.Process]::GetProcessById($childPid)
}

function Invoke-WithEnv {
  param(
    [hashtable]$EnvMap,
    [scriptblock]$Action
  )
  $saved = @{}
  foreach ($kv in $EnvMap.GetEnumerator()) {
    $saved[$kv.Key] = [Environment]::GetEnvironmentVariable($kv.Key, "Process")
    [Environment]::SetEnvironmentVariable($kv.Key, [string]$kv.Value, "Process")
  }
  try {
    return (& $Action)
  } finally {
    foreach ($kv in $saved.GetEnumerator()) {
      [Environment]::SetEnvironmentVariable($kv.Key, $kv.Value, "Process")
    }
  }
}

if ($Stop) {
  Stop-SandboxProcesses
  Write-Output "kco-sandbox stopped (workDir: $ResolvedWorkDir)."
  exit 0
}

if ([string]::IsNullOrWhiteSpace($KcoRoot)) {
  throw "KCO root directory is required. Pass -KcoRoot <path> or set the KCO_ROOT environment variable (e.g. `$env:KCO_ROOT = 'C:\path\to\KCO')."
}
$ResolvedKcoRoot = [System.IO.Path]::GetFullPath($KcoRoot)
if (-not (Test-Path -LiteralPath $ResolvedKcoRoot)) {
  throw "KCO root directory not found: $ResolvedKcoRoot"
}
if (Test-PathInside -ChildPath $ResolvedWorkDir -ParentPath $ResolvedKcoRoot) {
  throw "Refusing to place WorkDir inside KcoRoot (zero-write guarantee): $ResolvedWorkDir"
}
if ($GamePort -le 0 -or $GamePort -gt 65535 -or $KcpsPort -le 0 -or $KcpsPort -gt 65535) {
  throw "Invalid port configuration: GamePort=$GamePort, KcpsPort=$KcpsPort"
}
if ($GamePort -eq $KcpsPort) {
  throw "GamePort and KcpsPort must be different ($GamePort)."
}

$GameDir = Join-Path $ResolvedKcoRoot "game"
$NodeExe = Join-Path $ResolvedKcoRoot "runtime\node\node.exe"
if (-not (Test-Path -LiteralPath $NodeExe)) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw "Missing Node.js executable: $NodeExe (and 'node' not found in PATH)"
  }
  $NodeExe = $nodeCmd.Source
}
$TsxCli = Join-Path $GameDir "node_modules\tsx\dist\cli.mjs"
$ElectronExe = Join-Path $ResolvedKcoRoot "tools\browser\node_modules\electron\dist\electron.exe"
$BackendEntry = Join-Path $SandboxRoot "backend\entry.ts"
$ShellDir = Join-Path $SandboxRoot "shell"
$ShellEntry = Join-Path $ShellDir "main.cjs"

if (-not (Test-Path -LiteralPath $TsxCli)) { throw "Missing KCO tsx CLI: $TsxCli" }
if (-not (Test-Path -LiteralPath $ElectronExe)) { throw "Missing KCO Electron executable: $ElectronExe" }
if (-not (Test-Path -LiteralPath $BackendEntry)) { throw "Missing sandbox backend entry: $BackendEntry" }
if (-not (Test-Path -LiteralPath $ShellEntry)) { throw "Missing sandbox Electron shell entry: $ShellEntry" }

# Stop any prior sandbox instance bound to this WorkDir
Stop-SandboxProcesses

# Prepare isolated workspace and clean vanilla mod-isolation files (ZERO writes into KcoRoot)
$ModPackDir = Join-Path $ResolvedWorkDir "mod-packs"
$BrowserProfileDir = Join-Path $ResolvedWorkDir "browser-profile"
$ShutterFile = Join-Path $ResolvedWorkDir "shutter-settings.json"
$GameplayModFile = Join-Path $ResolvedWorkDir "gameplay-mods.json"
$UnknownLogFile = Join-Path $ResolvedWorkDir "unknown-api.jsonl"
$ServerOutLog = Join-Path $ResolvedWorkDir "server.out.log"
$ServerErrLog = Join-Path $ResolvedWorkDir "server.err.log"
$BrowserOutLog = Join-Path $ResolvedWorkDir "browser.out.log"
$BrowserErrLog = Join-Path $ResolvedWorkDir "browser.err.log"
$DbPath = Join-Path $ResolvedWorkDir "save.sqlite"

New-Item -ItemType Directory -Path $ResolvedWorkDir -Force | Out-Null
New-Item -ItemType Directory -Path $ModPackDir -Force | Out-Null
New-Item -ItemType Directory -Path $BrowserProfileDir -Force | Out-Null

if (-not (Test-Path -LiteralPath $ShutterFile)) {
  [System.IO.File]::WriteAllText($ShutterFile, '{"shutterEnabled":false}', $Utf8NoBom)
}
if (-not (Test-Path -LiteralPath $GameplayModFile)) {
  $defaultMods = @'
{
  "schemaVersion": 1,
  "workshop": { "enabled": false, "consumeEquipment": true, "allEquipment": false },
  "seasonalExchangeLimits": false,
  "guaranteedRescue": false,
  "easyMode": false,
  "tripleMaterialRecovery": false,
  "tripleRepairSpeed": false,
  "tripleExpeditionSpeed": false,
  "preserveAircraftProficiency": false,
  "practice": { "consumeSupply": true, "aircraftLoss": true, "proficiencyLoss": true }
}
'@
  [System.IO.File]::WriteAllText($GameplayModFile, $defaultMods, $Utf8NoBom)
}

# Copy seed DB cleanly into WorkDir\save.sqlite without ever mutating the seed
$SeedSource = ""
if (-not [string]::IsNullOrWhiteSpace($SeedDb)) {
  $resolvedSeed = [System.IO.Path]::GetFullPath($SeedDb)
  if (-not (Test-Path -LiteralPath $resolvedSeed -PathType Leaf)) {
    throw "SeedDb file not found: $resolvedSeed"
  }
  if (-not $resolvedSeed.Equals($DbPath, [System.StringComparison]::OrdinalIgnoreCase)) {
    foreach ($suffix in @("-wal", "-shm")) {
      $sidecar = "$DbPath$suffix"
      if (Test-Path -LiteralPath $sidecar) {
        Remove-Item -LiteralPath $sidecar -Force -ErrorAction SilentlyContinue
      }
    }
    Copy-Item -LiteralPath $resolvedSeed -Destination $DbPath -Force
    $SeedSource = $resolvedSeed
  }
} elseif (-not (Test-Path -LiteralPath $DbPath)) {
  $seedCandidates = @(
    (Join-Path $ResolvedKcoRoot "game\.local\kcps-sandbox\save.sqlite"),
    (Join-Path $ResolvedKcoRoot "saves\save.sqlite"),
    (Join-Path $ResolvedKcoRoot "game\.local\save.sqlite")
  )
  foreach ($candidate in $seedCandidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      Copy-Item -LiteralPath $candidate -Destination $DbPath -Force
      $SeedSource = $candidate
      break
    }
  }
}

$chsFlag = if ($Chs) { "1" } else { "0" }
$headlessFlag = if ($Headless) { "1" } else { "0" }
$offscreenFlag = if ($Offscreen) { "1" } else { "0" }

# Start external sandbox backend (delegates runtime to KCO's node + tsx)
$serverEnv = @{
  KCO_ROOT = $ResolvedKcoRoot
  HOST = "127.0.0.1"
  PORT = "$GamePort"
  SANDBOX_WORK_DIR = $ResolvedWorkDir
  KANCOLLE_DB_PATH = $DbPath
  KANCOLLE_UNKNOWN_LOG = $UnknownLogFile
  KANCOLLE_SYNTHETIC_EVENTS = "1"
  KANCOLLE_TEST_MUTE = "1"
  KANCOLLE_GAMEPLAY_MOD_FILE = $GameplayModFile
  KANCOLLE_MOD_PACK_ROOT = $ModPackDir
  KANCOLLE_SHUTTER_SETTINGS_PATH = $ShutterFile
  SANDBOX_CHS = $chsFlag
}

$serverProc = Invoke-WithEnv -EnvMap $serverEnv -Action {
  Start-DetachedProcess -FilePath $NodeExe `
    -Arguments "node_modules/tsx/dist/cli.mjs `"$BackendEntry`"" `
    -WorkingDirectory $GameDir `
    -StdOutPath $ServerOutLog `
    -StdErrPath $ServerErrLog `
    -NoWindow
}

# Wait for backend HTTP readiness (/ __sandbox/contract or /__sandbox/kcps/status)
$serverReady = $false
$contractData = $null
for ($i = 0; $i -lt 60; $i++) {
  if ($serverProc.HasExited) { break }
  try {
    $contractData = Invoke-RestMethod -Uri "http://127.0.0.1:$GamePort/__sandbox/contract" -TimeoutSec 2
    $serverReady = $true
    break
  } catch {
    try {
      $probe = Invoke-WebRequest -Uri "http://127.0.0.1:$GamePort/__sandbox/kcps/status" -UseBasicParsing -TimeoutSec 2
      if ($probe.StatusCode -eq 200) {
        $serverReady = $true
        break
      }
    } catch {}
    Start-Sleep -Milliseconds 300
  }
}

if (-not $serverReady) {
  Stop-ProcessTree -TargetPid $serverProc.Id
  $errText = if (Test-Path -LiteralPath $ServerErrLog) { Get-Content -LiteralPath $ServerErrLog -Raw -Encoding UTF8 } else { "" }
  $outText = if (Test-Path -LiteralPath $ServerOutLog) { Get-Content -LiteralPath $ServerOutLog -Raw -Encoding UTF8 } else { "" }
  throw "kco-sandbox backend failed to start on port $GamePort.`nSTDERR:`n$errText`nSTDOUT:`n$outText"
}

# Start external Electron shell (reuses KCO's electron.exe binary)
$browserEnv = @{
  KC_GAME_URL = "http://127.0.0.1:$GamePort/"
  KC_KCPS_PORT = "$KcpsPort"
  KC_KCPS_TOKEN = $Token
  KC_BROWSER_PROFILE = $BrowserProfileDir
  SANDBOX_WORK_DIR = $ResolvedWorkDir
  KC_HEADLESS = $headlessFlag
  KC_OFFSCREEN = $offscreenFlag
  KC_MUTE = "1"
  KC_CHS = $chsFlag
}

$browserProc = Invoke-WithEnv -EnvMap $browserEnv -Action {
  Start-DetachedProcess -FilePath $ElectronExe `
    -Arguments "`"$ShellEntry`"" `
    -WorkingDirectory $ShellDir `
    -StdOutPath $BrowserOutLog `
    -StdErrPath $BrowserErrLog
}

$pidsPayload = [ordered]@{
  startedAt = (Get-Date).ToString("o")
  kcoRoot = $ResolvedKcoRoot
  workDir = $ResolvedWorkDir
  gamePort = $GamePort
  kcpsPort = $KcpsPort
  dbPath = $DbPath
  chs = [bool]$Chs
  headless = [bool]$Headless
  offscreen = [bool]$Offscreen
  serverPid = $serverProc.Id
  browserPid = $browserProc.Id
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($PidsFile, $pidsPayload, $Utf8NoBom)

$bridgeReady = $false
if ($WaitReady) {
  for ($i = 0; $i -lt 80; $i++) {
    if ($browserProc.HasExited) { break }
    try {
      $st = Invoke-RestMethod -Uri "http://127.0.0.1:$KcpsPort/__sandbox/status" -TimeoutSec 2
      $backendOk = $false
      if ($st.backend) {
        if ($st.backend.ok -eq $true) {
          $backendOk = $true
        } elseif ($st.backend.kcps -and $st.backend.kcps.ok -eq $true) {
          $backendOk = $true
        }
      }
      if ($backendOk -and $st.stageRect -and $st.stageRect.width -ge 300) {
        $bridgeReady = $true
        break
      }
    } catch {}
    Start-Sleep -Milliseconds 300
  }
  if ($browserProc.HasExited) {
    Stop-ProcessTree -TargetPid $serverProc.Id
    Remove-Item -LiteralPath $PidsFile -Force -ErrorAction SilentlyContinue
    $bErr = if (Test-Path -LiteralPath $BrowserErrLog) { Get-Content -LiteralPath $BrowserErrLog -Raw -Encoding UTF8 } else { "" }
    throw "kco-sandbox Electron shell exited prematurely (exit code $($browserProc.ExitCode)).`n$bErr"
  }
  if (-not $bridgeReady) {
    Write-Warning "kcps-terminal started on port $KcpsPort, but game stage may still be loading."
  }
}

$contractSummary = "unavailable"
if ($null -ne $contractData) {
  $okField = if ($null -ne $contractData.ok) { [bool]$contractData.ok } else { $true }
  $schemaVer = if ($null -ne $contractData.schemaVersion) { "schema v$($contractData.schemaVersion)" } else { "schema unknown" }
  $missingExports = if ($contractData.missingExports) { @($contractData.missingExports).Count } else { 0 }
  $missingTables = if ($contractData.missingTables) { @($contractData.missingTables).Count } else { 0 }
  $missingCols = if ($contractData.missingColumns) { @($contractData.missingColumns).Count } else { 0 }
  $warnCount = if ($contractData.warnings) { @($contractData.warnings).Count } else { 0 }
  $totalMissing = $missingExports + $missingTables + $missingCols
  if ($okField -and $totalMissing -eq 0) {
    $contractSummary = "OK ($schemaVer, warnings=$warnCount)"
  } else {
    $contractSummary = "WARN ok=$okField ($schemaVer, missingExports=$missingExports, missingTables=$missingTables, missingColumns=$missingCols, warnings=$warnCount)"
  }
}

$stopCmd = "powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Stop"
if (-not [string]::IsNullOrWhiteSpace($WorkDir)) {
  $stopCmd += " -WorkDir `"$ResolvedWorkDir`""
}

$seedNote = if ($SeedSource) { " (seeded from $SeedSource)" } else { "" }

Write-Output "kco-sandbox started (zero-write external mode):"
Write-Output "  KCO Root      : $ResolvedKcoRoot"
Write-Output "  Work Dir      : $ResolvedWorkDir"
Write-Output "  Sandbox DB    : $DbPath$seedNote"
Write-Output "  Mode          : CHS=$chsFlag Headless=$headlessFlag Offscreen=$offscreenFlag"
Write-Output "  Game Server   : http://127.0.0.1:$GamePort  (PID $($serverProc.Id))"
Write-Output "  KCPS Terminal : http://127.0.0.1:$KcpsPort  (PID $($browserProc.Id))"
Write-Output "  Contract      : $contractSummary"
if ($WaitReady) {
  Write-Output "  Stage Ready   : $bridgeReady"
}
Write-Output "  Stop Command  : $stopCmd"
