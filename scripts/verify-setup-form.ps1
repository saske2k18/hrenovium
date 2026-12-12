param([Parameter(Mandatory)][string]$Path,[Parameter(Mandatory)][string]$Out,[int]$Revision=0,[switch]$Stable)
# Run with Windows PowerShell and a trusted locally built Preview installer.
# Render the real form without invoking the entry point, extraction or installation.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions
[System.Windows.Forms.Application]::EnableVisualStyles()
$assembly=[Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Path).Path)
if('browser' -notin $assembly.GetManifestResourceNames()) { throw 'Expected a bundled installer' }
$type=$assembly.GetType('VideoSetup',$true)
$packages=$type.GetField('packages',[Reflection.BindingFlags]'Static,NonPublic')
$stream=[IO.StreamReader]::new($assembly.GetManifestResourceStream('catalog'))
try {
 $list=[System.Web.Script.Serialization.JavaScriptSerializer]::new().Deserialize($stream.ReadToEnd(),$packages.FieldType)
 $packages.SetValue($null,$list)
} finally { $stream.Dispose() }
$form=[Activator]::CreateInstance($type,$true)
try {
 if ($Revision) {
  $file=[Diagnostics.FileVersionInfo]::GetVersionInfo($assembly.Location)
  $label=if ($Stable) {"HrenOvium r$Revision"} else {"HrenOvium Preview r$Revision"}
  if ($form.Text -ne $label -or $file.ProductName -ne $label -or $file.FilePrivatePart -ne $Revision) {throw 'Installer identity does not match the browser'}
 }
 $boxes=@($form.Controls | Where-Object {$_ -is [System.Windows.Forms.CheckBox]} |Sort-Object Top)
 if ($boxes.Count -ne 6 -or !$boxes[0].Checked -or @($boxes | Where-Object Checked).Count -ne 1){throw 'First-run component list'}
 $form.Icon=[Drawing.Icon]::ExtractAssociatedIcon((Resolve-Path -LiteralPath $Path).Path)
 $form.ShowInTaskbar=$false
 $form.StartPosition='Manual'
 $form.Location=[Drawing.Point]::new(-20000,-20000)
 $form.Show()
 [Windows.Forms.Application]::DoEvents()
 $rect=[Drawing.Rectangle]::new(0,0,$form.Width,$form.Height)
 $image=[Drawing.Bitmap]::new($rect.Width,$rect.Height)
 try {
  $form.DrawToBitmap($image,$rect)
  if (!$boxes[0].IsHandleCreated -or !$boxes[0].Visible){throw 'Empty setup capture'}
  $image.Save([IO.Path]::GetFullPath($Out),[Drawing.Imaging.ImageFormat]::Png)
 } finally {$image.Dispose()}
 if (!$form.AcceptButton -or !$form.CancelButton -or $form.AcceptButton -eq $form.CancelButton){throw 'Missing Enter/Esc actions'}
 if(![Windows.Forms.SystemInformation]::HighContrast){
   # Exercise a repaint with no pre-filled destination, as on Win10 at 125%.
   foreach($c in @($boxes[0],$boxes[-1],$form.CancelButton,$form.AcceptButton)){
     $surface=[Drawing.Bitmap]::new($c.Width,$c.Height)
     $graphics=[Drawing.Graphics]::FromImage($surface)
     $event=[Windows.Forms.PaintEventArgs]::new($graphics,$c.ClientRectangle)
     try {
       $graphics.Clear([Drawing.Color]::Magenta)
       $paint=$c.GetType().GetMethod('OnPaint',[Reflection.BindingFlags]'Instance,NonPublic')
       $paint.Invoke($c,@($event))
       $y=if($c -eq $boxes[-1]){$c.Height-1}else{0}
       foreach($x in @(0,($c.Width-1))){
         if($surface.GetPixel($x,$y).ToArgb() -ne $form.BackColor.ToArgb()){throw "Wrong outer corner on $($c.Text)"}
       }
     } finally {$event.Dispose();$graphics.Dispose();$surface.Dispose()}
   }
   'PASS rounded control backgrounds'
 }
 for ($i=0;$i -lt $boxes.Count;$i++){
  $box=$boxes[$i]
  if (!$box.CanSelect -or !$box.TabStop -or $box.TabIndex -ne $i -or !$box.AccessibleDescription){throw "Inaccessible option $i"}
  if (!$form.ClientRectangle.Contains($box.Bounds) -or ($i -gt 0 -and $boxes[$i-1].Bottom -gt $box.Top)){throw "Clipped or overlapping option $i"}
 }
 # Only invoke checkbox clicks on the hidden form. Never send input to the desktop.
 $click=[Windows.Forms.CheckBox].GetMethod('OnClick',[Reflection.BindingFlags]'Instance,NonPublic')
 $click.Invoke($boxes[3],@([EventArgs]::Empty))
 $click.Invoke($boxes[5],@([EventArgs]::Empty))
 if (!$boxes[1].Checked -or !$boxes[2].Checked){throw 'Missing language or GPU prerequisites'}
 $boxes[1].Checked=$false
 $boxes[2].Checked=$false
 if ($boxes[3].Checked -or $boxes[5].Checked){throw 'Missing dependent checkbox reset'}
 'PASS six setup choices and dependent checkboxes'
} finally { $form.Dispose() }
