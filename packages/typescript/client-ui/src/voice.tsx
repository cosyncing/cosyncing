import { useEffect, useRef, useState } from 'react';
import { Mic, Pause, Play, Square, Volume2 } from 'lucide-react';
import { load, useSaved } from './common';
import type { Host } from '@cosyncing/client-core';
import { Choice, Group, Toggle } from './fields';
import { t, tr } from './i18n';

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
    alert(t('No local voice found. Install a system voice or try again once voices have loaded.'));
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
      if (token === narration) alert(t('Read aloud stopped. Check the installed system voice.'));
    };
    speechSynthesis.speak(sentence);
  }
  speak(0);
}
export function VoiceSettings({ check }: { check: Host['speechAvailable'] }) {
  const [recognition, report] = useState('');
  const [voices, options] = useState(localVoices);
  const [voice, select] = useSaved('speechVoice', '');
  const [rate, speed] = useSaved('speechRate', 1);
  const [service, allow] = useSaved('speechService', false);
  useEffect(() => {
    const refresh = () => options(localVoices());
    window.speechSynthesis?.addEventListener('voiceschanged', refresh);
    return () => { window.speechSynthesis?.removeEventListener('voiceschanged', refresh); stopReading(); };
  }, []);
  return <><Group title={tr('settingsReadAloudTitle')}>
    {voices.length ? <>
      <Choice title={t('Local voice')} value={voice} change={value => select(value)}
        options={[['', t('Automatic')], ...voices.map(v => [v.voiceURI, v.name + ' · ' + v.lang] as const)]}/>
      <Choice title={tr('readAloudSpeed')} hint={tr('settingsReadAloudSpeedSubtitle')} value={rate} change={value => speed(value)}
        options={[...new Set([.75, 1, 1.25, 1.5, rate])].sort((a, b) => a - b).map(value => [value, value + '×'] as const)}/>
      <div className="setting-actions"><button className="outline" onClick={() => readText(t('Ready to read messages aloud.'))}><Volume2/>{t('Test voice')}</button>
        <button onClick={stopReading}><Square/>{t('Stop')}</button></div></> : <p className="hint">{t('No local voice available.')}</p>}
  </Group><Group title={t('Dictate')}>
    {check ? <><p className="hint">{t('Dictation uses installed Windows speech recognition. Pause to insert one phrase into your draft.')}</p>
      <div className="setting-actions"><button className="outline" disabled={recognition === 'Loading…'} onClick={async () => {
        report('Loading…');
        try {
          report(await check(document.documentElement.lang) ? 'Speech language installed.' : 'Speech language not installed.');
        } catch (error) {
          const stage = /\((recognizers|timeout|process|output)\)/.exec(String(error))?.[0];
          report(t('Could not check installed speech recognition.') + (stage ? ' ' + stage : ''));
        }
      }}>{t('Check dictation language')}</button>
      {recognition && <small role="status">{t(recognition)}</small>}</div></> :
      Recognizer ? <Toggle title={t('Allow browser recognition services')} checked={service} change={allow}
        hint={t('Audio may leave this device. Otherwise dictation requires on-device recognition.')}/> :
      <p className="hint">{t('Use your system’s dictation shortcut in the message field. This runtime has no available speech recognizer.')}</p>}
  </Group></>;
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
  return <div className="bar playback"><small>{t('Read aloud')}</small>
    {playing === 'paused' ? <button onClick={() => speechSynthesis.resume()}><Play/>{t('Resume')}</button> :
      <button onClick={() => speechSynthesis.pause()}><Pause/>{t('Pause')}</button>}
    <button onClick={stopReading}><Square/>{t('Stop')}</button></div>;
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
export function Dictation({ disabled, append, fail, native }: {
  native: Host['dictate'];
  disabled: boolean; append: (value: string) => void; fail: (message: string) => void;
}) {
  const [listening, show] = useState(false);
  const current = useRef<Recognition>(undefined);
  const capture = useRef<ReturnType<NonNullable<Host['dictate']>>>(undefined);
  const [level, meter] = useState(0);
  const insert = useRef(append);
  insert.current = append;
  useEffect(() => {
    const cancel = () => {
      capture.current?.cancel();
      capture.current = undefined;
      const r = current.current;
      current.current = undefined;
      r?.abort();
      show(false);
    };
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('blur', cancel); document.removeEventListener('visibilitychange', hide); cancel(); };
  }, [disabled]);
  if (native) return <button type="button" disabled={disabled} title={t(listening ? 'Cancel dictation' : 'Dictate')}
    aria-pressed={listening} onClick={() => {
      if (capture.current) {
        capture.current.cancel();
        capture.current = undefined;
        show(false);
        return;
      }
      meter(0);
      const started = native(document.documentElement.lang, meter);
      capture.current = started;
      show(true);
      void started.result.then(text => {
        if (capture.current !== started) return;
        if (text) insert.current(text);
        else fail(t('No speech detected.'));
      }, () => {
        if (capture.current === started) fail(t('Check your microphone and Windows speech language. You can also use Win+H.'));
      }).finally(() => {
        if (capture.current === started) { capture.current = undefined; show(false); }
      });
    }}>{listening ? <><Square/>{t('Listening')}<meter aria-label={t('Microphone')} max={100} value={level}/></> : <Mic/>}</button>;
  if (!Recognizer) return null;
  function start() {
    if (!Recognizer) return;
    if (current.current) { current.current.stop(); return; }
    try {
      const listener = new Recognizer();
      if (!load('speechService', false)) {
        if (!('processLocally' in listener)) { fail(t('On-device dictation unavailable. Check Voice in Settings.')); return; }
        listener.processLocally = true;
        if (listener.processLocally !== true) { fail(t('Cannot require on-device recognition.')); return; }
      } else if (!confirm(t('Your browser may send audio to a recognition service. Continue?'))) return;
      listener.lang = document.documentElement.lang || navigator.language;
      listener.continuous = true;
      listener.onresult = e => {
        if (current.current !== listener) return;
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const result = e.results[i]!;
          if (result.isFinal) insert.current(result[0].transcript);
        }
      };
      listener.onerror = e => { if (current.current === listener) fail(t('Dictation unavailable') + ' · ' + e.error); };
      listener.onend = () => { if (current.current === listener) { current.current = undefined; show(false); } };
      current.current = listener;
      listener.start();
      show(true);
    } catch { current.current = undefined; show(false); fail(t('Check microphone permission and the installed language.')); }
  }
  return <button disabled={disabled} title={listening ? t('Stop dictation') : t('Dictate')} aria-pressed={listening} onClick={start}>
    {listening ? <><Square/>{t('Stop dictation')}</> : <Mic/>}</button>;
}
