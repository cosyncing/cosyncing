import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { t } from './i18n';

type View = { start: number; stop: number; top: number; bottom: number; share: number; fits: boolean };
type Motion = 'older' | 'newer' | 'jump';
export type Bar = { update(view: View, motion?: Motion): void };

export function HistoryBar({ id, bar, go }: {
  id: string; bar: Ref<Bar>; go: (position: number, fraction: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLElement>(null);
  const state = useRef<{ view?: View; start: number; stop: number; fraction: number; length: number;
    grip?: number; timer?: ReturnType<typeof setTimeout> }>({ start: 0, stop: 0, fraction: 1, length: 0 }).current;

  function draw(fraction: number) {
    state.fraction = fraction;
    const el = track.current!;
    const count = state.stop - state.start;
    el.setAttribute('aria-valuemax', String(count));
    el.setAttribute('aria-valuenow', String(Math.round(fraction * count)));
    thumb.current!.style.height = state.length + 'px';
    thumb.current!.style.transform = 'translateY(' + fraction * (el.clientHeight - state.length) + 'px)';
  }
  function update(view: View, motion?: Motion) {
    state.view = view;
    if (state.grip !== undefined) return;
    if (motion === 'older' || motion === 'newer') defer();
    const el = track.current!;
    el.hidden = view.fits;
    if (view.fits) { state.length = 0; return; }
    const idle = !state.timer || !state.length;
    const changed = idle && (view.start !== state.start || view.stop !== state.stop);
    if (idle) {
      state.start = view.start;
      state.stop = view.stop;
      const length = Math.min(el.clientHeight - 1, Math.max(28, el.clientHeight * view.share));
      if (Math.abs(length - state.length) > state.length / 4 || state.length >= el.clientHeight) state.length = length;
    }
    let fraction = state.fraction;
    if (motion || changed) {
      const above = Math.max(0, view.top - state.start);
      const below = Math.max(0, state.stop - view.bottom);
      const next = above + below ? above / (above + below) : fraction;
      fraction = motion === 'older' ? Math.min(fraction, next) : motion === 'newer' ? Math.max(fraction, next) : next;
    }
    draw(fraction);
  }
  function defer() {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (state.view) update(state.view);
    }, 200);
  }
  function point(y: number) {
    const rect = track.current!.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (y - rect.top - state.grip!) / (rect.height - state.length)));
    draw(fraction);
    go(state.start + fraction * (state.stop - state.start), fraction);
  }
  function release() {
    if (state.grip === undefined) return;
    state.grip = undefined;
    defer();
  }
  useImperativeHandle(bar, () => ({ update }));
  useEffect(() => {
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('blur', release);
      clearTimeout(state.timer);
    };
  }, []);
  return <>
    <div className="history-bar" role="scrollbar" aria-controls={id} aria-label={t('Conversation')}
      aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100} aria-valuenow={100} ref={track}
      onWheel={e => { if (!e.ctrlKey) document.getElementById(id)?.scrollBy(0, e.deltaY); }}
      onPointerDown={e => {
        if (e.button || !e.isPrimary) return;
        e.preventDefault();
        document.getElementById(id)?.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        const rect = thumb.current!.getBoundingClientRect();
        const grabbed = e.clientY >= rect.top && e.clientY <= rect.bottom;
        state.grip = grabbed ? e.clientY - rect.top : rect.height / 2;
        if (!grabbed) point(e.clientY);
      }} onPointerMove={e => {
        if (state.grip !== undefined && e.currentTarget.hasPointerCapture(e.pointerId)) point(e.clientY);
      }} onLostPointerCapture={release}>
      <i className="bar-thumb" ref={thumb}/>
    </div>
  </>;
}
