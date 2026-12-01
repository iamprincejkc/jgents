import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { audioContext, findWhisper, isSignOff, looksLikePrompt, MIN_VOICED_MS, parseWhisperJson, passArgs, threadsFor, voicedMs, wavSamples } from './whisper';

describe('nothing said', () => {
  const tone = (ms: number, amp: number, rate = 16_000) => Int16Array.from({ length: (rate * ms) / 1000 }, (_, i) => Math.round(amp * 32767 * Math.sin(i / 3)));
  const join2 = (...parts: Int16Array[]) => {
    const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  it('measures the voice in a clip, not the room', () => {
    expect(voicedMs(new Int16Array(16_000 * 3))).toBe(0);
    // a steady hum, however loud, is the room
    expect(voicedMs(tone(3000, 0.2))).toBe(0);
    // a quiet word over a quiet room
    expect(voicedMs(join2(tone(1000, 0.001), tone(500, 0.05), tone(1000, 0.001)))).toBeGreaterThanOrEqual(MIN_VOICED_MS);
    // under the absolute floor is never a voice
    expect(voicedMs(join2(new Int16Array(16_000), tone(500, 0.0015), new Int16Array(16_000)))).toBe(0);
  });
  it('reads the samples after ffmpeg’s extra chunks', () => {
    const data = Buffer.from(Int16Array.from([1, -2, 3]).buffer);
    const list = Buffer.from('LIST\u0004\u0000\u0000\u0000abcd', 'binary');
    const head = Buffer.alloc(12);
    head.write('RIFFxxxxWAVE', 0, 'binary');
    const fmt = Buffer.concat([Buffer.from('fmt \u0010\u0000\u0000\u0000', 'binary'), Buffer.alloc(16)]);
    const dataHead = Buffer.from('data\u0006\u0000\u0000\u0000', 'binary');
    expect([...wavSamples(Buffer.concat([head, fmt, list, dataHead, data]))]).toEqual([1, -2, 3]);
  });
  it('drops the lines Whisper invents on silence', () => {
    for (const t of ['Thank you for being here.', 'Thank you.', 'Thanks for watching!', 'Thank you so much for watching. Please subscribe.', 'you', 'Subtitles by the Amara.org community']) {
      expect(isSignOff(t)).toBe(true);
    }
    for (const t of ['What is the weather?', 'Thank you, now deploy it.', 'Thanks for fixing the export, Palkia.', 'Ask Dialga to subscribe us to the API.']) {
      expect(isSignOff(t)).toBe(false);
    }
  });
});

describe('looksLikePrompt', () => {
  const prompt = 'Arceus, Ho-Oh, Giratina, Dialga, IBC, Monalisa, payments, account summary, Palkia, Jet, consignee, shipment, waybill.';
  it('flags text Whisper made up from the prompt, so the clip is redone without it', () => {
    // What the CEO received for "what is the weather?" with the old "Ask X about Y" prompt: repeated sentences.
    expect(looksLikePrompt('Ask Palkia about Video, motion, animation and promo. Ask Palkia about video, motion, animation and promo.', prompt)).toBe(true);
    expect(looksLikePrompt('Ask Isnaia about internet and Twitter. Ask Isnaia about internet and Twitter.', 'x')).toBe(true);
    expect(looksLikePrompt('Arceus, Ho-Oh, Giratina, Dialga.', prompt)).toBe(true);
    expect(looksLikePrompt('Palkia, Jet, consignee, shipment and waybill', prompt)).toBe(true);
  });
  it('keeps real requests, also when they name agents', () => {
    for (const t of ['What is the weather?', 'Tell Dialga to check the Monalisa payments page.', 'Palkia, the waybill export is broken on the shipment screen.', 'Dialga.', '']) {
      expect(looksLikePrompt(t, prompt)).toBe(false);
    }
    expect(looksLikePrompt('Ask Dialga.', undefined)).toBe(false);
  });
});

describe('Whisper local', () => {
  it('lê texto e idioma do JSON do whisper-cli, sem marcas de silêncio', () => {
    const raw = JSON.stringify({ result: { language: 'pt' }, transcription: [{ text: ' Crie um agente' }, { text: ' para o relatório. [BLANK_AUDIO]' }] });
    expect(parseWhisperJson(raw)).toEqual({ text: 'Crie um agente para o relatório.', lang: 'pt' });
    expect(parseWhisperJson('{}')).toEqual({ text: '', lang: '' });
  });

  it('acha binários e o melhor modelo multilíngue (nunca um .en)', () => {
    const models = join('/h', '.local', 'share', 'whisper');
    const have = new Set(['/opt/homebrew/bin/whisper-cli', '/opt/homebrew/bin/ffmpeg', join('/h', '.whisper', 'ggml-base.en.bin'), join(models, 'ggml-base.bin'), join(models, 'ggml-small.bin')]);
    const setup = findWhisper({ HOME: '/h', PATH: '' }, (p) => have.has(p));
    expect(setup).toEqual({ bin: '/opt/homebrew/bin/whisper-cli', ffmpeg: '/opt/homebrew/bin/ffmpeg', model: join(models, 'ggml-small.bin'), langs: ['pt', 'en'] });
    have.delete(join(models, 'ggml-small.bin'));
    have.delete(join(models, 'ggml-base.bin'));
    expect(findWhisper({ HOME: '/h', PATH: '' }, (p) => have.has(p))).toHaveProperty('missing');
    expect(findWhisper({ HOME: '/h', PATH: '' }, () => false, 'darwin')).toEqual({ missing: 'whisper-cli (brew install whisper-cpp)' });
    expect(findWhisper({ HOME: '/h', PATH: '', JGENTS_DICTATION_LANGS: 'en, pt, xx-bad' }, () => true)).toMatchObject({ langs: ['en', 'pt'] });
  });

  it('o que falta e como instalar: Homebrew no macOS e no Linux; Scoop e winget no Windows, com a pasta do modelo inteira', () => {
    const hints = (platform: NodeJS.Platform, home: string) => {
      const have = new Set<string>();
      const env = { HOME: home, PATH: '', JGENTS_WHISPER_BIN: join('/w', 'whisper-cli'), JGENTS_FFMPEG_BIN: join('/w', 'ffmpeg') };
      const steps = [findWhisper(env, (p) => have.has(p), platform)];
      have.add(env.JGENTS_WHISPER_BIN);
      steps.push(findWhisper(env, (p) => have.has(p), platform));
      have.add(env.JGENTS_FFMPEG_BIN);
      steps.push(findWhisper(env, (p) => have.has(p), platform));
      return steps.map((s) => ('missing' in s ? s.missing : 'ok'));
    };
    const posix = ['whisper-cli (brew install whisper-cpp)', 'ffmpeg (brew install ffmpeg)', 'um modelo multilíngue do Whisper (ggml-small.bin ou ggml-base.bin em ~/.local/share/whisper)'];
    expect(hints('darwin', '/h')).toEqual(posix);
    expect(hints('linux', '/h')).toEqual(posix);
    expect(hints('win32', 'C:\\Users\\ana')).toEqual([
      'whisper-cli (scoop install whisper-cpp)',
      'ffmpeg (winget install Gyan.FFmpeg)',
      `um modelo multilíngue do Whisper (ggml-small.bin ou ggml-base.bin em ${join('C:\\Users\\ana', '.local', 'share', 'whisper')})`,
    ]);
  });

  it('no Windows procura o .exe no PATH, em qualquer sistema', () => {
    const dir = join('/x', 'bin');
    const model = join('/h', '.whisper', 'ggml-base.bin');
    const have = new Set([join(dir, 'whisper-cli.exe'), join(dir, 'ffmpeg.exe'), join(dir, 'whisper-cli'), join(dir, 'ffmpeg'), model]);
    const env = { HOME: '/h', PATH: dir };
    expect(findWhisper(env, (p) => have.has(p), 'win32')).toMatchObject({ bin: join(dir, 'whisper-cli.exe'), ffmpeg: join(dir, 'ffmpeg.exe') });
    expect(findWhisper(env, (p) => have.has(p), 'linux')).toMatchObject({ bin: join(dir, 'whisper-cli'), ffmpeg: join(dir, 'ffmpeg') });
  });

  it('a short clip gets an encoder window its size (several times faster), long ones the full window, and up to 8 threads', () => {
    expect(audioContext(4.2)).toBe(338);
    expect(audioContext(0.5)).toBe(153);
    expect(audioContext(27.9)).toBe(1500);
    expect(audioContext(28)).toBe(0);
    expect(audioContext(180)).toBe(0);
    expect(audioContext(0)).toBe(0);
    expect(audioContext(Number.NaN)).toBe(0);
    expect([threadsFor(12), threadsFor(4), threadsFor(1), threadsFor(0)]).toEqual([8, 4, 1, 1]);
    expect(passArgs({ model: 'm.bin' }, 'a.wav', 'out', 'en', 4.2, 12)).toEqual(['-m', 'm.bin', '-l', 'en', '-f', 'a.wav', '-nt', '-np', '-oj', '-of', 'out', '-t', '8', '-ac', '338']);
    expect(passArgs({ model: 'm.bin' }, 'a.wav', 'out', 'auto', 95, 2)).toEqual(['-m', 'm.bin', '-l', 'auto', '-f', 'a.wav', '-nt', '-np', '-oj', '-of', 'out', '-t', '2']);
    // The crew's names as a prompt; an empty one adds nothing.
    expect(passArgs({ model: 'm.bin' }, 'a.wav', 'out', 'auto', 95, 2, ' Ask Palkia about Jet. ').slice(-2)).toEqual(['--prompt', 'Ask Palkia about Jet.']);
    expect(passArgs({ model: 'm.bin' }, 'a.wav', 'out', 'auto', 95, 2, '  ')).not.toContain('--prompt');
  });

  it('acha whisper-cli e ffmpeg no PATH (no Windows, os .exe; os scripts .cmd não rodam sem shell)', () => {
    const exe = process.platform === 'win32' ? '.exe' : '';
    const [a, b] = [join('/x', 'a'), join('/x', 'b')];
    const model = join('/h', '.whisper', 'ggml-base.bin');
    const have = new Set([join(a, `ffmpeg${exe}`), join(b, `whisper-cli${exe}`), join(b, 'whisper-cli.cmd'), model]);
    const env = { HOME: '/h', PATH: ['', '/nao/existe', a, b].join(delimiter) };
    expect(findWhisper(env, (p) => have.has(p))).toMatchObject({ bin: join(b, `whisper-cli${exe}`), ffmpeg: join(a, `ffmpeg${exe}`), model });
    have.delete(join(b, `whisper-cli${exe}`));
    expect(findWhisper(env, (p) => have.has(p))).toEqual({ missing: expect.stringMatching(/^whisper-cli \(/) });
  });
});
