$ErrorActionPreference = "Stop"
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath("Desktop")
$launchers = @{ "luban CLI" = "luban.cmd" }
if (Test-Path (Join-Path $PSScriptRoot "luban-desktop.cmd")) {
    $launchers["luban"] = "luban-desktop.cmd"
} elseif (Test-Path (Join-Path $PSScriptRoot "luban-desktop-dsh.cmd")) {
    $launchers["luban Desktop DSH"] = "luban-desktop-dsh.cmd"
}
if (Test-Path (Join-Path $PSScriptRoot "luban-creator.cmd")) {
    $launchers["luban Creator"] = "luban-creator.cmd"
} elseif (Test-Path (Join-Path $PSScriptRoot "luban-soul.cmd")) {
    $launchers["luban Soul"] = "luban-soul.cmd"
}
foreach ($name in $launchers.Keys) {
    $shortcut = $shell.CreateShortcut((Join-Path $desktop "$name.lnk"))
    $shortcut.TargetPath = Join-Path $PSScriptRoot $launchers[$name]
    $shortcut.WorkingDirectory = $PSScriptRoot
    $icon = "luban.ico"
    if ($name -eq "luban CLI" -and (Test-Path (Join-Path $PSScriptRoot "luban-cli.ico"))) {
        $icon = "luban-cli.ico"
    }
    $shortcut.IconLocation = "$(Join-Path $PSScriptRoot $icon),0"
    $shortcut.Save()
    Write-Host "Created $name desktop shortcut."
}
