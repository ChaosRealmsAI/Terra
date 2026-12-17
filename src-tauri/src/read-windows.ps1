# Read a bounded range of the exact thread file selected by the desktop.
$ErrorActionPreference = 'Stop'
try {
    $item = Get-Item -LiteralPath $p -Force
    $parent = $item.Directory
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 3 }
    for ($i = 0; $i -lt 4; $i++) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 3 }
        $parent = $parent.Parent
    }
    $f = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite, Delete')
    try {
        $n = $f.Length
        if ($offset -gt $n) { exit 4 }
        $f.Position = $offset
        $bytes = New-Object byte[] ([int][Math]::Min([long]$cap, [long]($n - $offset)))
        $count = 0
        while ($count -lt $bytes.Length) {
            $r = $f.Read($bytes, $count, $bytes.Length - $count)
            if (!$r) { exit 5 }
            $count += $r
        }
        $out = @{stamp=$item.CreationTimeUtc.Ticks;total=$n;data=[Convert]::ToBase64String($bytes)}
        [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $out))
    } finally { $f.Dispose() }
} catch { exit 2 }
