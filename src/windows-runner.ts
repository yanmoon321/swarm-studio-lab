// A fresh Node process per Windows attempt. Set up the job before launching the CLI so
// even an immediate exit cannot orphan grandchildren. Only this runner owns a handle.
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'

const attach = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -Name Attempt -Namespace Workflow -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int info, IntPtr data, int size);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint flags);
'@
$owner = [Diagnostics.Process]::GetProcessById(${process.pid}).Handle
$job = [Workflow.Attempt]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { exit 1 }
# JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags at byte 16.
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$buffer = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
[Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size), 0, $buffer, $size)
[Runtime.InteropServices.Marshal]::WriteInt32($buffer, 16, 0x2000) # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
if (![Workflow.Attempt]::SetInformationJobObject($job, 9, $buffer, $size)) { exit 2 }
$copy = [IntPtr]::Zero
if (![Workflow.Attempt]::DuplicateHandle([IntPtr](-1), $job, $owner, [ref]$copy, 0, $false, 2)) { exit 3 }
if (![Workflow.Attempt]::AssignProcessToJobObject($job, $owner)) { exit 4 }
`
const shell = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const scope = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', attach], {
  windowsHide: true,
  timeout: 10000,
  stdio: 'ignore',
})
if (scope.status !== 0) process.send?.({ unscoped: true })
const [exe, ...args] = process.argv.slice(2)
// Pass arguments, prompt and output handles through Node, never through the shell.
const child = spawn(exe, args, { windowsHide: true, stdio: 'inherit' })
child.once('error', (error) => {
  console.error(error.message)
  process.exitCode = 1
})
child.once('exit', (code) => {
  process.exitCode = code ?? 1
})
