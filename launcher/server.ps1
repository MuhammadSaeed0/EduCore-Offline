<#
  EduCore Offline launcher.

  Serves the app's files to this computer only, at http://localhost:<port>/, and opens them in a
  window of their own, in a browser profile of their own (Google Chrome, or Microsoft Edge).

  The app works on a database in that browser profile (the browser's private storage for this
  address), and after every change it saves a copy of it here, as an ordinary SQLite file in the
  folder next to the profile ("App-Data" beside "App"): clearing the browser's data leaves the copy,
  and the app offers to bring it back. Neither is ever in the app's files: copying or sending the
  app's folder carries no data, and every computer starts with an empty centre. Keep the port and
  the profile the same from one run to the next, or the data would seem lost (it stays under the old
  address or profile).

  The same folder remembers the activation: "activation.json" is the app's own note of its code, and
  "activation.key" is a key that says which computer this is. Windows seals the key to this computer
  (DPAPI), and it only ever signs what the app asks it to, so on another computer both files are
  worth nothing and the app asks for a code there.

  Stops by itself a few seconds after the app's window is closed. Opening it again while it runs
  brings the open window to the front.

  EduCore.cmd starts it like this:
    powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File server.ps1
      [-Root <app folder>] [-Port <port>] [-BrowserProfile <folder>]
  For checks: -NoBrowser serves the files only, until the process is ended;
  -ExtraBrowserArgs adds text to the browser's command line.

  This file must stay UTF-8 with a byte order mark: Windows PowerShell 5.1 reads it as ANSI
  otherwise, and the Arabic messages would come out garbled.
#>
param(
  # The built app, the folder holding index.html. Default: "app" next to this script's folder.
  [string]$Root,
  # The address is http://localhost:<Port>/. The data belongs to this address: keep it fixed.
  [ValidateRange(1024, 65535)]
  [int]$Port = 41731,
  # Where the browser keeps this copy's data. Default: %LOCALAPPDATA%\EduCore Offline\App
  [string]$BrowserProfile,
  [switch]$NoBrowser,
  [string]$ExtraBrowserArgs = ''
)

$ErrorActionPreference = 'Stop'
$appTitle = 'إدارة السنتر'

if (-not $Root) { $Root = Join-Path (Split-Path -Parent $PSScriptRoot) 'app' }
if (-not $BrowserProfile) { $BrowserProfile = Join-Path $env:LOCALAPPDATA 'EduCore Offline\App' }
$Root = [IO.Path]::GetFullPath($Root).TrimEnd('\')
$BrowserProfile = [IO.Path]::GetFullPath($BrowserProfile).TrimEnd('\')
$indexFile = Join-Path $Root 'index.html'
$url = 'http://localhost:{0}/' -f $Port
$dataFolder = Split-Path -Parent $BrowserProfile
$logFile = Join-Path $dataFolder ('launcher-{0}.log' -f $Port)
$pinFile = Join-Path $BrowserProfile 'educore-browser.txt'
# The copies of the data. Beside the profile, not in it, so clearing or deleting the profile leaves them.
$copyFolder = $BrowserProfile + '-Data'
$noteFile = Join-Path $copyFolder 'activation.json'
$keyFile = Join-Path $copyFolder 'activation.key'

# Keeps a path in one left-to-right piece inside an Arabic message.
function Format-Path([string]$Path) { [string][char]0x202A + $Path + [char]0x202C }

function Write-Log([string]$Message) {
  try {
    $line = '{0:yyyy-MM-dd HH:mm:ss} {1}{2}' -f (Get-Date), $Message, [Environment]::NewLine
    [IO.File]::AppendAllText($logFile, $line, [Text.Encoding]::UTF8)
  } catch { }
}

function Limit-Log {
  try {
    if ([IO.File]::Exists($logFile) -and (New-Object IO.FileInfo $logFile).Length -gt 256KB) {
      $tail = Get-Content -LiteralPath $logFile -Tail 200 -Encoding UTF8
      [IO.File]::WriteAllLines($logFile, [string[]]$tail, [Text.Encoding]::UTF8)
    }
  } catch { }
}

# The window runs hidden, so problems are told in a message box, in Arabic, right to left.
function Show-Problem([string]$Text) {
  Write-Log ('problem: ' + ($Text -replace '\s+', ' '))
  if ($NoBrowser) { [Console]::Error.WriteLine($Text); return }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    # An invisible window that stays on top, so the message is not hidden behind other windows.
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.FormBorderStyle = 'None'
    $owner.Opacity = 0
    $owner.StartPosition = 'CenterScreen'
    $owner.Size = New-Object System.Drawing.Size(1, 1)
    $owner.Show()
    $options = [System.Windows.Forms.MessageBoxOptions]::RtlReading -bor
      [System.Windows.Forms.MessageBoxOptions]::RightAlign
    [void][System.Windows.Forms.MessageBox]::Show($owner, $Text, $appTitle,
      [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning,
      [System.Windows.Forms.MessageBoxDefaultButton]::Button1, $options)
    $owner.Dispose()
  } catch { }
}

function Find-BrowserPath([string]$Name) {
  $exe = if ($Name -eq 'chrome') { 'chrome.exe' } else { 'msedge.exe' }
  $candidates = New-Object System.Collections.Generic.List[string]
  foreach ($key in @(
      "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exe",
      "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exe",
      "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\$exe")) {
    try {
      $value = (Get-ItemProperty -LiteralPath $key -ErrorAction Stop).'(default)'
      if ($value) { $candidates.Add($value.Trim().Trim('"')) }
    } catch { }
  }
  $folders = if ($Name -eq 'chrome') {
    @(@($env:ProgramFiles, 'Google\Chrome\Application'),
      @(${env:ProgramFiles(x86)}, 'Google\Chrome\Application'),
      @($env:LOCALAPPDATA, 'Google\Chrome\Application'))
  } else {
    @(@(${env:ProgramFiles(x86)}, 'Microsoft\Edge\Application'),
      @($env:ProgramFiles, 'Microsoft\Edge\Application'))
  }
  foreach ($pair in $folders) {
    if ($pair[0]) { $candidates.Add((Join-Path (Join-Path $pair[0] $pair[1]) $exe)) }
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and [IO.File]::Exists($candidate)) { return $candidate }
  }
  return $null
}

# Chrome first, else Edge. A profile keeps the browser it was made with, so installing Chrome
# later does not move a centre's data out from under Edge.
function Select-Browser {
  $pinned = $null
  try { if ([IO.File]::Exists($pinFile)) { $pinned = [IO.File]::ReadAllText($pinFile).Trim() } } catch { }
  $order = if ($pinned -eq 'edge') { @('edge', 'chrome') } else { @('chrome', 'edge') }
  foreach ($name in $order) {
    $path = Find-BrowserPath $name
    if ($path) {
      if ($pinned -ne $name) {
        try {
          [void][IO.Directory]::CreateDirectory($BrowserProfile)
          [IO.File]::WriteAllText($pinFile, $name)
        } catch { }
      }
      return @{ Name = $name; Path = $path }
    }
  }
  return $null
}

function Start-AppWindow($Browser) {
  [void][IO.Directory]::CreateDirectory($BrowserProfile)
  $arguments = ('--app={0} --user-data-dir="{1}" --no-first-run --no-default-browser-check' +
    ' --hide-crash-restore-bubble --start-maximized') -f $url, $BrowserProfile
  if ($ExtraBrowserArgs) { $arguments += ' ' + $ExtraBrowserArgs }
  return Start-Process -FilePath $Browser.Path -ArgumentList $arguments -PassThru
}

# The browser's main process for this profile; its helpers carry --type= on their command line.
function Get-ProfileBrowser {
  $pattern = '--user-data-dir="?' + [regex]::Escape($BrowserProfile) + '"?(\s|$)'
  $filter = "Name = 'chrome.exe' OR Name = 'msedge.exe'"
  try {
    $all = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -ErrorAction Stop)
  } catch {
    $all = @(Get-WmiObject -Class Win32_Process -Filter $filter -ErrorAction SilentlyContinue)
  }
  foreach ($process in $all) {
    $line = [string]$process.CommandLine
    if ($line -and $line -notmatch '\s--type=' -and $line -match $pattern) { return $process }
  }
  return $null
}

# Restores the browser's open window if it is minimized and brings it to the front. False when the
# browser has no window open, so a new one is opened instead. Plain Win32 calls: UI Automation cannot
# do this, as Chrome reports its window as one that cannot take focus.
function Show-OpenWindow([int]$ProcessId) {
  try {
    if (-not ('EduCore.AppWindow' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace EduCore {
  public static class AppWindow {
    delegate bool EnumWindowsProc(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint relation);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint thread, uint toThread, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    const uint GW_OWNER = 4;
    const int SW_RESTORE = 9;

    // The process's main window: the topmost one that is visible, titled and not owned by another
    // window. The browser's other top-level windows are hidden helpers, or bubbles it owns.
    public static IntPtr Find(int processId) {
      IntPtr found = IntPtr.Zero;
      EnumWindows(delegate(IntPtr window, IntPtr data) {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (owner != (uint)processId || !IsWindowVisible(window) ||
            GetWindow(window, GW_OWNER) != IntPtr.Zero || GetWindowTextLength(window) == 0) return true;
        found = window;
        return false;
      }, IntPtr.Zero);
      return found;
    }

    // True when the window ends up in front. A minimized window comes back as it was (maximized).
    public static bool Show(IntPtr window) {
      if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
      if (SetForegroundWindow(window) && InFront(window)) return true;
      // Windows brings a window forward only in answer to the person's own action. Opening the app
      // is one, but the right to answer it can get lost on the way here through cmd and PowerShell;
      // sharing input with the window in front for a moment gives it back.
      IntPtr front = GetForegroundWindow();
      uint unused;
      uint frontThread = front == IntPtr.Zero ? 0 : GetWindowThreadProcessId(front, out unused);
      uint thisThread = GetCurrentThreadId();
      bool attached = frontThread != 0 && frontThread != thisThread &&
        AttachThreadInput(thisThread, frontThread, true);
      try {
        BringWindowToTop(window);
        SetForegroundWindow(window);
      } finally {
        if (attached) AttachThreadInput(thisThread, frontThread, false);
      }
      return InFront(window);
    }

    // The switch completes in the window's own thread: give it a moment.
    static bool InFront(IntPtr window) {
      for (int i = 0; i < 10; i++) {
        if (GetForegroundWindow() == window) return true;
        Thread.Sleep(30);
      }
      return false;
    }
  }
}
'@
    }
    $window = [EduCore.AppWindow]::Find($ProcessId)
    if ($window -eq [IntPtr]::Zero) { return $false }
    if (-not [EduCore.AppWindow]::Show($window)) {
      Write-Log 'the open window is shown, but Windows kept another window in front of it'
    }
    return $true
  } catch {
    Write-Log ('could not bring the open window forward: ' + $_.Exception.Message)
    return $false
  }
}

# The answer of a run already serving this address, or $null when there is none.
function Get-RunningServer([string]$Query) {
  try {
    $request = [Net.WebRequest]::Create($url + '__educore' + $Query)
    $request.Proxy = $null
    $request.Timeout = 2000
    $reply = $request.GetResponse()
    try {
      $reader = New-Object IO.StreamReader($reply.GetResponseStream())
      $text = $reader.ReadToEnd()
      if ($text -like '*"app":"educore-offline"*') { return $text }
    } finally { $reply.Close() }
  } catch { }
  return $null
}

# Another run already serves this copy: show its window, or open one, and leave it to that run.
function Use-RunningServer([string]$Reply) {
  if ($NoBrowser) {
    Write-Output ('Already serving at ' + $url)
    exit 0
  }
  # That run names the browser it watches, which saves looking through every process (slow).
  $named = if ($Reply -match '"browser":(\d+)') { [int]$Matches[1] } else { 0 }
  if ($named -and (Show-OpenWindow $named)) {
    Write-Log 'already running: brought the open window to the front'
    exit 0
  }
  $open = Get-ProfileBrowser
  if ($open -and [int]$open.ProcessId -ne $named -and (Show-OpenWindow ([int]$open.ProcessId))) {
    Write-Log 'already running: brought the open window to the front'
    exit 0
  }
  $browser = Select-Browser
  if ($browser) {
    try { [void](Start-AppWindow $browser); Write-Log 'already running: opened a window' }
    catch { Write-Log ('could not open a window: ' + $_.Exception.Message) }
  }
  exit 0
}

# Cloudflare Pages' _headers file in the app folder: the "/*" block and per-path blocks.
function Read-HeaderRules {
  $rules = New-Object System.Collections.Generic.List[object]
  $file = Join-Path $Root '_headers'
  if (-not [IO.File]::Exists($file)) { return $rules }
  $current = $null
  foreach ($line in [IO.File]::ReadAllLines($file)) {
    $text = $line.Trim()
    if ($text -eq '' -or $text.StartsWith('#')) { continue }
    if ($line -match '^\S') {
      $current = @{ Pattern = $text; Headers = [ordered]@{} }
      $rules.Add($current)
      continue
    }
    $colon = $text.IndexOf(':')
    if ($current -and $colon -gt 0) {
      $current.Headers[$text.Substring(0, $colon).Trim()] = $text.Substring($colon + 1).Trim()
    }
  }
  return $rules
}

function Test-Rule([string]$Pattern, [string]$Path) {
  if ($Pattern.EndsWith('*')) {
    return $Path.StartsWith($Pattern.Substring(0, $Pattern.Length - 1), [StringComparison]::Ordinal)
  }
  return $Path -ceq $Pattern
}

function Get-RuleHeaders([string]$RequestPath, [string]$ServedPath) {
  $merged = [ordered]@{}
  foreach ($rule in $headerRules) {
    if ((Test-Rule $rule.Pattern $RequestPath) -or ($ServedPath -and (Test-Rule $rule.Pattern $ServedPath))) {
      foreach ($name in $rule.Headers.Keys) { $merged[$name] = $rule.Headers[$name] }
    }
  }
  return $merged
}

# The names a copy may have: the latest, one per earlier day, and those set aside (never removed).
$copyNames = '^educore(-old)?(-\d{4}-\d{2}-\d{2}(-\d{6})?)?\.sqlite3$'

$mimeTypes = @{
  '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'
  '.mjs' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'; '.map' = 'application/json; charset=utf-8'
  '.webmanifest' = 'application/manifest+json; charset=utf-8'; '.wasm' = 'application/wasm'
  '.woff2' = 'font/woff2'; '.woff' = 'font/woff'; '.ttf' = 'font/ttf'; '.otf' = 'font/otf'
  '.png' = 'image/png'; '.jpg' = 'image/jpeg'; '.jpeg' = 'image/jpeg'; '.gif' = 'image/gif'
  '.webp' = 'image/webp'; '.avif' = 'image/avif'; '.svg' = 'image/svg+xml'
  '.ico' = 'image/x-icon'; '.txt' = 'text/plain; charset=utf-8'
}

function Resolve-AppFile([string]$Path) {
  $relative = $Path.TrimStart('/')
  if ($relative -eq '') { return $indexFile }
  if ($relative -eq '_headers') { return $null }
  try {
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $relative.Replace('/', '\')))
  } catch { return $null }
  if (-not $full.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase)) { return $null }
  if ([IO.File]::Exists($full)) { return $full }
  # A page of the app gets the app itself; a missing file stays missing.
  if ([IO.Path]::GetExtension($relative)) { return $null }
  return $indexFile
}

function Write-Reply($Response, [int]$Status, [string]$Type, [byte[]]$Body, $Headers, [bool]$HeadOnly) {
  $Response.StatusCode = $Status
  $Response.ContentType = $Type
  foreach ($name in $Headers.Keys) { $Response.AddHeader($name, $Headers[$name]) }
  $Response.ContentLength64 = $Body.Length
  if (-not $HeadOnly -and $Body.Length -gt 0) { $Response.OutputStream.Write($Body, 0, $Body.Length) }
}

# Any website open on this computer can send requests to this address. Only the app's own page can
# add this header: for another site the browser asks leave first (OPTIONS), and gets none.
function Test-OwnPage($Request) {
  $origin = $Request.Headers['Origin']
  return $Request.Headers['X-EduCore-Copy'] -eq '1' -and (-not $origin -or $origin -eq $url.TrimEnd('/'))
}

# The copies of the data (src/app/local/copy/ in the app): /__educore/copy lists them, and
# /__educore/copy/<name> reads (GET), saves (PUT) or removes (DELETE) one.
function Send-CopyReply($Request, $Response, [string]$Path) {
  $noStore = @{ 'Cache-Control' = 'no-store' }
  $utf8 = [Text.Encoding]::UTF8
  if ($Path -eq '/__educore/copy') {
    $items = @()
    if ($Request.HttpMethod -eq 'GET' -and [IO.Directory]::Exists($copyFolder)) {
      $items = @(foreach ($found in (New-Object IO.DirectoryInfo $copyFolder).GetFiles('educore*.sqlite3')) {
          if ($found.Name -cmatch $copyNames -and $found.Length -gt 0) {
            '{{"name":"{0}","size":{1},"modified":"{2}"}}' -f $found.Name, $found.Length,
              $found.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture)
          }
        })
    }
    Write-Reply $Response 200 'application/json; charset=utf-8' ($utf8.GetBytes('[' + ($items -join ',') + ']')) $noStore $false
    return
  }
  $name = $Path.Substring('/__educore/copy/'.Length)
  if ($name -cnotmatch $copyNames) {
    Write-Reply $Response 400 'text/plain; charset=utf-8' ($utf8.GetBytes('Bad name')) $noStore $false
    return
  }
  $file = Join-Path $copyFolder $name
  switch ($Request.HttpMethod) {
    'GET' {
      if ([IO.File]::Exists($file)) {
        Write-Reply $Response 200 'application/octet-stream' ([IO.File]::ReadAllBytes($file)) $noStore $false
      } else {
        Write-Reply $Response 404 'text/plain; charset=utf-8' ($utf8.GetBytes('Not found')) $noStore $false
      }
    }
    'PUT' {
      Save-Whole $file $Request.InputStream $Request.ContentLength64
      Write-Reply $Response 200 'application/json; charset=utf-8' ($utf8.GetBytes('{}')) $noStore $false
    }
    'DELETE' {
      # Only the copies of earlier days are ever removed.
      if ($name -cnotmatch '^educore-\d') {
        Write-Reply $Response 403 'text/plain; charset=utf-8' ($utf8.GetBytes('Forbidden')) $noStore $false
        return
      }
      [IO.File]::Delete($file)
      Write-Reply $Response 200 'application/json; charset=utf-8' ($utf8.GetBytes('{}')) $noStore $false
    }
    default {
      Write-Reply $Response 405 'text/plain; charset=utf-8' ($utf8.GetBytes('Method not allowed')) $noStore $false
    }
  }
}

# Writes the whole file beside the old one, makes sure it reached the disk, and only then puts it in
# the old one's place: a power cut leaves the old copy or the new one, never half a file.
function Save-Whole([string]$File, [IO.Stream]$Content, [long]$Expected) {
  [void][IO.Directory]::CreateDirectory($copyFolder)
  $part = $File + '.part'
  $stream = New-Object IO.FileStream($part, [IO.FileMode]::Create, [IO.FileAccess]::Write)
  try {
    $Content.CopyTo($stream)
    $stream.Flush($true)
    $size = $stream.Length
  } finally { $stream.Dispose() }
  if ($size -lt 1 -or ($Expected -ge 0 -and $size -ne $Expected)) {
    [IO.File]::Delete($part)
    throw 'the file did not arrive whole'
  }
  # An antivirus or a sync program may hold the file for a moment.
  for ($attempt = 1; ; $attempt++) {
    try {
      if ([IO.File]::Exists($File)) {
        [IO.File]::Replace($part, $File, [NullString]::Value)
      } else {
        [IO.File]::Move($part, $File)
      }
      return
    } catch {
      if ($attempt -ge 5) { throw }
      Start-Sleep -Milliseconds 200
    }
  }
}

# The activation (src/app/core/computer.ts in the app): /__educore/activation reads (GET) or saves
# (PUT) the app's note, and /__educore/activation/sign (POST) signs 32 bytes with this computer's key.
function Send-ActivationReply($Request, $Response, [string]$Path) {
  $noStore = @{ 'Cache-Control' = 'no-store' }
  $utf8 = [Text.Encoding]::UTF8
  $action = $Request.HttpMethod
  if ($Path -ne '/__educore/activation') { $action += ' sign' }
  switch -CaseSensitive ($action) {
    'GET' {
      if ([IO.File]::Exists($noteFile)) {
        Write-Reply $Response 200 'application/json; charset=utf-8' ([IO.File]::ReadAllBytes($noteFile)) $noStore $false
      } else {
        Write-Reply $Response 404 'text/plain; charset=utf-8' ($utf8.GetBytes('Not found')) $noStore $false
      }
    }
    'PUT' {
      $size = $Request.ContentLength64
      if ($size -lt 1 -or $size -gt 8192) {
        Write-Reply $Response 400 'text/plain; charset=utf-8' ($utf8.GetBytes('Bad size')) $noStore $false
        return
      }
      Save-Whole $noteFile $Request.InputStream $size
      Write-Reply $Response 200 'application/json; charset=utf-8' ($utf8.GetBytes('{}')) $noStore $false
    }
    'POST sign' {
      if ($Request.ContentLength64 -ne 32) {
        Write-Reply $Response 400 'text/plain; charset=utf-8' ($utf8.GetBytes('Bad size')) $noStore $false
        return
      }
      $challenge = (New-Object IO.BinaryReader $Request.InputStream).ReadBytes(32)
      $key = Get-ComputerKey
      $signer = New-Object Security.Cryptography.ECDsaCng $key
      try {
        $signer.HashAlgorithm = [Security.Cryptography.CngAlgorithm]::Sha256
        $signature = $signer.SignData($challenge)
      } finally { $signer.Dispose() }
      # The blob is an 8-byte header, then the point's X and Y; 4 marks a plain point.
      $blob = $key.Export([Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
      $point = [byte[]](@(4) + $blob[8..71])
      $reply = '{{"key":"{0}","signature":"{1}"}}' -f [Convert]::ToBase64String($point), [Convert]::ToBase64String($signature)
      Write-Reply $Response 200 'application/json; charset=utf-8' ($utf8.GetBytes($reply)) $noStore $false
    }
    default {
      Write-Reply $Response 405 'text/plain; charset=utf-8' ($utf8.GetBytes('Method not allowed')) $noStore $false
    }
  }
}

# The key that says which computer this is, made the first time. Sealed to the computer and not to
# the Windows user, so a reset Windows password does not lose it.
$script:computerKey = $null
function Get-ComputerKey {
  if ($script:computerKey) { return $script:computerKey }
  Add-Type -AssemblyName System.Security
  $scope = [Security.Cryptography.DataProtectionScope]::LocalMachine
  $format = [Security.Cryptography.CngKeyBlobFormat]::EccPrivateBlob
  $purpose = [Text.Encoding]::UTF8.GetBytes('EduCore Offline activation')
  if ([IO.File]::Exists($keyFile)) {
    # A file that cannot be read now (an antivirus holding it) is an error, not a reason for a new key.
    $sealed = [IO.File]::ReadAllBytes($keyFile)
    try {
      $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $purpose, $scope)
      $script:computerKey = [Security.Cryptography.CngKey]::Import($plain, $format)
      return $script:computerKey
    } catch {
      # Sealed by another computer, or damaged: it can never open here. Kept aside, not deleted.
      Write-Log ('the activation key does not open on this computer: ' + $_.Exception.Message)
      [IO.File]::Move($keyFile, (Join-Path $copyFolder ('activation-old-{0:yyyyMMdd-HHmmssfff}.key' -f (Get-Date))))
    }
  }
  $options = New-Object Security.Cryptography.CngKeyCreationParameters
  $options.ExportPolicy = [Security.Cryptography.CngExportPolicies]::AllowPlaintextExport
  # No name, so Windows keeps no copy of it; a plain $null would arrive as an empty name.
  $made = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256, [NullString]::Value, $options)
  $sealed = [Security.Cryptography.ProtectedData]::Protect($made.Export($format), $purpose, $scope)
  Save-Whole $keyFile (New-Object IO.MemoryStream (, $sealed)) $sealed.Length
  $script:computerKey = $made
  return $made
}

function Send-Reply($Context) {
  $request = $Context.Request
  $response = $Context.Response
  try {
    $path = [Uri]::UnescapeDataString($request.Url.AbsolutePath)
    $headOnly = $request.HttpMethod -eq 'HEAD'
    if (-not $request.IsLocal) {
      Write-Reply $response 403 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Forbidden')) @{} $headOnly
      return
    }
    $isCopy = $path -eq '/__educore/copy' -or $path.StartsWith('/__educore/copy/', [StringComparison]::Ordinal)
    $isActivation = $path -eq '/__educore/activation' -or $path -eq '/__educore/activation/sign'
    if (($isCopy -or $isActivation) -and -not (Test-OwnPage $request)) {
      Write-Reply $response 403 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Forbidden')) @{ 'Cache-Control' = 'no-store' } $false
      return
    }
    if ($isCopy) { Send-CopyReply $request $response $path; return }
    if ($isActivation) { Send-ActivationReply $request $response $path; return }
    if ($request.HttpMethod -ne 'GET' -and -not $headOnly) {
      Write-Reply $response 405 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Method not allowed')) @{ Allow = 'GET, HEAD' } $false
      return
    }
    if ($path -eq '/__educore') {
      if ($request.QueryString['open']) { $script:graceUntil = $clock.Elapsed + [TimeSpan]::FromSeconds(30) }
      # "copy" tells the app that this launcher keeps copies of its data, and "activation" that it
      # remembers the activation (older ones do not).
      $marker = '{"app":"educore-offline","copy":1,"activation":1}'
      # The browser this run watches, for a second start to show. The marker itself must always
      # go out, or that start would take the port for taken by some other program.
      try {
        if ($script:tracked -and -not $script:tracked.HasExited) {
          $marker = '{"app":"educore-offline","copy":1,"activation":1,"browser":' + $script:tracked.Id + '}'
        }
      } catch { }
      Write-Reply $response 200 'application/json; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes($marker)) @{ 'Cache-Control' = 'no-store' } $headOnly
      return
    }
    $file = Resolve-AppFile $path
    if (-not $file) {
      Write-Reply $response 404 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes('Not found')) (Get-RuleHeaders $path $null) $headOnly
      return
    }
    $type = $mimeTypes[[IO.Path]::GetExtension($file)]
    if (-not $type) { $type = 'application/octet-stream' }
    $served = '/' + $file.Substring($Root.Length + 1).Replace('\', '/')
    Write-Reply $response 200 $type ([IO.File]::ReadAllBytes($file)) (Get-RuleHeaders $path $served) $headOnly
  } catch {
    # The browser drops requests it no longer needs (a page closing): nothing to report then.
    $dropped = $_.Exception -is [Net.HttpListenerException] -or
      $_.Exception.InnerException -is [Net.HttpListenerException]
    if (-not $dropped) {
      Write-Log ('request ' + $request.Url.AbsolutePath + ' failed: ' + $_.Exception.Message)
    }
    try { $response.StatusCode = 500 } catch { }
  } finally {
    try { $response.Close() } catch { }
  }
}

try { [void][IO.Directory]::CreateDirectory($dataFolder) } catch { }
Limit-Log

if (-not [IO.File]::Exists($indexFile)) {
  Show-Problem ("ملفات البرنامج ناقصة: الملف index.html غير موجود في الفولدر`n" + (Format-Path $Root) +
    "`n`nاستخرج كل محتويات ملف الضغط في فولدر واحد، ثم شغّل EduCore.cmd من داخل هذا الفولدر.")
  exit 1
}

$running = Get-RunningServer '?open=1'
if ($running) { Use-RunningServer $running }

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($url)
$listener.IgnoreWriteExceptions = $true
try {
  $listener.Start()
} catch {
  # Another run may have started a moment ago.
  Start-Sleep -Milliseconds 800
  $running = Get-RunningServer '?open=1'
  if ($running) { Use-RunningServer $running }
  Show-Problem ("لا يمكن تشغيل البرنامج لأن رقم المنفذ $Port على هذا الجهاز يستخدمه برنامج آخر." +
    "`nأغلق البرامج المفتوحة أو أعد تشغيل الجهاز، ثم حاول مرة أخرى.`n`n" + $_.Exception.Message)
  exit 1
}

$headerRules = Read-HeaderRules
$clock = [Diagnostics.Stopwatch]::StartNew()
# Until then the server waits for a browser window even when it sees none (it may be starting).
$script:graceUntil = [TimeSpan]::FromSeconds(30)
$tracked = $null

try {
  if ($NoBrowser) {
    Write-Log ('serving ' + $Root + ' at ' + $url + ' (no browser)')
    Write-Output ('Serving ' + $Root + ' at ' + $url)
  } else {
    $browser = Select-Browser
    if (-not $browser) {
      Show-Problem ('لم يجد البرنامج Google Chrome ولا Microsoft Edge على هذا الجهاز.' +
        "`nثبّت Google Chrome، ثم شغّل البرنامج مرة أخرى.")
      exit 1
    }
    try {
      $tracked = Start-AppWindow $browser
    } catch {
      Show-Problem ("تعذر فتح نافذة البرنامج في المتصفح.`n`n" + $_.Exception.Message)
      exit 1
    }
    Write-Log ('serving ' + $Root + ' at ' + $url + ' in ' + $browser.Name + ', profile ' + $BrowserProfile)
  }

  $lastSeen = $clock.Elapsed
  $nextCheck = [TimeSpan]::Zero
  $pending = $listener.GetContextAsync()
  while ($true) {
    if ($pending.Wait(500)) {
      $context = $pending.Result
      $pending = $listener.GetContextAsync()
      Send-Reply $context
    }
    if ($NoBrowser -or $clock.Elapsed -lt $nextCheck) { continue }
    $nextCheck = $clock.Elapsed + [TimeSpan]::FromSeconds(2)
    if ($tracked -and -not $tracked.HasExited) { $lastSeen = $clock.Elapsed; continue }
    # The process we started has ended: it may have handed over to a browser already open on
    # this profile, or the browser restarted itself. Look for whichever one now holds the profile.
    $found = Get-ProfileBrowser
    if ($found) {
      $tracked = Get-Process -Id ([int]$found.ProcessId) -ErrorAction SilentlyContinue
      $lastSeen = $clock.Elapsed
      continue
    }
    $tracked = $null
    if (($clock.Elapsed - $lastSeen).TotalSeconds -gt 6 -and $clock.Elapsed -gt $script:graceUntil) {
      Write-Log 'the window was closed: stopping'
      break
    }
  }
} catch {
  Write-Log ('stopped by an error: ' + $_.Exception.ToString())
  Show-Problem ("حدث خطأ غير متوقع أثناء تشغيل البرنامج، فتوقف.`n`n" + $_.Exception.Message +
    "`n`nالتفاصيل في الملف`n" + (Format-Path $logFile))
} finally {
  try { $listener.Stop(); $listener.Close() } catch { }
}
