param([Parameter(Mandatory = $true)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
if (-not (Test-Path $compiler)) { throw 'The .NET Framework x64 compiler is required.' }
if (Test-Path $OutputPath) { throw 'The computer helper output must not already exist.' }
$references = @('System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll',
  'WPF\UIAutomationClient.dll', 'WPF\UIAutomationTypes.dll', 'WPF\WindowsBase.dll')
$arguments = @('/nologo', '/optimize+', '/platform:x64', '/target:exe', "/out:$OutputPath")
foreach ($reference in $references) {
  $file = Join-Path $framework $reference
  if (-not (Test-Path $file)) { throw "Missing framework reference: $reference" }
  $arguments += "/reference:$file"
}
# Embedded into the helper (/link), so it stays one file.
$work = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  $importer = Join-Path $work 'ImportUia.exe'
  & $compiler /nologo /target:exe /platform:x64 "/out:$importer" (Join-Path $PSScriptRoot 'ImportUia.cs')
  if ($LASTEXITCODE -ne 0) { throw 'The UI Automation importer did not compile.' }
  $interop = Join-Path $work 'UIA.dll'
  & $importer $interop
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $interop)) { throw 'The UI Automation interface could not be read from Windows.' }
  $arguments += "/link:$interop"
  $arguments += (Join-Path $PSScriptRoot 'Computer.cs')
  $arguments += (Join-Path $PSScriptRoot 'AppControl.cs')
  & $compiler @arguments
  if ($LASTEXITCODE -ne 0) { throw 'The Windows computer helper did not compile.' }
} finally { Remove-Item -Recurse -Force $work }
