import { useEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { t } from './i18n';

// Places count stored rows and distances are pixels, estimated by the usual height of a row where nothing is loaded.
type View = { start: number; stop: number; top: number; bottom: number; above: number; below: number; height: number; row: number; fits: boolean };
type Motion = 'older' | 'newer' | 'jump';
export type Bar = { update(view: View, motion?: Motion, moved?: number): void };

export function HistoryBar({ id, bar, go }: {
  id: string; bar: Ref<Bar>; go: (position: number, fraction: number) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLElement>(null);
  const state = useRef<{ view?: View; start: number; stop: number; fraction: number; length: number;
    grip?: number; held?: { fraction: number; position: number }; timer?: ReturnType<typeof setTimeout> }>({ start: 0, stop: 0, fraction: 1, length: 0 }).current;

  function draw(fraction: number) {
    state.fraction = fraction;
    const el = track.current!;
    const count = state.stop - state.start;
    el.setAttribute('aria-valuemax', String(count));
    el.setAttribute('aria-valuenow', String(Math.round(fraction * count)));
    thumb.current!.style.height = state.length + 'px';
    thumb.current!.style.transform = 'translateY(' + fraction * (el.clientHeight - state.length) + 'px)';
  }
  function update(view: View, motion?: Motion, moved = 0) {
    state.view = view;
    if (state.grip !== undefined) return;
    if (motion === 'older' || motion === 'newer') defer();
    const el = track.current!;
    el.hidden = view.fits;
    if (view.fits) { state.length = 0; return; }
    const { above, below } = view;
    const place = above + below ? above / (above + below) : state.fraction;
    const idle = !state.timer || !state.length;
    let fraction = state.length && motion !== 'jump' ? state.fraction : place;
    // The thumb covers the part of its way that the reader covers of theirs.
    // A better estimate of the rest then changes its speed a little, never its place.
    if (motion === 'older') fraction = above < 1 ? 0 : fraction * above / (above + moved);
    if (motion === 'newer') fraction = below < 1 ? 1 : 1 - (1 - fraction) * below / (below + moved);
    if (idle) {
      const older = state.start - view.start, newer = view.stop - state.stop;
      if (older < 0 || newer < 0 || fraction === 0 && above >= 1 || fraction === 1 && below >= 1) fraction = place;
      else if (state.length && motion !== 'jump') {
        // Messages that came in at an end make the way there longer.
        const part = (rows: number) => 1 - Math.min(1, rows * view.row / (above + below || 1));
        fraction = 1 - (1 - fraction * part(newer)) * part(older);
      }
      state.start = view.start;
      state.stop = view.stop;
      const length = Math.min(el.clientHeight - 1, Math.max(28, el.clientHeight * view.height / (above + below + view.height)));
      if (Math.abs(length - state.length) > state.length / 3 || state.length >= el.clientHeight) state.length = length;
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
    // From where it was taken, the thumb has all older messages above and all newer ones below.
    const { fraction: held, position } = state.held!;
    go(fraction <= held ? state.start + (position - state.start) * (held && fraction / held) :
      position + (state.stop - position) * (fraction - held) / (1 - held), fraction);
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
        const { start, stop, top, bottom } = state.view!;
        state.start = start;
        state.stop = stop;
        state.held = { fraction: state.fraction, position: (1 - state.fraction) * top + state.fraction * bottom };
        if (!grabbed) point(e.clientY);
      }} onPointerMove={e => {
        if (state.grip !== undefined && e.currentTarget.hasPointerCapture(e.pointerId)) point(e.clientY);
      }} onLostPointerCapture={release}>
      <i className="bar-thumb" ref={thumb}/>
    </div>
  </>;
}
