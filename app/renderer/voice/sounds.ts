// The bubble's earcons, made with WebAudio so there is no file to ship: soft sine tones with a quick attack and a long
// tail, quiet enough to sit under whatever else is playing.
type Cue = 'listen' | 'end' | 'done' | 'attention';

let context: AudioContext | null = null;

const tone = (audio: AudioContext, frequency: number, at: number, length: number, gain: number): void => {
  const oscillator = audio.createOscillator();
  const envelope = audio.createGain();
  const shimmer = audio.createOscillator();
  const shimmerGain = audio.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, at);
  // A faint octave above gives the tone a glassy edge.
  shimmer.type = 'sine';
  shimmer.frequency.setValueAtTime(frequency * 2, at);
  shimmerGain.gain.setValueAtTime(0.18, at);
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(gain, at + 0.012);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + length);
  oscillator.connect(envelope);
  shimmer.connect(shimmerGain).connect(envelope);
  envelope.connect(audio.destination);
  oscillator.start(at);
  shimmer.start(at);
  oscillator.stop(at + length + 0.05);
  shimmer.stop(at + length + 0.05);
};

const NOTES: Record<Cue, [number, number][]> = {
  // Up a fifth: the mic is open.
  listen: [[784, 0], [1175, 0.07]],
  // Down: the mic is closed.
  end: [[1175, 0], [784, 0.07]],
  // A soft major chord, one note after another: a reply came.
  done: [[1047, 0], [1319, 0.09], [1568, 0.18]],
  // Two even taps: something needs you.
  attention: [[1319, 0], [1319, 0.16]],
};

export const playCue = (cue: Cue): void => {
  try {
    context ??= new AudioContext();
    const audio = context;
    if (audio.state === 'suspended') void audio.resume();
    const start = audio.currentTime + 0.01;
    for (const [frequency, offset] of NOTES[cue]) tone(audio, frequency, start + offset, cue === 'done' ? 0.9 : 0.35, cue === 'done' ? 0.05 : 0.06);
  } catch {
    // No audio device: the bubble is still seen.
  }
};
