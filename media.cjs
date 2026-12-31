'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash, randomUUID } = require('node:crypto');
const run = promisify(execFile);
const modelName = 'ggml-tiny.en-q5_1.bin';
const modelHash = 'c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b';
const modelSize = 32166155;
const modelURL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/' + modelName;
const modelPath = path.join(process.env.AION_MEDIA_MODEL_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'AION-Memory', 'models'), modelName);
const types = {
  jpg: ['image/jpeg'], jpeg: ['image/jpeg'], png: ['image/png'], bmp: ['image/bmp'],
  tif: ['image/tiff'], tiff: ['image/tiff'], wav: ['audio/wav', 'audio/x-wav', 'audio/wave'],
  mp3: ['audio/mpeg'], flac: ['audio/flac'], ogg: ['audio/ogg'], m4a: ['audio/mp4', 'audio/x-m4a'],
  mp4: ['video/mp4'], mov: ['video/quicktime'], mkv: ['video/x-matroska'], webm: ['video/webm','audio/webm'],
};
const demuxer = { wav:'wav', mp3:'mp3', flac:'flac', ogg:'ogg', m4a:'mov', mp4:'mov', mov:'mov', mkv:'matroska', webm:'matroska' };
const maxSeconds = 180;

function mediaFormat(extension, mime) {
  const ext = extension.replace(/^\./, '');
  if (Object.hasOwn(types, ext)) return ext;
  return Object.keys(types).find(key => types[key].includes(mime));
}

function checked(bytes) {
  if (bytes.length !== modelSize || createHash('sha256').update(bytes).digest('hex') !== modelHash) {
    throw new Error('Whisper model checksum mismatch');
  }
  return bytes;
}

async function installModel() {
  try { checked(await fs.readFile(modelPath)); return; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  const response = await fetch(modelURL, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error('Whisper model download HTTP ' + response.status);
  const bytes = checked(Buffer.from(await response.arrayBuffer()));
  const temp = modelPath + '.' + randomUUID() + '.part';
  try { await fs.writeFile(temp, bytes, { flag: 'wx' }); await fs.rename(temp, modelPath); }
  finally { await fs.rm(temp, {force: true}); }
}

// Use WinRT's language packs directly. Pass input via the environment so all PowerShell code is constant.
const ocr = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] > $null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] > $null
[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime] > $null
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Length -eq 1 -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
function Wait-Result($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null,@($operation))
  $task.GetAwaiter().GetResult()
}
try {
  $file = Wait-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:AION_OCR_FILE)) ([Windows.Storage.StorageFile])
  $stream = Wait-Result ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Wait-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $limit = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  if ($decoder.PixelWidth -gt $limit -or $decoder.PixelHeight -gt $limit) {throw "Image exceeds maximum OCR dimension of $limit pixels"}
  $bitmap = Wait-Result ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (!$engine) {throw 'Install a Windows OCR language pack'}
  $result = Wait-Result ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  [Console]::WriteLine(($result.Lines | ForEach-Object Text) -join [Environment]::NewLine)
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
finally { if ($bitmap) {$bitmap.Dispose()}; if ($stream) {$stream.Dispose()} }
`;

async function command(executable, args, dir, options = {}) {
  try { return (await run(executable, args, { cwd: dir, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, ...options })).stdout; }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('Media decoder unavailable: ' + executable);
    const detail = String(error.stderr || '').trim().slice(-1000);
    throw new Error(executable + (error.killed ? ' exceeded its time limit' : ' failed') + (detail ? ': ' + detail : ''));
  }
}

async function transcribe(dir, file, format) {
  const inputArgs = ['-protocol_whitelist', 'file', '-f', demuxer[format], '-i', file];
  const info = JSON.parse(await command('ffprobe', ['-v', 'error', ...inputArgs, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json'], dir));
  if (!info.streams?.some(s => s.codec_type === 'audio')) throw new Error('Media has no audio track to transcribe');
  const duration = Number(info.format?.duration);
  if (!(duration > 0 && duration <= maxSeconds)) throw new Error('Media duration must be known and at most ' + maxSeconds + ' seconds');
  let model;
  try { model = checked(await fs.readFile(modelPath)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; throw new Error('Install the local English Whisper model with node media.cjs install-model'); }
  await fs.writeFile(path.join(dir, 'model.bin'), model, { flag: 'wx' });
  const filter = 'whisper=model=model.bin:language=en:queue=20:use_gpu=false:destination=transcript.txt';
  await command('ffmpeg', ['-v','error','-nostdin',...inputArgs,'-map','0:a:0','-vn','-sn','-dn','-t',String(maxSeconds),'-af',filter,'-f','null','-'], dir);
  const result = await fs.readFile(path.join(dir, 'transcript.txt'), 'utf8').catch(error => { if(error.code === 'ENOENT') return ''; throw error; });
  return result.trim();
}

async function decodeMedia(bytes, format) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aion-media-'));
  const name = 'source.' + format;
  const file = path.join(dir, name);
  try {
    await fs.writeFile(file, bytes, {flag:'wx'});
    if (demuxer[format]) return await transcribe(dir, name, format);
    if (process.platform !== 'win32') return await command('tesseract', [name, 'stdout'], dir);
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return await command(shell, ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(ocr,'utf16le').toString('base64')], dir, { env: { ...process.env, AION_OCR_FILE:file } });
  } finally { await fs.rm(dir, {recursive:true,force:true}); }
}

module.exports = { mediaFormat, decodeMedia, modelPath };
if (require.main === module) {
  if (process.argv[2] === 'install-model') installModel().then(() => console.log('Verified ' + modelPath)).catch(error => { console.error(error.message); process.exitCode = 1; });
  else { console.error('Usage: node media.cjs install-model'); process.exitCode = 1; }
}
