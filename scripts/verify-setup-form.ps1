param(
 [Parameter(Mandatory)][string]$Path,
 [Parameter(Mandatory)][string]$Out,
 [int]$Revision=0,
 [switch]$Stable,
 [switch]$FromBrowser,
 [switch]$ManualUpgrade,
 [switch]$Components,
 [switch]$Update,
 [switch]$Matrix
)
# Windows PowerShell, trusted local build only. Render the real form offscreen.
# Never invoke Main, Go, Install or a setup/updater action.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing,System.Web.Extensions
[System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::ThrowException)
[System.Windows.Forms.Application]::EnableVisualStyles()
$assembly=[Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Path).Path)
$bundle='browser' -in $assembly.GetManifestResourceNames()
if ($bundle -eq [bool]$Components -or ($Update -and !$Components)) {throw 'Expected bundle unless -Components is set'}
$type=$assembly.GetType('VideoSetup',$true)
$static=[Reflection.BindingFlags]'Static,NonPublic'
$instance=[Reflection.BindingFlags]'Instance,NonPublic'
$packages=$type.GetField('packages',$static)
$stream=[IO.StreamReader]::new($assembly.GetManifestResourceStream('catalog'))
try {
 $list=[System.Web.Script.Serialization.JavaScriptSerializer]::new().Deserialize($stream.ReadToEnd(),$packages.FieldType)
 $packages.SetValue($null,$list)
} finally { $stream.Dispose() }
$migrate=$type.GetMethod('MigrateVoices',$static)
if(!$migrate){throw 'Missing voice selection migration'}
foreach($legacy in @('','irina','dmitri','lessac','irina,dmitri,lessac')){
  $hashes=[Collections.Generic.HashSet[string]]::new()
  $set=@('voices')+@($legacy.Split(',') | Where-Object {$_})
  foreach($package in $list){if($package.group -in $set){[void]$hashes.Add($package.hash)}}
  $values=[object[]]::new(2)
  $values[0]=[string[]]@('media','voices','gpu')
  $values[1]=$hashes
  $answer=$migrate.Invoke($null,$values)
  if(($answer -join ',') -ne ((@('media','voices','gpu')+@($set | Select-Object -Skip 1)) -join ',')){throw 'Legacy selection changed'}
  $values[0]=[string[]]$answer
  if(($migrate.Invoke($null,$values) -join ',') -ne ($answer -join ',')){throw 'Voice migration not idempotent'}
}
if(@($list | Where-Object group -eq voices | Measure-Object -Property size -Sum)[0].Sum -gt 33000000){throw 'Unexpected voice size'}
'PASS compact and three separate fallback models including legacy selection'
$type.GetField('update',$static).SetValue($null,[bool]$Update)
if($FromBrowser -or $ManualUpgrade){
 if(!$Stable -or !$bundle){throw 'Browser updates require a Stable bundle'}
 $type.GetField('upgrade',$static).SetValue($null,$true)
 $type.GetField('fromBrowser',$static).SetValue($null,[bool]$FromBrowser)
 $type.GetField('existing',$static).SetValue($null,$true)
 $type.GetField('enabled',$static).SetValue($null,[string[]]@('media'))
}
$descriptions=$type.GetField('desc',$static).GetValue($null)
$theme=$type.GetField('dark',$static)
$originalTheme=$theme.GetValue($null)
$click=[Windows.Forms.CheckBox].GetMethod('OnClick',$instance)
$full=[IO.Path]::GetFullPath($Out)
$baseName=Join-Path ([IO.Path]::GetDirectoryName($full)) ([IO.Path]::GetFileNameWithoutExtension($full))
function Get-SetupControl([string]$Name){$type.GetField($Name,$instance).GetValue($form)}
function Save-SetupFrame([string]$Name){
 [Windows.Forms.Application]::DoEvents()
 if($form.Bounds.IntersectsWith([Windows.Forms.SystemInformation]::VirtualScreen)){throw 'Setup form must remain offscreen'}
 $rect=[Drawing.Rectangle]::new(0,0,$form.Width,$form.Height)
 $image=[Drawing.Bitmap]::new($rect.Width,$rect.Height)
 try {
  $form.DrawToBitmap($image,$rect)
  $image.Save($Name,[Drawing.Imaging.ImageFormat]::Png)
 } finally {$image.Dispose()}
}
function Test-SetupText([string]$Value,[Drawing.Font]$Font,[int]$Width,[int]$Height,[bool]$Wrap){
 $flags=[Windows.Forms.TextFormatFlags]'NoPrefix,SingleLine,NoPadding'
 if($Wrap){$flags=[Windows.Forms.TextFormatFlags]'NoPrefix,WordBreak,TextBoxControl'}
 $required=[Windows.Forms.TextRenderer]::MeasureText($Value,$Font,[Drawing.Size]::new($Width,10000),$flags)
 if($required.Width -gt $Width -or $required.Height -gt $Height){throw "Text overflow [$Value] $required in $Width x $Height"}
}
function Test-SetupLayout {
 $panel=Get-SetupControl optionsPanel
 $controls=@($form.Controls | Where-Object Visible)+@($panel.Controls | Where-Object Visible)
 foreach($c in $controls){
  if($c.Parent -eq $panel -and $panel.AutoScroll){
   if($c.Left -lt 0 -or $c.Right -gt $panel.ClientSize.Width){throw "Row too wide $($c.Text)"}
  }elseif(!$c.Parent.ClientRectangle.Contains($c.Bounds)){throw "Outside parent $($c.Text) $($c.Bounds)"}
  foreach($other in $controls){
   if($other.Parent -ne $c.Parent){continue}
   if($other -ne $c -and $other.Bounds.IntersectsWith($c.Bounds)){throw "Overlapping controls $($other.Text) / $($c.Text)"}
  }
  if($c -is [Windows.Forms.Label]){
   Test-SetupText $c.Text $c.Font $c.Width $c.Height $true
   continue
  }
  if($c -is [Windows.Forms.CheckBox]){
   $k=[double]$type.GetField('dpi',$instance).GetValue($form)/96
   $space=$c.Width-[Math]::Round(48*$k)-[Math]::Round(122*$k)
   Test-SetupText $c.Text $c.Font $space (21*$k) $false
   Test-SetupText $descriptions[$c.index] $c.detailFont $space (20*$k) $false
   Test-SetupText $c.amount $c.detailFont (60*$k) $c.Height $false
  }elseif($c -is [Windows.Forms.Button]){
   Test-SetupText $c.Text $c.Font ($c.Width-12) ($c.Height-8) $false
  }else{continue}
  if([Windows.Forms.SystemInformation]::HighContrast){continue}
  # Exercise a repaint with no pre-filled destination, as on Win10 at 125%.
  $surface=[Drawing.Bitmap]::new($c.Width,$c.Height)
  $graphics=[Drawing.Graphics]::FromImage($surface)
  $event=[Windows.Forms.PaintEventArgs]::new($graphics,$c.ClientRectangle)
  try {
   $graphics.Clear([Drawing.Color]::Magenta)
   $paint=$c.GetType().GetMethod('OnPaint',$instance)
   $paint.Invoke($c,@($event))
   foreach($y in @(0,($c.Height-1))){
    foreach($x in @(0,($c.Width-1))){
     if($surface.GetPixel($x,$y).ToArgb() -ne $form.BackColor.ToArgb()){throw "Wrong outer corner on $($c.Text)"}
    }
   }
  } finally {$event.Dispose();$graphics.Dispose();$surface.Dispose()}
 }
}
function Test-SetupVariant([int]$Dpi,[bool]$Dark,[string]$Prefix){
 $theme.SetValue($null,$Dark)
 $form=[Activator]::CreateInstance($type,$true)
 try {
  if ($Revision -and $bundle) {
   $file=[Diagnostics.FileVersionInfo]::GetVersionInfo($assembly.Location)
   $label=if ($Stable) {"HrenOvium Stable 1.$Revision"} else {"HrenOvium Preview 1.$Revision"}
   if ($form.Text -ne $label -or $file.ProductName -ne $label -or $file.FilePrivatePart -ne $Revision) {throw 'Installer identity does not match the browser'}
  }
  $boxes=@((Get-SetupControl optionsPanel).Controls | Where-Object {$_ -is [System.Windows.Forms.CheckBox]} |Sort-Object TabIndex)
  if ($boxes.Count -ne 9 -or !$boxes[0].Checked -or @($boxes | Where-Object Checked).Count -ne 1){throw 'First-run component list'}
  $form.ShowInTaskbar=$false
  $form.StartPosition='Manual'
  $form.Location=[Drawing.Point]::new(-20000,-20000)
  $form.Show()
  if($Dpi){$type.GetMethod('LayoutForDpi',$instance).Invoke($form,@($Dpi))}
  if (!$form.AcceptButton -or !$form.CancelButton -or $form.AcceptButton -eq $form.CancelButton){throw 'Missing Enter/Esc actions'}
  if (!(Get-SetupControl logo).Image){throw 'Missing logo'}
  if(($FromBrowser -or $ManualUpgrade) -and ($form.AcceptButton.Text -ne 'Обновить' -or
     !(Get-SetupControl profileInfo).Visible -or (Get-SetupControl profileInfo).Text -notmatch 'Пароли, закладки, группы вкладок')){
   throw 'Update should show profile continuity and component choices'
  }
  Test-SetupLayout
  if(!$Dpi){Save-SetupFrame $full}else{Save-SetupFrame "$Prefix-options.png"}
  $clear=Get-SetupControl clear
  if(!$Update){
   for ($i=0;$i -lt $boxes.Count;$i++){
    $box=$boxes[$i]
    if (!$box.Visible -or !$box.CanSelect -or !$box.TabStop -or $box.TabIndex -ne $i -or !$box.AccessibleDescription){throw "Inaccessible option $i"}
   }
   if($Dpi){
    $panel=Get-SetupControl optionsPanel
    $layout=$type.GetMethod('LayoutAtHeight',$instance)
    foreach($limit in @(626,([int][Math]::Round(346*$Dpi/96)))){
     $layout.Invoke($form,@([int]$limit))
     [Windows.Forms.Application]::DoEvents()
     Test-SetupLayout
     if($panel.ClientSize.Height % $boxes[0].Height -ne 0){throw 'Initial module rows are clipped'}
     if($form.AutoScroll -or !$panel.AutoScroll -or !$panel.VerticalScroll.Visible -or
        $panel.HorizontalScroll.Visible -or $form.ClientSize.Height -gt $limit){throw "Small screen scrolling $Dpi / $limit"}
     foreach($n in @(8,7,0,3,8,0)){
      $box=$boxes[$n]
      [void]$box.Focus()
      [Windows.Forms.Application]::DoEvents()
      if(!$box.Focused -or !$panel.ClientRectangle.Contains($box.Bounds)){throw "Cannot reach module $n at $Dpi / $limit"}
      if(!$form.ClientRectangle.Contains($form.AcceptButton.Bounds) -or !$form.ClientRectangle.Contains($form.CancelButton.Bounds)){throw 'Buttons off screen'}
     }
     if($limit -eq 626){Save-SetupFrame "$Prefix-compact.png"}
    }
    $layout.Invoke($form,@(0))
    [Windows.Forms.Application]::DoEvents()
    Test-SetupLayout
   }
   # Only invoke checkbox clicks on the hidden form. Never send input to the desktop.
   $click.Invoke($boxes[3],@([EventArgs]::Empty))
   $click.Invoke($boxes[5],@([EventArgs]::Empty))
   if (!$boxes[1].Checked -or !$boxes[2].Checked){throw 'Missing language or GPU prerequisites'}
   [void]$boxes[3].Focus()
   if(!$boxes[3].Focused){throw 'Cannot focus language option'}
   if($Dpi){Save-SetupFrame "$Prefix-dependencies.png"}
   $boxes[1].Checked=$false
   $boxes[2].Checked=$false
   if ($boxes[3].Checked -or $boxes[5].Checked){throw 'Missing dependent checkbox reset'}
   foreach($box in $boxes){$box.Checked=$true}
   Test-SetupLayout
   if(!$clear.Visible -or !$clear.Enabled -or $clear -eq $form.AcceptButton -or $clear -eq $form.CancelButton){throw 'Missing independent clear action'}
   $clear.PerformClick()
   if(@($boxes|Where-Object Checked).Count -ne 0 -or $clear.Enabled -or !$form.AcceptButton.Enabled){throw 'Clear all choices'}
   if($Dpi){Save-SetupFrame "$Prefix-none.png"}
  }elseif($clear.Visible -or @($boxes|Where-Object Visible).Count){throw 'Update mode must preserve the selection'}
  if($Dpi){
   $start=$type.GetMethod('StartProgress',$instance)
   $finish=$type.GetMethod('FinishProgress',$instance)
   $start.Invoke($form,@())
   if ($form.AcceptButton.Visible -or $form.CancelButton.Visible -or !(Get-SetupControl bar).Visible -or @($boxes|Where-Object Visible).Count){throw 'Wrong progress state'}
   Test-SetupLayout
   Save-SetupFrame "$Prefix-progress.png"
   $type.GetMethod('ShowState',$instance).Invoke($form,@('Проверяем файлы распознавания речи и дополнительные языковые пакеты…'))
   Test-SetupLayout
   $finish.Invoke($form,@('Не удалось получить или проверить media.zip. Проверьте подключение и повторите попытку.'))
   if(!(Get-SetupControl error).Visible -or !$form.CancelButton.Visible -or $form.AcceptButton.Text -ne 'Повторить'){throw 'Cannot retry or cancel'}
   Test-SetupLayout
   Save-SetupFrame "$Prefix-error.png"
   $start.Invoke($form,@())
   $argsDone=[object[]]::new(1)
   $finish.Invoke($form,$argsDone)
   $mayLaunch=$type.GetMethod('MayLaunch',$static).Invoke($null,@())
   $finishLabel=if(($FromBrowser -or $ManualUpgrade) -and $mayLaunch){'Открыть'}else{'Готово'}
   if ($form.CancelButton.Visible -or $form.AcceptButton.Text -ne $finishLabel){throw 'Completion state'}
   if($Stable -and (Get-SetupControl transfer).Visible -ne ($mayLaunch -and !$FromBrowser)){throw 'Manual import action'}
   Test-SetupLayout
   Save-SetupFrame "$Prefix-done.png"
  }
  "PASS form dpi=$Dpi (0 = system), dark=$Dark, updater=$Update"
 } finally { $form.Dispose() }
}
try {
 Test-SetupVariant 0 $originalTheme $baseName
 if($Matrix){
  foreach($dark in @($false,$true)){
   $name=if($dark){'dark'}else{'light'}
   foreach($dpi in 96,120,144,192){
    Test-SetupVariant $dpi $dark "$baseName-$name-$([int]($dpi*100/96))"
   }
  }
 }
 if($Matrix -and !$Update){
  $type.GetField('enabled',$static).SetValue($null,[string[]]@('media','asr','gpu'))
  $type.GetField('existing',$static).SetValue($null,$true)
  $form=[Activator]::CreateInstance($type,$true)
  try {
   $form.ShowInTaskbar=$false
   $form.StartPosition='Manual'
   $form.Location=[Drawing.Point]::new(-20000,-20000)
   $form.Show()
   $rows=@((Get-SetupControl optionsPanel).Controls | Where-Object {$_ -is [Windows.Forms.CheckBox]} |Sort-Object TabIndex)
   if(@($rows | Where-Object Checked).Count -ne 3 -or !$rows[0].Checked -or !$rows[2].Checked -or !$rows[5].Checked){throw 'Saved component choices'}
   $clear=Get-SetupControl clear
   if($clear -eq $form.AcceptButton -or $clear -eq $form.CancelButton){throw 'Unexpected clear action'}
   $clear.PerformClick()
   if((Get-SetupControl status).Text -notmatch 'удалим'){throw 'Removal not disclosed'}
   Test-SetupLayout
   Save-SetupFrame "$baseName-removal.png"
   'PASS removal warning after clearing saved choices'
  } finally {
   $form.Dispose()
   $type.GetField('existing',$static).SetValue($null,$false)
   $type.GetField('enabled',$static).SetValue($null,[string[]]@())
  }
 }
} finally {$theme.SetValue($null,$originalTheme)}
