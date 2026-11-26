<#
  Reads newline-delimited JSON commands from stdin and injects keyboard/mouse
  input into the interactive Windows desktop. It is intentionally local-only:
  server.js starts it as a child process; nothing listens on a network port.
#>

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class NativeInput {
  [DllImport("user32.dll", SetLastError=true)] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extraInfo);
  [DllImport("user32.dll", SetLastError=true)] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
}
'@

$KEYUP = 0x0002
$MOUSE_MOVE = 0x0001
$MOUSE_LEFTDOWN = 0x0002
$MOUSE_LEFTUP = 0x0004
$MOUSE_RIGHTDOWN = 0x0008
$MOUSE_RIGHTUP = 0x0010
$MOUSE_WHEEL = 0x0800

$keys = @{
  'KeyA'=0x41; 'KeyB'=0x42; 'KeyC'=0x43; 'KeyD'=0x44; 'KeyE'=0x45; 'KeyF'=0x46; 'KeyG'=0x47; 'KeyH'=0x48; 'KeyI'=0x49; 'KeyJ'=0x4A; 'KeyK'=0x4B; 'KeyL'=0x4C; 'KeyM'=0x4D; 'KeyN'=0x4E; 'KeyO'=0x4F; 'KeyP'=0x50; 'KeyQ'=0x51; 'KeyR'=0x52; 'KeyS'=0x53; 'KeyT'=0x54; 'KeyU'=0x55; 'KeyV'=0x56; 'KeyW'=0x57; 'KeyX'=0x58; 'KeyY'=0x59; 'KeyZ'=0x5A;
  'Digit0'=0x30; 'Digit1'=0x31; 'Digit2'=0x32; 'Digit3'=0x33; 'Digit4'=0x34; 'Digit5'=0x35; 'Digit6'=0x36; 'Digit7'=0x37; 'Digit8'=0x38; 'Digit9'=0x39;
  'Space'=0x20; 'Enter'=0x0D; 'Escape'=0x1B; 'Tab'=0x09; 'Backspace'=0x08;
  'ArrowLeft'=0x25; 'ArrowUp'=0x26; 'ArrowRight'=0x27; 'ArrowDown'=0x28;
  'ShiftLeft'=0x10; 'ControlLeft'=0x11; 'AltLeft'=0x12
}

function Send-Key([string]$code, [bool]$down) {
  if (!$keys.ContainsKey($code)) { return }
  [NativeInput]::keybd_event([byte]$keys[$code], 0, $(if ($down) { 0 } else { $KEYUP }), [UIntPtr]::Zero)
}

function Send-MouseButton([string]$button, [bool]$down) {
  if ($button -eq 'left') { [NativeInput]::mouse_event($(if ($down) { $MOUSE_LEFTDOWN } else { $MOUSE_LEFTUP }), 0, 0, 0, [UIntPtr]::Zero) }
  if ($button -eq 'right') { [NativeInput]::mouse_event($(if ($down) { $MOUSE_RIGHTDOWN } else { $MOUSE_RIGHTUP }), 0, 0, 0, [UIntPtr]::Zero) }
}

function Set-Pointer([double]$x, [double]$y) {
  $width = [NativeInput]::GetSystemMetrics(0)
  $height = [NativeInput]::GetSystemMetrics(1)
  $px = [Math]::Round([Math]::Max(0, [Math]::Min(1, $x)) * ($width - 1))
  $py = [Math]::Round([Math]::Max(0, [Math]::Min(1, $y)) * ($height - 1))
  [NativeInput]::SetCursorPos($px, $py) | Out-Null
}

function Send-Scroll([int]$delta) {
  # mouse_event expects an unsigned bit pattern for the signed wheel delta.
  [NativeInput]::mouse_event($MOUSE_WHEEL, 0, 0, [uint32]$delta, [UIntPtr]::Zero)
}

$gameState = @{}
$gameMapping = @{
  'up'='KeyW'; 'down'='KeyS'; 'left'='KeyA'; 'right'='KeyD';
  'a'='Space'; 'b'='Escape'; 'x'='KeyQ'; 'y'='KeyE';
  'lb'='KeyQ'; 'rb'='KeyE'; 'menu'='Enter'; 'view'='Tab'
}

function Update-GameKey([string]$name, [bool]$pressed) {
  $wasPressed = [bool]$gameState[$name]
  if ($wasPressed -eq $pressed) { return }
  $gameState[$name] = $pressed
  $code = $gameMapping[$name]
  if ($code) { Send-Key $code $pressed }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $event = $line | ConvertFrom-Json
    switch ($event.t) {
      'key' { Send-Key ([string]$event.code) ([string]$event.action -eq 'down') }
      'pointer' { Set-Pointer ([double]$event.x) ([double]$event.y) }
      'mouse' { Send-MouseButton ([string]$event.button) ([string]$event.action -eq 'down') }
      'wheel' { Send-Scroll ([int]$event.delta) }
      'gamepad' {
        $buttons = $event.buttons
        $wantArrows = [bool]$event.arrows
        if ($wantArrows -ne [bool]$gameState['arrowMode']) {
          # Release directional keys using the old mapping before swapping it.
          foreach ($direction in @('up', 'down', 'left', 'right')) { Update-GameKey $direction $false }
          $gameState['arrowMode'] = $wantArrows
        }
        if ($wantArrows) {
          $gameMapping['up'] = 'ArrowUp'; $gameMapping['down'] = 'ArrowDown'; $gameMapping['left'] = 'ArrowLeft'; $gameMapping['right'] = 'ArrowRight'
        } else {
          $gameMapping['up'] = 'KeyW'; $gameMapping['down'] = 'KeyS'; $gameMapping['left'] = 'KeyA'; $gameMapping['right'] = 'KeyD'
        }
        Update-GameKey 'a' ([bool]$buttons.a)
        Update-GameKey 'b' ([bool]$buttons.b)
        Update-GameKey 'x' ([bool]$buttons.x)
        Update-GameKey 'y' ([bool]$buttons.y)
        Update-GameKey 'lb' ([bool]$buttons.lb)
        Update-GameKey 'rb' ([bool]$buttons.rb)
        Update-GameKey 'menu' ([bool]$buttons.menu)
        Update-GameKey 'view' ([bool]$buttons.view)
        $threshold = 0.45
        Update-GameKey 'left' ([double]$event.lx -lt -$threshold -or [bool]$buttons.left)
        Update-GameKey 'right' ([double]$event.lx -gt $threshold -or [bool]$buttons.right)
        Update-GameKey 'up' ([double]$event.ly -lt -$threshold -or [bool]$buttons.up)
        Update-GameKey 'down' ([double]$event.ly -gt $threshold -or [bool]$buttons.down)
        Send-MouseButton 'left' ([double]$event.lt -gt 0.6)
        Send-MouseButton 'right' ([double]$event.rt -gt 0.6)
      }
    }
  } catch {
    # Ignore malformed input so one stale browser event cannot stop the bridge.
  }
}
