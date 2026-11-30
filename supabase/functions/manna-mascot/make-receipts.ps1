# Draws two simple receipts as PNGs for smoke.sh. Usage: powershell -File make-receipts.ps1 <out-dir>
param([string]$Out = '.')
Add-Type -AssemblyName System.Drawing
function New-Receipt([string]$Path, [string[]]$Lines) {
  $bmp = New-Object System.Drawing.Bitmap 420, (60 + 30 * $Lines.Count)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $g.TextRenderingHint = 'AntiAliasGridFit'
  $font = New-Object System.Drawing.Font 'Consolas', 15
  $y = 25
  foreach ($l in $Lines) { $g.DrawString($l, $font, [System.Drawing.Brushes]::Black, 20, $y); $y += 30 }
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
New-Item -ItemType Directory -Force $Out | Out-Null
New-Receipt (Join-Path $Out 'receipt1.png') @('PUREGOLD PRICE CLUB', 'QC BRANCH', '11/29/2026  10:42', '', 'RICE 5KG          360.00', 'EGGS 1 TRAY       230.00', 'FRESH MILK 1L     410.00', 'SHAMPOO SACHET     60.00', '', 'TOTAL           1,060.00', 'CASH            1,100.00', 'CHANGE             40.00')
New-Receipt (Join-Path $Out 'receipt2.png') @('JOLLIBEE', 'SM NORTH EDSA', '11/30/2026  12:15', '', '1PC CHICKENJOY    105.00', 'JOLLY SPAGHETTI    60.00', 'PINEAPPLE JUICE    45.00', '', 'TOTAL             210.00', 'GCASH             210.00')
"made receipts in $Out"
