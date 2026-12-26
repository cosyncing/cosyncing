import { useEffect, useRef, useState } from 'react';
import { Mic, Pause, Play, Square, Volume2 } from 'lucide-react';
import { load, useSaved } from './common';

function localVoices() {
  return window.speechSynthesis?.getVoices().filter(v => v.localService) ?? [];
}
let narration = 0;
export function stopReading() {
  narration++;
  window.speechSynthesis?.cancel();
}
export function readText(text: string) {
  stopReading();
  if (!text.trim()) return;
  const voices = localVoices();
  const language = document.documentElement.lang;
  const voice = voices.find(v => v.voiceURI === load('speechVoice', '')) ??
    voices.find(v => v.lang.split('-')[0] === language) ?? voices[0];
  if (!voice) {
    alert('No local voice found. Install a system voice or try again once voices have loaded.');
    return;
  }
  const token = narration;
  const rate = load('speechRate', 1);
  // Long utterances can stop mid-paragraph. Queue one chunk at a time so
  // Cancel also releases any remaining text, including large code blocks.
  const chunks = text.match(/[\s\S]{1,200}(?:\s|$)|[\s\S]{1,200}/gu) ?? [];
  function speak(i: number) {
    if (token !== narration || !chunks[i]) return;
    const sentence = new SpeechSynthesisUtterance(chunks[i]);
    sentence.voice = voice!;
    sentence.lang = voice!.lang;
    sentence.rate = rate;
    sentence.onend = () => speak(i + 1);
    sentence.onerror = () => {
      if (token === narration) alert('Read aloud stopped. Check the installed system voice.');
    };
    speechSynthesis.speak(sentence);
  }
  speak(0);
}
export function VoiceSettings() {
  const [voices, options] = useState(localVoices);
  const [voice, select] = useSaved('speechVoice', '');
  const [rate, speed] = useSaved('speechRate', 1);
  const [service, allow] = useSaved('speechService', false);
  useEffect(() => {
    const refresh = () => options(localVoices());
    window.speechSynthesis?.addEventListener('voiceschanged', refresh);
    return () => { window.speechSynthesis?.removeEventListener('voiceschanged', refresh); stopReading(); };
  }, []);
  return <section><h3>Voice</h3>
    {voices.length ? <><label>Local voice<select value={voice} onChange={e => select(e.target.value)}>
      <option value="">Automatic</option>{voices.map(v => <option key={v.voiceURI} value={v.voiceURI}>{v.name} · {v.lang}</option>)}
    </select></label>
    <label>Reading speed · {rate}×<input type="range" min=".5" max="2" step=".1" value={rate}
      onChange={e => speed(+e.target.value)}/></label>
    <div className="bar"><button onClick={() => readText('Ready to read messages aloud.')}><Volume2/>Test voice</button>
      <button onClick={stopReading}><Square/>Stop</button></div></> : <p>No local voice available.</p>}
    {Recognizer ? <label><input type="checkbox" checked={service} onChange={e => allow(e.target.checked)}/>
      Allow browser recognition services that may transmit audio. Otherwise dictation requires on-device recognition.</label> :
      <p>Use your system’s dictation shortcut in the message field. This runtime has no available speech recognizer.</p>}
  </section>;
}
export function Playback() {
  const [playing, set] = useState('');
  useEffect(() => {
    if (!window.speechSynthesis) return;
    const timer = setInterval(() => {
      const current = speechSynthesis.speaking ? speechSynthesis.paused ? 'paused' : 'playing' : '';
      set(current);
    }, 500);
    return () => { clearInterval(timer); stopReading(); };
  }, []);
  if (!playing) return null;
  return <div className="bar notice"><small>Read aloud</small>
    {playing === 'paused' ? <button onClick={() => speechSynthesis.resume()}><Play/>Resume</button> :
      <button onClick={() => speechSynthesis.pause()}><Pause/>Pause</button>}
    <button onClick={stopReading}><Square/>Stop</button></div>;
}

// SpeechRecognition is optional even in a secure context.
type Recognition = {
  processLocally?: boolean; lang: string; continuous: boolean;
  onresult: (event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void;
  onerror: (event: { error: string }) => void; onend: () => void;
  start(): void; stop(): void; abort(): void;
};
type Constructor = new () => Recognition;
const browser = window as Window & { SpeechRecognition?: Constructor; webkitSpeechRecognition?: Constructor };
const Recognizer = location.protocol !== 'file:' && isSecureContext && (browser.SpeechRecognition ?? browser.webkitSpeechRecognition);
export function Dictation({ disabled, append, fail }: {
  disabled: boolean; append: (value: string) => void; fail: (message: string) => void;
}) {
  const [listening, show] = useState(false);
  const current = useRef<Recognition>(undefined);
  const insert = useRef(append);
  insert.current = append;
  useEffect(() => {
    const cancel = () => { const r = current.current; current.current = undefined; r?.abort(); show(false); };
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); cancel(); };
  }, [disabled]);
  if (!Recognizer) return null;
  function start() {
    if (!Recognizer) return;
    if (current.current) { current.current.stop(); return; }
    try {
      const listener = new Recognizer();
      if (!load('speechService', false)) {
        if (!('processLocally' in listener)) { fail('On-device dictation unavailable. Check Voice in Settings.'); return; }
        listener.processLocally = true;
        if (listener.processLocally !== true) { fail('Cannot require on-device recognition.'); return; }
      } else if (!confirm('Your browser may send audio to a recognition service. Continue?')) return;
      listener.lang = document.documentElement.lang || navigator.language;
      listener.continuous = true;
      listener.onresult = e => {
        if (current.current !== listener) return;
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const result = e.results[i]!;
          if (result.isFinal) insert.current(result[0].transcript);
        }
      };
      listener.onerror = e => { if (current.current === listener) fail('Dictation unavailable · ' + e.error); };
      listener.onend = () => { if (current.current === listener) { current.current = undefined; show(false); } };
      current.current = listener;
      listener.start();
      show(true);
    } catch { current.current = undefined; show(false); fail('Check microphone permission and the installed language.'); }
  }
  return <button disabled={disabled} title={listening ? 'Stop dictation' : 'Dictate'} aria-pressed={listening} onClick={start}>
    {listening ? <><Square/>Stop dictation</> : <Mic/>}</button>;
}
