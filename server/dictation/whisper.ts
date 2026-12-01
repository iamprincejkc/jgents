// Ditado: transforma o áudio gravado no navegador em texto com o Whisper LOCAL (whisper.cpp: `whisper-cli`), sem mandar
// a voz para nenhum serviço. O idioma é detectado sozinho (`-l auto`); como o ditado é em português ou inglês, um
// resultado em outra língua (o Whisper às vezes confunde português com espanhol ou galego) é refeito em português.
// Precisa do whisper-cli, do ffmpeg (o áudio do celular vem em mp4/webm) e de um modelo multilíngue ggml-*.bin (os
// ".en" só entendem inglês e ficam de fora). Roda onde está o Whisper: o servidor no modo Node, o auxiliar do host
// (scripts/codex-bridge.ts) no Docker. Sem shell (execFile), com prazo, numa pasta temporária apagada no fim.
// Node puro e sem dependências: também é importado pelo auxiliar do host (via tsx).
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { tr } from '../../shared/i18n';

export const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** Idiomas do ditado: o primeiro é o de reserva quando o detectado não está na lista. */
export const DEFAULT_LANGS = ['pt', 'en'] as const;
/** Do melhor para o mais leve: usa o primeiro que existir. */
const MODELS = ['ggml-large-v3-turbo.bin', 'ggml-large-v3.bin', 'ggml-medium.bin', 'ggml-small.bin', 'ggml-base.bin', 'ggml-tiny.bin'];

export interface WhisperSetup {
  bin: string;
  ffmpeg: string;
  model: string;
  langs: string[];
}

export interface Transcript {
  text: string;
  /** Código ISO do idioma reconhecido (ex.: "pt", "en"). */
  lang: string;
}

export type Transcriber = (audio: Buffer, type: string) => Promise<Transcript>;

function onPath(name: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean, exe: string): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name + exe);
    if (exists(p)) return p;
  }
  return undefined;
}

/**
 * Acha o whisper-cli, o ffmpeg e o melhor modelo multilíngue; undefined (com o motivo e como instalar) se faltar algum.
 * `platform` muda o que se procura no PATH e as dicas. No Windows, só o .exe (whisper-cli.exe, ffmpeg.exe): o execFile,
 * sem shell, não roda os scripts .cmd/.bat. As dicas lá não são Homebrew: o whisper.cpp só tem pacote no Scoop (o winget
 * não tem), o ffmpeg vem pelo winget (que já vem no Windows), e a pasta do modelo sai inteira (C:\Users\...), sem "~".
 */
export function findWhisper(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): WhisperSetup | { missing: string } {
  const win = platform === 'win32';
  const exe = win ? '.exe' : '';
  const home = env.HOME || homedir();
  const bin = env.JGENTS_WHISPER_BIN?.trim() || ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'].find(exists) || onPath('whisper-cli', env, exists, exe);
  if (!bin || !exists(bin)) return { missing: win ? 'whisper-cli (scoop install whisper-cpp)' : 'whisper-cli (brew install whisper-cpp)' };
  const ffmpeg = env.JGENTS_FFMPEG_BIN?.trim() || ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(exists) || onPath('ffmpeg', env, exists, exe);
  if (!ffmpeg || !exists(ffmpeg)) return { missing: win ? 'ffmpeg (winget install Gyan.FFmpeg)' : 'ffmpeg (brew install ffmpeg)' };
  const dirs = [join(home, '.local', 'share', 'whisper'), join(home, '.whisper'), '/opt/homebrew/share/whisper-cpp', '/usr/local/share/whisper-cpp'];
  const model =
    env.JGENTS_WHISPER_MODEL?.trim() ||
    MODELS.flatMap((m) => dirs.map((d) => join(d, m))).find(exists);
  if (!model || !exists(model)) {
    return {
      missing: win
        ? tr('um modelo multilíngue do Whisper (ggml-small.bin ou ggml-base.bin em {0})', [dirs[0]])
        : tr('um modelo multilíngue do Whisper (ggml-small.bin ou ggml-base.bin em ~/.local/share/whisper)'),
    };
  }
  const langs = (env.JGENTS_DICTATION_LANGS ?? '')
    .split(',')
    .map((l) => l.trim().toLowerCase())
    .filter((l) => /^[a-z]{2,3}$/.test(l));
  return { bin, ffmpeg, model, langs: langs.length ? langs : [...DEFAULT_LANGS] };
}

function run(bin: string, args: string[], timeoutMs: number): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((ok) => {
    execFile(bin, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
      if (!err) return ok({ ok: true });
      const line = (stderr || err.message || '').split('\n').filter((l) => l.trim()).pop() ?? tr('falhou');
      ok({ ok: false, error: line.trim().slice(0, 300) });
    });
  });
}

/** Texto e idioma do JSON do whisper-cli (-oj). */
export function parseWhisperJson(raw: string): Transcript {
  const d = JSON.parse(raw) as { result?: { language?: unknown }; transcription?: Array<{ text?: unknown }> };
  const text = (d.transcription ?? [])
    .map((t) => (typeof t.text === 'string' ? t.text : ''))
    .join(' ')
    .replace(/\[(BLANK_AUDIO|MUSIC|Música|SILENCE)\]|\((?:silence|música|music)\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, lang: typeof d.result?.language === 'string' ? d.result.language : '' };
}

/**
 * The encoder's window for a clip of `seconds` (whisper-cli -ac): whisper.cpp encodes 30 s windows of 1500 frames (50
 * per second) even for a short sentence, so a short clip gets a window its size plus a margin, several times faster
 * with the same text. 0 = the full window (clips near or over 30 s are split into full windows anyway).
 */
export function audioContext(seconds: number): number {
  if (!(seconds > 0) || seconds >= 28) return 0;
  return Math.min(1500, Math.ceil(seconds * 50) + 128);
}

/** whisper-cli threads: its default is 4; more cores help up to about 8. */
export function threadsFor(cores: number): number {
  return Math.max(1, Math.min(8, Math.floor(cores) || 1));
}

/**
 * One whisper-cli pass: JSON out (-oj) in `out`.json, in `lang` ('auto' detects it). `prompt` (--prompt) is text
 * Whisper reads as what came before the clip: names in it ("Ask Palkia about consignees.") are heard as written
 * instead of as the nearest common word ("Paquia", "Kansani").
 */
export function passArgs(setup: Pick<WhisperSetup, 'model'>, wav: string, out: string, lang: string, seconds: number, cores: number, prompt?: string): string[] {
  const ctx = audioContext(seconds);
  return [
    '-m',
    setup.model,
    '-l',
    lang,
    '-f',
    wav,
    '-nt',
    '-np',
    '-oj',
    '-of',
    out,
    '-t',
    String(threadsFor(cores)),
    ...(ctx ? ['-ac', String(ctx)] : []),
    ...(prompt?.trim() ? ['--prompt', prompt.trim()] : []),
  ];
}

/** Length of a 16 kHz mono 16-bit WAV (what the ffmpeg step writes), from its size. */
function wavSeconds(file: string): number {
  try {
    return Math.max(0, statSync(file).size - 44) / (16_000 * 2);
  } catch {
    return 0;
  }
}

/** The samples of a 16-bit PCM WAV (finds the data chunk: ffmpeg may write a LIST chunk before it). */
export function wavSamples(buf: Buffer): Int16Array {
  let at = 12;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'data') {
      const start = at + 8;
      const end = Math.min(buf.length, start + size) & ~1;
      return new Int16Array(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + end));
    }
    at += 8 + size + (size & 1);
  }
  return new Int16Array(0);
}

/** Frames of the speech check. */
const VOICE_FRAME_MS = 20;
/** Quieter than this (RMS, about -54 dBFS) is never a voice, whatever the room. */
const VOICE_FLOOR = 0.002;
/** A voice is at least this much louder than the clip's quiet parts (6 dB). */
const VOICE_RATIO = 2;
/** Less voice than this in a clip: nothing was said (Whisper would invent "Thank you for watching."). */
export const MIN_VOICED_MS = 200;

/**
 * How long (ms) the clip is loud like a voice: 20 ms frames above both an absolute floor and twice the clip's quiet
 * level (its 10th percentile). A clip of silence, a muted or wrong microphone, or a steady hum scores ~0; a spoken
 * sentence, even quiet or over noise, scores hundreds.
 */
export function voicedMs(samples: Int16Array, rate = 16_000): number {
  const n = Math.max(1, Math.round((rate * VOICE_FRAME_MS) / 1000));
  const levels: number[] = [];
  for (let i = 0; i + n <= samples.length; i += n) {
    let sum = 0;
    for (let j = i; j < i + n; j++) sum += (samples[j] / 32768) ** 2;
    levels.push(Math.sqrt(sum / n));
  }
  if (!levels.length) return 0;
  const quiet = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.1)];
  const gate = Math.max(VOICE_FLOOR, quiet * VOICE_RATIO);
  return levels.filter((l) => l >= gate).length * VOICE_FRAME_MS;
}

/**
 * Lines Whisper makes up on silence or noise (it learned from subtitled videos): "Thank you for watching.", "Thank
 * you for being here.", "Please subscribe.", "you". A transcript made only of these is dropped. Nothing is lost when it
 * was real: "thank you" needs no answer.
 */
const SIGN_OFFS = [
  /^(thank you|thanks)( (so|very) much)?( (all|everyone|guys))?( for (watching|listening|being here|your attention|joining( us)?|coming))?$/,
  /^(please )?(like (and|&) )?subscribe( to (my|the|our) channel)?$/,
  /^see you (next time|in the next (video|one)|soon)$/,
  /^(subtitles|captions|transcription|transcribed|translated) by\b.*$/,
  /^(you|bye|bye bye|goodbye)$/,
];

export function isSignOff(text: string): boolean {
  const sentences = text
    .toLowerCase()
    .split(/[.!?…]+(?=\s|$)/)
    .map((s) => s.replace(/[^\p{L}\p{N}&]+/gu, ' ').trim())
    .filter(Boolean);
  return sentences.length > 0 && sentences.every((s) => SIGN_OFFS.some((re) => re.test(s)));
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Does a transcript look made up from the prompt rather than heard? On a quiet or unclear clip Whisper may copy its
 * prompt, or repeat one sentence over and over ("Ask Isnaia about internet and Twitter." ×3). Suspect when a sentence
 * of 3+ words repeats, when 4+ words in a row are prompt words, or when most words (with 2+ words) come from the prompt.
 * A real request that names a few of them ("Tell Dialga to check the Monalisa payments page") passes.
 */
export function looksLikePrompt(text: string, prompt: string | undefined): boolean {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => words(s).join(' '))
    .filter((s) => s.split(' ').length >= 3);
  if (new Set(sentences).size < sentences.length) return true;
  const vocab = new Set(words(prompt ?? ''));
  const said = words(text);
  if (!vocab.size || !said.length) return false;
  let run = 0;
  let longest = 0;
  let hits = 0;
  for (const w of said) {
    run = vocab.has(w) ? run + 1 : 0;
    longest = Math.max(longest, run);
    if (vocab.has(w)) hits++;
  }
  return longest >= 4 || (said.length >= 2 && hits / said.length >= 0.6);
}

/** Transcritor com o whisper-cli; a pasta temporária some no fim, com ou sem erro. */
/**
 * `vocabulary` gives the --prompt for each transcription (asked anew each time, so a renamed or new agent counts at
 * once); undefined or empty = no prompt.
 */
export function createWhisperTranscriber(setup: WhisperSetup, timeoutMs = TRANSCRIBE_TIMEOUT_MS, vocabulary?: () => string | undefined): Transcriber {
  return async (audio) => {
    let prompt: string | undefined;
    try {
      prompt = vocabulary?.();
    } catch {
      prompt = undefined;
    }
    const dir = mkdtempSync(join(tmpdir(), 'jgents-dictation-'));
    try {
      const input = join(dir, 'audio.in');
      const wav = join(dir, 'audio.wav');
      writeFileSync(input, audio, { mode: 0o600 });
      const conv = await run(setup.ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], timeoutMs);
      if (!conv.ok) throw new Error(tr('não deu para ler o áudio ({0})', [conv.error]));
      const seconds = wavSeconds(wav);
      // No voice in the clip (silence, a muted or wrong microphone, a hum): nothing to transcribe. Whisper would make
      // up a line ("Thank you for being here.") and it would be sent as a request.
      if (voicedMs(wavSamples(readFileSync(wav))) < MIN_VOICED_MS) return { text: '', lang: '' };
      const once = async (lang: string, withPrompt: string | undefined): Promise<Transcript> => {
        const out = join(dir, `out-${lang}${withPrompt ? '-p' : ''}`);
        const r = await run(setup.bin, passArgs(setup, wav, out, lang, seconds, availableParallelism(), withPrompt), timeoutMs);
        if (!r.ok) throw new Error(tr('o Whisper falhou ({0})', [r.error]));
        const t = parseWhisperJson(readFileSync(`${out}.json`, 'utf8'));
        return isSignOff(t.text) ? { ...t, text: '' } : t;
      };
      // With the crew's names as prompt; if the text looks copied from it, the same pass again without it.
      const pass = async (lang: string): Promise<Transcript> => {
        if (!prompt) return once(lang, undefined);
        const heard = await once(lang, prompt);
        return looksLikePrompt(heard.text, prompt) ? once(lang, undefined) : heard;
      };
      // One language configured (JGENTS_DICTATION_LANGS=en): no detection pass, half the time.
      if (setup.langs.length === 1) {
        const only = await pass(setup.langs[0]);
        return { text: only.text, lang: setup.langs[0] };
      }
      const first = await pass('auto');
      if (!first.lang || setup.langs.includes(first.lang) || !first.text) return first;
      // Detectou uma língua fora da lista (ex.: "es" para português): refaz no idioma principal.
      const again = await pass(setup.langs[0]);
      return { text: again.text, lang: setup.langs[0] };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
