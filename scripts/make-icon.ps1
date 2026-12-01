Add-Type -AssemblyName System.Drawing

$src = 'c:\Users\qqerg\.trae-cn\attachments\266071b6-135e-4dc6-ac6b-d41e72491bce_4f75e5c5-a571-4fd9-9d53-f2d0ab3d95b1_120x120.png'
$root = 'd:\Users\qqerg\Documents\Trae-CN\temp_20261108_01'
$assets = Join-Path $root 'renderer\assets'
$build = Join-Path $root 'build'
New-Item -ItemType Directory -Force -Path $assets, $build | Out-Null

Copy-Item $src (Join-Path $assets 'logo.png') -Force

$sizes = 16, 24, 32, 48, 64, 128, 256
$image = [System.Drawing.Image]::FromFile($src)
$frames = @()

foreach ($size in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($image, 0, 0, $size, $size)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $frames += ,@{ Size = $size; Bytes = $ms.ToArray() }
  $bmp.Dispose()
  $ms.Dispose()
}
$image.Dispose()

$out = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($out)
$bw.Write([UInt16]0)             # reserved
$bw.Write([UInt16]1)             # type = icon
$bw.Write([UInt16]$frames.Count)
$offset = 6 + 16 * $frames.Count
foreach ($f in $frames) {
  $dim = if ($f.Size -ge 256) { 0 } else { $f.Size }
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]$dim)
  $bw.Write([Byte]0)             # palette
  $bw.Write([Byte]0)             # reserved
  $bw.Write([UInt16]1)           # planes
  $bw.Write([UInt16]32)          # bpp
  $bw.Write([UInt32]$f.Bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $f.Bytes.Length
}
foreach ($f in $frames) { $bw.Write($f.Bytes) }
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $build 'icon.ico'), $out.ToArray())
$bw.Dispose()
$out.Dispose()

Get-Item (Join-Path $build 'icon.ico'), (Join-Path $assets 'logo.png') | Select-Object FullName, Length
