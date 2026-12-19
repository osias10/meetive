import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32")
  throw new Error(
    "Synthetic Korean fixture generation requires Windows and an installed ko-KR SAPI voice.",
  );
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, "native", "downloads", "synthetic-korean.wav");
await mkdir(dirname(output), { recursive: true });
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $voice = $speaker.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'ko-KR' } | Select-Object -First 1
  if (-not $voice) { throw 'No installed Korean SAPI voice. Install a ko-KR speech voice or provide an authorized 16 kHz mono WAV fixture.' }
  $speaker.SelectVoice($voice.VoiceInfo.Name)
  $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
  $speaker.SetOutputToWaveFile($env:MEETIVE_FIXTURE_OUTPUT, $format)
  $speaker.Speak('안녕하세요. 오늘 회의에서는 검색 오류를 검토합니다. 다음 주 금요일까지 문제를 확인하기로 했습니다.')
} finally { $speaker.Dispose() }
`;
const result = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ],
  {
    windowsHide: true,
    env: { ...process.env, MEETIVE_FIXTURE_OUTPUT: output },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 30000,
  },
);
if (result.status !== 0)
  throw new Error(
    `Synthetic Korean fixture generation failed: ${result.stderr || result.error?.message || "PowerShell failed"}`,
  );
console.log(`Synthetic Korean fixture created: ${output}`);
