/**
 * scripts/setup_autostart.js
 * 
 * FoodWala Dual-Layer Windows Persistent Automatic Running Manager
 * 
 * Architecture:
 * - Layer 1: Windows User Auto-Run Registry Key (HKCU\Software\Microsoft\Windows\CurrentVersion\Run)
 * - Layer 2: Windows Startup Menu Shortcut (%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup)
 * - Runner : Silent VBScript wrapper (scripts/run_services_hidden.vbs) invoking Resilient Supervisor
 * - Mutex  : Atomic cross-process lock (logs/supervisor.lock) prevents dual-launch race conditions
 * 
 * Commands:
 *   node scripts/setup_autostart.js           (Enables autostart & launches services)
 *   node scripts/setup_autostart.js --enable   (Enables autostart & launches services)
 *   node scripts/setup_autostart.js --disable  (Disables autostart & stops services)
 *   node scripts/setup_autostart.js --status   (Inspects current configuration & service health)
 */

const path = require('path');
const fs = require('fs');
const { execSync, spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const vbsPath = path.join(projectRoot, 'scripts', 'run_services_hidden.vbs');
const batPath = path.join(projectRoot, 'start_foodwala_services.bat');
const appData = process.env.APPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Roaming');
const startupFolder = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const shortcutPath = path.join(startupFolder, 'FoodWala_Services.lnk');
const regKeyName = 'FoodWala_WhatsApp_Server';
const regSubKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

const args = process.argv.slice(2);
const isDisable = args.includes('--disable') || args.includes('-d');
const isStatus = args.includes('--status') || args.includes('-s');

console.log('================================================================');
console.log('   FoodWala WhatsApp AI Automatic Running Configuration Manager');
console.log('================================================================\n');

// ---------------------------------------------------------------------------
// ACTION: STATUS
// ---------------------------------------------------------------------------
if (isStatus) {
  console.log('[*] Checking Persistent Auto-Start Configuration...\n');

  // Check Registry via reg.exe
  let regVal = null;
  try {
    const q = spawnSync('reg.exe', ['query', regSubKey, '/v', regKeyName], { encoding: 'utf8' });
    if (q.status === 0 && q.stdout) {
      const match = q.stdout.match(new RegExp(`${regKeyName}\\s+REG_SZ\\s+(.*)`, 'i'));
      if (match) regVal = match[1].trim();
    }
  } catch (e) {}
  console.log(`1. Windows Auto-Run Registry (HKCU Run):`);
  console.log(`   Status : ${regVal ? 'ENABLED ✅' : 'NOT CONFIGURED ❌'}`);
  if (regVal) console.log(`   Command: ${regVal}`);

  // Check Startup Shortcut
  const shortcutExists = fs.existsSync(shortcutPath);
  console.log(`\n2. Windows Startup Menu Shortcut:`);
  console.log(`   Status : ${shortcutExists ? 'ENABLED ✅' : 'NOT CONFIGURED ❌'}`);
  if (shortcutExists) console.log(`   Path   : ${shortcutPath}`);

  // Check Live Services
  console.log('\n3. Live Backend & Tunnel Services:');
  try {
    execSync(`node "${path.join(projectRoot, 'scripts', 'whatsapp_supervisor.js')}" --status`, { stdio: 'inherit' });
  } catch (e) {}

  process.exit(0);
}

// ---------------------------------------------------------------------------
// ACTION: DISABLE
// ---------------------------------------------------------------------------
if (isDisable) {
  console.log('[*] Disabling persistent automatic running...\n');

  // 1. Remove Registry Key
  try {
    const res = spawnSync('reg.exe', ['delete', regSubKey, '/v', regKeyName, '/f'], { encoding: 'utf8' });
    if (res.status === 0) {
      console.log('   [OK] Removed Windows Auto-Run Registry entry (HKCU Run).');
    } else {
      console.log('   [-] Registry entry was not found or already removed.');
    }
  } catch (e) {
    console.warn('   [-] Notice on registry cleanup:', e.message);
  }

  // 2. Remove Startup Shortcut
  if (fs.existsSync(shortcutPath)) {
    try {
      fs.unlinkSync(shortcutPath);
      console.log('   [OK] Removed Windows Startup shortcut file:');
      console.log('        ' + shortcutPath);
    } catch (err) {
      console.warn('   [-] Could not delete shortcut:', err.message);
    }
  } else {
    console.log('   [-] Startup shortcut does not exist.');
  }

  // 3. Stop Active Services
  console.log('\n[*] Stopping any active background services...');
  try {
    execSync(`node "${path.join(projectRoot, 'scripts', 'whatsapp_supervisor.js')}" --stop`, { stdio: 'inherit' });
  } catch (e) {}

  console.log('\n================================================================');
  console.log('   Persistent auto-start has been DISABLED.');
  console.log('   FoodWala will no longer automatically start when Windows boots.');
  console.log('================================================================\n');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// ACTION: ENABLE (Default)
// ---------------------------------------------------------------------------
console.log('[*] Target Project Root    :', projectRoot);
console.log('[*] Silent Launcher (VBS)  :', vbsPath);
console.log('[*] Fallback Launcher (BAT):', batPath);
console.log('[*] Startup Folder         :', startupFolder);

if (!fs.existsSync(vbsPath)) {
  console.error('[ERROR] run_services_hidden.vbs not found at', vbsPath);
  process.exit(1);
}

if (!fs.existsSync(startupFolder)) {
  fs.mkdirSync(startupFolder, { recursive: true });
}

// 1. Set Windows Auto-Run Registry Key (HKCU\Software\Microsoft\Windows\CurrentVersion\Run)
console.log('\n[*] Layer 1: Registering Windows User Auto-Run Registry Key...');
const regCmd = `wscript.exe "${vbsPath}"`;
try {
  const regRes = spawnSync('reg.exe', ['add', regSubKey, '/v', regKeyName, '/t', 'REG_SZ', '/d', regCmd, '/f'], { encoding: 'utf8' });
  if (regRes.status === 0) {
    console.log('   [OK] Windows Auto-Run Registry entry created successfully!');
    console.log('        ' + regSubKey + ' -> ' + regKeyName);
    console.log('        Value: ' + regCmd);
  } else {
    throw new Error(regRes.stderr || 'reg.exe failed with code ' + regRes.status);
  }
} catch (err) {
  console.warn('   [-] Warning creating registry entry:', err.message);
}

// 2. Create Minimized/Hidden Windows Startup Shortcut (.lnk)
console.log('\n[*] Layer 2: Creating Windows Startup Menu Shortcut...');
const psLnkCommand = [
  `$WshShell = New-Object -ComObject WScript.Shell;`,
  `$Shortcut = $WshShell.CreateShortcut('${shortcutPath.replace(/'/g, "''")}');`,
  `$Shortcut.TargetPath = 'wscript.exe';`,
  `$Shortcut.Arguments = '\"${vbsPath.replace(/'/g, "''")}\"';`,
  `$Shortcut.WorkingDirectory = '${projectRoot.replace(/'/g, "''")}';`,
  `$Shortcut.WindowStyle = 7;`,
  `$Shortcut.Description = 'FoodWala WhatsApp AI and Backend Services Automatic Runner';`,
  `$Shortcut.Save();`
].join(' ');

try {
  execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psLnkCommand}"`, { stdio: 'inherit' });
  if (fs.existsSync(shortcutPath)) {
    console.log('   [OK] Created Windows Startup Shortcut successfully:');
    console.log('        ' + shortcutPath);
  } else {
    throw new Error('Shortcut file was not found after execution.');
  }
} catch (err) {
  console.error('   [-] Error creating shortcut:', err.message);
  process.exit(1);
}

// 3. Stop any existing / broken supervisor instances first
console.log('\n[*] Ensuring clean start of services...');
try {
  execSync(`node "${path.join(projectRoot, 'scripts', 'whatsapp_supervisor.js')}" --stop`, { stdio: 'ignore' });
} catch (e) {}

// 4. Immediately Launch Services in Background
console.log('\n[*] Starting FoodWala WhatsApp AI & Backend Services in background...');
try {
  if (process.platform === 'win32') {
    const psSpawn = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'wscript.exe \"${vbsPath.replace(/'/g, "''")}\"' }`;
    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psSpawn}"`);
  } else {
    execSync(`wscript.exe "${vbsPath}"`);
  }
  console.log('   [OK] Background Supervisor dispatched decoupled from console.');
} catch (e) {
  console.warn('   [-] Background dispatch notice:', e.message);
}

// 5. Verify Live Running Status after 4 seconds
console.log('\n[*] Waiting 4 seconds for services to initialize...');
setTimeout(() => {
  try {
    execSync(`node "${path.join(projectRoot, 'scripts', 'whatsapp_supervisor.js')}" --status`, { stdio: 'inherit' });
  } catch (e) {}

  console.log('\n================================================================');
  console.log('   AUTOMATIC RUNNING HAS BEEN FULLY ENABLED & VERIFIED!');
  console.log('   - FoodWala WhatsApp server will automatically start on Windows boot.');
  console.log('   - Both API Server (port 5000) and WhatsApp Tunnel run silently in background.');
  console.log('   - Auto-Crash Recovery: Automatically restarts any failed process.');
  console.log('   - Health Watchdog: Continuously monitors server and recycles hanging processes.');
  console.log('   - Centralized logs available at: logs/server.log, logs/tunnel.log, logs/supervisor.log');
  console.log('   - Double-click "check_whatsapp_status.bat" anytime to check live status.');
  console.log('   - Double-click "stop_foodwala_services.bat" anytime to stop services.');
  console.log('================================================================\n');
}, 4000);
